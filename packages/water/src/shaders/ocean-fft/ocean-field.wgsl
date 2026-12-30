// SI-metric (m) & ForgeaX RH Y-up spectral ocean FFT Stage 3 (spatial height -> normal + height map):
// Stores ForgeaX RH Y-up (normal.x, normal.y, normal.z, heightM) into mipmapped rgba16float
// OceanNormalRT so water-advanced-sampling.wgsl and water-surface.wgsl reconstruct Y-up normals directly.

const MAX_F16_SAFE_MAGNITUDE: f32 = 65500.0;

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
@group(0) @binding(1) var<storage, read> spatial_field_in: array<vec2<f32>>;
@group(0) @binding(2) var out_ocean_normal_rt: texture_storage_2d<rgba16float, write>;

fn sanitize_f16_scalar(value: f32) -> f32 {
  if (value != value) {
    return 0.0;
  }
  return clamp(value, -MAX_F16_SAFE_MAGNITUDE, MAX_F16_SAFE_MAGNITUDE);
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) global_id: vec3<u32>) {
  let num_cells_x = params.num_cells_x;
  let num_cells_y = params.num_cells_y;
  if (global_id.x >= num_cells_x || global_id.y >= num_cells_y) {
    return;
  }

  let ix = global_id.x;
  let iy = global_id.y;
  let x_right = select(ix + 1u, 0u, ix + 1u >= num_cells_x);
  let y_up = select(iy + 1u, 0u, iy + 1u >= num_cells_y);

  let h_here = sanitize_f16_scalar(spatial_field_in[iy * num_cells_x + ix].x);
  let h_right = sanitize_f16_scalar(spatial_field_in[iy * num_cells_x + x_right].x);
  let h_up = sanitize_f16_scalar(spatial_field_in[y_up * num_cells_x + ix].x);

  // Forward-difference grid spacing dx = normal_domain_size_m / num_cells_x (default 1.50 m / 512).
  // Cross product of RH Y-up tangents T_z(0, h_up - h, dx) x T_x(dx, h_right - h, 0) yields
  // normalize(-(h_right - h)/dx, +1, -(h_up - h)/dx).
  let dx_m = max(params.normal_domain_size_m / f32(max(num_cells_x, 1u)), 1.0e-6);
  let slope_x = clamp((h_right - h_here) / dx_m, -MAX_F16_SAFE_MAGNITUDE, MAX_F16_SAFE_MAGNITUDE);
  let slope_z = clamp((h_up - h_here) / dx_m, -MAX_F16_SAFE_MAGNITUDE, MAX_F16_SAFE_MAGNITUDE);

  let unnormalized_y_up = vec3<f32>(-slope_x, 1.0, -slope_z);
  let len_sq = dot(unnormalized_y_up, unnormalized_y_up);
  let normal_y_up = select(
    vec3<f32>(0.0, 1.0, 0.0),
    unnormalized_y_up * inverseSqrt(len_sq),
    len_sq > 1.0e-20 && len_sq <= 1.0e30,
  );

  textureStore(
    out_ocean_normal_rt,
    vec2<i32>(i32(ix), i32(iy)),
    vec4<f32>(normal_y_up, h_here),
  );
}
