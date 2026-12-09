// 3D Toroidal World-Space Radiance Cache Clipmap for native Lumen HWRT (`@forgeax/engine-render-kernel`).
// Provides infinite multi-bounce diffuse/specular radiance with zero CPU SDF baking:
//   - 2 clipmap levels (Level 0: 1.25m spacing, 20x10x20m; Level 1: 3.5m spacing, 56x28x56m)
//   - 16x8x16 probes per level = 4096 probes total, toroidally addressed by world cell coordinates
//   - 8x8 octahedral radiance atlas (2048x128 RGBA16F) + 4-texel L1 SH irradiance atlas (1024x16 RGBA16F)
//   - Budgeted HWRT ray_query update with recursive previous-frame clipmap lookup + HWRT sun shadows.

export const RC_NX = 16;
export const RC_NY = 8;
export const RC_NZ = 16;
export const RC_LEVELS = 2;
export const RC_OCT_RES = 8;
export const RC_ATLAS_PROBES_X = RC_NX * RC_NZ; // 256
export const RC_ATLAS_PROBES_Y = RC_NY * RC_LEVELS; // 16
export const RC_OCT_WIDTH = RC_ATLAS_PROBES_X * RC_OCT_RES; // 2048
export const RC_OCT_HEIGHT = RC_ATLAS_PROBES_Y * RC_OCT_RES; // 128
export const RC_SH_WIDTH = RC_ATLAS_PROBES_X * 4; // 1024 (4 RGBA16F texels per probe: SH0, SHx, SHy, SHz)
export const RC_SH_HEIGHT = RC_ATLAS_PROBES_Y; // 16
export const RC_CELL_SPACING_0 = 1.25;
export const RC_CELL_SPACING_1 = 3.5;

export const LUMEN_FULLSCREEN_VS = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}
`;

export const LUMEN_SHARED_COMMON_WGSL = /* wgsl */ `
const PI: f32 = 3.14159265359;
const RC_NX: i32 = 16;
const RC_NY: i32 = 8;
const RC_NZ: i32 = 16;
const RC_OCT_RES: i32 = 8;

struct SceneRtInstance {
  world: mat4x4<f32>,
  prev_world: mat4x4<f32>,
  ids: vec4<u32>,
  flags: vec4<u32>,
  albedo_roughness: vec4<f32>,
  emissive_metallic: vec4<f32>,
  geom: vec4<u32>,
};

struct LumenUniforms {
  view_proj: mat4x4<f32>,          // 0..64    (jittered curr VP matching GBuffer/HZB)
  inv_view_proj: mat4x4<f32>,      // 64..128  (inv jittered curr VP)
  prev_view_proj: mat4x4<f32>,     // 128..192 (prev unjittered VP)
  inv_view: mat4x4<f32>,           // 192..256
  cam_pos_maxdist: vec4<f32>,      // 256..272: xyz = camPos, w = maxRayDistance
  sun_dir_intensity: vec4<f32>,    // 272..288: xyz = toward-sun dir (normalized), w = intensity
  sun_color_bounce: vec4<f32>,     // 288..304: rgb = sun linear color, w = bounceFill
  sky_color_intensity: vec4<f32>,  // 304..320: rgb = sky linear color, w = sky intensity
  screen_frame: vec4<f32>,         // 320..336: x = renderW, y = renderH, z = frameIdx, w = normalMode
  gi_params: vec4<f32>,            // 336..352: x = giIntensity, y = raysPerProbe, z = modeCode (0=off,1=field,2=probe), w = temporalAlpha
  refl_params: vec4<f32>,          // 352..368: x = reflIntensity, y = maxRoughness, z = reflEnabled, w = historyValid
  probe_grid: vec4<f32>,           // 368..384: x = probeGridW, y = probeGridH, z = hwrtEnabled, w = aoRadius
  rc_origin0: vec4<f32>,           // 384..400: xyz = level0 origin cell (f32), w = level0 cellSpacing
  rc_origin1: vec4<f32>,           // 400..416: xyz = level1 origin cell (f32), w = level1 cellSpacing
  rc_prev_origin0: vec4<f32>,      // 416..432: xyz = prev level0 origin cell, w = rcHistoryValid
  rc_prev_origin1: vec4<f32>,      // 432..448: xyz = prev level1 origin cell, w = aoIntensity
  prev_cam_pos: vec4<f32>,         // 448..464: xyz = previous frame camera position, w = unused
  clip_to_prev_clip: mat4x4<f32>,  // 464..528: unjittered prevUnjitVP * inv(currUnjitVP) (UE View.ClipToPrevClip)
};

fn lumen_ign(p: vec2<f32>, frame: f32) -> f32 {
  let q = p + vec2<f32>(frame * 5.588238, frame * 3.141593);
  return fract(52.9829189 * fract(dot(q, vec2<f32>(0.06711056, 0.00583715))));
}

