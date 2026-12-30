const SKY_TEMPORAL_DEPTH : f32 = 32.0;

// Only native TAA reprojects the sky via pure camera rotation (matching
// TAA/TemporalUpscaler RotationalClipToPrevClip). Geometry consumers such as TemporalUpscaler dilation
// retain the temporal-v1 clear sentinel at uncovered samples.
fn taaSkyTemporal(pixel : vec2<i32>, size : vec2<i32>, view : View) -> vec4<f32> {
  if (view.temporalProjection.z >= 0.5) {
    return SCENE_DATA_TEMPORAL_V1_CLEAR;
  }
  let uv = (vec2<f32>(pixel) + 0.5) / vec2<f32>(size);
  let ndc = vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), 0.5, 1.0);
  let worldH = view.inverseViewProj * ndc;
  if (abs(worldH.w) <= 1e-7) {
    return SCENE_DATA_TEMPORAL_V1_CLEAR;
  }
  let ray = worldH.xyz / worldH.w - view.cameraPos;
  let rayLen = length(ray);
  if (rayLen <= 1e-7) {
    return SCENE_DATA_TEMPORAL_V1_CLEAR;
  }
  let dirH = vec4<f32>(ray / rayLen, 0.0);
  let currClip = view.temporalCurrentViewProj * dirH;
  let prevClip = view.temporalPreviousViewProj * dirH;
  if (currClip.w <= 1e-7 || prevClip.w <= 1e-7) {
    return SCENE_DATA_TEMPORAL_V1_CLEAR;
  }
  let currUv = sceneTemporalUv(currClip);
  let prevUv = sceneTemporalUv(prevClip);
  return vec4<f32>(currUv - prevUv, SKY_TEMPORAL_DEPTH, 0.0);
}

// Reconstruct camera motion from the current jittered raster depth. The two
// unjittered matrices match the object writer's velocity convention.
fn sceneTemporalFromVelocity(
  pixel : vec2<i32>,
  depth : texture_depth_2d,
  velocity : texture_2d<u32>,
  view : View,
) -> vec4<f32> {
  let deviceZ = textureLoad(depth, pixel, 0);
  if (deviceZ <= 0.0) { return SCENE_DATA_TEMPORAL_V1_CLEAR; }
  let uv = (vec2<f32>(pixel) + 0.5) / vec2<f32>(textureDimensions(depth));
  let ndc = vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), deviceZ, 1.0);
  let homogeneous = view.inverseViewProj * ndc;
  let world = homogeneous / homogeneous.w;
  let current = view.temporalCurrentViewProj * world;
  let packed = textureLoad(velocity, pixel, 0).xy;
  if (packed.x != 0u) {
    let invalid = packed.x == SCENE_VELOCITY_INVALID_MOTION;
    let animAdd = select(0.0, 4.0, sceneVelocityHasPixelAnimation(packed.y));
    let baseW = select(sceneVelocityReactive(packed.y), 2.0, invalid);
    return vec4<f32>(
      select(decodeSceneVelocity(packed.x), vec2<f32>(0.0), invalid),
      sceneTemporalViewDepth(current, view.temporalProjection),
      baseW + animAdd,
    );
  }
  return packSceneTemporalV1WithValidity(
    current,
    view.temporalPreviousViewProj * world,
    view.temporalProjection,
    0.0,
    true,
  );
}


// Depth comparisons in temporal history retain their log-view-depth domain.
fn loadSceneDepth(deviceZ : f32, view : View) -> f32 {
  let world = view.inverseViewProj * vec4<f32>(0.0, 0.0, deviceZ, 1.0);
  let current = view.temporalCurrentViewProj * (world / world.w);
  return sceneTemporalViewDepth(current, view.temporalProjection);
}


struct SceneVelocitySample {
  packed : vec4<f32>,
  depthEdge : bool,
};

