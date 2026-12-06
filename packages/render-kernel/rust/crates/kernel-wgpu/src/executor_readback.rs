//! Synchronous pool-texture and buffer readback methods for `WgpuKernelExecutor`.

#[cfg(not(target_arch = "wasm32"))]
use super::{bytes_per_pixel, WgpuKernelExecutor};
#[cfg(not(target_arch = "wasm32"))]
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
