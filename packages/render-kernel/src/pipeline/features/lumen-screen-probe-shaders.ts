// Modular WGSL compute & raster shaders for Stage 3 Lumen HWRT Screen-Probe GI,
// HZB Screen-Space Tracing, Bent-Normal Short-Range GTAO, and Textured GGX Reflections.

import {
  LUMEN_FULLSCREEN_VS,
  LUMEN_RC_HWRT_SAMPLING_WGSL,
  LUMEN_RT_HELPERS_WGSL,
  LUMEN_SHARED_COMMON_WGSL,
} from './lumen-radiance-cache.js';

export const SP_TILE_SIZE = 16;
export const SP_OCT_RES = 8;

const SCREEN_SPACE_TRACE_WGSL = /* wgsl */ `
struct SsTraceResult {
  hit: bool,
  uv: vec2<f32>,
  hit_dist: f32,
};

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
  var res = SsTraceResult(false, vec2<f32>(0.0), max_dist);
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let hzb_dims = vec2<i32>(textureDimensions(t_hzb, 0));
  let p0 = u.view_proj * vec4<f32>(origin_w, 1.0);
  let p1 = u.view_proj * vec4<f32>(origin_w + ray_dir * max_dist, 1.0);
  if (p0.w <= 0.05) {
    return res;
  }
  var end_t = max_dist;
  if (p1.w <= 0.05) {
    // Clamp ray before camera near plane
    let denom = p0.w - p1.w;
    if (denom > 1e-4) {
      end_t = max_dist * clamp((p0.w - 0.08) / denom, 0.0, 1.0);
    }
  }
  if (end_t < 0.08) {
    return res;
  }
  let inv_steps = 1.0 / f32(steps);
  for (var i = 1; i <= steps; i = i + 1) {
    let frac = (f32(i) - 0.5 + (jitter - 0.5) * 0.7) * inv_steps;
    // Quadratic step spacing: dense near origin for crisp contact hits, wider farther out
    let t = end_t * (0.04 + 0.96 * frac * frac);
    let wp = origin_w + ray_dir * t;
    let clip = u.view_proj * vec4<f32>(wp, 1.0);
    if (clip.w <= 0.05) {
      break;
    }
    let ndc = clip.xyz / clip.w;
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    if (uv.x < 0.01 || uv.x > 0.99 || uv.y < 0.01 || uv.y > 0.99 || ndc.z <= 0.0 || ndc.z >= 1.0) {
      break;
    }
    let hp = clamp(vec2<i32>(uv * vec2<f32>(hzb_dims)), vec2<i32>(0), hzb_dims - vec2<i32>(1));
    let hzb = textureLoad(t_hzb, hp, 0);
    // Quick HZB rejection when ray is clearly in front of the closest surface (max_z in Reverse-Z) in this 2x2 cell
    if (ndc.z > hzb.y + 0.0004) {
      continue;
    }
    let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
    let sd = textureLoad(t_depth, dp, 0);
    if (sd <= 0.0 || ndc.z > sd) {
      continue;
    }
    let swp = lumen_reconstruct_world(uv, sd, u.inv_view_proj);
    let world_err = length(swp - wp);
    let thickness = clamp(0.03 + t * 0.025, 0.03, 0.18);
    if (world_err < thickness) {
      res.hit = true;
      res.uv = uv;
      res.hit_dist = t;
      return res;
    }
  }
  return res;
}
`;

// Pass 1: Build Half-Res Min/Max HZB + UE 5.8.1 Half-Res Short-Range GTAO (packed in out_hzb.b)
export const WGSL_LUMEN_HZB_BUILD = /* wgsl */ `
${LUMEN_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var out_hzb: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let out_dims = vec2<i32>(textureDimensions(out_hzb));
  if (i32(gid.x) >= out_dims.x || i32(gid.y) >= out_dims.y) {
    return;
  }
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let base = vec2<i32>(gid.xy) * 2;
  let d00 = textureLoad(t_depth, clamp(base + vec2<i32>(0, 0), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let d10 = textureLoad(t_depth, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let d01 = textureLoad(t_depth, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let d11 = textureLoad(t_depth, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), d_dims - vec2<i32>(1)), 0);
  let min_z = min(min(d00, d10), min(d01, d11));
  let max_z = max(max(d00, d10), max(d01, d11));

  // UE 5.8.1 ShortRangeAO.DownsampleFactor = 2: 6-direction x 3-step half-res Short-Range GTAO.
  var short_ao = 1.0;
  let ao_strength = clamp(u_lumen.rc_prev_origin1.w, 0.0, 1.5);
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  if (ao_strength > 0.001 && mode_code > 0u && d00 > 0.0) {
    let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
    let dp = clamp(base, vec2<i32>(0), d_dims - vec2<i32>(1));
    let uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
    let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let raw_n = textureLoad(t_normal, np, 0).xyz;
    if (dot(raw_n, raw_n) > 1e-4) {
      let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
      let wp = lumen_reconstruct_world(uv, d00, u_lumen.inv_view_proj);
      let radius_m = max(u_lumen.probe_grid.w, 0.25);
      let cam_dist = max(length(wp - u_lumen.cam_pos_maxdist.xyz), 0.5);
      let uv_radius = clamp(radius_m / (cam_dist * 1.45), 0.008, 0.065);
      let base_ang = lumen_ign(vec2<f32>(gid.xy), u_lumen.screen_frame.z) * PI * 2.0;
      let inv_d = 1.0 / max(vec2<f32>(d_dims), vec2<f32>(1.0));
      let aspect = f32(d_dims.y) / max(f32(d_dims.x), 1.0);
      var occ_sum = 0.0;
      for (var d = 0; d < 6; d = d + 1) {
        let ang = base_ang + f32(d) * (PI / 3.0);
        let dir2 = vec2<f32>(cos(ang) * aspect, sin(ang));
        var max_sin = 0.0;
        for (var s = 1; s <= 3; s = s + 1) {
          let step_f = (f32(s) - 0.35) / 3.0;
          let suv = uv + dir2 * (uv_radius * step_f);
          if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) {
            continue;
          }
          let sp = clamp(vec2<i32>(suv / inv_d), vec2<i32>(0), d_dims - vec2<i32>(1));
          let sd = textureLoad(t_depth, sp, 0);
          if (sd <= 0.0) {
            continue;
          }
          let swp = lumen_reconstruct_world(suv, sd, u_lumen.inv_view_proj);
          let delta = swp - wp;
          let dist = length(delta);
          if (dist > 0.02 && dist < radius_m * 1.6) {
            let dir_w = delta / dist;
            let elev = max(dot(dir_w, wn) - 0.08, 0.0);
            let falloff = clamp(1.0 - dist / (radius_m * 1.6), 0.0, 1.0);
            max_sin = max(max_sin, elev * falloff);
          }
        }
        occ_sum += max_sin;
      }
      short_ao = clamp(1.0 - (occ_sum / 6.0) * ao_strength, 0.50, 1.0);
    }
  }
  textureStore(out_hzb, vec2<i32>(gid.xy), vec4<f32>(min_z, max_z, short_ao, 1.0));
}
`;

