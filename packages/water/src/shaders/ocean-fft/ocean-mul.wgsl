// SI-metric WGSL implementation of Grid2D_OceanPatch Stage 2:
//   (OceanSurfaceEmitter_2, GPUComputeScript_7 Shader #5 @ 0x2c70ee: ScratchModule001 / YASC45FFT)

const OCEAN_FFT_SIZE: u32 = 512u;
const OCEAN_FFT_WORKGROUP_SIZE: u32 = 256u;
const OCEAN_FFT_PAIRS_PER_THREAD: u32 = 1u;

const OCEAN_FFT_HALF_SIZE: u32 = OCEAN_FFT_SIZE / 2u;
const TWO_PI: f32 = 6.28318530717958647692;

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
@group(0) @binding(1) var<storage, read> row_spectrum_in: array<vec2<f32>>;
@group(0) @binding(2) var<storage, read_write> spatial_field_out: array<vec2<f32>>;

var<workgroup> fft_group_shared: array<vec2<f32>, OCEAN_FFT_SIZE>;

//  spectral ocean FFT — ComplexMultEqs(ZA, ZB)
fn complex_mult_eqs(za: vec2<f32>, zb: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(za.x * zb.x - za.y * zb.y, za.x * zb.y + za.y * zb.x);
}

@compute @workgroup_size(OCEAN_FFT_WORKGROUP_SIZE, 1, 1)
fn cs_main(
  @builtin(workgroup_id) workgroup_id: vec3<u32>,
  @builtin(local_invocation_id) local_id: vec3<u32>,
) {
  let col_x = min(workgroup_id.x, max(params.num_cells_x, 1u) - 1u);
  let tid = local_id.x;

  var v0: array<vec2<f32>, OCEAN_FFT_PAIRS_PER_THREAD>;
  var v1: array<vec2<f32>, OCEAN_FFT_PAIRS_PER_THREAD>;

  for (var pair: u32 = 0u; pair < OCEAN_FFT_PAIRS_PER_THREAD; pair = pair + 1u) {
    let butterfly_idx = tid + pair * OCEAN_FFT_WORKGROUP_SIZE;
    let y0 = butterfly_idx;
    let y1 = butterfly_idx + OCEAN_FFT_HALF_SIZE;
    v0[pair] = row_spectrum_in[y0 * OCEAN_FFT_SIZE + col_x];
    v1[pair] = row_spectrum_in[y1 * OCEAN_FFT_SIZE + col_x];
  }

  // Stage 2 Radix-2 Stockham FFT along Y (FFTsgn = +1.0, unnormalized, positive twiddle).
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

  // Final butterfly stage (ns == OCEAN_FFT_HALF_SIZE) writes spatial wave height field (m).
  for (var pair: u32 = 0u; pair < OCEAN_FFT_PAIRS_PER_THREAD; pair = pair + 1u) {
    let butterfly_idx = tid + pair * OCEAN_FFT_WORKGROUP_SIZE;
    let theta = TWO_PI * f32(butterfly_idx) / f32(OCEAN_FFT_SIZE);
    let twiddle = vec2<f32>(cos(theta), sin(theta));
    let rhs = complex_mult_eqs(v1[pair], twiddle);
    let base = v0[pair];
    let y0 = butterfly_idx;
    let y1 = butterfly_idx + OCEAN_FFT_HALF_SIZE;
    spatial_field_out[y0 * OCEAN_FFT_SIZE + col_x] = base + rhs;
    spatial_field_out[y1 * OCEAN_FFT_SIZE + col_x] = base - rhs;
  }
}
