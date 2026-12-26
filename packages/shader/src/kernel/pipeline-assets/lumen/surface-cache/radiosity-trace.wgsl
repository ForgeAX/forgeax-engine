// Pass SC-RAD-1: LumenRadiosityTraceCS (UE 5.9.0 LumenRadiosityHardwareRayTracing).
// 1 workgroup (up to 64 threads = probes_per_tile x hemi_res^2 rays) per updated 8x8 Radiosity ScCardTile
// (`dispatchIndirect` from indirectArgsB at byte offset 16).
// - Supports dynamic UE 5.9.0 scalability: `ProbeSpacing` in {4, 8} (2x2 or 1x1 probes per 8x8 tile)
//   and `HemisphereProbeResolution` in {3, 4} (3x3 = 9 or 4x4 = 16 rays per probe: 9..64 rays/tile).
// - Writes persistent physical-atlas-indexed `s_rad_probe_meta` (4B/probe) and RGB9E5
//   `s_rad_trace_rad` (4B/ray) so cross-page filtering can sample neighbor pages updated on
//   earlier frames with zero 128x128 page seams.
// - Traces stratified uniform-hemisphere HWRT rays (`p(w) = 1/(2*PI)`):
//     * On hit: evaluates `sample_lumen_mesh_cards_final` (Direct + Prev-Frame Indirect -> infinite bounce!).
//     * On miss: samples `lumen_sample_sky` (real sky visibility inside every card!).

enable wgpu_ray_query;
enable wgpu_binding_array;

__FX_TPL_0__
__FX_TPL_1__

struct GpuCardPageData {
  card_meta: vec4<u32>,   // x=card_idx, y=page_table_offset, z=size_xy, w=tiles_xy
  card_uv_rect: vec4<f32>,
  atlas_uv_rect: vec4<f32>,
  temporal: vec4<u32>,    // x=state_slot, y=phys_xy, z=page_flags, w=viewer_dist_cm
};

struct ScDirectUniforms {
  params0: vec4<u32>,
  params1: vec4<u32>,
  cam_pos_pre_exp: vec4<f32>,
  tuning: vec4<f32>,
  pre_view_translation: vec4<f32>,
  frustum_planes: array<vec4<f32>, 6>,
  solar_transmittance: vec4<f32>,
  solar_meta: vec4<u32>,
  local_dirty_sphere: vec4<f32>,
  far_field_params: vec4<f32>,
  rad_params: vec4<u32>,
  frustum_padding: vec4<f32>,
  extra_frustum_planes: array<vec4<f32>, 18>,
};

struct ScCardTile {
  page_idx: u32,
  phys_tile_xy: u32,
  page_tile_xy: u32,
  depth_min_max: u32,
};

// wgpu rejects implicit layouts that mix var<uniform> and binding_array in the same bind group;
// the kernel uniform ring buffer has STORAGE usage so storage-read bindings work identically.
@group(0) @binding(0) var<storage, read> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<storage, read> u_lumen: LumenUniforms;
@group(0) @binding(2) var scene_tlas: acceleration_structure;
@group(0) @binding(3) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(4) var<storage, read> rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(5) var<storage, read> s_mesh_cards: array<GpuMeshCards>;
@group(0) @binding(6) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(7) var<storage, read> s_card_pages: array<GpuCardPageData>;
@group(0) @binding(8) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(9) var<storage, read> s_card_tiles: array<ScCardTile>;
@group(0) @binding(10) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(11) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(12) var t_sc_final: texture_2d<f32>;
@group(0) @binding(13) var t_sky_env: texture_cube<f32>;
@group(0) @binding(14) var s_lin: sampler;
@group(0) @binding(15) var<storage, read_write> s_rad_probe_meta: array<u32>;
@group(0) @binding(16) var<storage, read_write> s_rad_trace_rad: array<u32>;
@group(0) @binding(19) var t_rt_textures: binding_array<texture_2d<f32>, 4096>;
@group(0) @binding(20) var s_rt_rep: sampler;
@group(0) @binding(21) var far_field_tlas: acceleration_structure;
@group(0) @binding(22) var<storage, read> far_field_rt_instances: array<SceneRtInstance>;

