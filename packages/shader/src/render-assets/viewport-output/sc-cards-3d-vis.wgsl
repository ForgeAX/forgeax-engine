// UE 5.8.1-aligned HWRT Surface Cache Cards 3D visualizer (`surface-cache`,
// `surface-cache-albedo`, `surface-cache-normal`, `surface-cache-emissive`,
// `surface-cache-direct`, `surface-cache-indirect`, `surface-cache-card-placement`).
// Traces 1 primary ray per pixel against the scene TLAS to resolve exact `mesh_cards_index`
// (`inst.tex_slots.w`), then samples `sample_lumen_mesh_cards` and renders UE Pink (1,0,1)
// for missing coverage and Yellow (1,1,0) for uncached pages.

enable wgpu_ray_query;
enable wgpu_binding_array;

const SC_VIS_RT_TEX_TABLE_SIZE: u32 = 4096u;
const SC_VIS_RT_MAT_FLAG_ALPHA_MASKED: u32 = 1u << 1u;
const SC_VIS_RT_MAT_FLAG_FLIP_Y_BASE: u32 = 1u << 4u;
const SC_VIS_RT_MAT_FLAG_HAS_ALPHA_TEX: u32 = 1u << 6u;

struct ScVisUniforms {
  inv_vp: mat4x4<f32>,
  // xyz = camera_pos, w = mode (0=surface-cache, 1=albedo, 2=normal, 3=emissive, 4=direct, 5=indirect, 6=card-placement)
  cam_mode: vec4<f32>,
  // x = exposure, y = width, z = height, w = 0
  params: vec4<f32>,
};

struct SceneRtInstance {
  world: mat4x4<f32>,
  prev_world: mat4x4<f32>,
  ids: vec4<u32>,
  flags_meta: vec4<u32>,
  albedo_roughness: vec4<f32>,
  emissive_metallic: vec4<f32>,
  tri_meta: vec4<u32>,
  tex_slots: vec4<u32>, // w = mesh_cards_index
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  subsurface: vec4<f32>,
};

struct SceneRtTriangle {
  uv01: vec4<f32>,
  uv2_pad: vec2<f32>,
  n0_oct: u32,
  n1_oct: u32,
  n2_oct: u32,
  face_n_oct: u32,
  face_t_oct: u32,
  uv_density: f32,
};

__FX_RTPL_SC_COMMON__

@group(0) @binding(0) var<uniform> u_vis: ScVisUniforms;
@group(0) @binding(1) var<uniform> u_sc: GpuSurfaceCacheParams;
@group(0) @binding(2) var tlas: acceleration_structure;
@group(0) @binding(3) var<storage, read> s_rt_instances: array<SceneRtInstance>;
@group(0) @binding(4) var<storage, read> s_rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(5) var<storage, read> s_mesh_cards: array<GpuMeshCards>;
@group(0) @binding(6) var<storage, read> s_cards: array<GpuCardData>;
@group(0) @binding(7) var<storage, read> s_page_table: array<vec2<u32>>;
@group(0) @binding(8) var t_sc_depth: texture_2d<f32>;
@group(0) @binding(9) var t_sc_albedo: texture_2d<f32>;
@group(0) @binding(10) var t_sc_normal: texture_2d<f32>;
@group(0) @binding(11) var t_sc_emissive: texture_2d<f32>;
@group(0) @binding(12) var t_sc_direct: texture_2d<f32>;
@group(0) @binding(13) var t_sc_final: texture_2d<f32>;
@group(0) @binding(14) var t_sc_indirect: texture_2d<f32>;
@group(0) @binding(15) var t_rt_textures: binding_array<texture_2d<f32>, 4096>;
@group(0) @binding(16) var s_rt_rep: sampler;
@group(0) @binding(17) var far_field_tlas: acceleration_structure;
@group(0) @binding(18) var<storage, read> s_far_field_instances: array<SceneRtInstance>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

fn sc_vis_decode_oct(packed: u32) -> vec3<f32> {
  let u = unpack2x16snorm(packed);
  var v = vec3<f32>(u.x, u.y, 1.0 - abs(u.x) - abs(u.y));
  if (v.z < 0.0) {
    let ox = (1.0 - abs(v.y)) * select(-1.0, 1.0, v.x >= 0.0);
    let oy = (1.0 - abs(v.x)) * select(-1.0, 1.0, v.y >= 0.0);
    v.x = ox;
    v.y = oy;
  }
  return normalize(v);
}

