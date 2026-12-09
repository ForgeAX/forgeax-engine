#define_import_path forgeax_pbr::lighting_light_function

// 80-byte std430 per-light projection and atlas slot descriptor.
// Index 0 is reserved as the sentinel white/disabled entry.
struct LightFunctionAtlasLightInfo {
  // x: fadeDist (metres; <= 0 disables radial distance fade)
  // y: bitcast<f32>(type | (uvMode << 8u) | (f16(disabledBrightness) << 16u))
  // z: bitcast<f32>(u16(minU * 65536) | (u16(minV * 65536) << 16u))
  // w: tanOuter (Spot tan(outerAngle), Rect tan(coneAngle) or 0 for ortho)
  params       : vec4<f32>,
  // World-to-light local basis pre-multiplied on CPU by 1/scale, roll, and anchor.
  // +Z is the outgoing light axis; +X right, +Y up.
  worldToLight : mat4x4<f32>,
};

const LF_TYPE_POINT : u32 = 0u;
const LF_TYPE_SPOT : u32 = 1u;
const LF_TYPE_RECT : u32 = 2u;
const LF_TYPE_DIRECTIONAL : u32 = 3u;

const LF_UV_MODE_REPEAT : u32 = 0u;
const LF_UV_MODE_CLAMP : u32 = 1u;

const LF_FORMAT_RGBA8 : u32 = 0u;
const LF_FORMAT_R8 : u32 = 1u;
const LF_FORMAT_RGBA16F : u32 = 2u;

const LF_PI : f32 = 3.141592653589793;
const LF_INV_PI : f32 = 0.3183098861837907;
const LF_INV_TWO_PI : f32 = 0.15915494309189535;

fn applyLightFunctionFade(
  cameraPos          : vec3<f32>,
  worldPos           : vec3<f32>,
  color              : vec3<f32>,
  fadeDist           : f32,
  disabledBrightness : f32,
) -> vec3<f32> {
  if (fadeDist <= 0.0) {
    return color;
  }
  let dist = length(cameraPos - worldPos);
  let alpha = clamp((fadeDist - dist) / max(0.2 * fadeDist, 1e-4), 0.0, 1.0);
  return mix(vec3<f32>(disabledBrightness), color, alpha);
}

fn decodeLightFunctionSample(raw : vec4<f32>, formatFlags : u32) -> vec3<f32> {
  if (formatFlags == LF_FORMAT_R8) {
    let r = raw.r;
    return vec3<f32>(r * r);
  }
  if (formatFlags == LF_FORMAT_RGBA16F) {
    return max(raw.rgb, vec3<f32>(0.0));
  }
  return raw.rgb * raw.rgb;
}

fn decodeLightFunctionMinUv(info : LightFunctionAtlasLightInfo) -> vec2<f32> {
  let packedMinUv = bitcast<u32>(info.params.z);
  return vec2<f32>(
    f32(packedMinUv & 0xffffu),
    f32((packedMinUv >> 16u) & 0xffffu),
  ) * (1.0 / 65536.0);
}

