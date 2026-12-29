
// Pass RC-10: Fused Indirect Finalize for ONLY traced probes (parameterized for 8x8 / 16x16 / 32x32):
//   1. FixupBordersAndGenerateMips (UE 5.9.0 LumenRadianceCache.usf:1467-1590):
//      3-mip FinalRadianceAtlas pyramid (mip 0/1/2 with octahedral wrap borders 4/2/1 px)
//   2. PrepareProbeOcclusion (octRes+2) -> out_rc_occ (Chebyshev moments + .w SkyVisibility) + ProbeValid
//   3. CalculateProbeIrradiance (6x6+2) -> out_rc_final_irr (hardware bilinear Clarberg cosine irradiance)

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_rc: RcUniforms;
@group(0) @binding(1) var<storage, read> rc_trace_list: array<RcTraceEntry>;
@group(0) @binding(2) var<storage, read_write> rc_meta: array<RcProbeMeta>;
@group(0) @binding(3) var t_rc_temp_rad: texture_2d<f32>;
@group(0) @binding(4) var out_rc_final_rad: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var out_rc_occ: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var out_rc_final_irr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var out_rc_final_rad_mip1: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var out_rc_final_rad_mip2: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_rad8: array<vec3<f32>, 64>;
var<workgroup> wg_num_backfaces: atomic<u32>;
var<workgroup> wg_closest_front_mm: atomic<u32>;

