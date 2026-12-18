
// Pass 5A: UE 5.8.1 LumenScreenProbeFiltering.usf:815-955 ScreenProbeConvertToIrradianceCS
// 64-thread parallel projection of 8x8 Clarberg equal-area octahedral radiance into 3-band SH3
// with strict uniform equal-area solid-angle weight (4*PI / 64, ZERO irr_sum/nd_sum energy bug,
// ZERO ad-hoc probe_ao double-darkening), then direct evaluation into 6x6+2 octahedral irradiance.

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

  let uniform_count = u32(grid_w * grid_h);
  let probe_idx = u32(pc.y * grid_w + pc.x);
  let total_probes = uniform_count + min(sp_ctrl[1], max_adaptive);
  let oct_px = pc * 8 + vec2<i32>(lid.xy);
  if (probe_idx >= total_probes) {
    textureStore(out_sp_irr, oct_px, vec4<f32>(0.0));
    return;
  }

  let flat = lid.y * 8u + lid.x;
  if (flat == 0u) {
    wg_valid = sp_probe_hdr1[probe_idx].w;
  }
  let s = textureLoad(t_sp_oct, oct_px, 0);
  wg_rad[flat] = select(vec3<f32>(0.0), max(s.rgb, vec3<f32>(0.0)), s.a > 0.0005);
  wg_dir[flat] = rc_equi_area_decode((vec2<f32>(lid.xy) + vec2<f32>(0.5)) * 0.125);
  workgroupBarrier();

  if (wg_valid < 0.5) {
    textureStore(out_sp_irr, oct_px, vec4<f32>(0.0));
    return;
  }

  // Parallel 27-thread SH3 projection across 9 coefficients x 3 channels (uniform weight 4*PI / 64).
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
    let norm_val = acc * (4.0 * PI / 64.0);
    if (ch == 0u) {
      wg_sh_r[sh_idx] = norm_val;
    } else if (ch == 1u) {
      wg_sh_g[sh_idx] = norm_val;
    } else {
      wg_sh_b[sh_idx] = norm_val;
    }
  }
  workgroupBarrier();

  // Evaluate exact E(n)/PI irradiance directly on all 64 texels of 6x6+2 (1px octahedral wrap border).
  let wrapped = oct_wrap_n(vec2<i32>(lid.xy) - vec2<i32>(1), 6);
  let eval_dir = rc_equi_area_decode((vec2<f32>(wrapped) + vec2<f32>(0.5)) / 6.0);
  var irr = vec3<f32>(0.0);
  for (var m = 0u; m < 9u; m = m + 1u) {
    let dt = lumen_sh3_diffuse_transfer_div_pi(eval_dir, m);
    irr += vec3<f32>(wg_sh_r[m], wg_sh_g[m], wg_sh_b[m]) * dt;
  }
  textureStore(out_sp_irr, oct_px, vec4<f32>(max(irr, vec3<f32>(0.0)), 1.0));
}
