//! Hardware Ray Tracing (`EXPERIMENTAL_RAY_QUERY`), Windows DX12 DXC probing, and mesh buffer
//! lifecycle methods for `WgpuKernelExecutor`.

use super::executor_types::{align4_bytes, stream_requests_scene_accel, NativeMesh};
use super::WgpuKernelExecutor;
#[cfg(not(target_arch = "wasm32"))]
use crate::scene_accel::{compute_mesh_face_normals, decode_index_u32};
use crate::scene_accel::{RayQueryCaps, SceneAccelStats, SceneRtCullConfig};
use crate::types::{NativeKernelError, NativeMeshDesc};
use forgeax_render_kernel_core::scene::RetainedRenderScene;

impl WgpuKernelExecutor {
    /// Configures DX12 backend options on Windows, probing adjacent, Windows SDK, and `PATH`
    /// `dxcompiler.dll` so DXC / Ray Query (SM 6.5+) activate automatically while honoring env
    /// overrides and warning loudly if legacy FXC fallback is forced.
    #[cfg(target_os = "windows")]
    pub fn configure_windows_dx12_options(dx12: &mut wgpu::Dx12BackendOptions) {
        static WARNED_FXC_FALLBACK: std::sync::atomic::AtomicBool =
            std::sync::atomic::AtomicBool::new(false);
        let env_compiler = std::env::var_os("WGPU_DX12_COMPILER");
        if env_compiler.is_none() {
            if let Some(dxc_path) = Self::find_windows_dxc_dll() {
                dx12.shader_compiler = wgpu::Dx12Compiler::DynamicDxc { dxc_path };
            }
        }
        *dx12 = dx12.clone().with_env();
        if matches!(dx12.shader_compiler, wgpu::Dx12Compiler::Fxc)
            && !env_compiler
                .as_ref()
                .is_some_and(|v| v.to_string_lossy().eq_ignore_ascii_case("fxc"))
            && !WARNED_FXC_FALLBACK.swap(true, std::sync::atomic::Ordering::Relaxed)
        {
            eprintln!(
                "[forgeax-wgpu] WARNING: DX12 dxcompiler.dll not found; falling back to legacy FXC \
                 (slow shader compilation and SM 5.x loop/gradient limits). Ship dxcompiler.dll + \
                 dxil.dll next to the executable or install Windows 10/11 SDK."
            );
        }
    }

