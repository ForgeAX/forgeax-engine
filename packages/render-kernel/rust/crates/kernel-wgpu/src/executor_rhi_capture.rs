//! RHI `.rhitape` v7 capture hooks and traceable resource constructors for `WgpuKernelExecutor`.

use super::WgpuKernelExecutor;
use crate::types::NativeKernelError;

#[inline]
pub(crate) fn create_traceable_buffer(
    device: &wgpu::Device,
    desc: &wgpu::BufferDescriptor<'_>,
) -> wgpu::Buffer {
    #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
    {
        let mappable = desc
            .usage
            .intersects(wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::MAP_WRITE);
        if !mappable && !desc.usage.contains(wgpu::BufferUsages::COPY_SRC) {
            let mut promoted = desc.clone();
            promoted.usage |= wgpu::BufferUsages::COPY_SRC;
            return device.create_buffer(&promoted);
        }
    }
    device.create_buffer(desc)
}

#[inline]
pub(crate) fn create_traceable_texture<'a>(
    device: &wgpu::Device,
    desc: &wgpu::TextureDescriptor<'a>,
) -> wgpu::Texture {
    #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
    {
        let can_copy_src = desc.sample_count <= 1
            && !desc.usage.contains(wgpu::TextureUsages::TRANSIENT_ATTACHMENT)
            && !desc.usage.contains(wgpu::TextureUsages::COPY_SRC);
        if can_copy_src {
            let mut promoted = desc.clone();
            promoted.usage |= wgpu::TextureUsages::COPY_SRC;
            return device.create_texture(&promoted);
        }
    }
    device.create_texture(desc)
}

impl WgpuKernelExecutor {
    pub fn begin_rhi_capture_frame_scope(&mut self) {
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        {
            let prev = self.rhi_capture_scope_depth;
            self.rhi_capture_scope_depth = prev.saturating_add(1);
            if prev == 0 {
                if let Some(ref rec) = self.rhi_tape_recorder {
                    rec.on_frame_begin(&self.device, &self.queue);
                }
            }
        }
    }

    pub fn end_rhi_capture_frame_scope(&mut self) {
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        {
            if self.rhi_capture_scope_depth > 0 {
                self.rhi_capture_scope_depth -= 1;
                if self.rhi_capture_scope_depth == 0 {
                    if let Some(ref rec) = self.rhi_tape_recorder {
                        rec.on_frame_end(&self.device, &self.queue);
                    }
                }
            }
        }
    }

    pub fn arm_rhi_capture(&self, options_json: &str) -> Result<u64, NativeKernelError> {
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        {
            let Some(ref rec) = self.rhi_tape_recorder else {
                return Err(NativeKernelError::CoreError(
                    "RHI tape recorder is not installed on this executor".to_owned(),
                ));
            };
            return rec
                .arm_from_json(options_json)
                .map_err(NativeKernelError::CoreError);
        }
        #[cfg(not(all(feature = "rhi-debug", not(target_arch = "wasm32"))))]
        {
            let _ = options_json;
            Err(NativeKernelError::CoreError(
                "native runtime was built without feature 'rhi-debug'".to_owned(),
            ))
        }
    }

    pub fn take_rhi_capture(&self, capture_id: u64) -> Result<Option<Vec<u8>>, NativeKernelError> {
        #[cfg(all(feature = "rhi-debug", not(target_arch = "wasm32")))]
        {
            let Some(ref rec) = self.rhi_tape_recorder else {
                return Err(NativeKernelError::CoreError(
                    "RHI tape recorder is not installed on this executor".to_owned(),
                ));
            };
            return match rec.take_capture(capture_id) {
                None => Ok(None),
                Some(Ok(bytes)) => Ok(Some(bytes)),
                Some(Err(err)) => Err(NativeKernelError::CoreError(err)),
            };
        }
        #[cfg(not(all(feature = "rhi-debug", not(target_arch = "wasm32"))))]
        {
            let _ = capture_id;
            Err(NativeKernelError::CoreError(
                "native runtime was built without feature 'rhi-debug'".to_owned(),
            ))
        }
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::WgpuKernelExecutor;
    use crate::thread::DedicatedNativeRenderThread;

    #[test]
    fn rhi_capture_contract_and_idle_frame_scope_overhead() {
        let Ok(rt) = DedicatedNativeRenderThread::spawn_headless(2) else {
            return;
        };
        #[cfg(not(feature = "rhi-debug"))]
        {
            let err = rt.arm_rhi_capture("{}".to_owned()).unwrap_err();
            assert!(err.to_string().contains("without feature 'rhi-debug'"));
        }
        #[cfg(feature = "rhi-debug")]
        for frame_id in [1, 2] {
            use forgeax_rhi_tape_recorder::codec::{TAPE_MAGIC, TAPE_PREAMBLE_BYTES};
            let cap_id = rt.arm_rhi_capture(r#"{"frames":1}"#.to_owned()).unwrap();
            assert!(cap_id >= 1);
            assert!(rt.take_rhi_capture(cap_id).unwrap().is_none());
            let receipt = if frame_id == 1 {
                rt.begin_frame(frame_id, 16, 16).unwrap();
                rt.submit_frame_sync(vec![], vec![]).unwrap()
            } else {
                rt.enqueue_frame(frame_id, 16, 16, None, vec![], vec![], vec![])
                    .unwrap();
                rt.finish_frame(true).unwrap().unwrap()
            };
            assert_eq!(receipt.frame_id, frame_id);
            let bytes = rt
                .take_rhi_capture(cap_id)
                .unwrap()
                .expect("completed .rhitape bytes");
            assert_eq!(&bytes[..TAPE_MAGIC.len()], TAPE_MAGIC);
            let json_len = u32::from_le_bytes(bytes[7..11].try_into().unwrap()) as usize;
            let payload_len = u32::from_le_bytes(bytes[11..15].try_into().unwrap()) as usize;
            let end = TAPE_PREAMBLE_BYTES + json_len;
            assert_eq!(bytes.len(), end + payload_len);
            let index: serde_json::Value =
                serde_json::from_slice(&bytes[TAPE_PREAMBLE_BYTES..end]).unwrap();
            let events = index["events"].as_array().unwrap();
            assert_eq!(index["header"]["eventCount"], events.len());
            let marks: Vec<_> = events.iter().filter(|e| e["kind"] == "frameMark").collect();
            assert_eq!(marks.len(), 1);
            assert_eq!(marks[0]["frameIdx"], 0);
        }

        // Measure 500 steady-state CPU frame batch scopes + buffer writes on executor.
        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let buf = exec.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("bench.ubo"),
            size: 256,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let payload = [0x5au8; 256];
        for _ in 0..20 {
            exec.begin_frame_batch();
            exec.queue.write_buffer(&buf, 0, &payload);
            exec.end_frame_batch();
        }
        let t0 = std::time::Instant::now();
        for _ in 0..500 {
            exec.begin_frame_batch();
            exec.queue.write_buffer(&buf, 0, &payload);
            exec.end_frame_batch();
        }
        let elapsed_us = t0.elapsed().as_secs_f64() * 1e6 / 500.0;
        println!(
            "[rhi-capture-overhead] rhi_debug={} per_frame_cpu_us={:.3}",
            cfg!(feature = "rhi-debug"),
            elapsed_us
        );
    }
}
