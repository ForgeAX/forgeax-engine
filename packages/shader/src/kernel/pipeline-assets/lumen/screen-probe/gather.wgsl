
// Pass 4C: UE 5.9.0 Screen Probe Importance Sampling + Full-Res Mip-(-1) 6-Mip Closest-HZB
// Screen-Space Trace + Workgroup-Batched Wave Compaction for HWRT:
//   - Dynamic spDownsampleFactor (8/16/32) & spTracingOctahedronResolution (8/16)
//   - Entry points:
//     * cs_main (8x8 = 64 threads): High/Epic 64-ray structured IS (and 16x16 sub-ray fallback)
//     * cs_main_16x16 (16x16 = 256 threads): Native Cinematic 256-ray structured IS
//   - 2x-tile 64-px 3-band SH3 BRDF PDF (all 64 samples, UE LumenScreenProbeGatherScreenData.usf:94-184)
//   - Post-spatial-filter probe history Lighting PDF with Sparse RC fallback on disoccluded/adaptive probes
//   - Parallel rank-based structured importance sampling (SP_MIN_PDF_TO_TRACE = 0.1)
//   - UE 5.9.0 FullResDepth=1 mip-(-1) t_depth + 6-mip t_hzb trace (50 iters, RelativeDepthThickness=0.02)
//   - Screen-border vignette dithering, SkipFoliageHits=1, HistoryDepthTestRelativeThickness=0.005, PrevSceneColor fetch
//   - Misses compacted into sp_hwrt_rays with screen-cleared TMin via register-buffered workgroup compaction (<= 6 KiB WGSM).

__FX_TPL_0__
__FX_TPL_1__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_depth: texture_depth_2d;
@group(0) @binding(2) var t_hzb: texture_2d<f32>;
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var t_prev_scene_color: texture_2d<f32>;
@group(0) @binding(5) var t_gi_geom_hist: texture_2d<f32>;
@group(0) @binding(6) var t_scene_velocity: texture_2d<u32>;
@group(0) @binding(7) var t_sp_oct_prev: texture_2d<f32>;
@group(0) @binding(8) var t_sp_hdr0_prev: texture_2d<f32>;
@group(0) @binding(9) var<storage, read> sp_probe_hdr0: array<vec4<f32>>;
@group(0) @binding(10) var<storage, read> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(11) var<storage, read> sp_probe_speed: array<f32>;
@group(0) @binding(12) var<storage, read> sp_adaptive_tile: array<u32>;
@group(0) @binding(13) var<storage, read_write> sp_ctrl: array<atomic<u32>>;
@group(0) @binding(14) var<storage, read_write> sp_ray_meta: array<u32>;
@group(0) @binding(15) var<storage, read_write> sp_trace_rad: array<vec4<f32>>;
@group(0) @binding(16) var<storage, read_write> sp_hwrt_rays: array<SpHwrtRay>;
@group(0) @binding(17) var<uniform> u_rc: RcUniforms;
@group(0) @binding(18) var<storage, read> rc_indir: array<u32>;
@group(0) @binding(19) var<storage, read> rc_meta: array<RcProbeMeta>;
@group(0) @binding(20) var t_rc_final_rad: texture_2d<f32>;
@group(0) @binding(21) var t_rc_occ: texture_2d<f32>;
@group(0) @binding(22) var s_lin: sampler;
// Declared for shared rc-sampling.wgsl module compilation; unreferenced by cs_main/cs_main_16x16 (pruned by auto-BGL).
@group(0) @binding(23) var t_rc_final_irr: texture_2d<f32>;

__FX_TPL_2__

const SP_MIN_PDF_TO_TRACE: f32 = 0.1;
const SP_RELATIVE_DEPTH_THICKNESS: f32 = 0.02;
const SP_HISTORY_DEPTH_TEST_RELATIVE_THICKNESS: f32 = 0.005;
const SP_MAX_SCREEN_TRACE_ITERS: i32 = 50;
const SP_BRDF_DEPTH_WEIGHT_SCALE: f32 = -10000.0;

// Total WGSM footprint: 5,292 bytes (~5.17 KiB), well under WebGPU/Metal 16 KiB (16,384 B) limit.
var<workgroup> wg_hdr0: vec4<f32>;
var<workgroup> wg_hdr1: vec4<f32>;
var<workgroup> wg_probe_speed: f32;
var<workgroup> wg_probe_spherical: u32;
var<workgroup> wg_probe_uv: vec2<f32>;
var<workgroup> wg_probe_z: f32;
var<workgroup> wg_tile_coord: vec2<i32>;
var<workgroup> wg_rc_cutoff: vec2<f32>;
var<workgroup> wg_prev_pc: array<vec2<i32>, 4>;
var<workgroup> wg_prev_w: array<f32, 4>;
var<workgroup> wg_prev_w_sum: f32;
var<workgroup> wg_fp_n: array<vec4<f32>, 64>;     // 2x-tile 64-px footprint normals (xyz, valid/sph)
var<workgroup> wg_brdf_sh: array<f32, 9>;         // 3-band SH3 BRDF PDF (L0..L2, 9 coefficients)
var<workgroup> wg_any_sph: atomic<u32>;
var<workgroup> wg_red: array<f32, 256>;           // Parallel tree reduction for lighting PDF sum
var<workgroup> wg_pdf: array<f32, 256>;           // Combined BRDF * Lighting PDF (64 or 256 rays)
var<workgroup> wg_ray_info: array<u32, 256>;      // Packed (rx | ry<<6 | lvl<<12 | active<<16)
var<workgroup> wg_culled_slots: array<u32, 256>;  // Culled ray indices reused for 2x2 subdivision
var<workgroup> wg_culled_cnt: atomic<u32>;
var<workgroup> wg_hwrt_local_cnt: atomic<u32>;
var<workgroup> wg_hwrt_global_base: u32;

struct SpScreenTraceResult {
  ss: SsTraceResult,
  uncertain: bool,
};

struct SpTraceOutcome {
  resolved: bool,
  rad_t: vec4<f32>,
  pending_ray: SpHwrtRay,
};

