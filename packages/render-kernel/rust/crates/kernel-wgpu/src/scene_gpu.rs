//! Fixed 4-BGL GPU scene buffers and incremental dirty-row synchronization for `kernel-wgpu`.
//!
//! Layout contract (`LAYOUT_FAMILY_SCENE_4BGL = 2`):
//! - `@group(0) @binding(0)`: `var<uniform> view` (dynamic offset into `frame_uniform_buffer`)
//! - `@group(1) @binding(0)`: `var<uniform> material` (per-material UBO, updated in-place on `param_dirty`)
//! - `@group(2) @binding(0)`: `var<storage, read> scene_objects: array<SceneObjectGpu>` (96B/row, coalesced dirty-range sync)
//! - `@group(2) @binding(1)`: `var<storage, read> scene_lights: array<SceneLightGpu>` (`LIGHT_GPU_BYTES` per light, packed by `kernel-core::light_bvh`)
//! - `@group(2) @binding(14)`: `var<storage, read> scene_light_tree: array<LightTreeNode>` (32B/node point-query tree)
//! - `@group(2) @binding(16)`: `var<storage, read> s_cluster_data: array<u32>` (clustered lighting header + cell ranges + light indices)
//! - `@group(2) @binding(17..21)`: HZB pyramid, previous-frame SSR history, SSAO mask, reflection probe PMREM array & table UBO
//! - `@group(3) @binding(0)`: `var<storage, read> instance_rows: array<u32>` (sorted/instanced row indirection)

use crate::types::{NativeCustomMaterialBinding, NativeCustomMaterialLayoutEntry};
use forgeax_render_kernel_core::light_bvh::LightGpuTable;
use forgeax_render_kernel_core::pso::VIEW_UNIFORM_SLOT_STRIDE;
use forgeax_render_kernel_core::scene::RetainedRenderScene;
use std::collections::HashMap;
use std::num::NonZeroU64;

#[path = "instance_frustum.rs"]
mod instance_frustum;

#[path = "scene_gpu_layouts.rs"]
mod scene_gpu_layouts;
#[allow(unused_imports)]
pub(crate) use scene_gpu_layouts::mesh_scene_layout_entries;
pub use scene_gpu_layouts::{
    mesh_scene_group2_bindings, supports_extended_lighting_for_limits,
    supports_forward_extras_for_limits, EXTENDED_LIGHTING_MIN_ARRAY_LAYERS,
    EXTENDED_LIGHTING_MIN_SAMPLED_TEXTURES, EXTENDED_LIGHTING_MIN_STORAGE_BUFFERS,
    FORWARD_EXTRAS_MIN_SAMPLED_TEXTURES, MESH_SCENE_BGL_BINDINGS,
    MESH_SCENE_CLUSTER_DATA_BINDING, MESH_SCENE_GROUP2_BASE_WGSL_BINDINGS,
    MESH_SCENE_GROUP2_WGSL_BINDINGS, MESH_SCENE_GROUP_INDEX, MESH_SCENE_HZB_BINDING,
    MESH_SCENE_INSTANCE_PAYLOAD_BINDING, MESH_SCENE_LIGHT_TREE_BINDING, MESH_SCENE_LTC_GGX_BINDING,
    MESH_SCENE_LTC_LAMBERT_BINDING,
    MESH_SCENE_PLANAR_REFLECTION_TEX_BINDING, MESH_SCENE_PLANAR_REFLECTION_UBO_BINDING,
    MESH_SCENE_PROBE_PMREM_ARRAY_BINDING, MESH_SCENE_PROBE_TABLE_BINDING,
    MESH_SCENE_SHADOW_POINT_BINDING, MESH_SCENE_SHADOW_SPOT_BINDING, MESH_SCENE_SSAO_MASK_BINDING,
    MESH_SCENE_SSR_HISTORY_BINDING, MESH_SCENE_VOLUMETRIC_FOG_BINDING,
    PLANAR_REFLECTION_UNIFORM_BYTES,
    REFLECTION_PROBE_TABLE_UNIFORM_BYTES, SCENE_4BGL_MIN_FRAGMENT_SSBOS,
    SCENE_4BGL_MIN_VERTEX_SSBOS, SCENE_LIGHT_STRIDE_BYTES, SCENE_OBJECT_STRIDE_BYTES,
    SKYLIGHT_UNIFORM_BYTES, SKY_SH_UNIFORM_BYTES, VIEW_UNIFORM_ENV_SKY_SH_OFFSET,
};
const VIEW_BINDING_SIZE: u64 = VIEW_UNIFORM_SLOT_STRIDE as u64;
/// Wave E `ViewUniform.translated_world_origin` float offset and `vertex_stream_mask` selector re-export.
pub const VIEW_TRANSLATED_WORLD_ORIGIN_FLOAT_OFFSET: usize = 504;
pub const SCENE_4BGL_DEFAULT_VERTEX_STREAM_MASK: u32 = 0;

/// Packed 96-byte per-object GPU row (`world` + `params0` + `params1`).
#[repr(C)]
#[derive(Clone, Copy)]
struct SceneObjectGpu {
    world: [f32; 16],
    params0: [f32; 4],
    params1: [f32; 4],
}

#[inline]
fn is_identity_mat4(m: &[f32; 16]) -> bool {
    m[0] == 1.0
        && m[1] == 0.0
        && m[2] == 0.0
        && m[3] == 0.0
        && m[4] == 0.0
        && m[5] == 1.0
        && m[6] == 0.0
        && m[7] == 0.0
        && m[8] == 0.0
        && m[9] == 0.0
        && m[10] == 1.0
        && m[11] == 0.0
        && m[12] == 0.0
        && m[13] == 0.0
        && m[14] == 0.0
        && m[15] == 1.0
}

#[inline]
fn mul_mat4_col_major(a: &[f32; 16], b: &[f32; 16]) -> [f32; 16] {
    let mut out = [0.0f32; 16];
    for col in 0..4 {
        let c = col * 4;
        let b0 = b[c];
        let b1 = b[c + 1];
        let b2 = b[c + 2];
        let b3 = b[c + 3];
        out[c] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
        out[c + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
        out[c + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
        out[c + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
    }
    out
}

/// Resolve retained instance matrices in absolute world space before any
/// raster-only view translation. Both raster and ray queries consume this order.
pub(crate) fn batch_worlds<'a>(
    parent: &'a [f32; 16],
    batch: &'a forgeax_render_kernel_core::scene::InstanceBatch,
) -> impl ExactSizeIterator<Item = [f32; 16]> + 'a {
    let multiply = batch.matrices_local && !is_identity_mat4(parent);
    batch.matrices.iter().map(move |matrix| {
        if multiply {
            mul_mat4_col_major(parent, matrix)
        } else {
            *matrix
        }
    })
}

/// Bytes before the first row of the scene bounds buffer: slot base, slot count, row count, and
/// the index of the occlusion arguments' rejected-row counter record (`u32::MAX` without one).
pub const SCENE_BOUNDS_HEADER_BYTES: usize = 16;
/// One row of the scene bounds buffer: world AABB min and max as two `vec4<f32>`.
pub const SCENE_BOUNDS_STRIDE_BYTES: usize = 32;

/// World bounds of every dynamic object row, for GPU occlusion tests. Exists only while a
/// consumer has enabled it; rows follow the same dirty ranges as the object rows.
struct SceneBoundsGpu {
    buf: wgpu::Buffer,
    cap_rows: usize,
    need_full: bool,
    staging: Vec<[f32; 8]>,
    slots: [u32; 2],
    counter_record: u32,
}

#[inline]
fn retire_buffer(buf: wgpu::Buffer, deferred: &mut Option<&mut Vec<wgpu::Buffer>>) {
    if let Some(list) = deferred.as_deref_mut() {
        list.push(buf);
    } else {
        buf.destroy();
    }
}

fn create_skin_joints_buffer(device: &wgpu::Device, capacity: usize) -> wgpu::Buffer {
    crate::executor::create_traceable_buffer(
        device,
        &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.skin-joints"),
            size: (capacity * 64) as u64,
            usage: wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::COPY_DST
                | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: false,
        },
    )
}

impl SceneBoundsGpu {
    fn new(device: &wgpu::Device, cap_rows: usize) -> Self {
        Self {
            buf: Self::create(device, cap_rows),
            cap_rows,
            need_full: true,
            staging: Vec::new(),
            slots: [0, 0],
            counter_record: u32::MAX,
        }
    }

    fn create(device: &wgpu::Device, cap_rows: usize) -> wgpu::Buffer {
        crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.scene-bounds"),
            size: (SCENE_BOUNDS_HEADER_BYTES + cap_rows * SCENE_BOUNDS_STRIDE_BYTES) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        })
    }

    /// Replaces the buffer when the row capacity changed; true when it did.
    fn ensure_capacity(
        &mut self,
        device: &wgpu::Device,
        deferred: &mut Option<&mut Vec<wgpu::Buffer>>,
        cap_rows: usize,
    ) -> bool {
        if cap_rows == self.cap_rows {
            return false;
        }
        let old = std::mem::replace(&mut self.buf, Self::create(device, cap_rows));
        retire_buffer(old, deferred);
        self.cap_rows = cap_rows;
        self.need_full = true;
        true
    }

    fn upload_rows(
        &mut self,
        staging: &mut crate::staging_ring::FrameUploadStaging,
        scene: &RetainedRenderScene,
        start: usize,
        end: usize,
    ) {
        self.staging.clear();
        for row in start..end {
            let lo = scene.world_aabb_min[row];
            let hi = scene.world_aabb_max[row];
            self.staging.push([lo[0], lo[1], lo[2], 0.0, hi[0], hi[1], hi[2], 0.0]);
        }
        staging.push(
            &self.buf,
            (SCENE_BOUNDS_HEADER_BYTES + start * SCENE_BOUNDS_STRIDE_BYTES) as u64,
            as_byte_slice(&self.staging),
        );
    }
}

/// Bytes of one indirect argument record of an occluded draw.
pub const OCCLUSION_ARG_STRIDE_BYTES: usize = 20;

/// Buffers behind a frame's occluded draws; exist only while a consumer has enabled them.
/// `args` and `slot_draw` are uploaded from the plan each frame; a GPU pass fills the instance
/// counts in `args` and the rows in `visible_rows`, which scene group 3 names for those draws.
pub(super) struct OcclusionDrawsGpu {
    args_buf: wgpu::Buffer,
    args_cap: usize,
    slot_draw_buf: wgpu::Buffer,
    slot_cap: usize,
    pub(super) visible_rows_buf: wgpu::Buffer,
    visible_cap: usize,
    visible_bind_group: wgpu::BindGroup,
    pub(super) visible_surface_visible_bg: Option<wgpu::BindGroup>,
    /// The same three for the retest: arguments, rows and group 3 over them.
    retest_args_buf: wgpu::Buffer,
    pub(super) retest_rows_buf: wgpu::Buffer,
    retest_bind_group: wgpu::BindGroup,
    pub(super) visible_surface_retest_bg: Option<wgpu::BindGroup>,
}

impl OcclusionDrawsGpu {
    fn args(device: &wgpu::Device, cap: usize) -> wgpu::Buffer {
        crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.occlusion-args"),
            size: (cap * OCCLUSION_ARG_STRIDE_BYTES) as u64,
            usage: wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::INDIRECT
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        })
    }

    fn words(device: &wgpu::Device, label: &str, cap: usize) -> wgpu::Buffer {
        crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some(label),
            size: (cap * 4) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        })
    }

    fn bytes(&self) -> u64 {
        self.args_buf.size()
            + self.slot_draw_buf.size()
            + self.visible_rows_buf.size()
            + self.retest_args_buf.size()
            + self.retest_rows_buf.size()
    }
}

/// Smallest power-of-two capacity of at least `floor` that holds `needed`; `current` if it does.
fn grown_capacity(current: usize, needed: usize, floor: usize) -> usize {
    if needed <= current {
        current
    } else {
        needed.next_power_of_two().max(floor)
    }
}

#[inline]
fn translate_world_mat4_f64(
    mut world: [f32; 16],
    origin_f64: Option<[f64; 3]>,
    pre_view_translation: [f64; 3],
) -> [f32; 16] {
    if pre_view_translation != [0.0, 0.0, 0.0] {
        let base = origin_f64.unwrap_or([world[12] as f64, world[13] as f64, world[14] as f64]);
        world[12] = (base[0] + pre_view_translation[0]) as f32;
        world[13] = (base[1] + pre_view_translation[1]) as f32;
        world[14] = (base[2] + pre_view_translation[2]) as f32;
    } else if let Some(base) = origin_f64 {
        world[12] = base[0] as f32;
        world[13] = base[1] as f32;
        world[14] = base[2] as f32;
    }
    world
}

fn pack_object_row_translated(
    scene: &RetainedRenderScene,
    row: usize,
    pre_view_translation: [f64; 3],
    origins_f64: &HashMap<u32, [f64; 3]>,
) -> SceneObjectGpu {
    let dp = scene.draw_params[row];
    let skin_slot = scene.skin_slots[row];
    let origin_f64 = if origins_f64.is_empty() {
        None
    } else {
        scene
            .object_ids
            .get(row)
            .and_then(|id| origins_f64.get(id).copied())
    };
    SceneObjectGpu {
        world: translate_world_mat4_f64(scene.transforms[row], origin_f64, pre_view_translation),
        params0: [dp[0], dp[1], dp[2], dp[3]],
        params1: [
            dp[4],
            dp[5],
            dp[6],
            if skin_slot != 0 { skin_slot as f32 } else { dp[7] },
        ],
    }
}

fn as_byte_slice<T>(slice: &[T]) -> &[u8] {
    unsafe { std::slice::from_raw_parts(slice.as_ptr() as *const u8, std::mem::size_of_val(slice)) }
}

pub struct SceneSyncStats {
    pub dirty_rows_uploaded: u64,
    pub dirty_range_writes: u64,
    pub material_uploads: u64,
}

/// Resources behind mesh-scene bindings 8 to 13 and 15. A `None` binds the matching fallback,
/// which the shader reads as "no light function", "no modifier" and "no cloud shadow".
struct SceneExtendedLighting {
    fallback_view: wgpu::TextureView,
    fallback_array_view: wgpu::TextureView,
    fallback_sampler: wgpu::Sampler,
    fallback_buf: wgpu::Buffer,
    function_atlas: Option<wgpu::TextureView>,
    function_atlas_tex_id: Option<u32>,
    function_info: Option<wgpu::Buffer>,
    function_info_buf_id: Option<u32>,
    ies: Option<wgpu::TextureView>,
    ies_tex_id: Option<u32>,
    cookie: Option<wgpu::TextureView>,
    cookie_tex_id: Option<u32>,
    modifier_info: Option<wgpu::Buffer>,
    modifier_info_buf_id: Option<u32>,
    modifier_sampler: Option<wgpu::Sampler>,
    modifier_sampler_id: Option<u32>,
    cloud_shadow: Option<wgpu::TextureView>,
    cloud_shadow_tex_id: Option<u32>,
}

