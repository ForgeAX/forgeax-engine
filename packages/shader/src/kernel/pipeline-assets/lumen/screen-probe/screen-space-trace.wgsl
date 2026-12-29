
struct SsTraceResult {
  hit: bool,
  hit_sky: bool,
  uv: vec2<f32>,
  hit_dist: f32,
  hit_pos: vec3<f32>,
  cleared_dist: f32,
  hit_device_z: f32,
};

// UE 5.9.0 LumenScreenTracing.ush:17-26 ApplyScreenSpaceRayBias:
// Project a half-depth-texel corner onto the surface normal * 2.0 to prevent self-intersection.
fn lumen_apply_screen_space_ray_bias(
  world_pos: vec3<f32>,
  normal: vec3<f32>,
  screen_uv: vec2<f32>,
  device_z: f32,
  depth_dims: vec2<i32>,
  u: LumenUniforms,
) -> vec3<f32> {
  let inv_dims = vec2<f32>(1.0) / max(vec2<f32>(depth_dims), vec2<f32>(1.0));
  let corner_uv = screen_uv + vec2<f32>(0.5) * inv_dims;
  let corner_wp = lumen_reconstruct_world(corner_uv, device_z, u.inv_view_proj);
  let normal_bias = max(abs(dot(corner_wp - world_pos, normal)) * 2.0, 0.008);
  return world_pos + normal * normal_bias;
}

// UE 5.9.0 SSRTRayCast.ush:675-682 ComputeHitVignetteFromScreenPos:
// Smooth screen-border fade in outer 20% NDC (|screen_pos| in [0.8, 1.0]) so SS hits
// dither cleanly into HWRT instead of hard-cutting at a fixed UV border.
fn lumen_compute_hit_vignette_from_screen_pos(screen_pos: vec2<f32>) -> f32 {
  let v = saturate(abs(screen_pos) * 5.0 - vec2<f32>(4.0));
  return saturate(1.0 - dot(v, v));
}

// Constant-mip HZB dimensions across mips 0..5 (exact even for non-power-of-two pyramids).
fn ss_hzb_mip_dims(t_hzb: texture_2d<f32>, mip: i32, max_mip: i32) -> vec2<i32> {
  let m = clamp(mip, 0, max_mip);
  if (m == 0) { return vec2<i32>(textureDimensions(t_hzb, 0)); }
  if (m == 1) { return vec2<i32>(textureDimensions(t_hzb, 1)); }
  if (m == 2) { return vec2<i32>(textureDimensions(t_hzb, 2)); }
  if (m == 3) { return vec2<i32>(textureDimensions(t_hzb, 3)); }
  if (m == 4) { return vec2<i32>(textureDimensions(t_hzb, 4)); }
  return vec2<i32>(textureDimensions(t_hzb, 5));
}

// Constant-mip HZB lookup across mips 0..5 (.x = Furthest-HZB min_z, .y = Closest-HZB max_z).
fn ss_hzb_load_mip(t_hzb: texture_2d<f32>, uv: vec2<f32>, mip: i32, max_mip: i32) -> vec2<f32> {
  let m = clamp(mip, 0, max_mip);
  if (m <= 3) {
    return lumen_hzb_load_mip(t_hzb, uv, m);
  }
  if (m == 4) {
    let d = vec2<i32>(textureDimensions(t_hzb, 4));
    return textureLoad(t_hzb, clamp(vec2<i32>(uv * vec2<f32>(d)), vec2<i32>(0), d - vec2<i32>(1)), 4).xy;
  }
  let d = vec2<i32>(textureDimensions(t_hzb, 5));
  return textureLoad(t_hzb, clamp(vec2<i32>(uv * vec2<f32>(d)), vec2<i32>(0), d - vec2<i32>(1)), 5).xy;
}

// Safe reciprocal avoiding division by zero for axis-aligned screen rays.
fn ss_safe_rcp(v: f32) -> f32 {
  if (abs(v) < 1e-7) {
    return select(1e9, -1e9, v < 0.0);
  }
  return 1.0 / v;
}