fn sc_vis_card_id_color(card_idx: u32) -> vec3<f32> {
  let h = fract(f32(card_idx) * 0.61803398875 + 0.13);
  let k = vec3<f32>(1.0, 2.0 / 3.0, 1.0 / 3.0);
  let p = abs(fract(vec3<f32>(h) + k) * 6.0 - vec3<f32>(3.0));
  let rgb = saturate(p - vec3<f32>(1.0));
  // Keep saturation vivid and value clear (HSV: S=0.72, V=0.88).
  return mix(vec3<f32>(1.0), rgb, 0.72) * 0.88;
}

fn sc_vis_apply_uv_xform(uv: vec2<f32>, inst: SceneRtInstance, flip_y: bool) -> vec2<f32> {
  let m = vec2<f32>(
    inst.uv_xform0.x * uv.x + inst.uv_xform0.z * uv.y + inst.uv_xform1.x,
    inst.uv_xform0.y * uv.x + inst.uv_xform0.w * uv.y + inst.uv_xform1.y,
  );
  return select(m, vec2<f32>(m.x, 1.0 - m.y), flip_y);
}

fn sc_vis_eval_alpha_candidate(
  inst_idx: u32,
  prim_idx: u32,
  bary: vec2<f32>,
  tri_len: u32,
) -> bool {
  if (inst_idx >= arrayLength(&s_rt_instances)) {
    return true;
  }
  let inst = s_rt_instances[inst_idx];
  let mat_flags = inst.tri_meta.z;
  if ((mat_flags & SC_VIS_RT_MAT_FLAG_ALPHA_MASKED) == 0u) {
    return true;
  }
  let tri_off = inst.tri_meta.x;
  let tri_cnt = inst.tri_meta.y;
  var uv = vec2<f32>(0.5, 0.5);
  if (prim_idx < tri_cnt && (tri_off + prim_idx) < tri_len) {
    let tri = s_rt_triangles[tri_off + prim_idx];
    let w0 = 1.0 - bary.x - bary.y;
    uv = tri.uv01.xy * w0 + tri.uv01.zw * bary.x + tri.uv2_pad * bary.y;
  }
  var alpha = 1.0;
  let base_slot = inst.tex_slots.x & 0xffffu;
  if (base_slot < SC_VIS_RT_TEX_TABLE_SIZE) {
    let flip_base = (mat_flags & SC_VIS_RT_MAT_FLAG_FLIP_Y_BASE) != 0u;
    let uv_base = sc_vis_apply_uv_xform(uv, inst, flip_base);
    alpha *= textureSampleLevel(t_rt_textures[base_slot], s_rt_rep, uv_base, 0.0).a;
  }
  if ((mat_flags & SC_VIS_RT_MAT_FLAG_HAS_ALPHA_TEX) != 0u) {
    let alpha_slot = inst.tex_slots.z & 0xffffu;
    if (alpha_slot < SC_VIS_RT_TEX_TABLE_SIZE) {
      let uv_a = sc_vis_apply_uv_xform(uv, inst, ((mat_flags >> 12u) & 1u) != 0u);
      let raw_a = textureSampleLevel(t_rt_textures[alpha_slot], s_rt_rep, uv_a, 0.0);
      let ch = inst.tri_meta.w & 3u;
      let ind_a = select(
        select(raw_a.r, raw_a.g, ch == 1u),
        select(raw_a.b, raw_a.a, ch == 3u),
        ch >= 2u,
      );
      alpha *= ind_a;
    }
  }
  return alpha > inst.uv_xform1.w;
}

fn sc_vis_primary_ray_dir(uv: vec2<f32>) -> vec3<f32> {
  let ndc_near = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, 1.0, 1.0);
  let ndc_far = vec4<f32>(ndc_near.xy, 0.001, 1.0);
  let p_near4 = u_vis.inv_vp * ndc_near;
  let p_far4 = u_vis.inv_vp * ndc_far;
  let p_near = p_near4.xyz / max(abs(p_near4.w), 1e-6);
  let p_far = p_far4.xyz / max(abs(p_far4.w), 1e-6);
  return normalize(p_far - p_near);
}

fn sc_vis_sky_color(ray_dir: vec3<f32>) -> vec4<f32> {
  let t = saturate(ray_dir.y * 0.5 + 0.5);
  return vec4<f32>(mix(vec3<f32>(0.04, 0.05, 0.07), vec3<f32>(0.08, 0.14, 0.24), t), 1.0);
}