// Pass 2: 16x16 Screen-Probe Placement + 8x8 Octahedral Radiance Gather
// Tier 1: HZB Screen-Space Trace -> Tier 2: HWRT ray_query + World Radiance Cache -> Tier 3: RC fallback
export const WGSL_LUMEN_SP_GATHER = /* wgsl */ `
enable wgpu_ray_query;

${LUMEN_SHARED_COMMON_WGSL}
${SCREEN_SPACE_TRACE_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<vec4<f32>>;
@group(0) @binding(4) var t_depth: texture_depth_2d;
@group(0) @binding(5) var t_hzb: texture_2d<f32>;
@group(0) @binding(6) var t_normal: texture_2d<f32>;
@group(0) @binding(7) var t_scene_color: texture_2d<f32>;
@group(0) @binding(8) var t_rc_sh: texture_2d<f32>;
@group(0) @binding(9) var t_rc_oct: texture_2d<f32>;
@group(0) @binding(10) var t_gi_prev: texture_2d<f32>;
@group(0) @binding(11) var s_lin: sampler;
@group(0) @binding(12) var out_sp_oct: texture_storage_2d<rgba16float, write>;
@group(0) @binding(13) var out_sp_hdr0: texture_storage_2d<rgba16float, write>;
@group(0) @binding(14) var out_sp_hdr1: texture_storage_2d<rgba16float, write>;
@group(0) @binding(15) var t_diffuse: texture_2d<f32>;
@group(0) @binding(16) var t_gi_geom_hist: texture_2d<f32>;

${LUMEN_RT_HELPERS_WGSL}

var<workgroup> wg_probe_pos_depth: vec4<f32>;
var<workgroup> wg_probe_norm_valid: vec4<f32>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let probe_coord = vec2<i32>(wid.xy);
  if (probe_coord.x >= grid_w || probe_coord.y >= grid_h) {
    return;
  }

  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let oct_px = probe_coord * 8 + vec2<i32>(lid.xy);

  if (lid.x == 0u && lid.y == 0u) {
    let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
    let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
    let frame_u = u32(u_lumen.screen_frame.z);
    // UE 5.8.1 LumenScreenProbeCommon.ush:67-76 GetScreenTileJitter(StateFrameIndexMod8):
    // exact period-8 Hammersley jitter inside each 16x16 tile, subtracted symmetrically on upsample.
    let tile_jit = lumen_screen_tile_jitter(frame_u);
    let tile_origin = probe_coord * 16;
    var chosen = clamp(tile_origin + tile_jit, vec2<i32>(0), d_dims - vec2<i32>(1));
    var depth = textureLoad(t_depth, chosen, 0);
    if (depth <= 0.0) {
      chosen = clamp(tile_origin + vec2<i32>(8, 8), vec2<i32>(0), d_dims - vec2<i32>(1));
      depth = textureLoad(t_depth, chosen, 0);
    }
    var valid = 0.0;
    var wp = vec3<f32>(0.0);
    var wn = vec3<f32>(0.0, 1.0, 0.0);
    var cam_d = 0.0;
    if (depth > 0.0 && mode_code == 2u) {
      let uv = (vec2<f32>(chosen) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
      let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
      let raw_n = textureLoad(t_normal, np, 0).xyz;
      if (dot(raw_n, raw_n) > 1e-4) {
        wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
        wp = lumen_reconstruct_world(uv, depth, u_lumen.inv_view_proj);
        cam_d = length(wp - u_lumen.cam_pos_maxdist.xyz);
        valid = 1.0;
        // UE 5.8.1 LumenScreenProbeFiltering.cpp:21-34 (DisocclusionMaxFrames = 4):
        // Flag newly disoccluded / low-history probes (valid = 2.0) so the octahedral spatial
        // filter relaxes parallax angle rejection and expands to UE's 12-tap strong kernel.
        if (u_lumen.refl_params.w > 0.5) {
          let ndc_p = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
          let prev_cp = u_lumen.clip_to_prev_clip * ndc_p;
          var disocc = true;
          if (prev_cp.w > 1e-4) {
            let prev_ndc = prev_cp.xyz / prev_cp.w;
            let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
            if (prev_uv.x >= 0.0 && prev_uv.x <= 1.0 && prev_uv.y >= 0.0 && prev_uv.y <= 1.0) {
              let g_dims = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
              let hp = clamp(vec2<i32>(prev_uv * vec2<f32>(g_dims)), vec2<i32>(0), g_dims - vec2<i32>(1));
              let pg = textureLoad(t_gi_geom_hist, hp, 0);
              let exp_prev_d = max(length(wp - u_lumen.prev_cam_pos.xyz), 0.1);
              let vdir = normalize(u_lumen.cam_pos_maxdist.xyz - wp);
              let ndv = clamp(dot(wn, vdir), 0.0, 1.0);
              let d_tol = exp_prev_d * 0.015 / max(mix(0.1, 1.0, ndv), 0.1);
              if (pg.z > 1e-3 && abs(pg.z - exp_prev_d) < d_tol && dot(wn, oct_decode(pg.xy)) >= 0.7071 && pg.w >= 4.0) {
                disocc = false;
              }
            }
          }
          if (disocc) {
            valid = 2.0;
          }
        }
      }
    }
    wg_probe_pos_depth = vec4<f32>(wp, cam_d);
    wg_probe_norm_valid = vec4<f32>(wn, valid);
    textureStore(out_sp_hdr0, probe_coord, wg_probe_pos_depth);
    textureStore(out_sp_hdr1, probe_coord, wg_probe_norm_valid);
  }
  workgroupBarrier();

  if (wg_probe_norm_valid.w < 0.5) {
    textureStore(out_sp_oct, oct_px, vec4<f32>(0.0));
    return;
  }

  let wp = wg_probe_pos_depth.xyz;
  let wn = wg_probe_norm_valid.xyz;
  let frame_u = u32(u_lumen.screen_frame.z);
  let jit = lumen_probe_jitter(probe_coord, lid.xy, frame_u);
  let oct_e = ((vec2<f32>(lid.xy) + mix(vec2<f32>(0.15), vec2<f32>(0.85), jit)) / 8.0) * 2.0 - vec2<f32>(1.0);
  let rd = oct_decode(oct_e);

  // Skip lower hemisphere directions behind the surface (saves 50% of all GI rays!)
  if (dot(rd, wn) <= -0.12) {
    textureStore(out_sp_oct, oct_px, vec4<f32>(0.0, 0.0, 0.0, 0.0));
    return;
  }

  let origin = wp + wn * 0.012;
  let sun_dir = normalize(u_lumen.sun_dir_intensity.xyz);
  let sun_int = max(u_lumen.sun_dir_intensity.w, 0.0);
  let sun_col = u_lumen.sun_color_bounce.rgb;
  let sky_col = u_lumen.sky_color_intensity.rgb;
  let sky_int = u_lumen.sky_color_intensity.w;
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
  let hwrt_on = u_lumen.probe_grid.z > 0.5;

  // Tier 1: Fast Screen-Space HZB Trace (textured curtains/banners/floor bounce with real albedo!)
  let ss_dist = min(max_dist, 6.5);
  let ss = trace_screen_space_hzb(origin, rd, ss_dist, jit.x, 16, u_lumen, t_depth, t_hzb);
  if (ss.hit) {
    let n_dims_ss = vec2<i32>(textureDimensions(t_normal, 0));
    let snp_ss = clamp(vec2<i32>(ss.uv * vec2<f32>(n_dims_ss)), vec2<i32>(0), n_dims_ss - vec2<i32>(1));
    let raw_sn_ss = textureLoad(t_normal, snp_ss, 0).xyz;
    let ss_hit_n = lumen_decode_normal(raw_sn_ss, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
    if (dot(raw_sn_ss, raw_sn_ss) > 1e-4 && dot(ss_hit_n, -rd) > -0.10) {
      let sc = textureSampleLevel(t_scene_color, s_lin, ss.uv, 0.0).rgb;
      let d_dims_ss = vec2<i32>(textureDimensions(t_depth, 0));
      let sdp_ss = clamp(vec2<i32>(ss.uv * vec2<f32>(d_dims_ss)), vec2<i32>(0), d_dims_ss - vec2<i32>(1));
      let sd_ss = textureLoad(t_depth, sdp_ss, 0);
      let sduv_ss = (vec2<f32>(sdp_ss) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims_ss), vec2<f32>(1.0));
      let ss_hit_pos = select(origin + rd * ss.hit_dist, lumen_reconstruct_world(sduv_ss, sd_ss, u_lumen.inv_view_proj), sd_ss > 0.0);
      var hit_gi = vec3<f32>(0.0);
      var used_prev_gi = false;
      if (u_lumen.refl_params.w > 0.5) {
        let prev_hclip = u_lumen.prev_view_proj * vec4<f32>(ss_hit_pos, 1.0);
        if (prev_hclip.w > 1e-4) {
          let prev_hndc = prev_hclip.xyz / prev_hclip.w;
          let prev_huv = vec2<f32>(prev_hndc.x * 0.5 + 0.5, 0.5 - prev_hndc.y * 0.5);
          if (prev_huv.x > 0.005 && prev_huv.x < 0.995 && prev_huv.y > 0.005 && prev_huv.y < 0.995) {
            // UE 5.8.1 LumenScreenProbeTracing.usf:46 HistoryDepthTestRelativeThickness:
            // Validate depth, normal & convergence in t_gi_geom_hist before borrowing t_gi_prev,
            // so newly disoccluded / occluded hits fall back cleanly to the World Radiance Cache!
            let g_dims_ss = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
            let ghp_ss = clamp(vec2<i32>(prev_huv * vec2<f32>(g_dims_ss)), vec2<i32>(0), g_dims_ss - vec2<i32>(1));
            let pg_ss = textureLoad(t_gi_geom_hist, ghp_ss, 0);
            let exp_d_ss = max(length(ss_hit_pos - u_lumen.prev_cam_pos.xyz), 0.1);
            if (
              pg_ss.z > 1e-3 &&
              abs(pg_ss.z - exp_d_ss) < exp_d_ss * 0.04 &&
              dot(ss_hit_n, oct_decode(pg_ss.xy)) >= 0.5 &&
              pg_ss.w >= 1.0
            ) {
              hit_gi = textureSampleLevel(t_gi_prev, s_lin, prev_huv, 0.0).rgb;
              used_prev_gi = true;
            }
          }
        }
      }
      if (!used_prev_gi) {
        let rc_fb = sample_rc_sh(t_rc_sh, t_rc_oct, ss_hit_pos, ss_hit_n, u_lumen);
        hit_gi = rc_fb.rgb;
      }
      let hit_albedo = textureSampleLevel(t_diffuse, s_lin, ss.uv, 0.0).rgb;
      // UE 5.8.1 LumenScreenProbeFiltering.usf:80-85: uniform MaxRayIntensity = 10.0 on ALL rays!
      let hit_rad = lumen_clamp_ray_intensity(sc + hit_albedo * hit_gi * 0.85, 10.0);
      textureStore(out_sp_oct, oct_px, vec4<f32>(hit_rad, clamp(ss.hit_dist / max_dist, 0.002, 1.0)));
      return;
    }
  }

  // Tier 2: Hardware Ray Query against TLAS + World Radiance Cache recursive multi-bounce
  var rad = vec3<f32>(0.0);
  var hit_t = max_dist;
  if (hwrt_on) {
    var rq: ray_query;
    rayQueryInitialize(
      &rq,
      scene_tlas,
      RayDesc(0x01u, 0xffu, 0.008, max_dist, origin, rd),
    );
    rayQueryProceed(&rq);
    let hit = rayQueryGetCommittedIntersection(&rq);
    if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
      rad = lumen_sky_radiance(rd, sky_col, sky_int, sun_dir, sun_col);
    } else {
      hit_t = hit.t;
      let inst_idx = hit.instance_custom_data;
      if (inst_idx < arrayLength(&rt_instances)) {
        let inst = rt_instances[inst_idx];
        let albedo = rt_effective_albedo(inst.albedo_roughness.rgb);
        let emissive = inst.emissive_metallic.rgb;
        let hit_pos = origin + rd * hit.t;
        let hit_ns = fetch_hit_world_normal_sided(inst, hit.primitive_index, rd, arrayLength(&rt_triangles));
        let hit_n = hit_ns.xyz;
        if (hit_ns.w > 0.5) {
          rad = vec3<f32>(0.0);
        } else {
          let ndl = max(dot(hit_n, sun_dir), 0.0);
          var direct = vec3<f32>(0.0);
          if (ndl > 0.002 && sun_int > 0.001) {
            let sh_vis = trace_hwrt_shadow(hit_pos + hit_n * 0.012, sun_dir, max_dist);
            direct = (albedo / PI) * sun_col * sun_int * ndl * sh_vis;
          }
          // Multi-bounce from visibility-tested 3D World Radiance Cache SH (no unoccluded sky fill!).
          let rc_mb = sample_rc_sh(t_rc_sh, t_rc_oct, hit_pos, hit_n, u_lumen);
          rad = emissive + direct + albedo * (rc_mb.rgb * 0.85);
        }
      }
    }
  } else {
    // Tier 3: Software fallback (H toggled OFF) — visibility-tested World Radiance Cache or Sky
    let rc_dir = sample_rc_oct_dir(t_rc_sh, t_rc_oct, wp, wn, rd, u_lumen);
    rad = select(lumen_sky_radiance(rd, sky_col, sky_int, sun_dir, sun_col), rc_dir.rgb, rc_dir.a > 0.02);
  }

  // UE 5.8.1 LumenScreenProbeFiltering.usf:80-85: hue-preserving MaxRayIntensity = 10.0 firefly clamp.
  let clamped = lumen_clamp_ray_intensity(rad, 10.0);
  textureStore(out_sp_oct, oct_px, vec4<f32>(clamped, clamp(hit_t / max_dist, 0.002, 1.0)));
}
`;

// Pass 4B: UE 5.8.1 LumenScreenProbeFiltering.usf:297-511 ScreenProbeFilterGatherTracesCS
// 4-cardinal-neighbor spatial filter on the 8x8 octahedral radiance atlas BEFORE SH projection
// and rough specular, using depth relative-difference weight and hit-distance clamped parallax angle.
export const WGSL_LUMEN_SP_FILTER_OCT = /* wgsl */ `
${LUMEN_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_sp_oct_in: texture_2d<f32>;
@group(0) @binding(2) var t_sp_hdr0: texture_2d<f32>;
@group(0) @binding(3) var t_sp_hdr1: texture_2d<f32>;
@group(0) @binding(4) var out_sp_oct: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let pc = vec2<i32>(wid.xy);
  if (pc.x >= grid_w || pc.y >= grid_h) {
    return;
  }
  let oct_px = pc * 8 + vec2<i32>(lid.xy);
  let c1 = textureLoad(t_sp_hdr1, pc, 0);
  let cs = textureLoad(t_sp_oct_in, oct_px, 0);
  if (c1.w < 0.5 || cs.a <= 0.0005) {
    textureStore(out_sp_oct, oct_px, cs);
    return;
  }
  let c0 = textureLoad(t_sp_hdr0, pc, 0);
  let cp = c0.xyz;
  let c_depth = max(c0.w, 0.25);
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
  let oct_e = ((vec2<f32>(lid.xy) + vec2<f32>(0.5)) / 8.0) * 2.0 - vec2<f32>(1.0);
  let cone_dir = oct_decode(oct_e);
  let inv_max_angle = 1.0 / (22.0 * PI / 180.0);

  let b_disocc = c1.w > 1.5;
  var rad_sum = cs.rgb;
  var w_sum = 1.0;
  // Isotropic 8-neighbor (4 cardinal + 4 diagonal) kernel on converged probes; expand to 12
  // neighbors (+-2 cardinal) on disoccluded / low-history probes.
  var offsets = array<vec2<i32>, 12>(
    vec2<i32>(-1, 0),
    vec2<i32>(1, 0),
    vec2<i32>(0, -1),
    vec2<i32>(0, 1),
    vec2<i32>(-1, 1),
    vec2<i32>(1, 1),
    vec2<i32>(-1, -1),
    vec2<i32>(1, -1),
    vec2<i32>(-2, 0),
    vec2<i32>(2, 0),
    vec2<i32>(0, -2),
    vec2<i32>(0, 2),
  );
  let tap_count = select(8, 12, b_disocc);
  for (var i = 0; i < tap_count; i = i + 1) {
    let nc = pc + offsets[i];
    if (nc.x < 0 || nc.x >= grid_w || nc.y < 0 || nc.y >= grid_h) {
      continue;
    }
    let n1 = textureLoad(t_sp_hdr1, nc, 0);
    if (n1.w < 0.5) {
      continue;
    }
    let norm_dot = dot(c1.xyz, n1.xyz);
    if (norm_dot <= 0.15) {
      continue;
    }
    let ns = textureLoad(t_sp_oct_in, nc * 8 + vec2<i32>(lid.xy), 0);
    if (ns.a <= 0.0005) {
      continue;
    }
    let n0 = textureLoad(t_sp_hdr0, nc, 0);
    // Mutual coplanar plane distance (never radial camera distance, which zeroes out grazing ceilings/walls!)
    let rel_d = max(abs(dot(n0.xyz - cp, c1.xyz)), abs(dot(cp - n0.xyz, n1.xyz))) / c_depth;
    let pos_w = exp2(-1000.0 * rel_d * rel_d);
    if (pos_w <= 1e-4) {
      continue;
    }
    var angle_w = 1.0;
    if (!b_disocc) {
      // UE 5.8.1 LumenScreenProbeFiltering.usf:358-374: hit-distance clamped parallax angle weight.
      let n_hit_d = min(ns.a, cs.a) * max_dist;
      let n_hit_pos = n0.xyz + cone_dir * n_hit_d;
      let to_hit = n_hit_pos - cp;
      let to_hit_len = length(to_hit);
      if (to_hit_len > 1e-4) {
        let n_angle = acos(clamp(dot(to_hit / to_hit_len, cone_dir), -1.0, 1.0));
        angle_w = 1.0 - clamp(n_angle * inv_max_angle, 0.0, 1.0);
      }
    }
    let dist_w = select(select(0.55, 0.78, i < 8), 1.0, i < 4);
    let w = pos_w * angle_w * (norm_dot * norm_dot) * dist_w;
    if (w > 1e-4) {
      rad_sum += ns.rgb * w;
      w_sum += w;
    }
  }
  textureStore(out_sp_oct, oct_px, vec4<f32>(rad_sum / w_sum, cs.a));
}
`;