impl SceneExtendedLighting {
    fn entries(&self) -> [wgpu::BindGroupEntry<'_>; 7] {
        fn view<'a>(
            binding: u32,
            view: &'a Option<wgpu::TextureView>,
            fallback: &'a wgpu::TextureView,
        ) -> wgpu::BindGroupEntry<'a> {
            wgpu::BindGroupEntry {
                binding,
                resource: wgpu::BindingResource::TextureView(view.as_ref().unwrap_or(fallback)),
            }
        }
        fn buffer<'a>(
            binding: u32,
            buffer: &'a Option<wgpu::Buffer>,
            fallback: &'a wgpu::Buffer,
        ) -> wgpu::BindGroupEntry<'a> {
            wgpu::BindGroupEntry {
                binding,
                resource: buffer.as_ref().unwrap_or(fallback).as_entire_binding(),
            }
        }
        [
            view(8, &self.function_atlas, &self.fallback_view),
            buffer(9, &self.function_info, &self.fallback_buf),
            view(10, &self.ies, &self.fallback_array_view),
            view(11, &self.cookie, &self.fallback_array_view),
            buffer(12, &self.modifier_info, &self.fallback_buf),
            wgpu::BindGroupEntry {
                binding: 13,
                resource: wgpu::BindingResource::Sampler(
                    self.modifier_sampler.as_ref().unwrap_or(&self.fallback_sampler),
                ),
            },
            view(15, &self.cloud_shadow, &self.fallback_view),
        ]
    }
}

/// Owns the fixed 4-BGL bind group layouts, shared PipelineLayout, persistent GPU scene buffers,
/// and cached bind groups (rebuilt only on buffer growth).
pub struct Scene4BglState {
    pub bgl_view: wgpu::BindGroupLayout,
    pub bgl_material: wgpu::BindGroupLayout,
    pub bgl_mesh_scene: wgpu::BindGroupLayout,
    pub bgl_instances: wgpu::BindGroupLayout,
    pub pipeline_layout: wgpu::PipelineLayout,

    frame_uniform_buf: wgpu::Buffer,
    frame_uniform_cap: u64,
    pub view_bind_group: wgpu::BindGroup,

    scene_objects_buf: wgpu::Buffer,
    scene_objects_buf_ver: u64,
    scene_objects_cap_rows: usize,
    single_objects_cap_rows: usize,
    batch_region_base: u32,
    instance_frustum: Option<Box<instance_frustum::InstanceFrustum>>,
    scene_lights_buf: wgpu::Buffer,
    scene_lights_cap: usize,
    scene_light_tree_buf: wgpu::Buffer,
    scene_light_tree_cap_bytes: usize,
    skin_joints_buf: wgpu::Buffer,
    skin_joints_buf_ver: u64,
    skin_joints_cap: usize,
    skin_joints_generation: u64,
    last_dirty_skin_ranges: Vec<(u32, u32)>,
    skin_direct_dirty_this_frame: bool,
    // Direct slots are authoritative on the GPU until a retained write replaces them.
    // Empty for retained-only scenes. Never keep a second CPU copy of the palette.
    direct_joint_slots: Vec<bool>,
    cluster_data_buf: wgpu::Buffer,
    cluster_data_cap_words: usize,
    cluster_buf_initialized: bool,
    instance_payload_buf: wgpu::Buffer,
    instance_payload_cap_words: usize,
    instance_payload_buf_initialized: bool,
    instance_payload_staging: Vec<u32>,
    _default_white_tex: wgpu::Texture,
    pub default_white_view: wgpu::TextureView,
    pub default_white_array_view: wgpu::TextureView,
    _default_white_3d_tex: wgpu::Texture,
    pub default_white_3d_view: wgpu::TextureView,
    _default_normal_tex: wgpu::Texture,
    pub default_normal_view: wgpu::TextureView,
    pub default_sampler: wgpu::Sampler,
    _default_depth_2d_tex: wgpu::Texture,
    pub default_depth_2d_view: wgpu::TextureView,
    _default_shadow_array_tex: wgpu::Texture,
    pub default_shadow_view: wgpu::TextureView,
    _default_shadow_point_tex: Option<wgpu::Texture>,
    pub default_shadow_point_view: Option<wgpu::TextureView>,
    pub shadow_sampler: wgpu::Sampler,
    _default_ltc_tex: wgpu::Texture,
    default_ltc_view: wgpu::TextureView,
    _default_planar_reflection_tex: wgpu::Texture,
    default_planar_reflection_view: wgpu::TextureView,
    default_planar_reflection_buf: wgpu::Buffer,
    shadow_csm_view: Option<wgpu::TextureView>,
    shadow_csm_tex_id: Option<u32>,
    shadow_spot_view: Option<wgpu::TextureView>,
    shadow_spot_tex_id: Option<u32>,
    shadow_point_view: Option<wgpu::TextureView>,
    shadow_point_tex_id: Option<u32>,
    ltc_lambert_view: Option<wgpu::TextureView>,
    ltc_lambert_tex_id: Option<u32>,
    ltc_ggx_view: Option<wgpu::TextureView>,
    ltc_ggx_tex_id: Option<u32>,
    planar_reflection_view: Option<wgpu::TextureView>,
    planar_reflection_tex_id: Option<u32>,
    planar_reflection_buf: Option<wgpu::Buffer>,
    planar_reflection_buf_id: Option<u32>,
    _default_env_cube_tex: wgpu::Texture,
    pub default_env_cube_view: wgpu::TextureView,
    pub env_cube_sampler: wgpu::Sampler,
    default_reflection_probes_buf: wgpu::Buffer,
    reflection_probe_pmrem_view: Option<wgpu::TextureView>,
    reflection_probe_pmrem_tex_id: Option<u32>,
    reflection_probe_table_buf: Option<wgpu::Buffer>,
    reflection_probe_table_buf_id: Option<u32>,
    forward_extras: bool,
    point_shadow: bool,
    pub mesh_scene_bind_group: wgpu::BindGroup,
    /// Present when the mesh-scene layout carries the extended-lighting bindings.
    extended: Option<SceneExtendedLighting>,
    shadow_mesh_scene_bgs: Vec<wgpu::BindGroup>,
    shadow_bg_by_handle: HashMap<[u32; 10], usize>,
    default_storage_buf: wgpu::Buffer,
    custom_mat_layouts: Vec<(wgpu::BindGroupLayout, wgpu::PipelineLayout)>,
    custom_mat_layout_by_key: HashMap<String, usize>,
    /// External textures imported by the host for this frame, by id.
    external_textures: HashMap<u32, wgpu::ExternalTexture>,

    // Extra layout families (3, 10, 11, 12, 13)
    deferred_lighting_layout: Option<(wgpu::BindGroupLayout, wgpu::PipelineLayout)>,
    depth_pos_only_layout: Option<(wgpu::BindGroupLayout, wgpu::BindGroupLayout, wgpu::PipelineLayout)>,
    depth_pos_only_scene_bg: Option<wgpu::BindGroup>,
    depth_pos_only_mat_bgs: HashMap<u32, wgpu::BindGroup>,
    forward_shadow_project_layout: Option<(wgpu::BindGroupLayout, wgpu::BindGroupLayout, wgpu::PipelineLayout)>,
    raw_shadow_sampler: wgpu::Sampler,
    forward_shadow_project_view_bgs: Vec<wgpu::BindGroup>,
    forward_shadow_project_view_bg_index: HashMap<(u32, u32, u32, u64), usize>,
    forward_shadow_project_depth_bgs: Vec<wgpu::BindGroup>,
    forward_shadow_project_depth_bg_index: HashMap<u32, usize>,
    forward_screen_shadow_bgl_view: Option<wgpu::BindGroupLayout>,
    forward_screen_shadow_bgl_scene: Option<wgpu::BindGroupLayout>,
    forward_screen_shadow_layouts: Vec<wgpu::PipelineLayout>,
    forward_screen_shadow_layout_by_key: HashMap<String, usize>,
    forward_screen_sky_sh_buf: Option<wgpu::Buffer>,
    forward_screen_sky_sh_data: [u8; SKY_SH_UNIFORM_BYTES],
    forward_screen_sky_sh_dirty: bool,
    forward_screen_sky_sh_explicit: bool,
    forward_screen_skylight_buf: Option<wgpu::Buffer>,
    forward_screen_prefilter_tex_id: Option<u32>,
    forward_screen_prefilter_bound_key: u32,
    forward_screen_shadow_scene_bg: Option<wgpu::BindGroup>,
    forward_screen_shadow_view_bgs: Vec<wgpu::BindGroup>,
    forward_screen_shadow_view_bg_index: HashMap<u32, usize>,
    visible_surface_bgl_instances: Option<wgpu::BindGroupLayout>,
    visible_surface_layouts: Vec<wgpu::PipelineLayout>,
    visible_surface_layout_by_key: HashMap<String, usize>,
    visible_surface_rows_buf: Option<wgpu::Buffer>,
    visible_surface_rows_cap: usize,
    visible_surface_prev_obj_buf: Option<wgpu::Buffer>,
    visible_surface_prev_obj_ver: u64,
    visible_surface_prev_obj_cap: usize,
    visible_surface_temporal_view_buf: Option<wgpu::Buffer>,
    visible_surface_instances_bg: Option<wgpu::BindGroup>,

    bounds: Option<SceneBoundsGpu>,
    occlusion_draws: Option<OcclusionDrawsGpu>,
    /// Set when a buffer that frame binding sets may name was replaced.
    scene_buffers_replaced: bool,
    instance_rows_buf: wgpu::Buffer,
    instance_rows_buf_ver: u64,
    instance_rows_cap: usize,
    dynamic_instance_rows_cap: usize,
    last_batch_identity_len: u32,
    last_batch_identity_src_base: u32,
    pub instances_bind_group: wgpu::BindGroup,

    last_synced_epoch: u32,
    last_synced_object_count: usize,
    lights_buf_initialized: bool,
    staging_objects: Vec<SceneObjectGpu>,
    light_table: LightGpuTable,
    dirty_scratch: Vec<u32>,
    last_instance_rows: Vec<u32>,
    pre_view_translation: [f64; 3],
    pre_view_translation_dirty: bool,
    object_world_origins_f64: HashMap<u32, [f64; 3]>,
}

