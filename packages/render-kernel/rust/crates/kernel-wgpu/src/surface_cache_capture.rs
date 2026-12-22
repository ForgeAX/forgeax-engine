//! GPU orthographic Card Capture (`kernel.sc.card_capture`) and persistent atlas copy
//! (`kernel.sc.card_copy`, mirroring UE `LumenCardCopyPS`) for `WgpuKernelExecutor`.
//!
//! Runs inside `PHYS_PREPARE_SURFACE_CACHE` (`0x9d`) only when `surface_cache.pending_captures()`
//! is non-empty (0 GPU passes on steady-state frames).

use super::executor_types::{
    BINDING_KIND_SCENE_SC_ALBEDO_ATLAS, BINDING_KIND_SCENE_SC_CARDS,
    BINDING_KIND_SCENE_SC_CARD_PAGES, BINDING_KIND_SCENE_SC_DEPTH_ATLAS,
    BINDING_KIND_SCENE_SC_DIRECT_ATLAS, BINDING_KIND_SCENE_SC_DIRECT_STORAGE,
    BINDING_KIND_SCENE_SC_EMISSIVE_ATLAS, BINDING_KIND_SCENE_SC_FEEDBACK_COMPACTED,
    BINDING_KIND_SCENE_SC_FEEDBACK_RAW, BINDING_KIND_SCENE_SC_FINAL_ATLAS,
    BINDING_KIND_SCENE_SC_FINAL_STORAGE, BINDING_KIND_SCENE_SC_INDIRECT_ATLAS,
    BINDING_KIND_SCENE_SC_INDIRECT_STORAGE, BINDING_KIND_SCENE_SC_MESH_CARDS,
    BINDING_KIND_SCENE_SC_NORMAL_ATLAS, BINDING_KIND_SCENE_SC_PAGE_STATE,
    BINDING_KIND_SCENE_SC_PAGE_TABLE, BINDING_KIND_SCENE_SC_PARAMS,
    BINDING_KIND_SCENE_SC_TILE_SHADOW_DS,
};
use super::{create_traceable_buffer, WgpuKernelExecutor};
use crate::surface_cache::{PendingCardCapture, SC_CAPTURE_ATLAS_SIZE};
use forgeax_render_kernel_core::planner::TEMP_TEXTURE_TAG_BIT;
use forgeax_render_kernel_core::pso::{
    PsoKey, LAYOUT_FAMILY_SCENE_4BGL, PASS_TAG_GBUFFER, VIEW_UNIFORM_SLOT_STRIDE,
};
use std::num::NonZeroU64;

const CAP_COLOR_FORMATS: [wgpu::TextureFormat; 3] = [
    wgpu::TextureFormat::Rgba8Unorm,
    wgpu::TextureFormat::Rgba8Unorm,
    wgpu::TextureFormat::Rgba16Float,
];
const CAP_DEPTH_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Depth32Float;
const KERNEL_VIEW_FLAG_IS_ORTHO: u32 = 32_768;
const COPY_QUAD_STRIDE_BYTES: usize = 48; // 3 x vec4<f32>

const LUMEN_CARD_COPY_WGSL: &str = r#"
struct CardCopyQuad {
  dst_ndc: vec4<f32>,    // [x0, y0, x1, y1] in NDC [-1, 1]
  src_px: vec4<f32>,     // [x0, y0, w, h] in capture atlas texels
  src_bounds: vec4<f32>, // [x0, y0, x1, y1] integer clamp bounds
};

@group(0) @binding(0) var t_cap_albedo: texture_2d<f32>;
@group(0) @binding(1) var t_cap_normal: texture_2d<f32>;
@group(0) @binding(2) var t_cap_emissive: texture_2d<f32>;
@group(0) @binding(3) var t_cap_depth: texture_depth_2d;
@group(0) @binding(4) var<storage, read> s_quads: array<CardCopyQuad>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) src_px: vec2<f32>,
  @location(1) @interpolate(flat) src_bounds: vec4<f32>,
};

struct FsOut {
  @location(0) depth_out: vec4<f32>,
  @location(1) albedo_out: vec4<f32>,
  @location(2) normal_out: vec4<f32>,
  @location(3) emissive_out: vec4<f32>,
};

struct FsLightingOut {
  @location(0) direct_out: vec4<f32>,
  @location(1) indirect_out: vec4<f32>,
  @location(2) final_out: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
  let q = s_quads[ii];
  // 2 triangles covering [0,1]^2 (u left->right, v top->bottom)
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 1.0),
  );
  let uv = corners[vi % 6u];
  let ndc_x = mix(q.dst_ndc.x, q.dst_ndc.z, uv.x);
  // NDC y=+1 is top (v=0), NDC y=-1 is bottom (v=1).
  let ndc_y = mix(q.dst_ndc.w, q.dst_ndc.y, uv.y);
  var out: VsOut;
  out.pos = vec4<f32>(ndc_x, ndc_y, 0.0, 1.0);
  out.src_px = q.src_px.xy + uv * q.src_px.zw;
  out.src_bounds = q.src_bounds;
  return out;
}

