#define_import_path forgeax_scene_temporal

// The sole shader interpretation of forgeax::scene-data::temporal-v1.
// The packed target is rgba16float at render resolution and is sampled only.
// Coverage uses the main (possibly jittered) raster/depth lattice. Motion UV
// values themselves exclude jitter; an unjittered consumer offsets its read.

const SCENE_DATA_TEMPORAL_V1_CLEAR : vec4<f32> = vec4<f32>(0.0, 0.0, -1.0, 1.0);

struct SceneTemporalV1 {
  motionUv : vec2<f32>,
  viewDepth : f32,
  reactive : f32,
  validDepth : bool,
  // The reserved [2, 3] range of the packed reactive lane carries motion
  // invalidity, and adding +4.0 carries explicit pixel animation.
  motionValid : bool,
  hasPixelAnimation : bool,
};

fn unpackSceneTemporalV1(packed : vec4<f32>) -> SceneTemporalV1 {
  let invalidDepth = packed.z < 0.0;
  let validDepth = !invalidDepth;
  let viewDepth = select(0.0, exp2(packed.z) - 1.0, validDepth);
  let motionUv = packed.xy;
  let hasPixelAnimation = packed.w >= 4.0;
  let baseW = packed.w - select(0.0, 4.0, hasPixelAnimation);
  let motionInvalid = packed.w >= 2.0 && baseW >= 2.0;
  let reactive = saturate(packed.w - select(0.0, 4.0, hasPixelAnimation) - select(0.0, 2.0, motionInvalid));
  return SceneTemporalV1(motionUv, viewDepth, reactive, validDepth, !motionInvalid, hasPixelAnimation);
}

fn sceneTemporalUv(clip : vec4<f32>) -> vec2<f32> {
  let safeW = select(1e-6, clip.w, abs(clip.w) >= 1e-6);
  let ndc = clip.xy / safeW;
  return vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
}

// Jitter adds a constant NDC offset by translating X/Y by clip W.
// Use the basis rows for perspective so camera translation cannot hide the offset.
fn sceneTemporalRasterUv(uv: vec2f, raster: mat4x4<f32>, unjittered: mat4x4<f32>) -> vec2f {
  let basisW = vec3f(raster[0].w, raster[1].w, raster[2].w);
  let wSquared = dot(basisW, basisW);
  let uvScale = vec2f(0.5, -0.5);
  if (wSquared == 0.0) {
    return uv + (raster[3].xy - unjittered[3].xy) * uvScale;
  }
  let d0 = raster[0].xy - unjittered[0].xy;
  let d1 = raster[1].xy - unjittered[1].xy;
  let d2 = raster[2].xy - unjittered[2].xy;
  let offset = (d0 * basisW.x + d1 * basisW.y + d2 * basisW.z) / wSquared;
  return uv + offset * uvScale;
}

fn sceneTemporalDepthTexel(rasterUv: vec2f, size: vec2u) -> vec2i {
  return clamp(vec2i(rasterUv * vec2f(size)), vec2i(0), vec2i(size) - vec2i(1));
}

// Signed view-space Z shared by temporal reconstruction and Standard Cluster
// lookup. Both CPU and WGSL binners consume the negative camera-space depth:
// perspective uses -clip.w, while orthographic depth is reconstructed from
// the projection's near/far payload rather than Euclidean world distance.
fn sceneViewZ(clip : vec4<f32>, temporalProjection : vec4<f32>) -> f32 {
  let ndcDepth = clip.z / max(abs(clip.w), 1e-30);
  let orthographicViewZ = -(temporalProjection.y -
    ndcDepth * (temporalProjection.y - temporalProjection.x));
  return select(
    -clip.w,
    orthographicViewZ,
    temporalProjection.z >= 0.5,
  );
}

// The same signed view Z read back from the fragment's @builtin(position),
// as UE SvPositionToScreenPosition (Common.ush:1530-1542) reads SceneDepth
// from SvPosition.w instead of an interpolant. Fragment position.w is
// 1/clip.w and position.z is NDC depth, so perspective -clip.w and the
// screen-linear orthographic depth both come back without a varying.
fn sceneFragmentViewZ(position : vec4<f32>, temporalProjection : vec4<f32>) -> f32 {
  let orthographicViewZ = -(temporalProjection.y -
    position.z * (temporalProjection.y - temporalProjection.x));
  return select(
    -1.0 / position.w,
    orthographicViewZ,
    temporalProjection.z >= 0.5,
  );
}

fn sceneTemporalViewDepth(clip : vec4<f32>, temporalProjection : vec4<f32>) -> f32 {
  return log2(1.0 + max(-sceneViewZ(clip, temporalProjection), 0.0));
}

fn packSceneTemporalV1(
  currentClip : vec4<f32>,
  previousClip : vec4<f32>,
  temporalProjection : vec4<f32>,
  reactive : f32,
) -> vec4<f32> {
  return packSceneTemporalV1WithValidity(
    currentClip,
    previousClip,
    temporalProjection,
    reactive,
    true,
  );
}

fn packSceneTemporalV1WithFlags(
  currentClip : vec4<f32>,
  previousClip : vec4<f32>,
  temporalProjection : vec4<f32>,
  reactive : f32,
  motionValid : bool,
  hasPixelAnimation : bool,
) -> vec4<f32> {
  return vec4<f32>(
    sceneTemporalUv(currentClip) - sceneTemporalUv(previousClip),
    sceneTemporalViewDepth(currentClip, temporalProjection),
    saturate(reactive) + select(0.0, 2.0, !motionValid) + select(0.0, 4.0, hasPixelAnimation),
  );
}

