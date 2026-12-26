#define_import_path forgeax_material::light_function_atlas_bake
#pragma material_slot light_function

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::slot::light_function::{evaluate_light_function}

// Dynamic-offset per-slot bake uniform (256-byte aligned slots on host).
// @group(1) is reserved for the zero-copy MaterialAsset parameter BindGroup.
struct LightFunctionBakeUniforms {
  // xy = 1.0 / max(1.0, slotRes - 1.0)
  // zw = -(slotOriginPx + 0.5) * xy
  svPositionToUvScaleBias : vec4<f32>,
  // xy = 1.0 / slotRes, z = frameTime (seconds), w = bitcast<f32>(formatFlags)
  texelSizeTimeFlags      : vec4<f32>,
};

@group(0) @binding(0) var<uniform> lightFunctionBake : LightFunctionBakeUniforms;

struct LightFunctionBakeVertexOutput {
  @builtin(position) position : vec4<f32>,
};

const LF_BAKE_PI : f32 = 3.141592653589793;
const LF_BAKE_TWO_PI : f32 = 6.283185307179586;
// Bit 8 of texelSizeTimeFlags.w enables UE 5.9 4x bake supersampling (0.25 * texelSize).
const LF_BAKE_FLAG_SUPERSAMPLE : u32 = 0x100u;

// Fullscreen triangle without a vertex buffer (draw(3, 1, 0, 0)).
// Viewport and scissor rect isolate each Atlas slot.
@vertex
fn vs_main(@builtin(vertex_index) vertexIndex : u32) -> LightFunctionBakeVertexOutput {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  var out : LightFunctionBakeVertexOutput;
  out.position = vec4<f32>(positions[vertexIndex], 0.0, 1.0);
  return out;
}

// Inverse Y-up equirectangular spherical mapping matching lighting-light-function.wgsl:
//   phi   = uv.x * 2*pi - pi   -> atan2(d.z, d.x)
//   theta = uv.y * pi          -> acos(d.y)   (v=0: +Y zenith, v=1: -Y nadir)
fn lightFunctionSphericalDirection(uv : vec2<f32>) -> vec3<f32> {
  let phi = uv.x * LF_BAKE_TWO_PI - LF_BAKE_PI;
  let theta = uv.y * LF_BAKE_PI;
  let sinTheta = sin(theta);
  return vec3<f32>(sinTheta * cos(phi), cos(theta), sinTheta * sin(phi));
}

fn evaluateLightFunctionSample(uv : vec2<f32>) -> vec3<f32> {
  let clampedUv = saturate(uv);
  let input = LightFunctionInput(
    clampedUv,
    lightFunctionSphericalDirection(clampedUv),
    lightFunctionBake.texelSizeTimeFlags.z,
    lightFunctionBake.texelSizeTimeFlags.xy,
  );
  return max(evaluate_light_function(input), vec3<f32>(0.0));
}

fn encodeLightFunctionOutput(linearColor : vec3<f32>) -> vec4<f32> {
  let safeColor = max(linearColor, vec3<f32>(0.0));
#ifdef LIGHT_FUNCTION_FORMAT_R8
  let luma = dot(safeColor, vec3<f32>(0.2126, 0.7152, 0.0722));
  return vec4<f32>(sqrt(saturate(luma)), 0.0, 0.0, 1.0);
#else
#ifdef LIGHT_FUNCTION_FORMAT_RGBA16F
  return vec4<f32>(clamp(safeColor, vec3<f32>(0.0), vec3<f32>(65504.0)), 1.0);
#else
  // Default / LIGHT_FUNCTION_FORMAT_RGBA8: gamma-2.0 sqrt encoding for 8-bit dark precision.
  return vec4<f32>(sqrt(saturate(safeColor)), 1.0);
#endif
#endif
}

@fragment
fn fs_main(in : LightFunctionBakeVertexOutput) -> @location(0) vec4<f32> {
  let uv =
    in.position.xy * lightFunctionBake.svPositionToUvScaleBias.xy +
      lightFunctionBake.svPositionToUvScaleBias.zw;
  let flags = bitcast<u32>(lightFunctionBake.texelSizeTimeFlags.w);
  var linearColor : vec3<f32>;
  // Uniform branch on uniform buffer flag keeps textureSample derivative control flow valid.
  if ((flags & LF_BAKE_FLAG_SUPERSAMPLE) != 0u) {
    // UE 5.9 LightFunctionAtlasRender.usf 4x supersample pattern: +/-0.25 * texelSize.
    let uvOffset = 0.25 * lightFunctionBake.texelSizeTimeFlags.xy;
    linearColor = (
      evaluateLightFunctionSample(uv + uvOffset * vec2<f32>(-1.0, -1.0)) +
      evaluateLightFunctionSample(uv + uvOffset * vec2<f32>(-1.0, 1.0)) +
      evaluateLightFunctionSample(uv + uvOffset * vec2<f32>(1.0, 1.0)) +
      evaluateLightFunctionSample(uv + uvOffset * vec2<f32>(1.0, -1.0))
    ) * 0.25;
  } else {
    linearColor = evaluateLightFunctionSample(uv);
  }
  return encodeLightFunctionOutput(linearColor);
}
