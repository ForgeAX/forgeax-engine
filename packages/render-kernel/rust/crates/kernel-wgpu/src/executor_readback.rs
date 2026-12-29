//! Synchronous and ticket-based pool-texture and buffer readback methods for `WgpuKernelExecutor`.

#[cfg(not(target_arch = "wasm32"))]
use super::bytes_per_pixel;
use super::executor_types::{PendingReadback, ReadbackMapStatus};
use super::{format_to_webgpu_str, WgpuKernelExecutor};
use crate::hzb_occlusion::CULL_COUNTER_BYTES;
use crate::types::NativeKernelError;

#[cfg(not(target_arch = "wasm32"))]
impl WgpuKernelExecutor {
    /// Reads back a transient pool texture into tightly packed pixel bytes (handling
    /// wgpu's 256-byte row alignment automatically).
    pub fn readback_pool_texture(
        &self,
        slot_id: u32,
    ) -> Result<(u32, u32, Vec<u8>), NativeKernelError> {
        let tex = self
            .pool_textures
            .get(&slot_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("pool texture {slot_id}")))?;
        let width = tex.width;
        let height = tex.height;
        let bpp = bytes_per_pixel(tex.format);
        let unpadded_row = width * bpp;
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded_row = ((unpadded_row + align - 1) / align) * align;
        let buffer_size = (padded_row as u64) * (height as u64);

        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.readback-staging"),
            size: buffer_size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.readback-encoder"),
            });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &tex.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_row),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit(std::iter::once(encoder.finish()));

        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv()
            .map_err(|_| NativeKernelError::ReadbackFailed("map callback dropped".to_owned()))?
            .map_err(|e| NativeKernelError::ReadbackFailed(format!("buffer map failed: {e}")))?;

        let mapped = slice
            .get_mapped_range()
            .map_err(|e| NativeKernelError::ReadbackFailed(format!("get_mapped_range failed: {e}")))?;
        let mut out = vec![0u8; (unpadded_row * height) as usize];
        for row in 0..height as usize {
            let src_off = row * padded_row as usize;
            let dst_off = row * unpadded_row as usize;
            out[dst_off..dst_off + unpadded_row as usize]
                .copy_from_slice(&mapped[src_off..src_off + unpadded_row as usize]);
        }
        drop(mapped);
        staging.unmap();
        Ok((width, height, out))
    }

    pub fn readback_buffer(
        &self,
        buf_id: u32,
        offset: u64,
        size: u64,
    ) -> Result<Vec<u8>, NativeKernelError> {
        let src = self
            .buffers
            .get(&buf_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("buffer {buf_id}")))?;
        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.buf-readback"),
            size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.buf-readback-enc"),
            });
        encoder.copy_buffer_to_buffer(src, offset, &staging, 0, size);
        self.queue.submit(std::iter::once(encoder.finish()));

        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv()
            .map_err(|_| NativeKernelError::ReadbackFailed("buffer map callback dropped".to_owned()))?
            .map_err(|e| NativeKernelError::ReadbackFailed(format!("buffer map failed: {e}")))?;
        let data = slice
            .get_mapped_range()
            .map_err(|e| NativeKernelError::ReadbackFailed(format!("get_mapped_range failed: {e}")))?
            .to_vec();
        staging.unmap();
        Ok(data)
    }
}


impl WgpuKernelExecutor {
    /// Reads back pixels queued by `PHYS_REQUEST_READBACK` for `ticket_id`, blocking until the
    /// map completes. Browser WebGPU completes maps only between tasks; use
    /// `begin_readback_ticket` and `poll_readback_ticket` there.
    pub fn readback_ticket(
        &mut self,
        ticket_id: u32,
    ) -> Result<(u32, u32, String, Vec<u8>), NativeKernelError> {
        self.begin_readback_ticket(ticket_id)?;
        self.poll_device_sync();
        self.poll_readback_ticket(ticket_id)?.ok_or_else(|| {
            self.pending_readbacks.remove(&ticket_id);
            NativeKernelError::ReadbackFailed("ticket map did not complete".to_owned())
        })
    }

    /// Requests the map of a queued readback without waiting for it. Repeated calls are no-ops.
    /// Asks the device to report when it has finished everything submitted so far, and returns
    /// the serial `completed_work_serial` reaches then. Serials complete in order.
    pub fn begin_submitted_work_done(&mut self) -> u32 {
        self.work_done_requested = self.work_done_requested.wrapping_add(1);
        let serial = self.work_done_requested;
        let completed = std::sync::Arc::clone(&self.work_done_completed);
        self.queue.on_submitted_work_done(move || {
            completed.store(serial, std::sync::atomic::Ordering::Release);
        });
        serial
    }