// Pass 3: Project each Screen Probe's 8x8 octahedral radiance into L1 SH (4 RGBA16F texels)
export const WGSL_LUMEN_SP_PROJECT_SH = /* wgsl */ `
${LUMEN_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_sp_oct: texture_2d<f32>;
@group(0) @binding(2) var t_sp_hdr1: texture_2d<f32>;
@group(0) @binding(3) var out_sp_sh_raw: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let pc = vec2<i32>(gid.xy);
  if (pc.x >= grid_w || pc.y >= grid_h) {
    return;
  }
  let hdr1 = textureLoad(t_sp_hdr1, pc, 0);
  if (hdr1.w < 0.5) {
    textureStore(out_sp_sh_raw, vec2<i32>(pc.x * 4 + 0, pc.y), vec4<f32>(0.0));
    textureStore(out_sp_sh_raw, vec2<i32>(pc.x * 4 + 1, pc.y), vec4<f32>(0.0));
    textureStore(out_sp_sh_raw, vec2<i32>(pc.x * 4 + 2, pc.y), vec4<f32>(0.0));
    textureStore(out_sp_sh_raw, vec2<i32>(pc.x * 4 + 3, pc.y), vec4<f32>(0.0));
    return;
  }
  let wn = hdr1.xyz;
  var irr_sum = vec3<f32>(0.0);
  var grad_x = vec3<f32>(0.0);
  var grad_y = vec3<f32>(0.0);
  var grad_z = vec3<f32>(0.0);
  var nd_sum = 0.0;
  var ao_sum = 0.0;
  let base = pc * 8;
  // Exact cosine-convolved hemisphere irradiance E(wn)/PI + tangent directional derivative
  // for normal-map / bent-normal perturbations (zero grazing-angle SH1 ringing!).
  for (var oy = 0; oy < 8; oy = oy + 1) {
    for (var ox = 0; ox < 8; ox = ox + 1) {
      let s = textureLoad(t_sp_oct, base + vec2<i32>(ox, oy), 0);
      if (s.a <= 0.0005) {
        continue;
      }
      let e = ((vec2<f32>(f32(ox), f32(oy)) + vec2<f32>(0.5)) / 8.0) * 2.0 - vec2<f32>(1.0);
      let d = oct_decode(e);
      let nd = max(dot(d, wn), 0.0);
      if (nd <= 0.001) {
        continue;
      }
      irr_sum += s.rgb * nd;
      let dt = d - wn * nd;
      grad_x += s.rgb * dt.x;
      grad_y += s.rgb * dt.y;
      grad_z += s.rgb * dt.z;
      ao_sum += smoothstep(0.01, 0.14, s.a) * nd;
      nd_sum += nd;
    }
  }
  let inv_nd = 1.0 / max(nd_sum, 1e-4);
  let ao = clamp(ao_sum * inv_nd, 0.2, 1.0);
  textureStore(out_sp_sh_raw, vec2<i32>(pc.x * 4 + 0, pc.y), vec4<f32>(irr_sum * inv_nd, ao));
  textureStore(out_sp_sh_raw, vec2<i32>(pc.x * 4 + 1, pc.y), vec4<f32>(grad_x * inv_nd, 1.0));
  textureStore(out_sp_sh_raw, vec2<i32>(pc.x * 4 + 2, pc.y), vec4<f32>(grad_y * inv_nd, 0.0));
  textureStore(out_sp_sh_raw, vec2<i32>(pc.x * 4 + 3, pc.y), vec4<f32>(grad_z * inv_nd, 0.0));
}
`;

// Pass 4: Depth-Plane & Normal-Aware 3x3 Spatial Filter across Screen-Probe SH1
export const WGSL_LUMEN_SP_FILTER_SH = /* wgsl */ `
${LUMEN_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_sp_sh_raw: texture_2d<f32>;
@group(0) @binding(2) var t_sp_hdr0: texture_2d<f32>;
@group(0) @binding(3) var t_sp_hdr1: texture_2d<f32>;
@group(0) @binding(4) var out_sp_sh_filt: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let pc = vec2<i32>(gid.xy);
  if (pc.x >= grid_w || pc.y >= grid_h) {
    return;
  }
  let c0 = textureLoad(t_sp_hdr0, pc, 0);
  let c1 = textureLoad(t_sp_hdr1, pc, 0);
  if (c1.w < 0.5) {
    textureStore(out_sp_sh_filt, vec2<i32>(pc.x * 4 + 0, pc.y), vec4<f32>(0.0));
    textureStore(out_sp_sh_filt, vec2<i32>(pc.x * 4 + 1, pc.y), vec4<f32>(0.0));
    textureStore(out_sp_sh_filt, vec2<i32>(pc.x * 4 + 2, pc.y), vec4<f32>(0.0));
    textureStore(out_sp_sh_filt, vec2<i32>(pc.x * 4 + 3, pc.y), vec4<f32>(0.0));
    return;
  }
  let cp = c0.xyz;
  let cn = c1.xyz;
  let cam_dist = max(c0.w, 0.25);

  var s0 = vec4<f32>(0.0);
  var sx = vec3<f32>(0.0);
  var sy = vec3<f32>(0.0);
  var sz = vec3<f32>(0.0);
  var w_sum = 0.0;

  // 5x5 coplanar bilateral SH filter across probe grid (removes radial camera distance bias on grazing planes).
  for (var dy = -2; dy <= 2; dy = dy + 1) {
    for (var dx = -2; dx <= 2; dx = dx + 1) {
      let nc = pc + vec2<i32>(dx, dy);
      if (nc.x < 0 || nc.x >= grid_w || nc.y < 0 || nc.y >= grid_h) {
        continue;
      }
      let n1 = textureLoad(t_sp_hdr1, nc, 0);
      if (n1.w < 0.5) {
        continue;
      }
      let norm_dot = clamp(dot(cn, n1.xyz), 0.0, 1.0);
      if (norm_dot <= 0.15) {
        continue;
      }
      let n0 = textureLoad(t_sp_hdr0, nc, 0);
      let plane_d = max(abs(dot(n0.xyz - cp, cn)), abs(dot(cp - n0.xyz, n1.xyz))) / cam_dist;
      let w_plane = exp2(-1500.0 * plane_d * plane_d);
      let w_norm = norm_dot * norm_dot * norm_dot;
      let w_sp = exp(-f32(dx * dx + dy * dy) * 0.35);
      let w = w_sp * w_plane * w_norm;
      if (w < 1e-4) {
        continue;
      }
      s0 += textureLoad(t_sp_sh_raw, vec2<i32>(nc.x * 4 + 0, nc.y), 0) * w;
      sx += textureLoad(t_sp_sh_raw, vec2<i32>(nc.x * 4 + 1, nc.y), 0).rgb * w;
      sy += textureLoad(t_sp_sh_raw, vec2<i32>(nc.x * 4 + 2, nc.y), 0).rgb * w;
      sz += textureLoad(t_sp_sh_raw, vec2<i32>(nc.x * 4 + 3, nc.y), 0).rgb * w;
      w_sum += w;
    }
  }
  let inv_w = 1.0 / max(w_sum, 1e-4);
  textureStore(out_sp_sh_filt, vec2<i32>(pc.x * 4 + 0, pc.y), s0 * inv_w);
  textureStore(out_sp_sh_filt, vec2<i32>(pc.x * 4 + 1, pc.y), vec4<f32>(sx * inv_w, 1.0));
  textureStore(out_sp_sh_filt, vec2<i32>(pc.x * 4 + 2, pc.y), vec4<f32>(sy * inv_w, 0.0));
  textureStore(out_sp_sh_filt, vec2<i32>(pc.x * 4 + 3, pc.y), vec4<f32>(sz * inv_w, 0.0));
}
`;