@fragment
fn fs_main(in: VsOut) -> FsOut {
  let lo = vec2<i32>(in.src_bounds.xy);
  let hi = max(lo, vec2<i32>(in.src_bounds.zw) - vec2<i32>(1, 1));
  let coord = clamp(vec2<i32>(floor(in.src_px)), lo, hi);
  let albedo = textureLoad(t_cap_albedo, coord, 0);
  let normal = textureLoad(t_cap_normal, coord, 0);
  let emissive = textureLoad(t_cap_emissive, coord, 0);
  let hw_depth = textureLoad(t_cap_depth, coord, 0);
  let valid = normal.w > 0.5;
  let linear_depth = select(1.0, clamp(1.0 - hw_depth, 0.0, 0.999), valid);
  var out: FsOut;
  out.depth_out = vec4<f32>(linear_depth, 0.0, 0.0, 1.0);
  out.albedo_out = select(vec4<f32>(0.0, 0.0, 0.0, 0.0), vec4<f32>(albedo.rgb, 1.0), valid);
  out.normal_out = select(vec4<f32>(0.5, 0.5, 0.0, 0.0), vec4<f32>(normal.xy, 0.0, 0.0), valid);
  out.emissive_out = select(
    vec4<f32>(0.0, 0.0, 0.0, 0.0),
    vec4<f32>(max(emissive.rgb, vec3<f32>(0.0)), 1.0),
    valid,
  );
  return out;
}

@fragment
fn fs_copy_lighting(in: VsOut) -> FsLightingOut {
  let lo = vec2<i32>(in.src_bounds.xy);
  let hi = max(lo, vec2<i32>(in.src_bounds.zw) - vec2<i32>(1, 1));
  let coord = clamp(vec2<i32>(floor(in.src_px)), lo, hi);
  let normal = textureLoad(t_cap_normal, coord, 0);
  let emissive = textureLoad(t_cap_emissive, coord, 0);
  let valid = normal.w > 0.5;
  var out: FsLightingOut;
  out.direct_out = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  out.indirect_out = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  out.final_out = select(
    vec4<f32>(0.0, 0.0, 0.0, 0.0),
    vec4<f32>(max(emissive.rgb, vec3<f32>(0.0)), 1.0),
    valid,
  );
  return out;
}
"#;

#[inline]
fn dot3(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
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

/// Computes the exact Reverse-Z orthographic `(view_mat, view_proj, cam_pos)` for one card page.
///
/// Convention matches `sample_lumen_mesh_cards` and UE `LumenSceneCardCapture`:
/// - Card camera sits at front face `C = world_origin + ez * world_axis_z`, looking along `-Z`.
/// - `u = [min_u, max_u]` maps `x in [(2*min_u-1)*ex, (2*max_u-1)*ex]` -> NDC `[-1, +1]`.
/// - `v = [min_v, max_v]` (top=0, bottom=1) maps `y in [(1-2*max_v)*ey, (1-2*min_v)*ey]` -> NDC `[-1, +1]`.
/// - Reverse-Z WebGPU depth: `z_view = 0` (front) -> `ndc_z = 1.0`; `z_view = -2*ez` (back) -> `ndc_z = 0.0`.
pub fn compute_card_capture_matrices(
    world_origin: [f32; 3],
    wx: [f32; 3],
    wy: [f32; 3],
    wz: [f32; 3],
    local_extent: [f32; 3],
    card_uv_rect: [f32; 4],
) -> ([f32; 16], [f32; 16], [f32; 3]) {
    let ex = local_extent[0].max(1e-4);
    let ey = local_extent[1].max(1e-4);
    let ez = local_extent[2].max(1e-4);
    let cam_pos = [
        world_origin[0] + wz[0] * ez,
        world_origin[1] + wz[1] * ez,
        world_origin[2] + wz[2] * ez,
    ];
    // Column-major view matrix whose rows 0, 1, 2 are wx, wy, wz.
    let view_mat: [f32; 16] = [
        wx[0],
        wy[0],
        wz[0],
        0.0,
        wx[1],
        wy[1],
        wz[1],
        0.0,
        wx[2],
        wy[2],
        wz[2],
        0.0,
        -dot3(cam_pos, wx),
        -dot3(cam_pos, wy),
        -dot3(cam_pos, wz),
        1.0,
    ];
    let min_u = card_uv_rect[0];
    let min_v = card_uv_rect[1];
    let max_u = card_uv_rect[2];
    let max_v = card_uv_rect[3];
    let left = (2.0 * min_u - 1.0) * ex;
    let right = (2.0 * max_u - 1.0) * ex;
    let top = (1.0 - 2.0 * min_v) * ey;
    let bottom = (1.0 - 2.0 * max_v) * ey;
    let dx = (right - left).max(1e-5);
    let dy = (top - bottom).max(1e-5);
    let dz = (2.0 * ez).max(1e-5);
    // Column-major Reverse-Z ortho projection (`ndc_z = 1.0 + z_view / (2 * ez)`).
    let proj_mat: [f32; 16] = [
        2.0 / dx,
        0.0,
        0.0,
        0.0,
        0.0,
        2.0 / dy,
        0.0,
        0.0,
        0.0,
        0.0,
        1.0 / dz,
        0.0,
        -(right + left) / dx,
        -(top + bottom) / dy,
        1.0,
        1.0,
    ];
    let view_proj = mul_mat4_col_major(&proj_mat, &view_mat);
    (view_mat, view_proj, cam_pos)
}

fn build_card_capture_view_uniform(
    cap: &PendingCardCapture,
) -> [u8; VIEW_UNIFORM_SLOT_STRIDE as usize] {
    let mut f = [0.0f32; (VIEW_UNIFORM_SLOT_STRIDE / 4) as usize];
    let (view_mat, view_proj, cam_pos) = compute_card_capture_matrices(
        cap.world_origin,
        cap.world_axis_x,
        cap.world_axis_y,
        cap.world_axis_z,
        cap.local_extent,
        cap.card_uv_rect,
    );
    let pre_exp = cap.cached_pre_exposure.max(1e-4);
    f[0..16].copy_from_slice(&view_proj);
    f[16] = cam_pos[0];
    f[17] = cam_pos[1];
    f[18] = cam_pos[2];
    f[19] = pre_exp;
    // env_meta.w carries cached_pre_exposure for shaders/047.wgsl emissive encoding.
    f[139] = pre_exp;
    f[156..172].copy_from_slice(&view_mat);
    // clip_meta.w = 1.0 (is_ortho)
    f[179] = 1.0;
    let viewport_packed =
        ((cap.capture_rect.w & 0xFFFF) | ((cap.capture_rect.h & 0xFFFF) << 16)) as u32;
    f[180] = f32::from_bits(KERNEL_VIEW_FLAG_IS_ORTHO);
    f[181] = f32::from_bits(viewport_packed);
    // frame_time_viewport (f[500..504]) carries elapsed_seconds & capture rect dimensions.
    f[500] = cap.elapsed_seconds;
    f[501] = cap.elapsed_seconds;
    f[502] = cap.capture_rect.w as f32;
    f[503] = cap.capture_rect.h as f32;
    // translated_world_origin (f[504..508]) stays [0,0,0,0] so world positions stay unshifted.
    let mut out = [0u8; VIEW_UNIFORM_SLOT_STRIDE as usize];
    for (i, val) in f.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&val.to_le_bytes());
    }
    out
}