// Jarzynski & Olano PCG3D (matches UE5 Random.ush Rand3DPCG) + R2 temporal sequence:
// spatially decorrelates adjacent 8x8 octahedral probes without strided-IGN diagonal Moire.
fn lumen_pcg3d(v_in: vec3<u32>) -> vec3<u32> {
  var v = v_in * 1664525u + vec3<u32>(1013904223u);
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v ^= v >> vec3<u32>(16u);
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

// UE 5.8.1 LumenScreenProbeCommon.ush:67-76 GetScreenTileJitter(StateFrameIndexMod8):
// Exact period-8 Hammersley16 jitter inside each 16x16 Screen Probe tile so all 8 strata integrate
// cleanly within MaxFramesAccumulated=10 without 64-frame low-frequency breathing.
fn lumen_hammersley8(idx: u32) -> vec2<f32> {
  let i = idx & 7u;
  let r = ((i & 1u) << 2u) | (i & 2u) | ((i & 4u) >> 2u);
  return vec2<f32>(f32(i) * 0.125, f32(r) * 0.125);
}

fn lumen_screen_tile_jitter(frame_u: u32) -> vec2<i32> {
  let h = lumen_hammersley8(frame_u & 7u);
  return clamp(vec2<i32>(floor(h * 16.0)), vec2<i32>(0), vec2<i32>(15));
}

// UE 5.8.1 LumenScreenProbeTracingCommon.ush:8-22: period-8 per-tile decorrelated ray jitter
// (PCG3D spatial hash + Hammersley-8 temporal cycle matching MaxRayDirections=8).
fn lumen_probe_jitter(probe_coord: vec2<i32>, oct_cell: vec2<u32>, frame_u: u32) -> vec2<f32> {
  let seed = vec3<u32>(
    bitcast<u32>(probe_coord.x),
    bitcast<u32>(probe_coord.y),
    oct_cell.x | (oct_cell.y << 4u),
  );
  let h = lumen_pcg3d(seed);
  let base = vec2<f32>(h.xy & vec2<u32>(0xffffu)) * (1.0 / 65536.0);
  // Sub-stratum R2 sequence explores 8x more directions across 64 frames while staying inside each Hammersley-8 cell.
  let sub = fract(vec2<f32>(0.7548776662, 0.5698402909) * f32((frame_u >> 3u) & 7u)) * 0.125;
  return fract(base + lumen_hammersley8(frame_u & 7u) + sub);
}

// Spatially decorrelated 3D PCG + R3 plastic low-discrepancy sequence for GGX VNDF & HZB jitter.
// Eliminates shared 1D linear IGN wavevector stripes across planar glossy surfaces.
fn lumen_refl_sample_3d(px: vec2<i32>, frame_u: u32) -> vec3<f32> {
  let h = lumen_pcg3d(vec3<u32>(bitcast<u32>(px.x), bitcast<u32>(px.y), 0x9e3779b9u));
  let base = vec3<f32>(h & vec3<u32>(0xffffu)) * (1.0 / 65536.0);
  let r3 = vec3<f32>(0.8191725134, 0.6710436067, 0.5497004779) * f32(frame_u & 63u);
  return fract(base + r3);
}

// UE 5.8.1 LumenScreenProbeFiltering.usf:80-85: hue-preserving MaxRayIntensity firefly clamp.
fn lumen_clamp_ray_intensity(rad: vec3<f32>, max_int: f32) -> vec3<f32> {
  let c = max(rad, vec3<f32>(0.0));
  let m = max(c.r, max(c.g, c.b));
  return select(c, c * (max_int / max(m, 1e-5)), m > max_int);
}

fn lumen_decode_normal(raw_n: vec3<f32>, n_mode: u32, inv_view: mat4x4<f32>) -> vec3<f32> {
  var wn = raw_n;
  if (n_mode == 0u) {
    wn = (inv_view * vec4<f32>(raw_n, 0.0)).xyz;
  } else if (n_mode == 1u) {
    wn = (inv_view * vec4<f32>(raw_n * 2.0 - vec3<f32>(1.0), 0.0)).xyz;
  }
  let l = length(wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn / l, l > 1e-4);
}

fn lumen_reconstruct_world(uv: vec2<f32>, depth: f32, inv_vp: mat4x4<f32>) -> vec3<f32> {
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp_h = inv_vp * ndc;
  return wp_h.xyz / max(abs(wp_h.w), 1e-5) * select(-1.0, 1.0, wp_h.w >= 0.0);
}

fn lumen_onb(n: vec3<f32>) -> mat3x3<f32> {
  let up = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), abs(n.y) < 0.99);
  let t = normalize(cross(up, n));
  let b = cross(n, t);
  return mat3x3<f32>(t, b, n);
}

fn oct_decode(e_in: vec2<f32>) -> vec3<f32> {
  var v = vec3<f32>(e_in.x, e_in.y, 1.0 - abs(e_in.x) - abs(e_in.y));
  if (v.z < 0.0) {
    let ox = (1.0 - abs(v.y)) * select(-1.0, 1.0, v.x >= 0.0);
    let oy = (1.0 - abs(v.x)) * select(-1.0, 1.0, v.y >= 0.0);
    v.x = ox;
    v.y = oy;
  }
  return normalize(v);
}

fn oct_encode(n_in: vec3<f32>) -> vec2<f32> {
  let inv_l1 = 1.0 / max(abs(n_in.x) + abs(n_in.y) + abs(n_in.z), 1e-6);
  let n = n_in * inv_l1;
  var e = n.xy;
  if (n.z < 0.0) {
    e = vec2<f32>(
      (1.0 - abs(n.y)) * select(-1.0, 1.0, n.x >= 0.0),
      (1.0 - abs(n.x)) * select(-1.0, 1.0, n.y >= 0.0),
    );
  }
  return e;
}

// Non-linear Geomerics L1 SH reconstruction: exact white-furnace = 1.0, zero negative ringing!
fn eval_sh1_channel(sh0: f32, sh1: vec3<f32>, n: vec3<f32>) -> f32 {
  if (sh0 <= 1e-5) {
    return 0.0;
  }
  let r1_len = length(sh1);
  let r = clamp(r1_len / max(sh0, 1e-5), 0.0, 1.0);
  let q = clamp(0.5 * (1.0 + dot(sh1 / max(r1_len, 1e-5), n)), 0.0, 1.0);
  let p = 1.0 + 2.0 * r;
  let a = (1.0 - r) / max(1.0 + r, 1e-4);
  return max(sh0 * (a + (1.0 - a) * (p + 1.0) * pow(q, p)), 0.0);
}

fn eval_sh1_rgb(sh0: vec3<f32>, shx: vec3<f32>, shy: vec3<f32>, shz: vec3<f32>, n: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    eval_sh1_channel(sh0.r, vec3<f32>(shx.r, shy.r, shz.r), n),
    eval_sh1_channel(sh0.g, vec3<f32>(shx.g, shy.g, shz.g), n),
    eval_sh1_channel(sh0.b, vec3<f32>(shx.b, shy.b, shz.b), n),
  );
}

fn lumen_luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

