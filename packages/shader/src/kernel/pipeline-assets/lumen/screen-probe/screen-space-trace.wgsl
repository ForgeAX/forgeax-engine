
struct SsTraceResult {
  hit: bool,
  hit_sky: bool,
  uv: vec2<f32>,
  hit_dist: f32,
  hit_pos: vec3<f32>,
  cleared_dist: f32,
  hit_device_z: f32,
};

// UE 5.9.0 SSRTRayCast.ush:675-682 ComputeHitVignetteFromScreenPos:
// Smooth screen-border fade in outer 20% NDC (|screen_pos| in [0.8, 1.0]) so SS hits
// dither cleanly into HWRT instead of hard-cutting at a fixed UV border.
fn lumen_compute_hit_vignette_from_screen_pos(screen_pos: vec2<f32>) -> f32 {
  let v = saturate(abs(screen_pos) * 5.0 - vec2<f32>(4.0));
  return saturate(1.0 - dot(v, v));
}

// UE 5.9.0 Multi-Mip Closest-HZB Hierarchical Screen-Space Ray Trace.
// Steps across mips 0..3 of Reverse-Z Closest-HZB (.y = max_z), stepping up in empty space
// and refining down to mip 0 + full-res depth on potential intersections. Tracks `cleared_dist`
// strictly while the ray stays in front of Closest-HZB so HWRT can safely skip open air via TMin.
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
  var res = SsTraceResult(false, false, vec2<f32>(0.0), max_dist, origin_w, 0.0, 0.0);
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let hzb0_dims = vec2<i32>(textureDimensions(t_hzb, 0));
  let hzb_f = vec2<f32>(hzb0_dims);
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
  let uv0 = vec2<f32>(ndc0.x * 0.5 + 0.5, 0.5 - ndc0.y * 0.5);
  let uv1 = vec2<f32>(ndc1.x * 0.5 + 0.5, 0.5 - ndc1.y * 0.5);
  let delta_px = (uv1 - uv0) * hzb_f;
  let total_px = length(delta_px);
  if (total_px < 1.0) {
    return res;
  }

  let max_mip = min(i32(textureNumLevels(t_hzb)) - 1, 3);
  var mip = 0;
  var cur_px = 1.0 + saturate(jitter);
  var prev_ray_z = ndc0.z;
  var saw_blocker = false;
  var exited_viewport = false;
  var last_uv = uv0;
  let iter_cap = max(steps, 16);
  let uv_lo = max(edge_margin, 0.0);
  let uv_hi = min(1.0 - edge_margin, 1.0);

  for (var i = 0; i < iter_cap; i = i + 1) {
    if (cur_px >= total_px) {
      break;
    }
    let s = cur_px / total_px;
    let uv = mix(uv0, uv1, s);
    let ray_z = mix(ndc0.z, ndc1.z, s);
    if (uv.x < uv_lo || uv.x > uv_hi || uv.y < uv_lo || uv.y > uv_hi || ray_z >= 1.0) {
      exited_viewport = true;
      break;
    }
    last_uv = uv;
    if (ray_z <= 0.0) {
      break;
    }

    let closest_z = lumen_hzb_load_mip(t_hzb, uv, mip).y;
    let step_min_z = min(prev_ray_z, ray_z);

    if (step_min_z > closest_z + 0.00025) {
      if (!saw_blocker) {
        let t_frac = (s * p0.w) / max(mix(p1.w, p0.w, s), 1e-5);
        res.cleared_dist = end_t * t_frac;
      }
      prev_ray_z = ray_z;
      let step_px = f32(1 << u32(mip));
      cur_px += step_px;
      mip = min(mip + 1, max_mip);
      continue;
    }

    if (mip > 0) {
      mip = mip - 1;
      continue;
    }

    // Mip 0 candidate hit: refine against full-res scene depth with world-space thickness check.
    let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
    let sd = textureLoad(t_depth, dp, 0);
    if (sd > 0.0 && step_min_z <= sd) {
      if (ray_z <= sd) {
        let t_frac = (s * p0.w) / max(mix(p1.w, p0.w, s), 1e-5);
        let t = end_t * t_frac;
        let wp = origin_w + ray_dir * t;
        let swp = lumen_reconstruct_world(uv, sd, u.inv_view_proj);
        let world_err = length(swp - wp);
        let thickness = clamp(0.03 + t * 0.025, 0.03, 0.35);
        if (world_err < thickness && dot(swp - origin_w, ray_dir) > 0.015) {
          res.hit = true;
          res.uv = uv;
          res.hit_dist = t;
          res.hit_pos = swp;
          res.hit_device_z = sd;
          // Preserve `res.cleared_dist` at the last unoccluded LastAboveSurface step (UE 5.9.0
          // `LastVisibleHitUVz`) so if the caller rejects this hit (e.g. backface / vignette /
          // history mismatch), HWRT resumes strictly before the rejected hit instead of skipping past it.
          return res;
        }
      }
      saw_blocker = true;
    }
    prev_ray_z = ray_z;
    cur_px += 1.0;
  }
  if (!saw_blocker && !exited_viewport && p1_raw.w > 0.05) {
    let end_uv = select(last_uv, uv1, cur_px >= total_px);
    if (end_uv.x >= uv_lo && end_uv.x <= uv_hi && end_uv.y >= uv_lo && end_uv.y <= uv_hi) {
      let end_dp = clamp(vec2<i32>(end_uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
      if (textureLoad(t_depth, end_dp, 0) <= 0.0) {
        res.hit_sky = true;
      }
    }
  }
  return res;
}

// Backward-compatible Screen Probe GI entrypoint (gather.wgsl).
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
