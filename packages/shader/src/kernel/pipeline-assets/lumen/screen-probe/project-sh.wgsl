
// Pass 5A: UE 5.9.0 LumenScreenProbeFiltering.usf:815-955 ScreenProbeConvertToIrradianceCS
// 64-thread parallel projection of 8x8 or 16x16 Clarberg equal-area octahedral radiance into 3-band SH3
// with strict uniform equal-area solid-angle weight (4*PI / N^2).
//   - sp_scalability.w == 0 (UE Epic/Cine default IrradianceFormat=0): stores 3-band SH3 coefficients
//     directly in compact 7-texel-per-probe layout (gridW*7 x atlasH, 1 cache line / probe:
//     +0 = Ambient(R0,G0,B0,1), +1/+2 = R1..R8, +3/+4 = G1..G8, +5/+6 = B1..B8).
//   - sp_scalability.w == 1 (UE High IrradianceFormat=1): evaluates E(n)/PI into 6x6+2 oct irradiance.

__FX_TPL_0__

@group(0) @binding(0) var<uniform> u_lumen: LumenUniforms;
@group(0) @binding(1) var t_sp_oct: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> sp_probe_hdr1: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> sp_ctrl: array<u32>;
@group(0) @binding(4) var out_sp_irr: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_rad: array<vec3<f32>, 64>;
var<workgroup> wg_dir: array<vec3<f32>, 64>;
var<workgroup> wg_sh_r: array<f32, 9>;
var<workgroup> wg_sh_g: array<f32, 9>;
var<workgroup> wg_sh_b: array<f32, 9>;
var<workgroup> wg_valid: f32;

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

  let oct_res = select(u32(u_lumen.sp_scalability.y + 0.5), 8u, u_lumen.sp_scalability.y < 1.0);
  let oct_i = i32(oct_res);
  let inv_oct = 1.0 / f32(oct_res);
  let sub_n = select(1u, 2u, oct_res == 16u);
  let quad_count = sub_n * sub_n;
  let use_sh3 = u_lumen.sp_scalability.w < 0.5;

  let uniform_count = u32(grid_w * grid_h);
  let probe_idx = u32(pc.y * grid_w + pc.x);
  let total_probes = uniform_count + min(sp_ctrl[1], max_adaptive);
  let flat = lid.y * 8u + lid.x;

  if (probe_idx >= total_probes) {
    if (use_sh3) {
      if (flat < 7u) {
        textureStore(out_sp_irr, vec2<i32>(pc.x * 7 + i32(flat), pc.y), vec4<f32>(0.0));
      }
    } else {
      textureStore(out_sp_irr, pc * 8 + vec2<i32>(lid.xy), vec4<f32>(0.0));
    }
    return;
  }

  if (flat == 0u) {
    wg_valid = sp_probe_hdr1[probe_idx].w;
  }
  if (flat < 9u) {
    wg_sh_r[flat] = 0.0;
    wg_sh_g[flat] = 0.0;
    wg_sh_b[flat] = 0.0;
  }
  workgroupBarrier();

  if (wg_valid < 0.5) {
    if (use_sh3) {
      if (flat < 7u) {
        textureStore(out_sp_irr, vec2<i32>(pc.x * 7 + i32(flat), pc.y), vec4<f32>(0.0));
      }
    } else {
      textureStore(out_sp_irr, pc * 8 + vec2<i32>(lid.xy), vec4<f32>(0.0));
    }
    return;
  }

  // Parallel 27-thread SH3 projection across 9 coefficients x 3 channels.
  // Uniform equal-area solid-angle weight = 4*PI / (oct_res * oct_res).
  let norm_weight = (4.0 * PI) / f32(oct_res * oct_res);
  for (var q = 0u; q < quad_count; q = q + 1u) {
    let qx = (q & 1u) * 8u + lid.x;
    let qy = (q >> 1u) * 8u + lid.y;
    let oct_px = pc * oct_i + vec2<i32>(i32(qx), i32(qy));
    let s = textureLoad(t_sp_oct, oct_px, 0);
    wg_rad[flat] = select(vec3<f32>(0.0), max(s.rgb, vec3<f32>(0.0)), s.a > 0.0005);
    wg_dir[flat] = rc_equi_area_decode((vec2<f32>(f32(qx), f32(qy)) + vec2<f32>(0.5)) * inv_oct);
    workgroupBarrier();

    if (flat < 27u) {
      let sh_idx = flat % 9u;
      let ch = flat / 9u;
      var acc = 0.0;
      for (var k = 0u; k < 64u; k = k + 1u) {
        let y = lumen_sh3_basis(wg_dir[k], sh_idx);
        let r = wg_rad[k];
        let v = select(select(r.r, r.g, ch == 1u), r.b, ch == 2u);
        acc += v * y;
      }
      let contrib = acc * norm_weight;
      if (ch == 0u) {
        wg_sh_r[sh_idx] += contrib;
      } else if (ch == 1u) {
        wg_sh_g[sh_idx] += contrib;
      } else {
        wg_sh_b[sh_idx] += contrib;
      }
    }
    workgroupBarrier();
  }

  if (use_sh3) {
    // UE 5.9.0 IrradianceFormat == 0 (SH3): store 3-band SH3 directly in 7 RGBA16F texels per probe.
    if (flat < 7u) {
      var packed = vec4<f32>(0.0);
      switch (flat) {
        case 0u: {
          packed = vec4<f32>(wg_sh_r[0], wg_sh_g[0], wg_sh_b[0], 1.0);
        }
        case 1u: {
          packed = vec4<f32>(wg_sh_r[1], wg_sh_r[2], wg_sh_r[3], wg_sh_r[4]);
        }
        case 2u: {
          packed = vec4<f32>(wg_sh_r[5], wg_sh_r[6], wg_sh_r[7], wg_sh_r[8]);
        }
        case 3u: {
          packed = vec4<f32>(wg_sh_g[1], wg_sh_g[2], wg_sh_g[3], wg_sh_g[4]);
        }
        case 4u: {
          packed = vec4<f32>(wg_sh_g[5], wg_sh_g[6], wg_sh_g[7], wg_sh_g[8]);
        }
        case 5u: {
          packed = vec4<f32>(wg_sh_b[1], wg_sh_b[2], wg_sh_b[3], wg_sh_b[4]);
        }
        default: {
          packed = vec4<f32>(wg_sh_b[5], wg_sh_b[6], wg_sh_b[7], wg_sh_b[8]);
        }
      }
      let safe_packed = clamp(packed, vec4<f32>(-65000.0), vec4<f32>(65000.0));
      textureStore(out_sp_irr, vec2<i32>(pc.x * 7 + i32(flat), pc.y), safe_packed);
    }
    return;
  }

  // UE 5.9.0 IrradianceFormat == 1 (Oct 6x6+2): evaluate exact E(n)/PI directly on 64 texels (1px wrap border).
  let wrapped = oct_wrap_n(vec2<i32>(lid.xy) - vec2<i32>(1), 6);
  let eval_dir = rc_equi_area_decode((vec2<f32>(wrapped) + vec2<f32>(0.5)) / 6.0);
  var irr = vec3<f32>(0.0);
  for (var m = 0u; m < 9u; m = m + 1u) {
    let dt = lumen_sh3_diffuse_transfer_div_pi(eval_dir, m);
    irr += vec3<f32>(wg_sh_r[m], wg_sh_g[m], wg_sh_b[m]) * dt;
  }
  textureStore(out_sp_irr, pc * 8 + vec2<i32>(lid.xy), vec4<f32>(max(irr, vec3<f32>(0.0)), 1.0));
}