fn evaluateLightFunctionInfo(
  info         : LightFunctionAtlasLightInfo,
  worldPos     : vec3<f32>,
  cameraPos    : vec3<f32>,
  atlasTexture : texture_2d<f32>,
  atlasSampler : sampler,
  uvSpan       : f32,
  formatFlags  : u32,
) -> vec3<f32> {
  let fadeDist = info.params.x;
  let packedMeta = bitcast<u32>(info.params.y);
  let lightType = packedMeta & 0xffu;
  let uvMode = (packedMeta >> 8u) & 0xffu;
  let disabledBrightness = unpack2x16float(packedMeta).y;
  let minUv = decodeLightFunctionMinUv(info);
  let tanOuter = info.params.w;

  let hom = info.worldToLight * vec4<f32>(worldPos, 1.0);
  let lv = hom.xyz / max(abs(hom.w), 1e-6);

  var uv = vec2<f32>(0.5);
  var outOfBounds = false;

  if (lightType == LF_TYPE_POINT) {
    // Y-up equirectangular projection: +Y zenith (v=0), -Y nadir (v=1).
    let lenSq = dot(lv, lv);
    let d = select(vec3<f32>(0.0, 1.0, 0.0), lv * inverseSqrt(lenSq), lenSq > 1e-12);
    uv = vec2<f32>(
      (atan2(d.z, d.x) + LF_PI) * LF_INV_TWO_PI,
      acos(clamp(d.y, -1.0, 1.0)) * LF_INV_PI,
    );
  } else if (lightType == LF_TYPE_SPOT) {
    if (lv.z <= 1e-5) {
      outOfBounds = true;
    } else {
      let invDenom = 0.5 / (lv.z * max(tanOuter, 1e-4));
      uv = vec2<f32>(lv.x, -lv.y) * invDenom + vec2<f32>(0.5);
    }
  } else if (lightType == LF_TYPE_RECT) {
    if (lv.z <= 1e-5) {
      outOfBounds = true;
    } else if (tanOuter > 0.0) {
      let invDenom = 0.5 / (lv.z * max(tanOuter, 1e-4));
      uv = vec2<f32>(lv.x, -lv.y) * invDenom + vec2<f32>(0.5);
    } else {
      uv = vec2<f32>(lv.x, -lv.y) + vec2<f32>(0.5);
    }
  } else {
    // LF_TYPE_DIRECTIONAL: orthographic projection centered on anchor.
    uv = vec2<f32>(lv.x, -lv.y) + vec2<f32>(0.5);
  }

  if (outOfBounds) {
    return vec3<f32>(0.0);
  }

  if (uvMode == LF_UV_MODE_CLAMP) {
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
      return vec3<f32>(0.0);
    }
  } else {
    uv = fract(uv);
  }

  // Half-texel safe zone sampling prevents cross-slot bilinear bleeding.
  let atlasUv = minUv + clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)) * uvSpan;
  let raw = textureSampleLevel(atlasTexture, atlasSampler, atlasUv, 0.0);
  let color = decodeLightFunctionSample(raw, formatFlags);
  return applyLightFunctionFade(cameraPos, worldPos, color, fadeDist, disabledBrightness);
}

#ifdef LIGHT_FUNCTION_ATLAS_BINDINGS
#ifdef EXTENDED_LIGHTING_AVAILABLE
#import forgeax_view::common::{view, spotModifierSampler}
@group(0) @binding(41) var lightFunctionAtlasTexture : texture_2d<f32>;
@group(0) @binding(42) var<storage, read> lightFunctionInfoBuffer : array<LightFunctionAtlasLightInfo>;
#endif
#endif

fn evaluateLightFunctionAtlas(worldPos : vec3<f32>, lfIndex : u32) -> vec3<f32> {
#ifdef LIGHT_FUNCTION_ATLAS_BINDINGS
#ifdef EXTENDED_LIGHTING_AVAILABLE
  if (lfIndex == 0u || lfIndex >= arrayLength(&lightFunctionInfoBuffer)) {
    return vec3<f32>(1.0);
  }
  return evaluateLightFunctionInfo(
    lightFunctionInfoBuffer[lfIndex], worldPos, view.cameraPos,
    lightFunctionAtlasTexture, spotModifierSampler,
    view.lightFunctionAtlas.y, bitcast<u32>(view.lightFunctionAtlas.z),
  );
#else
  return vec3<f32>(1.0);
#endif
#else
  return vec3<f32>(1.0);
#endif
}

fn evaluatePrimaryLightFunctionAtlas(worldPos : vec3<f32>) -> vec3<f32> {
#ifdef LIGHT_FUNCTION_ATLAS_BINDINGS
#ifdef EXTENDED_LIGHTING_AVAILABLE
  return evaluateLightFunctionAtlas(worldPos, bitcast<u32>(view.lightFunctionAtlas.x));
#else
  return vec3<f32>(1.0);
#endif
#else
  return vec3<f32>(1.0);
#endif
}