fn lumen_sky_radiance(dir: vec3<f32>, sky_col: vec3<f32>, sky_int: f32, sun_dir: vec3<f32>, sun_col: vec3<f32>) -> vec3<f32> {
  if (sky_int <= 1e-4) {
    return vec3<f32>(0.0);
  }
  let sky_luma = max(max(sky_col.r, sky_col.g), sky_col.b);
  if (sky_luma <= 1e-4) {
    return vec3<f32>(0.0);
  }
  // Match Direct-RHI constant sky environment without artificial cold-blue zenith skew.
  var sky = sky_col * sky_int;
  let _unused_sun = dot(dir, sun_dir) * sun_col.r * 0.0;
  sky += vec3<f32>(_unused_sun);
  if (dir.y < 0.0) {
    let ground_t = clamp(-dir.y * 4.0, 0.0, 1.0);
    sky = mix(sky, sky_col * vec3<f32>(0.18, 0.16, 0.13) * sky_int, ground_t);
  }
  return max(sky, vec3<f32>(0.0));
}

fn rc_slot_xy(wc: vec3<i32>, level: i32) -> vec2<i32> {
  let tx = wc.x & 15;
  let ty = wc.y & 7;
  let tz = wc.z & 15;
  return vec2<i32>(tx + tz * RC_NX, ty + level * RC_NY);
}

fn rc_oct_wrap(c: vec2<i32>) -> vec2<i32> {
  var p = c;
  if (p.x < 0) {
    p.x = 0;
    p.y = (RC_OCT_RES - 1) - clamp(p.y, 0, RC_OCT_RES - 1);
  } else if (p.x >= RC_OCT_RES) {
    p.x = RC_OCT_RES - 1;
    p.y = (RC_OCT_RES - 1) - clamp(p.y, 0, RC_OCT_RES - 1);
  }
  if (p.y < 0) {
    p.y = 0;
    p.x = (RC_OCT_RES - 1) - clamp(p.x, 0, RC_OCT_RES - 1);
  } else if (p.y >= RC_OCT_RES) {
    p.y = RC_OCT_RES - 1;
    p.x = (RC_OCT_RES - 1) - clamp(p.x, 0, RC_OCT_RES - 1);
  }
  return p;
}

// UE5 / DDGI directional probe visibility test using the hit distance already stored in t_rc_oct.a.
// Rejects probes separated from wp by a wall, roof, floor slab, pillar, or curtain without extra rays.
fn sample_rc_probe_visibility(
  t_rc_oct: texture_2d<f32>,
  slot: vec2<i32>,
  probe_pos: vec3<f32>,
  wp: vec3<f32>,
  spacing: f32,
  rc_max_dist: f32,
) -> f32 {
  let from_probe = wp - probe_pos;
  let dist = length(from_probe);
  if (dist <= 0.05) {
    return 1.0;
  }
  let dir_fp = from_probe / dist;
  let oct_f = (oct_encode(dir_fp) * 0.5 + vec2<f32>(0.5)) * f32(RC_OCT_RES) - vec2<f32>(0.5);
  let obase = vec2<i32>(floor(oct_f));
  let ofrac = clamp(fract(oct_f), vec2<f32>(0.0), vec2<f32>(1.0));
  let slot_base = slot * RC_OCT_RES;
  var mean_d = 0.0;
  var mean_d2 = 0.0;
  var valid_w = 0.0;
  for (var oy = 0; oy <= 1; oy = oy + 1) {
    let wy = select(1.0 - ofrac.y, ofrac.y, oy == 1);
    for (var ox = 0; ox <= 1; ox = ox + 1) {
      let wx = select(1.0 - ofrac.x, ofrac.x, ox == 1);
      let w = wx * wy;
      let oc = rc_oct_wrap(obase + vec2<i32>(ox, oy));
      let s_a = textureLoad(t_rc_oct, slot_base + oc, 0).a;
      if (s_a > 0.0005) {
        let hit_d = s_a * rc_max_dist;
        mean_d += hit_d * w;
        mean_d2 += (hit_d * hit_d) * w;
        valid_w += w;
      }
    }
  }
  // Software Chebyshev visibility fallback (zero non-physical vis_floor so occluded cross-wall probes return 0.0).
  if (valid_w <= 0.05) {
    return 0.0;
  }
  mean_d = mean_d / valid_w;
  mean_d2 = mean_d2 / valid_w;
  let chord_bias = 0.08 * spacing;
  if (dist - chord_bias <= mean_d) {
    return valid_w;
  }
  let min_var = (0.06 * spacing) * (0.06 * spacing);
  let variance = max(mean_d2 - mean_d * mean_d, min_var);
  let diff = (dist - chord_bias) - mean_d;
  let cheb = variance / (variance + diff * diff);
  return valid_w * clamp(cheb * cheb * cheb, 0.0, 1.0);
}

fn sample_rc_backface_weight(to_probe: vec3<f32>, wn: vec3<f32>, spacing: f32) -> f32 {
  return smoothstep(0.0, 0.25 * spacing, dot(to_probe, wn));
}
`;

// Exact HWRT segment line-of-sight World Radiance Cache sampling (shared by RC_UPDATE, SP_GATHER,
// GI_RESOLVE, and REFL_TRACE_V2). Eliminates thin-wall (0.15m / 0.25m / 0.30m) Chebyshev blind
// zones and vis_floor normalization leaks without introducing Voronoi black pockets.
export const LUMEN_RC_HWRT_SAMPLING_WGSL = /* wgsl */ `
fn trace_hwrt_segment_los(origin: vec3<f32>, dest_pos: vec3<f32>) -> f32 {
  let seg = dest_pos - origin;
  let seg_len = length(seg);
  if (seg_len <= 0.016) {
    return 1.0;
  }
  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0x05u, 0xffu, 0.003, max(0.004, seg_len - 0.012), origin, seg / seg_len),
  );
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  return select(1.0, 0.0, hit.kind != RAY_QUERY_INTERSECTION_NONE);
}

fn eval_rc_oct_hemisphere(t_rc_oct: texture_2d<f32>, slot: vec2<i32>, eval_n: vec3<f32>) -> vec3<f32> {
  let base = slot * RC_OCT_RES;
  var irr_sum = vec3<f32>(0.0);
  var nd_sum = 0.0;
  for (var oy = 0; oy < RC_OCT_RES; oy = oy + 1) {
    for (var ox = 0; ox < RC_OCT_RES; ox = ox + 1) {
      let s = textureLoad(t_rc_oct, base + vec2<i32>(ox, oy), 0);
      if (s.a <= 0.0005) {
        continue;
      }
      let e = ((vec2<f32>(f32(ox), f32(oy)) + vec2<f32>(0.5)) / f32(RC_OCT_RES)) * 2.0 - vec2<f32>(1.0);
      let d = oct_decode(e);
      let nd = max(dot(d, eval_n), 0.0);
      if (nd <= 0.001) {
        continue;
      }
      irr_sum += s.rgb * nd;
      nd_sum += nd;
    }
  }
  return select(vec3<f32>(0.0), irr_sum / nd_sum, nd_sum > 1e-4);
}