// Pass 5: Full-Res Screen-Probe Bilateral Interpolate (or Irradiance Field) + Half-Res Short-Range AO + Temporal
export const WGSL_LUMEN_GI_RESOLVE = /* wgsl */ `
enable wgpu_ray_query;

${LUMEN_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_normal: texture_2d<f32>;
@group(0) @binding(3) var t_sp_sh: texture_2d<f32>;
@group(0) @binding(4) var t_sp_hdr0: texture_2d<f32>;
@group(0) @binding(5) var t_sp_hdr1: texture_2d<f32>;
@group(0) @binding(6) var t_rc_sh: texture_2d<f32>;
@group(0) @binding(7) var t_gi_hist: texture_2d<f32>;
@group(0) @binding(8) var out_gi: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var t_gi_geom_hist: texture_2d<f32>;
@group(0) @binding(10) var out_gi_geom: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var t_rc_oct: texture_2d<f32>;
@group(0) @binding(12) var t_hzb: texture_2d<f32>;
@group(0) @binding(13) var scene_tlas: acceleration_structure;

${LUMEN_RC_HWRT_SAMPLING_WGSL}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let out_dims = vec2<i32>(textureDimensions(out_gi));
  if (i32(gid.x) >= out_dims.x || i32(gid.y) >= out_dims.y) {
    return;
  }
  let px = vec2<i32>(gid.xy);
  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  if (mode_code == 0u) {
    textureStore(out_gi, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    textureStore(out_gi_geom, px, vec4<f32>(0.0));
    return;
  }

  let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(out_dims), vec2<f32>(1.0));
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    textureStore(out_gi, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    textureStore(out_gi_geom, px, vec4<f32>(0.0));
    return;
  }

  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    textureStore(out_gi, px, vec4<f32>(0.0, 0.0, 0.0, 1.0));
    textureStore(out_gi_geom, px, vec4<f32>(0.0));
    return;
  }
  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
  let cam_dist_now = length(wp - u_lumen.cam_pos_maxdist.xyz);
  let view_dir = normalize(u_lumen.cam_pos_maxdist.xyz - wp);
  let ndv = clamp(dot(wn, view_dir), 0.0, 1.0);
  let hzb_dims = vec2<i32>(textureDimensions(t_hzb, 0));
  let hzb_p = clamp(dp / 2, vec2<i32>(0), hzb_dims - vec2<i32>(1));
  let short_ao = clamp(textureLoad(t_hzb, hzb_p, 0).b, 0.50, 1.0);
  let bent_n = wn;

  var curr_irr = vec3<f32>(0.0);
  var macro_irr = vec3<f32>(0.0);
  var macro_taps = 0.0;
  var probe_ao = 1.0;
  var lighting_valid = true;

  if (mode_code == 1u) {
    // Mode 1: Direct 3D World Radiance Cache Irradiance Field (HWRT segment LOS + exact 8x8 oct cosine hemisphere).
    let rc = sample_rc_irradiance_field(t_rc_sh, t_rc_oct, wp, wn, bent_n, u_lumen);
    curr_irr = rc.rgb;
    macro_irr = curr_irr;
    macro_taps = 4.0;
  } else {
    // UE 5.8.1 LumenScreenProbeGather.usf:152-215: subtract GetScreenTileJitter so the 2x2
    // probe bilinear lattice aligns exactly with the jittered probe positions every frame!
    let grid_w = i32(u_lumen.probe_grid.x + 0.5);
    let grid_h = i32(u_lumen.probe_grid.y + 0.5);
    let frame_u = u32(u_lumen.screen_frame.z);
    let tile_jit = vec2<f32>(lumen_screen_tile_jitter(frame_u));
    // Exact C0-continuous probe-center bilinear lattice (probe pc sits at pixel center pc*16 + tile_jit + 0.5).
    let probe_f = (depth_uv * vec2<f32>(d_dims) - (tile_jit + vec2<f32>(0.5))) / 16.0;
    let base = clamp(vec2<i32>(floor(probe_f)), vec2<i32>(0), max(vec2<i32>(grid_w - 2, grid_h - 2), vec2<i32>(0)));
    let frac = clamp(probe_f - vec2<f32>(base), vec2<f32>(0.0), vec2<f32>(1.0));
    let cam_dist = max(cam_dist_now, 0.25);

    var irr_sum = vec3<f32>(0.0);
    var ao_sum = 0.0;
    var w_sum = 0.0;
    var fb_irr = vec3<f32>(0.0);
    var fb_ao = 0.0;
    var fb_w = 0.0;
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - frac.x, frac.x, dx == 1);
        let pc = clamp(base + vec2<i32>(dx, dy), vec2<i32>(0), vec2<i32>(grid_w - 1, grid_h - 1));
        let h1 = textureLoad(t_sp_hdr1, pc, 0);
        if (h1.w < 0.5) {
          continue;
        }
        let h0 = textureLoad(t_sp_hdr0, pc, 0);
        let plane_d = abs(dot(h0.xyz - wp, wn));
        let rel_sq = (plane_d / cam_dist) * (plane_d / cam_dist);
        let norm_w = smoothstep(0.02, 0.40, dot(wn, h1.xyz));
        let w_strict = wx * wy * exp2(-10000.0 * rel_sq) * norm_w;
        let w_relax = wx * wy * exp2(-1000.0 * rel_sq) * norm_w;
        if (w_relax <= 1e-4) {
          continue;
        }
        let p0 = textureLoad(t_sp_sh, vec2<i32>(pc.x * 4 + 0, pc.y), 0);
        let gx = textureLoad(t_sp_sh, vec2<i32>(pc.x * 4 + 1, pc.y), 0);
        let gy = textureLoad(t_sp_sh, vec2<i32>(pc.x * 4 + 2, pc.y), 0);
        let gz = textureLoad(t_sp_sh, vec2<i32>(pc.x * 4 + 3, pc.y), 0);
        let dn = bent_n - h1.xyz;
        let lin_irr = clamp(
          p0.rgb + (gx.rgb * dn.x + gy.rgb * dn.y + gz.rgb * dn.z),
          p0.rgb * 0.25,
          p0.rgb * 2.0 + vec3<f32>(0.02),
        );
        if (w_strict > 1e-5) {
          irr_sum += lin_irr * w_strict;
          ao_sum += p0.a * w_strict;
          w_sum += w_strict;
        }
        fb_irr += lin_irr * w_relax;
        fb_ao += p0.a * w_relax;
        fb_w += w_relax;
      }
    }
    if (w_sum > 0.01) {
      curr_irr = irr_sum / w_sum;
      probe_ao = ao_sum / w_sum;
    } else if (fb_w > 0.01) {
      curr_irr = fb_irr / fb_w;
      probe_ao = fb_ao / fb_w;
    } else {
      let rc = sample_rc_sh(t_rc_sh, t_rc_oct, wp, wn, u_lumen);
      curr_irr = rc.rgb;
      probe_ao = 1.0;
      lighting_valid = false;
    }
    // Sample 4 outer coplanar diagonal screen probes (+-32px macro footprint on top of 5x5 SH filter)
    // to distinguish macroscopic light/emissive Step-OFF / Step-ON from local stochastic probe jitter.
    var m_sum = curr_irr * select(0.0, 1.0, lighting_valid);
    var m_w = select(0.0, 1.0, lighting_valid);
    let m_offs = array<vec2<i32>, 4>(
      vec2<i32>(-1, -1), vec2<i32>(2, -1),
      vec2<i32>(-1, 2), vec2<i32>(2, 2),
    );
    for (var mk = 0; mk < 4; mk = mk + 1) {
      let mpc = clamp(base + m_offs[mk], vec2<i32>(0), vec2<i32>(grid_w - 1, grid_h - 1));
      let mh1 = textureLoad(t_sp_hdr1, mpc, 0);
      if (mh1.w < 0.5 || dot(wn, mh1.xyz) < 0.85) {
        continue;
      }
      let mh0 = textureLoad(t_sp_hdr0, mpc, 0);
      if (abs(dot(mh0.xyz - wp, wn)) > cam_dist * 0.06) {
        continue;
      }
      let mp0 = textureLoad(t_sp_sh, vec2<i32>(mpc.x * 4 + 0, mpc.y), 0);
      m_sum += mp0.rgb;
      m_w += 1.0;
    }
    if (m_w > 0.5) {
      macro_irr = m_sum / m_w;
      macro_taps = m_w;
    }
  }

  let combined_ao = clamp(short_ao * mix(0.92, 1.0, probe_ao), 0.45, 1.0);
  var out_val = vec4<f32>(curr_irr, combined_ao);
  var num_frames = 0.0;

  // UE 5.8.1 LumenScreenProbeGatherTemporal.usf:481-537 + StochasticLightingTileClassification.usf:938-1085:
  // Unjittered ClipToPrevClip reprojection at exact depth_uv + half-res scaled grazing-angle depth
  // test + normal test + BilinearWeight > 0.01 tap cull + per-pixel NumFramesAccumulated.
  if (u_lumen.refl_params.w > 0.5) {
    let ndc_curr = vec4<f32>(depth_uv.x * 2.0 - 1.0, (1.0 - depth_uv.y) * 2.0 - 1.0, depth, 1.0);
    let prev_clip = u_lumen.clip_to_prev_clip * ndc_curr;
    if (prev_clip.w > 1e-4) {
      let prev_ndc = prev_clip.xyz / prev_clip.w;
      let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
      if (prev_uv.x >= 0.0 && prev_uv.x <= 1.0 && prev_uv.y >= 0.0 && prev_uv.y <= 1.0) {
        let expected_prev_dist = max(length(wp - u_lumen.prev_cam_pos.xyz), 0.1);
        let dither = lumen_ign(vec2<f32>(px), u_lumen.screen_frame.z);
        // Exact UE 5.8.1 StochasticLightingTileClassification.usf:948-955 full-res depth threshold.
        let depth_thresh = expected_prev_dist * 0.015 * mix(0.5, 1.5, dither) / max(mix(0.1, 1.0, ndv), 0.1);
        let hf = prev_uv * vec2<f32>(out_dims) - vec2<f32>(0.5);
        let hbase = vec2<i32>(floor(hf));
        let hfrac = clamp(fract(hf), vec2<f32>(0.0), vec2<f32>(1.0));
        var h_sum = vec4<f32>(0.0);
        var h_frames = 0.0;
        var h_w_sum = 0.0;
        for (var hy = 0; hy <= 1; hy = hy + 1) {
          let wy = select(1.0 - hfrac.y, hfrac.y, hy == 1);
          for (var hx = 0; hx <= 1; hx = hx + 1) {
            let wx = select(1.0 - hfrac.x, hfrac.x, hx == 1);
            let bilin_w = wx * wy;
            if (bilin_w <= 0.01) {
              continue;
            }
            let hp = clamp(hbase + vec2<i32>(hx, hy), vec2<i32>(0), out_dims - vec2<i32>(1));
            let pg = textureLoad(t_gi_geom_hist, hp, 0);
            if (pg.z <= 1e-3) {
              continue;
            }
            let prev_n = oct_decode(pg.xy);
            if (abs(pg.z - expected_prev_dist) >= depth_thresh || dot(wn, prev_n) < 0.7071) {
              continue;
            }
            h_sum += textureLoad(t_gi_hist, hp, 0) * bilin_w;
            h_frames += pg.w * bilin_w;
            h_w_sum += bilin_w;
          }
        }
        if (h_w_sum > 1e-4) {
          let hist = h_sum / h_w_sum;
          let uv_motion = length(prev_uv - depth_uv);
          let steady_cap = select(24.0, 12.0, mode_code == 1u);
          let max_frames = mix(steady_cap, min(steady_cap, 10.0), clamp(uv_motion * 300.0, 0.0, 1.0));
          num_frames = min((h_frames / h_w_sum) + 1.0, max_frames);

          // Reactive Luma Discrepancy Clamp: accelerate temporal blend & reset accumulated frame
          // weight only when both local and macro-neighborhood irradiance consistently step away
          // from slow history (abrupt light/emissive Step-OFF / Step-ON without resetHistory),
          // preserving full 24-frame steady-state PSNR and low stationary boiling.
          var react = 0.0;
          if (lighting_valid && macro_taps > 0.5 && u32(u_lumen.screen_frame.z) >= 28u && num_frames >= 1.5) {
            let curr_luma = lumen_luma(curr_irr);
            let macro_luma = lumen_luma(macro_irr);
            let hist_luma = lumen_luma(hist.rgb);
            let diff_curr = curr_luma - hist_luma;
            let diff_macro = macro_luma - hist_luma;
            if (diff_curr * diff_macro > 0.0) {
              let denom = max(max(max(curr_luma, macro_luma), hist_luma), 0.006);
              let consistent_rel = min(abs(diff_curr), abs(diff_macro)) / denom;
              let sp_lo = select(0.25, 0.16, macro_taps >= 2.5);
              let sp_hi = select(0.46, 0.32, macro_taps >= 2.5);
              let lo_t = select(sp_lo, 0.06, mode_code == 1u);
              let hi_t = select(sp_hi, 0.18, mode_code == 1u);
              react = smoothstep(lo_t, hi_t, consistent_rel);
            }
          }
          num_frames = mix(num_frames, 1.0, react);
          // UE 5.8.1 GatherTemporal.usf:524-530: if probe upsample fell back on this frame,
          // lean on converged history (1 / (1 + 4 * NumFrames)) instead of flashing RC fallback.
          let fast_alpha = select(0.68, 0.78, mode_code == 1u);
          let alpha = select(
            mix(1.0 / (1.0 + num_frames), fast_alpha, react),
            1.0 / (1.0 + 4.0 * num_frames),
            !lighting_valid && num_frames >= 1.0,
          );
          out_val = vec4<f32>(mix(hist.rgb, curr_irr, alpha), mix(hist.a, combined_ao, alpha));
        }
      }
    }
  }
  textureStore(out_gi, px, out_val);
  textureStore(out_gi_geom, px, vec4<f32>(oct_encode(wn), cam_dist_now, num_frames));
}
`;

