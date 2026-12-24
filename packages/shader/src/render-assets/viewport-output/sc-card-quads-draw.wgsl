// Pure 3D Card-Reconstructed Scene Rasterizer (`surface-cache-cards-3d`).
// Renders ONLY valid captured Surface Cache Card texels compacted by `006.wgsl` via `drawIndirect`,
// completely detached from original scene triangles, GBuffer, and TLAS.
// Each texel is reconstructed to its world-space 3D center using `sc_reconstruct_world_pos`,
// sized to its exact card-space texel footprint `(du_m, dv_m)`, tilted flush onto the decoded
// surface normal tangent plane (clamped to prevent silhouette stretching), and shaded with
// `t_sc_final` using hardware Reverse-Z depth testing.

struct ScCards3dUniforms {
  view_proj: mat4x4<f32>,
  // xyz = camera world pos, w = exposure
  cam_pos_exp: vec4<f32>,
  // x = width, y = height, z = 0, w = 0
  params: vec4<f32>,
};

__FX_RTPL_SC_DIRECT_COMMON__

@group(0) @binding(0) var<uniform> u_c3d: ScCards3dUniforms;
@group(0) @binding(1) var<uniform> u_sc: GpuSurfaceCacheParams;
@group(0) @binding(2) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(3) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(4) var<storage, read> s_vis_texels: array<u32>;
@group(0) @binding(5) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(6) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(7) var t_sc_final: texture_2d<f32>;
@group(0) @binding(8) var<uniform> u_ae: vec4<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) @interpolate(flat) rad: vec3<f32>,
};

fn sc_c3d_cull() -> VsOut {
  return VsOut(vec4<f32>(2.0, 2.0, 0.0, 1.0), vec3<f32>(0.0));
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, @builtin(instance_index) iid: u32) -> VsOut {
  if (iid >= arrayLength(&s_vis_texels)) {
    return sc_c3d_cull();
  }
  let packed = s_vis_texels[iid];
  let tx = packed & 0x7fu;
  let ty = (packed >> 7u) & 0x7fu;
  let page_idx = packed >> 14u;
  if (page_idx >= arrayLength(&s_card_pages)) {
    return sc_c3d_cull();
  }
  let page = s_card_pages[page_idx];
  let card_idx = page.card_meta.x;
  if (card_idx >= arrayLength(&s_cards)) {
    return sc_c3d_cull();
  }
  let card = s_cards[card_idx];
  let pw = max(f32(page.card_meta.z & 0xffffu), 1.0);
  let ph = max(f32(page.card_meta.z >> 16u), 1.0);
  let phys_x = page.temporal.y & 0xffffu;
  let phys_y = page.temporal.y >> 16u;
  let phys_px = vec2<i32>(i32(phys_x + tx), i32(phys_y + ty));

  let d = textureLoad(t_sc_depth, phys_px, 0).r;
  if (d >= SC_DEPTH_INVALID) {
    return sc_c3d_cull();
  }

  let wp = sc_reconstruct_world_pos(card, page, vec2<f32>(f32(tx), f32(ty)), d);
  let raw_n = textureLoad(t_sc_normal, phys_px, 0).rg;
  let wn = sc_decode_card_normal_world(card, raw_n);
  let ext = sc_card_local_extent(card);
  let axes = sc_card_world_axes(card);
  let ax = axes[0];
  let ay = axes[1];
  let az = axes[2];

  // Exact world-space half-extents of one physical texel along card X/Y (+4% overlap prevents seams).
  let du_m = (abs(page.card_uv_rect.z - page.card_uv_rect.x) / pw) * ext.x * 1.04;
  let dv_m = (abs(page.card_uv_rect.w - page.card_uv_rect.y) / ph) * ext.y * 1.04;

  var corner = vec2<f32>(-1.0, -1.0);
  switch (vid) {
    case 0u: { corner = vec2<f32>(-1.0, -1.0); }
    case 1u: { corner = vec2<f32>(1.0, -1.0); }
    case 2u: { corner = vec2<f32>(1.0, 1.0); }
    case 3u: { corner = vec2<f32>(-1.0, -1.0); }
    case 4u: { corner = vec2<f32>(1.0, 1.0); }
    default: { corner = vec2<f32>(-1.0, 1.0); }
  }

  let offset_xy = ax * (corner.x * du_m) + ay * (-corner.y * dv_m);
  let ndotz = dot(wn, az);
  var dz = 0.0;
  if (abs(ndotz) > 0.25) {
    let max_dz = 1.25 * max(du_m, dv_m);
    dz = clamp(-dot(offset_xy, wn) / ndotz, -max_dz, max_dz);
  }
  let world_pos = wp + offset_xy + az * dz;
  let clip_pos = u_c3d.view_proj * vec4<f32>(world_pos, 1.0);

  let inv_pre_exp = max(u_sc.atlas_pre_exp.w, 1e-4);
  let raw_final = max(textureLoad(t_sc_final, phys_px, 0).rgb, vec3<f32>(0.0));
  return VsOut(clip_pos, raw_final * inv_pre_exp);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let exp_scale = max(u_ae.x, 1e-4) * max(u_c3d.cam_pos_exp.w, 1e-4);
  let c = in.rad * exp_scale;
  return vec4<f32>(c / (vec3<f32>(1.0) + c), 1.0);
}
