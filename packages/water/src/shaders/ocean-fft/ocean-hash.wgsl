// SI-metric (m, m/s, m/s^2) WGSL implementation of Grid2D_OceanPatch Stage 1:
//   (OceanSurfaceEmitter_2, GPUComputeScript_7 Shader #4 @ 0x2bc819: ScratchModule_09,
//    CustomHlsl1AE17FFE... noise UV folding + WavesInSpectralSpaceAndFFTInX...)

const OCEAN_FFT_SIZE: u32 = 512u;
const OCEAN_FFT_WORKGROUP_SIZE: u32 = 256u;
const OCEAN_FFT_PAIRS_PER_THREAD: u32 = 1u;

const OCEAN_FFT_HALF_SIZE: u32 = OCEAN_FFT_SIZE / 2u;
const PI: f32 = 3.14159265358979323846;
const TWO_PI: f32 = 6.28318530717958647692;
const M_TO_CM: f32 = 100.0;
const CM_TO_M: f32 = 0.01;
const MAX_PHILLIPS_EXP_ARG: f32 = 80.0;

struct OceanFftParams {
  num_cells_x: u32,
  num_cells_y: u32,
  wind_alignment: i32,
  reserved_flags: u32,
  domain_length_m: f32,
  normal_domain_size_m: f32,
  gravity_mps2: f32,
  phillips_amplitude: f32,
  wind_angle_deg: f32,
  wind_speed_mps: f32,
  time_scale: f32,
  time_seconds: f32,
  slosh: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
};

@group(0) @binding(0) var<uniform> params: OceanFftParams;
@group(0) @binding(1) var noise_texture: texture_2d<f32>;
@group(0) @binding(2) var noise_sampler: sampler;
@group(0) @binding(3) var<storage, read_write> row_spectrum_out: array<vec2<f32>>;

var<workgroup> fft_group_shared: array<vec2<f32>, OCEAN_FFT_SIZE>;

//  spectral ocean FFT — ComplexMultEqs(ZA, ZB)
fn complex_mult_eqs(za: vec2<f32>, zb: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(za.x * zb.x - za.y * zb.y, za.x * zb.y + za.y * zb.x);
}

//  Grid2D_OceanPatch @ 0x2bc819 (spectral wave evaluation kernel):
// Folds 2D wave-number coordinates around (NumCellsX / 2, NumCellsY / 2) to evaluate initial phase UVs.
fn compute_ocean_noise_uvs(
  num_cells_x: i32,
  num_cells_y: i32,
  in_kx: i32,
  in_ky: i32,
) -> array<vec2<f32>, 4> {
  let half_x = max(num_cells_x / 2, 1);
  let half_y = max(num_cells_y / 2, 1);

  var pnt1 = vec2<i32>(in_kx, in_ky);
  var pnt2 = pnt1 + vec2<i32>(half_x, 0);

  if (pnt1.x > half_x) {
    pnt1.x = num_cells_x - pnt1.x;
  }
  if (pnt1.y > half_y) {
    pnt1.y = num_cells_y - pnt1.y;
  }
  if (pnt2.x > half_x) {
    pnt2.x = num_cells_x - pnt2.x;
  }
  if (pnt2.y > half_y) {
    pnt2.y = num_cells_y - pnt2.y;
  }

  let inv_half = vec2<f32>(1.0 / f32(half_x), 1.0 / f32(half_y));
  let uv1 = vec2<f32>(pnt1) * inv_half;
  let uv2 = vec2<f32>(pnt2) * inv_half;
  return array<vec2<f32>, 4>(uv1, uv2, uv1 + vec2<f32>(0.25), uv2 + vec2<f32>(0.25));
}