const RAD_RT_TEX_TABLE_SIZE: u32 = 4096u;
const RAD_RT_MAT_ALPHA_MASKED: u32 = 1u << 1u;
const RAD_RT_MAT_FLIP_Y_BASE: u32 = 1u << 4u;
const RAD_RT_MAT_HAS_ALPHA_TEX: u32 = 1u << 6u;
// Naga RayFlag::CULL_BACK_FACING = 0x10 (SPIR-V CullBackFacingTrianglesKHR / HLSL RAY_FLAG_CULL_BACK_FACING_TRIANGLES).
const RAD_RAY_FLAG_CULL_BACK_FACING: u32 = 0x10u;
// UE 5.9.0 LumenHardwareRayTracingCommon.ush:651,1203 & LumenRadiosityHardwareRayTracing.usf:104.
const RAD_SKIP_BACK_FACE_HIT_DIST: f32 = 0.05;
const RAD_SKIP_TWO_SIDED_HIT_DIST: f32 = 0.01;
const RAD_MIN_TRACE_DIST_SAMPLE_SC: f32 = 0.10;

fn rad_rt_mirror_coord(c: f32) -> f32 {
  return 1.0 - abs(fract(c * 0.5) * 2.0 - 1.0);
}

fn rad_rt_sample_tex(slot: u32, uv: vec2<f32>, mf: u32) -> vec4<f32> {
  let addr_u = (mf >> 16u) & 3u;
  let addr_v = (mf >> 18u) & 3u;
  if (addr_u == 0u && addr_v == 0u) {
    return textureSampleLevel(t_rt_textures[slot], s_rt_rep, uv, 0.0);
  }
  if (addr_u != 0u && addr_v != 0u) {
    let su = select(uv.x, rad_rt_mirror_coord(uv.x), addr_u == 2u);
    let sv = select(uv.y, rad_rt_mirror_coord(uv.y), addr_v == 2u);
    return textureSampleLevel(t_rt_textures[slot], s_lin, vec2<f32>(su, sv), 0.0);
  }
  let dims = vec2<f32>(max(textureDimensions(t_rt_textures[slot], 0), vec2<u32>(1u)));
  let half_px = min(vec2<f32>(0.5) / dims, vec2<f32>(0.499));
  var su = uv.x;
  var sv = uv.y;
  if (addr_u == 1u) {
    su = clamp(su, half_px.x, 1.0 - half_px.x);
  } else if (addr_u == 2u) {
    su = clamp(rad_rt_mirror_coord(su), half_px.x, 1.0 - half_px.x);
  }
  if (addr_v == 1u) {
    sv = clamp(sv, half_px.y, 1.0 - half_px.y);
  } else if (addr_v == 2u) {
    sv = clamp(rad_rt_mirror_coord(sv), half_px.y, 1.0 - half_px.y);
  }
  return textureSampleLevel(t_rt_textures[slot], s_rt_rep, vec2<f32>(su, sv), 0.0);
}

