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

#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_MASK: u32 = 0xC000_0000;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_MAX_DISTANCE: u32 = 0xC000_0001;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_MIN_SOLID_ANGLE_RAD: u32 = 0xC000_0002;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_FAR_FIELD_MAX_DISTANCE: u32 = 0xC000_0003;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_FLAGS: u32 = 0xC000_0004;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_VIEW_DIR_X: u32 = 0xC000_0005;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_VIEW_DIR_Y: u32 = 0xC000_0006;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_VIEW_DIR_Z: u32 = 0xC000_0007;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_SC_TEXEL_DENSITY_SCALE: u32 = 0xC000_0008;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_SC_MIN_MAX_RES: u32 = 0xC000_0009;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_SC_CLIP_SPHERE_RADIUS: u32 = 0xC000_000A;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_EXTRA_VIEW_BASE: u32 = 0xC000_0010;
#[cfg(not(target_arch = "wasm32"))]
const RT_CULL_TAG_EXTRA_VIEW_END: u32 = 0xC000_0018;

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ParsedRtAndScStreamConfig {
    pub rt_cull: SceneRtCullConfig,
    pub sc_scalability: crate::surface_cache::SurfaceCacheScalabilityConfig,
    pub extra_camera_positions: Vec<[f32; 3]>,
}

/// Decodes zero-ABI-churn tagged RT cull, Surface Cache scalability, and multi-view origin
/// pairs embedded in `PHYS_PREPARE_SURFACE_CACHE`. Returns the last tagged config found so
/// explicit per-frame host overrides take precedence over feature defaults.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn parse_rt_and_sc_config_from_phys_cmds(
    phys_cmds: &[u32],
) -> Option<ParsedRtAndScStreamConfig> {
    use forgeax_render_kernel_core::planner::PHYS_PREPARE_SURFACE_CACHE;
    let mut cursor = 0usize;
    let mut resolved: Option<ParsedRtAndScStreamConfig> = None;
    while cursor < phys_cmds.len() {
        let hdr = phys_cmds[cursor];
        let opcode = (hdr & 0xFFFF) as u16;
        let word_len = (hdr >> 16) as usize;
        if word_len == 0 || cursor + word_len > phys_cmds.len() {
            break;
        }
        if opcode == PHYS_PREPARE_SURFACE_CACHE && word_len >= 8 {
            let custom_count = (phys_cmds[cursor + 7] & 0xFFFF) as usize;
            let cam_pos = [
                f32::from_bits(phys_cmds[cursor + 3]),
                f32::from_bits(phys_cmds[cursor + 4]),
                f32::from_bits(phys_cmds[cursor + 5]),
            ];
            let mut cfg = SceneRtCullConfig::default_for_camera(cam_pos);
            let mut sc = crate::surface_cache::SurfaceCacheScalabilityConfig::default();
            let mut extra_views = [[0.0f32; 3]; 3];
            let mut extra_view_mask = [0u8; 3];
            let mut has_tag = false;
            for i in 0..custom_count {
                let base = cursor + 8 + i * 2;
                if base + 1 >= cursor + word_len {
                    break;
                }
                let raw_key = phys_cmds[base];
                if (raw_key & RT_CULL_TAG_MASK) != RT_CULL_TAG_MASK {
                    continue;
                }
                let val = phys_cmds[base + 1];
                has_tag = true;
                apply_rt_cull_tag(
                    &mut cfg,
                    &mut sc,
                    &mut extra_views,
                    &mut extra_view_mask,
                    raw_key,
                    val,
                );
            }
            if has_tag {
                let mut extra_camera_positions = Vec::new();
                for idx in 0..3 {
                    if extra_view_mask[idx] == 0b111 {
                        extra_camera_positions.push(extra_views[idx]);
                    }
                }
                cfg.set_extra_camera_positions(&extra_camera_positions);
                resolved = Some(ParsedRtAndScStreamConfig {
                    rt_cull: cfg,
                    sc_scalability: sc,
                    extra_camera_positions,
                });
            }
        }
        cursor += word_len;
    }
    resolved
}

/// Decodes zero-ABI-churn tagged RT cull config pairs embedded in `PHYS_PREPARE_SURFACE_CACHE`.
#[cfg(not(target_arch = "wasm32"))]
#[cfg(test)]
pub(crate) fn parse_rt_cull_config_from_phys_cmds(
    phys_cmds: &[u32],
) -> Option<SceneRtCullConfig> {
    parse_rt_and_sc_config_from_phys_cmds(phys_cmds).map(|p| p.rt_cull)
}