//  Grid2D_OceanPatch @ 0x2bc819 (WavesInSpectralSpaceAndFFTInX):
// Evaluates one spectral mode (j, scanline_idx) in SI meters (m), preserving exact cm dispersion
// and dimensionless integer wave-number denominator (k1^2 + k2^2)^2.
fn evaluate_spectral_mode(
  j_raw: i32,
  scanline_idx: i32,
  nx: i32,
  ny: i32,
  two_pi_on_l_cm: f32,
  speed_scale: f32,
  scaled_time: f32,
  principal_wave_l_cm: f32,
  wind_dir: vec2<f32>,
  alignment_pow: i32,
  row_sgn: f32,
  row_mask: f32,
  k2_aliased: i32,
  phase_forward: f32,
  phase_backward: f32,
) -> vec2<f32> {
  let nx_on_2 = nx / 2;
  var mask = row_mask;
  var sgn = row_sgn;
  var k1 = j_raw;

  if (k1 == nx_on_2) {
    mask = 0.0;
  }
  if (k1 > nx_on_2) {
    k1 = -(nx - k1);
    if (k2_aliased == 0) {
      sgn = -sgn;
    }
  }

  let k_vec = vec2<f32>(f32(k1) * two_pi_on_l_cm, f32(k2_aliased) * two_pi_on_l_cm);
  let k_mag = length(k_vec);

  var wave_amp_cm = 0.0;
  if (!(k1 == 0 && k2_aliased == 0) && k_mag > 0.0) {
    let k_mag_l = k_mag * principal_wave_l_cm;
    let k_dir = k_vec / k_mag;
    let wind_cos = dot(k_dir, wind_dir);
    let wind_cos_pow = pow(max(wind_cos * wind_cos, 0.0), f32(alignment_pow));
    let k_sqr = f32(k1 * k1 + k2_aliased * k2_aliased);
    let k_to_4 = k_sqr * k_sqr;
    let exp_arg = min(1.0 / max(k_mag_l * k_mag_l, 1.0e-12), MAX_PHILLIPS_EXP_ARG);
    let phillips_spectra = abs(params.phillips_amplitude) * wind_cos_pow / (exp(exp_arg) * k_to_4);
    wave_amp_cm = sqrt(max(phillips_spectra, 0.0));
  }

  // Convert complex wave amplitude from centimeters to ForgeaX SI meters (x 0.01).
  let wave_amp_m = wave_amp_cm * CM_TO_M;
  let omega_t = speed_scale * sqrt(k_mag) * scaled_time;

  let dispersion_fwd = sgn * (omega_t + TWO_PI * phase_forward);
  let cs_fwd = vec2<f32>(cos(dispersion_fwd), sin(dispersion_fwd));

  let dispersion_back = sgn * (omega_t + TWO_PI * phase_backward);
  let cs_back = vec2<f32>(cos(dispersion_back), -sin(dispersion_back));
  let wave_amp_back_m = wave_amp_m * params.slosh;

  return mask * (wave_amp_back_m * cs_back + wave_amp_m * cs_fwd);
}