impl WgpuKernelExecutor {
    pub(super) fn resolve_surface_cache_binding(
        &self,
        slot: u32,
        kind: u32,
    ) -> Option<wgpu::BindGroupEntry<'_>> {
        match kind {
            BINDING_KIND_SCENE_SC_MESH_CARDS => {
                self.surface_cache
                    .mesh_cards_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_CARDS => {
                self.surface_cache
                    .cards_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_CARD_PAGES => {
                self.surface_cache
                    .card_pages_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_PAGE_TABLE => {
                self.surface_cache
                    .page_table_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_DEPTH_ATLAS => {
                self.surface_cache
                    .depth_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_ALBEDO_ATLAS => {
                self.surface_cache
                    .albedo_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_NORMAL_ATLAS => {
                self.surface_cache
                    .normal_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_EMISSIVE_ATLAS => {
                self.surface_cache
                    .emissive_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_PARAMS => {
                self.surface_cache
                    .params_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_DIRECT_ATLAS | BINDING_KIND_SCENE_SC_DIRECT_STORAGE => {
                self.surface_cache
                    .direct_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_INDIRECT_ATLAS | BINDING_KIND_SCENE_SC_INDIRECT_STORAGE => {
                self.surface_cache
                    .indirect_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_FINAL_ATLAS | BINDING_KIND_SCENE_SC_FINAL_STORAGE => {
                self.surface_cache
                    .final_view()
                    .map(|v| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: wgpu::BindingResource::TextureView(v),
                    })
            }
            BINDING_KIND_SCENE_SC_PAGE_STATE => {
                self.surface_cache
                    .page_state_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_TILE_SHADOW_DS => {
                self.surface_cache
                    .tile_shadow_ds_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_FEEDBACK_RAW => {
                self.surface_cache
                    .feedback_raw_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            BINDING_KIND_SCENE_SC_FEEDBACK_COMPACTED => {
                self.surface_cache
                    .feedback_compacted_buffer()
                    .map(|b| wgpu::BindGroupEntry {
                        binding: slot,
                        resource: b.as_entire_binding(),
                    })
            }
            _ => None,
        }
    }

    /// Ensures the `LumenCardCopyPS` render pipeline and transient capture buffers are ready,
    /// then encodes `kernel.sc.card_capture` (512x512 Reverse-Z ortho MRT) followed by
    /// `kernel.sc.card_copy` (1:1 texel copy into persistent `sc_depth/albedo/normal/emissive`).
    pub(super) fn encode_surface_cache_captures(
        &mut self,
        encoder: &mut wgpu::CommandEncoder,
        deferred_buffers: &mut Vec<wgpu::Buffer>,
    ) {
        if self.surface_cache.pending_captures().is_empty() {
            return;
        }
        let captures: Vec<PendingCardCapture> = self.surface_cache.pending_captures().to_vec();
        self.surface_cache.clear_pending_captures();
        if self.scene_4bgl.is_none() || self.surface_cache.atlases.is_none() {
            return;
        }

        // 1. Pre-compile any needed 4-BGL card capture PSOs and custom material bind groups.
        let mut capture_psos: Vec<[u32; 4]> = Vec::with_capacity(captures.len());
        for cap in &captures {
            let pso_key = PsoKey::pack(
                cap.card_shader_id,
                cap.vertex_layout_id,
                0,
                PASS_TAG_GBUFFER,
                LAYOUT_FAMILY_SCENE_4BGL,
                cap.render_state_bits,
                0,
            )
            .to_u32x4();
            capture_psos.push(pso_key);

            if self.meshes.vertex_streams.contains_key(&cap.mesh_id) {
                self.ensure_split_stream_render_pipeline_for_mesh(
                    pso_key[0],
                    pso_key[1],
                    pso_key[2],
                    pso_key[3],
                    0,
                    1,
                    &CAP_COLOR_FORMATS,
                    Some(CAP_DEPTH_FORMAT),
                    cap.mesh_id,
                );
            } else {
                self.ensure_render_pipeline(
                    pso_key[0],
                    pso_key[1],
                    pso_key[2],
                    pso_key[3],
                    0,
                    1,
                    &CAP_COLOR_FORMATS,
                    Some(CAP_DEPTH_FORMAT),
                );
            }
            self.ensure_card_capture_custom_material_bg(cap.card_shader_id, cap.material_id);
        }

        // 2. Upload per-capture ViewUniforms (2048B stride), instance_rows (`u32[k] = scene_row`),
        //    and `LumenCardCopyPS` quad descriptors, growing transient buffers when needed.
        let view_stride = VIEW_UNIFORM_SLOT_STRIDE as usize;
        let mut view_bytes = vec![0u8; captures.len() * view_stride];
        let mut row_bytes = Vec::with_capacity(captures.len() * 4);
        let mut quad_bytes = Vec::with_capacity(captures.len() * COPY_QUAD_STRIDE_BYTES);
        let atlas_size_f = self
            .surface_cache
            .atlases
            .as_ref()
            .map_or(4096.0, |a| a.atlas_size as f32);
        let inv_atlas = 1.0 / atlas_size_f;

        for (k, cap) in captures.iter().enumerate() {
            let ubo = build_card_capture_view_uniform(cap);
            view_bytes[k * view_stride..(k + 1) * view_stride].copy_from_slice(&ubo);
            let object_row = match cap.batch_offset {
                None => cap.scene_row,
                Some(offset) => self.scene_4bgl.as_ref().unwrap().batch_object_row(offset)
                    .expect("a scheduled member must have a synchronized GPU object row"),
            };
            row_bytes.extend_from_slice(&object_row.to_le_bytes());

            // Destination NDC rect inside persistent atlas (x left->right, y bottom->top).
            let dx0 = (cap.physical_rect.x as f32 * inv_atlas) * 2.0 - 1.0;
            let dx1 = ((cap.physical_rect.x + cap.physical_rect.w) as f32 * inv_atlas) * 2.0 - 1.0;
            let dy_top = 1.0 - (cap.physical_rect.y as f32 * inv_atlas) * 2.0;
            let dy_bot =
                1.0 - ((cap.physical_rect.y + cap.physical_rect.h) as f32 * inv_atlas) * 2.0;
            let vals: [f32; 12] = [
                dx0,
                dy_bot,
                dx1,
                dy_top,
                cap.capture_rect.x as f32,
                cap.capture_rect.y as f32,
                cap.capture_rect.w as f32,
                cap.capture_rect.h as f32,
                cap.capture_rect.x as f32,
                cap.capture_rect.y as f32,
                (cap.capture_rect.x + cap.capture_rect.w) as f32,
                (cap.capture_rect.y + cap.capture_rect.h) as f32,
            ];
            for v in vals {
                quad_bytes.extend_from_slice(&v.to_le_bytes());
            }
        }

        let bgl_view = &self.scene_4bgl.as_ref().unwrap().bgl_view;
        let bgl_instances = &self.scene_4bgl.as_ref().unwrap().bgl_instances;
        let device = &self.device;
        let queue = &self.queue;

        if let Some(ref mut atlases) = self.surface_cache.atlases {
            // Ensure copy pipeline & BGL exist.
            if atlases.copy_pipeline.is_none() {
                let copy_bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                    label: Some("kernel.sc.copy.bgl"),
                    entries: &[
                        wgpu::BindGroupLayoutEntry {
                            binding: 0,
                            visibility: wgpu::ShaderStages::FRAGMENT,
                            ty: wgpu::BindingType::Texture {
                                sample_type: wgpu::TextureSampleType::Float { filterable: false },
                                view_dimension: wgpu::TextureViewDimension::D2,
                                multisampled: false,
                            },
                            count: None,
                        },
                        wgpu::BindGroupLayoutEntry {
                            binding: 1,
                            visibility: wgpu::ShaderStages::FRAGMENT,
                            ty: wgpu::BindingType::Texture {
                                sample_type: wgpu::TextureSampleType::Float { filterable: false },
                                view_dimension: wgpu::TextureViewDimension::D2,
                                multisampled: false,
                            },
                            count: None,
                        },
                        wgpu::BindGroupLayoutEntry {
                            binding: 2,
                            visibility: wgpu::ShaderStages::FRAGMENT,
                            ty: wgpu::BindingType::Texture {
                                sample_type: wgpu::TextureSampleType::Float { filterable: false },
                                view_dimension: wgpu::TextureViewDimension::D2,
                                multisampled: false,
                            },
                            count: None,
                        },
                        wgpu::BindGroupLayoutEntry {
                            binding: 3,
                            visibility: wgpu::ShaderStages::FRAGMENT,
                            ty: wgpu::BindingType::Texture {
                                sample_type: wgpu::TextureSampleType::Depth,
                                view_dimension: wgpu::TextureViewDimension::D2,
                                multisampled: false,
                            },
                            count: None,
                        },
                        wgpu::BindGroupLayoutEntry {
                            binding: 4,
                            visibility: wgpu::ShaderStages::VERTEX,
                            ty: wgpu::BindingType::Buffer {
                                ty: wgpu::BufferBindingType::Storage { read_only: true },
                                has_dynamic_offset: false,
                                min_binding_size: NonZeroU64::new(COPY_QUAD_STRIDE_BYTES as u64),
                            },
                            count: None,
                        },
                    ],
                });
                let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                    label: Some("kernel.sc.copy.pl"),
                    bind_group_layouts: &[Some(&copy_bgl)],
                    immediate_size: 0,
                });
                let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                    label: Some("kernel.sc.copy.wgsl"),
                    source: wgpu::ShaderSource::Wgsl(LUMEN_CARD_COPY_WGSL.into()),
                });
                let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some("kernel.sc.copy.pso"),
                    layout: Some(&pl),
                    vertex: wgpu::VertexState {
                        module: &module,
                        entry_point: Some("vs_main"),
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                        buffers: &[],
                    },
                    fragment: Some(wgpu::FragmentState {
                        module: &module,
                        entry_point: Some("fs_main"),
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                        targets: &[
                            Some(wgpu::ColorTargetState {
                                format: wgpu::TextureFormat::R16Float,
                                blend: None,
                                write_mask: wgpu::ColorWrites::ALL,
                            }),
                            Some(wgpu::ColorTargetState {
                                format: wgpu::TextureFormat::Rgba8Unorm,
                                blend: None,
                                write_mask: wgpu::ColorWrites::ALL,
                            }),
                            Some(wgpu::ColorTargetState {
                                format: wgpu::TextureFormat::Rg8Unorm,
                                blend: None,
                                write_mask: wgpu::ColorWrites::ALL,
                            }),
                            Some(wgpu::ColorTargetState {
                                format: atlases.emissive_format,
                                blend: None,
                                write_mask: wgpu::ColorWrites::ALL,
                            }),
                        ],
                    }),
                    primitive: wgpu::PrimitiveState {
                        topology: wgpu::PrimitiveTopology::TriangleList,
                        cull_mode: None,
                        ..Default::default()
                    },
                    depth_stencil: None,
                    multisample: wgpu::MultisampleState::default(),
                    multiview_mask: None,
                    cache: None,
                });
                let lighting_pipeline =
                    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                        label: Some("kernel.sc.copy_lighting.pso"),
                        layout: Some(&pl),
                        vertex: wgpu::VertexState {
                            module: &module,
                            entry_point: Some("vs_main"),
                            compilation_options: wgpu::PipelineCompilationOptions::default(),
                            buffers: &[],
                        },
                        fragment: Some(wgpu::FragmentState {
                            module: &module,
                            entry_point: Some("fs_copy_lighting"),
                            compilation_options: wgpu::PipelineCompilationOptions::default(),
                            targets: &[
                                Some(wgpu::ColorTargetState {
                                    format: wgpu::TextureFormat::Rgba16Float,
                                    blend: None,
                                    write_mask: wgpu::ColorWrites::ALL,
                                }),
                                Some(wgpu::ColorTargetState {
                                    format: wgpu::TextureFormat::Rgba16Float,
                                    blend: None,
                                    write_mask: wgpu::ColorWrites::ALL,
                                }),
                                Some(wgpu::ColorTargetState {
                                    format: wgpu::TextureFormat::Rgba16Float,
                                    blend: None,
                                    write_mask: wgpu::ColorWrites::ALL,
                                }),
                            ],
                        }),
                        primitive: wgpu::PrimitiveState {
                            topology: wgpu::PrimitiveTopology::TriangleList,
                            cull_mode: None,
                            ..Default::default()
                        },
                        depth_stencil: None,
                        multisample: wgpu::MultisampleState::default(),
                        multiview_mask: None,
                        cache: None,
                    });
                atlases.copy_bgl = Some(copy_bgl);
                atlases.copy_pipeline = Some(pipeline);
                atlases.copy_lighting_pipeline = Some(lighting_pipeline);
            }

            // Grow & upload capture_view_buf (UNIFORM with dynamic offset stride 2048B).
            let view_needed = (view_bytes.len() as u64).max(VIEW_UNIFORM_SLOT_STRIDE as u64);
            if atlases
                .capture_view_buf
                .as_ref()
                .is_none_or(|b| b.size() < view_needed)
            {
                let cap = view_needed.next_power_of_two().max(64 * 1024);
                let buf = create_traceable_buffer(
                    device,
                    &wgpu::BufferDescriptor {
                        label: Some("kernel.sc.capture_views"),
                        size: cap,
                        usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    },
                );
                let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("kernel.sc.capture_views.bg"),
                    layout: bgl_view,
                    entries: &[wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &buf,
                            offset: 0,
                            size: NonZeroU64::new(VIEW_UNIFORM_SLOT_STRIDE as u64),
                        }),
                    }],
                });
                if let Some(old) = atlases.capture_view_buf.replace(buf) {
                    deferred_buffers.push(old);
                }
                atlases.capture_view_bg = Some(bg);
            }
            if let Some(ref buf) = atlases.capture_view_buf {
                queue.write_buffer(buf, 0, &view_bytes);
            }

            // Grow & upload capture_rows_buf (STORAGE bound to Scene4Bgl group 3).
            let rows_needed = (row_bytes.len() as u64).max(16);
            if atlases
                .capture_rows_buf
                .as_ref()
                .is_none_or(|b| b.size() < rows_needed)
            {
                let cap = rows_needed.next_power_of_two().max(1024);
                let buf = create_traceable_buffer(
                    device,
                    &wgpu::BufferDescriptor {
                        label: Some("kernel.sc.capture_rows"),
                        size: cap,
                        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    },
                );
                let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("kernel.sc.capture_rows.bg"),
                    layout: bgl_instances,
                    entries: &[wgpu::BindGroupEntry {
                        binding: 0,
                        resource: buf.as_entire_binding(),
                    }],
                });
                if let Some(old) = atlases.capture_rows_buf.replace(buf) {
                    deferred_buffers.push(old);
                }
                atlases.capture_rows_bg = Some(bg);
            }
            if let Some(ref buf) = atlases.capture_rows_buf {
                queue.write_buffer(buf, 0, &row_bytes);
            }

            // Grow & upload copy_quads_buf (STORAGE for LumenCardCopyPS).
            let quads_needed = (quad_bytes.len() as u64).max(COPY_QUAD_STRIDE_BYTES as u64);
            if atlases
                .copy_quads_buf
                .as_ref()
                .is_none_or(|b| b.size() < quads_needed)
            {
                let cap = quads_needed.next_power_of_two().max(4096);
                let buf = create_traceable_buffer(
                    device,
                    &wgpu::BufferDescriptor {
                        label: Some("kernel.sc.copy_quads"),
                        size: cap,
                        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
                        mapped_at_creation: false,
                    },
                );
                let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("kernel.sc.copy.bg"),
                    layout: atlases.copy_bgl.as_ref().unwrap(),
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::TextureView(&atlases.cap_albedo_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: wgpu::BindingResource::TextureView(&atlases.cap_normal_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 2,
                            resource: wgpu::BindingResource::TextureView(
                                &atlases.cap_emissive_view,
                            ),
                        },
                        wgpu::BindGroupEntry {
                            binding: 3,
                            resource: wgpu::BindingResource::TextureView(&atlases.cap_depth_view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 4,
                            resource: buf.as_entire_binding(),
                        },
                    ],
                });
                if let Some(old) = atlases.copy_quads_buf.replace(buf) {
                    deferred_buffers.push(old);
                }
                atlases.copy_quads_bg = Some(bg);
            }
            if let Some(ref buf) = atlases.copy_quads_buf {
                queue.write_buffer(buf, 0, &quad_bytes);
            }
        }

        // 3. Pass 1: `kernel.sc.card_capture` — rasterize each dirty page into the transient 512x512 atlas.
        let Some(ref atlases) = self.surface_cache.atlases else {
            return;
        };
        let Some(ref s4) = self.scene_4bgl else {
            return;
        };
        let (Some(ref cap_view_bg), Some(ref cap_rows_bg)) =
            (&atlases.capture_view_bg, &atlases.capture_rows_bg)
        else {
            return;
        };
        {
            let mut rpass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.sc.card_capture"),
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.cap_albedo_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.cap_normal_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color {
                                r: 0.5,
                                g: 0.5,
                                b: 0.0,
                                a: 0.0,
                            }),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.cap_emissive_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                ],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &atlases.cap_depth_view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(0.0), // Reverse-Z clear far = 0.0
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            rpass.set_bind_group(2, &s4.mesh_scene_bind_group, &[]);
            rpass.set_bind_group(3, cap_rows_bg, &[]);

            for (k, cap) in captures.iter().enumerate() {
                let Some(mesh) = self.meshes.get(&cap.mesh_id) else {
                    continue;
                };
                let Some(mat) = self.materials.get(&cap.material_id) else {
                    continue;
                };
                let [w0, w1, w2, w3] = capture_psos[k];

                // Resolve split-stream or interleaved PSO & bind vertex buffer(s).
                let (has_custom_mat, custom_layout_idx) = if let Some(streams) =
                    self.meshes.vertex_streams.get(&cap.mesh_id)
                {
                    let Some((variant, bindings, binding_count)) = self.resolve_split_stream_pso(
                        w0,
                        w1,
                        w2,
                        w3,
                        1,
                        &CAP_COLOR_FORMATS,
                        Some(CAP_DEPTH_FORMAT),
                        streams,
                    ) else {
                        continue;
                    };
                    rpass.set_pipeline(&variant.pipeline);
                    let vb_size = mesh.vb.size();
                    for b in &bindings[..binding_count] {
                        let st = &streams[b.stream_index];
                        let end = st.offset.saturating_add(st.size).min(vb_size);
                        if st.offset <= end {
                            rpass.set_vertex_buffer(b.gpu_slot, mesh.vb.slice(st.offset..end));
                        }
                    }
                    (variant.has_custom_mat_layout, variant.custom_mat_layout_idx)
                } else {
                    let Some(base) = self.pso_by_key.get(&[w0, w1, w2, w3]).or_else(|| {
                        self.resolve_pso_for_pass(
                            w0,
                            w1,
                            w2,
                            w3,
                            0,
                            1,
                            &CAP_COLOR_FORMATS,
                            Some(CAP_DEPTH_FORMAT),
                        )
                    }) else {
                        continue;
                    };
                    rpass.set_pipeline(&base.pipeline);
                    rpass.set_vertex_buffer(0, mesh.vb.slice(..));
                    (base.has_custom_mat_layout, base.custom_mat_layout_idx)
                };

                let mat_bg = if has_custom_mat {
                    custom_layout_idx
                        .and_then(|idx| mat.override_custom_bind_groups.get(&idx))
                        .or(mat.custom_bind_group.as_ref())
                        .or(mat.bind_group.as_ref())
                } else {
                    mat.bind_group.as_ref()
                };
                let Some(mat_bg) = mat_bg else {
                    continue;
                };

                let rx = cap
                    .capture_rect
                    .x
                    .min(SC_CAPTURE_ATLAS_SIZE.saturating_sub(1));
                let ry = cap
                    .capture_rect
                    .y
                    .min(SC_CAPTURE_ATLAS_SIZE.saturating_sub(1));
                let rw = cap.capture_rect.w.min(SC_CAPTURE_ATLAS_SIZE - rx).max(1);
                let rh = cap.capture_rect.h.min(SC_CAPTURE_ATLAS_SIZE - ry).max(1);
                rpass.set_viewport(rx as f32, ry as f32, rw as f32, rh as f32, 0.0, 1.0);
                rpass.set_scissor_rect(rx, ry, rw, rh);
                rpass.set_bind_group(0, cap_view_bg, &[(k as u32) * VIEW_UNIFORM_SLOT_STRIDE]);
                rpass.set_bind_group(1, mat_bg, &[]);

                let inst = (k as u32)..(k as u32 + 1);
                if let Some(ref ib) = mesh.ib {
                    let fmt = if mesh.is_uint32_index {
                        wgpu::IndexFormat::Uint32
                    } else {
                        wgpu::IndexFormat::Uint16
                    };
                    rpass.set_index_buffer(ib.slice(..), fmt);
                    if cap.submeshes.is_empty() {
                        if mesh.index_count > 0 {
                            rpass.draw_indexed(0..mesh.index_count, 0, inst);
                        }
                    } else {
                        for sm in &cap.submeshes {
                            if sm.index_count > 0 {
                                rpass.draw_indexed(
                                    sm.first_index..sm.first_index.saturating_add(sm.index_count),
                                    sm.base_vertex,
                                    inst.clone(),
                                );
                            }
                        }
                    }
                } else if cap.submeshes.is_empty() {
                    if mesh.vertex_count > 0 {
                        rpass.draw(0..mesh.vertex_count, inst);
                    }
                } else {
                    for sm in &cap.submeshes {
                        if sm.vertex_count > 0 {
                            rpass.draw(
                                sm.first_vertex..sm.first_vertex.saturating_add(sm.vertex_count),
                                inst.clone(),
                            );
                        }
                    }
                }
            }
        }

        // 4. Pass 2: `kernel.sc.card_copy` (UE `LumenCardCopyPS`) — copy all captured pages into
        //    persistent `sc_depth/albedo/normal/emissive` in one instanced draw call.
        if let (Some(ref copy_pso), Some(ref copy_bg)) =
            (&atlases.copy_pipeline, &atlases.copy_quads_bg)
        {
            let mut rpass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("kernel.sc.card_copy"),
                color_attachments: &[
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.depth_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Load,
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.albedo_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Load,
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.normal_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Load,
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                    Some(wgpu::RenderPassColorAttachment {
                        view: &atlases.emissive_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Load,
                            store: wgpu::StoreOp::Store,
                        },
                    }),
                ],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            rpass.set_pipeline(copy_pso);
            rpass.set_bind_group(0, copy_bg, &[]);
            rpass.draw(0..6, 0..captures.len() as u32);
        }

        // 5. Pass 2b: `kernel.sc.card_copy_lighting` (UE `CopyCardCaptureLightingToAtlasPS`) —
        //    clear direct/indirect and seed final=emissive ONLY on newly allocated physical slots.
        //    In-place material recaptures (`is_recapture == true`) keep existing direct/indirect
        //    lighting (`bResampleLastLighting`) so `LumenCardCombineLightingCS` immediately
        //    recomputes `(E_direct + E_indirect) * (new_albedo / PI) + new_emissive` with zero flicker.
        let new_capture_count = captures.iter().take_while(|c| !c.is_recapture).count() as u32;
        if new_capture_count > 0 {
            if let (Some(ref copy_lit_pso), Some(ref copy_bg)) =
                (&atlases.copy_lighting_pipeline, &atlases.copy_quads_bg)
            {
                let mut rpass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("kernel.sc.card_copy_lighting"),
                    color_attachments: &[
                        Some(wgpu::RenderPassColorAttachment {
                            view: &atlases.direct_view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations {
                                load: wgpu::LoadOp::Load,
                                store: wgpu::StoreOp::Store,
                            },
                        }),
                        Some(wgpu::RenderPassColorAttachment {
                            view: &atlases.indirect_view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations {
                                load: wgpu::LoadOp::Load,
                                store: wgpu::StoreOp::Store,
                            },
                        }),
                        Some(wgpu::RenderPassColorAttachment {
                            view: &atlases.final_view,
                            depth_slice: None,
                            resolve_target: None,
                            ops: wgpu::Operations {
                                load: wgpu::LoadOp::Load,
                                store: wgpu::StoreOp::Store,
                            },
                        }),
                    ],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                rpass.set_pipeline(copy_lit_pso);
                rpass.set_bind_group(0, copy_bg, &[]);
                rpass.draw(0..6, 0..new_capture_count);
            }
        }
    }

    fn ensure_card_capture_custom_material_bg(&mut self, shader_id: u32, material_id: u32) {
        let override_layout = self
            .shaders
            .get(&Self::shader_map_key(shader_id))
            .and_then(|s| s.desc.custom_material_layout.clone());
        let (Some(layout_entries), Some(ref mut s4)) =
            (override_layout.as_deref(), self.scene_4bgl.as_mut())
        else {
            return;
        };
        let layout_idx =
            s4.get_or_create_custom_material_layout_index(&self.device, layout_entries);
        let need_create = self
            .materials
            .get(&material_id)
            .is_some_and(|m| !m.override_custom_bind_groups.contains_key(&layout_idx));
        if !need_create {
            return;
        }
        let Some(mat) = self.materials.get(&material_id) else {
            return;
        };
        let merged = Self::merge_custom_material_bindings(
            layout_entries,
            &mat.custom_bindings,
            mat.base_color_texture_id,
            mat.sampler_id,
            mat.normal_texture_id,
            mat.metallic_roughness_texture_id,
            mat.emissive_texture_id,
            mat.occlusion_texture_id,
        );
        let textures = &self.textures;
        let dynamic_textures = &self.dynamic_textures;
        let pool_textures = &self.pool_textures;
        let samplers = &self.samplers;
        let buffers = &self.buffers;
        let bg = s4.create_custom_material_bind_group_with_layout(
            &self.device,
            layout_idx,
            layout_entries,
            &mat.uniform_buffer,
            &merged,
            |tid| {
                if (tid & TEMP_TEXTURE_TAG_BIT) != 0 {
                    pool_textures
                        .get(&(tid & !TEMP_TEXTURE_TAG_BIT))
                        .map(|t| (&t.view, t.format))
                } else {
                    textures
                        .get(&tid)
                        .or_else(|| dynamic_textures.get(&tid))
                        .map(|t| (&t.view, t.format))
                }
            },
            |tid| textures.get(&tid).and_then(|t| t.cube_view.as_ref()),
            |tid| textures.get(&tid).and_then(|t| t.array_view.as_ref()),
            |sid| samplers.get(&sid),
            |bid| buffers.get(&bid),
        );
        if let Some(mat_mut) = self.materials.get_mut(&material_id) {
            mat_mut.override_custom_bind_groups.insert(layout_idx, bg);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::surface_cache::{
        compute_card_uv_rect, decompose_world_transform, shuffle_card_axes_abs, CARD_AXIS_FRAMES,
    };

    fn mul_mat4_vec4(m: &[f32; 16], v: [f32; 4]) -> [f32; 4] {
        [
            m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12] * v[3],
            m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13] * v[3],
            m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14] * v[3],
            m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15] * v[3],
        ]
    }

    #[test]
    fn card_capture_ortho_round_trips_uv_and_depth_across_all_six_axes() {
        // Non-trivial rotated + translated + non-uniformly scaled object.
        let angle = 0.63f32;
        let (s, c) = angle.sin_cos();
        let world_m: [f32; 16] = [
            2.0 * c,
            0.0,
            2.0 * s,
            0.0,
            0.0,
            3.0,
            0.0,
            0.0,
            -1.5 * s,
            0.0,
            1.5 * c,
            0.0,
            4.2,
            -1.7,
            2.5,
            1.0,
        ];
        let (basis, _scale, origin) = decompose_world_transform(&world_m);
        let scaled_extent = [2.05, 3.05, 1.55];

        for frame in &CARD_AXIS_FRAMES {
            let local_ext = shuffle_card_axes_abs(scaled_extent, frame.packed_axes);
            let wx = [
                basis[0][0] * frame.axis_x[0]
                    + basis[1][0] * frame.axis_x[1]
                    + basis[2][0] * frame.axis_x[2],
                basis[0][1] * frame.axis_x[0]
                    + basis[1][1] * frame.axis_x[1]
                    + basis[2][1] * frame.axis_x[2],
                basis[0][2] * frame.axis_x[0]
                    + basis[1][2] * frame.axis_x[1]
                    + basis[2][2] * frame.axis_x[2],
            ];
            let wy = [
                basis[0][0] * frame.axis_y[0]
                    + basis[1][0] * frame.axis_y[1]
                    + basis[2][0] * frame.axis_y[2],
                basis[0][1] * frame.axis_y[0]
                    + basis[1][1] * frame.axis_y[1]
                    + basis[2][1] * frame.axis_y[2],
                basis[0][2] * frame.axis_y[0]
                    + basis[1][2] * frame.axis_y[1]
                    + basis[2][2] * frame.axis_y[2],
            ];
            let wz = [
                basis[0][0] * frame.axis_z[0]
                    + basis[1][0] * frame.axis_z[1]
                    + basis[2][0] * frame.axis_z[2],
                basis[0][1] * frame.axis_z[0]
                    + basis[1][1] * frame.axis_z[1]
                    + basis[2][1] * frame.axis_z[2],
                basis[0][2] * frame.axis_z[0]
                    + basis[1][2] * frame.axis_z[1]
                    + basis[2][2] * frame.axis_z[2],
            ];
            // Test both full-card (1x1) and tiled (2x2) sub-page UV rect.
            for (pages_x, pages_y, px, py) in [(1, 1, 0, 0), (2, 2, 1, 0)] {
                let uv_rect = compute_card_uv_rect(px, py, pages_x, pages_y);
                let (view_mat, view_proj, _cam) =
                    compute_card_capture_matrices(origin, wx, wy, wz, local_ext, uv_rect);

                // Pick a point at known page UV (0.25, 0.75) and card linear depth 0.30.
                let page_u = 0.25f32;
                let page_v = 0.75f32;
                let card_u = uv_rect[0] + page_u * (uv_rect[2] - uv_rect[0]);
                let card_v = uv_rect[1] + page_v * (uv_rect[3] - uv_rect[1]);
                let linear_depth = 0.30f32;

                let lx = (card_u * 2.0 - 1.0) * local_ext[0];
                let ly = (1.0 - card_v * 2.0) * local_ext[1];
                let lz = (1.0 - 2.0 * linear_depth) * local_ext[2];
                let world_p = [
                    origin[0] + wx[0] * lx + wy[0] * ly + wz[0] * lz,
                    origin[1] + wx[1] * lx + wy[1] * ly + wz[1] * lz,
                    origin[2] + wx[2] * lx + wy[2] * ly + wz[2] * lz,
                ];

                let clip = mul_mat4_vec4(&view_proj, [world_p[0], world_p[1], world_p[2], 1.0]);
                assert!((clip[3] - 1.0).abs() < 1e-5);
                let ndc_x = clip[0];
                let ndc_y = clip[1];
                let hw_depth = clip[2];
                let got_page_u = ndc_x * 0.5 + 0.5;
                let got_page_v = 0.5 - ndc_y * 0.5;
                let got_linear_depth = 1.0 - hw_depth;

                assert!(
                    (got_page_u - page_u).abs() < 1e-4,
                    "axis {} page_u mismatch: got {}, expected {}",
                    frame.dir_index,
                    got_page_u,
                    page_u
                );
                assert!(
                    (got_page_v - page_v).abs() < 1e-4,
                    "axis {} page_v mismatch: got {}, expected {}",
                    frame.dir_index,
                    got_page_v,
                    page_v
                );
                assert!(
                    (got_linear_depth - linear_depth).abs() < 1e-4,
                    "axis {} linear_depth mismatch: got {}, expected {}",
                    frame.dir_index,
                    got_linear_depth,
                    linear_depth
                );

                // Also verify normal transform via view_mat maps world_axis_z -> (0, 0, +1).
                let card_n = mul_mat4_vec4(&view_mat, [wz[0], wz[1], wz[2], 0.0]);
                assert!(
                    card_n[0].abs() < 1e-4
                        && card_n[1].abs() < 1e-4
                        && (card_n[2] - 1.0).abs() < 1e-4
                );
            }
        }
    }
}