fn sc_vis_shade_hit(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_origin: vec3<f32>,
  ray_dir: vec3<f32>,
  hit_t: f32,
) -> vec4<f32> {
  let hit_pos = ray_origin + ray_dir * hit_t;
  let tri_idx = inst.tri_meta.x + prim_idx;
  let tri = s_rt_triangles[tri_idx];
  let local_n = sc_vis_decode_oct(tri.face_n_oct);
  let m0 = inst.world[0].xyz;
  let m1 = inst.world[1].xyz;
  let m2 = inst.world[2].xyz;
  // Cofactor / adjugate normal transform handles non-uniform scale cleanly.
  let c0 = cross(m1, m2);
  let c1 = cross(m2, m0);
  let c2 = cross(m0, m1);
  var wn = normalize(c0 * local_n.x + c1 * local_n.y + c2 * local_n.z);
  if (dot(wn, -ray_dir) < 0.0) {
    wn = -wn;
  }

  let sample = sample_lumen_mesh_cards(
    inst.tex_slots.w,
    hit_pos,
    wn,
  );

  // UE exact missing/uncached diagnostics: Pink (1,0,1) missing coverage, Yellow (1,1,0) uncached.
  if (sample.status == SC_VIS_MISSING) {
    return vec4<f32>(1.0, 0.0, 1.0, 1.0);
  }
  if (sample.status == SC_VIS_UNCACHED) {
    return vec4<f32>(1.0, 1.0, 0.0, 1.0);
  }

  let mode = u32(u_vis.cam_mode.w + 0.5);
  let exp_scale = max(u_vis.params.x, 1e-4);
  // Note: `sample_lumen_mesh_cards` in `lumen/surface-cache/common.wgsl` already undoes
  // `CachedLightingPreExposure` (`* inv_pre_exp`) across emissive, direct_lighting,
  // indirect_lighting, and final_lighting, so modes 0/3/4/5 operate directly on linear luminance.
  if (mode == 1u) {
    return vec4<f32>(sample.albedo, 1.0);
  }
  if (mode == 2u) {
    return vec4<f32>(sample.world_normal * 0.5 + vec3<f32>(0.5), 1.0);
  }
  if (mode == 3u) {
    let em = max(sample.emissive, vec3<f32>(0.0)) * exp_scale;
    return vec4<f32>(em / (vec3<f32>(1.0) + em), 1.0);
  }
  if (mode == 4u) {
    let dir = max(sample.direct_lighting, vec3<f32>(0.0)) * exp_scale;
    return vec4<f32>(dir / (vec3<f32>(1.0) + dir), 1.0);
  }
  if (mode == 5u) {
    let ind = max(sample.indirect_lighting, vec3<f32>(0.0)) * exp_scale;
    return vec4<f32>(ind / (vec3<f32>(1.0) + ind), 1.0);
  }
  if (mode == 6u) {
    // UE r.Lumen.Visualize.CardPlacement: per-Card ID pseudo-color + 8x8 Tile + 1x1 Texel + Card border grid.
    let base_col = sc_vis_card_id_color(sample.best_card_idx);
    let ndotv = saturate(abs(dot(wn, -ray_dir)));
    var col = base_col * (0.45 + 0.55 * ndotv);

    // Subtle 1x1 texel checker + 8x8 tile grid (derivative-faded to prevent moire at distance).
    let tc = sample.best_texel_coord;
    let tc_fw = max(length(fwidth(tc)), 1e-4);
    let texel_fade = saturate(1.0 - smoothstep(0.35, 1.4, tc_fw));
    let checker = ((u32(floor(tc.x)) + u32(floor(tc.y))) & 1u);
    col *= mix(1.0, select(0.92, 1.06, checker == 1u), texel_fade);

    let tile_uv = fract(tc * 0.125);
    let tile_edge = min(min(tile_uv.x, 1.0 - tile_uv.x), min(tile_uv.y, 1.0 - tile_uv.y));
    let tile_fade = saturate(1.0 - smoothstep(1.8, 6.0, tc_fw));
    let tile_line = (1.0 - smoothstep(0.0, max(0.035, tc_fw * 0.10), tile_edge)) * tile_fade;
    col = mix(col, vec3<f32>(0.05, 0.05, 0.07), tile_line * 0.55);

    // Crisp white outline along the physical Card outer boundary.
    let border_uv = min(
      min(sample.best_card_uv.x, 1.0 - sample.best_card_uv.x),
      min(sample.best_card_uv.y, 1.0 - sample.best_card_uv.y),
    );
    let border_px = border_uv * min(sample.best_page_res.x, sample.best_page_res.y);
    let border_line = 1.0 - smoothstep(0.4, max(1.3, tc_fw * 1.1), border_px);
    col = mix(col, vec3<f32>(1.0, 1.0, 1.0), border_line * 0.85);
    return vec4<f32>(col, 1.0);
  }
  // Mode 0 (`surface-cache`): FinalLightingAtlas radiance (Direct + Indirect + Emissive).
  let fin = max(sample.final_lighting, vec3<f32>(0.0)) * exp_scale;
  return vec4<f32>(fin / (vec3<f32>(1.0) + fin), 1.0);
}