fn sp_tile_jitter(frame_u: u32, tile_size: i32) -> vec2<i32> {
  let s = lumen_sobol8(frame_u);
  return clamp(vec2<i32>(floor(s * f32(tile_size))), vec2<i32>(0), vec2<i32>(tile_size - 1));
}

fn sp_init_probe_header(
  pc: vec2<i32>,
  probe_idx: u32,
  uniform_count: u32,
  grid_w: i32,
  grid_h: i32,
  tile_size: i32,
  tile_size_f: f32,
) {
  wg_hdr0 = sp_probe_hdr0[probe_idx];
  wg_hdr1 = sp_probe_hdr1[probe_idx];
  let raw_speed = sp_probe_speed[probe_idx];
  wg_probe_spherical = select(0u, 1u, raw_speed < 0.0);
  wg_probe_speed = select(raw_speed, max(-raw_speed - 1e-5, 0.0), raw_speed < 0.0);
  if (probe_idx < uniform_count) {
    wg_tile_coord = pc;
  } else {
    let packed_px = sp_adaptive_tile[probe_idx - uniform_count];
    let apx = vec2<i32>(i32(packed_px & 0xffffu), i32((packed_px >> 16u) & 0xffffu));
    let tile_jit = sp_tile_jitter(u32(u_lumen.screen_frame.z), tile_size);
    wg_tile_coord = clamp((apx - tile_jit) / tile_size, vec2<i32>(0), vec2<i32>(grid_w - 1, grid_h - 1));
  }
  wg_prev_w_sum = 0.0;
  for (var k = 0; k < 4; k = k + 1) {
    wg_prev_pc[k] = vec2<i32>(0);
    wg_prev_w[k] = 0.0;
  }
  atomicStore(&wg_any_sph, wg_probe_spherical);
  atomicStore(&wg_culled_cnt, 0u);
  atomicStore(&wg_hwrt_local_cnt, 0u);
  wg_hwrt_global_base = 0u;
  wg_rc_cutoff = vec2<f32>(max(u_lumen.cam_pos_maxdist.w, 12.0), 0.0);
  wg_probe_uv = vec2<f32>(0.5);
  wg_probe_z = 0.0;

  if (wg_hdr1.w >= 0.5) {
    let wp = wg_hdr0.xyz;
    let cam_d = max(wg_hdr0.w, 0.1);
    let wn = wg_hdr1.xyz;
    wg_rc_cutoff = rc_compute_probe_cutoff(wp, wn, u_lumen);

    let clip_curr = u_lumen.view_proj * vec4<f32>(wp, 1.0);
    if (clip_curr.w > 1e-4) {
      let ndc_c = clip_curr.xyz / clip_curr.w;
      wg_probe_uv = vec2<f32>(ndc_c.x * 0.5 + 0.5, 0.5 - ndc_c.y * 0.5);
      wg_probe_z = ndc_c.z;
    }

    // Reproject 2x2 previous-frame uniform probes for post-spatial-filter Lighting PDF.
    if (u_lumen.refl_params.w > 0.5) {
      let clip_prev = u_lumen.prev_view_proj * vec4<f32>(wp, 1.0);
      if (clip_prev.w > 1e-4) {
        let ndc_p = clip_prev.xyz / clip_prev.w;
        let prev_uv = vec2<f32>(ndc_p.x * 0.5 + 0.5, 0.5 - ndc_p.y * 0.5);
        if (prev_uv.x >= 0.0 && prev_uv.x <= 1.0 && prev_uv.y >= 0.0 && prev_uv.y <= 1.0) {
          let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
          let frame_u = u32(u_lumen.screen_frame.z);
          let prev_jit = vec2<f32>(sp_tile_jitter((frame_u - 1u) & 7u, tile_size));
          let prev_pf = (prev_uv * vec2<f32>(d_dims) - (prev_jit + vec2<f32>(0.5))) / tile_size_f;
          let pbase = clamp(
            vec2<i32>(floor(prev_pf)),
            vec2<i32>(0),
            max(vec2<i32>(grid_w - 2, grid_h - 2), vec2<i32>(0)),
          );
          let pfrac = saturate(prev_pf - vec2<f32>(pbase));
          var pw_sum = 0.0;
          var s_i = 0;
          for (var py = 0; py <= 1; py = py + 1) {
            let wy = select(1.0 - pfrac.y, pfrac.y, py == 1);
            for (var px_i = 0; px_i <= 1; px_i = px_i + 1) {
              let wx = select(1.0 - pfrac.x, pfrac.x, px_i == 1);
              let ppc = clamp(pbase + vec2<i32>(px_i, py), vec2<i32>(0), vec2<i32>(grid_w - 1, grid_h - 1));
              let ph0 = textureLoad(t_sp_hdr0_prev, ppc, 0);
              var pw = 0.0;
              if (ph0.w > 1e-3) {
                let pd = abs(dot(ph0.xyz - wp, wn));
                let rel_d = pd / cam_d;
                if (exp2(SP_BRDF_DEPTH_WEIGHT_SCALE * rel_d * rel_d) > 0.1) {
                  pw = max(wx * wy, 0.05);
                }
              }
              wg_prev_pc[s_i] = ppc;
              wg_prev_w[s_i] = pw;
              pw_sum += pw;
              s_i += 1;
            }
          }
          wg_prev_w_sum = pw_sum;
        }
      }
    }
  }
}