fn rad_rt_eval_alpha(inst_idx: u32, prim_idx: u32, bary: vec2<f32>, tri_len: u32) -> bool {
  if (inst_idx >= arrayLength(&rt_instances)) {
    return true;
  }
  let inst = rt_instances[inst_idx];
  let mf = inst.geom.z;
  if ((mf & RAD_RT_MAT_ALPHA_MASKED) == 0u) {
    return true;
  }
  var uv = vec2<f32>(0.5, 0.5);
  let tri_off = inst.geom.x;
  if (prim_idx < inst.geom.y && (tri_off + prim_idx) < tri_len) {
    let tri = rt_triangles[tri_off + prim_idx];
    let uv0 = vec2<f32>(bitcast<f32>(tri.w0.x), bitcast<f32>(tri.w0.y));
    let uv1 = vec2<f32>(bitcast<f32>(tri.w0.z), bitcast<f32>(tri.w0.w));
    let uv2 = vec2<f32>(bitcast<f32>(tri.w1.x), bitcast<f32>(tri.w1.y));
    uv = uv0 * (1.0 - bary.x - bary.y) + uv1 * bary.x + uv2 * bary.y;
  }
  let m_uv = vec2<f32>(
    inst.uv_xform0.x * uv.x + inst.uv_xform0.z * uv.y + inst.uv_xform1.x,
    inst.uv_xform0.y * uv.x + inst.uv_xform0.w * uv.y + inst.uv_xform1.y,
  );
  var alpha = 1.0;
  let base_slot = inst.tex_slots.x & 0xffffu;
  if (base_slot < RAD_RT_TEX_TABLE_SIZE) {
    let uv_b = select(m_uv, vec2<f32>(m_uv.x, 1.0 - m_uv.y), (mf & RAD_RT_MAT_FLIP_Y_BASE) != 0u);
    alpha *= rad_rt_sample_tex(base_slot, uv_b, mf).a;
  }
  if ((mf & RAD_RT_MAT_HAS_ALPHA_TEX) != 0u) {
    let a_slot = inst.tex_slots.z & 0xffffu;
    if (a_slot < RAD_RT_TEX_TABLE_SIZE) {
      let uv_a = select(m_uv, vec2<f32>(m_uv.x, 1.0 - m_uv.y), ((mf >> 12u) & 1u) != 0u);
      let raw_a = rad_rt_sample_tex(a_slot, uv_a, mf);
      let ch = inst.geom.w & 3u;
      alpha *= select(select(raw_a.r, raw_a.g, ch == 1u), select(raw_a.b, raw_a.a, ch == 3u), ch >= 2u);
    }
  }
  return alpha > inst.uv_xform1.w;
}

fn rad_card_world_axes(card: GpuCardData) -> mat3x3<f32> {
  // GpuCardData stores WorldToLocalRot rows = [AxisX, AxisY, AxisZ] transposed,
  // so columns of (rot0, rot1, rot2) are world_axis_x, world_axis_y, world_axis_z.
  let ax = vec3<f32>(card.rot0_origin_x.x, card.rot1_origin_y.x, card.rot2_origin_z.x);
  let ay = vec3<f32>(card.rot0_origin_x.y, card.rot1_origin_y.y, card.rot2_origin_z.y);
  let az = vec3<f32>(card.rot0_origin_x.z, card.rot1_origin_y.z, card.rot2_origin_z.z);
  return mat3x3<f32>(ax, ay, az);
}

fn rad_card_local_extent(card: GpuCardData) -> vec3<f32> {
  let packed_axes = bitcast<u32>(card.mc_origin_axes.w) & 0x1ffu;
  return max(scf_shuffle_axes_abs(card.mc_extent_texel.xyz, packed_axes), vec3<f32>(1e-4));
}

fn rad_reconstruct_world_pos(
  card: GpuCardData,
  page: GpuCardPageData,
  texel_in_page: vec2<f32>,
  linear_depth: f32,
) -> vec3<f32> {
  let pw = max(f32(page.card_meta.z & 0xffffu), 1.0);
  let ph = max(f32(page.card_meta.z >> 16u), 1.0);
  let page_uv = (texel_in_page + vec2<f32>(0.5)) / vec2<f32>(pw, ph);
  let card_uv = mix(page.card_uv_rect.xy, page.card_uv_rect.zw, page_uv);
  let ext = rad_card_local_extent(card);
  let local_p = vec3<f32>(
    (card_uv.x * 2.0 - 1.0) * ext.x,
    (1.0 - card_uv.y * 2.0) * ext.y,
    (1.0 - 2.0 * linear_depth) * ext.z,
  );
  let axes = rad_card_world_axes(card);
  let origin = vec3<f32>(card.rot0_origin_x.w, card.rot1_origin_y.w, card.rot2_origin_z.w);
  return origin + axes[0] * local_p.x + axes[1] * local_p.y + axes[2] * local_p.z;
}

fn rad_decode_card_normal_world(card: GpuCardData, encoded_rg: vec2<f32>) -> vec3<f32> {
  let xy = encoded_rg * 2.0 - vec2<f32>(1.0);
  let z = sqrt(max(1.0 - dot(xy, xy), 0.0));
  let axes = rad_card_world_axes(card);
  let wn = axes[0] * xy.x + axes[1] * xy.y + axes[2] * z;
  let len = length(wn);
  return select(axes[2], wn / len, len > 1e-5);
}