// Legacy 15-binding (0..14) entry point retained for standalone tests that omit bindless RT textures
// and Far-Field TLAS; avoids RAY_FLAG_FORCE_OPAQUE by confirming candidate triangles explicitly.
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let ray_dir = sc_vis_primary_ray_dir(in.uv);
  let ray_origin = u_vis.cam_mode.xyz;

  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    tlas,
    RayDesc(0x00u, 0x03u, 0.01, 500.0, ray_origin, ray_dir),
  );
  var steps = 0u;
  while (rayQueryProceed(&rq)) {
    steps += 1u;
    let cand = rayQueryGetCandidateIntersection(&rq);
    if (cand.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
      rayQueryConfirmIntersection(&rq);
    }
    if (steps >= 16u) {
      rayQueryTerminate(&rq);
      break;
    }
  }
  let hit = rayQueryGetCommittedIntersection(&rq);
  if (hit.kind != RAY_QUERY_INTERSECTION_TRIANGLE) {
    return sc_vis_sky_color(ray_dir);
  }
  let inst = s_rt_instances[hit.instance_custom_data];
  return sc_vis_shade_hit(inst, hit.primitive_index, ray_origin, ray_dir, hit.t);
}

// BUG-09 production entry point (bindings 0..18): uses RAY_FLAG_NONE (0x00u) with inline alpha-mask
// AnyHit testing against `t_rt_textures` plus Far-Field TLAS fallback on near-field miss so masked
// foliage renders with true cutouts and distant Far-Field cards remain visible.
@fragment
fn fs_main_masked(in: VsOut) -> @location(0) vec4<f32> {
  let ray_dir = sc_vis_primary_ray_dir(in.uv);
  let ray_origin = u_vis.cam_mode.xyz;
  let tri_len = arrayLength(&s_rt_triangles);

  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    tlas,
    RayDesc(0x00u, 0x03u, 0.01, 500.0, ray_origin, ray_dir),
  );
  var steps = 0u;
  while (rayQueryProceed(&rq)) {
    steps += 1u;
    if (steps > 16u) {
      rayQueryConfirmIntersection(&rq);
      rayQueryTerminate(&rq);
      break;
    }
    let cand = rayQueryGetCandidateIntersection(&rq);
    if (cand.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
      if (sc_vis_eval_alpha_candidate(cand.instance_custom_data, cand.primitive_index, cand.barycentrics, tri_len)) {
        rayQueryConfirmIntersection(&rq);
      }
    }
  }
  let hit = rayQueryGetCommittedIntersection(&rq);
  if (hit.kind == RAY_QUERY_INTERSECTION_TRIANGLE && hit.instance_custom_data < arrayLength(&s_rt_instances)) {
    let inst = s_rt_instances[hit.instance_custom_data];
    return sc_vis_shade_hit(inst, hit.primitive_index, ray_origin, ray_dir, hit.t);
  }

  // Far-Field fallback when near-field TLAS misses.
  var ff_rq: ray_query;
  rayQueryInitialize(
    &ff_rq,
    far_field_tlas,
    RayDesc(0x00u, 0x03u, 0.01, 5000.0, ray_origin, ray_dir),
  );
  var ff_steps = 0u;
  while (rayQueryProceed(&ff_rq)) {
    ff_steps += 1u;
    let cand = rayQueryGetCandidateIntersection(&ff_rq);
    if (cand.kind == RAY_QUERY_INTERSECTION_TRIANGLE) {
      rayQueryConfirmIntersection(&ff_rq);
    }
    if (ff_steps >= 8u) {
      rayQueryTerminate(&ff_rq);
      break;
    }
  }
  let ff_hit = rayQueryGetCommittedIntersection(&ff_rq);
  if (ff_hit.kind == RAY_QUERY_INTERSECTION_TRIANGLE && ff_hit.instance_custom_data < arrayLength(&s_far_field_instances)) {
    let ff_inst = s_far_field_instances[ff_hit.instance_custom_data];
    return sc_vis_shade_hit(ff_inst, ff_hit.primitive_index, ray_origin, ray_dir, ff_hit.t);
  }
  return sc_vis_sky_color(ray_dir);
}
