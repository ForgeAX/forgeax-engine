// SI-metric (m, m/s) & ForgeaX RH Y-up WaterInfo orthographic capture, merge, and velocity-blur shaders.

#ifdef WATER_INFO_CAPTURE
const WATER_INFO_TWO_PI: f32 = 6.283185307179586;

struct WaterInfoCaptureUniforms {
  view_proj: mat4x4<f32>,
  world_matrix: mat4x4<f32>,
  // x = baseYM, y = invCaptureSpanPerM, z = encodeFlowFlag (1.0 = ColorPass, 0.0 = Depth/Dilation), w = 0.0
  height_and_flags: vec4<f32>,
};

@group(0) @binding(0) var<uniform> draw_u: WaterInfoCaptureUniforms;

// Standard 48-byte vertex layout (ABI-6: COLOR_0 packed in tangent.xyz with tangent.w = 3.0 + a > 1.5).
struct WaterInfoCaptureVertexInput {
  @location(0) local_pos: vec3<f32>,
  @location(3) tangent_or_color: vec4<f32>,
};

struct WaterInfoCaptureVsOut {
  @builtin(position) position: vec4<f32>,
  @location(0) rel_norm_y: f32,
  @location(1) normalized_flow: vec2<f32>,
};

// Decodes polar vertex flow (R = speed / maxVelocity, G = heading / TWO_PI) into Cartesian [0, 1]^2
// in the vertex shader so triangles straddling the 0 / 2*PI seam interpolate linearly without wrap artifacts.
@vertex
fn vs_main(input: WaterInfoCaptureVertexInput) -> WaterInfoCaptureVsOut {
  var out: WaterInfoCaptureVsOut;
  let world_pos = (draw_u.world_matrix * vec4<f32>(input.local_pos, 1.0)).xyz;
  let raw_clip = draw_u.view_proj * vec4<f32>(world_pos, 1.0);
  out.position = vec4<f32>(raw_clip.xy, clamp(raw_clip.z, 0.0, 1.0), 1.0);
  out.rel_norm_y = (world_pos.y - draw_u.height_and_flags.x) * draw_u.height_and_flags.y;

  var normalized_flow = vec2<f32>(0.5, 0.5);
  if (draw_u.height_and_flags.z > 0.5 && input.tangent_or_color.w > 1.5) {
    let speed_norm = clamp(input.tangent_or_color.x, 0.0, 1.0);
    if (speed_norm > 0.0) {
      let angle = input.tangent_or_color.y * WATER_INFO_TWO_PI;
      let local_dir = vec3<f32>(cos(angle), 0.0, sin(angle));
      let world_dir3 = (draw_u.world_matrix * vec4<f32>(local_dir, 0.0)).xyz;
      let dir_xz_len = length(world_dir3.xz);
      let world_dir_xz = select(local_dir.xz, world_dir3.xz / dir_xz_len, dir_xz_len > 1.0e-6);
      normalized_flow = clamp(
        vec2<f32>(0.5, 0.5) + 0.5 * speed_norm * world_dir_xz,
        vec2<f32>(0.0, 0.0),
        vec2<f32>(1.0, 1.0),
      );
    }
  }
  out.normalized_flow = normalized_flow;
  return out;
}

