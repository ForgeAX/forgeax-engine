#define_import_path forgeax_material::light_function_screen
#pragma material_slot light_function

#import forgeax_material::light_function_v1::{LightFunctionInput}
#import forgeax_material::slot::light_function::{evaluate_light_function}

// Per-light screen-space evaluation uniform (176 bytes, UE 5.9 LightFunctionPixelShader.usf).
// @group(1) is reserved for the zero-copy MaterialAsset parameter BindGroup.
struct LightFunctionScreenUniforms {
  // Inverse jittered view-projection matrix matching t_scene_depth.
  invViewProj      : mat4x4<f32>,
  // World-to-light local basis pre-multiplied on CPU by 1/scale, roll, and anchor.
  worldToLight     : mat4x4<f32>,
  // xyz = camera world position, w = fadeDistance (<= 0 disables radial distance fade).
  cameraPosFade    : vec4<f32>,
  // x = tanOuter (Spot/perspective Rect, 0 for ortho), y = shadowFadeFraction [0, 1],
  // z = disabledBrightness [0, 1], w = frameTime (seconds).
  lightParams      : vec4<f32>,
  // xy = 1.0 / screenDims, z = bitcast<f32>(lightType | (uvMode << 8u) | (formatFlags << 16u)), w = unused.
  viewportAndFlags : vec4<f32>,
};

@group(0) @binding(0) var<uniform> lightFunctionScreen : LightFunctionScreenUniforms;
@group(0) @binding(1) var t_scene_depth : texture_depth_2d;

struct LightFunctionScreenVertexOutput {
  @builtin(position) position : vec4<f32>,
};

const LF_SCREEN_TYPE_POINT : u32 = 0u;
const LF_SCREEN_TYPE_SPOT : u32 = 1u;
const LF_SCREEN_TYPE_RECT : u32 = 2u;

const LF_SCREEN_UV_MODE_CLAMP : u32 = 1u;

const LF_SCREEN_FORMAT_RGBA8 : u32 = 0u;
const LF_SCREEN_FORMAT_R8 : u32 = 1u;

const LF_SCREEN_PI : f32 = 3.141592653589793;
const LF_SCREEN_INV_PI : f32 = 0.3183098861837907;
const LF_SCREEN_INV_TWO_PI : f32 = 0.15915494309189535;

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex : u32) -> LightFunctionScreenVertexOutput {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  var out : LightFunctionScreenVertexOutput;
  out.position = vec4<f32>(positions[vertexIndex], 0.0, 1.0);
  return out;
}