fn sample_rc_sh_level(
  t_rc_sh: texture_2d<f32>,
  t_rc_oct: texture_2d<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  origin_cell: vec3<i32>,
  spacing: f32,
  level: i32,
  max_ray_dist: f32,
  hwrt_on: bool,
) -> vec4<f32> {
  let cell_wp = wp + wn * min(0.05 * spacing, 0.06);
  let f = cell_wp / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  if (
    f.x < 0.0 || f.x > f32(RC_NX - 1) ||
    f.y < 0.0 || f.y > f32(RC_NY - 1) ||
    f.z < 0.0 || f.z > f32(RC_NZ - 1)
  ) {
    return vec4<f32>(0.0);
  }
  let rc_max_dist = max(max_ray_dist, spacing * 18.0);
  let base = vec3<i32>(floor(f));
  let frac = fract(f);
  let los_origin = wp + wn * 0.012;
  var irr_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    let wz = select(1.0 - frac.z, frac.z, dz == 1);
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - frac.x, frac.x, dx == 1);
        let trilin = wx * wy * wz;
        if (trilin <= 1e-5) {
          continue;
        }
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(RC_NX - 1, RC_NY - 1, RC_NZ - 1));
        let wc = origin_cell + lc;
        let slot = rc_slot_xy(wc, level);
        let p0 = textureLoad(t_rc_sh, vec2<i32>(slot.x * 4 + 0, slot.y), 0);
        if (p0.a <= 0.02) {
          continue;
        }
        let probe_pos = (vec3<f32>(wc) + vec3<f32>(0.5)) * spacing;
        let to_probe = probe_pos - wp;
        let dist = length(to_probe);
        var back_w = 0.0;
        if (hwrt_on) {
          let dir_cos = dot(to_probe / max(dist, 1e-4), wn);
          let wrap_w = clamp((dir_cos + 0.65) / 1.65, 0.0, 1.0);
          back_w = wrap_w * wrap_w + 0.02;
        } else {
          back_w = sample_rc_backface_weight(to_probe, wn, spacing);
        }
        if (back_w <= 1e-4) {
          continue;
        }
        var vis_w = 0.0;
        if (hwrt_on) {
          vis_w = trace_hwrt_segment_los(los_origin, probe_pos);
        } else {
          vis_w = sample_rc_probe_visibility(t_rc_oct, slot, probe_pos, wp + wn * 0.03, spacing, rc_max_dist);
        }
        if (vis_w <= 1e-4) {
          continue;
        }
        let w = trilin * p0.a * back_w * vis_w;
        if (w <= 1e-7) {
          continue;
        }
        let px = textureLoad(t_rc_sh, vec2<i32>(slot.x * 4 + 1, slot.y), 0);
        let py = textureLoad(t_rc_sh, vec2<i32>(slot.x * 4 + 2, slot.y), 0);
        let pz = textureLoad(t_rc_sh, vec2<i32>(slot.x * 4 + 3, slot.y), 0);
        irr_sum += eval_sh1_rgb(p0.rgb, px.rgb, py.rgb, pz.rgb, wn) * w;
        w_sum += w;
      }
    }
  }
  if (w_sum <= 1e-6) {
    return vec4<f32>(0.0);
  }
  let edge_x = min(f.x, f32(RC_NX - 1) - f.x);
  let edge_y = min(f.y, f32(RC_NY - 1) - f.y);
  let edge_z = min(f.z, f32(RC_NZ - 1) - f.z);
  let edge_fade = clamp(min(edge_x, min(edge_y, edge_z)) / 1.5, 0.0, 1.0);
  let cascade_cov = clamp(w_sum * 4.0, 0.05, 1.0) * edge_fade;
  return vec4<f32>(irr_sum / w_sum, cascade_cov);
}

fn sample_rc_sh(
  t_rc_sh: texture_2d<f32>,
  t_rc_oct: texture_2d<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  u: LumenUniforms,
) -> vec4<f32> {
  if (u.rc_prev_origin0.w < 0.5) {
    return vec4<f32>(0.0);
  }
  let hwrt_on = u.probe_grid.z > 0.5;
  let max_ray_dist = max(u.cam_pos_maxdist.w, 12.0);
  let o0 = vec3<i32>(round(u.rc_origin0.xyz));
  let s0 = sample_rc_sh_level(t_rc_sh, t_rc_oct, wp, wn, o0, u.rc_origin0.w, 0, max_ray_dist, hwrt_on);
  if (s0.a > 0.92) {
    return s0;
  }
  let o1 = vec3<i32>(round(u.rc_origin1.xyz));
  let s1 = sample_rc_sh_level(t_rc_sh, t_rc_oct, wp, wn, o1, u.rc_origin1.w, 1, max_ray_dist, hwrt_on);
  if (s0.a > 0.005 && s1.a > 0.005) {
    let t = smoothstep(0.0, 0.92, s0.a);
    return vec4<f32>(mix(s1.rgb, s0.rgb, t), max(s0.a, s1.a));
  }
  return select(s0, s1, s1.a > s0.a);
}

