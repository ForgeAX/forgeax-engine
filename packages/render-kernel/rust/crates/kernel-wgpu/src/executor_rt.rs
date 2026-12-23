//! Hardware Ray Tracing (`EXPERIMENTAL_RAY_QUERY`), Windows DX12 DXC probing, and mesh buffer
//! lifecycle methods for `WgpuKernelExecutor`.

#[cfg(not(target_arch = "wasm32"))]
use super::executor_types::scan_pre_rt_written_external_vbs;
use super::executor_types::{align4_bytes, stream_requests_scene_accel, NativeMesh};
use super::WgpuKernelExecutor;
#[cfg(not(target_arch = "wasm32"))]
use crate::scene_accel::{
    compute_mesh_rt_triangles, decode_index_u32, SCENE_RT_TEX_TABLE_SIZE,
};
use crate::scene_accel::{RayQueryCaps, SceneAccelStats, SceneRtCullConfig};
use crate::types::{NativeKernelError, NativeMeshDesc};
use forgeax_render_kernel_core::scene::RetainedRenderScene;

impl WgpuKernelExecutor {
    // A packed visibility word needs both scalar u64 operations and image atomics.
    // Request the complete set or leave the existing hardware path unchanged.
    #[cfg(not(target_arch = "wasm32"))]
    fn texture_atomic64_features() -> wgpu::Features {
        wgpu::Features::SHADER_INT64
            | wgpu::Features::TEXTURE_ATOMIC
            | wgpu::Features::TEXTURE_INT64_ATOMIC
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn supports_texture_atomic64(&self) -> bool {
        let Some(adapter) = &self.adapter else {
            return false;
        };
        let flags = adapter.get_downlevel_capabilities().flags;
        let limits = self.device.limits();
        self.device.features().contains(Self::texture_atomic64_features())
            && Self::supports_compute_for_caps(Some(flags), &limits)
            && flags.contains(wgpu::DownlevelFlags::FRAGMENT_WRITABLE_STORAGE)
            && limits.max_storage_textures_per_shader_stage > 0
    }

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
        let atomic64 = Self::texture_atomic64_features();
        if supported.contains(atomic64) {
            required_features |= atomic64;
        }
        if backend == wgpu::Backend::Vulkan
            && supported.contains(wgpu::Features::PASSTHROUGH_SHADERS)
        {
            required_features |= wgpu::Features::PASSTHROUGH_SHADERS;
        }
        let rt_mask = wgpu::Features::EXPERIMENTAL_RAY_QUERY;
        let bindless_mask = wgpu::Features::TEXTURE_BINDING_ARRAY
            | wgpu::Features::SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING;
        // Mobile GPUs (iOS/Android) do not run desktop HWRT passes; disabling ray query avoids
        // eagerly retaining per-mesh CPU triangle/normal tables (~50-150 MiB) and BLAS_INPUT flags.
        let allow_ray_query = !cfg!(any(target_os = "ios", target_os = "android"));
        if allow_ray_query && supported.contains(bindless_mask) {
            required_features |= bindless_mask;
            if supported.contains(wgpu::Features::PARTIALLY_BOUND_BINDING_ARRAY) {
                required_features |= wgpu::Features::PARTIALLY_BOUND_BINDING_ARRAY;
            }
        }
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

    #[inline]
    fn mesh_extra_buffer_usage(&self) -> wgpu::BufferUsages {
        let mut usage = if self.supports_compute() {
            wgpu::BufferUsages::STORAGE
        } else {
            wgpu::BufferUsages::empty()
        };
        if self.ray_query_supported() {
            usage |= wgpu::BufferUsages::BLAS_INPUT | wgpu::BufferUsages::COPY_SRC;
        } else if cfg!(all(feature = "rhi-debug", not(target_arch = "wasm32"))) {
            usage |= wgpu::BufferUsages::COPY_SRC;
        }
        usage
    }

    pub fn create_mesh(
        &mut self,
        mesh_id: u32,
        desc: &NativeMeshDesc,
        vertex_bytes: &[u8],
        index_bytes: Option<&[u8]>,
    ) {
        let rt_usage = self.mesh_extra_buffer_usage();
        let mut replaced_mesh_bytes = 0u64;
        if let Some(old_mesh) = self.meshes.remove(&mesh_id) {
            replaced_mesh_bytes =
                old_mesh.vb.size() + old_mesh.ib.as_ref().map_or(0, |b| b.size());
            self.frame_batch.defer_or_destroy_buffer(old_mesh.vb);
            if let Some(old_ib) = old_mesh.ib {
                self.frame_batch.defer_or_destroy_buffer(old_ib);
            }
            self.scene_accel
                .remove_mesh(mesh_id, self.frame_batch.deferred_buffers_mut());
            self.invalidate_frame_bg_cache();
        }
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
        let (rt_indices, rt_triangles) = if self.ray_query_supported() && self.scene_accel_ever_used {
            let idx = index_bytes.and_then(|ib_bytes| {
                decode_index_u32(ib_bytes, desc.index_count, desc.is_uint32_index)
            });
            let tris = compute_mesh_rt_triangles(
                vertex_bytes,
                desc.vertex_count,
                0,
                vertex_stride,
                None,
                idx.as_deref(),
                desc.topology,
            );
            (idx, tris)
        } else {
            (None, None)
        };
        self.scene_accel
            .remove_mesh(mesh_id, self.frame_batch.deferred_buffers_mut());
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
                rt_triangles,
                #[cfg(not(target_arch = "wasm32"))]
                submesh_local_bounds: None,
                #[cfg(not(target_arch = "wasm32"))]
                submesh_card_templates: None,
            },
        );
        if replaced_mesh_bytes > 0 {
            let new_bytes = vb_size + ib_staged_bytes;
            self.record_mesh_retiring_bytes(replaced_mesh_bytes.saturating_add(new_bytes));
            self.note_destroyed_gpu_bytes(replaced_mesh_bytes);
        }
        self.pso_prewarm_resource_gen = self.pso_prewarm_resource_gen.wrapping_add(1);
    }

    pub fn register_mesh_buffers(
        &mut self,
        mesh_id: u32,
        vb: wgpu::Buffer,
        ib: Option<wgpu::Buffer>,
    ) {
        self.scene_accel
            .remove_mesh(mesh_id, self.frame_batch.deferred_buffers_mut());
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
                rt_triangles: None,
                #[cfg(not(target_arch = "wasm32"))]
                submesh_local_bounds: None,
                #[cfg(not(target_arch = "wasm32"))]
                submesh_card_templates: None,
            },
        );

    }

    pub fn update_mesh_vertices(
        &mut self,
        mesh_id: u32,
        vertex_bytes: &[u8],
    ) -> Result<(), NativeKernelError> {
        let rq_enabled = self.ray_query_supported();
        #[cfg_attr(target_arch = "wasm32", allow(unused_variables))]
        let rt_active = rq_enabled && self.scene_accel_ever_used;
        let rt_usage = self.mesh_extra_buffer_usage();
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
            // Keep existing `mesh.rt_triangles` intact when the VB was updated in-place and supports
            // GPU storage reads so `SceneAccelerationState` refreshes triangle normals/tangents on
            // GPU (`cs_rt_skin_triangles` raw-VB mode) without CPU recomputation or full-scene
            // static triangle buffer re-upload.
            let gpu_tri_update_capable = replaced_vb_bytes == 0
                && self.meshes.get(&mesh_id).is_some_and(|m| {
                    m.rt_triangles.is_some()
                        && m.topology == 0
                        && m.vb.usage().contains(wgpu::BufferUsages::STORAGE)
                        && (m.index_count == 0
                            || m.ib
                                .as_ref()
                                .is_some_and(|ib| ib.usage().contains(wgpu::BufferUsages::STORAGE)))
                });
            if !gpu_tri_update_capable {
                let streams = self.meshes.vertex_streams.get(&mesh_id).cloned();
                if let Some(mesh) = self.meshes.get_mut(&mesh_id) {
                    let raw_stride = if mesh.raw_vertex_stride > 0 {
                        mesh.raw_vertex_stride
                    } else {
                        mesh.vertex_stride
                    };
                    mesh.rt_triangles = compute_mesh_rt_triangles(
                        vertex_bytes,
                        mesh.vertex_count,
                        mesh.vertex_pos_offset,
                        raw_stride,
                        streams.as_deref(),
                        mesh.rt_indices.as_deref(),
                        mesh.topology,
                    );
                }
            }
        }
        if let Some(mesh) = self.meshes.get_mut(&mesh_id) {
            #[cfg(not(target_arch = "wasm32"))]
            {
                mesh.submesh_local_bounds = None;
                mesh.submesh_card_templates = None;
            }
            mesh.version = mesh.version.wrapping_add(1);
        }
        if replaced_vb_bytes > 0 {
            self.record_mesh_retiring_bytes(replaced_vb_bytes.saturating_add(needed));
            self.invalidate_frame_bg_cache();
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
        let rt_usage = self.mesh_extra_buffer_usage();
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
                #[cfg(not(target_arch = "wasm32"))]
                {
                    mesh.rt_indices = None;
                    mesh.rt_triangles = None;
                    mesh.submesh_local_bounds = None;
                    mesh.submesh_card_templates = None;
                }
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
        #[cfg(not(target_arch = "wasm32"))]
        {
            mesh.rt_indices = None;
            mesh.rt_triangles = None;
            mesh.submesh_local_bounds = None;
            mesh.submesh_card_templates = None;
        }
        mesh.version = mesh.version.wrapping_add(1);
        if replaced_ib_bytes > 0 {
            self.record_mesh_retiring_bytes(replaced_ib_bytes.saturating_add(end.max(4)));
            self.invalidate_frame_bg_cache();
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
            self.scene_accel
                .remove_mesh(mesh_id, self.frame_batch.deferred_buffers_mut());
            self.invalidate_frame_bg_cache();
            self.note_destroyed_gpu_bytes(bytes);
        } else {
            self.scene_accel
                .remove_mesh(mesh_id, self.frame_batch.deferred_buffers_mut());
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

    pub fn bindless_textures_supported(&self) -> bool {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let required = wgpu::Features::TEXTURE_BINDING_ARRAY
                | wgpu::Features::SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING;
            self.device.features().contains(required)
                && (self.device.limits().max_binding_array_elements_per_shader_stage as usize)
                    >= SCENE_RT_TEX_TABLE_SIZE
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

    #[cfg(not(target_arch = "wasm32"))]
    pub fn scene_accel_skinned_stats(&self) -> crate::rt_skinning::SkinnedRtStats {
        self.scene_accel.skinned_stats()
    }

    pub fn set_rt_cull_config(&mut self, config: SceneRtCullConfig) {
        self.scene_accel.set_cull_config(config);
    }

    /// Computes tight local-space AABBs for each submesh of a multi-submesh mesh so Surface Cache
    /// cards bound each submesh tightly instead of using the merged whole-mesh bounds.
    #[cfg(not(target_arch = "wasm32"))]
    fn compute_submesh_local_bounds(
        vb_slice: &[u8],
        vertex_count: u32,
        pos_offset: u64,
        pos_stride: u64,
        indices: Option<&[u32]>,
        submeshes: &[forgeax_render_kernel_core::scene::SubmeshRange],
    ) -> Option<Vec<([f32; 3], [f32; 3])>> {
        if submeshes.len() <= 1 || vertex_count == 0 || pos_stride < 12 {
            return None;
        }
        let p_off = pos_offset as usize;
        let p_stride = pos_stride as usize;
        let vb_len = vb_slice.len();
        let read_pos = |vi: usize| -> Option<[f32; 3]> {
            let base = p_off.checked_add(vi.checked_mul(p_stride)?)?;
            if base + 12 > vb_len {
                return None;
            }
            let x = f32::from_le_bytes(vb_slice[base..base + 4].try_into().ok()?);
            let y = f32::from_le_bytes(vb_slice[base + 4..base + 8].try_into().ok()?);
            let z = f32::from_le_bytes(vb_slice[base + 8..base + 12].try_into().ok()?);
            if x.is_finite() && y.is_finite() && z.is_finite() {
                Some([x, y, z])
            } else {
                None
            }
        };
        let mut out = Vec::with_capacity(submeshes.len());
        for sm in submeshes {
            let mut bmin = [f32::INFINITY; 3];
            let mut bmax = [f32::NEG_INFINITY; 3];
            let mut any = false;
            if let (Some(idx), true) = (indices, sm.index_count > 0) {
                let start = (sm.first_index as usize).min(idx.len());
                let end = start
                    .saturating_add(sm.index_count as usize)
                    .min(idx.len());
                for &raw_i in &idx[start..end] {
                    let vi = i64::from(raw_i) + i64::from(sm.base_vertex);
                    if vi < 0 || vi >= i64::from(vertex_count) {
                        continue;
                    }
                    if let Some(p) = read_pos(vi as usize) {
                        for a in 0..3 {
                            if p[a] < bmin[a] {
                                bmin[a] = p[a];
                            }
                            if p[a] > bmax[a] {
                                bmax[a] = p[a];
                            }
                        }
                        any = true;
                    }
                }
            } else if sm.vertex_count > 0 {
                let start = (sm.first_vertex as usize).min(vertex_count as usize);
                let end = start
                    .saturating_add(sm.vertex_count as usize)
                    .min(vertex_count as usize);
                for vi in start..end {
                    if let Some(p) = read_pos(vi) {
                        for a in 0..3 {
                            if p[a] < bmin[a] {
                                bmin[a] = p[a];
                            }
                            if p[a] > bmax[a] {
                                bmax[a] = p[a];
                            }
                        }
                        any = true;
                    }
                }
            }
            if any {
                out.push((bmin, bmax));
            } else {
                out.push(([0.0; 3], [0.0; 3]));
            }
        }
        Some(out)
    }

    /// Lazily hydrates `rt_indices`, packed 48-byte `rt_triangles`, per-submesh tight AABBs,
    /// and adaptive Surface Cache card templates from GPU vertex/index buffers.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) fn ensure_rt_mesh_tables(
        &mut self,
        scene: &RetainedRenderScene,
        mesh_ids: &[u32],
        need_card_templates: bool,
    ) {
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
            let needs_submesh_bounds = mesh.submesh_local_bounds.is_none()
                && scene
                    .meshes
                    .get(mesh_id)
                    .is_ok_and(|m| m.submeshes.len() > 1);
            let needs_card_templates =
                need_card_templates && mesh.submesh_card_templates.is_none();
            if (mesh.rt_triangles.is_some() && !needs_submesh_bounds && !needs_card_templates)
                || mesh.vertex_count == 0
                || mesh.vertex_stride < 12
                || !mesh.vb.usage().contains(wgpu::BufferUsages::COPY_SRC)
            {
                continue;
            }
            // Copy full VB so split-stream normal/UV/tangent streams beyond stream-0 positions are preserved.
            let vb_copy = mesh.vb.size() & !3;
            if vb_copy == 0 {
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
                let mut card_scratch = need_card_templates
                    .then(crate::surface_cache_card_build::CardBuildScratch::new);
                for item in &pending {
                    let streams_owned = self.meshes.vertex_streams.get(&item.mesh_id).cloned();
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
                        let raw_stride = if mesh.raw_vertex_stride > 0 {
                            mesh.raw_vertex_stride
                        } else {
                            mesh.vertex_stride
                        };
                        if mesh.rt_triangles.is_none() {
                            mesh.rt_triangles = compute_mesh_rt_triangles(
                                vb_slice,
                                mesh.vertex_count,
                                mesh.vertex_pos_offset,
                                raw_stride,
                                streams_owned.as_deref(),
                                idx.as_deref(),
                                mesh.topology,
                            );
                        }
                        if mesh.submesh_local_bounds.is_none() {
                            if let Ok(meta) = scene.meshes.get(item.mesh_id) {
                                mesh.submesh_local_bounds = Self::compute_submesh_local_bounds(
                                    vb_slice,
                                    mesh.vertex_count,
                                    mesh.vertex_pos_offset,
                                    mesh.vertex_stride,
                                    idx.as_deref(),
                                    &meta.submeshes,
                                );
                            }
                        }
                        if mesh.submesh_card_templates.is_none() {
                            if let Some(scratch) = card_scratch.as_mut() {
                                let submeshes = scene
                                    .meshes
                                    .get(item.mesh_id)
                                    .map(|m| m.submeshes.as_slice())
                                    .unwrap_or(&[]);
                                mesh.submesh_card_templates = Some(
                                    crate::surface_cache_card_build::build_mesh_card_templates(
                                        scratch,
                                        vb_slice,
                                        mesh.vertex_count,
                                        mesh.vertex_pos_offset,
                                        mesh.vertex_stride,
                                        idx.as_deref(),
                                        submeshes,
                                    ),
                                );
                            }
                        }
                        mesh.rt_indices = idx;
                    }
                }
                drop(data);
            }
            staging.unmap();
        }
        staging.destroy();
    }

    /// Lazily stages Surface Cache MeshCards/pages (when `PHYS_PREPARE_SURFACE_CACHE` is present)
    /// and BLAS/TLAS updates from `RetainedRenderScene` if the frame binds scene RT resources.
    pub fn prepare_scene_acceleration(
        &mut self,
        scene: &RetainedRenderScene,
        phys_cmds: &[u32],
        cull_mask: u32,
    ) -> Result<(), NativeKernelError> {
        let requests_accel = stream_requests_scene_accel(phys_cmds);
        #[cfg(not(target_arch = "wasm32"))]
        let sc_req = crate::surface_cache::parse_prepare_surface_cache_request(phys_cmds);
        #[cfg(not(target_arch = "wasm32"))]
        if (sc_req.is_some() || requests_accel) && self.ray_query_supported() {
            let obj_count = scene.object_count();
            if obj_count > 0 {
                let rt_mesh_ids: Vec<u32> = (0..obj_count)
                    .filter(|&row| {
                        forgeax_render_kernel_core::scene::obj_flags_participate_in_rt(
                            scene.obj_flags[row],
                        )
                    })
                    .map(|row| scene.mesh_ids[row])
                    .collect();
                if !rt_mesh_ids.is_empty() {
                    self.ensure_rt_mesh_tables(scene, &rt_mesh_ids, sc_req.is_some());
                }
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(ref sc_req) = sc_req {
            let rg11b10_renderable = self
                .device
                .features()
                .contains(wgpu::Features::RG11B10UFLOAT_RENDERABLE);
            let sc_reallocated = self.surface_cache.stage_from_scene(
                &self.device,
                &self.queue,
                &self.meshes,
                scene,
                sc_req,
                cull_mask,
                rg11b10_renderable,
                &mut self.frame_batch,
            );
            if sc_reallocated {
                self.invalidate_frame_bg_cache();
            }
        }
        if !requests_accel {
            self.scene_accel_requested_this_frame = false;
            return Ok(());
        }
        self.scene_accel_requested_this_frame = true;
        self.scene_accel_ever_used = true;
        #[cfg(not(target_arch = "wasm32"))]
        {
            let caps = self.ray_query_caps();
            if !caps.supported {
                return Ok(());
            }
            let bindless_enabled = self.bindless_textures_supported();
            // `wgpu_core::device::trace` does not emit an action for `queue.compact_blas`, so
            // while an RHI capture is actively armed/recording (`!is_idle()`), keep static BLASes
            // on traced uncompacted handles so TLAS builds remain 100% replayable in `.rhitape` v7.
            #[cfg(feature = "rhi-debug")]
            let allow_blas_compaction = self
                .rhi_tape_recorder
                .as_ref()
                .is_none_or(|rec| rec.is_idle());
            #[cfg(not(feature = "rhi-debug"))]
            let allow_blas_compaction = true;
            // Detect Morph / Cloth compute dispatches writing any `external_vb` earlier in this
            // frame so deferred pre-RT BLAS refit and triangle updates reflect same-frame motion.
            if !self.meshes.external_vb.is_empty() {
                let written =
                    scan_pre_rt_written_external_vbs(phys_cmds, &self.meshes.external_vb);
                for bid in written {
                    self.bump_buffer_write_gen(bid);
                }
            }
            let (skin_available, skin_joints_gen, last_dirty_skin_ranges) = match self.scene_4bgl.as_ref() {
                Some(s4) => (
                    true,
                    s4.skin_joints_generation(),
                    s4.last_dirty_skin_ranges(),
                ),
                None => (false, 0, &[][..]),
            };
            let custom_card_queues = sc_req.as_ref().map(|r| &r.custom_shader_by_queue);
            let mut merged_wpo_shaders = self.material_rt_wpo_shaders.clone();
            if let Some(ref req) = sc_req {
                for (&mat_id, &sid) in &req.custom_wpo_shader_by_material {
                    if sid != 0 {
                        merged_wpo_shaders.insert(mat_id, sid);
                    }
                }
            }
            let reallocated = self.scene_accel.stage_from_scene(
                &self.device,
                &self.queue,
                &self.meshes,
                &self.buffers,
                &self.buffer_write_gen,
                &self.materials,
                &self.textures,
                &self.sampler_address_modes,
                &merged_wpo_shaders,
                scene,
                caps,
                bindless_enabled,
                allow_blas_compaction,
                skin_joints_gen,
                last_dirty_skin_ranges,
                skin_available,
                sc_req.as_ref().map_or(&[][..], |_| self.surface_cache.row_to_mesh_cards()),
                self.surface_cache.mapping_generation(),
                cull_mask,
                custom_card_queues,
                self.frame_batch.deferred_buffers_mut(),
            );
            let reallocated = match reallocated {
                Ok(changed) => changed,
                Err(err) => {
                    // Preserve dirty uploads already consumed by scene sync, just as on
                    // unsupported ray queries. Never execute a frame with the previous table.
                    self.scene_accel_requested_this_frame = false;
                    self.frame_uploads.flush_via_queue(&self.queue);
                    return Err(err);
                }
            };
            if reallocated {
                self.invalidate_frame_bg_cache();
            }
        }
        #[cfg(target_arch = "wasm32")]
        let _ = (scene, cull_mask);
        Ok(())
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::WgpuKernelExecutor;

    #[test]
    fn atomic_visibility_requires_all_device_features() {
        let features = [
            wgpu::Features::SHADER_INT64,
            wgpu::Features::TEXTURE_ATOMIC,
            wgpu::Features::TEXTURE_INT64_ATOMIC,
        ];
        let required = features[0] | features[1] | features[2];
        for backend in [wgpu::Backend::Metal, wgpu::Backend::Dx12, wgpu::Backend::Vulkan] {
            for missing in features {
                let (selected, _) =
                    WgpuKernelExecutor::select_device_features_from(required - missing, backend);
                assert!(!selected.intersects(required));
            }
            let (selected, _) = WgpuKernelExecutor::select_device_features_from(required, backend);
            assert!(selected.contains(required));
        }
    }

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

    #[test]
    fn material_param_upload_preserves_frame_bg_cache_while_texture_dirty_invalidates_it() {
        use super::super::executor_types::BINDING_KIND_SCENE_TLAS;
        use super::super::PHYS_DEF_BINDING_SET;
        use crate::types::{NativeMaterialDesc, NativeTextureDesc};

        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        if !exec.ray_query_supported() {
            return;
        }

        let tex_id = 88_001u32;
        exec.create_texture(
            tex_id,
            &NativeTextureDesc {
                width: 4,
                height: 4,
                format_code: 2, // Rgba8Unorm
                usage: 0x04 | 0x02, // TEXTURE_BINDING | COPY_DST
                mip_level_count: 1,
                array_layer_count: 1,
                sample_count: 1,
                ..Default::default()
            },
            Some(&[255u8; 4 * 4 * 4]),
        );
        let mat_id = 88_002u32;
        let mut param_bytes = vec![0u8; 64];
        param_bytes[0..4].copy_from_slice(&0.5f32.to_le_bytes());
        exec.create_material(
            mat_id,
            &NativeMaterialDesc {
                shader_program_id: 1,
                layout_family_id: 1,
                render_state_bits: 1,
                variant_flags: 0,
                queue: 1001,
                base_color_texture_id: Some(tex_id),
                normal_texture_id: None,
                metallic_roughness_texture_id: None,
                emissive_texture_id: None,
                occlusion_texture_id: None,
                sampler_id: None,
                dynamic_texture_ids: Vec::new(),
                custom_bindings: Vec::new(),
                label: Some("test.rt-mat-param".to_owned()),
            },
            &param_bytes,
        );

        let scene = forgeax_render_kernel_core::scene::RetainedRenderScene::new();
        let rt_cmd = [
            (6u32 << 16) | u32::from(PHYS_DEF_BINDING_SET),
            1u32,
            1u32,
            BINDING_KIND_SCENE_TLAS << 16,
            0u32,
            0u32,
        ];

        exec.prepare_scene_acceleration(&scene, &rt_cmd, 0xFFFF_FFFF)
            .expect("initial prepare_scene_acceleration");

        let dummy_bgl = exec
            .device
            .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("test.rt-mat-param-bgl"),
                entries: &[],
            });
        let bg = exec.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("test.rt-mat-param-bg"),
            layout: &dummy_bgl,
            entries: &[],
        });
        exec.frame_bg_cache.push(bg);
        assert_eq!(exec.gpu_resource_counts().frame_bg_cache_len, 1);

        // Updating scalar material params (e.g. animated SLW water time) must preserve frame_bg_cache.
        param_bytes[0..4].copy_from_slice(&0.75f32.to_le_bytes());
        exec.update_material_params(mat_id, &param_bytes)
            .expect("update_material_params");
        exec.prepare_scene_acceleration(&scene, &rt_cmd, 0xFFFF_FFFF)
            .expect("prepare_scene_acceleration after param update");
        assert_eq!(
            exec.gpu_resource_counts().frame_bg_cache_len,
            1,
            "scalar material param upload must not invalidate frame_bg_cache"
        );

        // Actual texture dirtying must still invalidate frame_bg_cache.
        exec.scene_accel.mark_textures_dirty();
        exec.prepare_scene_acceleration(&scene, &rt_cmd, 0xFFFF_FFFF)
            .expect("prepare_scene_acceleration after mark_textures_dirty");
        assert_eq!(
            exec.gpu_resource_counts().frame_bg_cache_len,
            0,
            "texture-table dirtying must still invalidate frame_bg_cache"
        );
    }
}