@compute @workgroup_size(8, 8, 1)
fn cs_main(
  @builtin(workgroup_id) wid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let trace_idx = wid.x;
  if (trace_idx >= u_rc.params1.z) {
    return;
  }
  let entry = rc_trace_list[trace_idx];
  let probe_idx = entry.info.x;
  let temp_slot = entry.info.w;
  if (probe_idx >= u_rc.params0.z) {
    return;
  }

  let spacing = entry.world_center_spacing.w;
  let oct_res_u = max(u_rc.params0.w, 8u);
  let oct_res = i32(oct_res_u); // 8, 16, or 32
  let max_mip = (u_rc.params4.w >> 16u) & 0xfu;
  let final_oct_res = select(i32(round(u_rc.params3.y)), oct_res + 2, max_mip == 0u);
  let rad_border = max((final_oct_res - oct_res) / 2, 1); // 1 when max_mip==0, 4 for 3-mip pyramid
  let occ_border_res = i32(round(u_rc.params3.z)); // 10, 18, or 34 (octRes + 2)
  let irr_border_res = i32(round(u_rc.params3.x)); // 8
  let irr_int_res = i32(round(u_rc.params3.w)); // 6
  let downsample_factor = max(oct_res / 8, 1); // 1 (8x8), 2 (16x16), or 4 (32x32)
  let inv_ds2 = 1.0 / f32(downsample_factor * downsample_factor);

  let pool_coord = rc_pool_coord(probe_idx, u_rc.params2.z, u_rc.params2.w);
  let temp_base = rc_pool_coord(temp_slot, u_rc.params4.y, u_rc.params4.z) * oct_res;
  let final_rad_base = pool_coord * final_oct_res;
  let final_occ_base = pool_coord * occ_border_res;
  let final_irr_base = pool_coord * irr_border_res;
  let frame_mod = f32(u_rc.params1.x & 63u);

  let flat = lid.y * 8u + lid.x;
  if (flat == 0u) {
    atomicStore(&wg_num_backfaces, 0u);
    atomicStore(&wg_closest_front_mm, 0x3fffffffu);
  }
  workgroupBarrier();

  // 1. Downsample octRes x octRes -> 8x8 shared memory & tally backfaces / closest frontface distance.
  var rad_block = vec3<f32>(0.0);
  var local_back: u32 = 0u;
  var local_min_front: f32 = 100000.0;
  for (var oy = 0; oy < downsample_factor; oy = oy + 1) {
    for (var ox = 0; ox < downsample_factor; ox = ox + 1) {
      let sc = vec2<i32>(i32(lid.x) * downsample_factor + ox, i32(lid.y) * downsample_factor + oy);
      let s = textureLoad(t_rc_temp_rad, temp_base + sc, 0);
      let s_d = lumen_sanitize_f32(s.a, -65000.0, 65000.0, 0.0);
      if (s_d > 0.0005) {
        rad_block += lumen_sanitize_rgb(s.rgb);
        local_min_front = min(local_min_front, s_d);
      } else {
        local_back += 1u;
      }
    }
  }
  wg_rad8[flat] = rad_block * inv_ds2;
  if (local_back > 0u) {
    atomicAdd(&wg_num_backfaces, local_back);
  }
  if (local_min_front < 99999.0) {
    let mm = u32(clamp(local_min_front * 1000.0, 0.0, 100000000.0));
    atomicMin(&wg_closest_front_mm, mm);
  }

  // 2a. Write mip 0 of FinalRadianceAtlas ((octRes + 2*border)^2 with octahedral wrap border).
  for (var y = i32(lid.y); y < final_oct_res; y = y + 8) {
    for (var x = i32(lid.x); x < final_oct_res; x = x + 8) {
      let src_oc = oct_wrap_n(vec2<i32>(x - rad_border, y - rad_border), oct_res);
      let s = textureLoad(t_rc_temp_rad, temp_base + src_oc, 0);
      let s_d = lumen_sanitize_f32(s.a, -65000.0, 65000.0, 0.0);
      let dst_px = final_rad_base + vec2<i32>(x, y);
      if (s_d > 0.0005) {
        let q_rad = lumen_quantize_fp16(lumen_sanitize_rgb(s.rgb), lumen_ign(vec2<f32>(dst_px), frame_mod));
        textureStore(out_rc_final_rad, dst_px, vec4<f32>(q_rad, min(s_d, 65000.0)));
      } else {
        textureStore(out_rc_final_rad, dst_px, vec4<f32>(0.0));
      }
    }
  }

  // 2b. Generate mip 1 (2x2 box downsample) & mip 2 (4x4 box downsample) ONLY when max_mip > 0.
  // Normalize radiance by total box texels (4.0 / 16.0, treating backface/invalid texels as 0.0
  // energy consistent with mip 0 & wg_rad8) so mip 1/2 never inflate 4x-16x near backface edges.
  if (max_mip >= 1u) {
    let mip1_res = final_oct_res >> 1u;
    let mip1_base = pool_coord * mip1_res;
    for (var y1 = i32(lid.y); y1 < mip1_res; y1 = y1 + 8) {
      for (var x1 = i32(lid.x); x1 < mip1_res; x1 = x1 + 8) {
        var sum_rgb = vec3<f32>(0.0);
        var sum_d = 0.0;
        var w_cnt = 0.0;
        for (var dy = 0; dy < 2; dy = dy + 1) {
          for (var dx = 0; dx < 2; dx = dx + 1) {
            let src_oc = oct_wrap_n(vec2<i32>(x1 * 2 + dx - rad_border, y1 * 2 + dy - rad_border), oct_res);
            let s = textureLoad(t_rc_temp_rad, temp_base + src_oc, 0);
            let s_d = lumen_sanitize_f32(s.a, -65000.0, 65000.0, 0.0);
            if (s_d > 0.0005) {
              sum_rgb += lumen_sanitize_rgb(s.rgb);
              sum_d += min(s_d, 65000.0);
              w_cnt += 1.0;
            }
          }
        }
        let dst_px1 = mip1_base + vec2<i32>(x1, y1);
        if (w_cnt > 0.0) {
          let q_rad = lumen_quantize_fp16(sum_rgb * 0.25, lumen_ign(vec2<f32>(dst_px1), frame_mod + 3.0));
          textureStore(out_rc_final_rad_mip1, dst_px1, vec4<f32>(q_rad, sum_d / w_cnt));
        } else {
          textureStore(out_rc_final_rad_mip1, dst_px1, vec4<f32>(0.0));
        }
      }
    }
  }

  if (max_mip >= 2u) {
    let mip2_res = final_oct_res >> 2u;
    let mip2_base = pool_coord * mip2_res;
    for (var y2 = i32(lid.y); y2 < mip2_res; y2 = y2 + 8) {
      for (var x2 = i32(lid.x); x2 < mip2_res; x2 = x2 + 8) {
        var sum_rgb = vec3<f32>(0.0);
        var sum_d = 0.0;
        var w_cnt = 0.0;
        for (var dy = 0; dy < 4; dy = dy + 1) {
          for (var dx = 0; dx < 4; dx = dx + 1) {
            let src_oc = oct_wrap_n(vec2<i32>(x2 * 4 + dx - rad_border, y2 * 4 + dy - rad_border), oct_res);
            let s = textureLoad(t_rc_temp_rad, temp_base + src_oc, 0);
            let s_d = lumen_sanitize_f32(s.a, -65000.0, 65000.0, 0.0);
            if (s_d > 0.0005) {
              sum_rgb += lumen_sanitize_rgb(s.rgb);
              sum_d += min(s_d, 65000.0);
              w_cnt += 1.0;
            }
          }
        }
        let dst_px2 = mip2_base + vec2<i32>(x2, y2);
        if (w_cnt > 0.0) {
          let q_rad = lumen_quantize_fp16(sum_rgb * 0.0625, lumen_ign(vec2<f32>(dst_px2), frame_mod + 5.0));
          textureStore(out_rc_final_rad_mip2, dst_px2, vec4<f32>(q_rad, sum_d / w_cnt));
        } else {
          textureStore(out_rc_final_rad_mip2, dst_px2, vec4<f32>(0.0));
        }
      }
    }
  }

  // 2c. Write (octRes+2)x(octRes+2) Chebyshev occlusion moments (3x3 binomial angular filter ->
  // real non-zero variance var = max(E[d^2] - E[d]^2, 0), zero extra VRAM) + accurate angular
  // SkyVisibility in .w (UE 5.9.0 LumenRadianceCache.usf: distance >= 50000.0 -> sky 1.0, else 0.0;
  // Far-Field hits clamp <= 49000.0 so solid distant geometry never leaks false sky visibility).
  const RC_SKY_DIST_THRESHOLD: f32 = 50000.0;
  let enable_sky_vis = (u_rc.params4.w & 2u) != 0u;
  let occ_max_d = spacing * 1.5;
  for (var y = i32(lid.y); y < occ_border_res; y = y + 8) {
    for (var x = i32(lid.x); x < occ_border_res; x = x + 8) {
      let center_oc = oct_wrap_n(vec2<i32>(x - 1, y - 1), oct_res);
      let center_s = textureLoad(t_rc_temp_rad, temp_base + center_oc, 0);
      let center_d = lumen_sanitize_f32(center_s.a, -65000.0, 65000.0, 0.0);
      let dst_px = final_occ_base + vec2<i32>(x, y);
      if (center_d > 0.0005) {
        var sum_d = 0.0;
        var sum_d2 = 0.0;
        var sum_sky = 0.0;
        var sum_w = 0.0;
        for (var dy = -1; dy <= 1; dy = dy + 1) {
          let wy = select(1.0, 2.0, dy == 0);
          for (var dx = -1; dx <= 1; dx = dx + 1) {
            let wx = select(1.0, 2.0, dx == 0);
            let w = wx * wy;
            let nb_oc = oct_wrap_n(vec2<i32>(x - 1 + dx, y - 1 + dy), oct_res);
            let ns_d = lumen_sanitize_f32(
              textureLoad(t_rc_temp_rad, temp_base + nb_oc, 0).a,
              -65000.0,
              65000.0,
              0.0,
            );
            if (ns_d > 0.0005) {
              let ncd = min(ns_d, occ_max_d);
              sum_d += ncd * w;
              sum_d2 += (ncd * ncd) * w;
              sum_sky += select(0.0, 1.0, ns_d >= RC_SKY_DIST_THRESHOLD) * w;
              sum_w += w;
            }
          }
        }
        let inv_w = 1.0 / max(sum_w, 1e-4);
        let mean_d = sum_d * inv_w;
        let mean_d2 = max(sum_d2 * inv_w, mean_d * mean_d);
        let sky_vis = select(0.0, saturate(sum_sky * 0.0625), enable_sky_vis);
        textureStore(out_rc_occ, dst_px, vec4<f32>(mean_d, mean_d2, 1.0, sky_vis));
      } else {
        textureStore(out_rc_occ, dst_px, vec4<f32>(0.0));
      }
    }
  }

  workgroupBarrier();

  // UE 5.9.0 PrepareProbeOcclusionCS: backface ratio < 10% across octRes^2 texels,
  // smoothed temporally across MaxFramesAccumulated (4 opaque, 1 dedicated TV RC).
  let total_texels = oct_res_u * oct_res_u;
  let num_back = atomicLoad(&wg_num_backfaces);
  let closest_front = f32(atomicLoad(&wg_closest_front_mm)) * 0.001;
  let probe_valid = (num_back * 10u < total_texels) && (closest_front > 0.01 * spacing);
  let raw_valid_f = select(0.0, 1.0, probe_valid);
  let rc_epoch = u_rc.params5.x;
  let stale_epoch = (rc_epoch != 0u) && (rc_meta[probe_idx].reserved.y != rc_epoch);
  let accum_cnt = select(rc_meta[probe_idx].reserved.x, 0u, stale_epoch);
  let raw_max_frames = (u_rc.params4.w >> 8u) & 0xffu;
  let is_tv_rc = (u_rc.params4.w & 4u) != 0u;
  let max_frames_u = select(raw_max_frames, select(4u, 1u, is_tv_rc), raw_max_frames == 0u);
  let prev_valid_f = clamp(rc_meta[probe_idx].world_offset_valid.w, 0.0, 1.0);
  let valid_alpha = 1.0 / min(f32(accum_cnt) + 1.0, max(f32(max_frames_u), 1.0));
  let valid_f = select(raw_valid_f, mix(prev_valid_f, raw_valid_f, valid_alpha), accum_cnt > 0u && max_frames_u > 1u);

  if (flat == 0u) {
    rc_meta[probe_idx].world_offset_valid.w = valid_f;
    rc_meta[probe_idx].reserved.x = min(accum_cnt + 1u, max_frames_u);
    rc_meta[probe_idx].reserved.y = rc_epoch;
  }

  // 3. Convolve 8x8 Clarberg equal-area shared radiance -> 8x8 (6x6 + 1px border) irradiance atlas.
  // Dedicated Translucency Volume RC binds a 1x1 dummy finalIrr (saves 1 MiB/view) and skips this.
  if (is_tv_rc) {
    return;
  }
  let irr_oc = oct_wrap_n(vec2<i32>(lid.xy) - vec2<i32>(1, 1), irr_int_res);
  let irr_dir = rc_equi_area_decode((vec2<f32>(irr_oc) + vec2<f32>(0.5)) / f32(irr_int_res));
  var irr_sum = vec3<f32>(0.0);
  var w_sum = 0.0;
  for (var sy = 0; sy < 8; sy = sy + 1) {
    for (var sx = 0; sx < 8; sx = sx + 1) {
      let rad_dir = rc_equi_area_decode((vec2<f32>(f32(sx), f32(sy)) + vec2<f32>(0.5)) * 0.125);
      let ndl = dot(irr_dir, rad_dir);
      if (ndl > 0.0) {
        irr_sum += wg_rad8[sy * 8 + sx] * ndl;
        w_sum += ndl;
      }
    }
  }
  let raw_irr = select(vec3<f32>(0.0), irr_sum / w_sum, w_sum > 1e-4 && valid_f > 0.05);
  let irr_dst = final_irr_base + vec2<i32>(lid.xy);
  let out_irr = lumen_quantize_fp16(raw_irr, lumen_ign(vec2<f32>(irr_dst), frame_mod + 7.0));
  textureStore(out_rc_final_irr, irr_dst, vec4<f32>(out_irr, valid_f));
}