fn sample_rc_irradiance_field_level(
  t_rc_sh: texture_2d<f32>,
  t_rc_oct: texture_2d<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  eval_n: vec3<f32>,
  origin_cell: vec3<i32>,
  spacing: f32,
  level: i32,
  max_ray_dist: f32,
  hwrt_on: bool,
) -> vec4<f32> {
  let cell_wp = wp + wn * min(0.05 * spacing, 0.06);
  let f = cell_wp / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  if (
    f.x < 0.0 || f.x > f32(RC_NX - 1) ||
    f.y < 0.0 || f.y > f32(RC_NY - 1) ||
    f.z < 0.0 || f.z > f32(RC_NZ - 1)
  ) {
    return vec4<f32>(0.0);
  }
  let rc_max_dist = max(max_ray_dist, spacing * 18.0);
  let base = vec3<i32>(floor(f));
  let frac = fract(f);
  let los_origin = wp + wn * 0.012;
  var irr_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    let wz = select(1.0 - frac.z, frac.z, dz == 1);
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - frac.x, frac.x, dx == 1);
        let trilin = wx * wy * wz;
        if (trilin <= 1e-6) {
          continue;
        }
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(RC_NX - 1, RC_NY - 1, RC_NZ - 1));
        let wc = origin_cell + lc;
        let slot = rc_slot_xy(wc, level);
        let p0 = textureLoad(t_rc_sh, vec2<i32>(slot.x * 4 + 0, slot.y), 0);
        if (p0.a <= 0.02) {
          continue;
        }
        let probe_pos = (vec3<f32>(wc) + vec3<f32>(0.5)) * spacing;
        let to_probe = probe_pos - wp;
        let dist = length(to_probe);
        var back_w = 0.0;
        if (hwrt_on) {
          let dir_cos = dot(to_probe / max(dist, 1e-4), wn);
          let wrap_w = clamp((dir_cos + 0.65) / 1.65, 0.0, 1.0);
          back_w = wrap_w * wrap_w + 0.02;
        } else {
          back_w = sample_rc_backface_weight(to_probe, wn, spacing);
        }
        if (back_w <= 1e-4) {
          continue;
        }
        var vis_w = 0.0;
        if (hwrt_on) {
          vis_w = trace_hwrt_segment_los(los_origin, probe_pos);
        } else {
          vis_w = sample_rc_probe_visibility(t_rc_oct, slot, probe_pos, wp + wn * 0.03, spacing, rc_max_dist);
        }
        if (vis_w <= 1e-4) {
          continue;
        }
        let w = trilin * p0.a * back_w * vis_w;
        irr_sum += eval_rc_oct_hemisphere(t_rc_oct, slot, eval_n) * w;
        w_sum += w;
      }
    }
  }
  // Smooth C1 distance-faded neighbor rescue when local 2x2x2 probes are occluded by interior columns/beams
  let rescue_fade = 1.0 - smoothstep(0.01, 0.14, w_sum);
  if (hwrt_on && rescue_fade > 1e-3) {
    let center_lc = clamp(vec3<i32>(floor(f + vec3<f32>(0.5))), vec3<i32>(0), vec3<i32>(RC_NX - 1, RC_NY - 1, RC_NZ - 1));
    let offsets = array<vec3<i32>, 6>(
      vec3<i32>(-1, 0, 0), vec3<i32>(1, 0, 0),
      vec3<i32>(0, -1, 0), vec3<i32>(0, 1, 0),
      vec3<i32>(0, 0, -1), vec3<i32>(0, 0, 1),
    );
    let max_r = spacing * 1.65;
    for (var k = 0; k < 6; k = k + 1) {
      let lc = clamp(center_lc + offsets[k], vec3<i32>(0), vec3<i32>(RC_NX - 1, RC_NY - 1, RC_NZ - 1));
      let wc = origin_cell + lc;
      let slot = rc_slot_xy(wc, level);
      let p0 = textureLoad(t_rc_sh, vec2<i32>(slot.x * 4 + 0, slot.y), 0);
      if (p0.a <= 0.02) {
        continue;
      }
      let probe_pos = (vec3<f32>(wc) + vec3<f32>(0.5)) * spacing;
      let to_probe = probe_pos - wp;
      let dist = max(length(to_probe), 1e-4);
      let radial_w = clamp(1.0 - dist / max_r, 0.0, 1.0);
      if (radial_w <= 1e-4) {
        continue;
      }
      let wrap_w = clamp((dot(to_probe / dist, wn) + 0.65) / 1.65, 0.0, 1.0);
      let vis_w = trace_hwrt_segment_los(los_origin, probe_pos);
      if (vis_w <= 1e-4) {
        continue;
      }
      let w = 0.12 * rescue_fade * (radial_w * radial_w) * p0.a * (wrap_w * wrap_w + 0.02) * vis_w;
      irr_sum += eval_rc_oct_hemisphere(t_rc_oct, slot, eval_n) * w;
      w_sum += w;
    }
  }
  if (w_sum <= 1e-6) {
    return vec4<f32>(0.0);
  }
  let edge_x = min(f.x, f32(RC_NX - 1) - f.x);
  let edge_y = min(f.y, f32(RC_NY - 1) - f.y);
  let edge_z = min(f.z, f32(RC_NZ - 1) - f.z);
  let edge_fade = clamp(min(edge_x, min(edge_y, edge_z)) / 1.5, 0.0, 1.0);
  let cascade_cov = smoothstep(0.0, 0.015, w_sum) * edge_fade;
  return vec4<f32>(irr_sum / w_sum, cascade_cov);
}

fn sample_rc_irradiance_field(
  t_rc_sh: texture_2d<f32>,
  t_rc_oct: texture_2d<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  eval_n: vec3<f32>,
  u: LumenUniforms,
) -> vec4<f32> {
  if (u.rc_prev_origin0.w < 0.5) {
    return vec4<f32>(0.0);
  }
  let hwrt_on = u.probe_grid.z > 0.5;
  let max_ray_dist = max(u.cam_pos_maxdist.w, 12.0);
  let o0 = vec3<i32>(round(u.rc_origin0.xyz));
  let s0 = sample_rc_irradiance_field_level(t_rc_sh, t_rc_oct, wp, wn, eval_n, o0, u.rc_origin0.w, 0, max_ray_dist, hwrt_on);
  // Short-circuit Cascade-1's 8 segment-LOS rayQueries whenever Cascade-0 non-edge interior coverage is full.
  if (s0.a >= 0.999) {
    return s0;
  }
  let o1 = vec3<i32>(round(u.rc_origin1.xyz));
  let s1 = sample_rc_irradiance_field_level(t_rc_sh, t_rc_oct, wp, wn, eval_n, o1, u.rc_origin1.w, 1, max_ray_dist, hwrt_on);
  if (s0.a > 0.005 && s1.a > 0.005) {
    let t = smoothstep(0.0, 0.999, s0.a);
    return vec4<f32>(mix(s1.rgb, s0.rgb, t), max(s0.a, s1.a));
  }
  return select(s0, s1, s1.a > s0.a);
}