#[cfg(not(target_arch = "wasm32"))]
fn apply_rt_cull_tag(
    cfg: &mut SceneRtCullConfig,
    sc: &mut crate::surface_cache::SurfaceCacheScalabilityConfig,
    extra_views: &mut [[f32; 3]; 3],
    extra_view_mask: &mut [u8; 3],
    tag: u32,
    val: u32,
) {
    match tag {
        RT_CULL_TAG_MAX_DISTANCE => {
            let f = f32::from_bits(val);
            if f.is_finite() && f >= 0.0 {
                cfg.max_distance = f;
            }
        }
        RT_CULL_TAG_MIN_SOLID_ANGLE_RAD => {
            let f = f32::from_bits(val);
            if f.is_finite() && f >= 0.0 {
                cfg.min_solid_angle_rad = f;
            }
        }
        RT_CULL_TAG_FAR_FIELD_MAX_DISTANCE => {
            let f = f32::from_bits(val);
            if f.is_finite() && f >= 0.0 {
                cfg.far_field_max_distance = f;
            }
        }
        RT_CULL_TAG_FLAGS => {
            cfg.culling_mode = (val & 0x3) as u8;
            cfg.use_distance_to_box = (val & (1 << 2)) != 0;
            cfg.per_instance_culling = (val & (1 << 3)) != 0;
            cfg.rt_skinning_enabled = (val & (1 << 4)) != 0;
            cfg.tlas_build_mode = (val >> 5) & 1;
            sc.skeletal_mesh_cards = (val & (1 << 6)) == 0;
            cfg.max_dynamic_blas_updates_per_frame = val >> 8;
        }
        RT_CULL_TAG_VIEW_DIR_X => cfg.view_dir[0] = f32::from_bits(val),
        RT_CULL_TAG_VIEW_DIR_Y => cfg.view_dir[1] = f32::from_bits(val),
        RT_CULL_TAG_VIEW_DIR_Z => cfg.view_dir[2] = f32::from_bits(val),
        RT_CULL_TAG_SC_TEXEL_DENSITY_SCALE => {
            let f = f32::from_bits(val);
            if f.is_finite() && f > 0.0 {
                sc.card_texel_density_scale = f;
            }
        }
        RT_CULL_TAG_SC_MIN_MAX_RES => {
            let min_res = val & 0xFFFF;
            let max_res = (val >> 16) & 0xFFFF;
            if min_res > 0 {
                sc.card_min_resolution = min_res;
            }
            if max_res > 0 {
                sc.card_max_resolution = max_res;
            }
        }
        RT_CULL_TAG_SC_CLIP_SPHERE_RADIUS => {
            let f = f32::from_bits(val);
            if f.is_finite() && f >= 0.0 {
                sc.card_clip_sphere_radius = f;
            }
        }
        RT_CULL_TAG_EXTRA_VIEW_BASE..=RT_CULL_TAG_EXTRA_VIEW_END => {
            let off = (tag - RT_CULL_TAG_EXTRA_VIEW_BASE) as usize;
            let view_idx = off / 3;
            let axis = off % 3;
            let f = f32::from_bits(val);
            if view_idx < 3 && f.is_finite() {
                extra_views[view_idx][axis] = f;
                extra_view_mask[view_idx] |= 1u8 << axis;
            }
        }
        _ => {}
    }
}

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
        self.device_features.contains(Self::texture_atomic64_features())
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
            | wgpu::Features::TEXTURE_COMPRESSION_BC_SLICED_3D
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
        if supported.contains(wgpu::Features::TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES) {
            required_features |= wgpu::Features::TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES;
        }
        if supported.contains(wgpu::Features::DEPTH32FLOAT_STENCIL8) {
            required_features |= wgpu::Features::DEPTH32FLOAT_STENCIL8;
        }
        if supported.contains(wgpu::Features::TEXTURE_FORMAT_16BIT_NORM) {
            required_features |= wgpu::Features::TEXTURE_FORMAT_16BIT_NORM;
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

        let raw_vertex_stride = if desc.vertex_count > 0 {
            (vertex_bytes.len() / desc.vertex_count as usize) as u64
        } else {
            0
        };
        let (vertex_pos_offset, vertex_stride) = if !desc.vertex_streams.is_empty() {
            Self::resolve_split_stream_position_layout(&desc.vertex_streams)
                .unwrap_or((0, raw_vertex_stride))
        } else {
            (0, raw_vertex_stride)
        };
        #[cfg(not(target_arch = "wasm32"))]
        let submesh_ranges: Vec<forgeax_render_kernel_core::scene::SubmeshRange> = desc
            .submeshes
            .iter()
            .map(|s| forgeax_render_kernel_core::scene::SubmeshRange {
                first_index: s.first_index,
                index_count: s.index_count,
                base_vertex: s.base_vertex,
                first_vertex: s.first_vertex,
                vertex_count: s.vertex_count,
            })
            .collect();
        #[cfg(not(target_arch = "wasm32"))]
        let has_card_layout = {
            #[cfg(not(any(feature = "wasm-webgl", feature = "wasm-webgpu")))]
            {
                desc.card_layout.is_some()
            }
            #[cfg(any(feature = "wasm-webgl", feature = "wasm-webgpu"))]
            {
                false
            }
        };
        // Avoid eagerly retaining per-mesh CPU RT triangle/normal tables (~100-150 MiB in large
        // scenes) until the scene actually requests hardware ray queries, EXCEPT when the mesh
        // carries a cooked offline `card_layout` on an RQ-capable device so Frame 0 never incurs a
        // synchronous GPU VB/IB readback (`poll_device_sync`). Always compute `submesh_local_bounds`
        // eagerly on CPU (24 B/submesh, zero GPU readback).
        #[cfg(not(target_arch = "wasm32"))]
        let eager_rt = self.ray_query_supported() && (self.scene_accel_ever_used || has_card_layout);
        #[cfg(not(target_arch = "wasm32"))]
        let decoded_idx = if eager_rt || submesh_ranges.len() > 1 {
            index_bytes.and_then(|ib_bytes| {
                decode_index_u32(ib_bytes, desc.index_count, desc.is_uint32_index)
            })
        } else {
            None
        };
        #[cfg(not(target_arch = "wasm32"))]
        let submesh_local_bounds = if submesh_ranges.len() > 1 {
            Self::compute_submesh_local_bounds(
                vertex_bytes,
                desc.vertex_count,
                vertex_pos_offset,
                vertex_stride,
                decoded_idx.as_deref(),
                &submesh_ranges,
            )
        } else {
            None
        };
        #[cfg(not(target_arch = "wasm32"))]
        let (rt_indices, rt_triangles) = if eager_rt {
            let streams_opt =
                (!desc.vertex_streams.is_empty()).then_some(desc.vertex_streams.as_slice());
            let submeshes_opt = (!submesh_ranges.is_empty()).then_some(submesh_ranges.as_slice());
            let tris = compute_mesh_rt_triangles(
                vertex_bytes,
                desc.vertex_count,
                vertex_pos_offset,
                raw_vertex_stride,
                streams_opt,
                decoded_idx.as_deref(),
                submeshes_opt,
                desc.topology,
            );
            (decoded_idx, tris)
        } else {
            (None, None)
        };
        #[cfg(not(target_arch = "wasm32"))]
        let (cooked_card_templates, has_cooked_card_templates) = if desc.submeshes.len() <= 1 {
            #[cfg(not(any(feature = "wasm-webgl", feature = "wasm-webgpu")))]
            let cooked = desc
                .card_layout
                .as_ref()
                .and_then(crate::surface_cache_card_build::build_cooked_card_template);
            #[cfg(any(feature = "wasm-webgl", feature = "wasm-webgpu"))]
            let cooked: Option<crate::surface_cache_card_build::MeshCardBuildTemplate> = None;
            match cooked {
                Some(tpl) => (Some(vec![tpl]), true),
                None => (None, false),
            }
        } else {
            (None, false)
        };
        self.scene_accel
            .remove_mesh(mesh_id, self.frame_batch.deferred_buffers_mut());
        let (split_layout_id, split_stream_ranges) = if !desc.vertex_streams.is_empty() {
            let lid = self.intern_split_layout(&desc.vertex_streams);
            let ranges = desc
                .vertex_streams
                .iter()
                .map(|s| (s.offset, s.size))
                .collect();
            (lid, ranges)
        } else {
            (0, Vec::new())
        };
        self.meshes.insert(
            mesh_id,
            NativeMesh {
                vb,
                ib,
                vertex_count: desc.vertex_count,
                vertex_pos_offset,
                vertex_stride,
                raw_vertex_stride,
                split_layout_id,
                split_stream_ranges,
                index_count: desc.index_count,
                is_uint32_index: desc.is_uint32_index,
                topology: desc.topology,
                version: 1,
                is_dynamic_geometry: false,
                #[cfg(not(target_arch = "wasm32"))]
                rt_indices,
                #[cfg(not(target_arch = "wasm32"))]
                rt_triangles,
                #[cfg(not(target_arch = "wasm32"))]
                submesh_local_bounds,
                #[cfg(not(target_arch = "wasm32"))]
                submesh_card_templates: cooked_card_templates,
                #[cfg(not(target_arch = "wasm32"))]
                has_cooked_card_templates,
            },
        );
        if !desc.vertex_streams.is_empty() {
            self.meshes
                .vertex_streams
                .insert(mesh_id, desc.vertex_streams.clone());
        } else {
            self.meshes.vertex_streams.remove(&mesh_id);
        }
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
        let mut replaced_mesh_bytes = 0u64;
        if let Some(old_mesh) = self.meshes.remove(&mesh_id) {
            replaced_mesh_bytes =
                old_mesh.vb.size() + old_mesh.ib.as_ref().map_or(0, |b| b.size());
            self.frame_batch.defer_or_destroy_buffer(old_mesh.vb);
            if let Some(old_ib) = old_mesh.ib {
                self.frame_batch.defer_or_destroy_buffer(old_ib);
            }
            self.invalidate_frame_bg_cache();
        }
        self.scene_accel
            .remove_mesh(mesh_id, self.frame_batch.deferred_buffers_mut());
        self.meshes.vertex_streams.remove(&mesh_id);
        let new_bytes = vb.size() + ib.as_ref().map_or(0, |b| b.size());
        self.meshes.insert(
            mesh_id,
            NativeMesh {
                vb,
                ib,
                vertex_count: 0,
                vertex_pos_offset: 0,
                vertex_stride: 0,
                raw_vertex_stride: 0,
                split_layout_id: 0,
                split_stream_ranges: Vec::new(),
                index_count: 0,
                is_uint32_index: false,
                topology: 0,
                version: 1,
                is_dynamic_geometry: false,
                #[cfg(not(target_arch = "wasm32"))]
                rt_indices: None,
                #[cfg(not(target_arch = "wasm32"))]
                rt_triangles: None,
                #[cfg(not(target_arch = "wasm32"))]
                submesh_local_bounds: None,
                #[cfg(not(target_arch = "wasm32"))]
                submesh_card_templates: None,
                #[cfg(not(target_arch = "wasm32"))]
                has_cooked_card_templates: false,
            },
        );
        if replaced_mesh_bytes > 0 {
            self.record_mesh_retiring_bytes(replaced_mesh_bytes.saturating_add(new_bytes));
            self.note_destroyed_gpu_bytes(replaced_mesh_bytes);
        }
    }

    /// Invalidates cached per-submesh bounds, card templates, RT triangles, and BLAS slices after
    /// `UpdateMeshSubmeshes` updates `RetainedRenderScene`'s submesh ranges.
    pub fn invalidate_mesh_submeshes(&mut self, mesh_id: u32) {
        if let Some(mesh) = self.meshes.get_mut(&mesh_id) {
            #[cfg(not(target_arch = "wasm32"))]
            {
                mesh.rt_triangles = None;
                mesh.submesh_local_bounds = None;
                mesh.submesh_card_templates = None;
                mesh.has_cooked_card_templates = false;
            }
            mesh.version = mesh.version.wrapping_add(1);
        }
        self.scene_accel
            .remove_mesh(mesh_id, self.frame_batch.deferred_buffers_mut());
    }

    /// Directly registers a cooked offline `MeshCardLayout` template on an existing mesh,
    /// eliminating synchronous GPU VB/IB readbacks and runtime voxel-DDA rebuilds.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn set_mesh_cooked_card_layout(
        &mut self,
        mesh_id: u32,
        layout: &crate::types::NativeMeshCardLayout,
    ) -> bool {
        let Some(tpl) = crate::surface_cache_card_build::build_cooked_card_template(layout) else {
            return false;
        };
        let Some(mesh) = self.meshes.get_mut(&mesh_id) else {
            return false;
        };
        if mesh.submesh_local_bounds.as_ref().is_some_and(|b| b.len() > 1) {
            return false;
        }
        mesh.submesh_card_templates = Some(vec![tpl]);
        mesh.has_cooked_card_templates = true;
        true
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
                    if mesh.submesh_local_bounds.is_some() {
                        // Multi-submesh meshes may have non-zero per-submesh `base_vertex`;
                        // defer re-packing to `ensure_rt_mesh_tables` where `scene.meshes` is available.
                        mesh.rt_triangles = None;
                    } else {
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
                            None,
                            mesh.topology,
                        );
                    }
                }
            }
        }
        if let Some(mesh) = self.meshes.get_mut(&mesh_id) {
            #[cfg(not(target_arch = "wasm32"))]
            {
                mesh.submesh_local_bounds = None;
                mesh.submesh_card_templates = None;
                mesh.has_cooked_card_templates = false;
            }
            mesh.is_dynamic_geometry = true;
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
                    mesh.has_cooked_card_templates = false;
                }
                mesh.is_dynamic_geometry = true;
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
            mesh.has_cooked_card_templates = false;
        }
        mesh.is_dynamic_geometry = true;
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
            self.device_features
                .contains(wgpu::Features::EXPERIMENTAL_RAY_QUERY)
        }
        #[cfg(target_arch = "wasm32")]
        {
            false
        }
    }

    /// Whether the active native device supports 32-bpp `Rg11b10Ufloat` both as render target
    /// and write-only storage texture (enabling compact 32-bpp Surface Cache lighting atlases).
    #[cfg(not(target_arch = "wasm32"))]
    pub fn supports_rg11b10_storage(&self) -> bool {
        let feats = self.device_features;
        if !feats.contains(
            wgpu::Features::RG11B10UFLOAT_RENDERABLE
                | wgpu::Features::TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES,
        ) {
            return false;
        }
        self.adapter.as_ref().is_some_and(|a| {
            let ff = a.get_texture_format_features(wgpu::TextureFormat::Rg11b10Ufloat);
            ff.allowed_usages.contains(
                wgpu::TextureUsages::STORAGE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT,
            ) && ff
                .flags
                .contains(wgpu::TextureFormatFeatureFlags::STORAGE_WRITE_ONLY)
        })
    }

    /// Whether the active native device supports 16-bit UNORM (`R16Unorm`) as a
    /// Surface Cache depth atlas target with `RenderAttachment | TextureBinding | CopySrc | CopyDst`.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn supports_r16unorm_depth(&self) -> bool {
        if !self
            .device_features
            .contains(wgpu::Features::TEXTURE_FORMAT_16BIT_NORM)
        {
            return false;
        }
        self.adapter.as_ref().map_or(true, |a| {
            let ff = a.get_texture_format_features(wgpu::TextureFormat::R16Unorm);
            ff.allowed_usages.contains(
                wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::COPY_SRC
                    | wgpu::TextureUsages::COPY_DST,
            )
        })
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn surface_cache_format_caps(&self) -> crate::surface_cache::SurfaceCacheFormatCaps {
        let feats = self.device_features;
        crate::surface_cache::SurfaceCacheFormatCaps {
            rg11b10_renderable: feats.contains(wgpu::Features::RG11B10UFLOAT_RENDERABLE),
            rg11b10_storage: self.supports_rg11b10_storage(),
            bc_compression: feats.contains(wgpu::Features::TEXTURE_COMPRESSION_BC),
            r16unorm_depth: self.supports_r16unorm_depth(),
        }
    }

    /// Specializes registered Surface Cache lighting compute writers (`out_sc_direct`,
    /// `out_sc_indirect`, `out_sc_final`) from `rgba16float` to 32-bpp `rg11b10ufloat` storage
    /// when `supports_rg11b10_storage()` is active, keeping TS WGSL WebGPU-portable.
    /// Returns `true` if all lighting writers are specialized for `rg11b10ufloat` storage; on any
    /// compilation failure, reverts any specialized shaders back to `rgba16float` and returns
    /// `false` so callers cleanly fall back to `Rgba16Float` atlases.
    #[cfg(not(target_arch = "wasm32"))]
    fn ensure_sc_lighting_storage_shaders(&mut self) -> bool {
        const LIGHTING_STORAGE_FAILED_BIT: u64 = 1u64 << 63;
        let gen = self.pso_prewarm_resource_gen & !LIGHTING_STORAGE_FAILED_BIT;
        if self.surface_cache.lighting_storage_specialized_gen == (gen | LIGHTING_STORAGE_FAILED_BIT)
        {
            return false;
        }
        if self.surface_cache.lighting_storage_specialized_gen == gen {
            return true;
        }
        let targets: Vec<u32> = self
            .shaders
            .iter()
            .filter_map(|(&key, sh)| {
                let code = &sh.desc.code;
                let has_sc_out =
                    code.contains("out_sc_direct: texture_storage_2d<rgba16float, write>")
                        || code.contains("out_sc_indirect: texture_storage_2d<rgba16float, write>")
                        || code.contains("out_sc_final: texture_storage_2d<rgba16float, write>");
                has_sc_out.then_some(key)
            })
            .collect();
        let mut compiled = Vec::with_capacity(targets.len());
        let mut any_failed = false;
        for key in targets {
            let Some(orig_desc) = self.shaders.get(&key).map(|s| s.desc.clone()) else {
                continue;
            };
            let mut new_desc = orig_desc;
            new_desc.code = new_desc
                .code
                .replace(
                    "out_sc_direct: texture_storage_2d<rgba16float, write>",
                    "out_sc_direct: texture_storage_2d<rg11b10ufloat, write>",
                )
                .replace(
                    "out_sc_indirect: texture_storage_2d<rgba16float, write>",
                    "out_sc_indirect: texture_storage_2d<rg11b10ufloat, write>",
                )
                .replace(
                    "out_sc_final: texture_storage_2d<rgba16float, write>",
                    "out_sc_final: texture_storage_2d<rg11b10ufloat, write>",
                );
            let raw_label = new_desc
                .label
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("kernel.sc.lighting_storage");
            let module_label = crate::shader_label::sanitize_shader_module_label(raw_label);
            match self.create_shader_modules_for_desc(
                raw_label,
                module_label.as_ref(),
                &new_desc,
                true,
            ) {
                Ok((module, fragment_module)) => {
                    compiled.push((key, new_desc, module, fragment_module));
                }
                Err(_) => {
                    any_failed = true;
                    break;
                }
            }
        }
        if any_failed {
            drop(compiled);
            let previously_patched: Vec<u32> = self
                .shaders
                .iter()
                .filter_map(|(&key, sh)| {
                    let code = &sh.desc.code;
                    let has_rg11 =
                        code.contains("out_sc_direct: texture_storage_2d<rg11b10ufloat, write>")
                            || code.contains(
                                "out_sc_indirect: texture_storage_2d<rg11b10ufloat, write>",
                            )
                            || code
                                .contains("out_sc_final: texture_storage_2d<rg11b10ufloat, write>");
                    has_rg11.then_some(key)
                })
                .collect();
            let mut cleared_any_pipeline = false;
            for key in previously_patched {
                let Some(mut revert_desc) = self.shaders.get(&key).map(|s| s.desc.clone()) else {
                    continue;
                };
                revert_desc.code = revert_desc
                    .code
                    .replace(
                        "out_sc_direct: texture_storage_2d<rg11b10ufloat, write>",
                        "out_sc_direct: texture_storage_2d<rgba16float, write>",
                    )
                    .replace(
                        "out_sc_indirect: texture_storage_2d<rg11b10ufloat, write>",
                        "out_sc_indirect: texture_storage_2d<rgba16float, write>",
                    )
                    .replace(
                        "out_sc_final: texture_storage_2d<rg11b10ufloat, write>",
                        "out_sc_final: texture_storage_2d<rgba16float, write>",
                    );
                let raw_label = revert_desc
                    .label
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("kernel.sc.lighting_storage");
                let module_label = crate::shader_label::sanitize_shader_module_label(raw_label);
                if let Ok((module, fragment_module)) = self.create_shader_modules_for_desc(
                    raw_label,
                    module_label.as_ref(),
                    &revert_desc,
                    true,
                ) {
                    if let Some(sh) = self.shaders.get_mut(&key) {
                        sh.desc = revert_desc;
                        sh.module = Some(module);
                        sh.fragment_module = fragment_module;
                        if sh.compute_pipeline.take().is_some() {
                            cleared_any_pipeline = true;
                        }
                        sh.revision = sh.revision.wrapping_add(1).max(1);
                    }
                }
            }
            if cleared_any_pipeline {
                self.invalidate_frame_bg_cache();
            }
            self.surface_cache.lighting_storage_specialized_gen = gen | LIGHTING_STORAGE_FAILED_BIT;
            return false;
        }
        let mut cleared_any_pipeline = false;
        for (key, new_desc, module, fragment_module) in compiled {
            if let Some(sh) = self.shaders.get_mut(&key) {
                sh.desc = new_desc;
                sh.module = Some(module);
                sh.fragment_module = fragment_module;
                if sh.compute_pipeline.take().is_some() {
                    cleared_any_pipeline = true;
                }
                sh.revision = sh.revision.wrapping_add(1).max(1);
            }
        }
        if cleared_any_pipeline {
            self.invalidate_frame_bg_cache();
        }
        self.surface_cache.lighting_storage_specialized_gen = gen;
        true
    }

    pub fn bindless_textures_supported(&self) -> bool {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let required = wgpu::Features::TEXTURE_BINDING_ARRAY
                | wgpu::Features::SAMPLED_TEXTURE_AND_STORAGE_BUFFER_ARRAY_NON_UNIFORM_INDEXING;
            self.device_features.contains(required)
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

    #[cfg(not(target_arch = "wasm32"))]
    pub fn surface_cache_stats(&self) -> crate::surface_cache::SurfaceCacheStats {
        self.surface_cache.stats()
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn runtime_card_template_builds(&self) -> u64 {
        self.runtime_card_template_builds
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn rt_sync_readbacks(&self) -> u64 {
        self.rt_sync_readbacks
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
        need_rt_triangles: bool,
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
            let needs_rt_triangles = need_rt_triangles && mesh.rt_triangles.is_none();
            let needs_submesh_bounds = !mesh.has_cooked_card_templates
                && mesh.submesh_local_bounds.is_none()
                && scene
                    .meshes
                    .get(mesh_id)
                    .is_ok_and(|m| m.submeshes.len() > 1);
            let needs_card_templates =
                need_card_templates && mesh.submesh_card_templates.is_none();
            if (!needs_rt_triangles && !needs_submesh_bounds && !needs_card_templates)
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
        self.rt_sync_readbacks = self.rt_sync_readbacks.saturating_add(1);
        if matches!(rx.recv(), Ok(Ok(()))) {
            if let Ok(data) = slice.get_mapped_range() {
                let mut card_scratch = need_card_templates
                    .then(crate::surface_cache_card_build::CardBuildScratch::new);
                let mut built_card_templates = 0u64;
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
                            let submeshes_opt = scene
                                .meshes
                                .get(item.mesh_id)
                                .ok()
                                .filter(|m| !m.submeshes.is_empty())
                                .map(|m| m.submeshes.as_slice());
                            mesh.rt_triangles = compute_mesh_rt_triangles(
                                vb_slice,
                                mesh.vertex_count,
                                mesh.vertex_pos_offset,
                                raw_stride,
                                streams_owned.as_deref(),
                                idx.as_deref(),
                                submeshes_opt,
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
                                built_card_templates = built_card_templates.saturating_add(1);
                            }
                        }
                        mesh.rt_indices = idx;
                    }
                }
                self.runtime_card_template_builds = self
                    .runtime_card_template_builds
                    .saturating_add(built_card_templates);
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
        let sc_req = crate::surface_cache::parse_prepare_surface_cache_request(phys_cmds)
            .filter(|req| req.atlas_size > 0);
        #[cfg(not(target_arch = "wasm32"))]
        let stream_rt_and_sc = if requests_accel || sc_req.is_some() {
            parse_rt_and_sc_config_from_phys_cmds(phys_cmds)
        } else {
            None
        };
        #[cfg(not(target_arch = "wasm32"))]
        let stream_rt_cull = stream_rt_and_sc.as_ref().map(|p| p.rt_cull);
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
                    self.ensure_rt_mesh_tables(
                        scene,
                        &rt_mesh_ids,
                        requests_accel,
                        sc_req.is_some(),
                    );
                }
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(ref sc_req) = sc_req {
            if let Some(ref parsed) = stream_rt_and_sc {
                self.surface_cache
                    .set_scalability_config(parsed.sc_scalability);
                self.surface_cache
                    .set_extra_camera_positions(&parsed.extra_camera_positions);
            }
            if let Some(ref s4) = self.scene_4bgl {
                self.surface_cache
                    .notify_skin_joints_generation(s4.skin_joints_generation());
            }
            let mut sc_caps = self.surface_cache_format_caps();
            if sc_caps.rg11b10_storage && !self.ensure_sc_lighting_storage_shaders() {
                sc_caps.rg11b10_storage = false;
            }
            let sc_reallocated = self.surface_cache.stage_from_scene(
                &self.device,
                &self.queue,
                &self.meshes,
                scene,
                sc_req,
                cull_mask,
                sc_caps,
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
            if let Some(cfg) = stream_rt_cull {
                self.scene_accel.set_cull_config(cfg);
            } else if let Some(ref req) = sc_req {
                let mut active_cfg = self.scene_accel.cull_config();
                if crate::scene_accel::is_tlas_cull_active(&active_cfg) {
                    active_cfg.camera_pos = req.camera_pos;
                    active_cfg.set_extra_camera_positions(self.surface_cache.extra_camera_positions());
                    self.scene_accel.set_cull_config(active_cfg);
                }
            }
            let rt_skinning_allowed = self.scene_accel.cull_config().rt_skinning_enabled;
            let (skin_available, skin_joints_gen, last_dirty_skin_ranges) =
                match self.scene_4bgl.as_ref() {
                    Some(s4) => (
                        rt_skinning_allowed,
                        s4.skin_joints_generation(),
                        s4.last_dirty_skin_ranges(),
                    ),
                    None => (false, 0, &[][..]),
                };
            let custom_card_queues = sc_req.as_ref().map(|r| &r.custom_shader_by_queue);
            let mut merged_wpo_shaders = self.material_rt_wpo_shaders.clone();
            if let Some(ref req) = sc_req {
                for (&mat_id, &sid) in &req.custom_wpo_shader_by_material {
                    // Ignore reserved RT cull config tags (`0xC000_00xx` -> masked bit 30 set).
                    if sid != 0 && (mat_id & 0x4000_0000) == 0 {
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
            | wgpu::Features::TEXTURE_FORMAT_16BIT_NORM
            | wgpu::Features::RG11B10UFLOAT_RENDERABLE;
        let (selected, _) =
            WgpuKernelExecutor::select_device_features_from(supported, wgpu::Backend::Metal);
        assert!(selected.contains(wgpu::Features::INDIRECT_FIRST_INSTANCE));
        assert!(selected.contains(wgpu::Features::TIMESTAMP_QUERY));
        assert!(selected.contains(wgpu::Features::FLOAT32_FILTERABLE));
        assert!(selected.contains(wgpu::Features::SHADER_F16));
        assert!(selected.contains(wgpu::Features::DEPTH32FLOAT_STENCIL8));
        assert!(selected.contains(wgpu::Features::TEXTURE_FORMAT_16BIT_NORM));
        assert!(selected.contains(wgpu::Features::RG11B10UFLOAT_RENDERABLE));

        let partial = wgpu::Features::FLOAT32_FILTERABLE;
        let (selected_partial, _) =
            WgpuKernelExecutor::select_device_features_from(partial, wgpu::Backend::Metal);
        assert!(selected_partial.contains(wgpu::Features::FLOAT32_FILTERABLE));
        assert!(!selected_partial.contains(wgpu::Features::INDIRECT_FIRST_INSTANCE));
        assert!(!selected_partial.contains(wgpu::Features::TIMESTAMP_QUERY));
        assert!(!selected_partial.contains(wgpu::Features::SHADER_F16));
        assert!(!selected_partial.contains(wgpu::Features::TEXTURE_FORMAT_16BIT_NORM));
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

        // Creating and destroying an unrelated material (not referenced via BINDING_KIND_MATERIAL_SLOT
        // and not altering rt_tex_ids) must preserve cached frame bind groups.
        let bg2 = exec.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("test.rt-mat-param-bg2"),
            layout: &dummy_bgl,
            entries: &[],
        });
        exec.frame_bg_cache.push(bg2);
        exec.create_material(
            88_003,
            &NativeMaterialDesc {
                shader_program_id: 1,
                layout_family_id: 1,
                render_state_bits: 1,
                variant_flags: 0,
                queue: 2550,
                base_color_texture_id: None,
                normal_texture_id: None,
                metallic_roughness_texture_id: None,
                emissive_texture_id: None,
                occlusion_texture_id: None,
                sampler_id: None,
                dynamic_texture_ids: Vec::new(),
                custom_bindings: Vec::new(),
                label: Some("test.transient-water-mat".to_owned()),
            },
            &param_bytes,
        );
        exec.prepare_scene_acceleration(&scene, &rt_cmd, 0xFFFF_FFFF)
            .expect("prepare_scene_acceleration after unrelated create_material");
        assert_eq!(
            exec.gpu_resource_counts().frame_bg_cache_len,
            1,
            "creating an unrelated material without changing rt_tex_ids must preserve frame_bg_cache"
        );
        exec.destroy_material(88_003);
        assert_eq!(
            exec.gpu_resource_counts().frame_bg_cache_len,
            1,
            "destroying a material not bound via BINDING_KIND_MATERIAL_SLOT must preserve frame_bg_cache"
        );
    }

    #[test]
    fn p0a_far_field_isolated_from_near_field_scene_tlas() {
        use forgeax_render_kernel_core::scene::{OBJ_FLAG_RAY_TRACING_FAR_FIELD, OBJ_FLAG_VISIBLE};
        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        if !exec.ray_query_supported() {
            return;
        }
        let tri_vb: [f32; 9] = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let mut vb_bytes = Vec::with_capacity(tri_vb.len() * 4);
        for v in tri_vb {
            vb_bytes.extend_from_slice(&v.to_le_bytes());
        }
        let desc = crate::types::NativeMeshDesc {
            vertex_layout_id: 0,
            vertex_count: 3,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            label: Some("test.ff.tri".to_owned()),
            ..Default::default()
        };
        exec.create_mesh(1, &desc, &vb_bytes, None);
        let mut scene = forgeax_render_kernel_core::scene::RetainedRenderScene::new();
        for (oid, flags, z) in [
            (1u32, OBJ_FLAG_VISIBLE, 10.0f32),
            (
                2u32,
                OBJ_FLAG_VISIBLE | OBJ_FLAG_RAY_TRACING_FAR_FIELD,
                250.0f32,
            ),
        ] {
            scene.object_ids.push(oid);
            scene.mesh_ids.push(1);
            scene.material_ids.push(1);
            scene.layer_masks.push(1);
            scene.obj_flags.push(flags);
            scene.skin_slots.push(0);
            scene.submesh_start.push(0);
            scene.submesh_count.push(0);
            scene.draw_params.push([0.0; 8]);
            scene.local_aabb_min.push([0.0, 0.0, 0.0]);
            scene.local_aabb_max.push([1.0, 1.0, 1.0]);
            scene.world_aabb_min.push([0.0, 0.0, z]);
            scene.world_aabb_max.push([1.0, 1.0, z + 1.0]);
            scene.transforms.push([
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, z, 1.0,
            ]);
        }
        let rt_cmd = [
            (6u32 << 16) | u32::from(super::super::PHYS_DEF_BINDING_SET),
            1u32,
            1u32,
            super::super::executor_types::BINDING_KIND_SCENE_TLAS << 16,
            0u32,
            0u32,
        ];
        exec.prepare_scene_acceleration(&scene, &rt_cmd, 1)
            .expect("prepare_scene_acceleration");
        let stats = exec.scene_accel.stats();
        assert_eq!(
            stats.tlas_instance_count, 1,
            "FarField proxy must NOT live in near-field scene_tlas"
        );
        assert_eq!(
            exec.scene_accel.far_field_instance_count(),
            1,
            "FarField proxy must live exclusively in far_field_tlas"
        );
    }

    #[test]
    fn parse_rt_cull_config_decodes_tagged_carrier_and_honors_last_override() {
        use super::{
            parse_rt_cull_config_from_phys_cmds, RT_CULL_TAG_FAR_FIELD_MAX_DISTANCE,
            RT_CULL_TAG_FLAGS, RT_CULL_TAG_MAX_DISTANCE, RT_CULL_TAG_MIN_SOLID_ANGLE_RAD,
            RT_CULL_TAG_VIEW_DIR_X, RT_CULL_TAG_VIEW_DIR_Y, RT_CULL_TAG_VIEW_DIR_Z,
        };
        use forgeax_render_kernel_core::planner::{cmd_header, PHYS_PREPARE_SURFACE_CACHE};

        let make_carrier = |atlas: u32,
                            cam: [f32; 3],
                            max_dist: f32,
                            angle: f32,
                            ff_dist: f32,
                            flags: u32,
                            vdir: [f32; 3]|
         -> Vec<u32> {
            let pairs = [
                (RT_CULL_TAG_MAX_DISTANCE, max_dist.to_bits()),
                (RT_CULL_TAG_MIN_SOLID_ANGLE_RAD, angle.to_bits()),
                (RT_CULL_TAG_FAR_FIELD_MAX_DISTANCE, ff_dist.to_bits()),
                (RT_CULL_TAG_FLAGS, flags),
                (RT_CULL_TAG_VIEW_DIR_X, vdir[0].to_bits()),
                (RT_CULL_TAG_VIEW_DIR_Y, vdir[1].to_bits()),
                (RT_CULL_TAG_VIEW_DIR_Z, vdir[2].to_bits()),
            ];
            let word_len = (8 + pairs.len() * 2) as u16;
            let mut out = vec![
                cmd_header(PHYS_PREPARE_SURFACE_CACHE, word_len),
                atlas,
                0,
                cam[0].to_bits(),
                cam[1].to_bits(),
                cam[2].to_bits(),
                1.0f32.to_bits(),
                pairs.len() as u32,
            ];
            for (k, v) in pairs {
                out.push(k);
                out.push(v);
            }
            out
        };

        // First entry: Surface Cache with default 300m cull.
        let flags_a = 3u32 | (1 << 2) | (1 << 3) | (1 << 4); // mode=3, dist_to_box, per_inst, skin=true
        let mut stream = make_carrier(
            2048,
            [1.0, 2.0, 3.0],
            300.0,
            0.0174533,
            10_000.0,
            flags_a,
            [0.0, 0.0, -1.0],
        );
        // Second entry: carrier-only (atlas=0) override with mode=2, skin=false, budget=1000.
        let flags_b = 2u32 | (1 << 3) | (1000u32 << 8); // mode=2, dist_to_box=false, per_inst=true, skin=false, budget=1000
        stream.extend(make_carrier(
            0,
            [10.0, 20.0, 30.0],
            250.0,
            0.02,
            8_000.0,
            flags_b,
            [1.0, 0.0, 0.0],
        ));

        let parsed = parse_rt_cull_config_from_phys_cmds(&stream).expect("parsed cull config");
        assert_eq!(parsed.camera_pos, [10.0, 20.0, 30.0]);
        assert_eq!(parsed.max_distance, 250.0);
        assert!((parsed.min_solid_angle_rad - 0.02).abs() < 1e-6);
        assert_eq!(parsed.far_field_max_distance, 8_000.0);
        assert_eq!(parsed.culling_mode, 2);
        assert!(!parsed.use_distance_to_box);
        assert!(parsed.per_instance_culling);
        assert!(!parsed.rt_skinning_enabled);
        assert_eq!(parsed.max_dynamic_blas_updates_per_frame, 1000);
        assert_eq!(parsed.view_dir, [1.0, 0.0, 0.0]);

        // Carrier-only (atlas_size == 0) must not trigger Surface Cache staging.
        let carrier_only = make_carrier(
            0,
            [5.0, 6.0, 7.0],
            300.0,
            0.0174533,
            10_000.0,
            flags_a,
            [0.0, 0.0, 1.0],
        );
        let sc_req = crate::surface_cache::parse_prepare_surface_cache_request(&carrier_only)
            .filter(|req| req.atlas_size > 0);
        assert!(sc_req.is_none());
    }

    #[test]
    fn parse_rt_and_sc_stream_decodes_tlas_build_mode_scalability_and_extra_views() {
        use super::{
            parse_rt_and_sc_config_from_phys_cmds, RT_CULL_TAG_EXTRA_VIEW_BASE, RT_CULL_TAG_FLAGS,
            RT_CULL_TAG_SC_CLIP_SPHERE_RADIUS, RT_CULL_TAG_SC_MIN_MAX_RES,
            RT_CULL_TAG_SC_TEXEL_DENSITY_SCALE,
        };
        use forgeax_render_kernel_core::planner::{cmd_header, PHYS_PREPARE_SURFACE_CACHE};

        // bit5 = 1 (PREFER_FAST_TRACE), bit6 = 1 (skeletal_mesh_cards = false), budget = 500
        let flags = 3u32 | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6) | (500u32 << 8);
        let pairs = [
            (RT_CULL_TAG_FLAGS, flags),
            (RT_CULL_TAG_SC_TEXEL_DENSITY_SCALE, 50.0f32.to_bits()),
            (RT_CULL_TAG_SC_MIN_MAX_RES, 2u32 | (256u32 << 16)),
            (RT_CULL_TAG_SC_CLIP_SPHERE_RADIUS, 25.0f32.to_bits()),
            (RT_CULL_TAG_EXTRA_VIEW_BASE, 10.0f32.to_bits()),
            (RT_CULL_TAG_EXTRA_VIEW_BASE + 1, 20.0f32.to_bits()),
            (RT_CULL_TAG_EXTRA_VIEW_BASE + 2, 30.0f32.to_bits()),
        ];
        let word_len = (8 + pairs.len() * 2) as u16;
        let mut stream = vec![
            cmd_header(PHYS_PREPARE_SURFACE_CACHE, word_len),
            2048,
            1,
            1.0f32.to_bits(),
            2.0f32.to_bits(),
            3.0f32.to_bits(),
            1.0f32.to_bits(),
            pairs.len() as u32,
        ];
        for (k, v) in pairs {
            stream.push(k);
            stream.push(v);
        }

        let parsed = parse_rt_and_sc_config_from_phys_cmds(&stream).expect("parsed rt+sc config");
        assert_eq!(
            parsed.rt_cull.tlas_build_mode,
            crate::scene_accel::TLAS_BUILD_MODE_FAST_TRACE
        );
        assert_eq!(parsed.rt_cull.max_dynamic_blas_updates_per_frame, 500);
        assert_eq!(parsed.sc_scalability.card_texel_density_scale, 50.0);
        assert_eq!(parsed.sc_scalability.card_min_resolution, 2);
        assert_eq!(parsed.sc_scalability.card_max_resolution, 256);
        assert_eq!(parsed.sc_scalability.card_clip_sphere_radius, 25.0);
        assert!(!parsed.sc_scalability.skeletal_mesh_cards);
        assert_eq!(parsed.extra_camera_positions, vec![[10.0, 20.0, 30.0]]);

        // Reserved 0xC000_00xx tags must not leak into custom_wpo_shader_by_material.
        let sc_req = crate::surface_cache::parse_prepare_surface_cache_request(&stream)
            .expect("sc_req");
        assert!(sc_req.custom_wpo_shader_by_material.is_empty());
    }

    #[test]
    fn dynamic_blas_budget_and_tlas_build_mode_enforced_in_executor() {
        use crate::scene_accel::{
            SceneRtCullConfig, TLAS_BUILD_MODE_FAST_BUILD, TLAS_BUILD_MODE_FAST_TRACE,
        };
        use forgeax_render_kernel_core::scene::OBJ_FLAG_VISIBLE;

        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        if !exec.ray_query_supported() {
            return;
        }
        let make_tri_bytes = |offset_x: f32| -> Vec<u8> {
            // 2 triangles (6 vertices) per mesh -> 2 primitives each
            let verts: [f32; 18] = [
                offset_x, 0.0, 0.0,
                offset_x + 1.0, 0.0, 0.0,
                offset_x, 1.0, 0.0,
                offset_x, 0.0, 0.0,
                offset_x + 1.0, 1.0, 0.0,
                offset_x, 1.0, 0.0,
            ];
            let mut out = Vec::with_capacity(verts.len() * 4);
            for v in verts {
                out.extend_from_slice(&v.to_le_bytes());
            }
            out
        };
        let desc = crate::types::NativeMeshDesc {
            vertex_layout_id: 0,
            vertex_count: 6,
            index_count: 0,
            is_uint32_index: false,
            topology: 0,
            submeshes: Vec::new(),
            vertex_streams: Vec::new(),
            label: Some("test.dyn.budget".to_owned()),
            ..Default::default()
        };
        for mid in [1u32, 2u32] {
            exec.create_mesh(mid, &desc, &make_tri_bytes(0.0), None);
            // Bump version to 2 so both meshes enter the dynamic BLAS path on initial build.
            exec.update_mesh_vertices(mid, &make_tri_bytes(0.1)).unwrap();
        }
        let mut scene = forgeax_render_kernel_core::scene::RetainedRenderScene::new();
        // Both meshes stay within 1 deg solid-angle cull (r=0.866 at z=2m and z=20m).
        for (oid, mid, dist_z) in [(1u32, 1u32, 2.0f32), (2u32, 2u32, 20.0f32)] {
            scene.object_ids.push(oid);
            scene.mesh_ids.push(mid);
            scene.material_ids.push(1);
            scene.layer_masks.push(1);
            scene.obj_flags.push(OBJ_FLAG_VISIBLE);
            scene.skin_slots.push(0);
            scene.submesh_start.push(0);
            scene.submesh_count.push(0);
            scene.draw_params.push([0.0; 8]);
            scene.local_aabb_min.push([0.0, 0.0, 0.0]);
            scene.local_aabb_max.push([1.0, 1.0, 1.0]);
            scene.world_aabb_min.push([0.0, 0.0, dist_z]);
            scene.world_aabb_max.push([1.0, 1.0, dist_z + 1.0]);
            scene.transforms.push([
                1.0, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                0.0, 0.0, dist_z, 1.0,
            ]);
        }
        let rt_cmd = [
            (6u32 << 16) | u32::from(super::super::PHYS_DEF_BINDING_SET),
            1u32,
            1u32,
            super::super::executor_types::BINDING_KIND_SCENE_TLAS << 16,
            0u32,
            0u32,
        ];

        // Frame 1: initial build of both dynamic BLASes (must build regardless of budget) + FAST_BUILD.
        let mut cfg = SceneRtCullConfig::default_for_camera([0.0, 0.0, 0.0]);
        cfg.max_dynamic_blas_updates_per_frame = 2; // allows only 1 of the two 2-tri meshes per frame
        cfg.tlas_build_mode = TLAS_BUILD_MODE_FAST_BUILD;
        exec.set_rt_cull_config(cfg);
        exec.prepare_scene_acceleration(&scene, &rt_cmd, 1).unwrap();
        let mut enc = exec.device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        exec.scene_accel
            .encode_pending_builds(&mut enc, &exec.meshes, &exec.buffers);
        exec.queue.submit(std::iter::once(enc.finish()));
        exec.scene_accel.mark_frame_submitted();

        // Frame 2: dirty BOTH meshes; budget = 2 triangles => closer mesh refits, farther mesh is skipped!
        exec.update_mesh_vertices(1, &make_tri_bytes(0.2)).unwrap();
        exec.update_mesh_vertices(2, &make_tri_bytes(0.2)).unwrap();
        exec.prepare_scene_acceleration(&scene, &rt_cmd, 1).unwrap();
        let st = exec.scene_accel_skinned_stats();
        assert_eq!(st.total_blas_refits, 1, "only 1 of 2 dirty dynamic BLASes should refit under 2-tri budget");
        assert_eq!(st.total_dynamic_blas_skipped, 1, "second dynamic BLAS must be throttled");
        assert_eq!(st.total_dynamic_primitives_skipped, 2);

        // Frame 3: switching TLAS BuildMode to PREFER_FAST_TRACE succeeds and recreates TLAS cleanly.
        cfg.tlas_build_mode = TLAS_BUILD_MODE_FAST_TRACE;
        exec.set_rt_cull_config(cfg);
        exec.prepare_scene_acceleration(&scene, &rt_cmd, 1).unwrap();
        assert_eq!(exec.scene_accel.cull_config().tlas_build_mode, TLAS_BUILD_MODE_FAST_TRACE);
    }

    #[test]
    fn camera_motion_preserves_frame_bg_cache_and_skips_unchanged_tlas_rebuild() {
        use super::super::executor_types::{
            FrameBindingEntry, BINDING_KIND_SCENE_RT_TEX_TABLE, BINDING_KIND_SCENE_TLAS,
        };
        use super::super::PHYS_DEF_BINDING_SET;
        use crate::scene_accel_cull::{SceneRtCullConfig, RT_CULL_MODE_DISTANCE_OR_SOLID_ANGLE};
        use crate::types::{NativeMaterialDesc, NativeMeshDesc, NativeTextureDesc};
        use forgeax_render_kernel_core::scene::{RetainedRenderScene, OBJ_FLAG_VISIBLE};

        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        if !exec.ray_query_supported() {
            return;
        }

        for tex_id in [91_001u32, 91_002u32] {
            exec.create_texture(
                tex_id,
                &NativeTextureDesc {
                    width: 4,
                    height: 4,
                    format_code: 2, // Rgba8Unorm
                    usage: 0x04 | 0x02,
                    mip_level_count: 1,
                    array_layer_count: 1,
                    sample_count: 1,
                    ..Default::default()
                },
                Some(&[255u8; 4 * 4 * 4]),
            );
        }
        let param_bytes = vec![0u8; 64];
        for (mat_id, tex_id) in [(92_001u32, 91_001u32), (92_002u32, 91_002u32)] {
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
                    label: Some("test.rt-cull-mat".to_owned()),
                },
                &param_bytes,
            );
        }
        let tri_vb: [f32; 9] = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let mut vb_bytes = Vec::with_capacity(tri_vb.len() * 4);
        for v in tri_vb {
            vb_bytes.extend_from_slice(&v.to_le_bytes());
        }
        exec.create_mesh(
            93_001,
            &NativeMeshDesc {
                vertex_layout_id: 0,
                vertex_count: 3,
                index_count: 0,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
                vertex_streams: Vec::new(),
                label: Some("test.rt-cull-tri".to_owned()),
                ..Default::default()
            },
            &vb_bytes,
            None,
        );

        let mut scene = RetainedRenderScene::new();
        for (oid, mat_id, z) in [(1u32, 92_001u32, 5.0f32), (2u32, 92_002u32, 45.0f32)] {
            scene.object_ids.push(oid);
            scene.mesh_ids.push(93_001);
            scene.material_ids.push(mat_id);
            scene.layer_masks.push(1);
            scene.obj_flags.push(OBJ_FLAG_VISIBLE);
            scene.skin_slots.push(0);
            scene.submesh_start.push(0);
            scene.submesh_count.push(0);
            scene.draw_params.push([0.0; 8]);
            scene.local_aabb_min.push([0.0, 0.0, 0.0]);
            scene.local_aabb_max.push([1.0, 1.0, 0.1]);
            scene.world_aabb_min.push([0.0, 0.0, z]);
            scene.world_aabb_max.push([1.0, 1.0, z + 0.1]);
            scene.transforms.push([
                1.0, 0.0, 0.0, 0.0,
                0.0, 1.0, 0.0, 0.0,
                0.0, 0.0, 1.0, 0.0,
                0.0, 0.0, z, 1.0,
            ]);
        }
        let rt_cmd = [
            (6u32 << 16) | u32::from(PHYS_DEF_BINDING_SET),
            1u32,
            1u32,
            BINDING_KIND_SCENE_TLAS << 16,
            0u32,
            0u32,
        ];

        // Frame 1: both objects inside max_distance=50.
        let mut cfg = SceneRtCullConfig {
            camera_pos: [0.0, 0.0, 0.0],
            max_distance: 50.0,
            min_solid_angle_rad: 0.0,
            culling_mode: RT_CULL_MODE_DISTANCE_OR_SOLID_ANGLE,
            ..SceneRtCullConfig::default()
        };
        exec.set_rt_cull_config(cfg);
        exec.prepare_scene_acceleration(&scene, &rt_cmd, 1).unwrap();
        let mut enc = exec
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        exec.scene_accel
            .encode_pending_builds(&mut enc, &exec.meshes, &exec.buffers);
        exec.queue.submit(std::iter::once(enc.finish()));
        exec.scene_accel.mark_frame_submitted();
        let initial_tex_ids = exec.scene_accel.rt_tex_ids().to_vec();

        // Populate frame_bg_cache with a real bindless RT texture array bind group (exercising
        // PARTIALLY_BOUND_BINDING_ARRAY and borrowed cache hits).
        if exec.bindless_textures_supported() {
            let bgl = exec
                .device
                .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                    label: Some("test.rt-partial-array-bgl"),
                    entries: &[wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::COMPUTE,
                        ty: wgpu::BindingType::Texture {
                            sample_type: wgpu::TextureSampleType::Float { filterable: true },
                            view_dimension: wgpu::TextureViewDimension::D2,
                            multisampled: false,
                        },
                        count: std::num::NonZeroU32::new(
                            crate::scene_accel::SCENE_RT_TEX_TABLE_SIZE as u32,
                        ),
                    }],
                });
            exec.frame_binding_sets.insert(
                77,
                vec![FrameBindingEntry {
                    slot: 0,
                    kind: BINDING_KIND_SCENE_RT_TEX_TABLE,
                    handle: 0,
                    offset: 0,
                }],
            );
            use super::super::executor_bindings::FrameBgSlot;
            use super::super::executor_types::FrameBgOwner;
            let owner = || FrameBgOwner::Explicit(std::borrow::Cow::Borrowed(&bgl));
            let fresh = exec
                .prepare_frame_bg_slot(owner(), 0, 77, None)
                .expect("create partially-bound RT tex array bind group");
            let slot_a = exec.commit_frame_bg_slot(fresh);
            let hit = exec
                .prepare_frame_bg_slot(owner(), 0, 77, None)
                .expect("borrowed frame cache hit");
            assert!(matches!(hit, FrameBgSlot::Cached(_)));
            let slot_b = exec.commit_frame_bg_slot(hit);
            assert_eq!(slot_a, slot_b);
            assert_eq!(exec.gpu_resource_counts().frame_bg_cache_len, 1);
        } else {
            let dummy_bgl = exec
                .device
                .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                    label: Some("test.rt-cull-bgl"),
                    entries: &[],
                });
            let bg = exec.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("test.rt-cull-bg"),
                layout: &dummy_bgl,
                entries: &[],
            });
            exec.frame_bg_cache.push(bg);
        }

        // Frame 2: small camera move keeping both objects inside cull radius -> skips TLAS rebuild
        // AND keeps frame_bg_cache intact.
        cfg.camera_pos = [0.0, 0.0, 1.0];
        exec.set_rt_cull_config(cfg);
        exec.prepare_scene_acceleration(&scene, &rt_cmd, 1).unwrap();
        assert!(
            !exec.scene_accel.has_pending_gpu_build(),
            "camera move with identical cull membership must skip TLAS rebuild"
        );
        assert_eq!(exec.gpu_resource_counts().frame_bg_cache_len, 1);

        // Frame 3: move camera to z=-10 so object 2 (z=45, dist=55 > 50) is culled.
        // TLAS must rebuild (instance count drops 2 -> 1), yet rt_tex_ids stays stable so
        // frame_bg_cache is NOT invalidated!
        cfg.camera_pos = [0.0, 0.0, -10.0];
        exec.set_rt_cull_config(cfg);
        exec.prepare_scene_acceleration(&scene, &rt_cmd, 1).unwrap();
        assert!(
            exec.scene_accel.has_pending_gpu_build(),
            "cull membership change must schedule TLAS rebuild"
        );
        assert_eq!(exec.scene_accel_stats().tlas_instance_count, 1);
        assert_eq!(exec.scene_accel.rt_tex_ids(), initial_tex_ids.as_slice());
        assert_eq!(
            exec.gpu_resource_counts().frame_bg_cache_len,
            1,
            "culling an object in a non-overflow scene must not invalidate frame_bg_cache"
        );
    }

    #[test]
    fn split_stream_static_mesh_stays_static_and_compacts_without_frame0_readback() {
        use super::super::executor_types::BINDING_KIND_SCENE_TLAS;
        use super::super::PHYS_DEF_BINDING_SET;
        use crate::types::{
            NativeMeshCardBounds, NativeMeshCardLayout, NativeMeshCardProjection, NativeMeshDesc,
            NativeMeshVertexStreamDesc, NativeVertexAttribute,
        };
        use forgeax_render_kernel_core::planner::{cmd_header, PHYS_PREPARE_SURFACE_CACHE};
        use forgeax_render_kernel_core::scene::{RetainedRenderScene, OBJ_FLAG_VISIBLE};

        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };

        // 5-stream style split buffer: Stream 0 positions (12B * 3 = 36B) + Stream 1 UV0 (8B * 3 = 24B)
        // + Stream 2 tangentFrame32 (4B * 3 = 12B) => 24B/vertex total.
        let mut bytes = Vec::new();
        for p in [[0.0f32, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]] {
            for c in p {
                bytes.extend_from_slice(&c.to_le_bytes());
            }
        }
        for uv in [[0.0f32, 0.0], [1.0, 0.0], [0.0, 1.0]] {
            for c in uv {
                bytes.extend_from_slice(&c.to_le_bytes());
            }
        }
        for _ in 0..3 {
            bytes.extend_from_slice(&0u32.to_le_bytes());
        }
        let mut idx_bytes = Vec::new();
        for i in [0u16, 1, 2] {
            idx_bytes.extend_from_slice(&i.to_le_bytes());
        }

        let streams = vec![
            NativeMeshVertexStreamDesc {
                offset: 0,
                size: 36,
                array_stride: 12,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x3".to_owned(),
                    offset: 0,
                    shader_location: 0,
                }],
            },
            NativeMeshVertexStreamDesc {
                offset: 36,
                size: 24,
                array_stride: 8,
                attributes: vec![NativeVertexAttribute {
                    format: "float32x2".to_owned(),
                    offset: 0,
                    shader_location: 2,
                }],
            },
            NativeMeshVertexStreamDesc {
                offset: 60,
                size: 12,
                array_stride: 4,
                attributes: vec![NativeVertexAttribute {
                    format: "uint32".to_owned(),
                    offset: 0,
                    shader_location: 14,
                }],
            },
        ];

        let card_layout = NativeMeshCardLayout {
            bounds: NativeMeshCardBounds {
                min: [0.0, 0.0, -0.1],
                max: [1.0, 1.0, 0.1],
            },
            cards: vec![NativeMeshCardProjection {
                origin: [0.0, 0.0, 0.1],
                u: [1.0, 0.0, 0.0],
                v: [0.0, 1.0, 0.0],
                n: [0.0, 0.0, 1.0],
                width: 1.0,
                height: 1.0,
                depth: 0.2,
                is_split_layer: None,
            }],
            mostly_two_sided: false,
        };

        let mesh_id = 96_001u32;
        exec.create_mesh(
            mesh_id,
            &NativeMeshDesc {
                vertex_layout_id: 1,
                vertex_count: 3,
                index_count: 3,
                is_uint32_index: false,
                topology: 0,
                submeshes: Vec::new(),
                vertex_streams: streams,
                label: Some("test.5stream.static".to_owned()),
                card_layout: Some(card_layout.clone()),
            },
            &bytes,
            Some(&idx_bytes),
        );

        let mesh = exec.meshes.get(&mesh_id).expect("created split-stream mesh");
        assert_eq!(mesh.version, 1, "split-stream create_mesh must stay at version=1");
        assert!(
            !mesh.is_dynamic_geometry,
            "5-stream static mesh must stay is_dynamic_geometry == false"
        );
        assert_eq!(mesh.vertex_stride, 12);
        assert_eq!(mesh.raw_vertex_stride, 24);
        assert!(mesh.has_cooked_card_templates);

        // set_mesh_cooked_card_layout must NOT bump version or mark dynamic.
        assert!(exec.set_mesh_cooked_card_layout(mesh_id, &card_layout));
        let mesh_after_card = exec.meshes.get(&mesh_id).unwrap();
        assert_eq!(mesh_after_card.version, 1);
        assert!(!mesh_after_card.is_dynamic_geometry);

        if exec.ray_query_supported() {
            assert!(
                mesh_after_card.rt_triangles.is_some(),
                "cooked-card mesh must compute rt_triangles eagerly on CPU to avoid Frame-0 sync readback"
            );
            let mut scene = RetainedRenderScene::new();
            scene.object_ids.push(1);
            scene.mesh_ids.push(mesh_id);
            scene.material_ids.push(1);
            scene.layer_masks.push(1);
            scene.obj_flags.push(OBJ_FLAG_VISIBLE);
            scene.skin_slots.push(0);
            scene.submesh_start.push(0);
            scene.submesh_count.push(0);
            scene.draw_params.push([0.0; 8]);
            scene.local_aabb_min.push([0.0, 0.0, -0.1]);
            scene.local_aabb_max.push([1.0, 1.0, 0.1]);
            scene.world_aabb_min.push([0.0, 0.0, -0.1]);
            scene.world_aabb_max.push([1.0, 1.0, 0.1]);
            scene.transforms.push([
                1.0, 0.0, 0.0, 0.0, //
                0.0, 1.0, 0.0, 0.0, //
                0.0, 0.0, 1.0, 0.0, //
                0.0, 0.0, 0.0, 1.0,
            ]);
            let stream = [
                cmd_header(PHYS_PREPARE_SURFACE_CACHE, 8),
                1024u32,
                1u32,
                0.0f32.to_bits(),
                0.0f32.to_bits(),
                3.0f32.to_bits(),
                1.0f32.to_bits(),
                64u32,
                (6u32 << 16) | u32::from(PHYS_DEF_BINDING_SET),
                1u32,
                1u32,
                BINDING_KIND_SCENE_TLAS << 16,
                0u32,
                0u32,
            ];
            // Frame 0: build static BLAS with zero synchronous GPU VB/IB readbacks.
            exec.prepare_scene_acceleration(&scene, &stream, 1).unwrap();
            assert_eq!(
                exec.rt_sync_readbacks(),
                0,
                "5-stream mesh with cooked card layout must incur zero Frame-0 sync readbacks"
            );
            let mut enc = exec
                .device
                .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
            exec.scene_accel
                .encode_pending_builds(&mut enc, &exec.meshes, &exec.buffers);
            exec.queue.submit(std::iter::once(enc.finish()));
            exec.scene_accel.mark_frame_submitted();
            exec.poll_device_sync();

            // Drive async BLAS compaction readiness + finalization across two frames.
            for _ in 0..3 {
                exec.prepare_scene_acceleration(&scene, &stream, 1).unwrap();
                exec.poll_device_sync();
            }
            let stats = exec.scene_accel_stats();
            assert_eq!(stats.blas_count, 1);
            assert_eq!(
                stats.compacted_blas_count, 1,
                "5-stream static mesh must qualify for static BLAS compaction"
            );
        }

        // Only actual vertex/index mutation sets is_dynamic_geometry = true.
        exec.update_mesh_vertices(mesh_id, &bytes).unwrap();
        assert!(exec.meshes.get(&mesh_id).unwrap().is_dynamic_geometry);
    }

    #[test]
    fn create_mesh_eagerly_computes_submesh_local_bounds_and_guards_multi_submesh_cooked_cards() {
        use crate::types::{
            NativeMeshCardBounds, NativeMeshCardLayout, NativeMeshCardProjection, NativeMeshDesc,
            NativeSubmeshDesc,
        };

        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };

        // 6 vertices (12B stride):
        //   Submesh 0 (verts 0..3): X in [0..2], Y in [0..1], Z = 0
        //   Submesh 1 (verts 3..6, base_vertex = 3): X in [10..12], Y in [5..6], Z = 3
        let verts: [[f32; 3]; 6] = [
            [0.0, 0.0, 0.0],
            [2.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [10.0, 5.0, 3.0],
            [12.0, 5.0, 3.0],
            [10.0, 6.0, 3.0],
        ];
        let mut vb = Vec::with_capacity(verts.len() * 12);
        for p in verts {
            for c in p {
                vb.extend_from_slice(&c.to_le_bytes());
            }
        }
        let mut ib = Vec::new();
        for i in [0u16, 1, 2, 0, 1, 2] {
            ib.extend_from_slice(&i.to_le_bytes());
        }

        let card_layout = NativeMeshCardLayout {
            bounds: NativeMeshCardBounds {
                min: [0.0, 0.0, 0.0],
                max: [12.0, 6.0, 3.0],
            },
            cards: vec![NativeMeshCardProjection {
                origin: [0.0, 0.0, 3.0],
                u: [1.0, 0.0, 0.0],
                v: [0.0, 1.0, 0.0],
                n: [0.0, 0.0, 1.0],
                width: 12.0,
                height: 6.0,
                depth: 3.0,
                is_split_layer: None,
            }],
            mostly_two_sided: false,
        };

        let mesh_id = 96_002u32;
        exec.create_mesh(
            mesh_id,
            &NativeMeshDesc {
                vertex_layout_id: 0,
                vertex_count: 6,
                index_count: 6,
                is_uint32_index: false,
                topology: 0,
                submeshes: vec![
                    NativeSubmeshDesc {
                        first_index: 0,
                        index_count: 3,
                        base_vertex: 0,
                        first_vertex: 0,
                        vertex_count: 3,
                    },
                    NativeSubmeshDesc {
                        first_index: 3,
                        index_count: 3,
                        base_vertex: 3,
                        first_vertex: 0,
                        vertex_count: 3,
                    },
                ],
                vertex_streams: Vec::new(),
                label: Some("test.multi.submesh".to_owned()),
                card_layout: Some(card_layout.clone()),
            },
            &vb,
            Some(&ib),
        );

        let mesh = exec.meshes.get(&mesh_id).expect("multi-submesh mesh");
        let bounds = mesh
            .submesh_local_bounds
            .as_ref()
            .expect("submesh_local_bounds must be computed eagerly on CPU in create_mesh");
        assert_eq!(bounds.len(), 2);
        assert_eq!(bounds[0], ([0.0, 0.0, 0.0], [2.0, 1.0, 0.0]));
        assert_eq!(bounds[1], ([10.0, 5.0, 3.0], [12.0, 6.0, 3.0]));
        assert!(
            !mesh.has_cooked_card_templates && mesh.submesh_card_templates.is_none(),
            "multi-submesh mesh must not adopt single whole-mesh cooked card template"
        );
        assert!(
            !exec.set_mesh_cooked_card_layout(mesh_id, &card_layout),
            "set_mesh_cooked_card_layout must reject multi-submesh meshes"
        );

        exec.invalidate_mesh_submeshes(mesh_id);
        let after = exec.meshes.get(&mesh_id).unwrap();
        assert!(after.submesh_local_bounds.is_none());
        assert!(after.rt_triangles.is_none());
        assert!(!after.is_dynamic_geometry);
    }

    #[test]
    fn ensure_sc_lighting_storage_shaders_reverts_and_invalidates_bg_cache_on_failure() {
        use crate::types::NativeShaderProgramDesc;

        let Ok(mut exec) = WgpuKernelExecutor::new_headless() else {
            return;
        };
        let valid_wgsl = r#"
@group(0) @binding(0) var out_sc_direct: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(1)
fn cs_main() {
  textureStore(out_sc_direct, vec2<i32>(0, 0), vec4<f32>(1.0));
}
"#;
        exec.register_shader_program(
            97_001,
            NativeShaderProgramDesc {
                code: valid_wgsl.to_owned(),
                compute_entry_point: Some("cs_main".to_owned()),
                ..Default::default()
            },
        )
        .expect("register valid sc lighting shader");

        // Inject a broken second lighting shader directly into the map to force a compile Err
        // during rg11b10ufloat specialization (simulating a backend lacking rg11b10 storage).
        let dummy_bgl = exec
            .device
            .create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("test.sc.fallback.bgl"),
                entries: &[],
            });
        let dummy_bg = exec.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("test.sc.fallback.bg"),
            layout: &dummy_bgl,
            entries: &[],
        });
        exec.frame_bg_cache.push(dummy_bg);
        if let Some(sh) = exec.shaders.get_mut(&97_001) {
            sh.desc.code = sh.desc.code.replace(
                "out_sc_direct: texture_storage_2d<rgba16float, write>",
                "out_sc_direct: texture_storage_2d<rg11b10ufloat, write>",
            );
            let pso_layout = exec
                .device
                .create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                    label: Some("test.sc.dummy.pl"),
                    bind_group_layouts: &[],
                    immediate_size: 0,
                });
            let dummy_mod = exec
                .device
                .create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("test.sc.dummy.mod"),
                    source: wgpu::ShaderSource::Wgsl(
                        "@compute @workgroup_size(1) fn cs_main() {}".into(),
                    ),
                });
            sh.compute_pipeline = Some(exec.device.create_compute_pipeline(
                &wgpu::ComputePipelineDescriptor {
                    label: Some("test.sc.dummy.pso"),
                    layout: Some(&pso_layout),
                    module: &dummy_mod,
                    entry_point: Some("cs_main"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    cache: None,
                },
            ));
        }
        // Register a second valid shader first, then corrupt its WGSL so rg11b10 specialization errors.
        exec.register_shader_program(
            97_002,
            NativeShaderProgramDesc {
                code: valid_wgsl.to_owned(),
                compute_entry_point: Some("cs_main".to_owned()),
                ..Default::default()
            },
        )
        .expect("register second sc lighting shader");
        if let Some(sh2) = exec.shaders.get_mut(&97_002) {
            sh2.desc.code =
                "var out_sc_final: texture_storage_2d<rgba16float, write>; INVALID WGSL SYNTAX"
                    .to_owned();
        }
        let ok = exec.ensure_sc_lighting_storage_shaders();
        assert!(
            !ok,
            "ensure_sc_lighting_storage_shaders must return false when any shader fails compilation"
        );
        let sh1 = exec.shaders.get(&97_001).unwrap();
        assert!(
            sh1.desc
                .code
                .contains("out_sc_direct: texture_storage_2d<rgba16float, write>"),
            "previously specialized shader must be reverted back to rgba16float on failure"
        );
        assert!(sh1.compute_pipeline.is_none());
        assert!(
            exec.frame_bg_cache.is_empty(),
            "clearing compute_pipeline during revert must invalidate frame_bg_cache"
        );
    }
}