    /// The highest serial of `begin_submitted_work_done` whose work the device has finished.
    /// Browser WebGPU advances it between tasks; other devices advance it in this poll.
    pub fn completed_work_serial(&mut self) -> u32 {
        let _ = self.device.poll(wgpu::PollType::Poll);
        self.work_done_completed.load(std::sync::atomic::Ordering::Acquire)
    }

    pub fn begin_readback_ticket(&mut self, ticket_id: u32) -> Result<(), NativeKernelError> {
        let pending = self.pending_readbacks.get_mut(&ticket_id).ok_or_else(|| {
            NativeKernelError::ResourceNotFound(format!("readback ticket {ticket_id}"))
        })?;
        let PendingReadback::Texture {
            staging,
            map_status,
            ..
        } = pending
        else {
            return Err(NativeKernelError::ReadbackFailed(format!(
                "ticket {ticket_id} is not a texture readback"
            )));
        };
        if map_status.is_some() {
            return Ok(());
        }
        let status: ReadbackMapStatus = std::sync::Arc::new(std::sync::Mutex::new(None));
        let status_cb = std::sync::Arc::clone(&status);
        staging.slice(..).map_async(wgpu::MapMode::Read, move |res| {
            if let Ok(mut guard) = status_cb.lock() {
                *guard = Some(res);
            }
        });
        *map_status = Some(status);
        Ok(())
    }

    /// Returns the pixels of a readback begun with `begin_readback_ticket`, or `None` while its
    /// map is outstanding. The ticket is consumed once it yields pixels or an error.
    pub fn poll_readback_ticket(
        &mut self,
        ticket_id: u32,
    ) -> Result<Option<(u32, u32, String, Vec<u8>)>, NativeKernelError> {
        let _ = self.device.poll(wgpu::PollType::Poll);
        let map_res = {
            let pending = self.pending_readbacks.get(&ticket_id).ok_or_else(|| {
                NativeKernelError::ResourceNotFound(format!("readback ticket {ticket_id}"))
            })?;
            let PendingReadback::Texture { map_status, .. } = pending else {
                return Err(NativeKernelError::ReadbackFailed(format!(
                    "ticket {ticket_id} is not a texture readback"
                )));
            };
            let status = map_status.as_ref().ok_or_else(|| {
                NativeKernelError::ReadbackFailed("ticket map was not begun".to_owned())
            })?;
            match status.lock().ok().and_then(|mut guard| guard.take()) {
                Some(res) => res,
                None => return Ok(None),
            }
        };
        let pending = self.pending_readbacks.remove(&ticket_id).ok_or_else(|| {
            NativeKernelError::ResourceNotFound(format!("readback ticket {ticket_id}"))
        })?;
        let PendingReadback::Texture {
            staging,
            width,
            height,
            unpadded_row,
            padded_row,
            format,
            ..
        } = pending
        else {
            return Err(NativeKernelError::ReadbackFailed(format!(
                "ticket {ticket_id} is not a texture readback"
            )));
        };
        map_res.map_err(|e| NativeKernelError::ReadbackFailed(format!("ticket map failed: {e}")))?;
        let slice = staging.slice(..);

        let mapped = slice.get_mapped_range().map_err(|e| {
            NativeKernelError::ReadbackFailed(format!("ticket get_mapped_range failed: {e}"))
        })?;
        let mut out = vec![0u8; (unpadded_row * height) as usize];
        for row in 0..height as usize {
            let src_off = row * padded_row as usize;
            let dst_off = row * unpadded_row as usize;
            out[dst_off..dst_off + unpadded_row as usize]
                .copy_from_slice(&mapped[src_off..src_off + unpadded_row as usize]);
        }
        drop(mapped);
        staging.unmap();
        Ok(Some((
            width,
            height,
            format_to_webgpu_str(format).to_owned(),
            out,
        )))
    }

    /// Destroys all pending/in-flight readback staging buffers and clears queued tickets.
    pub fn abort_in_flight_readbacks(&mut self) {
        for (_, rb) in self.pending_readbacks.drain() {
            rb.destroy_staging();
        }
    }

    /// Discards a single queued readback ticket and destroys its staging buffer.
    pub fn discard_readback_ticket(&mut self, ticket_id: u32) {
        if let Some(rb) = self.pending_readbacks.remove(&ticket_id) {
            rb.destroy_staging();
        }
    }

    /// Starts an asynchronous readback of `size` bytes from `buf_id` into a staging buffer,
    /// returning a synthetic ticket id for `poll_read_buffer`.
    pub fn begin_read_buffer(&mut self, buf_id: u32, size: u64) -> Result<u32, NativeKernelError> {
        let mut ticket_id = 0x8000_0001u32;
        while self.pending_readbacks.contains_key(&ticket_id) {
            ticket_id = ticket_id.wrapping_add(1).max(0x8000_0001);
        }
        self.begin_read_buffer_with_ticket(ticket_id, buf_id, size)?;
        Ok(ticket_id)
    }