// R = normalized elevation in [baseYM, captureYM], GB = normalized flow in [0, 1]^2, A = coverage (1.0).
@fragment
fn fs_main(in: WaterInfoCaptureVsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(in.rel_norm_y, in.normalized_flow.x, in.normalized_flow.y, 1.0);
}
#else
struct WaterInfoPassUniforms {
  // a: x = widthPx, y = heightPx, z = captureYM, w = normHeightCompareEpsilon
  a: vec4<f32>,
  // b: x = waterYMinM, y = waterYMaxM, z = groundYMinM, w = undergroundDilationDepthOffsetM (0.64 m)
  b: vec4<f32>,
  // c: x = blurRadius, y = dilationOverwriteMinimumDistanceM (1.28 m), z = baseYM, w = captureSpanM
  c: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: WaterInfoPassUniforms;

#ifdef WATER_INFO_FINALIZE
@group(0) @binding(1) var merged_tex: texture_2d<f32>;

// Velocity box-blur finalize pass:
// Dual strict gate: sample_info.z > 0.0 AND decoded water_z > ground_z so dry zero-flow terrain
// and underground-squashed dilation pixels never dilute shoreline river flow velocity.
fn eval_water_info_finalize(p: vec2<i32>, size: vec2<i32>) -> vec4<f32> {
  let max_coord = max(size - vec2<i32>(1), vec2<i32>(0));
  let center_coord = clamp(p, vec2<i32>(0), max_coord);
  let center_info = textureLoad(merged_tex, center_coord, 0);

  let radius = clamp(i32(u.c.x), 0, 16);
  let water_z_min = u.b.x;
  let water_z_max = u.b.y;
  let ground_z_min = u.b.z;

  var accum = vec2<f32>(0.0, 0.0);
  var neighbors = 0.0;

  for (var offset_x = -radius; offset_x <= radius; offset_x = offset_x + 1) {
    for (var offset_y = -radius; offset_y <= radius; offset_y = offset_y + 1) {
      let current_coords = p + vec2<i32>(offset_x, offset_y);
      if (
        current_coords.x < 0 ||
        current_coords.y < 0 ||
        current_coords.x >= size.x ||
        current_coords.y >= size.y
      ) {
        continue;
      }
      let sample_info = textureLoad(merged_tex, current_coords, 0);
      if (sample_info.z > 0.0) {
        let water_z = sample_info.z * (water_z_max - water_z_min) + water_z_min;
        let ground_z = sample_info.w * (water_z_max - ground_z_min) + ground_z_min;
        if (water_z > ground_z) {
          accum = accum + sample_info.xy;
          neighbors = neighbors + 1.0;
        }
      }
    }
  }

  if (neighbors > 0.0) {
    accum = accum / neighbors;
  }

  return vec4<f32>(accum, center_info.z, center_info.w);
}
#else
@group(0) @binding(1) var ground_tex: texture_2d<f32>;
@group(0) @binding(2) var water_tex: texture_2d<f32>;
@group(0) @binding(3) var dilation_tex: texture_2d<f32>;

// Normalizes elevation into [0, 1]. When min_height == max_height (e.g. flat zero-channelDepth lake),
// values >= min_height map to 1.0 while squashed underground dilation heights (< min_height) map to 0.0.
fn normalize_height(height: f32, min_height: f32, max_height: f32) -> f32 {
  if (min_height == max_height) {
    return select(0.0, 1.0, height >= min_height);
  }
  return clamp((height - min_height) / (max_height - min_height), 0.0, 1.0);
}

// Merges orthographic ground, water-surface, and shoreline-dilation captures into the WaterInfo map.
fn eval_water_info_merge(p: vec2<i32>, size: vec2<i32>) -> vec4<f32> {
  let max_coord = max(size - vec2<i32>(1), vec2<i32>(0));
  let coord = clamp(p, vec2<i32>(0), max_coord);

  let ground_sample = textureLoad(ground_tex, coord, 0);
  let water_sample = textureLoad(water_tex, coord, 0);
  let dilation_sample = textureLoad(dilation_tex, coord, 0);

  let norm_eps = u.a.w;
  let water_z_min = u.b.x;
  let water_z_max = u.b.y;
  let ground_z_min = u.b.z;
  let underground_dilation_depth_offset = u.b.w;
  let dilation_overwrite_minimum_distance = u.c.y;
  let base_y = u.c.z;
  let capture_span = max(u.c.w, 1.0e-3);

  // Uncovered terrain pixels clamp to ground_z_min.
  var ground_z = ground_z_min;
  if (ground_sample.a >= 0.5) {
    ground_z = max(base_y + ground_sample.r * capture_span, ground_z_min);
  }

  // Normalized [0, 1] elevation comparison prevents rgba16float half-ULP precision loss on flat lakes.
  let norm_water_min = (water_z_min - base_y) / capture_span;
  let norm_water_max = (water_z_max - base_y) / capture_span;

  let raw_water_z = base_y + water_sample.r * capture_span;
  var dilated_z = base_y + dilation_sample.r * capture_span;

  let has_dilation_data =
    (dilation_sample.a >= 0.5) &&
    (dilation_sample.r <= norm_water_max + norm_eps) &&
    (dilation_sample.r >= norm_water_min - norm_eps);

  var has_valid_water_data =
    (water_sample.a >= 0.5) &&
    (water_sample.r >= norm_water_min - norm_eps);

  // Suppress buried water samples when shoreline dilation is present more than dilation_overwrite_minimum_distance (1.28 m) under ground.
  if (has_dilation_data && (raw_water_z + dilation_overwrite_minimum_distance < ground_z)) {
    has_valid_water_data = false;
  }

  let normalized_ground_z = normalize_height(ground_z, ground_z_min, water_z_max);

  if (has_valid_water_data) {
    let water_z = max(raw_water_z, water_z_min);
    let normalized_water_z = normalize_height(water_z, water_z_min, water_z_max);
    return vec4<f32>(water_sample.gb, normalized_water_z, normalized_ground_z);
  }

  if (has_dilation_data) {
    // Unconditionally push dilated shoreline water below ground_z (even when uncovered terrain
    // defaulted to ground_z_min) so ashore dilation never reads as above-ground standing water.
    if (dilated_z > ground_z) {
      dilated_z = ground_z - underground_dilation_depth_offset;
    }
    let normalized_water_z = normalize_height(dilated_z, water_z_min, water_z_max);
    return vec4<f32>(0.0, 0.0, normalized_water_z, normalized_ground_z);
  }

  // Neither water nor dilation coverage: emit zero velocity/water height and normalized ground elevation.
  return vec4<f32>(0.0, 0.0, 0.0, normalized_ground_z);
}
#endif
#endif