// Deterministic Duff branchless ONB matching 032.wgsl to the last ULP.
fn rad_onb(n: vec3<f32>) -> mat3x3<f32> {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3<f32>(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bt = vec3<f32>(b, s + n.y * n.y * a, -n.y);
  return mat3x3<f32>(t, bt, n);
}

fn rad_hemisphere_dir(
  wn: vec3<f32>,
  rx: u32,
  ry: u32,
  hemi_res: u32,
  frame_idx: u32,
) -> vec3<f32> {
  // R2 quasirandom jitter shared per-frame across probes for coherent 5-tap spatial filtering.
  let f = f32(frame_idx & 63u);
  let jx = fract(0.5 + f * 0.7548776662);
  let jy = fract(0.5 + f * 0.5698402909);
  let inv_hemi = 1.0 / f32(hemi_res);
  let u = clamp((f32(rx) + jx) * inv_hemi, 0.02, 0.999);
  let v = fract((f32(ry) + jy) * inv_hemi);
  let sin_t = sqrt(max(1.0 - u * u, 0.0));
  let phi = 2.0 * PI * v;
  let local_d = vec3<f32>(sin_t * cos(phi), sin_t * sin(phi), u);
  let basis = rad_onb(wn);
  return normalize(basis * local_d);
}

fn rad_transform_normal(world: mat4x4<f32>, ln: vec3<f32>) -> vec3<f32> {
  let m0 = world[0].xyz;
  let m1 = world[1].xyz;
  let m2 = world[2].xyz;
  let c0 = cross(m1, m2);
  let c1 = cross(m2, m0);
  let c2 = cross(m0, m1);
  let wn = c0 * ln.x + c1 * ln.y + c2 * ln.z;
  let l = length(wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn / l, l > 1e-6);
}

fn rad_trace_near_field(
  origin: vec3<f32>,
  dir: vec3<f32>,
  tmin: f32,
  tmax: f32,
  tri_len: u32,
) -> RayIntersection {
  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(RAD_RAY_FLAG_CULL_BACK_FACING, 0x03u, tmin, tmax, origin, dir),
  );
  var steps = 0u;
  while (rayQueryProceed(&rq)) {
    steps += 1u;
    if (steps > 12u) {
      rayQueryConfirmIntersection(&rq);
      break;
    }
    let cand = rayQueryGetCandidateIntersection(&rq);
    if (cand.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
      if (rad_rt_eval_alpha(cand.instance_custom_data, cand.primitive_index, cand.barycentrics, tri_len)) {
        rayQueryConfirmIntersection(&rq);
      }
    }
  }
  return rayQueryGetCommittedIntersection(&rq);
}

fn rad_compute_self_intersection_skip(
  hit: RayIntersection,
  ray_dir: vec3<f32>,
  tri_len: u32,
) -> f32 {
  if (hit.kind != RAY_QUERY_INTERSECTION_TRIANGLE || hit.instance_custom_data >= arrayLength(&rt_instances)) {
    return -1.0;
  }
  let inst = rt_instances[hit.instance_custom_data];
  let is_double_sided = (inst.geom.z & 1u) != 0u;
  if (is_double_sided) {
    if (hit.t < RAD_SKIP_TWO_SIDED_HIT_DIST) {
      return hit.t + 0.01;
    }
    return -1.0;
  }
  var is_backface = !hit.front_face;
  if (!is_backface && hit.primitive_index < inst.geom.y && (inst.geom.x + hit.primitive_index) < tri_len) {
    let tri = rt_triangles[inst.geom.x + hit.primitive_index];
    let face_wn = rad_transform_normal(inst.world, oct_unpack_snorm2x16(tri.w2.y));
    is_backface = dot(face_wn, ray_dir) > 0.0;
  }
  if (is_backface && hit.t < RAD_SKIP_BACK_FACE_HIT_DIST) {
    return RAD_SKIP_BACK_FACE_HIT_DIST;
  }
  return -1.0;
}

