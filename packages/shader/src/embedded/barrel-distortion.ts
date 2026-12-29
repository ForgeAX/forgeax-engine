/**
 * Authoritative display-to-scene barrel distortion coordinate function shared
 * between the GPU post-process pass and f32 device precision probes.
 */
export const BARREL_DISTORTION_WGSL_COORDINATE = /* wgsl */ `
struct BarrelDistortionParams {
  strength : f32,
  centerX : f32,
  centerY : f32,
  radiusSquared : f32,
};

fn barrel_distortion_display_to_scene_uv(
  inputUv : vec2<f32>,
  params : BarrelDistortionParams,
  dimensions : vec2<f32>,
) -> vec2<f32> {
  let aspect = dimensions.x / max(dimensions.y, 1.0);
  let p = vec2<f32>(
    2.0 * aspect * (inputUv.x - params.centerX),
    2.0 * (inputUv.y - params.centerY),
  );
  let t = dot(p, p) / max(params.radiusSquared, 1e-6);
  let scale = (1.0 - params.strength) / (1.0 - params.strength * t);
  return saturate(
    vec2<f32>(
      params.centerX + (inputUv.x - params.centerX) * scale,
      params.centerY + (inputUv.y - params.centerY) * scale,
    ),
  );
}
`;

/** Authoritative fullscreen barrel distortion WGSL pass (group 1 bindings 0..2). */
export const BARREL_DISTORTION_WGSL = /* wgsl */ `${BARREL_DISTORTION_WGSL_COORDINATE}
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

fn fullscreen_triangle(vertex_index : u32) -> FullscreenOutput {
  var x : f32 = -1.0;
  var y : f32 = -1.0;
  if (vertex_index == 1u) { x = 3.0; }
  if (vertex_index == 2u) { y = 3.0; }
  let u : f32 = (x + 1.0) * 0.5;
  let v : f32 = 1.0 - (y + 1.0) * 0.5;
  var out : FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}

@group(1) @binding(0) var sceneColor : texture_2d<f32>;
@group(1) @binding(1) var sceneSampler : sampler;
@group(1) @binding(2) var<uniform> params : BarrelDistortionParams;

@vertex
fn vs_main(@builtin(vertex_index) vertex_index : u32) -> FullscreenOutput {
  return fullscreen_triangle(vertex_index);
}

@fragment
fn fs_main(input : FullscreenOutput) -> @location(0) vec4<f32> {
  let dimensions = vec2<f32>(textureDimensions(sceneColor));
  let sampleUv = barrel_distortion_display_to_scene_uv(input.uv, params, dimensions);
  return textureSampleLevel(sceneColor, sceneSampler, sampleUv, 0.0);
}
`;