fn closestSceneVelocity(
  center : vec2<i32>,
  radius : i32,
  sceneDepth : texture_depth_2d,
  velocity : texture_2d<u32>,
  view : View,
) -> SceneVelocitySample {
  let size = vec2<i32>(textureDimensions(sceneDepth));
  var nearest = clamp(center, vec2<i32>(0), size - vec2<i32>(1));
  var nearestZ = textureLoad(sceneDepth, nearest, 0);
  var farthestZ = nearestZ;
  for (var y = -radius; y <= radius; y++) {
    for (var x = -radius; x <= radius; x++) {
      let p = clamp(center + vec2<i32>(x, y), vec2<i32>(0), size - vec2<i32>(1));
      let deviceZ = textureLoad(sceneDepth, p, 0);
      farthestZ = min(farthestZ, deviceZ);
      if (deviceZ > nearestZ) { nearest = p; nearestZ = deviceZ; }
    }
  }
  // TAA integrates stochastic coverage across frames. Match the float
  // temporal path by carrying its nearest valid neighbor through a depth edge.
  let packed = sceneTemporalFromVelocity(nearest, sceneDepth, velocity, view);
  var depthEdge = false;
  if (nearestZ > 0.0) {
    depthEdge = farthestZ <= 0.0 ||
      loadSceneDepth(farthestZ, view) - packed.z > 0.0025 + packed.z * 0.01;
  }
  return SceneVelocitySample(packed, depthEdge);
}


const SCENE_TEMPORAL_AUX_VERSION_V1 : u32 = 1u;
const SCENE_TEMPORAL_AUX_CLEAR : u32 = 0u;
const SCENE_TEMPORAL_AUX_STATIC_CAMERA : u32 = 1u;
const SCENE_TEMPORAL_AUX_PRODUCER_PREV_POSE : u32 = 2u;
const SCENE_TEMPORAL_AUX_CONSERVATIVE_2D_ONLY : u32 = 3u;
const SCENE_TEMPORAL_AUX_INVALID_MISSING_POSE : u32 = 4u;

struct SceneTemporalAux {
  version : u32,
  kind : u32,
  currDeviceZ : f32,
  prevDeviceZ : f32,
  deviceZDelta : f32,
  hasPrevDeviceZ : bool,
};

fn sceneTemporalAuxFromVelocity(
  pixel : vec2<i32>,
  depth : texture_depth_2d,
  velocity : texture_2d<u32>,
  view : View,
) -> SceneTemporalAux {
  let currDeviceZ = textureLoad(depth, pixel, 0);
  if (currDeviceZ <= 0.0) {
    return SceneTemporalAux(
      SCENE_TEMPORAL_AUX_VERSION_V1,
      SCENE_TEMPORAL_AUX_CLEAR,
      0.0,
      0.0,
      0.0,
      false,
    );
  }
  let uv = (vec2<f32>(pixel) + 0.5) / vec2<f32>(textureDimensions(depth));
  let ndc = vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), currDeviceZ, 1.0);
  let homogeneous = view.inverseViewProj * ndc;
  let world = homogeneous / homogeneous.w;
  let staticPrev = view.temporalPreviousViewProj * world;
  let staticValid = staticPrev.w > 0.0 && staticPrev.w < 1e30;
  let staticPrevZ = select(currDeviceZ, clamp(staticPrev.z / staticPrev.w, 0.0, 1.99), staticValid);
  let packed = textureLoad(velocity, pixel, 0).xy;
  if (packed.x == 0u) {
    return SceneTemporalAux(
      SCENE_TEMPORAL_AUX_VERSION_V1,
      SCENE_TEMPORAL_AUX_STATIC_CAMERA,
      currDeviceZ,
      staticPrevZ,
      currDeviceZ - staticPrevZ,
      staticValid,
    );
  }
  if (packed.x == SCENE_VELOCITY_INVALID_MOTION) {
    return SceneTemporalAux(
      SCENE_TEMPORAL_AUX_VERSION_V1,
      SCENE_TEMPORAL_AUX_INVALID_MISSING_POSE,
      currDeviceZ,
      0.0,
      0.0,
      false,
    );
  }
  if (packed.y != 0u && packed.y != SCENE_VELOCITY_INVALID_DEPTH) {
    let prevZ = clamp(sceneVelocityPreviousDepth(packed.y), 0.0, 1.99);
    return SceneTemporalAux(
      SCENE_TEMPORAL_AUX_VERSION_V1,
      SCENE_TEMPORAL_AUX_PRODUCER_PREV_POSE,
      currDeviceZ,
      prevZ,
      currDeviceZ - prevZ,
      true,
    );
  }
  return SceneTemporalAux(
    SCENE_TEMPORAL_AUX_VERSION_V1,
    SCENE_TEMPORAL_AUX_CONSERVATIVE_2D_ONLY,
    currDeviceZ,
    staticPrevZ,
    currDeviceZ - staticPrevZ,
    staticValid,
  );
}