    #[cfg(target_os = "windows")]
    fn find_windows_dxc_dll() -> Option<String> {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let candidate = dir.join("dxcompiler.dll");
                if candidate.is_file() {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
        let kits_root = std::path::Path::new(r"C:\Program Files (x86)\Windows Kits\10\bin");
        if let Ok(entries) = std::fs::read_dir(kits_root) {
            let mut versions: Vec<std::path::PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            versions.sort();
            for dir in versions.into_iter().rev() {
                let candidate = dir.join("x64").join("dxcompiler.dll");
                if candidate.is_file() {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
        if let Some(path_var) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let candidate = dir.join("dxcompiler.dll");
                if candidate.is_file() {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            }
        }
        None
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn select_device_features_from(
        supported: wgpu::Features,
        backend: wgpu::Backend,
    ) -> (wgpu::Features, wgpu::ExperimentalFeatures) {
        let compression_mask = wgpu::Features::TEXTURE_COMPRESSION_BC
            | wgpu::Features::TEXTURE_COMPRESSION_ETC2
            | wgpu::Features::TEXTURE_COMPRESSION_ASTC;
        let optional_runtime_mask = wgpu::Features::INDIRECT_FIRST_INSTANCE
            | wgpu::Features::TIMESTAMP_QUERY
            | wgpu::Features::FLOAT32_FILTERABLE
            | wgpu::Features::SHADER_F16;
        let mut required_features = supported & (compression_mask | optional_runtime_mask);
        if supported.contains(wgpu::Features::PIPELINE_CACHE) {
            required_features |= wgpu::Features::PIPELINE_CACHE;
        }
        if supported.contains(wgpu::Features::RG11B10UFLOAT_RENDERABLE) {
            required_features |= wgpu::Features::RG11B10UFLOAT_RENDERABLE;
        }
        if supported.contains(wgpu::Features::DEPTH32FLOAT_STENCIL8) {
            required_features |= wgpu::Features::DEPTH32FLOAT_STENCIL8;
        }
        if supported.contains(wgpu::Features::MULTIVIEW) {
            required_features |= wgpu::Features::MULTIVIEW;
        }
        if supported.contains(wgpu::Features::PRIMITIVE_INDEX) {
            required_features |= wgpu::Features::PRIMITIVE_INDEX;
        }
        if backend == wgpu::Backend::Vulkan
            && supported.contains(wgpu::Features::PASSTHROUGH_SHADERS)
        {
            required_features |= wgpu::Features::PASSTHROUGH_SHADERS;
        }
        let rt_mask = wgpu::Features::EXPERIMENTAL_RAY_QUERY;
        // Mobile GPUs (iOS/Android) do not run desktop HWRT passes; disabling ray query avoids
        // eagerly retaining per-mesh CPU triangle/normal tables (~50-150 MiB) and BLAS_INPUT flags.
        let allow_ray_query = !cfg!(any(target_os = "ios", target_os = "android"));
        let experimental_features = if allow_ray_query && supported.contains(rt_mask) {
            required_features |= rt_mask;
            // SAFETY: Adapter explicitly reported EXPERIMENTAL_RAY_QUERY.
            unsafe { wgpu::ExperimentalFeatures::enabled() }
        } else {
            wgpu::ExperimentalFeatures::disabled()
        };
        (required_features, experimental_features)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn select_device_features(
        adapter: &wgpu::Adapter,
    ) -> (wgpu::Features, wgpu::ExperimentalFeatures) {
        Self::select_device_features_from(adapter.features(), adapter.get_info().backend)
    }

    pub fn create_mesh(
        &mut self,
        mesh_id: u32,
        desc: &NativeMeshDesc,
        vertex_bytes: &[u8],
        index_bytes: Option<&[u8]>,
    ) {
        let rt_usage = if self.ray_query_supported() {
            wgpu::BufferUsages::BLAS_INPUT | wgpu::BufferUsages::COPY_SRC
        } else if cfg!(all(feature = "rhi-debug", not(target_arch = "wasm32"))) {
            wgpu::BufferUsages::COPY_SRC
        } else {
            wgpu::BufferUsages::empty()
        };
        let vb_size = ((vertex_bytes.len() + 3) & !3).max(4) as u64;
        let vb_label = desc
            .label
            .as_deref()
            .map(|l| format!("{l}.vb"))
            .unwrap_or_else(|| "kernel.mesh.vb".to_owned());
        let vb = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(&vb_label),
            size: vb_size,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST | rt_usage,
            mapped_at_creation: false,
        });
        if !vertex_bytes.is_empty() {
            self.queue.write_buffer(&vb, 0, &align4_bytes(vertex_bytes));
            self.note_staging_write(vb_size);
        }

        let mut ib_staged_bytes = 0u64;
        let ib = index_bytes.and_then(|ib_bytes| {
            if ib_bytes.is_empty() {
                return None;
            }
            let ib_size = ((ib_bytes.len() + 3) & !3).max(4) as u64;
            let ib_label = desc
                .label
                .as_deref()
                .map(|l| format!("{l}.ib"))
                .unwrap_or_else(|| "kernel.mesh.ib".to_owned());
            let buf = self.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(&ib_label),
                size: ib_size,
                usage: wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST | rt_usage,
                mapped_at_creation: false,
            });
            self.queue.write_buffer(&buf, 0, &align4_bytes(ib_bytes));
            ib_staged_bytes = ib_size;
            Some(buf)
        });
        if ib_staged_bytes > 0 {
            self.note_staging_write(ib_staged_bytes);
        }

        let vertex_stride = if desc.vertex_count > 0 {
            (vertex_bytes.len() / desc.vertex_count as usize) as u64
        } else {
            0
        };
        // Avoid eagerly retaining per-mesh CPU RT triangle/normal tables (~100-150 MiB in large
        // scenes) until the scene actually requests hardware ray queries; pre-existing meshes are
        // lazily hydrated from GPU VB/IB (`COPY_SRC`) on the first RT frame.
        #[cfg(not(target_arch = "wasm32"))]
        let (rt_indices, rt_face_normals) = if self.ray_query_supported() && self.scene_accel_ever_used {
            let idx = index_bytes.and_then(|ib_bytes| {
                decode_index_u32(ib_bytes, desc.index_count, desc.is_uint32_index)
            });
            let normals = compute_mesh_face_normals(
                vertex_bytes,
                desc.vertex_count,
                vertex_stride,
                idx.as_deref(),
                desc.topology,
            );
            (idx, normals)
        } else {
            (None, None)
        };
        self.scene_accel.remove_mesh(mesh_id);
        self.meshes.insert(
            mesh_id,
            NativeMesh {
                vb,
                ib,
                vertex_count: desc.vertex_count,
                vertex_pos_offset: 0,
                vertex_stride,
                raw_vertex_stride: vertex_stride,
                index_count: desc.index_count,
                is_uint32_index: desc.is_uint32_index,
                topology: desc.topology,
                version: 1,
                #[cfg(not(target_arch = "wasm32"))]
                rt_indices,
                #[cfg(not(target_arch = "wasm32"))]
                rt_face_normals,
            },
        );
        self.pso_prewarm_resource_gen = self.pso_prewarm_resource_gen.wrapping_add(1);
    }

    pub fn register_mesh_buffers(
        &mut self,
        mesh_id: u32,
        vb: wgpu::Buffer,
        ib: Option<wgpu::Buffer>,
    ) {
        self.scene_accel.remove_mesh(mesh_id);
        self.meshes.insert(
            mesh_id,
            NativeMesh {
                vb,
                ib,
                vertex_count: 0,
                vertex_pos_offset: 0,
                vertex_stride: 0,
                raw_vertex_stride: 0,
                index_count: 0,
                is_uint32_index: false,
                topology: 0,
                version: 1,
                #[cfg(not(target_arch = "wasm32"))]
                rt_indices: None,
                #[cfg(not(target_arch = "wasm32"))]
                rt_face_normals: None,
            },
        );
    }

    pub fn update_mesh_vertices(
        &mut self,
        mesh_id: u32,
        vertex_bytes: &[u8],
    ) -> Result<(), NativeKernelError> {
        let rq_enabled = self.ray_query_supported();
        let rt_active = rq_enabled && self.scene_accel_ever_used;
        let rt_usage = if rq_enabled {
            wgpu::BufferUsages::BLAS_INPUT | wgpu::BufferUsages::COPY_SRC
        } else {
            wgpu::BufferUsages::empty()
        };
        let Some(mesh) = self.meshes.get_mut(&mesh_id) else {
            return Err(NativeKernelError::ResourceNotFound(format!(
                "mesh {mesh_id}"
            )));
        };
        if vertex_bytes.is_empty() {
            return Ok(());
        }
        let aligned = align4_bytes(vertex_bytes);
        let needed = aligned.len() as u64;
        let mut replaced_vb_bytes = 0u64;
        if needed > mesh.vb.size() {
            let old_vb = std::mem::replace(
                &mut mesh.vb,
                self.device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("kernel.mesh.vb.resized"),
                    size: needed,
                    usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST | rt_usage,
                    mapped_at_creation: false,
                }),
            );
            replaced_vb_bytes = old_vb.size();
            self.frame_batch.defer_or_destroy_buffer(old_vb);
            self.queue.write_buffer(&mesh.vb, 0, &aligned);
            let total_stride = if mesh.raw_vertex_stride > 0 {
                mesh.raw_vertex_stride
            } else {
                mesh.vertex_stride
            };
            if total_stride > 0 {
                mesh.vertex_count = (vertex_bytes.len() as u64 / total_stride) as u32;
            }
        } else {
            self.queue.write_buffer(&mesh.vb, 0, &aligned);
        }
        #[cfg(not(target_arch = "wasm32"))]
        if rt_active {
            mesh.rt_face_normals = crate::scene_accel::compute_mesh_face_normals_at(
                vertex_bytes,
                mesh.vertex_count,
                mesh.vertex_pos_offset,
                mesh.vertex_stride,
                mesh.rt_indices.as_deref(),
                mesh.topology,
            );
        }
        mesh.version = mesh.version.wrapping_add(1);
        if replaced_vb_bytes > 0 {
            self.note_destroyed_gpu_bytes(replaced_vb_bytes);
        }
        self.note_staging_write(needed);
        Ok(())
    }

    pub fn update_mesh_indices(
        &mut self,
        mesh_id: u32,
        index_bytes: &[u8],
        byte_offset: u64,
    ) -> Result<(), NativeKernelError> {
        let rt_usage = if self.ray_query_supported() {
            wgpu::BufferUsages::BLAS_INPUT | wgpu::BufferUsages::COPY_SRC
        } else if cfg!(all(feature = "rhi-debug", not(target_arch = "wasm32"))) {
            wgpu::BufferUsages::COPY_SRC
        } else {
            wgpu::BufferUsages::empty()
        };
        let Some(mesh) = self.meshes.get_mut(&mesh_id) else {
            return Err(NativeKernelError::ResourceNotFound(format!(
                "mesh {mesh_id}"
            )));
        };
        if index_bytes.is_empty() {
            return Ok(());
        }
        if byte_offset % 4 != 0 {
            return Err(NativeKernelError::CoreError(format!(
                "update_mesh_indices byte_offset {byte_offset} must be 4-byte aligned"
            )));
        }
        let aligned = align4_bytes(index_bytes);
        let write_len = aligned.len() as u64;
        let end = byte_offset.saturating_add(write_len);
        if let Some(ref ib) = mesh.ib {
            if end <= ib.size() {
                self.queue.write_buffer(ib, byte_offset, &aligned);
                mesh.version = mesh.version.wrapping_add(1);
                self.note_staging_write(write_len);
                return Ok(());
            }
        }
        if byte_offset != 0 {
            return Err(NativeKernelError::CoreError(format!(
                "update_mesh_indices range [{byte_offset}..{end}) exceeds index buffer size"
            )));
        }
        let ib = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.mesh.ib.resized"),
            size: end.max(4),
            usage: wgpu::BufferUsages::INDEX | wgpu::BufferUsages::COPY_DST | rt_usage,
            mapped_at_creation: false,
        });
        self.queue.write_buffer(&ib, 0, &aligned);
        let replaced_ib_bytes = if let Some(old_ib) = mesh.ib.replace(ib) {
            let sz = old_ib.size();
            self.frame_batch.defer_or_destroy_buffer(old_ib);
            sz
        } else {
            0
        };
        let idx_bytes: u64 = if mesh.is_uint32_index { 4 } else { 2 };
        mesh.index_count = (index_bytes.len() as u64 / idx_bytes) as u32;
        mesh.version = mesh.version.wrapping_add(1);
        if replaced_ib_bytes > 0 {
            self.note_destroyed_gpu_bytes(replaced_ib_bytes);
        }
        self.note_staging_write(write_len);
        Ok(())
    }

    pub fn destroy_mesh(&mut self, mesh_id: u32) {
        if let Some(mesh) = self.meshes.remove(&mesh_id) {
            let bytes = mesh.vb.size() + mesh.ib.as_ref().map_or(0, |b| b.size());
            self.frame_batch.defer_or_destroy_buffer(mesh.vb);
            if let Some(ib) = mesh.ib {
                self.frame_batch.defer_or_destroy_buffer(ib);
            }
            self.scene_accel.remove_mesh(mesh_id);
            self.note_destroyed_gpu_bytes(bytes);
        } else {
            self.scene_accel.remove_mesh(mesh_id);
        }
    }

    pub fn ray_query_supported(&self) -> bool {
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.device
                .features()
                .contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY)
        }
        #[cfg(target_arch = "wasm32")]
        {
            false
        }
    }

    pub fn ray_query_caps(&self) -> RayQueryCaps {
        let supported = self.ray_query_supported();
        if !supported {
            return RayQueryCaps::default();
        }
        let limits = self.device.limits();
        RayQueryCaps {
            supported: true,
            max_blas_primitive_count: limits.max_blas_primitive_count,
            max_blas_geometry_count: limits.max_blas_geometry_count,
            max_tlas_instance_count: limits.max_tlas_instance_count,
        }
    }

    pub fn scene_accel_stats(&self) -> SceneAccelStats {
        self.scene_accel.stats()
    }

    pub fn set_rt_cull_config(&mut self, config: SceneRtCullConfig) {
        self.scene_accel.set_cull_config(config);
    }

    /// Lazily hydrates `rt_indices` and `rt_face_normals` from GPU vertex/index buffers for meshes
    /// created before hardware ray queries were first requested.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn ensure_rt_mesh_tables(&mut self, mesh_ids: &[u32]) {
        struct PendingHydration {
            mesh_id: u32,
            vb_offset: u64,
            vb_size: u64,
            ib_offset: u64,
            ib_size: u64,
        }
        let mut pending = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut total_bytes = 0u64;
        for &mesh_id in mesh_ids {
            if !seen.insert(mesh_id) {
                continue;
            }
            let Some(mesh) = self.meshes.get(&mesh_id) else {
                continue;
            };
            if mesh.rt_face_normals.is_some()
                || mesh.vertex_count == 0
                || mesh.vertex_stride < 12
                || !mesh.vb.usage().contains(wgpu::BufferUsages::COPY_SRC)
            {
                continue;
            }
            let vb_size = mesh.vertex_pos_offset.saturating_add(u64::from(mesh.vertex_count) * mesh.vertex_stride).min(mesh.vb.size());
            let vb_copy = (vb_size + 3) & !3;
            if vb_copy == 0 || vb_copy > mesh.vb.size() {
                continue;
            }
            let vb_offset = total_bytes;
            total_bytes = total_bytes.saturating_add(vb_copy);
            let (ib_offset, ib_size) = if let Some(ref ib) = mesh.ib {
                if mesh.index_count > 0 && ib.usage().contains(wgpu::BufferUsages::COPY_SRC) {
                    let elem = if mesh.is_uint32_index { 4u64 } else { 2u64 };
                    let raw = (u64::from(mesh.index_count) * elem).min(ib.size());
                    let copy = ((raw + 3) & !3).min(ib.size());
                    let off = total_bytes;
                    total_bytes = total_bytes.saturating_add(copy);
                    (off, copy)
                } else {
                    (0, 0)
                }
            } else {
                (0, 0)
            };
            pending.push(PendingHydration {
                mesh_id,
                vb_offset,
                vb_size: vb_copy,
                ib_offset,
                ib_size,
            });
        }
        if pending.is_empty() || total_bytes == 0 {
            return;
        }
        let staging = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("kernel.rt.lazy-hydrate.staging"),
            size: total_bytes,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.rt.lazy-hydrate"),
            });
        for item in &pending {
            if let Some(mesh) = self.meshes.get(&item.mesh_id) {
                encoder.copy_buffer_to_buffer(&mesh.vb, 0, &staging, item.vb_offset, item.vb_size);
                if item.ib_size > 0 {
                    if let Some(ref ib) = mesh.ib {
                        encoder.copy_buffer_to_buffer(ib, 0, &staging, item.ib_offset, item.ib_size);
                    }
                }
            }
        }
        self.queue.submit(std::iter::once(encoder.finish()));
        let slice = staging.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        self.poll_device_sync();
        if matches!(rx.recv(), Ok(Ok(()))) {
            if let Ok(data) = slice.get_mapped_range() {
                for item in &pending {
                    if let Some(mesh) = self.meshes.get_mut(&item.mesh_id) {
                        let vb_slice =
                            &data[item.vb_offset as usize..(item.vb_offset + item.vb_size) as usize];
                        let idx = if item.ib_size > 0 {
                            let ib_slice =
                                &data[item.ib_offset as usize..(item.ib_offset + item.ib_size) as usize];
                            decode_index_u32(ib_slice, mesh.index_count, mesh.is_uint32_index)
                        } else {
                            None
                        };
                        mesh.rt_face_normals = crate::scene_accel::compute_mesh_face_normals_at(
                            vb_slice,
                            mesh.vertex_count,
                            mesh.vertex_pos_offset,
                            mesh.vertex_stride,
                            idx.as_deref(),
                            mesh.topology,
                        );
                        mesh.rt_indices = idx;
                    }
                }
                drop(data);
            }
            staging.unmap();
        }
        staging.destroy();
    }

    /// Lazily stages BLAS/TLAS updates from `RetainedRenderScene` if (and only if) the frame's
    /// physical command stream binds scene RT acceleration resources.
    pub fn prepare_scene_acceleration(&mut self, scene: &RetainedRenderScene, phys_cmds: &[u32]) {
        if !stream_requests_scene_accel(phys_cmds) {
            self.scene_accel_requested_this_frame = false;
            return;
        }
        self.scene_accel_requested_this_frame = true;
        self.scene_accel_ever_used = true;
        #[cfg(not(target_arch = "wasm32"))]
        {
            let caps = self.ray_query_caps();
            if !caps.supported {
                return;
            }
            let obj_count = scene.object_count();
            if obj_count > 0 {
                self.ensure_rt_mesh_tables(&scene.mesh_ids[..obj_count]);
            }
            let reallocated = self.scene_accel.stage_from_scene(
                &self.device,
                &self.queue,
                &self.meshes,
                &self.materials,
                &self.textures,
                scene,
                caps,
            );
            if reallocated {
                self.invalidate_frame_bg_cache();
            }
        }
        #[cfg(target_arch = "wasm32")]
        let _ = scene;
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::WgpuKernelExecutor;

    #[test]
    fn select_device_features_requests_optional_runtime_features() {
        let optional_four = wgpu::Features::INDIRECT_FIRST_INSTANCE
            | wgpu::Features::TIMESTAMP_QUERY
            | wgpu::Features::FLOAT32_FILTERABLE
            | wgpu::Features::SHADER_F16;
        let supported = optional_four
            | wgpu::Features::DEPTH32FLOAT_STENCIL8
            | wgpu::Features::RG11B10UFLOAT_RENDERABLE;
        let (selected, _) =
            WgpuKernelExecutor::select_device_features_from(supported, wgpu::Backend::Metal);
        assert!(selected.contains(wgpu::Features::INDIRECT_FIRST_INSTANCE));
        assert!(selected.contains(wgpu::Features::TIMESTAMP_QUERY));
        assert!(selected.contains(wgpu::Features::FLOAT32_FILTERABLE));
        assert!(selected.contains(wgpu::Features::SHADER_F16));
        assert!(selected.contains(wgpu::Features::DEPTH32FLOAT_STENCIL8));
        assert!(selected.contains(wgpu::Features::RG11B10UFLOAT_RENDERABLE));

        let partial = wgpu::Features::FLOAT32_FILTERABLE;
        let (selected_partial, _) =
            WgpuKernelExecutor::select_device_features_from(partial, wgpu::Backend::Metal);
        assert!(selected_partial.contains(wgpu::Features::FLOAT32_FILTERABLE));
        assert!(!selected_partial.contains(wgpu::Features::INDIRECT_FIRST_INSTANCE));
        assert!(!selected_partial.contains(wgpu::Features::TIMESTAMP_QUERY));
        assert!(!selected_partial.contains(wgpu::Features::SHADER_F16));
    }
}