fn rad_eval_hit_radiance(
  inst: SceneRtInstance,
  prim_idx: u32,
  hit_pos: vec3<f32>,
  ray_dir: vec3<f32>,
  hit_t: f32,
  tri_len: u32,
  front_face: bool,
) -> vec3<f32> {
  // UE 5.9.0 LumenHardwareRayTracingCommon.ush:651: prevent self-intersection GI feedback loop.
  if (hit_t < RAD_MIN_TRACE_DIST_SAMPLE_SC) {
    return vec3<f32>(0.0);
  }
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  let is_double_sided = (inst.geom.z & 1u) != 0u;
  var face_wn = -ray_dir;
  var has_tri = false;
  if (prim_idx < tri_cnt && (tri_off + prim_idx) < tri_len) {
    let tri = rt_triangles[tri_off + prim_idx];
    face_wn = rad_transform_normal(inst.world, oct_unpack_snorm2x16(tri.w2.y));
    has_tri = true;
  }
  let is_backface = select(!front_face, dot(face_wn, ray_dir) > 0.0, has_tri);
  if (is_backface && !is_double_sided) {
    return vec3<f32>(0.0);
  }
  if (is_backface) {
    face_wn = -face_wn;
  }
  let mc_idx = inst.tex_slots.w;
  // UE 5.9.0 LumenSurfaceCacheSampling.ush:278: un-expose Surface Cache FinalLighting by
  // OneOverCachedLightingPreExposure (`u_sc_dir.tuning.x`) so Radiosity operates in linear
  // world radiance before `radiosity-integrate.wgsl` re-applies `cached_pre_exposure`.
  let inv_pre_exp = select(1.0, u_sc_dir.tuning.x, u_sc_dir.tuning.x > 0.0);
  let sc = sample_lumen_mesh_cards_final_ex(mc_idx, hit_pos, face_wn, inv_pre_exp);
  if (sc.valid) {
    return sc.radiance;
  }
  return max(inst.emissive_metallic.rgb, vec3<f32>(0.0));
}

fn rad_trace_far_field(
  origin: vec3<f32>,
  dir: vec3<f32>,
  tmin: f32,
  tmax: f32,
  occlusion_only: bool,
) -> RayIntersection {
  var rq: ray_query;
  let flags = select(
    RAD_RAY_FLAG_CULL_BACK_FACING | 0x01u,
    RAD_RAY_FLAG_CULL_BACK_FACING | 0x05u,
    occlusion_only,
  );
  rayQueryInitialize(&rq, far_field_tlas, RayDesc(flags, 0x03u, tmin, tmax, origin, dir));
  rayQueryProceed(&rq);
  return rayQueryGetCommittedIntersection(&rq);
}

fn rad_pack_rgb9e5(rgb_in: vec3<f32>) -> u32 {
  let finite_ok = (rgb_in >= vec3<f32>(-1e20)) & (rgb_in <= vec3<f32>(1e20));
  let rgb = clamp(select(vec3<f32>(0.0), rgb_in, finite_ok), vec3<f32>(0.0), vec3<f32>(65408.0));
  let max_c = max(rgb.r, max(rgb.g, rgb.b));
  if (max_c <= 0.0) {
    return 0u;
  }
  var exp_s = clamp(i32(floor(log2(max_c))) + 16, 0, 31);
  var denom = exp2(f32(exp_s - 24));
  if (floor(max_c / denom + 0.5) >= 512.0 && exp_s < 31) {
    exp_s += 1;
    denom *= 2.0;
  }
  let rm = min(u32(floor(rgb.r / denom + 0.5)), 511u);
  let gm = min(u32(floor(rgb.g / denom + 0.5)), 511u);
  let bm = min(u32(floor(rgb.b / denom + 0.5)), 511u);
  return rm | (gm << 9u) | (bm << 18u) | (u32(exp_s) << 27u);
}

fn rad_pack_probe_meta(
  chosen_dx: u32,
  chosen_dy: u32,
  probe_spacing: u32,
  hemi_res: u32,
  frame_idx: u32,
) -> u32 {
  let sp8 = select(0u, 1u, probe_spacing >= 8u);
  let h3 = select(0u, 1u, hemi_res == 3u);
  return 1u |
    ((chosen_dx & 7u) << 1u) |
    ((chosen_dy & 7u) << 4u) |
    (sp8 << 7u) |
    (h3 << 8u) |
    ((frame_idx & 0x7fffffu) << 9u);
}