// Pass 6: Half-Res UE5 Lumen Reflections (Dedicated GGX Trace + Screen-Probe Rough Specular)
export const WGSL_LUMEN_REFL_TRACE_V2 = /* wgsl */ `
enable wgpu_ray_query;

${LUMEN_SHARED_COMMON_WGSL}
${SCREEN_SPACE_TRACE_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var scene_tlas: acceleration_structure;
@group(0) @binding(2) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(3) var<storage, read> rt_triangles: array<vec4<f32>>;
@group(0) @binding(4) var t_depth: texture_depth_2d;
@group(0) @binding(5) var t_hzb: texture_2d<f32>;
@group(0) @binding(6) var t_normal: texture_2d<f32>;
@group(0) @binding(7) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(8) var t_scene_color: texture_2d<f32>;
@group(0) @binding(9) var t_rc_sh: texture_2d<f32>;
@group(0) @binding(10) var t_rc_oct: texture_2d<f32>;
@group(0) @binding(11) var s_lin: sampler;
@group(0) @binding(12) var out_refl: texture_storage_2d<rgba16float, write>;
@group(0) @binding(13) var t_sp_oct: texture_2d<f32>;
@group(0) @binding(14) var t_sp_hdr0: texture_2d<f32>;
@group(0) @binding(15) var t_sp_hdr1: texture_2d<f32>;
@group(0) @binding(16) var t_diffuse: texture_2d<f32>;
@group(0) @binding(17) var t_gi_prev: texture_2d<f32>;
@group(0) @binding(18) var t_sp_sh: texture_2d<f32>;
@group(0) @binding(19) var t_gi_geom_hist: texture_2d<f32>;

${LUMEN_RT_HELPERS_WGSL}

fn oct_wrap_8(c: vec2<i32>) -> vec2<i32> {
  var p = c;
  if (p.x < 0) {
    p.x = 0;
    p.y = 7 - clamp(p.y, 0, 7);
  } else if (p.x > 7) {
    p.x = 7;
    p.y = 7 - clamp(p.y, 0, 7);
  }
  if (p.y < 0) {
    p.y = 0;
    p.x = 7 - clamp(p.x, 0, 7);
  } else if (p.y > 7) {
    p.y = 7;
    p.x = 7 - clamp(p.x, 0, 7);
  }
  return p;
}

// Roughness-matched 3x3 octahedral specular lobe integration inside one 8x8 Screen Probe tile
// (UE LumenScreenProbeGather IntegrateSpecularLobe): averages 9 rays weighted by GGX/Phong lobe
// with Karis compression instead of reading 1 raw unfiltered oct texel that boils in 16x16 blocks.
fn sample_sp_oct_lobe(pc: vec2<i32>, dir: vec3<f32>, probe_n: vec3<f32>, roughness: f32) -> vec4<f32> {
  let dn = dot(dir, probe_n);
  let d_hemi = select(dir, normalize(dir + probe_n * (0.08 - dn)), dn < 0.08);
  let uv = clamp(oct_encode(d_hemi) * 0.5 + vec2<f32>(0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let center = clamp(vec2<i32>(uv * 8.0), vec2<i32>(0), vec2<i32>(7));
  let r2 = roughness * roughness;
  let lobe_exp = clamp(2.0 / max(r2 * r2, 0.05) - 2.0, 2.0, 24.0);
  let base = pc * 8;
  var sum_c = vec3<f32>(0.0);
  var w_sum = 0.0;
  for (var oy = -1; oy <= 1; oy = oy + 1) {
    for (var ox = -1; ox <= 1; ox = ox + 1) {
      let oc = oct_wrap_8(center + vec2<i32>(ox, oy));
      let s = textureLoad(t_sp_oct, base + oc, 0);
      if (s.a <= 0.0005) {
        continue;
      }
      let e = ((vec2<f32>(oc) + vec2<f32>(0.5)) / 8.0) * 2.0 - vec2<f32>(1.0);
      let od = oct_decode(e);
      let lobe_w = pow(max(dot(od, d_hemi), 0.0), lobe_exp);
      let sr = max(s.rgb, vec3<f32>(0.0));
      let sc = sr / (1.0 + dot(sr, vec3<f32>(0.2126, 0.7152, 0.0722)));
      let w = max(lobe_w, 0.02);
      sum_c += sc * w;
      w_sum += w;
    }
  }
  if (w_sum <= 1e-4) {
    return vec4<f32>(0.0);
  }
  let avg_c = sum_c / w_sum;
  let avg_rgb = avg_c / max(1.0 - dot(avg_c, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.02);
  return vec4<f32>(avg_rgb, 1.0);
}

// UE LumenScreenProbeGather.usf:1505-1562: bilateral 2x2 Screen-Probe directional rough specular,
// smoothly blending 3x3 octahedral lobe with 5x5 spatially filtered SH as roughness widens [0.40..0.80].
fn eval_screen_probe_rough_specular(
  uv: vec2<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  dominant: vec3<f32>,
  roughness: f32,
  u: LumenUniforms,
) -> vec3<f32> {
  let mode_code = u32(u.gi_params.z + 0.5);
  if (mode_code == 2u) {
    let grid_w = i32(u.probe_grid.x + 0.5);
    let grid_h = i32(u.probe_grid.y + 0.5);
    let frame_u = u32(u.screen_frame.z);
    let tile_jit = vec2<f32>(lumen_screen_tile_jitter(frame_u));
    let render_dims = max(u.screen_frame.xy, vec2<f32>(1.0));
    let probe_f = (uv * render_dims - (tile_jit + vec2<f32>(0.5))) / 16.0;
    let base = clamp(vec2<i32>(floor(probe_f)), vec2<i32>(0), max(vec2<i32>(grid_w - 2, grid_h - 2), vec2<i32>(0)));
    let frac = clamp(probe_f - vec2<f32>(base), vec2<f32>(0.0), vec2<f32>(1.0));
    let cam_dist = max(length(wp - u.cam_pos_maxdist.xyz), 0.25);
    let sh_blend = smoothstep(0.42, 0.78, roughness);
    var sum = vec3<f32>(0.0);
    var w_sum = 0.0;
    var fb_sum = vec3<f32>(0.0);
    var fb_w = 0.0;
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - frac.y, frac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - frac.x, frac.x, dx == 1);
        let pc = clamp(base + vec2<i32>(dx, dy), vec2<i32>(0), vec2<i32>(grid_w - 1, grid_h - 1));
        let h1 = textureLoad(t_sp_hdr1, pc, 0);
        if (h1.w < 0.5) {
          continue;
        }
        let h0 = textureLoad(t_sp_hdr0, pc, 0);
        let plane_d = abs(dot(h0.xyz - wp, wn));
        let rel_sq = (plane_d / cam_dist) * (plane_d / cam_dist);
        let norm_w = smoothstep(0.02, 0.40, dot(wn, h1.xyz));
        let w_strict = wx * wy * exp2(-10000.0 * rel_sq) * norm_w;
        let w_relax = wx * wy * exp2(-1000.0 * rel_sq) * norm_w;
        if (w_relax <= 1e-4) {
          continue;
        }
        let p0 = textureLoad(t_sp_sh, vec2<i32>(pc.x * 4 + 0, pc.y), 0);
        let gx = textureLoad(t_sp_sh, vec2<i32>(pc.x * 4 + 1, pc.y), 0);
        let gy = textureLoad(t_sp_sh, vec2<i32>(pc.x * 4 + 2, pc.y), 0);
        let gz = textureLoad(t_sp_sh, vec2<i32>(pc.x * 4 + 3, pc.y), 0);
        let dn = dominant - h1.xyz;
        let sh_rad = clamp(
          p0.rgb + (gx.rgb * dn.x + gy.rgb * dn.y + gz.rgb * dn.z),
          p0.rgb * 0.25,
          p0.rgb * 2.2 + vec3<f32>(0.02),
        );
        let s = sample_sp_oct_lobe(pc, dominant, h1.xyz, roughness);
        let probe_rad = select(sh_rad, mix(s.rgb, sh_rad, sh_blend), s.a > 0.5);
        if (w_strict > 1e-5) {
          sum += probe_rad * w_strict;
          w_sum += w_strict;
        }
        fb_sum += probe_rad * w_relax;
        fb_w += w_relax;
      }
    }
    if (w_sum > 0.01) {
      return sum / w_sum;
    }
    if (fb_w > 0.01) {
      return fb_sum / fb_w;
    }
  }
  let rc_dir = sample_rc_oct_dir(t_rc_sh, t_rc_oct, wp, wn, dominant, u);
  return select(vec3<f32>(0.0), rc_dir.rgb, rc_dir.a > 0.02);
}

fn sample_ggx_vndf(v_local: vec3<f32>, alpha: f32, u: vec2<f32>) -> vec3<f32> {
  let vh = normalize(vec3<f32>(alpha * v_local.x, alpha * v_local.y, max(v_local.z, 1e-4)));
  let lensq = vh.x * vh.x + vh.y * vh.y;
  let t1 = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(-vh.y, vh.x, 0.0) / sqrt(lensq), lensq > 1e-7);
  let t2 = cross(vh, t1);
  let r = sqrt(clamp(u.x, 0.0, 0.9999));
  let phi = 2.0 * PI * u.y;
  let p1 = r * cos(phi);
  var p2 = r * sin(phi);
  let s = 0.5 * (1.0 + vh.z);
  p2 = (1.0 - s) * sqrt(max(1.0 - p1 * p1, 0.0)) + s * p2;
  let nh = p1 * t1 + p2 * t2 + sqrt(max(1.0 - p1 * p1 - p2 * p2, 0.0)) * vh;
  return normalize(vec3<f32>(alpha * nh.x, alpha * nh.y, max(nh.z, 1e-4)));
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let out_dims = vec2<i32>(textureDimensions(out_refl));
  if (i32(gid.x) >= out_dims.x || i32(gid.y) >= out_dims.y) {
    return;
  }
  let px = vec2<i32>(gid.xy);
  if (u_lumen.refl_params.z < 0.5 || u_lumen.gi_params.z < 0.5) {
    textureStore(out_refl, px, vec4<f32>(0.0));
    return;
  }

  let uv = (vec2<f32>(px) + vec2<f32>(0.5)) / max(vec2<f32>(out_dims), vec2<f32>(1.0));
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    textureStore(out_refl, px, vec4<f32>(0.0));
    return;
  }

  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let mrp = clamp(vec2<i32>(uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
  let roughness = clamp(textureLoad(t_metal_rough, mrp, 0).g, 0.04, 1.0);
  // UE LumenScreenProbeGather: skip directional rough specular above 0.80 where GGX approaches cosine hemisphere GI.
  if (roughness >= 0.80) {
    textureStore(out_refl, px, vec4<f32>(0.0));
    return;
  }

  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    textureStore(out_refl, px, vec4<f32>(0.0));
    return;
  }
  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
  let view_dir = normalize(u_lumen.cam_pos_maxdist.xyz - wp);

  // UE LumenCombineReflectionsAlpha + physical near-field contact hardening up to r < 0.68:
  // preserves sharp hit_d -> 0 contact reflections on brushed/slate surfaces (r = 0.32..0.58)
  // while smoothly handing off far-field rough lobes to noise-free Screen-Probe radiance.
  let max_rough = max(u_lumen.refl_params.y, 0.08);
  let base_alpha = clamp((max_rough - roughness) / 0.12, 0.0, 1.0);
  let contact_band = 1.0 - smoothstep(0.52, 0.68, roughness);
  let dominant = normalize(mix(reflect(-view_dir, wn), wn, roughness * roughness * 0.5));

  var rough_rad = vec3<f32>(0.0);
  if (base_alpha < 1.0) {
    rough_rad = eval_screen_probe_rough_specular(depth_uv, wp, wn, dominant, roughness, u_lumen);
  }
  if (base_alpha <= 0.0 && contact_band <= 0.0) {
    textureStore(out_refl, px, vec4<f32>(min(max(rough_rad, vec3<f32>(0.0)), vec3<f32>(40.0)), 4.0));
    return;
  }

  let onb = lumen_onb(wn);
  let v_local = vec3<f32>(dot(view_dir, onb[0]), dot(view_dir, onb[1]), max(dot(view_dir, wn), 0.01));
  let u_rnd = lumen_refl_sample_3d(px, u32(u_lumen.screen_frame.z));
  let h_local = sample_ggx_vndf(v_local, roughness * roughness, vec2<f32>(u_rnd.x * 0.9, u_rnd.y));
  let h_world = normalize(onb * h_local);
  var rd = reflect(-view_dir, h_world);
  if (dot(rd, wn) <= 0.01) {
    rd = reflect(-view_dir, wn);
  }
  rd = normalize(rd);

  let origin = wp + wn * 0.012;
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
  let trace_budget = mix(max_dist, 6.5, smoothstep(0.38, 0.58, roughness));
  let sun_dir = normalize(u_lumen.sun_dir_intensity.xyz);
  let sun_int = max(u_lumen.sun_dir_intensity.w, 0.0);
  let sun_col = u_lumen.sun_color_bounce.rgb;
  let sky_col = u_lumen.sky_color_intensity.rgb;
  let sky_int = u_lumen.sky_color_intensity.w;
  let hwrt_on = u_lumen.probe_grid.z > 0.5;

  var traced_rad = vec3<f32>(0.0);
  var hit_dist = max_dist;
  var has_geom_hit = false;
  let ss = trace_screen_space_hzb(origin, rd, min(trace_budget, 12.0), u_rnd.z, 16, u_lumen, t_depth, t_hzb);
  var used_ss = false;
  if (ss.hit) {
    let snp_ss = clamp(vec2<i32>(ss.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let raw_sn_ss = textureLoad(t_normal, snp_ss, 0).xyz;
    let ss_hit_n = lumen_decode_normal(raw_sn_ss, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
    if (dot(raw_sn_ss, raw_sn_ss) > 1e-4 && dot(ss_hit_n, -rd) > -0.10) {
      let sc = textureSampleLevel(t_scene_color, s_lin, ss.uv, 0.0).rgb;
      let sdp_ss = clamp(vec2<i32>(ss.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
      let sd_ss = textureLoad(t_depth, sdp_ss, 0);
      let sduv_ss = (vec2<f32>(sdp_ss) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
      let ss_hit_pos = select(origin + rd * ss.hit_dist, lumen_reconstruct_world(sduv_ss, sd_ss, u_lumen.inv_view_proj), sd_ss > 0.0);
      var hit_gi = vec3<f32>(0.0);
      var used_prev_gi = false;
      if (u_lumen.refl_params.w > 0.5) {
        let prev_hclip = u_lumen.prev_view_proj * vec4<f32>(ss_hit_pos, 1.0);
        if (prev_hclip.w > 1e-4) {
          let prev_hndc = prev_hclip.xyz / prev_hclip.w;
          let prev_huv = vec2<f32>(prev_hndc.x * 0.5 + 0.5, 0.5 - prev_hndc.y * 0.5);
          if (prev_huv.x > 0.005 && prev_huv.x < 0.995 && prev_huv.y > 0.005 && prev_huv.y < 0.995) {
            let g_dims_ss = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
            let ghp_ss = clamp(vec2<i32>(prev_huv * vec2<f32>(g_dims_ss)), vec2<i32>(0), g_dims_ss - vec2<i32>(1));
            let pg_ss = textureLoad(t_gi_geom_hist, ghp_ss, 0);
            let exp_d_ss = max(length(ss_hit_pos - u_lumen.prev_cam_pos.xyz), 0.1);
            if (
              pg_ss.z > 1e-3 &&
              abs(pg_ss.z - exp_d_ss) < exp_d_ss * 0.04 &&
              dot(ss_hit_n, oct_decode(pg_ss.xy)) >= 0.5 &&
              pg_ss.w >= 1.0
            ) {
              hit_gi = textureSampleLevel(t_gi_prev, s_lin, prev_huv, 0.0).rgb;
              used_prev_gi = true;
            }
          }
        }
      }
      if (!used_prev_gi) {
        let rc_ss = sample_rc_sh(t_rc_sh, t_rc_oct, ss_hit_pos, ss_hit_n, u_lumen);
        hit_gi = rc_ss.rgb;
      }
      let hit_albedo = textureSampleLevel(t_diffuse, s_lin, ss.uv, 0.0).rgb;
      traced_rad = sc + hit_albedo * hit_gi * 0.85;
      hit_dist = ss.hit_dist;
      used_ss = true;
      has_geom_hit = true;
    }
  }
  if (!used_ss && hwrt_on) {
    var rq: ray_query;
    rayQueryInitialize(
      &rq,
      scene_tlas,
      RayDesc(0x01u, 0xffu, 0.010, trace_budget, origin, rd),
    );
    rayQueryProceed(&rq);
    let hit = rayQueryGetCommittedIntersection(&rq);
    if (hit.kind == RAY_QUERY_INTERSECTION_NONE) {
      traced_rad = lumen_sky_radiance(rd, sky_col, sky_int, sun_dir, sun_col);
    } else {
      hit_dist = hit.t;
      has_geom_hit = true;
      let inst_idx = hit.instance_custom_data;
      if (inst_idx < arrayLength(&rt_instances)) {
        let inst = rt_instances[inst_idx];
        let albedo = rt_effective_albedo(inst.albedo_roughness.rgb);
        let emissive = inst.emissive_metallic.rgb;
        let hit_pos = origin + rd * hit.t;
        let hit_ns = fetch_hit_world_normal_sided(inst, hit.primitive_index, rd, arrayLength(&rt_triangles));
        let hit_n = hit_ns.xyz;
        if (hit_ns.w > 0.5) {
          traced_rad = vec3<f32>(0.0);
        } else {
          let ndl = max(dot(hit_n, sun_dir), 0.0);
          var direct = vec3<f32>(0.0);
          if (ndl > 0.002 && sun_int > 0.001) {
            let sh_vis = trace_hwrt_shadow(hit_pos + hit_n * 0.012, sun_dir, max_dist);
            direct = (albedo / PI) * sun_col * sun_int * ndl * sh_vis;
          }
          let rc_mb = sample_rc_sh(t_rc_sh, t_rc_oct, hit_pos, hit_n, u_lumen);
          traced_rad = emissive + direct + albedo * (rc_mb.rgb * 0.85);
        }
      }
    }
  } else if (!used_ss) {
    let rc_dir = sample_rc_oct_dir(t_rc_sh, t_rc_oct, wp, wn, rd, u_lumen);
    traced_rad = select(lumen_sky_radiance(rd, sky_col, sky_int, sun_dir, sun_col), rc_dir.rgb, rc_dir.a > 0.02);
  }
  let near_floor_alpha = clamp((0.62 - roughness) / 0.22, 0.0, 1.0) * 0.35;
  let contact_alpha = select(0.0, max(near_floor_alpha, (1.0 - smoothstep(0.35, 1.65, hit_dist)) * contact_band), has_geom_hit);
  let traced_alpha = max(base_alpha, contact_alpha);
  let out_hit_dist = select(4.0, hit_dist, base_alpha > 0.0 || has_geom_hit);
  let combined_rad = mix(rough_rad, lumen_clamp_ray_intensity(traced_rad, 40.0), traced_alpha);
  textureStore(out_refl, px, vec4<f32>(max(combined_rad, vec3<f32>(0.0)), out_hit_dist));
}
`;

