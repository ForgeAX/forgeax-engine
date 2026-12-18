// UE 5.8.1-aligned HWRT Surface Cache Cards 3D visualizer (`surface-cache`,
// `surface-cache-albedo`, `surface-cache-normal`, `surface-cache-emissive`,
// `surface-cache-direct`, `surface-cache-indirect`, `surface-cache-card-placement`).
// Traces 1 primary ray per pixel against the scene TLAS to resolve exact `mesh_cards_index`
// (`inst.tex_slots.w`), then samples `sample_lumen_mesh_cards` and renders UE Pink (1,0,1)
// for missing coverage and Yellow (1,1,0) for uncached pages.

enable wgpu_ray_query;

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
  let rgb = clamp(p - vec3<f32>(1.0), vec3<f32>(0.0), vec3<f32>(1.0));
  // Keep saturation vivid and value clear (HSV: S=0.72, V=0.88).
  return mix(vec3<f32>(1.0), rgb, 0.72) * 0.88;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let ndc_near = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, 1.0, 1.0);
  let ndc_far = vec4<f32>(ndc_near.xy, 0.001, 1.0);
  let p_near4 = u_vis.inv_vp * ndc_near;
  let p_far4 = u_vis.inv_vp * ndc_far;
  let p_near = p_near4.xyz / max(abs(p_near4.w), 1e-6);
  let p_far = p_far4.xyz / max(abs(p_far4.w), 1e-6);
  let ray_dir = normalize(p_far - p_near);
  let ray_origin = u_vis.cam_mode.xyz;

  var rq: ray_query;
  // RAY_FLAG_FORCE_OPAQUE (0x01u) auto-commits both opaque (mask 0x1) and masked/custom-surface (mask 0x2)
  // BLASes while skipping transparent geometry (mask 0x4), matching Surface Cache coverage.
  rayQueryInitialize(
    &rq,
    tlas,
    RayDesc(0x01u, 0x03u, 0.01, 500.0, ray_origin, ray_dir),
  );
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  if (hit.kind != RAY_QUERY_INTERSECTION_TRIANGLE) {
    // Sky backdrop
    let t = clamp(ray_dir.y * 0.5 + 0.5, 0.0, 1.0);
    return vec4<f32>(mix(vec3<f32>(0.04, 0.05, 0.07), vec3<f32>(0.08, 0.14, 0.24), t), 1.0);
  }

  let inst = s_rt_instances[hit.instance_custom_data];
  let hit_pos = ray_origin + ray_dir * hit.t;
  let tri_idx = inst.tri_meta.x + hit.primitive_index;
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
  if (mode == 1u) {
    return vec4<f32>(sample.albedo, 1.0);
  }
  if (mode == 2u) {
    return vec4<f32>(sample.world_normal * 0.5 + vec3<f32>(0.5), 1.0);
  }
  if (mode == 3u) {
    let em = sample.emissive * exp_scale;
    return vec4<f32>(em / (vec3<f32>(1.0) + em), 1.0);
  }
  if (mode == 4u) {
    let dir = sample.direct_lighting * exp_scale;
    return vec4<f32>(dir / (vec3<f32>(1.0) + dir), 1.0);
  }
  if (mode == 5u) {
    let ind = sample.indirect_lighting * exp_scale;
    return vec4<f32>(ind / (vec3<f32>(1.0) + ind), 1.0);
  }
  if (mode == 6u) {
    // UE r.Lumen.Visualize.CardPlacement: per-Card ID pseudo-color + 8x8 Tile + 1x1 Texel + Card border grid.
    let base_col = sc_vis_card_id_color(sample.best_card_idx);
    let ndotv = clamp(abs(dot(wn, -ray_dir)), 0.0, 1.0);
    var col = base_col * (0.45 + 0.55 * ndotv);

    // Subtle 1x1 texel checker + 8x8 tile grid (derivative-faded to prevent moire at distance).
    let tc = sample.best_texel_coord;
    let tc_fw = max(length(fwidth(tc)), 1e-4);
    let texel_fade = clamp(1.0 - smoothstep(0.35, 1.4, tc_fw), 0.0, 1.0);
    let checker = ((u32(floor(tc.x)) + u32(floor(tc.y))) & 1u);
    col *= mix(1.0, select(0.92, 1.06, checker == 1u), texel_fade);

    let tile_uv = fract(tc * 0.125);
    let tile_edge = min(min(tile_uv.x, 1.0 - tile_uv.x), min(tile_uv.y, 1.0 - tile_uv.y));
    let tile_fade = clamp(1.0 - smoothstep(1.8, 6.0, tc_fw), 0.0, 1.0);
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
  let fin = sample.final_lighting * exp_scale;
  return vec4<f32>(fin / (vec3<f32>(1.0) + fin), 1.0);
}
