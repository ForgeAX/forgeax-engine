// Pass SC-RAD-1: LumenRadiosityTraceCS (UE 5.8.1 LumenRadiosityHardwareRayTracing).
// 1 workgroup (64 threads = 4 probes x 16 hemisphere rays) per updated 8x8 Radiosity ScCardTile
// (`dispatchIndirect` from indirectArgsB at byte offset 16).
// - Places 2x2 probes per 8x8 tile (`ProbeSpacing = 4`) with temporal 4x4 sub-texel jitter.
// - Writes generation-stamped tile-to-tid map `s_rad_tile_map` for O(1) cross-tile neighbor lookup.
// - Traces 4x4 stratified uniform-hemisphere HWRT rays (`p(w) = 1/(2*PI)`):
//     * On hit: evaluates `sample_lumen_mesh_cards_final` (Direct + Prev-Frame Indirect -> infinite bounce!).
//     * On miss: samples `lumen_sample_sky` (real sky visibility inside every card!).

enable wgpu_ray_query;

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
};

struct ScCardTile {
  page_idx: u32,
  phys_tile_xy: u32,
  page_tile_xy: u32,
  depth_min_max: u32,
};

@group(0) @binding(0) var<uniform> u_sc_dir: ScDirectUniforms;
@group(0) @binding(1) var<uniform> u_lumen: LumenUniforms;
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
@group(0) @binding(15) var<storage, read_write> s_rad_tile_map: array<u32>;
@group(0) @binding(16) var<storage, read_write> s_rad_probe_pos: array<vec4<f32>>;
@group(0) @binding(17) var<storage, read_write> s_rad_probe_nrm: array<vec4<f32>>;
@group(0) @binding(18) var<storage, read_write> s_rad_trace_rad: array<vec4<f32>>;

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