// Pass 9A: UE 5.8.1 LumenReflectionDenoiserTemporal.usf (True Dual Reprojection + 21-tap YCoCg
// Variance Clamp + Confidence-Scaled NumFramesAccumulated + SpecularSecondMoment).
export const WGSL_LUMEN_REFL_DENOISE = /* wgsl */ `
${LUMEN_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_curr: texture_2d<f32>;
@group(0) @binding(2) var t_hist: texture_2d<f32>;
@group(0) @binding(3) var t_meta_hist: texture_2d<f32>;
@group(0) @binding(4) var t_depth: texture_depth_2d;
@group(0) @binding(5) var t_normal: texture_2d<f32>;
@group(0) @binding(6) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(7) var t_gi_geom_hist: texture_2d<f32>;
@group(0) @binding(8) var out_refl_hist: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var out_refl_meta: texture_storage_2d<rgba16float, write>;

// UE 5.8.1 LumenReflectionDenoiserCommon.ush:12-40 (DenoiserTonemapRange = 10.0)
fn refl_luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}
fn rgb_to_denoiser_space(v: vec3<f32>) -> vec3<f32> {
  let c = max(v, vec3<f32>(0.0));
  return c / (1.0 + refl_luma(c) * 0.1);
}
fn denoiser_space_to_rgb(v: vec3<f32>) -> vec3<f32> {
  let c = max(v, vec3<f32>(0.0));
  return c / max(1.0 - refl_luma(c) * 0.1, 0.01);
}
fn refl_rgb_to_ycocg(c: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
     0.25 * c.r + 0.5 * c.g + 0.25 * c.b,
     0.5  * c.r             - 0.5  * c.b,
    -0.25 * c.r + 0.5 * c.g - 0.25 * c.b,
  );
}
fn refl_ycocg_to_rgb(y: vec3<f32>) -> vec3<f32> {
  let t = y.x - y.z;
  return max(vec3<f32>(t + y.y, y.x + y.z, t - y.y), vec3<f32>(0.0));
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(out_refl_hist));
  let p = vec2<i32>(gid.xy);
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  let uv = (vec2<f32>(p) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let center = textureLoad(t_curr, p, 0);
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    textureStore(out_refl_hist, p, vec4<f32>(0.0));
    textureStore(out_refl_meta, p, vec4<f32>(0.0));
    return;
  }
  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let mrp = clamp(vec2<i32>(uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
  let roughness = clamp(textureLoad(t_metal_rough, mrp, 0).g, 0.04, 1.0);
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let wn = lumen_decode_normal(textureLoad(t_normal, np, 0).xyz, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);

  let curr_rgb = max(center.rgb, vec3<f32>(0.0));
  let curr_ds = rgb_to_denoiser_space(curr_rgb);
  // UE 5.8.1 LumenReflectionDenoiserTemporal.usf:583 + Spatial.usf:72-75: second moment in DenoiserSpace.
  let curr_ds_luma = refl_luma(curr_ds);
  let curr_m2 = curr_ds_luma * curr_ds_luma;
  let hit_dist = clamp(center.a, 0.0, 25.0);

  if (u_lumen.refl_params.w < 0.5) {
    textureStore(out_refl_hist, p, vec4<f32>(curr_rgb, curr_m2));
    textureStore(out_refl_meta, p, vec4<f32>(0.0, hit_dist, 0.0, 1.0));
    return;
  }

  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
  let view_vec = wp - u_lumen.cam_pos_maxdist.xyz;
  let cam_dist = max(length(view_vec), 0.1);
  let view_out = view_vec / cam_dist;

  // UE 5.8.1 LumenReflectionDenoiserTemporal.usf:73-111 + LumenReflections.cpp:160:
  // 21-tap (5x5 minus corners) YCoCg neighborhood mean & StdDev (TemporalNeighborhoodClampScale = 1.0)
  // weighted by linear scene-depth distance (never raw non-linear NDC depth!).
  var m1 = vec3<f32>(0.0);
  var m2 = vec3<f32>(0.0);
  var nw_sum = 0.0;
  for (var dy = -2; dy <= 2; dy = dy + 1) {
    for (var dx = -2; dx <= 2; dx = dx + 1) {
      if (abs(dx) == 2 && abs(dy) == 2) {
        continue;
      }
      let sp = clamp(p + vec2<i32>(dx, dy), vec2<i32>(0), dims - vec2<i32>(1));
      let suv = (vec2<f32>(sp) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
      let sdp = clamp(vec2<i32>(suv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
      let sd = textureLoad(t_depth, sdp, 0);
      if (sd <= 0.0) {
        continue;
      }
      let s_duv = (vec2<f32>(sdp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
      let swp = lumen_reconstruct_world(s_duv, sd, u_lumen.inv_view_proj);
      let rel_d = abs(dot(swp - wp, wn)) / cam_dist;
      let w_depth = exp2(-2000.0 * rel_d * rel_d);
      if (w_depth <= 1e-4) {
        continue;
      }
      let snp = clamp(vec2<i32>(suv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
      let sn = lumen_decode_normal(textureLoad(t_normal, snp, 0).xyz, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
      let w = w_depth * pow(max(dot(wn, sn), 0.0), 8.0);
      if (w > 1e-4) {
        let sc = refl_rgb_to_ycocg(rgb_to_denoiser_space(textureLoad(t_curr, sp, 0).rgb));
        m1 += sc * w;
        m2 += sc * sc * w;
        nw_sum += w;
      }
    }
  }
  let curr_ycc = refl_rgb_to_ycocg(curr_ds);
  let mean_ycc = select(curr_ycc, m1 / nw_sum, nw_sum > 1e-4);
  let std_ycc = select(vec3<f32>(0.0), sqrt(max(m2 / nw_sum - mean_ycc * mean_ycc, vec3<f32>(0.0))), nw_sum > 1e-4);
  let clamp_scale = mix(1.20, 3.40, smoothstep(0.04, 0.34, roughness));
  let extent = std_ycc * clamp_scale + vec3<f32>(0.015);

  // UE 5.8.1 Dual Reprojection (LumenReflectionDenoiserTemporal.usf:132-275):
  // Fetch 1: Surface-reprojected history via unjittered ClipToPrevClip with grazing-angle depth test.
  let ndv = clamp(dot(wn, -view_out), 0.0, 1.0);
  let expected_prev_dist = max(length(wp - u_lumen.prev_cam_pos.xyz), 0.1);
  let dither = lumen_ign(vec2<f32>(p), u_lumen.screen_frame.z);
  let surf_depth_thresh = expected_prev_dist * 0.03 * mix(0.5, 1.5, dither) / clamp(ndv, 0.1, 1.0);
  let geom_dims = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));

  var surf_valid = false;
  var surf_hist = vec4<f32>(0.0);
  var surf_frames = 0.0;
  var surf_hit_d = hit_dist;
  var surf_uv_motion = 1.0;
  let ndc_curr = vec4<f32>(depth_uv.x * 2.0 - 1.0, (1.0 - depth_uv.y) * 2.0 - 1.0, depth, 1.0);
  let prev_sclip = u_lumen.clip_to_prev_clip * ndc_curr;
  if (prev_sclip.w > 1e-4) {
    let prev_sndc = prev_sclip.xyz / prev_sclip.w;
    let prev_suv = vec2<f32>(prev_sndc.x * 0.5 + 0.5, 0.5 - prev_sndc.y * 0.5);
    if (prev_suv.x >= 0.0 && prev_suv.x <= 1.0 && prev_suv.y >= 0.0 && prev_suv.y <= 1.0) {
      surf_uv_motion = length(prev_suv - depth_uv);
      let hf = prev_suv * vec2<f32>(dims) - vec2<f32>(0.5);
      let hbase = vec2<i32>(floor(hf));
      let hfrac = clamp(fract(hf), vec2<f32>(0.0), vec2<f32>(1.0));
      var h_sum = vec4<f32>(0.0);
      var f_sum = 0.0;
      var hd_sum = 0.0;
      var hw_sum = 0.0;
      for (var hy = 0; hy <= 1; hy = hy + 1) {
        let wy = select(1.0 - hfrac.y, hfrac.y, hy == 1);
        for (var hx = 0; hx <= 1; hx = hx + 1) {
          let wx = select(1.0 - hfrac.x, hfrac.x, hx == 1);
          let bw = wx * wy;
          if (bw <= 0.01) {
            continue;
          }
          let hp = clamp(hbase + vec2<i32>(hx, hy), vec2<i32>(0), dims - vec2<i32>(1));
          let hp_uv = (vec2<f32>(hp) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
          let g_hp = clamp(vec2<i32>(hp_uv * vec2<f32>(geom_dims)), vec2<i32>(0), geom_dims - vec2<i32>(1));
          let pg = textureLoad(t_gi_geom_hist, g_hp, 0);
          if (pg.z <= 1e-3) {
            continue;
          }
          let prev_n = oct_decode(pg.xy);
          if (abs(pg.z - expected_prev_dist) >= surf_depth_thresh || dot(wn, prev_n) < 0.7071) {
            continue;
          }
          let meta_tap = textureLoad(t_meta_hist, hp, 0);
          h_sum += textureLoad(t_hist, hp, 0) * bw;
          f_sum += meta_tap.x * bw;
          hd_sum += meta_tap.y * bw;
          hw_sum += bw;
        }
      }
      if (hw_sum > 1e-4) {
        surf_hist = h_sum / hw_sum;
        surf_frames = f_sum / hw_sum;
        surf_hit_d = hd_sum / hw_sum;
        surf_valid = true;
      }
    }
  }

  // Fetch 2: Hit-reprojected history for glossy surfaces (only when surface history exists so
  // newly disoccluded surfaces never inherit unrelated pixels from former occluders!).
  var hit_valid = false;
  var hit_hist = vec4<f32>(0.0);
  var hit_frames = 0.0;
  if (surf_valid && roughness < 0.35 && hit_dist > 0.05) {
    let virtual_wp = wp + view_out * hit_dist;
    let prev_hclip = u_lumen.prev_view_proj * vec4<f32>(virtual_wp, 1.0);
    if (prev_hclip.w > 1e-4) {
      let prev_hndc = prev_hclip.xyz / prev_hclip.w;
      let prev_huv = vec2<f32>(prev_hndc.x * 0.5 + 0.5, 0.5 - prev_hndc.y * 0.5);
      if (prev_huv.x >= 0.0 && prev_huv.x <= 1.0 && prev_huv.y >= 0.0 && prev_huv.y <= 1.0) {
        let hf = prev_huv * vec2<f32>(dims) - vec2<f32>(0.5);
        let hbase = vec2<i32>(floor(hf));
        let hfrac = clamp(fract(hf), vec2<f32>(0.0), vec2<f32>(1.0));
        var h_sum = vec4<f32>(0.0);
        var f_sum = 0.0;
        var hw_sum = 0.0;
        for (var hy = 0; hy <= 1; hy = hy + 1) {
          let wy = select(1.0 - hfrac.y, hfrac.y, hy == 1);
          for (var hx = 0; hx <= 1; hx = hx + 1) {
            let wx = select(1.0 - hfrac.x, hfrac.x, hx == 1);
            let bw = wx * wy;
            if (bw <= 0.01) {
              continue;
            }
            let hp = clamp(hbase + vec2<i32>(hx, hy), vec2<i32>(0), dims - vec2<i32>(1));
            let m_tap = textureLoad(t_meta_hist, hp, 0).x;
            if (m_tap <= 0.01) {
              continue;
            }
            h_sum += textureLoad(t_hist, hp, 0) * bw;
            f_sum += m_tap * bw;
            hw_sum += bw;
          }
        }
        if (hw_sum > 1e-4) {
          hit_hist = h_sum / hw_sum;
          hit_frames = f_sum / hw_sum;
          hit_valid = true;
        }
      }
    }
  }

  if (!surf_valid && !hit_valid) {
    textureStore(out_refl_hist, p, vec4<f32>(curr_rgb, curr_m2));
    // UE 5.8.1 LumenReflectionDenoiserTemporal.usf: NumFramesAccumulated = 0 on disocclusion so
    // SpatialFilter runs at full DisocclusionFactor = 1.0 on newly revealed glossy pixels.
    textureStore(out_refl_meta, p, vec4<f32>(0.0, hit_dist, 0.0, 1.0));
    return;
  }

  let surf_ycc = refl_rgb_to_ycocg(rgb_to_denoiser_space(surf_hist.rgb));
  let hit_ycc = refl_rgb_to_ycocg(rgb_to_denoiser_space(hit_hist.rgb));
  var surf_alpha = 1.0;
  if (hit_valid && !surf_valid) {
    surf_alpha = 0.0;
  } else if (hit_valid && surf_valid) {
    let hit_err = length(hit_ycc - mean_ycc);
    let surf_err = length(surf_ycc - mean_ycc);
    surf_alpha = select(0.0, 0.8, hit_err > surf_err + 0.01);
  }

  let hist_ycc_unclamped = mix(hit_ycc, surf_ycc, surf_alpha);
  let hist_m2 = mix(hit_hist.a, surf_hist.a, surf_alpha);
  let hist_frames = mix(hit_frames, surf_frames, surf_alpha);
  let hist_ycc_clamped = clamp(hist_ycc_unclamped, mean_ycc - extent, mean_ycc + extent);

  // UE 5.8.1 DenoiserTemporal.usf:512-551: confidence-scaled per-pixel NumFramesAccumulated
  let norm_dist = length(abs(hist_ycc_clamped - hist_ycc_unclamped) / max(extent, vec3<f32>(0.1)));
  let confidence = 0.75 * clamp(1.0 - norm_dist, 0.0, 1.0) + 0.25;
  let base_max_frames = mix(2.0, 12.0, clamp(roughness / 0.05, 0.0, 1.0));
  let static_rough_bonus = smoothstep(0.06, 0.26, roughness) * (1.0 - clamp(surf_uv_motion * 300.0, 0.0, 1.0)) * 22.0;
  let max_frames = base_max_frames + static_rough_bonus;
  let num_frames = min(hist_frames * confidence + 1.0, max_frames);
  let alpha = 1.0 / (num_frames + 1.0);
  let out_ds = mix(refl_ycocg_to_rgb(hist_ycc_clamped), curr_ds, alpha);
  let out_rgb = denoiser_space_to_rgb(out_ds);
  let out_m2 = mix(hist_m2, curr_m2, alpha);
  let hit_d_blend = mix(max(alpha, 0.15), alpha, smoothstep(0.18, 0.30, roughness));
  let target_hit_d = select(hit_dist, min(hit_dist, surf_hit_d * 1.35 + 0.20), roughness > 0.22);
  let out_hit_d = select(hit_dist, mix(surf_hit_d, target_hit_d, hit_d_blend), surf_valid);

  textureStore(out_refl_hist, p, vec4<f32>(out_rgb, out_m2));
  textureStore(out_refl_meta, p, vec4<f32>(num_frames, out_hit_d, 0.0, 1.0));
}
`;