@compute @workgroup_size(64, 1, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let tid = wid.x;
  if (tid >= arrayLength(&s_card_tiles)) {
    return;
  }
  let probe_spacing = select(4u, 8u, u_sc_dir.rad_params.x >= 8u);
  let probe_shift = select(2u, 3u, probe_spacing >= 8u);
  let probes_per_tile_axis = 8u >> probe_shift;
  let probes_per_tile = probes_per_tile_axis * probes_per_tile_axis;
  let hemi_res = select(4u, 3u, u_sc_dir.rad_params.y == 3u);
  let rays_per_probe = hemi_res * hemi_res;
  let total_rays = probes_per_tile * rays_per_probe;
  if (lidx >= total_rays) {
    return;
  }

  let tile = s_card_tiles[tid];
  let ptx = tile.phys_tile_xy & 0xffffu;
  let pty = tile.phys_tile_xy >> 16u;
  let frame_idx = max(u_sc_dir.params0.x, 1u);
  let probe_atlas_w = max(u_sc_dir.params1.z, 1u) * probes_per_tile_axis;

  let probe_idx = lidx / rays_per_probe;
  let ray_idx = lidx % rays_per_probe;
  let px = select(probe_idx & 1u, 0u, probe_spacing >= 8u);
  let py = select(probe_idx >> 1u, 0u, probe_spacing >= 8u);
  let rx = ray_idx % hemi_res;
  let ry = ray_idx / hemi_res;
  let probe_atlas_idx = (pty * probes_per_tile_axis + py) * probe_atlas_w + (ptx * probes_per_tile_axis + px);
  let ray_atlas_idx = (probe_atlas_idx << 4u) | ray_idx;

  let page = s_card_pages[tile.page_idx];
  let card = s_cards[page.card_meta.x];
  let dims = textureDimensions(t_sc_depth, 0);
  let ltx = tile.page_tile_xy & 0xffffu;
  let lty = tile.page_tile_xy >> 16u;

  // Per-page decorrelated temporal sub-texel jitter matching sc_rad_probe_jitter in direct-common.wgsl.
  let cell_texels = probe_spacing * probe_spacing;
  let cell_mask = cell_texels - 1u;
  let axis_mask = probe_spacing - 1u;
  let j_step = select(5u, 21u, probe_spacing >= 8u);
  let j_seq = ((frame_idx + tile.page_idx) * j_step) & cell_mask;
  var chosen_dx = j_seq & axis_mask;
  var chosen_dy = (j_seq >> probe_shift) & axis_mask;
  var found = false;
  var depth_val = 1.0;
  var phys_coord = vec2<i32>(0, 0);

  for (var attempt = 0u; attempt < cell_texels; attempt = attempt + 1u) {
    let s_idx = (j_seq + attempt) & cell_mask;
    let dx = s_idx & axis_mask;
    let dy = (s_idx >> probe_shift) & axis_mask;
    let lx = (px << probe_shift) + dx;
    let ly = (py << probe_shift) + dy;
    let c = vec2<i32>(i32((ptx << 3u) + lx), i32((pty << 3u) + ly));
    if (c.x < i32(dims.x) && c.y < i32(dims.y)) {
      let d = textureLoad(t_sc_depth, c, 0).r;
      if (d < SC_DEPTH_INVALID) {
        chosen_dx = dx;
        chosen_dy = dy;
        depth_val = d;
        phys_coord = c;
        found = true;
        break;
      }
    }
  }

  if (!found) {
    if (ray_idx == 0u && probe_atlas_idx < arrayLength(&s_rad_probe_meta)) {
      s_rad_probe_meta[probe_atlas_idx] = 0u;
    }
    if (ray_atlas_idx < arrayLength(&s_rad_trace_rad)) {
      s_rad_trace_rad[ray_atlas_idx] = 0u;
    }
    return;
  }

  let lx = (px << probe_shift) + chosen_dx;
  let ly = (py << probe_shift) + chosen_dy;
  let texel_in_page = vec2<f32>(f32((ltx << 3u) + lx), f32((lty << 3u) + ly));
  let raw_n = textureLoad(t_sc_normal, phys_coord, 0).rg;
  let wn = rad_decode_card_normal_world(card, raw_n);
  let wp = rad_reconstruct_world_pos(card, page, texel_in_page, depth_val);

  if (ray_idx == 0u && probe_atlas_idx < arrayLength(&s_rad_probe_meta)) {
    s_rad_probe_meta[probe_atlas_idx] = rad_pack_probe_meta(
      chosen_dx,
      chosen_dy,
      probe_spacing,
      hemi_res,
      frame_idx,
    );
  }

  let ray_dir = rad_hemisphere_dir(wn, rx, ry, hemi_res, frame_idx);
  // UE 5.9.0 LumenRadiosityHardwareRayTracing: small normal bias to clear R16F card depth quantization without punching through 0.15m walls.
  let card_ext = rad_card_local_extent(card);
  let bias = clamp(card_ext.z * 0.002, 0.008, 0.025);
  let ray_origin = wp + wn * bias;
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 32.0);
  let is_far_field_card = ((bitcast<u32>(card.mc_origin_axes.w) >> 25u) & 1u) != 0u;
  let tri_len = arrayLength(&rt_triangles);

  var rad = vec3<f32>(0.0);
  var hit_t = max_dist;
  var got_hit = false;

  if (!is_far_field_card) {
    var hit = rad_trace_near_field(ray_origin, ray_dir, 0.005, max_dist, tri_len);
    let skip_dist = rad_compute_self_intersection_skip(hit, ray_dir, tri_len);
    if (skip_dist > 0.0 && skip_dist < max_dist) {
      hit = rad_trace_near_field(ray_origin, ray_dir, skip_dist, max_dist, tri_len);
    }
    if (hit.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
      got_hit = true;
      let hit_pos = ray_origin + ray_dir * hit.t;
      // UE LumenRadiosityHardwareRayTracing.usf:127: recalculate TraceHitDistance from unbiased probe WorldPosition.
      hit_t = length(hit_pos - wp);
      if (hit.instance_custom_data < arrayLength(&rt_instances)) {
        rad = rad_eval_hit_radiance(
          rt_instances[hit.instance_custom_data],
          hit.primitive_index,
          hit_pos,
          ray_dir,
          hit_t,
          tri_len,
          hit.front_face,
        );
      }
    }
  }

  let ff_enabled = u_lumen.far_field0.x > 0.5;
  if (!got_hit && ff_enabled) {
    let ff_occ_only = u_lumen.far_field0.y > 0.5;
    let ff_max = max(u_lumen.far_field0.z, max_dist);
    let ff_tmin = select(max(u_lumen.far_field0.w, 0.05), 0.05, is_far_field_card);
    if (ff_max > ff_tmin) {
      let ff_hit = rad_trace_far_field(ray_origin, ray_dir, ff_tmin, ff_max, ff_occ_only);
      if (ff_hit.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
        got_hit = true;
        let hit_pos = ray_origin + ray_dir * ff_hit.t;
        hit_t = length(hit_pos - wp);
        if (!ff_occ_only && ff_hit.instance_custom_data < arrayLength(&far_field_rt_instances)) {
          rad = rad_eval_hit_radiance(
            far_field_rt_instances[ff_hit.instance_custom_data],
            ff_hit.primitive_index,
            hit_pos,
            ray_dir,
            hit_t,
            tri_len,
            ff_hit.front_face,
          );
        }
      }
    }
  }

  if (!got_hit) {
    rad = lumen_sample_sky(ray_dir, 1.0, t_sky_env, s_lin, u_lumen);
  }

  // UE 5.9.0 LumenRadiosityHardwareRayTracing.usf:135: MaxRayIntensity scaled by View.OneOverPreExposure.
  let one_over_pre_exp = select(1.0, u_lumen.pre_exposure.y, u_lumen.pre_exposure.y > 0.0);
  let clamped_rad = lumen_clamp_ray_intensity(max(rad, vec3<f32>(0.0)), 40.0 * one_over_pre_exp);
  if (ray_atlas_idx < arrayLength(&s_rad_trace_rad)) {
    s_rad_trace_rad[ray_atlas_idx] = rad_pack_rgb9e5(clamped_rad);
  }
}