impl Scene4BglState {
    /// `extended_lighting` adds the light-function atlas, IES/cookie arrays and cloud shadow
    /// bindings (8..13, 15) to the mesh-scene group; `forward_extras` adds HZB/SSR/SSAO/reflection
    /// probe bindings (17..21) when the device's sampled-texture limit permits (>= 20);
    /// `point_shadow` enables `@binding(23) t_shadow_point: texture_depth_cube_array` when the
    /// adapter supports cube-array depth textures; `filterable_f16` selects filterable float16
    /// defaults and LTC LUT sampling mode.
    pub fn new(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        extended_lighting: bool,
        forward_extras: bool,
        point_shadow: bool,
        filterable_f16: bool,
    ) -> Self {
        let bgl_view = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.4bgl.view"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: None,
                },
                count: None,
            }],
        });

        let bgl_material = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.4bgl.material"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 4,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 5,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 6,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        });

        let mesh_scene_entries = mesh_scene_layout_entries(
            extended_lighting,
            forward_extras,
            point_shadow,
            filterable_f16,
        );
        let bgl_mesh_scene = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.4bgl.mesh-scene"),
            entries: &mesh_scene_entries,
        });

        let bgl_instances = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("kernel.4bgl.instances"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Storage { read_only: true },
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });

        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("kernel.4bgl.pipeline-layout"),
            bind_group_layouts: &[
                Some(&bgl_view),
                Some(&bgl_material),
                Some(&bgl_mesh_scene),
                Some(&bgl_instances),
            ],
            immediate_size: 0,
        });

        let frame_uniform_cap = 4096u64;
        let frame_uniform_buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.view-ring"),
            size: frame_uniform_cap,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let view_bind_group = Self::make_view_bg(device, &bgl_view, &frame_uniform_buf);

        let scene_objects_cap_rows = 256usize;
        let scene_objects_buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.scene-objects"),
            size: (scene_objects_cap_rows * SCENE_OBJECT_STRIDE_BYTES) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let scene_lights_cap = 16usize;
        let scene_lights_buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.scene-lights"),
            size: (scene_lights_cap * SCENE_LIGHT_STRIDE_BYTES) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let scene_light_tree_cap_bytes = 32usize * 32;
        let scene_light_tree_buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.scene-light-tree"),
            size: scene_light_tree_cap_bytes as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let skin_joints_cap = 64usize;
        let skin_joints_buf = create_skin_joints_buffer(device, skin_joints_cap);
        let cluster_data_cap_words = 16usize;
        let cluster_data_buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.cluster-data"),
            size: (cluster_data_cap_words * 4) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(&cluster_data_buf, 0, &[0u8; 64]);
        let instance_payload_cap_words = 16usize;
        let instance_payload_buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.instance-payload"),
            size: (instance_payload_cap_words * 4) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(&instance_payload_buf, 0, &[0u8; 64]);
        let default_white_tex = crate::executor::create_traceable_texture(device, &wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-white"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &default_white_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[255u8, 255, 255, 255],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        let default_white_view =
            default_white_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let default_white_array_view =
            default_white_tex.create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(wgpu::TextureViewDimension::D2Array),
                base_array_layer: 0,
                array_layer_count: Some(1),
                ..Default::default()
            });
        let default_white_3d_tex = crate::executor::create_traceable_texture(device, &wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-white-3d"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D3,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &default_white_3d_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[255u8, 255, 255, 255],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        let default_white_3d_view = default_white_3d_tex.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::D3),
            ..Default::default()
        });
        // Half-float (0.5, 0.5, 1.0, 1.0) decodes exactly to tangent (0, 0, 1) without the
        // 128/255 bias of Rgba8Unorm when filterable float16 textures are supported.
        let default_normal_tex = crate::executor::create_traceable_texture(device, &wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-normal"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: if filterable_f16 {
                wgpu::TextureFormat::Rgba16Float
            } else {
                wgpu::TextureFormat::Rgba8Unorm
            },
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        if filterable_f16 {
            let f16_texel: [u16; 4] = [0x3800, 0x3800, 0x3c00, 0x3c00];
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &default_normal_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                as_byte_slice(&f16_texel),
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(8),
                    rows_per_image: Some(1),
                },
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
        } else {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &default_normal_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &[128u8, 128, 255, 255],
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(4),
                    rows_per_image: Some(1),
                },
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
        }
        let default_normal_view =
            default_normal_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let default_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("kernel.4bgl.default-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            address_mode_u: wgpu::AddressMode::Repeat,
            address_mode_v: wgpu::AddressMode::Repeat,
            address_mode_w: wgpu::AddressMode::Repeat,
            anisotropy_clamp: 4,
            ..Default::default()
        });

        let default_depth_2d_tex = crate::executor::create_traceable_texture(device, &wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-depth-2d"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Depth32Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let default_depth_2d_view =
            default_depth_2d_tex.create_view(&wgpu::TextureViewDescriptor::default());

        // Fallback 1x1x2 Depth32Float 2D-array for CSM (@binding(2)) and Spot (@binding(22))
        // shadows, cleared to 0.0 (Reverse-Z far -> CompareFunction::Greater evaluates to 1.0 lit).
        // Two layers prevent GLES/compat adapters from downgrading 2d-array views to 2d.
        let default_shadow_array_tex = crate::executor::create_traceable_texture(device, &wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-shadow-array"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 2,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Depth32Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
        });
        let default_shadow_view =
            default_shadow_array_tex.create_view(&wgpu::TextureViewDescriptor {
                label: Some("kernel.4bgl.default-shadow-array-view"),
                dimension: Some(wgpu::TextureViewDimension::D2Array),
                base_array_layer: 0,
                array_layer_count: Some(2),
                ..Default::default()
            });

        // Fallback 1x1x6 Depth32Float cube-array for Point (@binding(23)) shadows when supported.
        let (default_shadow_point_tex, default_shadow_point_view) = if point_shadow {
            let tex = crate::executor::create_traceable_texture(device, &wgpu::TextureDescriptor {
                label: Some("kernel.4bgl.default-shadow-point"),
                size: wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 6,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Depth32Float,
                usage: wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            });
            let view = tex.create_view(&wgpu::TextureViewDescriptor {
                label: Some("kernel.4bgl.default-shadow-point-view"),
                dimension: Some(wgpu::TextureViewDimension::CubeArray),
                base_array_layer: 0,
                array_layer_count: Some(6),
                ..Default::default()
            });
            (Some(tex), Some(view))
        } else {
            (None, None)
        };

        // Clear all fallback depth layers (default 2D, 2x shadow array layers, 6x point cube faces)
        // to 0.0 (Reverse-Z far plane -> unshadowed under CompareFunction::Greater).
        {
            let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("kernel.4bgl.init-default-shadow"),
            });
            let clear_layer = |enc: &mut wgpu::CommandEncoder, view: &wgpu::TextureView| {
                let _pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("kernel.4bgl.clear-default-shadow"),
                    color_attachments: &[],
                    depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                        view,
                        depth_ops: Some(wgpu::Operations {
                            load: wgpu::LoadOp::Clear(0.0),
                            store: wgpu::StoreOp::Store,
                        }),
                        stencil_ops: None,
                    }),
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
            };
            clear_layer(&mut enc, &default_depth_2d_view);
            for layer in 0..2u32 {
                let layer_view =
                    default_shadow_array_tex.create_view(&wgpu::TextureViewDescriptor {
                        dimension: Some(wgpu::TextureViewDimension::D2),
                        base_array_layer: layer,
                        array_layer_count: Some(1),
                        ..Default::default()
                    });
                clear_layer(&mut enc, &layer_view);
            }
            if let Some(ref pt_tex) = default_shadow_point_tex {
                for face in 0..6u32 {
                    let face_view = pt_tex.create_view(&wgpu::TextureViewDescriptor {
                        dimension: Some(wgpu::TextureViewDimension::D2),
                        base_array_layer: face,
                        array_layer_count: Some(1),
                        ..Default::default()
                    });
                    clear_layer(&mut enc, &face_view);
                }
            }
            queue.submit(std::iter::once(enc.finish()));
        }
        let shadow_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("kernel.4bgl.shadow-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            compare: Some(wgpu::CompareFunction::Greater),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            ..Default::default()
        });

        // Fallback 1x1 rgba16float identity LTC LUT (valid under filterable=filterable_f16).
        let default_ltc_tex = crate::executor::create_traceable_texture(device, &wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-ltc"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let identity_ltc_f16: [u16; 4] = [0x3c00, 0x0000, 0x0000, 0x3c00];
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &default_ltc_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            as_byte_slice(&identity_ltc_f16),
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(8),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
        let default_ltc_view = default_ltc_tex.create_view(&wgpu::TextureViewDescriptor::default());

        // Fallback 1x1 black planar reflection texture (rgba16float when filterable, else rgba8unorm)
        // and zeroed 112-byte PlanarReflectionUniform (enabled = capture.x == 0.0).
        let default_planar_reflection_tex = crate::executor::create_traceable_texture(device, &wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-planar-reflection"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: if filterable_f16 {
                wgpu::TextureFormat::Rgba16Float
            } else {
                wgpu::TextureFormat::Rgba8Unorm
            },
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        if filterable_f16 {
            let black_f16: [u16; 4] = [0, 0, 0, 0];
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &default_planar_reflection_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                as_byte_slice(&black_f16),
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(8),
                    rows_per_image: Some(1),
                },
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
        } else {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &default_planar_reflection_tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &[0u8; 4],
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(4),
                    rows_per_image: Some(1),
                },
                wgpu::Extent3d {
                    width: 1,
                    height: 1,
                    depth_or_array_layers: 1,
                },
            );
        }
        let default_planar_reflection_view =
            default_planar_reflection_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let default_planar_reflection_buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.default-planar-reflection-ubo"),
            size: PLANAR_REFLECTION_UNIFORM_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(
            &default_planar_reflection_buf,
            0,
            &[0u8; PLANAR_REFLECTION_UNIFORM_BYTES as usize],
        );

        let default_env_cube_tex = crate::executor::create_traceable_texture(device, &wgpu::TextureDescriptor {
            label: Some("kernel.4bgl.default-env-cube"),
            size: wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 6,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &default_env_cube_tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[0u8; 24],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4),
                rows_per_image: Some(1),
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 6,
            },
        );
        let default_env_cube_view = default_env_cube_tex.create_view(&wgpu::TextureViewDescriptor {
            dimension: Some(wgpu::TextureViewDimension::Cube),
            base_array_layer: 0,
            array_layer_count: Some(6),
            ..Default::default()
        });
        let env_cube_sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("kernel.4bgl.env-cube-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            ..Default::default()
        });

        let default_reflection_probes_buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.default-reflection-probes"),
            size: REFLECTION_PROBE_TABLE_UNIFORM_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(
            &default_reflection_probes_buf,
            0,
            &[0u8; REFLECTION_PROBE_TABLE_UNIFORM_BYTES as usize],
        );

        let extended = extended_lighting.then(|| SceneExtendedLighting {
            fallback_view: default_white_view.clone(),
            fallback_array_view: default_white_array_view.clone(),
            fallback_sampler: default_sampler.clone(),
            fallback_buf: crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                label: Some("kernel.4bgl.extended-lighting-fallback"),
                size: 128,
                usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }),
            function_atlas: None,
            function_atlas_tex_id: None,
            function_info: None,
            function_info_buf_id: None,
            ies: None,
            ies_tex_id: None,
            cookie: None,
            cookie_tex_id: None,
            modifier_info: None,
            modifier_info_buf_id: None,
            modifier_sampler: None,
            modifier_sampler_id: None,
            cloud_shadow: None,
            cloud_shadow_tex_id: None,
        });
        let raw_shadow_sampler = scene_gpu_layouts::create_raw_shadow_sampler(device);
        let mesh_scene_bind_group = Self::make_mesh_scene_bg(
            device,
            &bgl_mesh_scene,
            &scene_objects_buf,
            &scene_lights_buf,
            &scene_light_tree_buf,
            &default_shadow_view,
            &shadow_sampler,
            &raw_shadow_sampler,
            &skin_joints_buf,
            &default_env_cube_view,
            &env_cube_sampler,
            &default_white_view,
            &cluster_data_buf,
            extended.as_ref(),
            forward_extras,
            &default_white_view,
            &default_white_view,
            &default_white_view,
            &default_white_array_view,
            &default_reflection_probes_buf,
            &default_shadow_view,
            default_shadow_point_view.as_ref(),
            &default_ltc_view,
            &default_ltc_view,
            &default_planar_reflection_view,
            &default_planar_reflection_buf,
            &instance_payload_buf,
            &default_white_3d_view,
        );

        let instance_rows_cap = 1024usize;
        let instance_rows_buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.instance-rows"),
            size: (instance_rows_cap * 4) as u64,
            usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let instances_bind_group =
            Self::make_instances_bg(device, &bgl_instances, &instance_rows_buf);
        let default_storage_buf = crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
            label: Some("kernel.4bgl.default-storage"),
            size: 64,
            usage: wgpu::BufferUsages::STORAGE
                | wgpu::BufferUsages::UNIFORM
                | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        Self {
            bgl_view,
            bgl_material,
            bgl_mesh_scene,
            bgl_instances,
            pipeline_layout,
            frame_uniform_buf,
            frame_uniform_cap,
            view_bind_group,
            scene_objects_buf,
            scene_objects_buf_ver: 1,
            scene_objects_cap_rows,
            single_objects_cap_rows: scene_objects_cap_rows,
            batch_region_base: scene_objects_cap_rows as u32,
            instance_frustum: None,
            scene_lights_buf,
            scene_lights_cap,
            scene_light_tree_buf,
            scene_light_tree_cap_bytes,
            skin_joints_buf,
            skin_joints_buf_ver: 1,
            skin_joints_cap,
            skin_joints_generation: 0,
            last_dirty_skin_ranges: Vec::new(),
            skin_direct_dirty_this_frame: false,
            direct_joint_slots: Vec::new(),
            cluster_data_buf,
            cluster_data_cap_words,
            cluster_buf_initialized: true,
            instance_payload_buf,
            instance_payload_cap_words,
            instance_payload_buf_initialized: true,
            instance_payload_staging: Vec::new(),
            _default_white_tex: default_white_tex,
            default_white_view,
            default_white_array_view,
            _default_white_3d_tex: default_white_3d_tex,
            default_white_3d_view,
            _default_normal_tex: default_normal_tex,
            default_normal_view,
            default_sampler,
            _default_depth_2d_tex: default_depth_2d_tex,
            default_depth_2d_view,
            _default_shadow_array_tex: default_shadow_array_tex,
            default_shadow_view,
            _default_shadow_point_tex: default_shadow_point_tex,
            default_shadow_point_view,
            shadow_sampler,
            _default_ltc_tex: default_ltc_tex,
            default_ltc_view,
            _default_planar_reflection_tex: default_planar_reflection_tex,
            default_planar_reflection_view,
            default_planar_reflection_buf,
            shadow_csm_view: None,
            shadow_csm_tex_id: None,
            shadow_spot_view: None,
            shadow_spot_tex_id: None,
            shadow_point_view: None,
            shadow_point_tex_id: None,
            ltc_lambert_view: None,
            ltc_lambert_tex_id: None,
            ltc_ggx_view: None,
            ltc_ggx_tex_id: None,
            planar_reflection_view: None,
            planar_reflection_tex_id: None,
            planar_reflection_buf: None,
            planar_reflection_buf_id: None,
            _default_env_cube_tex: default_env_cube_tex,
            default_env_cube_view,
            env_cube_sampler,
            default_reflection_probes_buf,
            reflection_probe_pmrem_view: None,
            reflection_probe_pmrem_tex_id: None,
            reflection_probe_table_buf: None,
            reflection_probe_table_buf_id: None,
            forward_extras,
            point_shadow,
            mesh_scene_bind_group,
            extended,
            shadow_mesh_scene_bgs: Vec::new(),
            shadow_bg_by_handle: HashMap::new(),
            default_storage_buf,
            custom_mat_layouts: Vec::new(),
            custom_mat_layout_by_key: HashMap::new(),
            external_textures: HashMap::new(),
            deferred_lighting_layout: None,
            depth_pos_only_layout: None,
            depth_pos_only_scene_bg: None,
            depth_pos_only_mat_bgs: HashMap::new(),
            forward_shadow_project_layout: None,
            raw_shadow_sampler,
            forward_shadow_project_view_bgs: Vec::new(),
            forward_shadow_project_view_bg_index: HashMap::new(),
            forward_shadow_project_depth_bgs: Vec::new(),
            forward_shadow_project_depth_bg_index: HashMap::new(),
            forward_screen_shadow_bgl_view: None,
            forward_screen_shadow_bgl_scene: None,
            forward_screen_shadow_layouts: Vec::new(),
            forward_screen_shadow_layout_by_key: HashMap::new(),
            forward_screen_sky_sh_buf: None,
            forward_screen_sky_sh_data: [0u8; SKY_SH_UNIFORM_BYTES],
            forward_screen_sky_sh_dirty: false,
            forward_screen_sky_sh_explicit: false,
            forward_screen_skylight_buf: None,
            forward_screen_prefilter_tex_id: None,
            forward_screen_prefilter_bound_key: 0,
            forward_screen_shadow_scene_bg: None,
            forward_screen_shadow_view_bgs: Vec::new(),
            forward_screen_shadow_view_bg_index: HashMap::new(),
            visible_surface_bgl_instances: None,
            visible_surface_layouts: Vec::new(),
            visible_surface_layout_by_key: HashMap::new(),
            visible_surface_rows_buf: None,
            visible_surface_rows_cap: 0,
            visible_surface_prev_obj_buf: None,
            visible_surface_prev_obj_ver: 0,
            visible_surface_prev_obj_cap: 0,
            visible_surface_temporal_view_buf: None,
            visible_surface_instances_bg: None,
            bounds: None,
            occlusion_draws: None,
            scene_buffers_replaced: false,
            instance_rows_buf,
            instance_rows_buf_ver: 1,
            instance_rows_cap,
            dynamic_instance_rows_cap: instance_rows_cap,
            last_batch_identity_len: 0,
            last_batch_identity_src_base: u32::MAX,
            instances_bind_group,
            last_synced_epoch: u32::MAX,
            last_synced_object_count: usize::MAX,
            lights_buf_initialized: false,
            staging_objects: Vec::with_capacity(256),
            light_table: LightGpuTable::new(),
            dirty_scratch: Vec::with_capacity(256),
            last_instance_rows: Vec::with_capacity(1024),
            pre_view_translation: [0.0, 0.0, 0.0],
            pre_view_translation_dirty: false,
            object_world_origins_f64: HashMap::new(),
        }
    }

    fn make_view_bg(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        buf: &wgpu::Buffer,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.4bgl.view-bg"),
            layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: buf,
                    offset: 0,
                    size: std::num::NonZeroU64::new(VIEW_BINDING_SIZE),
                }),
            }],
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn make_mesh_scene_bg(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        objects_buf: &wgpu::Buffer,
        lights_buf: &wgpu::Buffer,
        light_tree_buf: &wgpu::Buffer,
        shadow_csm_view: &wgpu::TextureView,
        shadow_sampler: &wgpu::Sampler,
        raw_shadow_sampler: &wgpu::Sampler,
        skin_joints_buf: &wgpu::Buffer,
        env_cube_view: &wgpu::TextureView,
        env_cube_sampler: &wgpu::Sampler,
        backdrop_view: &wgpu::TextureView,
        cluster_data_buf: &wgpu::Buffer,
        extended: Option<&SceneExtendedLighting>,
        forward_extras: bool,
        hzb_view: &wgpu::TextureView,
        ssr_history_view: &wgpu::TextureView,
        ssao_mask_view: &wgpu::TextureView,
        probe_pmrem_array_view: &wgpu::TextureView,
        probe_table_buf: &wgpu::Buffer,
        shadow_spot_view: &wgpu::TextureView,
        shadow_point_view: Option<&wgpu::TextureView>,
        ltc_lambert_view: &wgpu::TextureView,
        ltc_ggx_view: &wgpu::TextureView,
        planar_reflection_view: &wgpu::TextureView,
        planar_reflection_buf: &wgpu::Buffer,
        instance_payload_buf: &wgpu::Buffer,
        volumetric_fog_3d_view: &wgpu::TextureView,
    ) -> wgpu::BindGroup {
        let mut entries = vec![
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[0],
                resource: objects_buf.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[1],
                resource: lights_buf.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[2],
                resource: wgpu::BindingResource::TextureView(shadow_csm_view),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[3],
                resource: wgpu::BindingResource::Sampler(shadow_sampler),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[4],
                resource: skin_joints_buf.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[5],
                resource: wgpu::BindingResource::TextureView(env_cube_view),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[6],
                resource: wgpu::BindingResource::Sampler(env_cube_sampler),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_GROUP2_WGSL_BINDINGS[7],
                resource: wgpu::BindingResource::TextureView(backdrop_view),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_LIGHT_TREE_BINDING,
                resource: light_tree_buf.as_entire_binding(),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_CLUSTER_DATA_BINDING,
                resource: cluster_data_buf.as_entire_binding(),
            },
        ];
        if let Some(extended) = extended {
            entries.extend(extended.entries());
        }
        if forward_extras {
            entries.extend([
                wgpu::BindGroupEntry {
                    binding: MESH_SCENE_HZB_BINDING,
                    resource: wgpu::BindingResource::TextureView(hzb_view),
                },
                wgpu::BindGroupEntry {
                    binding: MESH_SCENE_SSR_HISTORY_BINDING,
                    resource: wgpu::BindingResource::TextureView(ssr_history_view),
                },
                wgpu::BindGroupEntry {
                    binding: MESH_SCENE_SSAO_MASK_BINDING,
                    resource: wgpu::BindingResource::TextureView(ssao_mask_view),
                },
                wgpu::BindGroupEntry {
                    binding: MESH_SCENE_PROBE_PMREM_ARRAY_BINDING,
                    resource: wgpu::BindingResource::TextureView(probe_pmrem_array_view),
                },
                wgpu::BindGroupEntry {
                    binding: MESH_SCENE_PROBE_TABLE_BINDING,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: probe_table_buf,
                        offset: 0,
                        size: NonZeroU64::new(REFLECTION_PROBE_TABLE_UNIFORM_BYTES),
                    }),
                },
            ]);
        }
        entries.push(wgpu::BindGroupEntry {
            binding: MESH_SCENE_SHADOW_SPOT_BINDING,
            resource: wgpu::BindingResource::TextureView(shadow_spot_view),
        });
        if let Some(pt_view) = shadow_point_view {
            entries.push(wgpu::BindGroupEntry {
                binding: MESH_SCENE_SHADOW_POINT_BINDING,
                resource: wgpu::BindingResource::TextureView(pt_view),
            });
        }
        entries.extend([
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_LTC_LAMBERT_BINDING,
                resource: wgpu::BindingResource::TextureView(ltc_lambert_view),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_LTC_GGX_BINDING,
                resource: wgpu::BindingResource::TextureView(ltc_ggx_view),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_PLANAR_REFLECTION_TEX_BINDING,
                resource: wgpu::BindingResource::TextureView(planar_reflection_view),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_PLANAR_REFLECTION_UBO_BINDING,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: planar_reflection_buf,
                    offset: 0,
                    size: NonZeroU64::new(PLANAR_REFLECTION_UNIFORM_BYTES),
                }),
            },
            wgpu::BindGroupEntry {
                binding: MESH_SCENE_INSTANCE_PAYLOAD_BINDING,
                resource: instance_payload_buf.as_entire_binding(),
            },
        ]);
        if forward_extras {
            entries.push(wgpu::BindGroupEntry {
                binding: MESH_SCENE_VOLUMETRIC_FOG_BINDING,
                resource: wgpu::BindingResource::TextureView(volumetric_fog_3d_view),
            });
        }
        entries.push(wgpu::BindGroupEntry {
            binding: scene_gpu_layouts::MESH_SCENE_RAW_SHADOW_BINDING,
            resource: wgpu::BindingResource::Sampler(raw_shadow_sampler),
        });
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.4bgl.mesh-scene-bg"),
            layout,
            entries: &entries,
        })
    }

    /// Whether the mesh-scene group carries the light-function and light-modifier bindings.
    pub fn supports_extended_lighting(&self) -> bool {
        self.extended.is_some()
    }

    /// Whether the mesh-scene group carries forward-extras bindings (`17..=21`: HZB, SSR history,
    /// SSAO mask, and reflection probes), requiring `max_sampled_textures_per_shader_stage >= 20`.
    pub fn supports_forward_extras(&self) -> bool {
        self.forward_extras
    }

    /// Whether the mesh-scene group carries `@binding(23) t_shadow_point: texture_depth_cube_array`.
    pub fn supports_point_shadow(&self) -> bool {
        self.point_shadow
    }

    /// Binds the light-function atlas and its per-light info, or the fallbacks for `None`.
    pub fn set_light_function_atlas(
        &mut self,
        device: &wgpu::Device,
        atlas: Option<(u32, wgpu::TextureView)>,
        info: Option<(u32, wgpu::Buffer)>,
    ) {
        let Some(extended) = self.extended.as_mut() else {
            return;
        };
        (extended.function_atlas_tex_id, extended.function_atlas) = match atlas {
            Some((id, view)) => (Some(id), Some(view)),
            None => (None, None),
        };
        (extended.function_info_buf_id, extended.function_info) = match info {
            Some((id, buf)) => (Some(id), Some(buf)),
            None => (None, None),
        };
        self.rebuild_mesh_scene_bind_groups(device);
    }

    /// Binds the cloud layer's Beer shadow map, or the fallback for `None`. The view uniform
    /// says whether a surface reads it.
    pub fn set_cloud_shadow(
        &mut self,
        device: &wgpu::Device,
        map: Option<(u32, wgpu::TextureView)>,
    ) {
        let Some(extended) = self.extended.as_mut() else {
            return;
        };
        (extended.cloud_shadow_tex_id, extended.cloud_shadow) = match map {
            Some((id, view)) => (Some(id), Some(view)),
            None => (None, None),
        };
        self.rebuild_mesh_scene_bind_groups(device);
    }

    /// Binds the IES and cookie arrays, their sampler and per-light info, or the fallbacks.
    pub fn set_light_modifiers(
        &mut self,
        device: &wgpu::Device,
        ies: Option<(u32, wgpu::TextureView)>,
        cookie: Option<(u32, wgpu::TextureView)>,
        sampler: Option<(u32, wgpu::Sampler)>,
        info: Option<(u32, wgpu::Buffer)>,
    ) {
        let Some(extended) = self.extended.as_mut() else {
            return;
        };
        (extended.ies_tex_id, extended.ies) = match ies {
            Some((id, view)) => (Some(id), Some(view)),
            None => (None, None),
        };
        (extended.cookie_tex_id, extended.cookie) = match cookie {
            Some((id, view)) => (Some(id), Some(view)),
            None => (None, None),
        };
        (extended.modifier_sampler_id, extended.modifier_sampler) = match sampler {
            Some((id, smp)) => (Some(id), Some(smp)),
            None => (None, None),
        };
        (extended.modifier_info_buf_id, extended.modifier_info) = match info {
            Some((id, buf)) => (Some(id), Some(buf)),
            None => (None, None),
        };
        self.rebuild_mesh_scene_bind_groups(device);
    }

    /// Binds the multi-probe CubeUV PMREM 2D-array texture and 800-byte probe table UBO.
    pub fn set_reflection_probes(
        &mut self,
        device: &wgpu::Device,
        pmrem_array: Option<(u32, wgpu::TextureView)>,
        table: Option<(u32, wgpu::Buffer)>,
    ) {
        (
            self.reflection_probe_pmrem_tex_id,
            self.reflection_probe_pmrem_view,
        ) = match pmrem_array {
            Some((id, view)) => (Some(id), Some(view)),
            None => (None, None),
        };
        (
            self.reflection_probe_table_buf_id,
            self.reflection_probe_table_buf,
        ) = match table {
            Some((id, buf)) => (Some(id), Some(buf)),
            None => (None, None),
        };
        self.rebuild_mesh_scene_bind_groups(device);
    }

    /// Binds the 3 typed shadow arrays (`@binding(2)` CSM `2d-array`, `@binding(22)` Spot `2d-array`,
    /// `@binding(23)` Point `cube-array` when supported); `None` restores the Reverse-Z `0.0` fallback.
    pub fn set_shadow_arrays(
        &mut self,
        device: &wgpu::Device,
        csm: Option<(u32, wgpu::TextureView)>,
        spot: Option<(u32, wgpu::TextureView)>,
        point: Option<(u32, wgpu::TextureView)>,
    ) {
        (self.shadow_csm_tex_id, self.shadow_csm_view) = match csm {
            Some((id, view)) => (Some(id), Some(view)),
            None => (None, None),
        };
        (self.shadow_spot_tex_id, self.shadow_spot_view) = match spot {
            Some((id, view)) => (Some(id), Some(view)),
            None => (None, None),
        };
        (self.shadow_point_tex_id, self.shadow_point_view) = if self.point_shadow {
            match point {
                Some((id, view)) => (Some(id), Some(view)),
                None => (None, None),
            }
        } else {
            (None, None)
        };
        self.rebuild_mesh_scene_bind_groups(device);
    }

    /// Binds the Heitz 64x64 `rgba16float` LTC LUTs (`@binding(24)` Lambert, `@binding(25)` GGX);
    /// `None` restores the 1x1 identity fallback.
    pub fn set_ltc_textures(
        &mut self,
        device: &wgpu::Device,
        lambert: Option<(u32, wgpu::TextureView)>,
        ggx: Option<(u32, wgpu::TextureView)>,
    ) {
        (self.ltc_lambert_tex_id, self.ltc_lambert_view) = match lambert {
            Some((id, view)) => (Some(id), Some(view)),
            None => (None, None),
        };
        (self.ltc_ggx_tex_id, self.ltc_ggx_view) = match ggx {
            Some((id, view)) => (Some(id), Some(view)),
            None => (None, None),
        };
        self.rebuild_mesh_scene_bind_groups(device);
    }

    /// Binds the inline planar reflection HDR texture (`@binding(26)`) and 112-byte
    /// `PlanarReflectionUniform` UBO (`@binding(27)`); `None` restores disabled black fallbacks.
    pub fn set_planar_reflection(
        &mut self,
        device: &wgpu::Device,
        reflection: Option<(u32, wgpu::TextureView)>,
        uniform: Option<(u32, wgpu::Buffer)>,
    ) {
        (self.planar_reflection_tex_id, self.planar_reflection_view) = match reflection {
            Some((id, view)) => (Some(id), Some(view)),
            None => (None, None),
        };
        (self.planar_reflection_buf_id, self.planar_reflection_buf) = match uniform {
            Some((id, buf)) => (Some(id), Some(buf)),
            None => (None, None),
        };
        self.rebuild_mesh_scene_bind_groups(device);
    }

    /// Clears any scene-level cached `TextureView` bound to `tex_id` back to `None` (default
    /// fallback), invalidates cached per-pass shadow/scene bind groups, and immediately rebuilds
    /// `mesh_scene_bind_group` so a destroyed or replaced texture is never submitted.
    pub fn clear_bound_texture(&mut self, device: &wgpu::Device, tex_id: u32) {
        let mut rebuild = false;
        let clear_tex = |id: &mut Option<u32>, view: &mut Option<wgpu::TextureView>| -> bool {
            if *id == Some(tex_id) {
                *id = None;
                *view = None;
                true
            } else {
                false
            }
        };
        rebuild |= clear_tex(&mut self.shadow_csm_tex_id, &mut self.shadow_csm_view);
        rebuild |= clear_tex(&mut self.shadow_spot_tex_id, &mut self.shadow_spot_view);
        rebuild |= clear_tex(&mut self.shadow_point_tex_id, &mut self.shadow_point_view);
        rebuild |= clear_tex(&mut self.ltc_lambert_tex_id, &mut self.ltc_lambert_view);
        rebuild |= clear_tex(&mut self.ltc_ggx_tex_id, &mut self.ltc_ggx_view);
        rebuild |= clear_tex(
            &mut self.planar_reflection_tex_id,
            &mut self.planar_reflection_view,
        );
        rebuild |= clear_tex(
            &mut self.reflection_probe_pmrem_tex_id,
            &mut self.reflection_probe_pmrem_view,
        );
        if let Some(ext) = self.extended.as_mut() {
            rebuild |= clear_tex(&mut ext.function_atlas_tex_id, &mut ext.function_atlas);
            rebuild |= clear_tex(&mut ext.ies_tex_id, &mut ext.ies);
            rebuild |= clear_tex(&mut ext.cookie_tex_id, &mut ext.cookie);
            rebuild |= clear_tex(&mut ext.cloud_shadow_tex_id, &mut ext.cloud_shadow);
        }
        if self.forward_screen_prefilter_tex_id == Some(tex_id) {
            self.forward_screen_prefilter_tex_id = None;
            self.invalidate_forward_screen_shadow_scene_bg();
        }
        if rebuild {
            self.rebuild_mesh_scene_bind_groups(device);
        } else {
            self.invalidate_shadow_bgs();
        }
    }

    /// Clears any scene-level cached `Buffer` bound to `buf_id` back to `None` (default
    /// fallback), invalidates cached per-pass shadow/scene bind groups, and immediately rebuilds
    /// `mesh_scene_bind_group` so a destroyed or replaced uniform/storage buffer is never submitted.
    pub fn clear_bound_buffer(&mut self, device: &wgpu::Device, buf_id: u32) {
        let mut rebuild = false;
        let clear_buf = |id: &mut Option<u32>, buf: &mut Option<wgpu::Buffer>| -> bool {
            if *id == Some(buf_id) {
                *id = None;
                *buf = None;
                true
            } else {
                false
            }
        };
        rebuild |= clear_buf(
            &mut self.planar_reflection_buf_id,
            &mut self.planar_reflection_buf,
        );
        rebuild |= clear_buf(
            &mut self.reflection_probe_table_buf_id,
            &mut self.reflection_probe_table_buf,
        );
        if let Some(ext) = self.extended.as_mut() {
            rebuild |= clear_buf(&mut ext.function_info_buf_id, &mut ext.function_info);
            rebuild |= clear_buf(&mut ext.modifier_info_buf_id, &mut ext.modifier_info);
        }
        if rebuild {
            self.rebuild_mesh_scene_bind_groups(device);
        } else {
            self.invalidate_shadow_bgs();
        }
    }

    /// Clears any scene-level cached `Sampler` bound to `sampler_id` back to `None` (default
    /// fallback) and immediately rebuilds `mesh_scene_bind_group`.
    pub fn clear_bound_sampler(&mut self, device: &wgpu::Device, sampler_id: u32) {
        let mut rebuild = false;
        if let Some(ext) = self.extended.as_mut() {
            if ext.modifier_sampler_id == Some(sampler_id) {
                ext.modifier_sampler_id = None;
                ext.modifier_sampler = None;
                rebuild = true;
            }
        }
        if rebuild {
            self.rebuild_mesh_scene_bind_groups(device);
        }
    }

    #[cfg(test)]
    pub(crate) fn bound_scene_resource_ids(&self) -> [Option<u32>; 9] {
        [
            self.shadow_csm_tex_id,
            self.shadow_spot_tex_id,
            self.shadow_point_tex_id,
            self.ltc_lambert_tex_id,
            self.ltc_ggx_tex_id,
            self.planar_reflection_tex_id,
            self.planar_reflection_buf_id,
            self.reflection_probe_pmrem_tex_id,
            self.reflection_probe_table_buf_id,
        ]
    }

    fn rebuild_mesh_scene_bind_groups(&mut self, device: &wgpu::Device) {
        let probe_pmrem = self
            .reflection_probe_pmrem_view
            .as_ref()
            .unwrap_or(&self.default_white_array_view);
        let probe_table = self
            .reflection_probe_table_buf
            .as_ref()
            .unwrap_or(&self.default_reflection_probes_buf);
        // Keep `mesh_scene_bind_group` (the default Group 2 used during shadow depth passes
        // when `active_shadow_bg_idx` is `None`) bound strictly to dummy shadow views so
        // shadow passes rendering into `shadow_csm/spot/point` never trigger WebGPU's
        // `TextureBinding | RenderAttachment` synchronization-scope hazard. Live shadow
        // arrays are bound on receiver passes via `create_mesh_scene_bind_group_with_shadow`.
        let csm = &self.default_shadow_view;
        let spot = &self.default_shadow_view;
        let point = if self.point_shadow {
            self.default_shadow_point_view.as_ref()
        } else {
            None
        };
        let ltc_lambert = self
            .ltc_lambert_view
            .as_ref()
            .unwrap_or(&self.default_ltc_view);
        let ltc_ggx = self.ltc_ggx_view.as_ref().unwrap_or(&self.default_ltc_view);
        let planar_tex = self
            .planar_reflection_view
            .as_ref()
            .unwrap_or(&self.default_planar_reflection_view);
        let planar_ubo = self
            .planar_reflection_buf
            .as_ref()
            .unwrap_or(&self.default_planar_reflection_buf);
        self.mesh_scene_bind_group = Self::make_mesh_scene_bg(
            device,
            &self.bgl_mesh_scene,
            &self.scene_objects_buf,
            &self.scene_lights_buf,
            &self.scene_light_tree_buf,
            csm,
            &self.shadow_sampler,
            &self.raw_shadow_sampler,
            &self.skin_joints_buf,
            &self.default_env_cube_view,
            &self.env_cube_sampler,
            &self.default_white_view,
            &self.cluster_data_buf,
            self.extended.as_ref(),
            self.forward_extras,
            &self.default_white_view,
            &self.default_white_view,
            &self.default_white_view,
            probe_pmrem,
            probe_table,
            spot,
            point,
            ltc_lambert,
            ltc_ggx,
            planar_tex,
            planar_ubo,
            &self.instance_payload_buf,
            &self.default_white_3d_view,
        );
        self.invalidate_shadow_bgs();
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_mesh_scene_bind_group_with_shadow(
        &self,
        device: &wgpu::Device,
        shadow_csm_view: &wgpu::TextureView,
        env_cube_view: Option<&wgpu::TextureView>,
        backdrop_view: Option<&wgpu::TextureView>,
        hzb_view: Option<&wgpu::TextureView>,
        ssr_history_view: Option<&wgpu::TextureView>,
        ssao_mask_view: Option<&wgpu::TextureView>,
        shadow_spot_view: Option<&wgpu::TextureView>,
        shadow_point_view: Option<&wgpu::TextureView>,
        planar_reflection_view: Option<&wgpu::TextureView>,
        volumetric_fog_3d_view: Option<&wgpu::TextureView>,
    ) -> wgpu::BindGroup {
        let probe_pmrem = self
            .reflection_probe_pmrem_view
            .as_ref()
            .unwrap_or(&self.default_white_array_view);
        let probe_table = self
            .reflection_probe_table_buf
            .as_ref()
            .unwrap_or(&self.default_reflection_probes_buf);
        let spot = shadow_spot_view
            .or(self.shadow_spot_view.as_ref())
            .unwrap_or(&self.default_shadow_view);
        let point = if self.point_shadow {
            shadow_point_view
                .or(self.shadow_point_view.as_ref())
                .or(self.default_shadow_point_view.as_ref())
        } else {
            None
        };
        let ltc_lambert = self
            .ltc_lambert_view
            .as_ref()
            .unwrap_or(&self.default_ltc_view);
        let ltc_ggx = self.ltc_ggx_view.as_ref().unwrap_or(&self.default_ltc_view);
        let planar_tex = planar_reflection_view
            .or(self.planar_reflection_view.as_ref())
            .unwrap_or(&self.default_planar_reflection_view);
        let planar_ubo = self
            .planar_reflection_buf
            .as_ref()
            .unwrap_or(&self.default_planar_reflection_buf);
        Self::make_mesh_scene_bg(
            device,
            &self.bgl_mesh_scene,
            &self.scene_objects_buf,
            &self.scene_lights_buf,
            &self.scene_light_tree_buf,
            shadow_csm_view,
            &self.shadow_sampler,
            &self.raw_shadow_sampler,
            &self.skin_joints_buf,
            env_cube_view.unwrap_or(&self.default_env_cube_view),
            &self.env_cube_sampler,
            backdrop_view.unwrap_or(&self.default_white_view),
            &self.cluster_data_buf,
            self.extended.as_ref(),
            self.forward_extras,
            hzb_view.unwrap_or(&self.default_white_view),
            ssr_history_view.unwrap_or(&self.default_white_view),
            ssao_mask_view.unwrap_or(&self.default_white_view),
            probe_pmrem,
            probe_table,
            spot,
            point,
            ltc_lambert,
            ltc_ggx,
            planar_tex,
            planar_ubo,
            &self.instance_payload_buf,
            volumetric_fog_3d_view.unwrap_or(&self.default_white_3d_view),
        )
    }

    /// Returns the cached Group-2 BindGroup slot for `(shadow_handle, env_handle, backdrop_handle)`, creating it only on miss.
    pub fn get_or_create_shadow_bg_index(
        &mut self,
        device: &wgpu::Device,
        shadow_handle: u32,
        shadow_view: &wgpu::TextureView,
    ) -> usize {
        self.get_or_create_scene_bg_index(device, shadow_handle, Some(shadow_view), 0, None, 0, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn get_or_create_scene_bg_index(
        &mut self,
        device: &wgpu::Device,
        shadow_handle: u32,
        shadow_view: Option<&wgpu::TextureView>,
        env_handle: u32,
        env_view: Option<&wgpu::TextureView>,
        backdrop_handle: u32,
        backdrop_view: Option<&wgpu::TextureView>,
    ) -> usize {
        self.get_or_create_scene_bg_index_full(
            device,
            shadow_handle,
            shadow_view,
            env_handle,
            env_view,
            backdrop_handle,
            backdrop_view,
            0,
            None,
            0,
            None,
            0,
            None,
            0,
            None,
            0,
            None,
            0,
            None,
            0,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn get_or_create_scene_bg_index_full(
        &mut self,
        device: &wgpu::Device,
        shadow_handle: u32,
        shadow_view: Option<&wgpu::TextureView>,
        env_handle: u32,
        env_view: Option<&wgpu::TextureView>,
        backdrop_handle: u32,
        backdrop_view: Option<&wgpu::TextureView>,
        hzb_handle: u32,
        hzb_view: Option<&wgpu::TextureView>,
        ssr_handle: u32,
        ssr_history_view: Option<&wgpu::TextureView>,
        ssao_handle: u32,
        ssao_mask_view: Option<&wgpu::TextureView>,
        shadow_spot_handle: u32,
        shadow_spot_view: Option<&wgpu::TextureView>,
        shadow_point_handle: u32,
        shadow_point_view: Option<&wgpu::TextureView>,
        planar_refl_handle: u32,
        planar_refl_view: Option<&wgpu::TextureView>,
        volumetric_fog_handle: u32,
        volumetric_fog_view: Option<&wgpu::TextureView>,
    ) -> usize {
        let key = [
            shadow_handle,
            env_handle,
            backdrop_handle,
            hzb_handle,
            ssr_handle,
            ssao_handle,
            shadow_spot_handle,
            shadow_point_handle,
            planar_refl_handle,
            volumetric_fog_handle,
        ];
        if let Some(&idx) = self.shadow_bg_by_handle.get(&key) {
            return idx;
        }
        let sh_view = shadow_view
            .or(self.shadow_csm_view.as_ref())
            .unwrap_or(&self.default_shadow_view);
        let bg = self.create_mesh_scene_bind_group_with_shadow(
            device,
            sh_view,
            env_view,
            backdrop_view,
            hzb_view,
            ssr_history_view,
            ssao_mask_view,
            shadow_spot_view,
            shadow_point_view,
            planar_refl_view,
            volumetric_fog_view,
        );
        let idx = self.shadow_mesh_scene_bgs.len();
        self.shadow_mesh_scene_bgs.push(bg);
        self.shadow_bg_by_handle.insert(key, idx);
        idx
    }

    #[inline]
    pub fn shadow_bg(&self, idx: usize) -> &wgpu::BindGroup {
        &self.shadow_mesh_scene_bgs[idx]
    }

    pub fn invalidate_forward_shadow_project_view_bgs(&mut self) {
        self.forward_shadow_project_view_bgs.clear();
        self.forward_shadow_project_view_bg_index.clear();
    }

    #[cfg(test)]
    pub(crate) fn forward_shadow_project_view_bg_count(&self) -> usize {
        self.forward_shadow_project_view_bgs.len()
    }

    pub fn invalidate_shadow_bgs(&mut self) {
        self.shadow_mesh_scene_bgs.clear();
        self.shadow_bg_by_handle.clear();
        self.depth_pos_only_scene_bg = None;
        self.forward_screen_shadow_scene_bg = None;
        self.forward_screen_prefilter_bound_key = 0;
        self.forward_screen_shadow_view_bgs.clear();
        self.forward_screen_shadow_view_bg_index.clear();
        self.invalidate_forward_shadow_project_view_bgs();
        self.forward_shadow_project_depth_bgs.clear();
        self.forward_shadow_project_depth_bg_index.clear();
    }

    pub fn trim_transient_caches(&mut self) {
        if let Some(plan) = &mut self.instance_frustum {
            plan.trim();
        }
        self.invalidate_shadow_bgs();
        self.staging_objects.clear();
        self.staging_objects.shrink_to_fit();
        self.dirty_scratch.clear();
        self.dirty_scratch.shrink_to_fit();
        self.last_instance_rows.clear();
        self.last_instance_rows.shrink_to_fit();
    }

    fn make_instances_bg(
        device: &wgpu::Device,
        layout: &wgpu::BindGroupLayout,
        buf: &wgpu::Buffer,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.4bgl.instances-bg"),
            layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: buf.as_entire_binding(),
            }],
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_material_bind_group(
        &self,
        device: &wgpu::Device,
        uniform_buffer: &wgpu::Buffer,
        tex_view: Option<&wgpu::TextureView>,
        sampler: Option<&wgpu::Sampler>,
        normal_view: Option<&wgpu::TextureView>,
        metallic_roughness_view: Option<&wgpu::TextureView>,
        emissive_view: Option<&wgpu::TextureView>,
        occlusion_view: Option<&wgpu::TextureView>,
    ) -> wgpu::BindGroup {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.4bgl.material-bg"),
            layout: &self.bgl_material,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: uniform_buffer.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(
                        tex_view.unwrap_or(&self.default_white_view),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(
                        sampler.unwrap_or(&self.default_sampler),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(
                        normal_view.unwrap_or(&self.default_normal_view),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::TextureView(
                        metallic_roughness_view.unwrap_or(&self.default_white_view),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 5,
                    resource: wgpu::BindingResource::TextureView(
                        emissive_view.unwrap_or(&self.default_white_view),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 6,
                    resource: wgpu::BindingResource::TextureView(
                        occlusion_view.unwrap_or(&self.default_white_view),
                    ),
                },
            ],
        })
    }

    fn custom_layout_cache_key(entries: &[NativeCustomMaterialLayoutEntry]) -> String {
        let mut key = String::with_capacity(entries.len() * 24);
        for (i, e) in entries.iter().enumerate() {
            if i > 0 {
                key.push('|');
            }
            key.push_str(&e.binding.to_string());
            key.push(':');
            key.push_str(&e.visibility);
            key.push(':');
            key.push_str(&e.kind);
        }
        key
    }

    fn to_custom_bgl_entry(entry: &NativeCustomMaterialLayoutEntry) -> wgpu::BindGroupLayoutEntry {
        let visibility = match entry.visibility.as_str() {
            "vertex" => wgpu::ShaderStages::VERTEX,
            "fragment" => wgpu::ShaderStages::FRAGMENT,
            _ => wgpu::ShaderStages::VERTEX_FRAGMENT,
        };
        let ty = match entry.kind.as_str() {
            "uniform-buffer" => wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            "read-only-storage-buffer" => wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Storage { read_only: true },
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            "texture-cube" => wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::Cube,
                multisampled: false,
            },
            "texture-external" => wgpu::BindingType::ExternalTexture,
            "texture-3d" => wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D3,
                multisampled: false,
            },
            "texture-2d-array" => wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2Array,
                multisampled: false,
            },
            "texture-depth-2d" => wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Depth,
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            "sampler-filtering" => wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
            "sampler-non-filtering" => {
                wgpu::BindingType::Sampler(wgpu::SamplerBindingType::NonFiltering)
            }
            "sampler-comparison" => {
                wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Comparison)
            }
            _ => wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
        };
        wgpu::BindGroupLayoutEntry {
            binding: entry.binding,
            visibility,
            ty,
            count: None,
        }
    }

    pub fn get_or_create_custom_material_layout_index(
        &mut self,
        device: &wgpu::Device,
        entries: &[NativeCustomMaterialLayoutEntry],
    ) -> usize {
        let key = Self::custom_layout_cache_key(entries);
        if let Some(&idx) = self.custom_mat_layout_by_key.get(&key) {
            return idx;
        }
        let mut bgl_entries = Vec::with_capacity(entries.len() + 1);
        bgl_entries.push(wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        });
        for entry in entries {
            bgl_entries.push(Self::to_custom_bgl_entry(entry));
        }
        let idx = self.custom_mat_layouts.len();
        let bgl_label = format!("kernel.4bgl.custom-mat.{idx}");
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some(&bgl_label),
            entries: &bgl_entries,
        });
        let pl_label = format!("kernel.4bgl.custom-pl.{idx}");
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some(&pl_label),
            bind_group_layouts: &[
                Some(&self.bgl_view),
                Some(&bgl),
                Some(&self.bgl_mesh_scene),
                Some(&self.bgl_instances),
            ],
            immediate_size: 0,
        });
        self.custom_mat_layouts.push((bgl, pl));
        self.custom_mat_layout_by_key.insert(key, idx);
        idx
    }

    /// Sets or clears the external texture bound under `id`. Bind groups that use it must be
    /// rebuilt by the caller.
    pub fn set_external_texture(&mut self, id: u32, texture: Option<wgpu::ExternalTexture>) {
        match texture {
            Some(texture) => {
                self.external_textures.insert(id, texture);
            }
            None => {
                self.external_textures.remove(&id);
            }
        }
    }

    #[inline]
    pub fn custom_pipeline_layout(&self, idx: usize) -> &wgpu::PipelineLayout {
        &self.custom_mat_layouts[idx].1
    }

    #[inline]
    pub fn default_storage_buffer(&self) -> &wgpu::Buffer {
        &self.default_storage_buf
    }

    #[allow(clippy::too_many_arguments)]
    pub fn resolve_custom_material_entry_resource<'a, FT, FC, FA, FS, FB>(
        &'a self,
        entry: &NativeCustomMaterialLayoutEntry,
        bound: Option<&NativeCustomMaterialBinding>,
        resolve_texture: &FT,
        resolve_cube_texture: &FC,
        resolve_array_texture: &FA,
        resolve_sampler: &FS,
        resolve_buffer: &FB,
    ) -> wgpu::BindingResource<'a>
    where
        FT: Fn(u32) -> Option<(&'a wgpu::TextureView, wgpu::TextureFormat)>,
        FC: Fn(u32) -> Option<&'a wgpu::TextureView>,
        FA: Fn(u32) -> Option<&'a wgpu::TextureView>,
        FS: Fn(u32) -> Option<&'a wgpu::Sampler>,
        FB: Fn(u32) -> Option<&'a wgpu::Buffer>,
    {
        match entry.kind.as_str() {
            "uniform-buffer" | "read-only-storage-buffer" => {
                let b = bound.filter(|b| b.kind == "buffer");
                let buf = b
                    .and_then(|b| b.buffer_id)
                    .and_then(resolve_buffer)
                    .unwrap_or(&self.default_storage_buf);
                let offset = b.and_then(|b| b.offset).unwrap_or(0);
                let size = b.and_then(|b| b.size).and_then(NonZeroU64::new);
                wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                    buffer: buf,
                    offset,
                    size,
                })
            }
            "sampler-filtering" | "sampler-non-filtering" | "sampler-comparison" => {
                let smp = bound
                    .filter(|b| b.kind == "sampler")
                    .and_then(|b| b.sampler_id)
                    .and_then(resolve_sampler)
                    .unwrap_or(if entry.kind == "sampler-comparison" {
                        &self.shadow_sampler
                    } else {
                        &self.default_sampler
                    });
                wgpu::BindingResource::Sampler(smp)
            }
            "texture-external" => match bound
                .filter(|b| b.kind == "external-texture")
                .and_then(|b| b.external_id)
                .and_then(|id| self.external_textures.get(&id))
            {
                Some(external) => wgpu::BindingResource::ExternalTexture(external),
                None => wgpu::BindingResource::TextureView(&self.default_white_view),
            },
            _ => {
                let tb = bound.filter(|b| b.kind == "texture");
                let is_3d = entry.kind == "texture-3d";
                let is_cube =
                    entry.kind == "texture-cube" || tb.and_then(|b| b.cube_view) == Some(true);
                let is_array = entry.kind == "texture-2d-array";
                let is_depth = entry.kind == "texture-depth-2d";
                let view = tb
                    .and_then(|b| b.texture_id)
                    .and_then(|tid| {
                        if is_cube {
                            resolve_cube_texture(tid)
                        } else if is_array {
                            resolve_array_texture(tid)
                        } else {
                            resolve_texture(tid).and_then(|(v, fmt)| {
                                if is_depth && !fmt.has_depth_aspect() {
                                    None
                                } else {
                                    Some(v)
                                }
                            })
                        }
                    })
                    .unwrap_or(if is_3d {
                        &self.default_white_3d_view
                    } else if is_cube {
                        &self.default_env_cube_view
                    } else if is_array {
                        &self.default_white_array_view
                    } else if is_depth {
                        &self.default_depth_2d_view
                    } else {
                        &self.default_white_view
                    });
                wgpu::BindingResource::TextureView(view)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_custom_material_bind_group_with_layout<'a, FT, FC, FA, FS, FB>(
        &'a self,
        device: &wgpu::Device,
        layout_idx: usize,
        layout_entries: &[NativeCustomMaterialLayoutEntry],
        uniform_buffer: &'a wgpu::Buffer,
        bindings: &[NativeCustomMaterialBinding],
        resolve_texture: FT,
        resolve_cube_texture: FC,
        resolve_array_texture: FA,
        resolve_sampler: FS,
        resolve_buffer: FB,
    ) -> wgpu::BindGroup
    where
        FT: Fn(u32) -> Option<(&'a wgpu::TextureView, wgpu::TextureFormat)>,
        FC: Fn(u32) -> Option<&'a wgpu::TextureView>,
        FA: Fn(u32) -> Option<&'a wgpu::TextureView>,
        FS: Fn(u32) -> Option<&'a wgpu::Sampler>,
        FB: Fn(u32) -> Option<&'a wgpu::Buffer>,
    {
        let mut by_slot: HashMap<u32, &NativeCustomMaterialBinding> =
            HashMap::with_capacity(bindings.len());
        for b in bindings {
            by_slot.insert(b.binding, b);
        }
        let mut bg_entries = Vec::with_capacity(layout_entries.len() + 1);
        bg_entries.push(wgpu::BindGroupEntry {
            binding: 0,
            resource: uniform_buffer.as_entire_binding(),
        });
        for entry in layout_entries {
            let bound = by_slot.get(&entry.binding).copied();
            let resource = self.resolve_custom_material_entry_resource(
                entry,
                bound,
                &resolve_texture,
                &resolve_cube_texture,
                &resolve_array_texture,
                &resolve_sampler,
                &resolve_buffer,
            );
            bg_entries.push(wgpu::BindGroupEntry {
                binding: entry.binding,
                resource,
            });
        }
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("kernel.4bgl.custom-material-bg"),
            layout: &self.custom_mat_layouts[layout_idx].0,
            entries: &bg_entries,
        })
    }

    pub fn upload_frame_uniforms(
        &mut self,
        device: &wgpu::Device,
        staging: &mut crate::staging_ring::FrameUploadStaging,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        uniform_data: &[u8],
    ) {
        if uniform_data.is_empty() {
            return;
        }
        // Keep >= VIEW_BINDING_SIZE tail headroom so a dynamic-offset binding at the last
        // aligned slot always fits within buffer bounds.
        let required = ((uniform_data.len() as u64 + 255) & !255) + VIEW_BINDING_SIZE;
        if self.frame_uniform_cap < required {
            let cap = (required * 2).max(4096);
            let old = std::mem::replace(
                &mut self.frame_uniform_buf,
                crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                    label: Some("kernel.4bgl.view-ring"),
                    size: cap,
                    usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }),
            );
            retire_buffer(old, &mut deferred_buffers);
            self.frame_uniform_cap = cap;
            self.view_bind_group =
                Self::make_view_bg(device, &self.bgl_view, &self.frame_uniform_buf);
            self.forward_screen_shadow_view_bgs.clear();
            self.forward_screen_shadow_view_bg_index.clear();
            self.invalidate_forward_shadow_project_view_bgs();
        }
        staging.push(&self.frame_uniform_buf, 0, uniform_data);
        if !self.forward_screen_sky_sh_explicit
            && uniform_data.len() >= VIEW_UNIFORM_ENV_SKY_SH_OFFSET + SKY_SH_UNIFORM_BYTES
        {
            let src = &uniform_data
                [VIEW_UNIFORM_ENV_SKY_SH_OFFSET..VIEW_UNIFORM_ENV_SKY_SH_OFFSET + SKY_SH_UNIFORM_BYTES];
            if src != &self.forward_screen_sky_sh_data {
                self.forward_screen_sky_sh_data.copy_from_slice(src);
                if let Some(ref buf) = self.forward_screen_sky_sh_buf {
                    staging.push(buf, 0, &self.forward_screen_sky_sh_data);
                    self.forward_screen_sky_sh_dirty = false;
                } else {
                    self.forward_screen_sky_sh_dirty = true;
                }
            }
        }
    }

    /// Creates or frees the world-bounds buffer. Freed means no bytes held.
    pub fn set_bounds_enabled(
        &mut self,
        device: &wgpu::Device,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        enabled: bool,
    ) {
        if enabled && self.bounds.is_none() {
            self.bounds = Some(SceneBoundsGpu::new(device, self.single_objects_cap_rows.max(256)));
            self.scene_buffers_replaced = true;
        } else if !enabled {
            if let Some(bounds) = self.bounds.take() {
                retire_buffer(bounds.buf, &mut deferred_buffers);
                self.scene_buffers_replaced = true;
            }
        }
    }

    /// Creates or frees the buffers behind occluded draws. Freed means no bytes held.
    pub fn set_occlusion_draws_enabled(
        &mut self,
        device: &wgpu::Device,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        enabled: bool,
    ) {
        if enabled && self.occlusion_draws.is_none() {
            let visible_rows_buf =
                OcclusionDrawsGpu::words(device, "kernel.4bgl.visible-rows", 1024);
            let visible_bind_group =
                Self::make_instances_bg(device, &self.bgl_instances, &visible_rows_buf);
            let retest_rows_buf =
                OcclusionDrawsGpu::words(device, "kernel.4bgl.retest-rows", 1024);
            let retest_bind_group =
                Self::make_instances_bg(device, &self.bgl_instances, &retest_rows_buf);
            self.occlusion_draws = Some(OcclusionDrawsGpu {
                retest_args_buf: OcclusionDrawsGpu::args(device, 256),
                retest_rows_buf,
                retest_bind_group,
                visible_surface_retest_bg: None,
                args_buf: OcclusionDrawsGpu::args(device, 256),
                args_cap: 256,
                slot_draw_buf: OcclusionDrawsGpu::words(device, "kernel.4bgl.slot-draw", 1024),
                slot_cap: 1024,
                visible_rows_buf,
                visible_cap: 1024,
                visible_bind_group,
                visible_surface_visible_bg: None,
            });
            self.scene_buffers_replaced = true;
        } else if !enabled {
            if let Some(draws) = self.occlusion_draws.take() {
                retire_buffer(draws.args_buf, &mut deferred_buffers);
                retire_buffer(draws.slot_draw_buf, &mut deferred_buffers);
                retire_buffer(draws.visible_rows_buf, &mut deferred_buffers);
                retire_buffer(draws.retest_args_buf, &mut deferred_buffers);
                retire_buffer(draws.retest_rows_buf, &mut deferred_buffers);
                self.scene_buffers_replaced = true;
            }
        }
    }

    /// Uploads a planned frame's occlusion arguments and slot-to-draw table, growing the
    /// buffers to hold them and the candidate slots' rows.
    pub fn upload_occlusion_draws(
        &mut self,
        device: &wgpu::Device,
        staging: &mut crate::staging_ring::FrameUploadStaging,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        slots: [u32; 2],
        args: &[u32],
        slot_draw: &[u32],
    ) {
        let Some(draws) = self.occlusion_draws.as_mut() else {
            return;
        };
        let args_cap = grown_capacity(draws.args_cap, args.len() / 5, 256);
        if args_cap != draws.args_cap {
            let old_args = std::mem::replace(&mut draws.args_buf, OcclusionDrawsGpu::args(device, args_cap));
            retire_buffer(old_args, &mut deferred_buffers);
            let old_retest = std::mem::replace(&mut draws.retest_args_buf, OcclusionDrawsGpu::args(device, args_cap));
            retire_buffer(old_retest, &mut deferred_buffers);
            draws.args_cap = args_cap;
            self.scene_buffers_replaced = true;
        }
        let slot_cap = grown_capacity(draws.slot_cap, slot_draw.len(), 1024);
        if slot_cap != draws.slot_cap {
            let old_slot = std::mem::replace(
                &mut draws.slot_draw_buf,
                OcclusionDrawsGpu::words(device, "kernel.4bgl.slot-draw", slot_cap),
            );
            retire_buffer(old_slot, &mut deferred_buffers);
            draws.slot_cap = slot_cap;
            self.scene_buffers_replaced = true;
        }
        let visible_cap =
            grown_capacity(draws.visible_cap, (slots[0] + slots[1]) as usize, 1024);
        if visible_cap != draws.visible_cap {
            let old_vis = std::mem::replace(
                &mut draws.visible_rows_buf,
                OcclusionDrawsGpu::words(device, "kernel.4bgl.visible-rows", visible_cap),
            );
            retire_buffer(old_vis, &mut deferred_buffers);
            draws.visible_bind_group =
                Self::make_instances_bg(device, &self.bgl_instances, &draws.visible_rows_buf);
            let old_retest_rows = std::mem::replace(
                &mut draws.retest_rows_buf,
                OcclusionDrawsGpu::words(device, "kernel.4bgl.retest-rows", visible_cap),
            );
            retire_buffer(old_retest_rows, &mut deferred_buffers);
            draws.retest_bind_group =
                Self::make_instances_bg(device, &self.bgl_instances, &draws.retest_rows_buf);
            draws.visible_surface_visible_bg = None;
            draws.visible_surface_retest_bg = None;
            draws.visible_cap = visible_cap;
            self.scene_buffers_replaced = true;
        }
        staging.push(&draws.retest_args_buf, 0, as_byte_slice(args));
        staging.push(&draws.args_buf, 0, as_byte_slice(args));
        staging.push(&draws.slot_draw_buf, 0, as_byte_slice(slot_draw));
    }

    pub fn occlusion_args_buffer(&self) -> Option<&wgpu::Buffer> {
        self.occlusion_draws.as_ref().map(|draws| &draws.args_buf)
    }

    pub fn occlusion_slot_draw_buffer(&self) -> Option<&wgpu::Buffer> {
        self.occlusion_draws.as_ref().map(|draws| &draws.slot_draw_buf)
    }

    pub fn visible_rows_buffer(&self) -> Option<&wgpu::Buffer> {
        self.occlusion_draws.as_ref().map(|draws| &draws.visible_rows_buf)
    }

    /// Scene group 3 for occluded draws: over the visible rows (source 1) or the retest rows
    /// (source 2).
    pub fn occlusion_rows_bind_group(&self, source: u32) -> Option<&wgpu::BindGroup> {
        self.occlusion_draws.as_ref().and_then(|draws| match source {
            1 => Some(&draws.visible_bind_group),
            2 => Some(&draws.retest_bind_group),
            _ => None,
        })
    }

    /// `DeferredVisibleSurface`-compatible (`kernel.visible-surface.instances.bgl`) group 3
    /// for occluded draws over visible rows (`source = 1`) or retest rows (`source = 2`).
    pub fn visible_surface_occlusion_rows_bind_group(
        &self,
        source: u32,
    ) -> Option<&wgpu::BindGroup> {
        self.occlusion_draws.as_ref().and_then(|draws| match source {
            1 => draws.visible_surface_visible_bg.as_ref(),
            2 => draws.visible_surface_retest_bg.as_ref(),
            _ => None,
        })
    }

    /// Resolves `@group(3)` bind group matching `(is_visible_surface, rows_source)`.
    pub fn group3_bind_group(&self, visible_surface: bool, source: u32) -> &wgpu::BindGroup {
        if visible_surface {
            self.visible_surface_occlusion_rows_bind_group(source)
                .or_else(|| self.visible_surface_instances_bg())
                .unwrap_or(&self.instances_bind_group)
        } else {
            self.occlusion_rows_bind_group(source)
                .unwrap_or(&self.instances_bind_group)
        }
    }

    /// Arguments of occluded draws: of the first pass (phase 0) or of the retest (phase 1).
    pub fn occlusion_phase_args_buffer(&self, phase: u32) -> Option<&wgpu::Buffer> {
        self.occlusion_draws.as_ref().map(|draws| {
            if phase == 1 {
                &draws.retest_args_buf
            } else {
                &draws.args_buf
            }
        })
    }

    pub fn retest_rows_buffer(&self) -> Option<&wgpu::Buffer> {
        self.occlusion_draws.as_ref().map(|draws| &draws.retest_rows_buf)
    }

    /// Bytes of the occluded draws' buffers; 0 while they are not enabled.
    pub fn occlusion_draws_bytes(&self) -> u64 {
        self.occlusion_draws.as_ref().map_or(0, OcclusionDrawsGpu::bytes)
    }

    /// Instance-row slots (base, count) the next sync publishes in the bounds header.
    pub fn set_occlusion_slots(&mut self, slots: [u32; 2], argument_records: usize) {
        if let Some(bounds) = self.bounds.as_mut() {
            bounds.slots = slots;
            // The record after the draws counts rejected rows.
            bounds.counter_record = argument_records.checked_sub(1).map_or(u32::MAX, |i| i as u32);
        }
    }

    pub fn bounds_buffer(&self) -> Option<&wgpu::Buffer> {
        self.bounds.as_ref().map(|bounds| &bounds.buf)
    }

    pub fn scene_lights_buffer(&self) -> &wgpu::Buffer {
        &self.scene_lights_buf
    }

    pub fn scene_light_tree_buffer(&self) -> &wgpu::Buffer {
        &self.scene_light_tree_buf
    }

    pub fn skin_joints_buffer(&self) -> &wgpu::Buffer {
        &self.skin_joints_buf
    }

    #[inline]
    pub fn skin_joints_generation(&self) -> u64 {
        self.skin_joints_generation
    }

    #[inline]
    pub fn skin_joints_buffer_version(&self) -> u64 {
        self.skin_joints_buf_ver
    }

    #[inline]
    pub fn last_dirty_skin_ranges(&self) -> &[(u32, u32)] {
        &self.last_dirty_skin_ranges
    }

    /// Bytes of the world-bounds buffer; 0 while it is not enabled.
    pub fn bounds_bytes(&self) -> u64 {
        self.bounds.as_ref().map_or(0, |bounds| bounds.buf.size())
    }

    /// True once after a buffer that frame binding sets may name was replaced.
    pub fn take_scene_buffers_replaced(&mut self) -> bool {
        std::mem::take(&mut self.scene_buffers_replaced)
    }

    /// Resolve a live batch offset supplied by the current scene, after GPU scene sync.
    /// The caller validates membership. This address is in group 2, not the group 3 indirection.
    #[cfg(not(target_arch = "wasm32"))]
    #[inline]
    pub(crate) fn batch_object_row(&self, offset: u32) -> Option<u32> {
        let row = self.batch_region_base.checked_add(offset)?;
        (offset < self.last_batch_identity_len && (row as usize) < self.scene_objects_cap_rows).then_some(row)
    }

    #[inline]
    pub fn batch_instance_rows_base(&self) -> u32 {
        self.dynamic_instance_rows_cap as u32
    }

    pub fn set_pre_view_translation(&mut self, translation: [f64; 3]) {
        if self.pre_view_translation != translation {
            self.pre_view_translation = translation;
            self.pre_view_translation_dirty = true;
        }
    }

    #[inline]
    pub fn pre_view_translation(&self) -> [f64; 3] {
        self.pre_view_translation
    }

    pub fn set_object_world_origin_f64(&mut self, object_id: u32, origin: [f64; 3]) {
        if self.object_world_origins_f64.insert(object_id, origin) != Some(origin) {
            self.pre_view_translation_dirty = true;
        }
    }

    pub fn remove_object_world_origin_f64(&mut self, object_id: u32) {
        if self.object_world_origins_f64.remove(&object_id).is_some() {
            self.pre_view_translation_dirty = true;
        }
    }

    /// Invalidates incremental GPU scene upload caches on abnormal batch abort so the next
    /// frame re-uploads authoritative CPU scene state without copying uploads on normal batches
    /// or issuing GPU writes during abort.
    pub fn invalidate_gpu_upload_caches(&mut self) {
        self.last_synced_object_count = usize::MAX;
        if let Some(bounds) = self.bounds.as_mut() {
            bounds.need_full = true;
        }
        self.pre_view_translation_dirty = true;
        self.lights_buf_initialized = false;
        self.cluster_buf_initialized = false;
        self.last_instance_rows.clear();
        self.last_batch_identity_len = 0;
        self.forward_screen_sky_sh_dirty = true;
    }

    /// Incrementally syncs coalesced dirty scene object rows, light table, and instance-row
    /// indirection buffer onto native GPU buffers with zero steady-state allocations.
    pub fn sync_scene_and_instances(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        staging: &mut crate::staging_ring::FrameUploadStaging,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        scene: &mut RetainedRenderScene,
        instance_rows: &[u32],
    ) -> SceneSyncStats {
        let mut stats = SceneSyncStats {
            dirty_rows_uploaded: 0,
            dirty_range_writes: 0,
            material_uploads: 0,
        };
        let obj_count = scene.object_count();
        let batch_total = scene.ensure_batch_layout() as usize;
        if batch_total == 0 {
            self.instance_frustum = None;
        } else if self.instance_frustum.is_none()
            && scene.instance_batches.values().any(|batch| batch.member_bounds.is_some())
        {
            self.instance_frustum = Some(Box::default());
        }
        let mut mesh_scene_bg_dirty = false;

        let mut single_cap = self.single_objects_cap_rows.max(256);
        while single_cap < obj_count {
            single_cap *= 2;
        }
        let needed_total_rows = single_cap.saturating_add(batch_total);
        let mut objects_reallocated = false;
        let mut force_all_batches = false;
        if single_cap != self.single_objects_cap_rows || needed_total_rows > self.scene_objects_cap_rows {
            let mut total_cap = self.scene_objects_cap_rows.max(single_cap);
            if total_cap < needed_total_rows {
                total_cap = needed_total_rows.next_power_of_two().max(256);
            }
            let old = std::mem::replace(
                &mut self.scene_objects_buf,
                crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                    label: Some("kernel.4bgl.scene-objects"),
                    size: (total_cap * SCENE_OBJECT_STRIDE_BYTES) as u64,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }),
            );
            retire_buffer(old, &mut deferred_buffers);
            self.scene_objects_cap_rows = total_cap;
            self.scene_objects_buf_ver = self.scene_objects_buf_ver.wrapping_add(1).max(1);
            self.single_objects_cap_rows = single_cap;
            self.batch_region_base = single_cap as u32;
            mesh_scene_bg_dirty = true;
            objects_reallocated = true;
            force_all_batches = true;
        }

        if let Some(bounds) = self.bounds.as_mut() {
            if bounds.ensure_capacity(device, &mut deferred_buffers, single_cap) {
                self.scene_buffers_replaced = true;
            }
        }

        let translation_changed = std::mem::take(&mut self.pre_view_translation_dirty);
        if translation_changed {
            force_all_batches = true;
        }
        // Full upload on initial sync, epoch reset, buffer growth, or TranslatedWorld origin shift.
        let need_full_objects = obj_count > 0
            && (objects_reallocated
                || translation_changed
                || self.last_synced_epoch != scene.epoch
                || self.last_synced_object_count == usize::MAX);

        // Bounds: the header every frame, every row after a (re)creation, else the dirty ranges.
        let bounds_full = match self.bounds.as_mut() {
            Some(bounds) => {
                let full = bounds.need_full || need_full_objects;
                if full && obj_count > 0 {
                    bounds.upload_rows(staging, scene, 0, obj_count);
                }
                bounds.need_full = false;
                let header =
                    [bounds.slots[0], bounds.slots[1], obj_count as u32, bounds.counter_record];
                staging.push(&bounds.buf, 0, as_byte_slice(&header));
                full
            }
            None => true,
        };

        if need_full_objects {
            self.staging_objects.clear();
            self.staging_objects.reserve(obj_count);
            for row in 0..obj_count {
                self.staging_objects.push(pack_object_row_translated(scene, row, self.pre_view_translation, &self.object_world_origins_f64));
            }
            staging.push(&self.scene_objects_buf, 0, as_byte_slice(&self.staging_objects));
            stats.dirty_rows_uploaded += obj_count as u64;
            stats.dirty_range_writes += 1;
            scene.clear_dirty_rows();
            self.last_synced_epoch = scene.epoch;
            self.last_synced_object_count = obj_count;
        } else if !scene.transform_dirty_rows.is_empty() && obj_count > 0 {
            self.dirty_scratch.clear();
            self.dirty_scratch
                .extend(scene.transform_dirty_rows.iter().copied().filter(|&r| (r as usize) < obj_count));
            scene.clear_dirty_rows();
            if !self.dirty_scratch.is_empty() {
                self.dirty_scratch.sort_unstable();
                self.dirty_scratch.dedup();
                // Coalesce contiguous dirty rows into minimal queue.write_buffer calls.
                let mut i = 0usize;
                while i < self.dirty_scratch.len() {
                    let start = self.dirty_scratch[i] as usize;
                    let mut end = start + 1;
                    i += 1;
                    while i < self.dirty_scratch.len() && self.dirty_scratch[i] as usize == end {
                        end += 1;
                        i += 1;
                    }
                    self.staging_objects.clear();
                    for row in start..end {
                        self.staging_objects.push(pack_object_row_translated(scene, row, self.pre_view_translation, &self.object_world_origins_f64));
                    }
                    staging.push(
                        &self.scene_objects_buf,
                        (start * SCENE_OBJECT_STRIDE_BYTES) as u64,
                        as_byte_slice(&self.staging_objects),
                    );
                    if !bounds_full {
                        if let Some(bounds) = self.bounds.as_mut() {
                            bounds.upload_rows(staging, scene, start, end);
                        }
                    }
                    stats.dirty_rows_uploaded += (end - start) as u64;
                    stats.dirty_range_writes += 1;
                }
            }
            self.last_synced_epoch = scene.epoch;
            self.last_synced_object_count = obj_count;
        } else {
            self.last_synced_epoch = scene.epoch;
            self.last_synced_object_count = obj_count;
        }

        // Upload dirty `OP_SET_INSTANCES` bulk batches into the tail region `[batch_region_base..]`
        // of `scene_objects_buf`. Static batches upload once and cost 0 bytes/frame thereafter.
        if batch_total > 0 {
            let batch_base = self.batch_region_base as usize;
            let object_to_row = &scene.object_to_row;
            let transforms = &scene.transforms;
            let skin_slots = &scene.skin_slots;
            for (&object_id, batch) in scene.instance_batches.iter_mut() {
                if (!batch.dirty && !force_all_batches) || batch.count == 0 {
                    continue;
                }
                let Some(&parent_row) = object_to_row.get(&object_id) else {
                    batch.dirty = false;
                    continue;
                };
                let parent_world = &transforms[parent_row];
                let skin_slot = skin_slots[parent_row];
                let skin_f32 = if skin_slot != 0 { skin_slot as f32 } else { 0.0 };
                let has_colors = batch.colors.len() >= batch.count as usize;
                let n = batch.count as usize;
                self.staging_objects.clear();
                self.staging_objects.reserve(n);
                for (i, raw_world) in batch_worlds(parent_world, batch).enumerate() {
                    let world = translate_world_mat4_f64(raw_world, None, self.pre_view_translation);
                    let params0 = if has_colors {
                        let c = batch.colors[i];
                        [c[0], c[1], c[2], 1.0]
                    } else {
                        [1.0, 1.0, 1.0, 0.0]
                    };
                    let params1 = [
                        if batch.write_instance_index { i as f32 } else { 0.0 },
                        batch.param_y,
                        batch.param_z,
                        skin_f32,
                    ];
                    self.staging_objects.push(SceneObjectGpu {
                        world,
                        params0,
                        params1,
                    });
                }
                let dst_row = batch_base + batch.batch_row_offset as usize;
                staging.push(
                    &self.scene_objects_buf,
                    (dst_row * SCENE_OBJECT_STRIDE_BYTES) as u64,
                    as_byte_slice(&self.staging_objects),
                );
                stats.dirty_rows_uploaded += n as u64;
                stats.dirty_range_writes += 1;
                batch.dirty = false;
            }
        }

        // Repack light rows and rebuild the light tree when lights or TranslatedWorld origin changed.
        if scene.lights_dirty || !self.lights_buf_initialized || translation_changed {
            self.light_table
                .rebuild_with_translation(&scene.lights, self.pre_view_translation);
            let light_count = scene.lights.len();
            if light_count > self.scene_lights_cap {
                let mut cap = self.scene_lights_cap.max(16);
                while cap < light_count {
                    cap *= 2;
                }
                let old = std::mem::replace(
                    &mut self.scene_lights_buf,
                    crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                        label: Some("kernel.4bgl.scene-lights"),
                        size: (cap * SCENE_LIGHT_STRIDE_BYTES) as u64,
                        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                );
                retire_buffer(old, &mut deferred_buffers);
                self.scene_lights_cap = cap;
                self.scene_buffers_replaced = true;
                mesh_scene_bg_dirty = true;
            }
            let tree_bytes = self.light_table.nodes().len();
            if tree_bytes > self.scene_light_tree_cap_bytes {
                let mut cap = self.scene_light_tree_cap_bytes.max(32 * 32);
                while cap < tree_bytes {
                    cap *= 2;
                }
                let old = std::mem::replace(
                    &mut self.scene_light_tree_buf,
                    crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                        label: Some("kernel.4bgl.scene-light-tree"),
                        size: cap as u64,
                        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                );
                retire_buffer(old, &mut deferred_buffers);
                self.scene_light_tree_cap_bytes = cap;
                self.scene_buffers_replaced = true;
                mesh_scene_bg_dirty = true;
            }
            if light_count > 0 {
                staging.push(&self.scene_lights_buf, 0, self.light_table.rows());
            }
            staging.push(&self.scene_light_tree_buf, 0, self.light_table.nodes());
            scene.lights_dirty = false;
            self.lights_buf_initialized = true;
        }

        // Sync GPU skinning joint palette storage buffer (`@group(2) @binding(4)`).
        if !self.skin_direct_dirty_this_frame {
            self.last_dirty_skin_ranges.clear();
        }
        self.skin_direct_dirty_this_frame = false;
        let joint_len = scene.skin_joints.len();
        let tracked = self.direct_joint_slots.len().min(joint_len);
        if tracked != 0 {
            for &(offset, count) in &scene.skin_dirty_ranges {
                let start = offset as usize;
                if start < tracked {
                    let end = start.saturating_add(count as usize).min(tracked);
                    self.direct_joint_slots[start..end].fill(false);
                }
            }
        }
        if joint_len > self.skin_joints_cap {
            let mut cap = self.skin_joints_cap.max(64);
            while cap < joint_len {
                cap *= 2;
            }
            let old = std::mem::replace(
                &mut self.skin_joints_buf,
                create_skin_joints_buffer(device, cap),
            );
            self.invalidate_forward_screen_shadow_scene_bg();
            self.skin_joints_cap = cap;
            self.skin_joints_buf_ver = self.skin_joints_buf_ver.wrapping_add(1).max(1);
            mesh_scene_bg_dirty = true;
            if joint_len > 0 {
                queue.write_buffer(&self.skin_joints_buf, 0, as_byte_slice(&scene.skin_joints));
                self.restore_direct_joints(device, queue, &old);
                self.last_dirty_skin_ranges.clear();
                self.last_dirty_skin_ranges.push((0, joint_len as u32));
                self.skin_joints_generation = self.skin_joints_generation.wrapping_add(1).max(1);
            }
            retire_buffer(old, &mut deferred_buffers);
            scene.skin_dirty_ranges.clear();
        } else if !scene.skin_dirty_ranges.is_empty() && joint_len > 0 {
            // Sort and coalesce overlapping/adjacent skin dirty ranges into minimal staging copies.
            scene.skin_dirty_ranges.sort_unstable_by_key(|&(start, _)| start);
            let mut merged_start = usize::MAX;
            let mut merged_end = 0usize;
            let mut pushed_any = false;
            for &(start, count) in &scene.skin_dirty_ranges {
                let s = start as usize;
                let e = s.saturating_add(count as usize).min(joint_len);
                if s >= e {
                    continue;
                }
                if merged_start == usize::MAX {
                    merged_start = s;
                    merged_end = e;
                } else if s <= merged_end {
                    merged_end = merged_end.max(e);
                } else {
                    queue.write_buffer(
                        &self.skin_joints_buf,
                        (merged_start * 64) as u64,
                        as_byte_slice(&scene.skin_joints[merged_start..merged_end]),
                    );
                    self.last_dirty_skin_ranges
                        .push((merged_start as u32, (merged_end - merged_start) as u32));
                    pushed_any = true;
                    merged_start = s;
                    merged_end = e;
                }
            }
            if merged_start != usize::MAX && merged_start < merged_end {
                queue.write_buffer(
                    &self.skin_joints_buf,
                    (merged_start * 64) as u64,
                    as_byte_slice(&scene.skin_joints[merged_start..merged_end]),
                );
                self.last_dirty_skin_ranges
                    .push((merged_start as u32, (merged_end - merged_start) as u32));
                pushed_any = true;
            }
            if pushed_any {
                self.skin_joints_generation = self.skin_joints_generation.wrapping_add(1).max(1);
            }
            scene.skin_dirty_ranges.clear();
        } else if !scene.skin_dirty_ranges.is_empty() {
            scene.skin_dirty_ranges.clear();
        }

        // Sync clustered lighting storage buffer (`@group(2) @binding(8)`).
        let cluster_words = scene.cluster_data.len();
        let mut cluster_reallocated = false;
        if cluster_words > self.cluster_data_cap_words {
            let mut cap = self.cluster_data_cap_words.max(16);
            while cap < cluster_words {
                cap *= 2;
            }
            let old = std::mem::replace(
                &mut self.cluster_data_buf,
                crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                    label: Some("kernel.4bgl.cluster-data"),
                    size: (cap * 4) as u64,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }),
            );
            retire_buffer(old, &mut deferred_buffers);
            self.cluster_data_cap_words = cap;
            mesh_scene_bg_dirty = true;
            cluster_reallocated = true;
        }
        if scene.cluster_data_dirty || cluster_reallocated || !self.cluster_buf_initialized {
            if cluster_words > 0 {
                staging.push(&self.cluster_data_buf, 0, as_byte_slice(&scene.cluster_data));
            } else {
                const ZERO_CLUSTER_HEADER: [u32; 16] = [0u32; 16];
                staging.push(&self.cluster_data_buf, 0, as_byte_slice(&ZERO_CLUSTER_HEADER));
            }
            scene.cluster_data_dirty = false;
            self.cluster_buf_initialized = true;
        }

        // Sync UE 5.9-style per-instance RandomID + PerInstanceCustomData payload (`@group(2) @binding(29)`).
        if scene.instance_payload_dirty || force_all_batches || !self.instance_payload_buf_initialized {
            let has_any_payload = !scene.object_instance_payloads.is_empty()
                || scene.instance_batches.values().any(|b| {
                    b.count > 0 && (b.num_custom_data_floats > 0 || !b.randoms.is_empty())
                });
            self.instance_payload_staging.clear();
            if has_any_payload {
                let total_rows = if batch_total > 0 {
                    (self.batch_region_base as usize).saturating_add(batch_total)
                } else {
                    obj_count
                };
                let table_words = 1usize.saturating_add(total_rows.saturating_mul(3));
                self.instance_payload_staging.resize(table_words, 0u32);
                self.instance_payload_staging[0] = total_rows as u32;
                for (&object_id, payload) in &scene.object_instance_payloads {
                    if let Some(&row) = scene.object_to_row.get(&object_id) {
                        if row < total_rows {
                            let base = 1 + row * 3;
                            self.instance_payload_staging[base] = payload.random_id.to_bits();
                            if !payload.custom_data.is_empty() {
                                let data_offset = self.instance_payload_staging.len() as u32;
                                self.instance_payload_staging[base + 1] = data_offset;
                                self.instance_payload_staging[base + 2] =
                                    payload.custom_data.len() as u32;
                                for &v in &payload.custom_data {
                                    self.instance_payload_staging.push(v.to_bits());
                                }
                            }
                        }
                    }
                }
                if batch_total > 0 {
                    let batch_base = self.batch_region_base as usize;
                    for batch in scene.instance_batches.values() {
                        if batch.count == 0
                            || (batch.num_custom_data_floats == 0 && batch.randoms.is_empty())
                        {
                            continue;
                        }
                        let dst_base = batch_base + batch.batch_row_offset as usize;
                        let stride = batch.num_custom_data_floats as usize;
                        let n = batch.count as usize;
                        for i in 0..n {
                            let row = dst_base + i;
                            if row >= total_rows {
                                break;
                            }
                            let base = 1 + row * 3;
                            if i < batch.randoms.len() {
                                self.instance_payload_staging[base] = batch.randoms[i].to_bits();
                            }
                            if stride > 0 && (i + 1) * stride <= batch.custom_data.len() {
                                let data_offset = self.instance_payload_staging.len() as u32;
                                self.instance_payload_staging[base + 1] = data_offset;
                                self.instance_payload_staging[base + 2] = stride as u32;
                                for &v in &batch.custom_data[i * stride..(i + 1) * stride] {
                                    self.instance_payload_staging.push(v.to_bits());
                                }
                            }
                        }
                    }
                }
            } else {
                self.instance_payload_staging.extend_from_slice(&[0u32; 4]);
            }
            let payload_words = self.instance_payload_staging.len().max(4);
            if payload_words > self.instance_payload_cap_words {
                let mut cap = self.instance_payload_cap_words.max(16);
                while cap < payload_words {
                    cap *= 2;
                }
                let old = std::mem::replace(
                    &mut self.instance_payload_buf,
                    crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                        label: Some("kernel.4bgl.instance-payload"),
                        size: (cap * 4) as u64,
                        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    }),
                );
                retire_buffer(old, &mut deferred_buffers);
                self.instance_payload_cap_words = cap;
                mesh_scene_bg_dirty = true;
                self.invalidate_forward_screen_shadow_scene_bg();
            }
            staging.push(
                &self.instance_payload_buf,
                0,
                as_byte_slice(&self.instance_payload_staging),
            );
            scene.instance_payload_dirty = false;
            self.instance_payload_buf_initialized = true;
        }

        if mesh_scene_bg_dirty {
            self.rebuild_mesh_scene_bind_groups(device);
        }

        // Sync sorted/instanced row indirection buffer for Group 3:
        // `[0 .. dynamic_instance_rows_cap)` holds dynamic single-object rows;
        // `[dynamic_instance_rows_cap .. dynamic_instance_rows_cap + batch_total)` holds pre-filled
        // identity indices mapping directly into `scene_objects_buf[batch_region_base..]`.
        let mut dyn_cap = self.dynamic_instance_rows_cap.max(1024);
        while dyn_cap < instance_rows.len() {
            dyn_cap *= 2;
        }
        let needed_inst_cap = dyn_cap.saturating_add(batch_total);
        let mut instance_reallocated = false;
        if dyn_cap != self.dynamic_instance_rows_cap || needed_inst_cap > self.instance_rows_cap {
            let mut total_cap = self.instance_rows_cap.max(dyn_cap);
            if total_cap < needed_inst_cap {
                total_cap = needed_inst_cap.next_power_of_two().max(1024);
            }
            let old = std::mem::replace(
                &mut self.instance_rows_buf,
                crate::executor::create_traceable_buffer(device, &wgpu::BufferDescriptor {
                    label: Some("kernel.4bgl.instance-rows"),
                    size: (total_cap * 4) as u64,
                    usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                }),
            );
            retire_buffer(old, &mut deferred_buffers);
            self.instance_rows_cap = total_cap;
            self.instance_rows_buf_ver = self.instance_rows_buf_ver.wrapping_add(1).max(1);
            self.dynamic_instance_rows_cap = dyn_cap;
            self.scene_buffers_replaced = true;
            self.instances_bind_group =
                Self::make_instances_bg(device, &self.bgl_instances, &self.instance_rows_buf);
            self.visible_surface_instances_bg = None;
            instance_reallocated = true;
        }
        if !instance_rows.is_empty()
            && (instance_reallocated || self.last_instance_rows.as_slice() != instance_rows)
        {
            staging.push(&self.instance_rows_buf, 0, as_byte_slice(instance_rows));
            self.last_instance_rows.clear();
            self.last_instance_rows.extend_from_slice(instance_rows);
        }
        if batch_total > 0
            && (instance_reallocated
                || self.last_batch_identity_len < batch_total as u32
                || self.last_batch_identity_src_base != self.batch_region_base)
        {
            self.dirty_scratch.clear();
            self.dirty_scratch.reserve(batch_total);
            let src_base = self.batch_region_base;
            for i in 0..batch_total as u32 {
                self.dirty_scratch.push(src_base + i);
            }
            staging.push(
                &self.instance_rows_buf,
                (self.dynamic_instance_rows_cap * 4) as u64,
                as_byte_slice(&self.dirty_scratch),
            );
            self.last_batch_identity_len = batch_total as u32;
            self.last_batch_identity_src_base = src_base;
        }

        stats
    }

    /// Uploads raw joint matrices (16 f32s per joint) directly into the GPU skinning storage buffer
    /// at `slot_offset`, growing the buffer and invalidating Group 2 bind groups when needed.
    pub fn upload_skin_joints(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        mut deferred_buffers: Option<&mut Vec<wgpu::Buffer>>,
        slot_offset: u32,
        joint_matrices: &[f32],
    ) {
        let joint_count = joint_matrices.len() / 16;
        if joint_count == 0 {
            return;
        }
        let end_slot = (slot_offset as usize).saturating_add(joint_count);
        if end_slot > self.direct_joint_slots.len() {
            self.direct_joint_slots.resize(end_slot, false);
        }
        self.direct_joint_slots[slot_offset as usize..end_slot].fill(true);
        if end_slot > self.skin_joints_cap {
            let mut cap = self.skin_joints_cap.max(64);
            while cap < end_slot {
                cap *= 2;
            }
            let old = std::mem::replace(
                &mut self.skin_joints_buf,
                create_skin_joints_buffer(device, cap),
            );
            // Direct uploads may append to a live palette. Queue the prefix copy
            // before any later writes can overwrite it. A full upload at offset
            // zero (including retained-scene rebuilds) needs no copy or submit.
            let prefix = old.size().min(u64::from(slot_offset) * 64);
            if prefix != 0 {
                let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                    label: Some("kernel.4bgl.grow-skin-joints"),
                });
                encoder.copy_buffer_to_buffer(&old, 0, &self.skin_joints_buf, 0, prefix);
                queue.submit([encoder.finish()]);
            }
            retire_buffer(old, &mut deferred_buffers);
            self.invalidate_forward_screen_shadow_scene_bg();
            self.skin_joints_cap = cap;
            self.skin_joints_buf_ver = self.skin_joints_buf_ver.wrapping_add(1).max(1);
            self.rebuild_mesh_scene_bind_groups(device);
        }
        let aligned_floats = joint_count * 16;
        queue.write_buffer(
            &self.skin_joints_buf,
            (slot_offset as u64) * 64,
            as_byte_slice(&joint_matrices[..aligned_floats]),
        );
        if !self.skin_direct_dirty_this_frame {
            self.last_dirty_skin_ranges.clear();
            self.skin_direct_dirty_this_frame = true;
        }
        self.last_dirty_skin_ranges
            .push((slot_offset, joint_count as u32));
        self.skin_joints_generation = self.skin_joints_generation.wrapping_add(1).max(1);
    }

    // A sparse FXK1 append fills CPU holes with identity matrices. On retained
    // growth, restore only the still-live direct runs after that initial upload.
    // Submit once so later writes on this queue always supersede the copy.
    fn restore_direct_joints(&self, device: &wgpu::Device, queue: &wgpu::Queue, old: &wgpu::Buffer) {
        let slots = &self.direct_joint_slots;
        let Some(mut start) = slots.iter().position(|&direct| direct) else {
            return;
        };
        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("kernel.4bgl.restore-direct-joints"),
        });
        while start < slots.len() {
            let mut end = start + 1;
            while end < slots.len() && slots[end] {
                end += 1;
            }
            let offset = start as u64 * 64;
            encoder.copy_buffer_to_buffer(
                old,
                offset,
                &self.skin_joints_buf,
                offset,
                (end - start) as u64 * 64,
            );
            start = end;
            while start < slots.len() && !slots[start] {
                start += 1;
            }
        }
        queue.submit([encoder.finish()]);
    }
}
