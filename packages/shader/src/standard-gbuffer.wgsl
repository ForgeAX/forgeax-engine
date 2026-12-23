#define_import_path forgeax_pbr::gbuffer

// Selected by the native PSO, not an additional source-template variant.
// Forward is 0, full Deferred is 1, and Default GBuffer A is 2.
@id(64003) override standardSceneNormalLayout : u32 = 0u;
const STANDARD_GBUFFER_VALID_BIT : u32 = 0x40000000u;
const STANDARD_GBUFFER_V2_DIRECT_DFG_BIT : u32 = 0x80000000u;
// The upper lane of normal_roughness.y describes the material, independently
// of the shading normal. Older or custom writers can leave it unclassified.
const STANDARD_GBUFFER_SCREEN_TRACE_CLASSIFIED_BIT : u32 = 0x00010000u;
const STANDARD_GBUFFER_SCREEN_TRACE_BACKFACE_DIFFUSE_BIT : u32 = 0x00020000u;
const STANDARD_GBUFFER_SCREEN_TRACE_MASK : u32 =
  STANDARD_GBUFFER_SCREEN_TRACE_CLASSIFIED_BIT | STANDARD_GBUFFER_SCREEN_TRACE_BACKFACE_DIFFUSE_BIT;

// Diffuse transmission (Unreal Two-Sided Foliage): the full layout stores the
// factor in normal_roughness.y bits 24..31 and the tint in the custom-data
// word (lighting_context.y) with a zero subsurface weight byte, so subsurface
// readers never see it. A subsurface profile or the ordinary Subsurface
// shading model (STANDARD_GBUFFER_SUBSURFACE_BIT) owns that word and wins.
const STANDARD_GBUFFER_DIFFUSE_TRANSMISSION_SHIFT : u32 = 24u;
const STANDARD_GBUFFER_DIFFUSE_TRANSMISSION_MASK : u32 = 0xff000000u;

// Tint RGB use the reflectance square-root code; alpha carries the factor in
// the compact custom data and stays zero in the full layout.
fn encodeStandardDiffuseTransmission(transmission : vec4<f32>, factorByte : bool) -> u32 {
  let value = saturate(transmission);
  return pack4x8unorm(vec4<f32>(sqrt(value.rgb), select(0.0, value.a, factorByte)));
}

// Tint RGB and factor A, or zero when the pixel carries no transmission.
fn decodeStandardDiffuseTransmission(normalY : u32, customData : u32) -> vec4<f32> {
  let factor = f32(normalY >> STANDARD_GBUFFER_DIFFUSE_TRANSMISSION_SHIFT) / 255.0;
  if (factor <= 0.0 || (normalY & STANDARD_GBUFFER_SUBSURFACE_BIT) != 0u || standardSubsurfaceActive(customData)) {
    return vec4<f32>(0.0);
  }
  let tint = unpack4x8unorm(customData).rgb;
  return vec4<f32>(tint * tint, factor);
}

fn decodeCompactDiffuseTransmission(material : u32, customData : u32) -> vec4<f32> {
  if (((material >> 24u) & 15u) != COMPACT_TWO_SIDED_FOLIAGE) { return vec4<f32>(0.0); }
  let value = unpack4x8unorm(customData);
  return vec4<f32>(value.rgb * value.rgb, value.a);
}

fn encodeStandardGBufferNormal(normal : vec3<f32>, roughness : f32, occlusion : f32, directDfg : bool) -> vec2<u32> {
  let xyz = vec3<u32>(round(saturate(normalize(normal) * 0.5 + 0.5) * 1023.0));
  let scalars = vec2<u32>(round(saturate(vec2<f32>(roughness, occlusion)) * 255.0));
  return vec2<u32>(xyz.x | (xyz.y << 10u) | (xyz.z << 20u) | STANDARD_GBUFFER_VALID_BIT |
    select(0u, STANDARD_GBUFFER_V2_DIRECT_DFG_BIT, directDfg), scalars.x | (scalars.y << 8u));
}

fn decodeStandardGBufferNormal(packed : vec2<u32>) -> vec4<f32> {
  let xyz = vec3<f32>(f32(packed.x & 1023u), f32((packed.x >> 10u) & 1023u), f32((packed.x >> 20u) & 1023u)) * (2.0 / 1023.0) - 1.0;
  return vec4<f32>(normalize(xyz), f32(packed.y & 255u) / 255.0);
}

fn standardGBufferValid(packed : vec2<u32>) -> bool {
  return (packed.x & STANDARD_GBUFFER_VALID_BIT) != 0u;
}

fn standardGBufferOcclusion(packed : vec2<u32>) -> f32 {
  return f32((packed.y >> 8u) & 255u) / 255.0;
}