fn sample_rc_oct_dir_level(
  t_rc_sh: texture_2d<f32>,
  t_rc_oct: texture_2d<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  oct_px: vec2<i32>,
  origin_cell: vec3<i32>,
  spacing: f32,
  level: i32,
  max_ray_dist: f32,
  hwrt_on: bool,
) -> vec4<f32> {
  let cell_wp = wp + wn * min(0.05 * spacing, 0.06);
  let f = cell_wp / spacing - vec3<f32>(origin_cell) - vec3<f32>(0.5);
  if (
    f.x < 0.0 || f.x > f32(RC_NX - 1) ||
    f.y < 0.0 || f.y > f32(RC_NY - 1) ||
    f.z < 0.0 || f.z > f32(RC_NZ - 1)
  ) {
    return vec4<f32>(0.0);
  }
  let rc_max_dist = max(max_ray_dist, spacing * 18.0);
  let base = vec3<i32>(floor(f));
  let frac = fract(f);
  let los_origin = wp + wn * 0.012;
  var rad_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  for (var dz = 0; dz <= 1; dz = dz + 1) {
    let wz = select(1.0 - frac.z, frac.z, dz == 1);
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - frac.x, frac.x, dx == 1);
        if (wx * wy * wz <= 1e-5) {
          continue;
        }
        let lc = clamp(base + vec3<i32>(dx, dy, dz), vec3<i32>(0), vec3<i32>(RC_NX - 1, RC_NY - 1, RC_NZ - 1));
        let wc = origin_cell + lc;
        let slot = rc_slot_xy(wc, level);
        let p0 = textureLoad(t_rc_sh, vec2<i32>(slot.x * 4 + 0, slot.y), 0);
        if (p0.a <= 0.02) {
          continue;
        }
        let probe_pos = (vec3<f32>(wc) + vec3<f32>(0.5)) * spacing;
        let to_probe = probe_pos - wp;
        let dist = max(length(to_probe), 1e-4);
        var back_w = 0.0;
        if (hwrt_on) {
          let wrap_w = clamp((dot(to_probe / dist, wn) + 0.65) / 1.65, 0.0, 1.0);
          back_w = wrap_w * wrap_w + 0.02;
        } else {
          back_w = sample_rc_backface_weight(to_probe, wn, spacing);
        }
        if (back_w <= 1e-4) {
          continue;
        }
        var vis_w = 0.0;
        if (hwrt_on) {
          vis_w = trace_hwrt_segment_los(los_origin, probe_pos);
        } else {
          vis_w = sample_rc_probe_visibility(t_rc_oct, slot, probe_pos, wp + wn * 0.03, spacing, rc_max_dist);
        }
        if (vis_w <= 1e-4) {
          continue;
        }
        let val = textureLoad(t_rc_oct, slot * RC_OCT_RES + oct_px, 0);
        if (val.a <= 0.0005) {
          continue;
        }
        let w = max(wx * wy * wz, 0.005) * p0.a * back_w * vis_w;
        if (w <= 1e-5) {
          continue;
        }
        rad_sum += val.rgb * w;
        w_sum += w;
      }
    }
  }
  if (w_sum <= 1e-5) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(rad_sum / w_sum, clamp(w_sum, 0.0, 1.0));
}

fn sample_rc_oct_dir(
  t_rc_sh: texture_2d<f32>,
  t_rc_oct: texture_2d<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  rd: vec3<f32>,
  u: LumenUniforms,
) -> vec4<f32> {
  if (u.rc_prev_origin0.w < 0.5) {
    return vec4<f32>(0.0);
  }
  let hwrt_on = u.probe_grid.z > 0.5;
  let oct_uv = oct_encode(normalize(rd)) * 0.5 + vec2<f32>(0.5);
  let oct_px = clamp(vec2<i32>(oct_uv * f32(RC_OCT_RES)), vec2<i32>(0), vec2<i32>(RC_OCT_RES - 1));
  let max_ray_dist = max(u.cam_pos_maxdist.w, 12.0);
  let o0 = vec3<i32>(round(u.rc_origin0.xyz));
  let s0 = sample_rc_oct_dir_level(t_rc_sh, t_rc_oct, wp, wn, oct_px, o0, u.rc_origin0.w, 0, max_ray_dist, hwrt_on);
  if (s0.a > 0.15) {
    return s0;
  }
  let o1 = vec3<i32>(round(u.rc_origin1.xyz));
  let s1 = sample_rc_oct_dir_level(t_rc_sh, t_rc_oct, wp, wn, oct_px, o1, u.rc_origin1.w, 1, max_ray_dist, hwrt_on);
  return select(s0, s1, s1.a > s0.a);
}
`;

export const LUMEN_RT_HELPERS_WGSL = /* wgsl */ `
${LUMEN_RC_HWRT_SAMPLING_WGSL}

// Rust scene_accel::extract_material_rt_surface already multiplies baseColorFactor by any bound
// baseColorTexture average linear RGB, so untextured bright plaster preserves smooth, monotonic
// multi-bounce reflectance up to white-furnace limits without a >0.90 step cliff.
fn rt_effective_albedo(raw_albedo: vec3<f32>) -> vec3<f32> {
  return clamp(raw_albedo, vec3<f32>(0.0), vec3<f32>(0.96));
}

// Returns vec4(world_normal, is_invalid_backface). Single-sided opaque geometry returns w=1.0 on
// backface hits (matching UE5 Lumen & Direct-RHI worldHitBackface -> zero radiance) so probes
// inside thick walls/pillars never leak sunlit radiance into shadowed interiors.
fn fetch_hit_world_normal_sided(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  rt_triangles_len: u32,
) -> vec4<f32> {
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  var wn = -ray_dir;
  var has_tri = false;
  if (prim_idx < tri_cnt && (tri_off + prim_idx) < rt_triangles_len) {
    let ln = rt_triangles[tri_off + prim_idx].xyz;
    let t_n = (inst.world * vec4<f32>(ln, 0.0)).xyz;
    let l = length(t_n);
    if (l > 1e-4) {
      wn = t_n / l;
      has_tri = true;
    }
  }
  let is_double_sided = (inst.geom.z & 2u) != 0u;
  if (has_tri && dot(wn, ray_dir) > 0.0) {
    if (!is_double_sided) {
      return vec4<f32>(-wn, 1.0);
    }
    wn = -wn;
  }
  return vec4<f32>(wn, 0.0);
}