// Pass 9B: UE 5.8.1 LumenReflectionDenoiserSpatial.usf:32-177 (Pure Post-Temporal Filter —
// NEVER fed back into history! Variance-gated + disocclusion-only Karis tonemap).
export const WGSL_LUMEN_REFL_SPATIAL = /* wgsl */ `
${LUMEN_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_refl_temp: texture_2d<f32>;
@group(0) @binding(2) var t_refl_meta: texture_2d<f32>;
@group(0) @binding(3) var t_depth: texture_depth_2d;
@group(0) @binding(4) var t_normal: texture_2d<f32>;
@group(0) @binding(5) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(6) var out_refl_filt: texture_storage_2d<rgba16float, write>;

fn sp_refl_luma(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}
fn sp_rgb_to_ds(v: vec3<f32>) -> vec3<f32> {
  let c = max(v, vec3<f32>(0.0));
  return c / (1.0 + sp_refl_luma(c) * 0.1);
}
fn sp_ds_to_rgb(v: vec3<f32>) -> vec3<f32> {
  let c = max(v, vec3<f32>(0.0));
  return c / max(1.0 - sp_refl_luma(c) * 0.1, 0.01);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec2<i32>(textureDimensions(out_refl_filt));
  let p = vec2<i32>(gid.xy);
  if (p.x >= dims.x || p.y >= dims.y) {
    return;
  }
  let center = textureLoad(t_refl_temp, p, 0);
  let refl_meta = textureLoad(t_refl_meta, p, 0);
  let c_rgb = max(center.rgb, vec3<f32>(0.0));
  // UE 5.8.1 LumenReflectionDenoiserSpatial.usf:72-75, 135-151: filter & StdDev in DenoiserSpace.
  let c_ds = sp_rgb_to_ds(c_rgb);
  let c_luma = sp_refl_luma(c_ds);
  let std_dev = sqrt(max(center.a - c_luma * c_luma, 0.0));
  let disocc = 1.0 - clamp(refl_meta.x * 0.5, 0.0, 1.0);
  let uv = (vec2<f32>(p) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    textureStore(out_refl_filt, p, vec4<f32>(0.0));
    return;
  }
  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let mrp = clamp(vec2<i32>(uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
  let roughness = clamp(textureLoad(t_metal_rough, mrp, 0).g, 0.04, 1.0);
  let needs_filter = (roughness > 0.055) || (std_dev / max(c_luma, 0.04) > 0.35) || (disocc > 0.01);
  if (!needs_filter) {
    textureStore(out_refl_filt, p, vec4<f32>(c_rgb, refl_meta.y));
    return;
  }

  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let wn = lumen_decode_normal(textureLoad(t_normal, np, 0).xyz, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let depth_uv = (vec2<f32>(dp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let wp = lumen_reconstruct_world(depth_uv, depth, u_lumen.inv_view_proj);
  let cam_dist = max(length(wp - u_lumen.cam_pos_maxdist.xyz), 0.25);

  // Physical GGX virtual-cone blur radius in half-res pixels (sharp at contact hit_d -> 0, wide far out).
  let hit_d = clamp(refl_meta.y, 0.05, 25.0);
  let cone_tan = clamp(roughness * roughness * 2.2 + roughness * 0.42, 0.0, 0.85);
  let proj_px = (hit_d / max(cam_dist + hit_d, 0.25)) * cone_tan * f32(dims.y) * 0.72;
  let rough_wide = smoothstep(0.20, 0.36, roughness);
  let hist_damp = mix(1.0, mix(0.55, 0.85, rough_wide), clamp(refl_meta.x / 18.0, 0.0, 1.0));
  let max_rad = mix(6.5, 18.0, rough_wide);
  let filter_radius = clamp(proj_px * hist_damp * mix(1.0, 1.75, disocc), 1.25, max_rad);
  let lobe_half_angle = (clamp(roughness * roughness * 1.4, 0.05, 1.2) + 0.02) * mix(1.0, 3.5, disocc);
  let rough_relax = smoothstep(0.08, 0.24, roughness);
  let luma_sigma = max(std_dev * mix(1.6, 3.8, rough_relax), 0.04 + c_luma * 0.14);
  let rot_h = lumen_pcg3d(vec3<u32>(bitcast<u32>(p.x), bitcast<u32>(p.y), 0x517cc1b7u));
  let rot_ang = f32(rot_h.x & 0xffffu) * (2.0 * PI / 65536.0);
  let tap_count = select(12, 24, rough_wide > 0.25 && filter_radius > 5.0);

  // UE 5.8.1 DenoiserSpatial.usf:32-41: reversible Karis firefly compression in DenoiserSpace
  // (active on disocclusion and rough GGX cones r >= 0.20, exact identity on smooth peaks).
  let karis_k = max(disocc, rough_wide * smoothstep(2.5, 8.0, filter_radius) * 0.68);
  var sum_c = c_ds / (1.0 + karis_k * c_luma);
  var w_sum = 1.0;
  for (var i = 0; i < tap_count; i = i + 1) {
    let r = sqrt((f32(i) + 0.5) / f32(tap_count)) * filter_radius;
    let theta = f32(i) * 2.39996323 + rot_ang;
    let offset = vec2<i32>(round(vec2<f32>(cos(theta), sin(theta)) * r));
    if (offset.x == 0 && offset.y == 0) {
      continue;
    }
    let sp = clamp(p + offset, vec2<i32>(0), dims - vec2<i32>(1));
    let suv = (vec2<f32>(sp) + vec2<f32>(0.5)) / max(vec2<f32>(dims), vec2<f32>(1.0));
    let sdp = clamp(vec2<i32>(suv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
    let sd = textureLoad(t_depth, sdp, 0);
    if (sd <= 0.0) {
      continue;
    }
    let s_duv = (vec2<f32>(sdp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
    let swp = lumen_reconstruct_world(s_duv, sd, u_lumen.inv_view_proj);
    let plane_d = abs(dot(swp - wp, wn)) / cam_dist;
    let w_plane = exp2(-10000.0 * plane_d * plane_d);
    if (w_plane <= 1e-4) {
      continue;
    }
    let snp = clamp(vec2<i32>(suv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let sn = lumen_decode_normal(textureLoad(t_normal, snp, 0).xyz, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
    let n_ang = acos(clamp(dot(wn, sn), -1.0, 1.0));
    let w_norm = 1.0 - clamp(n_ang / lobe_half_angle, 0.0, 1.0);
    if (w_norm <= 1e-4) {
      continue;
    }
    let smrp = clamp(vec2<i32>(suv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
    let s_rough = clamp(textureLoad(t_metal_rough, smrp, 0).g, 0.04, 1.0);
    let w_rough = exp(-abs(s_rough - roughness) * 10.0);
    let s_ds = sp_rgb_to_ds(textureLoad(t_refl_temp, sp, 0).rgb);
    let s_luma = sp_refl_luma(s_ds);
    let w_luma = mix(exp2(-abs(s_luma - c_luma) / luma_sigma), 1.0, max(disocc, max(rough_relax * 0.50, rough_wide * 0.90)));
    let w_kern = exp(-f32(i) * (0.96 / f32(tap_count)));
    let w = w_plane * w_norm * w_rough * w_luma * w_kern;
    if (w > 1e-4) {
      sum_c += (s_ds / (1.0 + karis_k * s_luma)) * w;
      w_sum += w;
    }
  }
  let avg_c = sum_c / w_sum;
  let out_ds = avg_c / max(1.0 - karis_k * sp_refl_luma(avg_c), 0.02);
  let out_rgb = sp_ds_to_rgb(out_ds);
  textureStore(out_refl_filt, p, vec4<f32>(out_rgb, refl_meta.y));
}
`;