fn loadStandardGBufferNormalRoughness(source : texture_2d<u32>, pixel : vec2<i32>) -> vec4<f32> {
  return decodeStandardGBufferNormal(textureLoad(source, pixel, 0).rg);
}

fn loadStandardGBufferValid(source : texture_2d<u32>, pixel : vec2<i32>) -> bool {
  return standardGBufferValid(textureLoad(source, pixel, 0).rg);
}

fn usesDefaultGBuffer() -> bool {
  return standardSceneNormalLayout == 2u;
}

fn loadStandardSceneSurfaceValid(source : texture_2d<u32>, pixel : vec2<i32>) -> bool {
  if (standardSceneNormalLayout == 0u) { return true; }
  let packed = textureLoad(source, pixel, 0).rg;
  if (standardSceneNormalLayout == 2u) {
    // A normalized XYZ10 vector cannot encode to the cleared zero word.
    return packed.x != 0u;
  }
  return standardSceneNormalLayout == 1u && standardGBufferValid(packed);
}

fn encodeStandardNormalRoughness(normal : vec3<f32>, roughness : f32) -> u32 {
  let n = normalize(normal);
  var oct = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  if (n.z < 0.0) {
    oct = (1.0 - abs(oct.yx)) * select(vec2<f32>(-1.0), vec2<f32>(1.0), oct >= vec2<f32>(0.0));
  }
  let uv = vec2<u32>(round(saturate(oct * 0.5 + 0.5) * 4095.0));
  return uv.x | (uv.y << 12u) | (u32(round(saturate(roughness) * 255.0)) << 24u);
}

// Normal and roughness are decoded together, never filtered as packed bits.
fn decodeStandardNormalRoughness(packed : u32) -> vec4<f32> {
  let oct = vec2<f32>(f32(packed & 4095u), f32((packed >> 12u) & 4095u)) * (2.0 / 4095.0) - 1.0;
  var normal = vec3<f32>(oct, 1.0 - abs(oct.x) - abs(oct.y));
  let fold = max(-normal.z, 0.0);
  normal = vec3<f32>(normal.xy + select(vec2<f32>(fold), vec2<f32>(-fold), normal.xy >= vec2<f32>(0.0)), normal.z);
  return vec4<f32>(normalize(normal), f32(packed >> 24u) / 255.0);
}

fn loadStandardNormalRoughness(source : texture_2d<u32>, pixel : vec2<i32>) -> vec4<f32> {
  let packed = textureLoad(source, pixel, 0).rg;
  if (standardSceneNormalLayout == 1u || standardSceneNormalLayout == 2u) {
    return decodeStandardGBufferNormal(packed);
  }
  return decodeStandardNormalRoughness(packed.x);
}

fn loadStandardSceneNormal(source : texture_2d<u32>, pixel : vec2<i32>) -> vec3<f32> {
  if (standardSceneNormalLayout == 2u) {
    // Default GBuffer stores roughness separately in B.
    return decodeStandardGBufferNormal(vec2<u32>(textureLoad(source, pixel, 0).r, 0u)).xyz;
  }
  return loadStandardNormalRoughness(source, pixel).xyz;
}

// Receiver geometry has its own codec: oct X12/Y11, reserved bit23,
// directional terrain layer base bits24..31. Shading normals remain X12/Y12.

fn encodeStandardReceiverNormal(normal : vec3<f32>) -> u32 {
  let n = normalize(normal);
  var oct = n.xy / (abs(n.x) + abs(n.y) + abs(n.z));
  if (n.z < 0.0) {
    oct = (1.0 - abs(oct.yx)) * select(vec2<f32>(-1.0), vec2<f32>(1.0), oct >= vec2<f32>(0.0));
  }
  let uv = vec2<u32>(round(saturate(oct * 0.5 + 0.5) * vec2<f32>(4095.0, 2047.0)));
  return uv.x | (uv.y << 12u);
}

fn decodeStandardReceiverNormal(packed : u32) -> vec3<f32> {
  let oct = vec2<f32>(f32(packed & 4095u), f32((packed >> 12u) & 2047u)) * vec2<f32>(2.0 / 4095.0, 2.0 / 2047.0) - 1.0;
  var normal = vec3<f32>(oct, 1.0 - abs(oct.x) - abs(oct.y));
  let fold = max(-normal.z, 0.0);
  normal = vec3<f32>(normal.xy + select(vec2<f32>(fold), vec2<f32>(-fold), normal.xy >= vec2<f32>(0.0)), normal.z);
  return normalize(normal);
}

// Allocate more UNORM codes to dark reflectance, as with UE's encoded base
// color. Alpha is an independent linear material scalar.
fn encodeStandardReflectance(rgb : vec3<f32>, alpha : f32) -> u32 {
  return pack4x8unorm(vec4<f32>(sqrt(saturate(rgb)), alpha));
}