// UE 5.9.0 LineBoxIntersect (FastMath.ush): returns max t in [0, 1] where ray stays inside box.
fn ss_line_box_tmax(p0: vec3<f32>, p1: vec3<f32>, bmin: vec3<f32>, bmax: vec3<f32>) -> f32 {
  let d = p1 - p0;
  let inv_d = vec3<f32>(ss_safe_rcp(d.x), ss_safe_rcp(d.y), ss_safe_rcp(d.z));
  let t0 = (bmin - p0) * inv_d;
  let t1 = (bmax - p0) * inv_d;
  let t_hi = max(t0, t1);
  return clamp(min(min(t_hi.x, t_hi.y), t_hi.z), 0.0, 1.0);
}

// UE 5.9.0 HZBTracing.ush:34-244 Stackless Multi-Mip Closest-HZB DDA Screen-Space Ray Trace.
// Traverses exact cell boundaries across Closest-HZB mips 0..5 (and optionally down to full-res
// scene depth mip -1 when include_full_res is true, matching HZB_TRACE_INCLUDE_FULL_RES_DEPTH = 1).
fn trace_screen_space_hzb_impl(
  origin_w: vec3<f32>,
  ray_dir: vec3<f32>,
  max_dist: f32,
  jitter: f32,
  steps: i32,
  edge_margin: f32,
  include_full_res: bool,
  u: LumenUniforms,
  t_depth: texture_depth_2d,
  t_hzb: texture_2d<f32>,
) -> SsTraceResult {
  var res = SsTraceResult(false, false, vec2<f32>(0.0), max_dist, origin_w, 0.0, 0.0);
  let _unused_jitter = jitter;
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let hzb0_dims = vec2<i32>(textureDimensions(t_hzb, 0));
  let hzb_f = vec2<f32>(hzb0_dims);
  let step_res = select(hzb_f, vec2<f32>(d_dims), include_full_res);
  let p0 = u.view_proj * vec4<f32>(origin_w, 1.0);
  let p1_raw = u.view_proj * vec4<f32>(origin_w + ray_dir * max_dist, 1.0);
  if (p0.w <= 0.05) {
    return res;
  }
  var end_t = max_dist;
  var p1 = p1_raw;
  if (p1_raw.w <= 0.05) {
    let denom = p0.w - p1_raw.w;
    if (denom > 1e-4) {
      let scale = saturate((p0.w - 0.08) / denom);
      end_t = max_dist * scale;
      p1 = mix(p0, p1_raw, scale);
    }
  }
  if (end_t < 0.08) {
    return res;
  }

  let ndc0 = p0.xyz / p0.w;
  let ndc1 = p1.xyz / p1.w;
  let uv_lo = max(edge_margin, 0.0);
  let uv_hi = min(1.0 - edge_margin, 1.0);
  let ray_start_uvz = vec3<f32>(ndc0.x * 0.5 + 0.5, 0.5 - ndc0.y * 0.5, ndc0.z);
  let ray_end_unclipped = vec3<f32>(ndc1.x * 0.5 + 0.5, 0.5 - ndc1.y * 0.5, ndc1.z);
  if (
    ray_start_uvz.x < uv_lo || ray_start_uvz.x > uv_hi ||
    ray_start_uvz.y < uv_lo || ray_start_uvz.y > uv_hi ||
    ray_start_uvz.z <= 0.0 || ray_start_uvz.z >= 1.0
  ) {
    return res;
  }

  let clip_scale = ss_line_box_tmax(
    ray_start_uvz,
    ray_end_unclipped,
    vec3<f32>(uv_lo, uv_lo, 0.0),
    vec3<f32>(uv_hi, uv_hi, 1.0),
  );
  if (clip_scale < 1e-5) {
    return res;
  }
  let ray_end_uvz = ray_start_uvz + (ray_end_unclipped - ray_start_uvz) * clip_scale;
  let ray_dir_uvz = ray_end_uvz - ray_start_uvz;
  let total_px = length(ray_dir_uvz.xy * step_res);
  if (total_px < 0.5) {
    return res;
  }

  let inv_ray_dir_uvz = vec3<f32>(
    ss_safe_rcp(ray_dir_uvz.x),
    ss_safe_rcp(ray_dir_uvz.y),
    ss_safe_rcp(ray_dir_uvz.z),
  );
  // UE 5.9.0 HZBTracing.ush:89: FloorOffset pushes slightly past the cell boundary to enter the next cell.
  let floor_offset = vec2<f32>(
    select(1.0 + 0.005, -0.005, ray_dir_uvz.x < 0.0),
    select(1.0 + 0.005, -0.005, ray_dir_uvz.y < 0.0),
  );

  // Step out of the starting base-mip texel without hit test to avoid self-intersection (HZBTracing.ush:95-106).
  let init_xy_plane = (floor(ray_start_uvz.xy * step_res) + floor_offset) / step_res;
  let init_t_xy = (init_xy_plane - ray_start_uvz.xy) * inv_ray_dir_uvz.xy;
  var cur_t = max(min(init_t_xy.x, init_t_xy.y), 0.0);
  var last_above_t = 0.0;
  var ray_uvz = ray_start_uvz + cur_t * ray_dir_uvz;

  // UE 5.9.0 HZBTracing.ush:76,128-146: BaseMipLevel = -1 when HZB_TRACE_INCLUDE_FULL_RES_DEPTH = 1,
  // 0 otherwise (opaque-only Closest-HZB for Screen Probe Gather and SLW secondary reflections).
  let base_mip = select(0, -1, include_full_res);
  let max_mip = min(i32(textureNumLevels(t_hzb)) - 1, 5);
  var mip = base_mip;
  let iter_cap = max(steps, 16);
  var num_iters = 0;

  // Stackless HZB DDA traversal (UE 5.9.0 HZBTracing.ush:117-177).
  while (mip >= base_mip && num_iters < iter_cap && cur_t < 1.0) {
    var mip_res = vec2<f32>(d_dims);
    var tile_z = 0.0;
    if (mip < 0) {
      let dp = clamp(vec2<i32>(ray_uvz.xy * mip_res), vec2<i32>(0), d_dims - vec2<i32>(1));
      tile_z = textureLoad(t_depth, dp, 0);
    } else {
      mip_res = vec2<f32>(ss_hzb_mip_dims(t_hzb, mip, max_mip));
      tile_z = ss_hzb_load_mip(t_hzb, ray_uvz.xy, mip, max_mip).y;
      if (!include_full_res) {
        // UE 5.9.0 HZBTracing.ush:149: conservative bias when not refining down to full-res depth.
        tile_z *= saturate(mix(0.99, 1.09, cur_t));
      }
    }

    let xy_plane = (floor(ray_uvz.xy * mip_res) + floor_offset) / mip_res;
    let t_xy = (xy_plane - ray_start_uvz.xy) * inv_ray_dir_uvz.xy;
    var next_t = min(t_xy.x, t_xy.y);

    let b_above = ray_uvz.z > tile_z;
    var b_skipped = b_above;

    if (ray_dir_uvz.z < -1e-7) {
      let t_z = max((tile_z - ray_start_uvz.z) * inv_ray_dir_uvz.z, cur_t);
      if (t_z < next_t) {
        next_t = t_z;
        b_skipped = false;
      }
    }

    if (b_skipped) {
      last_above_t = min(next_t, 1.0);
    }

    if (b_above) {
      cur_t = max(next_t, cur_t + 1e-6);
      ray_uvz = ray_start_uvz + cur_t * ray_dir_uvz;
    }
    mip = select(mip - 1, min(mip + 1, max_mip), b_skipped);
    num_iters += 1;
  }

  // Convert LastAboveSurfaceTime to conservative world-space cleared_dist for HWRT TMin handoff.
  if (last_above_t > 0.0) {
    let s_clear = saturate(last_above_t * clip_scale);
    let t_frac_clear = (s_clear * p0.w) / max(mix(p1.w, p0.w, s_clear), 1e-5);
    res.cleared_dist = end_t * t_frac_clear;
  }

  // Exact base-mip (full-res depth or Closest-HZB mip 0) hit verification (UE 5.9.0 HZBTracing.ush:180-198).
  if (mip < base_mip && cur_t < 1.0 && num_iters > 0) {
    let hit_uv = clamp(ray_uvz.xy, vec2<f32>(uv_lo), vec2<f32>(uv_hi));
    var sd = 0.0;
    if (include_full_res) {
      let hit_dp = clamp(vec2<i32>(hit_uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
      sd = textureLoad(t_depth, hit_dp, 0);
    } else {
      sd = ss_hzb_load_mip(t_hzb, hit_uv, 0, max_mip).y;
    }
    if (sd > 0.0) {
      let s_hit = saturate(cur_t * clip_scale);
      let t_frac = (s_hit * p0.w) / max(mix(p1.w, p0.w, s_hit), 1e-5);
      let t = end_t * t_frac;
      let wp = origin_w + ray_dir * t;
      let swp = lumen_reconstruct_world(hit_uv, sd, u.inv_view_proj);
      let world_err = length(swp - wp);
      let thickness = clamp(0.03 + t * 0.025, 0.03, 0.35);
      if (world_err < thickness && dot(swp - origin_w, ray_dir) > 0.015) {
        res.hit = true;
        res.uv = hit_uv;
        res.hit_dist = t;
        res.hit_pos = swp;
        res.hit_device_z = sd;
        return res;
      }
    }
  }

  // Sky miss detection when the ray reached its full unclipped world distance against sky depth.
  if (cur_t >= 1.0 && clip_scale >= 0.9999 && p1_raw.w > 0.05) {
    let end_uv = ray_end_uvz.xy;
    if (end_uv.x >= uv_lo && end_uv.x <= uv_hi && end_uv.y >= uv_lo && end_uv.y <= uv_hi) {
      let end_dp = clamp(vec2<i32>(end_uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
      if (textureLoad(t_depth, end_dp, 0) <= 0.0) {
        res.hit_sky = true;
      }
    }
  }
  return res;
}

// Backward-compatible Closest-HZB mip 0 entrypoint (used by gather.wgsl and SLW secondary reflections).
fn trace_screen_space_hzb_ex(
  origin_w: vec3<f32>,
  ray_dir: vec3<f32>,
  max_dist: f32,
  jitter: f32,
  steps: i32,
  edge_margin: f32,
  u: LumenUniforms,
  t_depth: texture_depth_2d,
  t_hzb: texture_2d<f32>,
) -> SsTraceResult {
  return trace_screen_space_hzb_impl(origin_w, ray_dir, max_dist, jitter, steps, edge_margin, false, u, t_depth, t_hzb);
}

// UE 5.9.0 HZB_TRACE_INCLUDE_FULL_RES_DEPTH = 1 reflection entrypoint (refines down to mip -1 full-res depth).
fn trace_screen_space_hzb_fullres(
  origin_w: vec3<f32>,
  ray_dir: vec3<f32>,
  max_dist: f32,
  jitter: f32,
  steps: i32,
  edge_margin: f32,
  u: LumenUniforms,
  t_depth: texture_depth_2d,
  t_hzb: texture_2d<f32>,
) -> SsTraceResult {
  return trace_screen_space_hzb_impl(origin_w, ray_dir, max_dist, jitter, steps, edge_margin, true, u, t_depth, t_hzb);
}

// UE 5.9.0 LumenScreenTracing.ush:137-213 DistantScreenTrace:
// 16-step linear Furthest-HZB screen trace up to 2000m for distant geometry beyond near-field TLAS.
fn trace_distant_screen_linear(
  origin_w: vec3<f32>,
  ray_dir: vec3<f32>,
  start_radius: f32,
  max_dist: f32,
  step_noise: f32,
  u: LumenUniforms,
  t_hzb: texture_2d<f32>,
) -> SsTraceResult {
  var res = SsTraceResult(false, false, vec2<f32>(0.0), max_dist, origin_w, 0.0, 0.0);
  var start_pos = origin_w;
  var rem_dist = min(max_dist, 2000.0);
  if (start_radius > 0.0) {
    let rel = origin_w - u.cam_pos_maxdist.xyz;
    let b = dot(rel, ray_dir);
    let c = dot(rel, rel) - start_radius * start_radius;
    let disc = b * b - c;
    if (disc > 0.0) {
      let sq = sqrt(disc);
      let t0 = -b - sq;
      let t1 = -b + sq;
      if (t0 < 0.0 && t1 > 0.0) {
        // UE LumenReflectionHardwareRayTracing.usf:315 pullback inside start sphere.
        let pull = max((32.0 / 31.0) * t1 - (1.0 / 31.0) * rem_dist, 0.0);
        start_pos = origin_w + ray_dir * pull;
        rem_dist = max(rem_dist - pull, 0.0);
      }
    }
  }
  if (rem_dist <= 1.0) {
    return res;
  }
  let p0 = u.view_proj * vec4<f32>(start_pos, 1.0);
  if (p0.w <= 0.05 || abs(p0.x) > p0.w || abs(p0.y) > p0.w) {
    return res;
  }
  let p1_raw = u.view_proj * vec4<f32>(start_pos + ray_dir * rem_dist, 1.0);
  var p1 = p1_raw;
  if (p1_raw.w <= 0.05) {
    let denom = p0.w - p1_raw.w;
    if (denom <= 1e-4) {
      return res;
    }
    let scale = saturate((p0.w - 0.08) / denom);
    p1 = mix(p0, p1_raw, scale);
  }
  let ndc0 = p0.xyz / p0.w;
  let ndc1 = p1.xyz / p1.w;
  let start_uvz = vec3<f32>(ndc0.x * 0.5 + 0.5, 0.5 - ndc0.y * 0.5, ndc0.z);
  let end_unclipped = vec3<f32>(ndc1.x * 0.5 + 0.5, 0.5 - ndc1.y * 0.5, ndc1.z);
  let clip_scale = ss_line_box_tmax(start_uvz, end_unclipped, vec3<f32>(0.0), vec3<f32>(1.0));
  if (clip_scale < 1e-4) {
    return res;
  }
  let end_uvz = start_uvz + (end_unclipped - start_uvz) * clip_scale;
  let max_mip = min(i32(textureNumLevels(t_hzb)) - 1, 5);
  let sample_mip = min(1, max_mip);
  let num_steps = 16;
  for (var i = 0; i < num_steps; i = i + 1) {
    let s = (f32(i) + saturate(step_noise)) / f32(num_steps);
    let uvz = mix(start_uvz, end_uvz, s);
    let hzb_z = ss_hzb_load_mip(t_hzb, uvz.xy, sample_mip, max_mip).x;
    if (hzb_z > 0.0 && uvz.z < hzb_z) {
      let hit_wp = lumen_reconstruct_world(uvz.xy, hzb_z, u.inv_view_proj);
      let ray_wp = lumen_reconstruct_world(uvz.xy, uvz.z, u.inv_view_proj);
      let hit_cam_d = length(hit_wp - u.cam_pos_maxdist.xyz);
      let ray_cam_d = length(ray_wp - u.cam_pos_maxdist.xyz);
      let dist_tol = max(hit_cam_d * 0.15, 2.0);
      if (ray_cam_d >= hit_cam_d && (ray_cam_d - hit_cam_d) < dist_tol) {
        let hit_dist = length(hit_wp - origin_w);
        if (hit_dist > 0.5 && dot(hit_wp - origin_w, ray_dir) > 0.0) {
          res.hit = true;
          res.uv = uvz.xy;
          res.hit_dist = hit_dist;
          res.hit_pos = hit_wp;
          res.hit_device_z = hzb_z;
          return res;
        }
      }
    }
  }
  return res;
}

// Backward-compatible Screen Probe GI entrypoint.
fn trace_screen_space_hzb(
  origin_w: vec3<f32>,
  ray_dir: vec3<f32>,
  max_dist: f32,
  jitter: f32,
  steps: i32,
  u: LumenUniforms,
  t_depth: texture_depth_2d,
  t_hzb: texture_2d<f32>,
) -> SsTraceResult {
  return trace_screen_space_hzb_ex(origin_w, ray_dir, max_dist, jitter, steps, 0.005, u, t_depth, t_hzb);
}