@fragment
fn fs_main(in : LightFunctionScreenVertexOutput) -> @location(0) vec4<f32> {
  let px = vec2<i32>(in.position.xy);
  let depth = textureLoad(t_scene_depth, px, 0);
  let isSky = depth <= 0.0;
  let safeDepth = select(depth, 0.5, isSky);

  let uvPx = in.position.xy * lightFunctionScreen.viewportAndFlags.xy;
  let ndc = vec4<f32>(uvPx.x * 2.0 - 1.0, 1.0 - uvPx.y * 2.0, safeDepth, 1.0);
  let worldH = lightFunctionScreen.invViewProj * ndc;
  let worldPos = worldH.xyz / max(abs(worldH.w), 1e-6) * select(-1.0, 1.0, worldH.w >= 0.0);

  let hom = lightFunctionScreen.worldToLight * vec4<f32>(worldPos, 1.0);
  let lv = hom.xyz / max(abs(hom.w), 1e-6);

  let flags = bitcast<u32>(lightFunctionScreen.viewportAndFlags.z);
  let lightType = flags & 0xffu;
  let uvMode = (flags >> 8u) & 0x7fu;
  let formatFlags = (flags >> 16u) & 0xffu;
  let tanOuter = lightFunctionScreen.lightParams.x;

  var uv = vec2<f32>(0.5);
  var lightVector = vec3<f32>(0.0, 0.0, 1.0);
  var outOfBounds = false;

  if (lightType == LF_SCREEN_TYPE_POINT) {
    // Native 3D unit light vector avoids equirectangular distortion on cubemaps and 3D noise.
    let lenSq = dot(lv, lv);
    let d = select(vec3<f32>(0.0, 1.0, 0.0), lv * inverseSqrt(lenSq), lenSq > 1e-12);
    lightVector = d;
    uv = vec2<f32>(
      (atan2(d.z, d.x) + LF_SCREEN_PI) * LF_SCREEN_INV_TWO_PI,
      acos(clamp(d.y, -1.0, 1.0)) * LF_SCREEN_INV_PI,
    );
  } else if (lightType == LF_SCREEN_TYPE_SPOT) {
    outOfBounds = lv.z <= 1e-5;
    let safeZ = max(lv.z, 1e-4);
    let invDenom = 0.5 / (safeZ * max(tanOuter, 1e-4));
    uv = vec2<f32>(lv.x, -lv.y) * invDenom + vec2<f32>(0.5);
    let lenSq = dot(lv, lv);
    lightVector = select(vec3<f32>(0.0, 0.0, 1.0), lv * inverseSqrt(lenSq), lenSq > 1e-12);
  } else if (lightType == LF_SCREEN_TYPE_RECT) {
    outOfBounds = lv.z <= 1e-5;
    let safeZ = max(lv.z, 1e-4);
    let invDenom = select(1.0, 0.5 / (safeZ * max(tanOuter, 1e-4)), tanOuter > 0.0);
    uv = vec2<f32>(lv.x, -lv.y) * invDenom + vec2<f32>(0.5);
    let lenSq = dot(lv, lv);
    lightVector = select(vec3<f32>(0.0, 0.0, 1.0), lv * inverseSqrt(lenSq), lenSq > 1e-12);
  } else {
    // Directional light: orthographic projection centered on anchor.
    uv = vec2<f32>(lv.x, -lv.y) + vec2<f32>(0.5);
    lightVector = vec3<f32>(0.0, 0.0, 1.0);
  }

  let clampOob =
    (uvMode == LF_SCREEN_UV_MODE_CLAMP) &&
    (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0);
  let evalUv = select(fract(uv), saturate(uv), uvMode == LF_SCREEN_UV_MODE_CLAMP);

  // Evaluate in uniform control flow so hardware dpdx/dpdy mipmap and anisotropic filtering work cleanly.
  let input = LightFunctionInput(
    evalUv,
    lightVector,
    lightFunctionScreen.lightParams.w,
    lightFunctionScreen.viewportAndFlags.xy,
  );
  var color = max(evaluate_light_function(input), vec3<f32>(0.0));

  if (formatFlags == LF_SCREEN_FORMAT_R8) {
    let luma = dot(color, vec3<f32>(0.2126, 0.7152, 0.0722));
    color = vec3<f32>(saturate(luma));
  } else if (formatFlags == LF_SCREEN_FORMAT_RGBA8) {
    color = saturate(color);
  } else {
    color = clamp(color, vec3<f32>(0.0), vec3<f32>(65504.0));
  }

  let disabledBrightness = lightFunctionScreen.lightParams.z;
  let fadeDist = lightFunctionScreen.cameraPosFade.w;
  if (fadeDist > 0.0) {
    let dist = length(lightFunctionScreen.cameraPosFade.xyz - worldPos);
    let distAlpha = saturate((fadeDist - dist) / max(0.2 * fadeDist, 1e-4));
    color = mix(vec3<f32>(disabledBrightness), color, distAlpha);
  }
  let fadeFraction = saturate(lightFunctionScreen.lightParams.y);
  color = mix(vec3<f32>(disabledBrightness), color, fadeFraction);

  if (isSky || outOfBounds || clampOob) {
    color = vec3<f32>(0.0);
  }
  return vec4<f32>(color, 1.0);
}