    /// Starts an asynchronous readback of `size` bytes from `buf_id` using a caller-allocated
    /// ticket id so fire-and-forget async thread queuing requires no synchronous round-trip.
    pub fn begin_read_buffer_with_ticket(
        &mut self,
        ticket_id: u32,
        buf_id: u32,
        size: u64,
    ) -> Result<(), NativeKernelError> {
        let src = self
            .buffers
            .get(&buf_id)
            .ok_or_else(|| NativeKernelError::ResourceNotFound(format!("buffer {buf_id}")))?;
        let read_len = size.min(src.size()) as usize;
        if read_len == 0 {
            return Err(NativeKernelError::ReadbackFailed(
                "read_buffer requested 0 bytes".to_owned(),
            ));
        }
        let aligned_len = ((read_len + 3) & !3).max(4) as u64;
        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.buf-readback-async"),
            size: aligned_len,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.buf-readback-async-enc"),
            });
        encoder.copy_buffer_to_buffer(src, 0, &staging, 0, aligned_len);
        self.queue.submit(std::iter::once(encoder.finish()));

        let status: ReadbackMapStatus = std::sync::Arc::new(std::sync::Mutex::new(None));
        let status_cb = std::sync::Arc::clone(&status);
        staging.slice(..).map_async(wgpu::MapMode::Read, move |res| {
            if let Ok(mut guard) = status_cb.lock() {
                *guard = Some(res);
            }
        });
        if let Some(prev) = self.pending_readbacks.insert(
            ticket_id,
            PendingReadback::Buffer {
                staging,
                read_len,
                map_status: status,
            },
        ) {
            prev.destroy_staging();
        }
        Ok(())
    }

    /// Non-blockingly polls the device once and drains all ready buffer readbacks into a list of
    /// `(ticket_id, Result<Vec<u8>, String>)` pairs. Zero work when no buffer readbacks are pending.
    pub fn harvest_completed_buffer_readbacks(&mut self) -> Vec<(u32, Result<Vec<u8>, String>)> {
        if !self
            .pending_readbacks
            .values()
            .any(|rb| matches!(rb, PendingReadback::Buffer { .. }))
        {
            return Vec::new();
        }
        let _ = self.device.poll(wgpu::PollType::Poll);
        let mut ready: Vec<(u32, Result<(), wgpu::BufferAsyncError>)> = Vec::new();
        for (&ticket_id, rb) in &self.pending_readbacks {
            if let PendingReadback::Buffer { map_status, .. } = rb {
                if let Some(res) = map_status.lock().ok().and_then(|mut guard| guard.take()) {
                    ready.push((ticket_id, res));
                }
            }
        }
        let mut out = Vec::with_capacity(ready.len());
        for (ticket_id, map_res) in ready {
            let Some(PendingReadback::Buffer {
                staging, read_len, ..
            }) = self.pending_readbacks.remove(&ticket_id)
            else {
                continue;
            };
            let bytes_res = map_res
                .map_err(|e| format!("buffer readback map failed: {e}"))
                .and_then(|()| {
                    let slice = staging.slice(..);
                    let mapped = slice
                        .get_mapped_range()
                        .map_err(|e| format!("buffer readback get_mapped_range failed: {e}"))?;
                    let bytes = mapped[..read_len.min(mapped.len())].to_vec();
                    drop(mapped);
                    staging.unmap();
                    Ok(bytes)
                });
            staging.destroy();
            out.push((ticket_id, bytes_res));
        }
        out
    }

    /// Polls an asynchronous buffer readback begun with `begin_read_buffer`.
    pub fn poll_read_buffer(&mut self, ticket_id: u32) -> Result<Option<Vec<u8>>, NativeKernelError> {
        let _ = self.device.poll(wgpu::PollType::Poll);
        let map_res = {
            let pending = self.pending_readbacks.get(&ticket_id).ok_or_else(|| {
                NativeKernelError::ResourceNotFound(format!("buffer readback ticket {ticket_id}"))
            })?;
            let PendingReadback::Buffer { map_status, .. } = pending else {
                return Err(NativeKernelError::ReadbackFailed(format!(
                    "ticket {ticket_id} is not a buffer readback"
                )));
            };
            match map_status.lock().ok().and_then(|mut guard| guard.take()) {
                Some(res) => res,
                None => return Ok(None),
            }
        };
        let pending = self.pending_readbacks.remove(&ticket_id).ok_or_else(|| {
            NativeKernelError::ResourceNotFound(format!("buffer readback ticket {ticket_id}"))
        })?;
        let PendingReadback::Buffer {
            staging, read_len, ..
        } = pending
        else {
            return Err(NativeKernelError::ReadbackFailed(format!(
                "ticket {ticket_id} is not a buffer readback"
            )));
        };
        map_res.map_err(|e| {
            NativeKernelError::ReadbackFailed(format!("buffer readback map failed: {e}"))
        })?;
        let slice = staging.slice(..);
        let mapped = slice.get_mapped_range().map_err(|e| {
            NativeKernelError::ReadbackFailed(format!(
                "buffer readback get_mapped_range failed: {e}"
            ))
        })?;
        let out = mapped[..read_len.min(mapped.len())].to_vec();
        drop(mapped);
        staging.unmap();
        staging.destroy();
        Ok(Some(out))
    }

    /// Starts an asynchronous readback of the 4 atomic GPU cull counters
    /// (`[earlyVisible, earlyCulled, lateDisoccluded, lateOccluded]`), returning a ticket id
    /// consumed by `poll_read_buffer`.
    pub fn begin_hzb_read_cull_counters(&mut self) -> Result<u32, NativeKernelError> {
        let src = self
            .hzb_occlusion
            .as_ref()
            .and_then(|h| h.occluded_flags_buffer())
            .ok_or_else(|| {
                NativeKernelError::ResourceNotFound("hzb occluded_flags buffer".to_owned())
            })?;
        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.hzb.counters.readback"),
            size: CULL_COUNTER_BYTES,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.hzb.counters.copy"),
            });
        encoder.copy_buffer_to_buffer(src, 0, &staging, 0, CULL_COUNTER_BYTES);
        self.queue.submit(std::iter::once(encoder.finish()));

        let status: ReadbackMapStatus = std::sync::Arc::new(std::sync::Mutex::new(None));
        let status_cb = std::sync::Arc::clone(&status);
        staging.slice(..).map_async(wgpu::MapMode::Read, move |res| {
            if let Ok(mut guard) = status_cb.lock() {
                *guard = Some(res);
            }
        });
        let mut ticket_id = 0x8000_0001u32;
        while self.pending_readbacks.contains_key(&ticket_id) {
            ticket_id = ticket_id.wrapping_add(1).max(0x8000_0001);
        }
        self.pending_readbacks.insert(
            ticket_id,
            PendingReadback::Buffer {
                staging,
                read_len: CULL_COUNTER_BYTES as usize,
                map_status: status,
            },
        );
        Ok(ticket_id)
    }

    /// Starts an asynchronous readback of a single `r32float` mip level of `prev_hzb`,
    /// returning a ticket id consumed by `poll_readback_ticket`.
    pub fn begin_hzb_read_prev_mip(&mut self, mip_level: u32) -> Result<u32, NativeKernelError> {
        let (tex, info) = self
            .hzb_occlusion
            .as_ref()
            .and_then(|h| h.prev_hzb_texture())
            .ok_or_else(|| NativeKernelError::ResourceNotFound("prev_hzb pyramid".to_owned()))?;
        if mip_level >= info.mip_count {
            return Err(NativeKernelError::ResourceNotFound(format!(
                "prev_hzb mip {mip_level} (mip_count={})",
                info.mip_count
            )));
        }
        let mip_w = (info.width >> mip_level).max(1);
        let mip_h = (info.height >> mip_level).max(1);
        let unpadded_row = mip_w * 4;
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded_row = ((unpadded_row + align - 1) / align) * align;
        let total_bytes = u64::from(padded_row) * u64::from(mip_h);

        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.hzb.mip.readback"),
            size: total_bytes,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.hzb.mip.copy"),
            });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: tex,
                mip_level,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_row),
                    rows_per_image: Some(mip_h),
                },
            },
            wgpu::Extent3d {
                width: mip_w,
                height: mip_h,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit(std::iter::once(encoder.finish()));

        let status: ReadbackMapStatus = std::sync::Arc::new(std::sync::Mutex::new(None));
        let status_cb = std::sync::Arc::clone(&status);
        staging.slice(..).map_async(wgpu::MapMode::Read, move |res| {
            if let Ok(mut guard) = status_cb.lock() {
                *guard = Some(res);
            }
        });
        let mut ticket_id = 0x8000_0001u32;
        while self.pending_readbacks.contains_key(&ticket_id) {
            ticket_id = ticket_id.wrapping_add(1).max(0x8000_0001);
        }
        self.pending_readbacks.insert(
            ticket_id,
            PendingReadback::Texture {
                staging,
                width: mip_w,
                height: mip_h,
                unpadded_row,
                padded_row,
                format: wgpu::TextureFormat::R32Float,
                map_status: Some(status),
            },
        );
        Ok(ticket_id)
    }
}