@compute @workgroup_size(OCEAN_FFT_WORKGROUP_SIZE, 1, 1)
fn cs_main(
  @builtin(workgroup_id) workgroup_id: vec3<u32>,
  @builtin(local_invocation_id) local_id: vec3<u32>,
) {
  let scanline_idx = i32(workgroup_id.x);
  let tid = local_id.x;
  let nx = i32(OCEAN_FFT_SIZE);
  let ny = i32(OCEAN_FFT_SIZE);
  let ny_on_2 = ny / 2;

  // Convert SI-metric inputs (m, m/s, m/s^2) to internal cm units for exact dispersion parity.
  let l_cm = max(params.domain_length_m * M_TO_CM, 1.0e-3);
  let gravity_cm = max(params.gravity_mps2 * M_TO_CM, 1.0e-3);
  let wind_speed_cm = params.wind_speed_mps * M_TO_CM;
  let two_pi_on_l_cm = TWO_PI / l_cm;
  // Deep-water dispersion: omega = sqrt(g_cm * k_mag), where k_mag already carries (2*pi / l_cm).
  let speed_scale = sqrt(gravity_cm);
  let scaled_time = params.time_scale * params.time_seconds;

  var wind_angle_deg = params.wind_angle_deg % 360.0;
  if (wind_angle_deg < 0.0) {
    wind_angle_deg = wind_angle_deg + 360.0;
  }
  let wind_angle_rad = -(PI / 180.0) * wind_angle_deg;
  let wind_dir = vec2<f32>(cos(wind_angle_rad), sin(wind_angle_rad));

  var principal_wave_l_cm = 1.0;
  if (abs(wind_speed_cm) > 0.001) {
    principal_wave_l_cm = wind_speed_cm * wind_speed_cm * TWO_PI / gravity_cm;
  }
  let alignment_pow = clamp(params.wind_alignment, 1, 20);

  var row_sgn = 1.0;
  if (wind_angle_deg >= 180.0) {
    row_sgn = -row_sgn;
  }
  if (wind_speed_cm < 0.0) {
    row_sgn = -row_sgn;
  }

  var row_mask = 1.0;
  var k2 = scanline_idx;
  if (k2 == ny_on_2) {
    row_mask = 0.0;
  } else if (k2 > ny_on_2) {
    k2 = -(ny - k2);
    row_sgn = -row_sgn;
  }

  var v0: array<vec2<f32>, OCEAN_FFT_PAIRS_PER_THREAD>;
  var v1: array<vec2<f32>, OCEAN_FFT_PAIRS_PER_THREAD>;

  for (var pair: u32 = 0u; pair < OCEAN_FFT_PAIRS_PER_THREAD; pair = pair + 1u) {
    let butterfly_idx = tid + pair * OCEAN_FFT_WORKGROUP_SIZE;
    let uvs = compute_ocean_noise_uvs(nx, ny, i32(butterfly_idx), scanline_idx);
    let n_pt1 = textureSampleLevel(noise_texture, noise_sampler, uvs[0], 0.0);
    let n_pt2 = textureSampleLevel(noise_texture, noise_sampler, uvs[1], 0.0);
    let n_pt1_back = textureSampleLevel(noise_texture, noise_sampler, uvs[2], 0.0);
    let n_pt2_back = textureSampleLevel(noise_texture, noise_sampler, uvs[3], 0.0);

    let noise_fwd = fract(20.0 * vec2<f32>(length(n_pt1), length(n_pt2)));
    let noise_back = fract(20.0 * vec2<f32>(length(n_pt1_back), length(n_pt2_back)));

    v0[pair] = evaluate_spectral_mode(
      i32(butterfly_idx),
      scanline_idx,
      nx,
      ny,
      two_pi_on_l_cm,
      speed_scale,
      scaled_time,
      principal_wave_l_cm,
      wind_dir,
      alignment_pow,
      row_sgn,
      row_mask,
      k2,
      noise_fwd.x,
      noise_back.x,
    );
    v1[pair] = evaluate_spectral_mode(
      i32(butterfly_idx + OCEAN_FFT_HALF_SIZE),
      scanline_idx,
      nx,
      ny,
      two_pi_on_l_cm,
      speed_scale,
      scaled_time,
      principal_wave_l_cm,
      wind_dir,
      alignment_pow,
      row_sgn,
      row_mask,
      k2,
      noise_fwd.y,
      noise_back.y,
    );
  }

  // Stage 1 Radix-2 Stockham FFT along X (FFTsgn = +1.0, unnormalized, positive twiddle).
  var ns: u32 = 1u;
  while (ns < OCEAN_FFT_HALF_SIZE) {
    for (var pair: u32 = 0u; pair < OCEAN_FFT_PAIRS_PER_THREAD; pair = pair + 1u) {
      let butterfly_idx = tid + pair * OCEAN_FFT_WORKGROUP_SIZE;
      let idx_d = (butterfly_idx / ns) * (ns * 2u) + (butterfly_idx % ns);
      let theta = TWO_PI * f32(butterfly_idx % ns) / f32(ns * 2u);
      let twiddle = vec2<f32>(cos(theta), sin(theta));
      let rhs = complex_mult_eqs(v1[pair], twiddle);
      let base = v0[pair];
      fft_group_shared[idx_d] = base + rhs;
      fft_group_shared[idx_d + ns] = base - rhs;
    }
    workgroupBarrier();
    for (var pair: u32 = 0u; pair < OCEAN_FFT_PAIRS_PER_THREAD; pair = pair + 1u) {
      let butterfly_idx = tid + pair * OCEAN_FFT_WORKGROUP_SIZE;
      v0[pair] = fft_group_shared[butterfly_idx];
      v1[pair] = fft_group_shared[butterfly_idx + OCEAN_FFT_HALF_SIZE];
    }
    workgroupBarrier();
    ns = ns * 2u;
  }

  // Final butterfly stage (ns == OCEAN_FFT_HALF_SIZE) writes directly to row_spectrum_out.
  let row_offset = workgroup_id.x * OCEAN_FFT_SIZE;
  for (var pair: u32 = 0u; pair < OCEAN_FFT_PAIRS_PER_THREAD; pair = pair + 1u) {
    let butterfly_idx = tid + pair * OCEAN_FFT_WORKGROUP_SIZE;
    let theta = TWO_PI * f32(butterfly_idx) / f32(OCEAN_FFT_SIZE);
    let twiddle = vec2<f32>(cos(theta), sin(theta));
    let rhs = complex_mult_eqs(v1[pair], twiddle);
    let base = v0[pair];
    row_spectrum_out[row_offset + butterfly_idx] = base + rhs;
    row_spectrum_out[row_offset + butterfly_idx + OCEAN_FFT_HALF_SIZE] = base - rhs;
  }
}