fn rad_hemisphere_dir(wn: vec3<f32>, rx: u32, ry: u32, frame_idx: u32) -> vec3<f32> {
  // R2 quasirandom jitter shared per-frame across probes for coherent 5-tap spatial filtering.
  let f = f32(frame_idx & 63u);
  let jx = fract(0.5 + f * 0.7548776662);
  let jy = fract(0.5 + f * 0.5698402909);
  let u = clamp((f32(rx) + jx) * 0.25, 0.02, 0.999);
  let v = fract((f32(ry) + jy) * 0.25);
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

@compute @workgroup_size(64, 1, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_index) lidx: u32,
) {
  let tid = wid.x;
  if (tid >= arrayLength(&s_card_tiles)) {
    return;
  }
  let tile = s_card_tiles[tid];
  let ptx = tile.phys_tile_xy & 0xffffu;
  let pty = tile.phys_tile_xy >> 16u;
  let frame_idx = max(u_sc_dir.params0.x, 1u);

  if (lidx == 0u) {
    let atlas_tiles = max(u_sc_dir.params1.z, 1u);
    let map_idx = pty * atlas_tiles + ptx;
    if (map_idx < arrayLength(&s_rad_tile_map)) {
      s_rad_tile_map[map_idx] = ((frame_idx & 0x3fffu) << 18u) | (tid & 0x3ffffu);
    }
  }

  let probe_idx = lidx >> 4u; // 0..3 (2x2 probes in this 8x8 tile)
  let ray_idx = lidx & 15u;   // 0..15 (4x4 hemisphere rays per probe)
  let px = probe_idx & 1u;
  let py = probe_idx >> 1u;
  let rx = ray_idx & 3u;
  let ry = ray_idx >> 2u;

  let page = s_card_pages[tile.page_idx];
  let card = s_cards[page.card_meta.x];
  let dims = textureDimensions(t_sc_depth, 0);
  let ltx = tile.page_tile_xy & 0xffffu;
  let lty = tile.page_tile_xy >> 16u;

  // Per-page decorrelated temporal 4x4 sub-texel jitter (matches 033.wgsl exactly).
  let j_seq = ((frame_idx + tile.page_idx) * 5u) & 15u;
  var chosen_dx = j_seq & 3u;
  var chosen_dy = (j_seq >> 2u) & 3u;
  var found = false;
  var depth_val = 1.0;
  var phys_coord = vec2<i32>(0, 0);

  for (var attempt = 0u; attempt < 16u; attempt = attempt + 1u) {
    let s_idx = (j_seq + attempt) & 15u;
    let dx = s_idx & 3u;
    let dy = (s_idx >> 2u) & 3u;
    let lx = (px << 2u) + dx;
    let ly = (py << 2u) + dy;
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

  let probe_slot = tid * 4u + probe_idx;
  let trace_slot = tid * 64u + lidx;
  if (!found) {
    if (ray_idx == 0u && probe_slot < arrayLength(&s_rad_probe_pos)) {
      s_rad_probe_pos[probe_slot] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
      s_rad_probe_nrm[probe_slot] = vec4<f32>(0.0, 1.0, 0.0, 0.0);
    }
    if (trace_slot < arrayLength(&s_rad_trace_rad)) {
      s_rad_trace_rad[trace_slot] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    }
    return;
  }

  let lx = (px << 2u) + chosen_dx;
  let ly = (py << 2u) + chosen_dy;
  let texel_in_page = vec2<f32>(f32((ltx << 3u) + lx), f32((lty << 3u) + ly));
  let raw_n = textureLoad(t_sc_normal, phys_coord, 0).rg;
  let wn = rad_decode_card_normal_world(card, raw_n);
  let wp = rad_reconstruct_world_pos(card, page, texel_in_page, depth_val);

  if (ray_idx == 0u && probe_slot < arrayLength(&s_rad_probe_pos)) {
    s_rad_probe_pos[probe_slot] = vec4<f32>(wp, 1.0);
    s_rad_probe_nrm[probe_slot] = vec4<f32>(wn, f32(lx | (ly << 4u)));
  }

  let ray_dir = rad_hemisphere_dir(wn, rx, ry, frame_idx);
  // UE 5.8.1 LumenRadiosityHardwareRayTracing: small normal bias to clear R16F card depth quantization without punching through 0.15m walls.
  let card_ext = rad_card_local_extent(card);
  let bias = clamp(card_ext.z * 0.002, 0.008, 0.025);
  let ray_origin = wp + wn * bias;
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 32.0);

  var rq: ray_query;
  // RAY_FLAG_FORCE_OPAQUE (0x01): keep backface evaluation in WGSL below (lines 264-276) so
  // single-sided backface blocking and double-sided meshes behave identically across Metal and DX12.
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0x01u, 0x03u, 0.005, max_dist, ray_origin, ray_dir),
  );
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);

  var rad = vec3<f32>(0.0);
  var hit_t = max_dist;
  if (hit.kind != RAY_QUERY_INTERSECTION_TRIANGLE) {
    rad = lumen_sample_sky(ray_dir, 1.0, t_sky_env, s_lin, u_lumen);
  } else {
    let hit_pos = ray_origin + ray_dir * hit.t;
    // UE LumenRadiosityHardwareRayTracing.usf:127: recalculate TraceHitDistance from unbiased probe WorldPosition.
    hit_t = length(hit_pos - wp);
    let inst_idx = hit.instance_custom_data;
    if (inst_idx < arrayLength(&rt_instances)) {
      let inst = rt_instances[inst_idx];
      let tri_off = inst.geom.x;
      let tri_cnt = inst.geom.y;
      let is_double_sided = (inst.geom.z & 1u) != 0u;
      var face_wn = -ray_dir;
      var has_tri = false;
      if (hit.primitive_index < tri_cnt && (tri_off + hit.primitive_index) < arrayLength(&rt_triangles)) {
        let tri = rt_triangles[tri_off + hit.primitive_index];
        face_wn = rad_transform_normal(inst.world, oct_unpack_snorm2x16(tri.w2.y));
        has_tri = true;
      }
      let is_backface = has_tri && dot(face_wn, ray_dir) > 0.0;
      if (!is_backface || is_double_sided) {
        if (is_backface) {
          face_wn = -face_wn;
        }
        let mc_idx = inst.tex_slots.w;
        let sc = sample_lumen_mesh_cards_final(mc_idx, hit_pos, face_wn);
        if (sc.valid) {
          rad = sc.radiance;
        } else {
          rad = max(inst.emissive_metallic.rgb, vec3<f32>(0.0));
        }
      }
    }
  }

  let clamped_rad = lumen_clamp_ray_intensity(max(rad, vec3<f32>(0.0)), 40.0);
  if (trace_slot < arrayLength(&s_rad_trace_rad)) {
    s_rad_trace_rad[trace_slot] = vec4<f32>(clamped_rad, hit_t);
  }
}