fn fetch_hit_world_normal(
  inst: SceneRtInstance,
  prim_idx: u32,
  ray_dir: vec3<f32>,
  rt_triangles_len: u32,
) -> vec3<f32> {
  return fetch_hit_world_normal_sided(inst, prim_idx, ray_dir, rt_triangles_len).xyz;
}

fn trace_hwrt_shadow(origin: vec3<f32>, sun_dir: vec3<f32>, max_dist: f32) -> f32 {
  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0x05u, 0xffu, 0.004, max_dist, origin, sun_dir),
  );
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);
  return select(1.0, 0.0, hit.kind != RAY_QUERY_INTERSECTION_NONE);
}
`;

// Pass RC-1: Budgeted HWRT 3D World Radiance Cache Update (64 threads/workgroup = 1 probe's 8x8 oct)
export const WGSL_LUMEN_RC_UPDATE = /* wgsl */ `
enable wgpu_ray_query;

${LUMEN_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<vec4<f32>>;
@group(0) @binding(4) var t_rc_oct_prev: texture_2d<f32>;
@group(0) @binding(5) var t_rc_sh_prev: texture_2d<f32>;
@group(0) @binding(6) var out_rc_oct: texture_storage_2d<rgba16float, write>;

${LUMEN_RT_HELPERS_WGSL}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let probe_x = i32(wid.x); // 0..255 (lx + lz*16)
  let probe_y = i32(wid.y); // 0..15  (ly + level*8)
  if (probe_x >= 256 || probe_y >= 16) {
    return;
  }
  let level = probe_y / RC_NY;
  let ly = probe_y % RC_NY;
  let lx = probe_x % RC_NX;
  let lz = probe_x / RC_NX;

  let origin_cell = select(vec3<i32>(round(u_lumen.rc_origin0.xyz)), vec3<i32>(round(u_lumen.rc_origin1.xyz)), level == 1);
  let prev_origin = select(vec3<i32>(round(u_lumen.rc_prev_origin0.xyz)), vec3<i32>(round(u_lumen.rc_prev_origin1.xyz)), level == 1);
  let spacing = select(u_lumen.rc_origin0.w, u_lumen.rc_origin1.w, level == 1);

  let wc = origin_cell + vec3<i32>(lx, ly, lz);
  let slot = rc_slot_xy(wc, level);
  let px = slot * RC_OCT_RES + vec2<i32>(lid.xy);

  let in_prev =
    u_lumen.rc_prev_origin0.w > 0.5 &&
    wc.x >= prev_origin.x && wc.x < prev_origin.x + RC_NX &&
    wc.y >= prev_origin.y && wc.y < prev_origin.y + RC_NY &&
    wc.z >= prev_origin.z && wc.z < prev_origin.z + RC_NZ;
  let prev_val = select(vec4<f32>(0.0), textureLoad(t_rc_oct_prev, px, 0), in_prev);

  // Skip HWRT work cleanly when GI & reflections are both off or HWRT is disabled
  let is_active = (u_lumen.gi_params.z > 0.5 || u_lumen.refl_params.z > 0.5) && u_lumen.probe_grid.z > 0.5;
  if (!is_active) {
    textureStore(out_rc_oct, px, prev_val);
    return;
  }

  // Budgeted refresh: newly scrolled probes always trace immediately; converged probes rotate 1/4 per frame
  let frame_u = u32(u_lumen.screen_frame.z);
  let probe_hash = u32(lx * 7 + ly * 13 + lz * 19 + level * 31);
  let should_trace = !in_prev || (frame_u < 8u) || ((probe_hash + frame_u) & 3u) == 0u;
  if (!should_trace) {
    textureStore(out_rc_oct, px, prev_val);
    return;
  }

  let probe_pos = (vec3<f32>(wc) + vec3<f32>(0.5)) * spacing;
  // UE 5.8.1 LumenRadianceCache.usf:848-855 (#define JITTER_TRACE_DIRECTION 0): deterministic
  // texel-center rays keep world-space probe radiance & hit-distance occlusion crisp and flicker-free.
  let oct_e = ((vec2<f32>(lid.xy) + vec2<f32>(0.5)) / f32(RC_OCT_RES)) * 2.0 - vec2<f32>(1.0);
  let rd = oct_decode(oct_e);
  let max_dist = max(u_lumen.cam_pos_maxdist.w, spacing * 18.0);
  let sun_dir = normalize(u_lumen.sun_dir_intensity.xyz);
  let sun_int = max(u_lumen.sun_dir_intensity.w, 0.0);
  let sun_col = u_lumen.sun_color_bounce.rgb;
  let sky_col = u_lumen.sky_color_intensity.rgb;
  let sky_int = u_lumen.sky_color_intensity.w;

  var rq: ray_query;
  rayQueryInitialize(
    &rq,
    scene_tlas,
    RayDesc(0x01u, 0xffu, 0.006, max_dist, probe_pos, rd),
  );
  rayQueryProceed(&rq);
  let hit = rayQueryGetCommittedIntersection(&rq);

  var rad = vec3<f32>(0.0);
  var hit_t = max_dist;
  var ray_valid = true;
  if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
    rad = lumen_sky_radiance(rd, sky_col, sky_int, sun_dir, sun_col);
  } else {
    hit_t = hit.t;
    let inst_idx = hit.instance_custom_data;
    if (inst_idx < arrayLength(&rt_instances)) {
      let inst = rt_instances[inst_idx];
      let albedo = rt_effective_albedo(inst.albedo_roughness.rgb);
      let emissive = inst.emissive_metallic.rgb;
      let hit_pos = probe_pos + rd * hit.t;
      let hit_ns = fetch_hit_world_normal_sided(inst, hit.primitive_index, rd, arrayLength(&rt_triangles));
      let hit_n = hit_ns.xyz;
      var is_embedded_backface = hit_ns.w > 0.5;
      if (is_embedded_backface) {
        // Distinguish genuinely embedded inside-wall probes (sandwiched inside inst_idx -> -rd from
        // probe_pos also hits inst_idx) from open-air probes hitting an exterior CW-wound mesh
        // (uncapped column / torus -> -rd from probe_pos moves away into open air != inst_idx).
        var rq_back: ray_query;
        rayQueryInitialize(
          &rq_back,
          scene_tlas,
          RayDesc(0x01u, 0xffu, 0.004, 3.50, probe_pos, -rd),
        );
        rayQueryProceed(&rq_back);
        let hit_back = rayQueryGetCommittedIntersection(&rq_back);
        if (hit_back.kind == RAY_QUERY_INTERSECTION_NONE || hit_back.instance_custom_data != inst_idx) {
          is_embedded_backface = false;
        }
      }
      if (is_embedded_backface) {
        // Inside-wall / backface hit: zero radiance and mark invalid so enclosed probes never leak.
        rad = vec3<f32>(0.0);
        ray_valid = false;
      } else {
        // View-independent HWRT lighting (matches UE 5.8.1 LumenRadianceCache: never borrows
        // view-dependent SceneColor so rotating the camera never pumps world-space GI).
        let ndl = max(dot(hit_n, sun_dir), 0.0);
        var direct = vec3<f32>(0.0);
        if (ndl > 0.002 && sun_int > 0.001) {
          let sh_vis = trace_hwrt_shadow(hit_pos + hit_n * 0.012, sun_dir, max_dist);
          direct = (albedo / PI) * sun_col * sun_int * ndl * sh_vis;
        }
        let rc_mb = sample_rc_sh(t_rc_sh_prev, t_rc_oct_prev, hit_pos, hit_n, u_lumen);
        rad = emissive + direct + albedo * (rc_mb.rgb * 0.85);
      }
    }
  }

  let clamped_rad = lumen_clamp_ray_intensity(rad, 20.0);
  let norm_dist = select(0.0, max(clamp(hit_t / max(max_dist, 1.0), 0.0, 1.0), 0.002), ray_valid);
  // Deterministic texel-center rays have zero stochastic direction jitter; accelerate RC blend on
  // large relative luma steps (abrupt light/emissive Step-OFF / Step-ON) without steady-state noise.
  let prev_luma = lumen_luma(prev_val.rgb);
  let curr_luma = lumen_luma(clamped_rad);
  let rc_rel_diff = abs(curr_luma - prev_luma) / max(max(curr_luma, prev_luma), 0.005);
  let rc_react = select(0.0, smoothstep(0.06, 0.20, rc_rel_diff), frame_u >= 28u);
  let rc_steady_alpha = mix(0.25, 0.95, rc_react);
  let alpha = select(1.0, rc_steady_alpha, in_prev && prev_val.a > 0.0 && ray_valid && frame_u >= 3u);
  let out_val = select(vec4<f32>(0.0), vec4<f32>(mix(prev_val.rgb, clamped_rad, alpha), norm_dist), ray_valid);
  textureStore(out_rc_oct, px, out_val);
}
`;

// Pass RC-2: Pre-integrate 8x8 octahedral radiance per probe into 4-texel L1 SH + validity
export const WGSL_LUMEN_RC_SH = /* wgsl */ `
${LUMEN_SHARED_COMMON_WGSL}