// Pass 8: Full-Res Joint Bilateral Upsample & Energy-Conserving PBR Composite
export const WGSL_LUMEN_COMPOSITE_V2 = /* wgsl */ `
${LUMEN_FULLSCREEN_VS}
${LUMEN_SHARED_COMMON_WGSL}

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: texture_depth_2d;
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var t_diffuse: texture_2d<f32>;
@group(0) @binding(5) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(6) var t_gi: texture_2d<f32>;
@group(0) @binding(7) var t_refl: texture_2d<f32>;

// Karis/Lazarov analytic GGX split-sum DFG LUT matching StandardKernelRenderer & Direct-RHI.
fn lumen_env_dfg(roughness: f32, ndotv: f32) -> vec2<f32> {
  let c0 = vec4<f32>(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4<f32>(1.0, 0.0425, 1.04, -0.04);
  let r = clamp(roughness, 0.0, 1.0) * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * ndotv)) * r.x + r.y;
  return max(vec2<f32>(-1.04, 1.04) * a004 + r.zw, vec2<f32>(0.0));
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  let mode_code = u32(u_lumen.gi_params.z + 0.5);
  let refl_on = u_lumen.refl_params.z > 0.5;
  if (mode_code == 0u && !refl_on) {
    return base_col;
  }

  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) {
    return base_col;
  }

  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    return base_col;
  }
  let wn = lumen_decode_normal(raw_n, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
  let wp = lumen_reconstruct_world(in.uv, depth, u_lumen.inv_view_proj);
  let view_dir = normalize(u_lumen.cam_pos_maxdist.xyz - wp);

  let diff_dims = vec2<i32>(textureDimensions(t_diffuse, 0));
  let diff_p = clamp(vec2<i32>(in.uv * vec2<f32>(diff_dims)), vec2<i32>(0), diff_dims - vec2<i32>(1));
  let albedo = textureLoad(t_diffuse, diff_p, 0).rgb;

  let mr_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let mrp = clamp(vec2<i32>(in.uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
  let mr = textureLoad(t_metal_rough, mrp, 0);
  let metallic = clamp(mr.r, 0.0, 1.0);
  let roughness = clamp(mr.g, 0.04, 1.0);
  let mat_ao = clamp(mr.b, 0.0, 1.0);

  // Direct full-res GI load (matches UE 5.8.1 full-res LumenScreenProbeGatherTemporal: zero
  // half-res upsample blur or silhouette haloing). Bilateral upsample half-res reflections only
  // when specular lobe is active (roughness < 0.80).
  let gi_dims = vec2<i32>(textureDimensions(t_gi, 0));
  let gi_p = clamp(vec2<i32>(in.uv * vec2<f32>(gi_dims)), vec2<i32>(0), gi_dims - vec2<i32>(1));
  let gi_val = textureLoad(t_gi, gi_p, 0);

  var refl_val = vec4<f32>(gi_val.rgb * u_lumen.gi_params.x, 0.0);
  if (refl_on && mode_code > 0u && roughness < 0.80) {
    let refl_dims = vec2<i32>(textureDimensions(t_refl, 0));
    let cam_dist = max(length(wp - u_lumen.cam_pos_maxdist.xyz), 0.25);
    let rf = in.uv * vec2<f32>(refl_dims) - vec2<f32>(0.5);
    let rbase = vec2<i32>(floor(rf));
    let rfrac = clamp(fract(rf), vec2<f32>(0.0), vec2<f32>(1.0));
    var refl_sum = vec4<f32>(0.0);
    var refl_w_sum = 0.0;
    var fb_refl = refl_val;
    var fb_best_d = 1e9;
    for (var dy = 0; dy <= 1; dy = dy + 1) {
      let wy = select(1.0 - rfrac.y, rfrac.y, dy == 1);
      for (var dx = 0; dx <= 1; dx = dx + 1) {
        let wx = select(1.0 - rfrac.x, rfrac.x, dx == 1);
        let rp = clamp(rbase + vec2<i32>(dx, dy), vec2<i32>(0), refl_dims - vec2<i32>(1));
        let sample_uv = (vec2<f32>(rp) + vec2<f32>(0.5)) / max(vec2<f32>(refl_dims), vec2<f32>(1.0));
        let sdp = clamp(vec2<i32>(sample_uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
        let sd = textureLoad(t_depth, sdp, 0);
        if (sd <= 0.0) {
          continue;
        }
        let s_duv = (vec2<f32>(sdp) + vec2<f32>(0.5)) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
        let swp = lumen_reconstruct_world(s_duv, sd, u_lumen.inv_view_proj);
        let plane_d = abs(dot(swp - wp, wn)) / cam_dist;
        let refl_tap = textureLoad(t_refl, rp, 0);
        if (plane_d < fb_best_d) {
          fb_best_d = plane_d;
          fb_refl = refl_tap;
        }
        let snp = clamp(vec2<i32>(sample_uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
        let sn = lumen_decode_normal(textureLoad(t_normal, snp, 0).xyz, u32(u_lumen.screen_frame.w + 0.5), u_lumen.inv_view);
        let smrp = clamp(vec2<i32>(sample_uv * vec2<f32>(mr_dims)), vec2<i32>(0), mr_dims - vec2<i32>(1));
        let sr = clamp(textureLoad(t_metal_rough, smrp, 0).g, 0.04, 1.0);
        let w_plane = exp2(-1000.0 * plane_d * plane_d);
        let n_lin = clamp(1.0 - acos(clamp(dot(wn, sn), -1.0, 1.0)), 0.0, 1.0);
        let w_n = n_lin * n_lin;
        let w_refl = wx * wy * w_plane * w_n * exp(-abs(sr - roughness) * 14.0);
        if (w_refl > 1e-5) {
          refl_sum += refl_tap * w_refl;
          refl_w_sum += w_refl;
        }
      }
    }
    refl_val = select(select(refl_val, fb_refl, fb_best_d < 0.05), refl_sum / refl_w_sum, refl_w_sum > 1e-3);
  }

  var out_rgb = base_col.rgb;
  let short_ao = clamp(gi_val.a, 0.18, 1.0);
  let combined_ao = mat_ao * short_ao;
  let f0 = mix(vec3<f32>(0.04), albedo, metallic);
  let ndv = max(dot(wn, view_dir), 0.0);
  let dfg = lumen_env_dfg(roughness, ndv);
  let brdf_spec = f0 * dfg.x + vec3<f32>(dfg.y);
  // Fdez-Aguera / Kulla-Conty multiscatter energy conservation matching StandardKernelRenderer PBR IBL.
  let ems = clamp(1.0 - dfg.x - dfg.y, 0.0, 1.0);
  let f_avg = f0 + (vec3<f32>(1.0) - f0) * (1.0 / 21.0);
  let brdf_multi = brdf_spec * f_avg * ems / max(vec3<f32>(1.0) - ems * f_avg, vec3<f32>(1e-5));
  if (mode_code > 0u) {
    let kd = max(vec3<f32>(1.0) - brdf_spec - brdf_multi, vec3<f32>(0.0)) * (1.0 - metallic);
    let diffuse_indirect = gi_val.rgb * albedo * kd * u_lumen.gi_params.x * combined_ao;
    out_rgb += diffuse_indirect;
  }
  if (refl_on && mode_code > 0u) {
    // UE LumenScreenProbeGather + LumenReflectionsCombine: dedicated GGX below maxRoughness (0.40),
    // Screen-Probe directional rough specular across [0.40, 0.80], smoothly widening into hemisphere GI by 0.80.
    let spec_ao = clamp(pow(max(ndv + combined_ao, 0.0), roughness * roughness) - 1.0 + combined_ao, 0.0, 1.0);
    let gi_rad = gi_val.rgb * u_lumen.gi_params.x;
    let dir_lobe_w = clamp((0.80 - roughness) / 0.40, 0.0, 1.0);
    let spec_rad = mix(gi_rad, refl_val.rgb, dir_lobe_w);
    out_rgb += (spec_rad * brdf_spec * spec_ao + gi_rad * brdf_multi * combined_ao) * u_lumen.refl_params.x;
  }
  return vec4<f32>(out_rgb, base_col.a);
}
`;