// UE 5.9.0 LumenScreenProbeGatherScreenData.usf:104-146:
// Sample 64 pixels across the 2x-expanded probe neighborhood [-tile_size, +tile_size]
// around wg_probe_uv with plane-distance similarity weighting; center sample (4, 4) uses
// zero offset so at least one valid sample always contributes to the SH3 BRDF PDF.
fn sp_sample_2x_tile_footprint(
  sample_idx: u32,
  wp: vec3<f32>,
  wn: vec3<f32>,
  cam_d: f32,
  tile_size_f: f32,
  d_dims: vec2<i32>,
  n_dims: vec2<i32>,
  n_mode: u32,
) {
  let sxy = vec2<u32>(sample_idx & 7u, sample_idx >> 3u);
  let b_center_sample = (sxy.x == 4u) && (sxy.y == 4u);
  var sample_off = ((vec2<f32>(sxy) + vec2<f32>(0.5)) * 0.125 * 2.0 - vec2<f32>(1.0)) * tile_size_f;
  if (b_center_sample) {
    sample_off = vec2<f32>(0.0);
  }
  let inv_d = vec2<f32>(1.0) / max(vec2<f32>(d_dims), vec2<f32>(1.0));
  let fuv = clamp(wg_probe_uv + sample_off * inv_d, vec2<f32>(0.0), vec2<f32>(1.0));
  let fpx = clamp(vec2<i32>(fuv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let fd = textureLoad(t_depth, fpx, 0);
  var fp_val = vec4<f32>(wn, 0.0);
  if (fd > 0.0) {
    let fnp = clamp(vec2<i32>(fuv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let fraw_n4 = textureLoad(t_normal, fnp, 0);
    let fraw_n = fraw_n4.xyz;
    if (dot(fraw_n, fraw_n) > 1e-4) {
      let fn_w = lumen_decode_normal(fraw_n, n_mode, u_lumen.inv_view);
      let fwp = lumen_reconstruct_world(fuv, fd, u_lumen.inv_view_proj);
      let plane_dist = abs(dot(wp - fwp, fn_w));
      let rel_pd = plane_dist / cam_d;
      let depth_w = exp2(SP_BRDF_DEPTH_WEIGHT_SCALE * rel_pd * rel_pd);
      if (depth_w > 0.01 || b_center_sample) {
        let f_sph = lumen_has_spherical_visibility(u32(max(fraw_n4.w, 0.0) + 0.5));
        if (f_sph) {
          atomicStore(&wg_any_sph, 1u);
        }
        fp_val = vec4<f32>(fn_w, select(1.0, 2.0, f_sph));
      }
    }
  }
  if (b_center_sample && fp_val.w < 0.5) {
    fp_val = vec4<f32>(wn, select(1.0, 2.0, wg_probe_spherical != 0u));
  }
  wg_fp_n[sample_idx] = fp_val;
}

// UE 5.9.0 LumenScreenProbeGatherScreenData.usf:134-184:
// Accumulate ALL 64 valid 2x-tile footprint samples into 3-band SH3 (L0..L2, 9 coefficients)
// using CalcDiffuseTransferSH3(normal, 1.0) = lumen_sh3_diffuse_transfer_div_pi(n, m) * PI,
// and V0.x = 1.0 for HasSphericalVisibility (TwoSidedFoliage / Subsurface).
fn sp_reduce_brdf_sh3_coeff(m: u32) {
  var acc = 0.0;
  var valid_cnt = 0.0;
  for (var k = 0u; k < 64u; k = k + 1u) {
    let fn4 = wg_fp_n[k];
    if (fn4.w > 1.5) {
      acc += select(0.0, 1.0, m == 0u);
      valid_cnt += 1.0;
    } else if (fn4.w > 0.5) {
      acc += lumen_sh3_diffuse_transfer_div_pi(fn4.xyz, m) * PI;
      valid_cnt += 1.0;
    }
  }
  wg_brdf_sh[m] = acc / max(valid_cnt, 1.0);
}

// UE 5.9.0 LumenScreenProbeImportanceSampling.usf:352-357:
// Evaluate DotSH3(BRDF_SH3, SHBasisFunction3(cell_d)) clamped to >= 0.
fn sp_eval_brdf_sh3_pdf(cell_d: vec3<f32>, probe_sph: bool) -> f32 {
  var sh_pdf = 0.0;
  for (var m = 0u; m < 9u; m = m + 1u) {
    sh_pdf += wg_brdf_sh[m] * lumen_sh3_basis(cell_d, m);
  }
  let brdf_p = max(sh_pdf, 0.0);
  return select(brdf_p, max(brdf_p, SP_MIN_PDF_TO_TRACE), probe_sph);
}

fn sp_eval_lighting_pdf(
  cell_uv: vec2<f32>,
  cell_d: vec3<f32>,
  texel_xy: vec2<u32>,
  oct_res: u32,
  sub_n: u32,
  wp: vec3<f32>,
  wn: vec3<f32>,
  any_sph: bool,
  brdf_p: f32,
  pre_exp: f32,
  prev_pre_exp_corr: f32,
) -> f32 {
  if (brdf_p <= 0.0) {
    return 0.0;
  }
  if (wg_prev_w_sum > 0.01) {
    var hr_sum = vec3<f32>(0.0);
    var hw_sum = 0.0;
    let oct_i = i32(oct_res);
    let prev_oct_dims = vec2<i32>(textureDimensions(t_sp_oct_prev, 0));
    for (var k = 0; k < 4; k = k + 1) {
      let pw = wg_prev_w[k];
      if (pw > 1e-4) {
        let base_p = wg_prev_pc[k] * oct_i + vec2<i32>(texel_xy) * i32(sub_n);
        for (var sy = 0u; sy < sub_n; sy = sy + 1u) {
          for (var sx = 0u; sx < sub_n; sx = sx + 1u) {
            let load_p = clamp(base_p + vec2<i32>(i32(sx), i32(sy)), vec2<i32>(0), prev_oct_dims - vec2<i32>(1));
            let hs = textureLoad(t_sp_oct_prev, load_p, 0);
            if (hs.a > 0.0005) {
              hr_sum += hs.rgb * prev_pre_exp_corr * pw;
              hw_sum += pw;
            }
          }
        }
      }
    }
    if (hw_sum > 1e-4) {
      return lumen_luma(hr_sum / hw_sum) + 0.02;
    }
    return 0.02;
  }
  // Disoccluded or adaptive probe: fall back to Sparse RC for Lighting PDF (UE 5.9.0).
  let stoch_pdf = vec3<f32>(cell_uv.x, cell_uv.y, fract(cell_uv.x * 1.618 + cell_uv.y * 2.718));
  let pdf_wn = select(wn, -wn, any_sph && dot(cell_d, wn) < 0.0);
  let rc_pdf = sample_rc_radiance_parallax(wp, pdf_wn, cell_d, stoch_pdf, u_lumen);
  return select(1.0, lumen_luma(rc_pdf.rgb * pre_exp) + 0.05, rc_pdf.a > 0.0005);
}

// UE 5.9.0 LumenScreenProbeTracing.cpp:37 (FullResDepth=1) + HZBTracing.ush:76,128-198:
// Traverses full-res t_depth at mip -1 near probe origin before stepping up into half-res
// t_hzb mips 0..5, refines back to full-res t_depth on hit, and rejects thin-surface
// background leaks via SP_RELATIVE_DEPTH_THICKNESS (0.02).
fn sp_trace_screen(
  ss_origin: vec3<f32>,
  rd: vec3<f32>,
  ss_dist: f32,
  jit_x: f32,
) -> SpScreenTraceResult {
  var ss = trace_screen_space_hzb_fullres(
    ss_origin,
    rd,
    ss_dist,
    jit_x,
    SP_MAX_SCREEN_TRACE_ITERS,
    0.0,
    u_lumen,
    t_depth,
    t_hzb,
  );
  var uncertain = false;
  if (ss.hit) {
    let ray_wp = ss_origin + rd * ss.hit_dist;
    let hit_cam_d = max(length(ss.hit_pos - u_lumen.cam_pos_maxdist.xyz), 0.01);
    let ray_cam_d = length(ray_wp - u_lumen.cam_pos_maxdist.xyz);
    if ((ray_cam_d - hit_cam_d) >= SP_RELATIVE_DEPTH_THICKNESS * hit_cam_d) {
      ss.hit = false;
      uncertain = true;
    }
  }
  return SpScreenTraceResult(ss, uncertain);
}

fn sp_trace_and_resolve_ray(
  probe_idx: u32,
  flat_ray: u32,
  rd: vec3<f32>,
  jit: vec2<f32>,
  trace_coord: vec2<f32>,
  wp: vec3<f32>,
  wn: vec3<f32>,
  cam_d: f32,
  any_sph: bool,
  frame_u: u32,
  pre_exp: f32,
  prev_pre_exp_corr: f32,
  has_prev_sc: bool,
  half_prev_tex: vec2<f32>,
  d_dims: vec2<i32>,
  n_dims: vec2<i32>,
  g_dims: vec2<i32>,
  v_dims: vec2<i32>,
  n_mode: u32,
) -> SpTraceOutcome {
  let max_dist = max(u_lumen.cam_pos_maxdist.w, 12.0);
  let rc_cutoff = wg_rc_cutoff.x;
  let has_rc_coverage = wg_rc_cutoff.y > 0.5 && rc_cutoff < max_dist - 0.01;
  // UE 5.9.0 LumenScreenProbeTracing.usf:99-106 & LumenScreenProbeTracingCommon.ush:138-153:
  // Flip normal bias and skip screen-space trace for Two-Sided Foliage / Subsurface back-hemisphere rays
  // so they never self-intersect the leaf G-Buffer depth and feed directly into HWRT.
  let is_foliage_backface = any_sph && dot(rd, wn) < 0.0;
  let bias_n = select(wn, -wn, is_foliage_backface);
  let origin = wp + bias_n * 0.012;
  let ss_dist = rc_cutoff;

  var resolved = false;
  var rad = vec3<f32>(0.0);
  var hit_t = rc_cutoff;
  var ray_moving = false;
  var ss_cleared = 0.0;
  var ss_unoccluded_miss = false;

  if (!is_foliage_backface) {
    // UE 5.9.0 LumenScreenProbeTracing.usf:110-122 ApplyScreenSpaceRayBias + off-screen rejection.
    let ss_origin = lumen_apply_screen_space_ray_bias(wp, bias_n, wg_probe_uv, wg_probe_z, d_dims, u_lumen);
    let ray_start_clip = u_lumen.view_proj * vec4<f32>(ss_origin, 1.0);
    let ss_origin_on_screen =
      ray_start_clip.w > 1e-4 &&
      abs(ray_start_clip.x) <= ray_start_clip.w &&
      abs(ray_start_clip.y) <= ray_start_clip.w;
    if (ss_origin_on_screen) {
      let st = sp_trace_screen(ss_origin, rd, ss_dist, jit.x);
      let ss = st.ss;
      ss_cleared = ss.cleared_dist;
      ss_unoccluded_miss = !ss.hit && !st.uncertain;
      if (ss.hit) {
        let snp = clamp(vec2<i32>(ss.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
        let raw_sn4 = textureLoad(t_normal, snp, 0);
        let raw_sn = raw_sn4.xyz;
        let hit_sm = u32(max(raw_sn4.w, 0.0) + 0.5);
        // UE 5.9.0 LumenScreenProbeTracing.usf:302-310 SkipFoliageHits = 1:
        // Reject screen-space hits on Two-Sided Foliage so foliage doesn't cause GI boiling.
        let skip_foliage = hit_sm == LUMEN_SM_TWO_SIDED_FOLIAGE;
        let ss_hit_n = lumen_decode_normal(raw_sn, n_mode, u_lumen.inv_view);
        if (!skip_foliage && dot(raw_sn, raw_sn) > 1e-4 && dot(ss_hit_n, -rd) > -0.10) {
          let hit_ndc_xy = vec2<f32>(ss.uv.x * 2.0 - 1.0, (1.0 - ss.uv.y) * 2.0 - 1.0);
          let hit_reproj = lumen_reproject_world_hit(ss.hit_pos, ss.uv, ss.hit_device_z, t_scene_velocity, u_lumen);
          let prev_huv = hit_reproj.prev_uv;
          let prev_hndc_xy = vec2<f32>(prev_huv.x * 2.0 - 1.0, (1.0 - prev_huv.y) * 2.0 - 1.0);
          // UE 5.9.0 LumenScreenProbeTracing.usf:276-290: screen-border vignette dithering into HWRT.
          let vignette = select(
            0.0,
            min(
              lumen_compute_hit_vignette_from_screen_pos(hit_ndc_xy),
              lumen_compute_hit_vignette_from_screen_pos(prev_hndc_xy),
            ),
            hit_reproj.valid,
          );
          let v_noise = lumen_ign(trace_coord + vec2<f32>(0.5), f32(frame_u & 7u));
          let ss_hit_pos = ss.hit_pos;
          let hit_in_local_dirty =
            u_lumen.local_dirty_sphere.w > 0.0 &&
            length(ss_hit_pos - u_lumen.local_dirty_sphere.xyz) <= u_lumen.local_dirty_sphere.w;

          if (
            has_prev_sc &&
            vignette >= v_noise &&
            u_lumen.pre_exposure.w < 0.5 &&
            !hit_in_local_dirty &&
            prev_huv.x >= 0.0 && prev_huv.x <= 1.0 &&
            prev_huv.y >= 0.0 && prev_huv.y <= 1.0
          ) {
            // UE 5.9.0 IsTraceMoving via abs(ProbeSpeed - HitSpeed) with 3D velocity reprojection.
            let svp = clamp(vec2<i32>(ss.uv * vec2<f32>(v_dims)), vec2<i32>(0), v_dims - vec2<i32>(1));
            let vel_w = textureLoad(t_scene_velocity, svp, 0).x;
            var prev_hpos = ss_hit_pos;
            var hit_speed = 0.0;
            if (vel_w != 0u && vel_w != SCENE_VELOCITY_INVALID_MOTION) {
              prev_hpos = lumen_reconstruct_prev_world_3d(
                ss.uv,
                prev_huv,
                ss_hit_pos,
                t_scene_velocity,
                t_gi_geom_hist,
                u_lumen,
              );
              hit_speed = length(ss_hit_pos - prev_hpos);
            }
            // UE 5.9.0 LumenScreenProbeTracing.usf:291-300: HistoryDepthTestRelativeThickness = 0.005 * lerp(0.5, 2.0, noise).
            let ghp = clamp(vec2<i32>(prev_huv * vec2<f32>(g_dims)), vec2<i32>(0), g_dims - vec2<i32>(1));
            let pg = textureLoad(t_gi_geom_hist, ghp, 0);
            let exp_d = max(length(prev_hpos - u_lumen.prev_cam_pos.xyz), 0.1);
            let hist_depth_tol = max(
              exp_d * SP_HISTORY_DEPTH_TEST_RELATIVE_THICKNESS,
              0.005,
            ) * mix(0.5, 2.0, v_noise);
            if (
              pg.z > 1e-3 &&
              abs(pg.z - exp_d) < hist_depth_tol &&
              dot(ss_hit_n, oct_decode(pg.xy)) >= 0.5 &&
              lumen_unpack_gi_frames(pg.w) >= 1.0
            ) {
              if (abs(wg_probe_speed - hit_speed) / max(cam_d, 1.0) > 0.005) {
                ray_moving = true;
              }
              let clamped_huv = clamp(prev_huv, half_prev_tex, vec2<f32>(1.0) - half_prev_tex);
              rad = textureSampleLevel(t_prev_scene_color, s_lin, clamped_huv, 0.0).rgb * prev_pre_exp_corr;
              hit_t = ss.hit_dist;
              resolved = true;
            }
          }
        }
      }
    }
  }

  // UE 5.9.0 LumenScreenProbeTracing.usf:271,341,394 bReachedRadianceCache HWRT skip:
  // If screen-space HZB traversal cleared open air unoccluded all the way to rc_cutoff
  // (with valid Sparse RC coverage), resolve radiance directly from parallax-corrected
  // Sparse RC and skip enqueueing into sp_hwrt_rays.
  let b_reached_rc =
    !resolved &&
    ss_unoccluded_miss &&
    has_rc_coverage &&
    ss_cleared >= rc_cutoff * 0.995;
  if (b_reached_rc) {
    let stoch_rc = vec3<f32>(jit.x, jit.y, fract(jit.x * 1.6180339 + jit.y * 2.7182818));
    let rc_dir = sample_rc_radiance_parallax(wp, bias_n, rd, stoch_rc, u_lumen);
    if (rc_dir.a > 0.0005) {
      rad = max(rc_dir.rgb * pre_exp, vec3<f32>(0.0));
      hit_t = clamp(max(rc_dir.a, rc_cutoff), rc_cutoff, max_dist);
      resolved = true;
    }
  }

  let safe_rad = select(vec3<f32>(0.0), rad, rad >= vec3<f32>(0.0));
  let cleared = select(0.0, ss_cleared, !is_foliage_backface && dot(rd, wn) > 0.02);
  let tmin = clamp(cleared - 0.12, 0.008, max(rc_cutoff - 0.05, 0.008));
  let pending = SpHwrtRay(
    vec4<f32>(origin, tmin),
    vec4<f32>(rd, rc_cutoff),
    vec4<u32>(probe_idx, flat_ray, bitcast<u32>(wg_probe_speed), pack2x16unorm(saturate(jit))),
  );
  return SpTraceOutcome(resolved, vec4<f32>(safe_rad, select(hit_t, -hit_t, ray_moving)), pending);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let atlas_h = i32(u_lumen.rc_origin0.x + 0.5);
  let max_adaptive = u32(u_lumen.rc_origin0.y + 0.5);
  let pc = vec2<i32>(wid.xy);
  if (pc.x >= grid_w || pc.y >= atlas_h) {
    return;
  }

  let tile_size_u = select(u32(u_lumen.sp_scalability.x + 0.5), 16u, u_lumen.sp_scalability.x < 1.0);
  let tile_size = i32(tile_size_u);
  let tile_size_f = f32(tile_size);
  let oct_res = select(u32(u_lumen.sp_scalability.y + 0.5), 8u, u_lumen.sp_scalability.y < 1.0);
  let sub_n = select(1u, 2u, oct_res == 16u);
  let sub_total = sub_n * sub_n;
  let rays_per_probe = oct_res * oct_res;

  let uniform_count = u32(grid_w * grid_h);
  let probe_idx = u32(pc.y * grid_w + pc.x);
  let total_probes = uniform_count + min(atomicLoad(&sp_ctrl[1]), max_adaptive);
  let flat = lid.y * 8u + lid.x;

  if (probe_idx >= total_probes) {
    return;
  }

  if (flat == 0u) {
    sp_init_probe_header(pc, probe_idx, uniform_count, grid_w, grid_h, tile_size, tile_size_f);
  }
  workgroupBarrier();

  if (wg_hdr1.w < 0.5) {
    for (var sub = 0u; sub < sub_total; sub = sub + 1u) {
      let ray_slot = probe_idx * rays_per_probe + sub * 64u + flat;
      sp_ray_meta[ray_slot] = 0u;
      sp_trace_rad[ray_slot] = vec4<f32>(0.0);
    }
    return;
  }

  let wp = wg_hdr0.xyz;
  let cam_d = max(wg_hdr0.w, 0.25);
  let wn = wg_hdr1.xyz;
  let frame_u = u32(u_lumen.screen_frame.z);
  let pre_exp = lumen_pre_exposure(u_lumen);
  let prev_pre_exp_corr = lumen_prev_pre_exp_corr(u_lumen);
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let n_mode = u32(u_lumen.screen_frame.w + 0.5);

  // Stage 1A: 2x-tile 64-px SH3 BRDF PDF (all 64 threads sample 1 pixel each, then 9-thread SH3 reduction).
  sp_sample_2x_tile_footprint(flat, wp, wn, cam_d, tile_size_f, d_dims, n_dims, n_mode);
  workgroupBarrier();

  if (flat < 9u) {
    sp_reduce_brdf_sh3_coeff(flat);
  }
  workgroupBarrier();

  // Stage 1B: Evaluate Clarberg Equal-Area direction, SH3 BRDF PDF & Lighting PDF in parallel.
  let cell_uv = (vec2<f32>(lid.xy) + vec2<f32>(0.5)) * 0.125;
  let cell_d = rc_equi_area_decode(cell_uv);
  let any_sph = atomicLoad(&wg_any_sph) != 0u;
  let brdf_p = sp_eval_brdf_sh3_pdf(cell_d, wg_probe_spherical != 0u);
  let luma_p = sp_eval_lighting_pdf(
    cell_uv,
    cell_d,
    lid.xy,
    oct_res,
    sub_n,
    wp,
    wn,
    any_sph,
    brdf_p,
    pre_exp,
    prev_pre_exp_corr,
  );
  wg_red[flat] = luma_p;
  workgroupBarrier();

  // 64-thread parallel tree reduction for luma_sum.
  for (var stride = 32u; stride > 0u; stride = stride >> 1u) {
    if (flat < stride) {
      wg_red[flat] = wg_red[flat] + wg_red[flat + stride];
    }
    workgroupBarrier();
  }
  let inv_luma_sum = 64.0 / max(wg_red[0], 1e-4);

  // Stage 2: UE 5.9.0 LumenScreenProbeImportanceSampling.usf:364-376,430-493 (64-ray structured IS).
  let b_not_culled_by_brdf = brdf_p >= SP_MIN_PDF_TO_TRACE;
  var combined_pdf = select(0.0, max(brdf_p * (0.20 + 0.80 * (luma_p * inv_luma_sum)), 0.0), brdf_p > 0.0);
  if (b_not_culled_by_brdf) {
    combined_pdf = max(combined_pdf, SP_MIN_PDF_TO_TRACE);
  }
  wg_pdf[flat] = combined_pdf;
  wg_ray_info[flat] = lid.x | (lid.y << 6u) | (2u << 12u) | (select(0u, 1u, combined_pdf >= SP_MIN_PDF_TO_TRACE) << 16u);
  if (combined_pdf < SP_MIN_PDF_TO_TRACE) {
    let cs = atomicAdd(&wg_culled_cnt, 1u);
    wg_culled_slots[cs] = flat;
  }
  workgroupBarrier();

  let culled_cnt = atomicLoad(&wg_culled_cnt);
  let active_cnt = 64u - culled_cnt;
  let num_subdiv = min(min(culled_cnt / 3u, active_cnt), 16u);
  if (combined_pdf >= SP_MIN_PDF_TO_TRACE && num_subdiv > 0u) {
    var rank = 0u;
    for (var j = 0u; j < 64u; j = j + 1u) {
      let pj = wg_pdf[j];
      if (pj > combined_pdf || (pj == combined_pdf && j < flat)) {
        rank += 1u;
      }
    }
    if (rank < num_subdiv) {
      let bx = lid.x * 2u;
      let by = lid.y * 2u;
      let c0 = wg_culled_slots[rank * 3u + 0u];
      let c1 = wg_culled_slots[rank * 3u + 1u];
      let c2 = wg_culled_slots[rank * 3u + 2u];
      wg_ray_info[flat] = bx | (by << 6u) | (1u << 12u) | (1u << 16u);
      wg_ray_info[c0] = (bx + 1u) | (by << 6u) | (1u << 12u) | (1u << 16u);
      wg_ray_info[c1] = bx | ((by + 1u) << 6u) | (1u << 12u) | (1u << 16u);
      wg_ray_info[c2] = (bx + 1u) | ((by + 1u) << 6u) | (1u << 12u) | (1u << 16u);
    }
  }
  workgroupBarrier();

  // Stage 3: Full-Res Mip-(-1) + 6-Mip Closest-HZB Screen-Space Trace & Wave-Compacted HWRT.
  let info = wg_ray_info[flat];
  let is_active = (info >> 16u) & 1u;
  let max_rays = u32(max(u_lumen.rc_origin0.z, 0.0) + 0.5);
  let prev_sc_dims = vec2<i32>(textureDimensions(t_prev_scene_color, 0));
  let has_prev_sc = (prev_sc_dims.x > 1 || prev_sc_dims.y > 1) && (u_lumen.refl_params.w > 0.5);
  let half_prev_tex = vec2<f32>(0.5) / max(vec2<f32>(prev_sc_dims), vec2<f32>(1.0));
  let g_dims = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
  let v_dims = vec2<i32>(textureDimensions(t_scene_velocity, 0));

  for (var sub = 0u; sub < sub_total; sub = sub + 1u) {
    if (flat == 0u) {
      atomicStore(&wg_hwrt_local_cnt, 0u);
      wg_hwrt_global_base = 0u;
    }
    workgroupBarrier();

    let flat_ray = sub * 64u + flat;
    let ray_slot = probe_idx * rays_per_probe + flat_ray;
    var has_pending = false;
    var local_idx = 0u;
    var pending_ray = SpHwrtRay(vec4<f32>(0.0), vec4<f32>(0.0), vec4<u32>(0u));

    if (is_active == 0u) {
      sp_ray_meta[ray_slot] = 0u;
      sp_trace_rad[ray_slot] = vec4<f32>(0.0);
    } else {
      let sx = sub & 1u;
      let sy = sub >> 1u;
      let rx = (info & 0x3fu) * sub_n + sx;
      let ry = ((info >> 6u) & 0x3fu) * sub_n + sy;
      let lvl = (info >> 12u) & 0xfu;
      let shift = 2u - lvl;
      let mip_size = f32(oct_res) * f32(1u << shift);
      let jit = lumen_probe_jitter(wg_tile_coord, lid.xy, frame_u);
      let oct_uv = (vec2<f32>(f32(rx), f32(ry)) + jit) / mip_size;
      let rd = rc_equi_area_decode(oct_uv);
      let trace_coord = vec2<f32>(
        pc * i32(oct_res) + vec2<i32>(i32(lid.x * sub_n + sx), i32(lid.y * sub_n + sy)),
      );
      sp_ray_meta[ray_slot] = rx | (ry << 6u) | (lvl << 12u) | (1u << 16u);

      let out = sp_trace_and_resolve_ray(
        probe_idx,
        flat_ray,
        rd,
        jit,
        trace_coord,
        wp,
        wn,
        cam_d,
        any_sph,
        frame_u,
        pre_exp,
        prev_pre_exp_corr,
        has_prev_sc,
        half_prev_tex,
        d_dims,
        n_dims,
        g_dims,
        v_dims,
        n_mode,
      );
      if (out.resolved) {
        sp_trace_rad[ray_slot] = out.rad_t;
      } else {
        has_pending = true;
        local_idx = atomicAdd(&wg_hwrt_local_cnt, 1u);
        pending_ray = out.pending_ray;
      }
    }
    workgroupBarrier();

    let local_total = atomicLoad(&wg_hwrt_local_cnt);
    if (flat == 0u && local_total > 0u) {
      wg_hwrt_global_base = atomicAdd(&sp_ctrl[0], local_total);
    }
    workgroupBarrier();

    if (has_pending) {
      let dst = wg_hwrt_global_base + local_idx;
      if (dst < max_rays) {
        sp_hwrt_rays[dst] = pending_ray;
      } else {
        sp_trace_rad[ray_slot] = vec4<f32>(0.0);
        sp_ray_meta[ray_slot] = 0u;
      }
    }
  }
}

// Native 16x16 (256-ray) Cinematic Structured Importance Sampling entry point.
// Dispatched via SP_INDIRECT_OFFSET_GROUP_PER_PROBE (grid_w, active_atlas_h, 1) with exact
// bind group layout parity (bindings 0..22) to cs_main.
@compute @workgroup_size(16, 16, 1)
fn cs_main_16x16(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let grid_w = i32(u_lumen.probe_grid.x + 0.5);
  let grid_h = i32(u_lumen.probe_grid.y + 0.5);
  let atlas_h = i32(u_lumen.rc_origin0.x + 0.5);
  let max_adaptive = u32(u_lumen.rc_origin0.y + 0.5);
  let pc = vec2<i32>(wid.xy);
  if (pc.x >= grid_w || pc.y >= atlas_h) {
    return;
  }

  let tile_size_u = select(u32(u_lumen.sp_scalability.x + 0.5), 16u, u_lumen.sp_scalability.x < 1.0);
  let tile_size = i32(tile_size_u);
  let tile_size_f = f32(tile_size);
  let oct_res = 16u;
  let rays_per_probe = 256u;

  let uniform_count = u32(grid_w * grid_h);
  let probe_idx = u32(pc.y * grid_w + pc.x);
  let total_probes = uniform_count + min(atomicLoad(&sp_ctrl[1]), max_adaptive);
  let flat = lid.y * 16u + lid.x;

  if (probe_idx >= total_probes) {
    return;
  }

  if (flat == 0u) {
    sp_init_probe_header(pc, probe_idx, uniform_count, grid_w, grid_h, tile_size, tile_size_f);
  }
  workgroupBarrier();

  let ray_slot = probe_idx * rays_per_probe + flat;
  if (wg_hdr1.w < 0.5) {
    sp_ray_meta[ray_slot] = 0u;
    sp_trace_rad[ray_slot] = vec4<f32>(0.0);
    return;
  }

  let wp = wg_hdr0.xyz;
  let cam_d = max(wg_hdr0.w, 0.25);
  let wn = wg_hdr1.xyz;
  let frame_u = u32(u_lumen.screen_frame.z);
  let pre_exp = lumen_pre_exposure(u_lumen);
  let prev_pre_exp_corr = lumen_prev_pre_exp_corr(u_lumen);
  let d_dims = vec2<i32>(textureDimensions(t_depth, 0));
  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let n_mode = u32(u_lumen.screen_frame.w + 0.5);

  // Stage 1A: 2x-tile 64-px SH3 BRDF PDF (threads 0..63 sample all 64 footprint pixels; 0..8 reduce SH3).
  if (flat < 64u) {
    sp_sample_2x_tile_footprint(flat, wp, wn, cam_d, tile_size_f, d_dims, n_dims, n_mode);
  }
  workgroupBarrier();

  if (flat < 9u) {
    sp_reduce_brdf_sh3_coeff(flat);
  }
  workgroupBarrier();

  // Stage 1B: Evaluate Clarberg Equal-Area direction, SH3 BRDF PDF & 16x16 Lighting PDF across all 256 rays.
  let cell_uv = (vec2<f32>(lid.xy) + vec2<f32>(0.5)) * 0.0625;
  let cell_d = rc_equi_area_decode(cell_uv);
  let any_sph = atomicLoad(&wg_any_sph) != 0u;
  let brdf_p = sp_eval_brdf_sh3_pdf(cell_d, wg_probe_spherical != 0u);
  let luma_p = sp_eval_lighting_pdf(
    cell_uv,
    cell_d,
    lid.xy,
    oct_res,
    1u,
    wp,
    wn,
    any_sph,
    brdf_p,
    pre_exp,
    prev_pre_exp_corr,
  );
  wg_red[flat] = luma_p;
  workgroupBarrier();

  // 256-thread parallel tree reduction for luma_sum.
  for (var stride = 128u; stride > 0u; stride = stride >> 1u) {
    if (flat < stride) {
      wg_red[flat] = wg_red[flat] + wg_red[flat + stride];
    }
    workgroupBarrier();
  }
  let inv_luma_sum = 256.0 / max(wg_red[0], 1e-4);

  // Stage 2: Native 256-ray Structured Importance Sampling (UE 5.9.0 ScreenProbeGenerateRaysCS 16x16).
  let b_not_culled_by_brdf = brdf_p >= SP_MIN_PDF_TO_TRACE;
  var combined_pdf = select(0.0, max(brdf_p * (0.20 + 0.80 * (luma_p * inv_luma_sum)), 0.0), brdf_p > 0.0);
  if (b_not_culled_by_brdf) {
    combined_pdf = max(combined_pdf, SP_MIN_PDF_TO_TRACE);
  }
  wg_pdf[flat] = combined_pdf;
  wg_ray_info[flat] = lid.x | (lid.y << 6u) | (2u << 12u) | (select(0u, 1u, combined_pdf >= SP_MIN_PDF_TO_TRACE) << 16u);
  if (combined_pdf < SP_MIN_PDF_TO_TRACE) {
    let cs = atomicAdd(&wg_culled_cnt, 1u);
    wg_culled_slots[cs] = flat;
  }
  workgroupBarrier();

  let culled_cnt = atomicLoad(&wg_culled_cnt);
  let active_cnt = 256u - culled_cnt;
  let num_subdiv = min(min(culled_cnt / 3u, active_cnt), 64u);
  if (combined_pdf >= SP_MIN_PDF_TO_TRACE && num_subdiv > 0u) {
    var rank = 0u;
    for (var j = 0u; j < 256u; j = j + 1u) {
      let pj = wg_pdf[j];
      if (pj > combined_pdf || (pj == combined_pdf && j < flat)) {
        rank += 1u;
      }
    }
    if (rank < num_subdiv) {
      let bx = lid.x * 2u;
      let by = lid.y * 2u;
      let c0 = wg_culled_slots[rank * 3u + 0u];
      let c1 = wg_culled_slots[rank * 3u + 1u];
      let c2 = wg_culled_slots[rank * 3u + 2u];
      wg_ray_info[flat] = bx | (by << 6u) | (1u << 12u) | (1u << 16u);
      wg_ray_info[c0] = (bx + 1u) | (by << 6u) | (1u << 12u) | (1u << 16u);
      wg_ray_info[c1] = bx | ((by + 1u) << 6u) | (1u << 12u) | (1u << 16u);
      wg_ray_info[c2] = (bx + 1u) | ((by + 1u) << 6u) | (1u << 12u) | (1u << 16u);
    }
  }
  workgroupBarrier();

  // Stage 3: All 256 threads trace Full-Res Mip-(-1) + 6-Mip Closest-HZB & compact misses into HWRT.
  let info = wg_ray_info[flat];
  let is_active = (info >> 16u) & 1u;
  let max_rays = u32(max(u_lumen.rc_origin0.z, 0.0) + 0.5);
  let prev_sc_dims = vec2<i32>(textureDimensions(t_prev_scene_color, 0));
  let has_prev_sc = (prev_sc_dims.x > 1 || prev_sc_dims.y > 1) && (u_lumen.refl_params.w > 0.5);
  let half_prev_tex = vec2<f32>(0.5) / max(vec2<f32>(prev_sc_dims), vec2<f32>(1.0));
  let g_dims = vec2<i32>(textureDimensions(t_gi_geom_hist, 0));
  let v_dims = vec2<i32>(textureDimensions(t_scene_velocity, 0));

  var has_pending = false;
  var local_idx = 0u;
  var pending_ray = SpHwrtRay(vec4<f32>(0.0), vec4<f32>(0.0), vec4<u32>(0u));

  if (is_active == 0u) {
    sp_ray_meta[ray_slot] = 0u;
    sp_trace_rad[ray_slot] = vec4<f32>(0.0);
  } else {
    let rx = info & 0x3fu;
    let ry = (info >> 6u) & 0x3fu;
    let lvl = (info >> 12u) & 0xfu;
    let shift = 2u - lvl;
    let mip_size = f32(oct_res) * f32(1u << shift);
    let jit = lumen_probe_jitter(wg_tile_coord, lid.xy, frame_u);
    let oct_uv = (vec2<f32>(f32(rx), f32(ry)) + jit) / mip_size;
    let rd = rc_equi_area_decode(oct_uv);
    let trace_coord = vec2<f32>(pc * i32(oct_res) + vec2<i32>(lid.xy));
    sp_ray_meta[ray_slot] = rx | (ry << 6u) | (lvl << 12u) | (1u << 16u);

    let out = sp_trace_and_resolve_ray(
      probe_idx,
      flat,
      rd,
      jit,
      trace_coord,
      wp,
      wn,
      cam_d,
      any_sph,
      frame_u,
      pre_exp,
      prev_pre_exp_corr,
      has_prev_sc,
      half_prev_tex,
      d_dims,
      n_dims,
      g_dims,
      v_dims,
      n_mode,
    );
    if (out.resolved) {
      sp_trace_rad[ray_slot] = out.rad_t;
    } else {
      has_pending = true;
      local_idx = atomicAdd(&wg_hwrt_local_cnt, 1u);
      pending_ray = out.pending_ray;
    }
  }
  workgroupBarrier();

  let local_total = atomicLoad(&wg_hwrt_local_cnt);
  if (flat == 0u && local_total > 0u) {
    wg_hwrt_global_base = atomicAdd(&sp_ctrl[0], local_total);
  }
  workgroupBarrier();

  if (has_pending) {
    let dst = wg_hwrt_global_base + local_idx;
    if (dst < max_rays) {
      sp_hwrt_rays[dst] = pending_ray;
    } else {
      sp_trace_rad[ray_slot] = vec4<f32>(0.0);
      sp_ray_meta[ray_slot] = 0u;
    }
  }
}