@group(0) @binding(0) var t_rc_oct: texture_2d<f32>;
@group(0) @binding(1) var out_rc_sh: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(16, 4, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot_x = i32(gid.x);
  let slot_y = i32(gid.y);
  if (slot_x >= 256 || slot_y >= 16) {
    return;
  }
  var sh0 = vec3<f32>(0.0);
  var shx = vec3<f32>(0.0);
  var shy = vec3<f32>(0.0);
  var shz = vec3<f32>(0.0);
  var valid_cnt = 0.0;

  let base = vec2<i32>(slot_x * RC_OCT_RES, slot_y * RC_OCT_RES);
  for (var oy = 0; oy < RC_OCT_RES; oy = oy + 1) {
    for (var ox = 0; ox < RC_OCT_RES; ox = ox + 1) {
      let s = textureLoad(t_rc_oct, base + vec2<i32>(ox, oy), 0);
      if (s.a > 0.0005) {
        let e = ((vec2<f32>(f32(ox), f32(oy)) + vec2<f32>(0.5)) / f32(RC_OCT_RES)) * 2.0 - vec2<f32>(1.0);
        let d = oct_decode(e);
        sh0 += s.rgb;
        shx += s.rgb * d.x;
        shy += s.rgb * d.y;
        shz += s.rgb * d.z;
        valid_cnt += 1.0;
      }
    }
  }

  // UE 5.8.1 LumenRadianceCache.usf:1368-1369: invalidate embedded probes with >12.5% backface hits
  // (valid_cnt < 56/64) and normalize over full solid angle 1/64 instead of 1/valid_cnt.
  let probe_valid = valid_cnt >= 56.0;
  let inv_n = select(0.0, 1.0 / 64.0, probe_valid);
  let validity = select(0.0, clamp(valid_cnt / 64.0, 0.0, 1.0), probe_valid);
  textureStore(out_rc_sh, vec2<i32>(slot_x * 4 + 0, slot_y), vec4<f32>(sh0 * inv_n, validity));
  textureStore(out_rc_sh, vec2<i32>(slot_x * 4 + 1, slot_y), vec4<f32>(shx * inv_n, 0.0));
  textureStore(out_rc_sh, vec2<i32>(slot_x * 4 + 2, slot_y), vec4<f32>(shy * inv_n, 0.0));
  textureStore(out_rc_sh, vec2<i32>(slot_x * 4 + 3, slot_y), vec4<f32>(shz * inv_n, 0.0));
}
`;

export function computeSnappedRcOrigin(
  camPos: readonly [number, number, number],
  spacing: number,
  out: [number, number, number],
): void {
  out[0] = Math.floor(camPos[0] / spacing) - (RC_NX >> 1);
  out[1] = Math.floor(camPos[1] / spacing) - (RC_NY >> 1);
  out[2] = Math.floor(camPos[2] / spacing) - (RC_NZ >> 1);
}