fn decodeStandardReflectance(packed : u32) -> vec4<f32> {
  let value = unpack4x8unorm(packed);
  return vec4<f32>(value.rgb * value.rgb, value.a);
}

struct StandardGBufferReflectance {
  response : vec4<f32>,
  dielectricSpecular : vec4<f32>,
};

// Reconstruct the mixed response in the stable forward direction. The
// dielectric F0/F90 remain independent, even when metalness reaches one.
// Roughness/AO accompany the packed normal; no mixed F0 is stored.
fn decodeStandardGBufferReflectance(albedoMetallic : vec4<f32>, packed : u32, normal : vec2<u32>) -> StandardGBufferReflectance {
  let dielectric = decodeStandardReflectance(packed);
  let mixed = mix(dielectric.rgb, albedoMetallic.rgb, albedoMetallic.a);
  return StandardGBufferReflectance(vec4<f32>(mixed, standardGBufferOcclusion(normal)), dielectric);
}

// Lighting context: reflection environment << 24 | no-receive bit 23.
const STANDARD_GBUFFER_NO_RECEIVE_BIT : u32 = 0x800000u;

fn projectDeferredReceiverChannels(raw : u32, mapping : u32) -> u32 {
  let indices = vec3<u32>(mapping, mapping >> 5u, mapping >> 10u) & vec3<u32>(31u);
  let channels = (vec3<u32>(raw) >> indices) & vec3<u32>(1u);
  let maskLimit = (1u << ((mapping >> 15u) & 3u)) - 1u;
  return (channels.x | (channels.y << 1u) | (channels.z << 2u)) & maskLimit;
}
// UE 5.8.1 desktop legacy Default Lit with dynamic lighting and no velocity MRT.
// R32Uint retains the logical channel widths without increasing WebGPU MRT cost.
const COMPACT_DEFAULT_LIT : u32 = 1u;
const COMPACT_SUBSURFACE : u32 = 2u;
const STANDARD_GBUFFER_SUBSURFACE_BIT : u32 = 1u << 18u;
const COMPACT_PREINTEGRATED_SKIN : u32 = 3u;
const STANDARD_GBUFFER_PREINTEGRATED_SKIN_BIT : u32 = 1u << 19u;
const COMPACT_CLEAR_COAT : u32 = 4u;
const COMPACT_SUBSURFACE_PROFILE : u32 = 5u;
const COMPACT_TWO_SIDED_FOLIAGE : u32 = 6u;
const COMPACT_SINGLE_LAYER_WATER : u32 = 10u;
const COMPACT_WATER_FLAG_REFLECTIONS : u32 = 1u;
const COMPACT_WATER_FLAG_SSR : u32 = 2u;
const STANDARD_GBUFFER_SINGLE_LAYER_WATER_BIT : u32 = 1u << 20u;
const STANDARD_GBUFFER_WATER_REFLECTIONS_BIT : u32 = 1u << 21u;
// Reuses bit 21 when STANDARD_GBUFFER_SINGLE_LAYER_WATER_BIT is 0 (mutually exclusive shading models).
const STANDARD_GBUFFER_CLEAR_COAT_BIT : u32 = 1u << 21u;
const STANDARD_GBUFFER_WATER_SSR_BIT : u32 = 1u << 22u;
// Bit 23 distinguishes UE 5.9 Two-Sided Foliage (full front DiffuseColor + TwoSidedBxDF wrap/scatter)
// from glTF KHR_materials_diffuse_transmission (energy-conserving (1 - dt) front diffuse + Lambert BTDF).
const STANDARD_GBUFFER_TWO_SIDED_FOLIAGE_BIT : u32 = 1u << 23u;
const COMPACT_TWO_SIDED_FOLIAGE_UE5_BIT : u32 = 16u;
const COMPACT_SKIP_PRECOMPUTED_SHADOW : u32 = 32u;
const COMPACT_SKIP_VELOCITY : u32 = 128u;

fn encodeCompactGBuffer(normal : vec3<f32>, metallic : f32, dielectricF0 : f32,
  roughness : f32, baseColor : vec3<f32>, ao : f32, model : u32, objectFlags : u32) -> vec3<u32> {
  let a = (encodeStandardGBufferNormal(normal, 0.0, 0.0, false).x & 0x3fffffffu) | (objectFlags << 30u);
  let modelAndMask = model | COMPACT_SKIP_PRECOMPUTED_SHADOW | COMPACT_SKIP_VELOCITY;
  let b = pack4x8unorm(vec4<f32>(metallic, dielectricF0 / 0.08, roughness, f32(modelAndMask) / 255.0));
  return vec3<u32>(a, b, encodeCompactBaseColor(baseColor, ao));
}