fn packSceneTemporalV1WithValidity(
  currentClip : vec4<f32>,
  previousClip : vec4<f32>,
  temporalProjection : vec4<f32>,
  reactive : f32,
  motionValid : bool,
) -> vec4<f32> {
  return packSceneTemporalV1WithFlags(
    currentClip,
    previousClip,
    temporalProjection,
    reactive,
    motionValid,
    false,
  );
}

// Match UE's signed square-root transfer for two UNORM16 components.
const SCENE_VELOCITY_BIAS = 32767.0 / 65535.0;
const SCENE_VELOCITY_SCALE = 0.2495;
const SCENE_VELOCITY_INVALID_MOTION = 0xffffffffu;
@id(64009) override sceneVelocityWithDepthOutput : bool = false;

fn encodeSceneVelocity(motionUv: vec2<f32>) -> u32 {
  let ndc = motionUv * vec2<f32>(2.0, -2.0);
  let curved = sign(ndc) * sqrt(abs(ndc) * 2.0);
  let encoded = saturate(curved * SCENE_VELOCITY_SCALE + SCENE_VELOCITY_BIAS);
  // Reserve zero for unwritten pixels and the saturated endpoint for invalid history.
  return clamp(pack2x16unorm(encoded), 1u, SCENE_VELOCITY_INVALID_MOTION - 1u);
}

fn decodeSceneVelocity(word: u32) -> vec2<f32> {
  let curved = (unpack2x16unorm(word) - SCENE_VELOCITY_BIAS) / SCENE_VELOCITY_SCALE;
  return curved * abs(curved) * vec2<f32>(0.25, -0.25);
}

// Screen Probe's extended attachment retains the previous device Z and
// responsiveness in the second word. Basic velocity only stores the first.
const SCENE_VELOCITY_INVALID_DEPTH = 0xffffffffu;
const SCENE_VELOCITY_RESPONSIVE_BIT = 0x80000000u;
const SCENE_VELOCITY_PIXEL_ANIM_BIT = 0x40000000u;
const SCENE_VELOCITY_FLAG_MASK = 0xc0000000u;

const SCENE_VELOCITY_REACTIVE_MASK = 0x0000000fu;
const SCENE_VELOCITY_DEPTH_MASK = 0x3ffffff0u;

fn sceneVelocityPreviousDepth(word: u32) -> f32 {
  let masked = word & SCENE_VELOCITY_DEPTH_MASK;
  if (masked < 0x10u) {
    return bitcast<f32>(max((word & ~SCENE_VELOCITY_FLAG_MASK), 1u) - 1u);
  }
  return bitcast<f32>(masked - 0x10u);
}

fn sceneVelocityHasPixelAnimation(word: u32) -> bool {
  return word != SCENE_VELOCITY_INVALID_DEPTH && (word & SCENE_VELOCITY_PIXEL_ANIM_BIT) != 0u;
}

fn sceneVelocityReactive(word: u32) -> f32 {
  if (word == SCENE_VELOCITY_INVALID_DEPTH) {
    return 0.0;
  }
  if ((word & SCENE_VELOCITY_RESPONSIVE_BIT) != 0u) {
    return 1.0;
  }
  let q4 = word & SCENE_VELOCITY_REACTIVE_MASK;
  if ((word & SCENE_VELOCITY_DEPTH_MASK) < 0x10u) {
    return select(0.0, 0.85, (word & SCENE_VELOCITY_PIXEL_ANIM_BIT) != 0u);
  }
  return f32(q4) * (1.0 / 15.0);
}

fn encodeSceneVelocityWithDepth(temporal: vec4<f32>, previousClip: vec4<f32>) -> vec2<u32> {
  let xy = encodeSceneVelocity(temporal.xy);
  let unpacked = unpackSceneTemporalV1(temporal);
  let depth = previousClip.z / previousClip.w;
  let valid = unpacked.motionValid && previousClip.w > 0.0 && previousClip.w < 1e30 && depth >= -1e-4 && depth <= 1.99;
  let animBit = select(0u, SCENE_VELOCITY_PIXEL_ANIM_BIT, unpacked.hasPixelAnimation);
  let qReactive = clamp(u32(round(unpacked.reactive * 15.0)), 0u, 15u);
  let responsiveBits = animBit | select(qReactive, SCENE_VELOCITY_RESPONSIVE_BIT, unpacked.reactive >= 0.99);
  let rawDepthBits = bitcast<u32>(max(depth, 0.0));
  let roundedDepthBits = ((rawDepthBits + 8u) & SCENE_VELOCITY_DEPTH_MASK) + 0x10u;
  let word = select(SCENE_VELOCITY_INVALID_DEPTH, roundedDepthBits | responsiveBits, valid);
  return vec2<u32>(xy, word);
}

fn encodeSceneVelocityRaster(temporal: vec4<f32>, previousClip: vec4<f32>) -> vec2<u32> {
  let packed = encodeSceneVelocityWithDepth(temporal, previousClip);
  let unpacked = unpackSceneTemporalV1(temporal);
  // When R32Uint drops the depth word, mark rejection in the remaining word.
  let invalidBasicMotion = !sceneVelocityWithDepthOutput && !unpacked.motionValid;
  return vec2<u32>(select(packed.x, SCENE_VELOCITY_INVALID_MOTION, invalidBasicMotion), packed.y);
}