// UE 5.8 SingleLayerWater ShadingModel ID 10 in Compact GBuffer A + B.
// GBuffer A bits 30..31 carry reflection/SSR admission flags; GBuffer B byte 0 carries coverage.
fn encodeCompactWaterGBuffer(normal : vec3<f32>, coverage : f32, dielectricF0 : f32,
  roughness : f32, waterFlags : u32) -> vec2<u32> {
  let a = (encodeStandardGBufferNormal(normal, 0.0, 0.0, false).x & 0x3fffffffu) | ((waterFlags & 3u) << 30u);
  let modelAndMask = COMPACT_SINGLE_LAYER_WATER | COMPACT_SKIP_PRECOMPUTED_SHADOW | COMPACT_SKIP_VELOCITY;
  let b = pack4x8unorm(vec4<f32>(
    saturate(coverage),
    saturate(dielectricF0 / 0.08),
    saturate(roughness),
    f32(modelAndMask) / 255.0,
  ));
  return vec2<u32>(a, b);
}

fn compactGBufferSingleLayerWater(word : u32) -> bool {
  return ((word >> 24u) & 15u) == COMPACT_SINGLE_LAYER_WATER;
}

fn encodeFullWaterGBufferNormal(normal : vec3<f32>, roughness : f32, coverage : f32, waterFlags : u32) -> vec2<u32> {
  let base = encodeStandardGBufferNormal(normal, roughness, coverage, false);
  let flagBits = STANDARD_GBUFFER_SINGLE_LAYER_WATER_BIT
    | select(0u, STANDARD_GBUFFER_WATER_REFLECTIONS_BIT, (waterFlags & COMPACT_WATER_FLAG_REFLECTIONS) != 0u)
    | select(0u, STANDARD_GBUFFER_WATER_SSR_BIT, (waterFlags & COMPACT_WATER_FLAG_SSR) != 0u);
  return vec2<u32>(base.x, base.y | flagBits);
}

fn encodeFullWaterGBufferSpecular(dielectricF0 : f32, coverage : f32) -> u32 {
  return pack4x8unorm(vec4<f32>(saturate(dielectricF0 / 0.08), 0.0, 0.0, saturate(coverage)));
}

fn fullGBufferSingleLayerWater(packed : vec2<u32>) -> bool {
  return (packed.y & STANDARD_GBUFFER_SINGLE_LAYER_WATER_BIT) != 0u;
}

fn encodeCompactBaseColor(baseColor : vec3<f32>, ao : f32) -> u32 {
  let linear = saturate(baseColor);
  let srgb = select(1.055 * pow(linear, vec3<f32>(1.0 / 2.4)) - 0.055,
    linear * 12.92, linear <= vec3<f32>(0.0031308));
  return pack4x8unorm(vec4<f32>(srgb, ao));
}

fn compactGBufferLit(word : u32) -> bool {
  let model = (word >> 24u) & 15u;
  return model == COMPACT_DEFAULT_LIT || model == COMPACT_SUBSURFACE || model == COMPACT_PREINTEGRATED_SKIN || model == COMPACT_CLEAR_COAT || model == COMPACT_SUBSURFACE_PROFILE || model == COMPACT_TWO_SIDED_FOLIAGE;
}

fn compactGBufferTwoSidedFoliage(word : u32) -> bool {
  return ((word >> 24u) & 15u) == COMPACT_TWO_SIDED_FOLIAGE;
}

fn compactGBufferPreintegratedSkin(word : u32) -> bool {
  return ((word >> 24u) & 15u) == COMPACT_PREINTEGRATED_SKIN;
}

fn compactGBufferColoredSubsurface(word : u32) -> bool {
  return ((word >> 24u) & 15u) == COMPACT_SUBSURFACE || compactGBufferPreintegratedSkin(word);
}

fn encodeSubsurfaceMaterial(color : vec3<f32>, opacity : f32) -> u32 {
  return pack4x8unorm(vec4f(sqrt(saturate(color)), saturate(opacity)));
}

fn compactGBufferSubsurfaceProfile(word : u32) -> bool {
  return ((word >> 24u) & 15u) == COMPACT_SUBSURFACE_PROFILE;
}

fn decodeCompactBaseColor(srgb : vec3<f32>) -> vec3<f32> {
  return select(pow((srgb + 0.055) / 1.055, vec3<f32>(2.4)),
    srgb / 12.92, srgb <= vec3<f32>(0.04045));
}

fn loadCompactGBufferRoughness(context : texture_2d<u32>, pixel : vec2<i32>) -> f32 {
  return f32((textureLoad(context, pixel, 0).r >> 16u) & 255u) / 255.0;
}

// The RGB bytes identify the quantized radius tuple. Weight stays per pixel.
fn standardSubsurfaceActive(profile : u32) -> bool {
  return (profile & 0x00ffffffu) != 0u && (profile >> 24u) != 0u;
}
