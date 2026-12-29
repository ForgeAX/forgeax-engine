// SI-metric (m, m/s, m/s^2) ForgeaX Y-up implementation of Water Waves & WaterData:
#define_import_path forgeax_material::water_waves

// GerstnerWaveFunctions:11 — Gravity = 980 cm/s^2 -> 9.8 m/s^2
const WATER_WAVE_GRAVITY_M_PER_SEC2: f32 = 9.8;
// GerstnerWaveFunctions:13 — SteepnessThreshold = 50 (dimensionless ratio Amplitude*50/Wavelength)
const WATER_WAVE_STEEPNESS_THRESHOLD: f32 = 50.0;
// LargeWorldRenderPosition.h:14 & GerstnerWaveFunctions:316,324 — 2097152.0 cm -> 20971.52 m
const WATER_WAVE_LWC_TILE_SIZE_M: f32 = 20971.52;
const WATER_WAVE_LWC_HALF_TILE_SIZE_M: f32 = 10485.76;
// GerstnerWaveFunctions:325 — BlendZoneWidth = 400.0 cm -> 4.0 m
const WATER_WAVE_LWC_BLEND_ZONE_WIDTH_M: f32 = 4.0;
// WaterDataFunctions:203 — GroundHeight - 256.0 cm -> 2.56 m
const WATER_INFO_EMPTY_UNDERGROUND_OFFSET_M: f32 = 2.56;
// WaterMeshVertexFactory:271 — MinRadius = 0.26f
const WATER_MESH_MORPH_MIN_RADIUS: f32 = 0.26;
const WATER_TWO_PI: f32 = 6.283185307179586;

const WATER_BODY_FLAG_USE_WATER_INFO: i32 = 1;
const WATER_BODY_FLAG_USE_FIXED_DEPTH: i32 = 2;
const WATER_BODY_FLAG_USE_FIXED_Z: i32 = 4;
const WATER_BODY_FLAG_USE_FIXED_VELOCITY: i32 = 8;
const WATER_BODY_FLAG_DISABLE_DYNAMIC_BOUNDS_CLIP: i32 = 16;

const WATER_DRAW_FLAG_IS_QUADTREE: u32 = 1u;
const WATER_DRAW_FLAG_LOD_MORPHING_ENABLED: u32 = 2u;

// WaterQuadTree.cpp:88 & WaterMeshVertexFactory:356-367 — packed bit flags in InstanceData1.x
const WATER_TILE_FLAG_SHOULD_MORPH: u32 = 256u;
const WATER_TILE_FLAG_CAN_MORPH_TWICE: u32 = 512u;
const WATER_TILE_FLAG_FAR_MESH: u32 = 1024u;

// 64B (4 x vec4) per WaterBody entry (WaterViewExtension.cpp:122-133, WaterDataFunctions:12-29 + ABI-1 timeAndMask):
struct WaterBodyData {
  // x = waterZoneIndex (-1 if unbound), y = waveDataIndex, z = numWaves, w = bodyFlags
  header: vec4<i32>,
  // x = targetWaveMaskDepthM, y = fixedZHeightM, z = fixedWaterDepthM, w = maxFlowVelocityMPerSec
  depthsAndHeight: vec4<f32>,
  // xyz = fixedVelocityMPerSec (Y-up m/s), w = zOffsetM
  fixedVelocityAndZOffset: vec4<f32>,
  // ABI-1 (cook.ts:1145): x = timeSeconds, y = prevTimeSeconds, z = maxWaveHeightM, w = reserved
  timeAndMask: vec4<f32>,
};

// 32B (2 x vec4) per Gerstner wave — 1:1 FGerstnerWaveData (WaterViewExtension.cpp:149-161, WaterDataFunctions:113-122)
struct WaterGerstnerWave {
  // xy = directionXZ (unit horizontal), z = wavelengthM, w = amplitudeM
  waveDataA: vec4<f32>,
  // x = steepness, yzw = unused padding
  waveDataB: vec4<f32>,
};

// 48B (3 x vec4) per-Zone uniform — 1:1 WaterZoneData + WaterZoneViewData (WaterDataFunctions:32-38, 48-51, 134-143)
struct WaterZoneUniform {
  // xy = zoneViewLocationXZ (m), zw = dynamicWaterInfoExtentXZ (m)
  locationAndExtentXZ: vec4<f32>,
  // x = waterHeightMinM, y = waterHeightMaxM, z = groundYMinM, w = hasWaterInfo (> 0.5 when active)
  heightExtentAndGroundMin: vec4<f32>,
  // xy = zoneRightAxisXZ, zw = zoneForwardAxisXZ (supports rotated WaterZones)
  zoneAxesXZ: vec4<f32>,
};

// 64B (4 x vec4) per-draw uniform — 1:1 WaterVertexFactoryParameters (WaterVertexFactory.h:16-25) + ABI-1 bodyIndex + QuadTreePosition.xy
struct WaterMaterialDrawData {
  bodyIndex: u32,
  firstInstance: u32,
  numQuadsPerTileSide: u32,
  drawFlags: u32,
  viewOriginX: f32,
  viewOriginY: f32,
  viewOriginZ: f32,
  lodScale: f32,
  leafSizeM: f32,
  numDensities: u32,
  numQuadsBaseLod: u32,
  reserved: u32,
  quadTreeOriginAndValid: vec4<f32>,
};

// 32B (2 x vec4) per QuadTree / FarMesh tile instance — 1:1 WaterInstanceDataBuffers (WaterQuadTree.cpp:74-95, 808-809)
struct WaterMeshInstanceData {
  // xyz = worldTranslationM (centerX, baseHeightY, centerZ), w = bitcast<f32>(waterBodyIndex)
  instanceDataA: vec4<f32>,
  // x = bitcast<f32>(packedLodAndMorphFlags), y = heightLodFactor, zw = scaleXZ (m)
  instanceDataB: vec4<f32>,
};

// 64B (4 x vec4) per WaterExclusionVolume entry (@group(1) @binding(8), ABI-3 resource-contract.ts:34-40):
// - Table header entries [0..maxBodyIndex] store per-body OBB slice span in planeRowA.xy as bitcast<u32> (startOffset, count).
// - OBB entries [startOffset .. startOffset + count) store 3x4 affine world-to-normalized-local-box rows in planeRowA..planeRowC:
//   |dot(row_k, vec4(worldPos, 1.0))| <= 1.0 for k in {0, 1, 2} iff worldPos lies inside the rotated/tilted 3D OBB
//   (WaterBodyExclusionVolume.cpp:62-82 & WaterBodyComponent.cpp:387-415).
struct WaterExclusionVolumeGpu {
  planeRowA: vec4<f32>,
  planeRowB: vec4<f32>,
  planeRowC: vec4<f32>,
  planeRowD: vec4<f32>,
};

// ABI-1 vertex unpacking output consumed by cook.ts:1045-1090
struct WaterMeshTileVertex {
  position: vec3<f32>,
  waveRelativeXZ: vec2<f32>,
  coverageXZ: vec2<f32>,
  uv: vec2<f32>,
  bodyIndex: u32,
  waveBodyIndex: u32,
  far: bool,
};

struct WaterHeightMappingResult {
  worldPositionM: vec3<f32>,
  waterHeightM: f32,
  groundHeightM: f32,
  waterDepthM: f32,
};

struct WaterRawWaveOutput {
  displacement: vec3<f32>,
  normal: vec3<f32>,
  crestFields: vec2<f32>,
};

struct WaterWaveEvaluation {
  displacement: vec3<f32>,
  normal: vec3<f32>,
  attenuation: f32,
};

@group(1) @binding(1) var<storage, read> waterBodyData: array<WaterBodyData>;
@group(1) @binding(2) var<storage, read> waterGerstnerWaves: array<WaterGerstnerWave>;
// ABI-2 (resource-contract.ts:22,41): strictly 2D float texture per Zone draw group
@group(1) @binding(3) var waterInfoTexture: texture_2d<f32>;
@group(1) @binding(4) var waterInfoSampler: sampler;
@group(1) @binding(5) var<uniform> waterZoneData: WaterZoneUniform;
@group(1) @binding(6) var<uniform> waterMaterialDrawData: WaterMaterialDrawData;
@group(1) @binding(7) var<storage, read> waterMeshInstances: array<WaterMeshInstanceData>;
@group(1) @binding(8) var<storage, read> waterExclusionVolumes: array<WaterExclusionVolumeGpu>;

fn readWaterBodyData(bodyIndex: u32) -> WaterBodyData {
  let count = arrayLength(&waterBodyData);
  if (count == 0u || bodyIndex >= count) {
    return WaterBodyData(
      vec4<i32>(-1, 0, 0, 0),
      vec4<f32>(20.48, 0.0, 5.12, 10.24),
      vec4<f32>(0.0),
      vec4<f32>(0.0),
    );
  }
  return waterBodyData[bodyIndex];
}

// LargeWorldCoordinates:529-530 & GerstnerWaveFunctions:316-317 — absolute world LWC tile offset
fn lwcTileOffsetXZ(worldXZ: vec2<f32>) -> vec2<f32> {
  let tile = round(worldXZ / WATER_WAVE_LWC_TILE_SIZE_M);
  return worldXZ - tile * WATER_WAVE_LWC_TILE_SIZE_M;
}

// ABI-1 (cook.ts:1147): returns absolute world LWC tile offset without subtracting WaterBody Actor origin
fn waterMeshWavePhaseAt(instanceIndex: u32, coverageXZ: vec2<f32>, worldXZ: vec2<f32>) -> vec2<f32> {
  _ = instanceIndex;
  _ = coverageXZ;
  return lwcTileOffsetXZ(worldXZ);
}

// WaterMeshVertexFactory:252-282 — MorphTranslatedWorldPosition (returns vec4(morphedPos, lodFactor))
fn morphTranslatedWorldPosition(
  originalWorldPos: vec3<f32>,
  morphOriginXZ: vec2<f32>,
  lodLevel: f32,
  lodScale: f32,
  quadSizeXZ: vec2<f32>,
  heightLodFactor: f32,
) -> vec4<f32> {
  var morphedPos = originalWorldPos;
  let cameraOriginXZ = vec2<f32>(waterMaterialDrawData.viewOriginX, waterMaterialDrawData.viewOriginZ);
  let distanceToVert2D = distance(morphedPos.xz, cameraOriginXZ);
  let safeDenom = max(lodScale * exp2(lodLevel), 1e-6);
  var lodFactor = clamp(distanceToVert2D / safeDenom - 1.0, 0.0, 1.0);
  lodFactor = clamp(heightLodFactor + lodFactor, 0.0, 1.0);

  let grid4 = 4.0 * quadSizeXZ;
  let morphLocalPos = morphedPos.xz - morphOriginXZ;
  let offset = fract(morphLocalPos / max(grid4, vec2<f32>(1e-6))) - vec2<f32>(0.5, 0.5);

  if (abs(offset.x) < WATER_MESH_MORPH_MIN_RADIUS) {
    morphedPos.x += offset.x * lodFactor * grid4.x;
  }
  if (abs(offset.y) < WATER_MESH_MORPH_MIN_RADIUS) {
    morphedPos.z += offset.y * lodFactor * grid4.y;
  }
  return vec4<f32>(morphedPos, lodFactor);
}

fn isQuadTreeDrawActive() -> bool {
  return (waterMaterialDrawData.drawFlags & WATER_DRAW_FLAG_IS_QUADTREE) != 0u &&
    arrayLength(&waterMeshInstances) > 0u;
}

// ABI-1 (cook.ts:1118)
fn waterMeshInstanceTransformIndex(instanceIndex: u32) -> u32 {
  if (isQuadTreeDrawActive()) {
    return 0u;
  }
  return instanceIndex;
}

// ABI-1 (cook.ts:1132)
fn waterMeshTileIsFar(instanceIndex: u32) -> bool {
  if (!isQuadTreeDrawActive()) {
    return false;
  }
  let idx = min(waterMaterialDrawData.firstInstance + instanceIndex, arrayLength(&waterMeshInstances) - 1u);
  let packed = bitcast<u32>(waterMeshInstances[idx].instanceDataB.x);
  return (packed & WATER_TILE_FLAG_FAR_MESH) != 0u;
}

fn waterMeshTileWaveBodyIndex(instanceIndex: u32, fallbackBodyIndex: u32) -> u32 {
  if (!isQuadTreeDrawActive()) {
    return fallbackBodyIndex;
  }
  let idx = min(waterMaterialDrawData.firstInstance + instanceIndex, arrayLength(&waterMeshInstances) - 1u);
  let packed = bitcast<u32>(waterMeshInstances[idx].instanceDataB.x);
  let explicitWaveBody = packed >> 16u;
  return select(fallbackBodyIndex, explicitWaveBody, explicitWaveBody != 0u);
}

// ABI-1 (cook.ts:1045) & WaterMeshVertexFactory:354-426
fn waterMeshTileVertex(localPosition: vec3<f32>, instanceIndex: u32) -> WaterMeshTileVertex {
  if (!isQuadTreeDrawActive()) {
    let fallbackBody = waterMaterialDrawData.bodyIndex;
    return WaterMeshTileVertex(
      localPosition,
      lwcTileOffsetXZ(localPosition.xz),
      localPosition.xz,
      localPosition.xz,
      fallbackBody,
      fallbackBody,
      false,
    );
  }

  let idx = min(waterMaterialDrawData.firstInstance + instanceIndex, arrayLength(&waterMeshInstances) - 1u);
  let inst = waterMeshInstances[idx];
  let translation = inst.instanceDataA.xyz;
  let rawBodyIndex = bitcast<u32>(inst.instanceDataA.w);
  let packed = bitcast<u32>(inst.instanceDataB.x);
  let lodLevel = f32(packed & 0xFFu);
  let isFar = (packed & WATER_TILE_FLAG_FAR_MESH) != 0u;
  let lodMorphingActive = !isFar && ((waterMaterialDrawData.drawFlags & WATER_DRAW_FLAG_LOD_MORPHING_ENABLED) != 0u);
  let hasGlobalMorphGrid = waterMaterialDrawData.quadTreeOriginAndValid.z > 0.5;
  let tileShouldMorph = (packed & WATER_TILE_FLAG_SHOULD_MORPH) != 0u;
  let tileCanMorphTwice = (packed & WATER_TILE_FLAG_CAN_MORPH_TWICE) != 0u;
  let shouldMorph = lodMorphingActive && tileShouldMorph;
  let canMorphTwice = !isFar && tileCanMorphTwice;
  let explicitWaveBody = packed >> 16u;
  let bodyIndex = select(rawBodyIndex, waterMaterialDrawData.bodyIndex, isFar && rawBodyIndex == 0u);
  let waveBodyIndex = select(bodyIndex, explicitWaveBody, explicitWaveBody != 0u);
  let heightLodFactor = inst.instanceDataB.y;
  let scaleXZ = inst.instanceDataB.zw;

  var worldPos = vec3<f32>(
    localPosition.x * scaleXZ.x + translation.x,
    translation.y,
    localPosition.z * scaleXZ.y + translation.z,
  );

  if (shouldMorph && waterMaterialDrawData.numQuadsPerTileSide > 0u) {
    let quadSizeXZ = scaleXZ / f32(waterMaterialDrawData.numQuadsPerTileSide);
    let tileMinXZ = translation.xz - scaleXZ * 0.5;
    let morphOriginXZ = select(tileMinXZ, waterMaterialDrawData.quadTreeOriginAndValid.xy, hasGlobalMorphGrid);
    var activeQuadSizeXZ = quadSizeXZ;
    if (hasGlobalMorphGrid && waterMaterialDrawData.numQuadsBaseLod > 0u && waterMaterialDrawData.leafSizeM > 0.0) {
      let targetQuadSize =
        waterMaterialDrawData.leafSizeM * exp2(lodLevel) / f32(waterMaterialDrawData.numQuadsBaseLod);
      for (var collapseStep: u32 = 0u; collapseStep < 8u; collapseStep = collapseStep + 1u) {
        if (all(activeQuadSizeXZ >= vec2<f32>(targetQuadSize * 0.999))) {
          break;
        }
        let preGrid4 = 4.0 * activeQuadSizeXZ;
        let preOffset =
          fract((worldPos.xz - morphOriginXZ) / max(preGrid4, vec2<f32>(1e-6))) - vec2<f32>(0.5);
        if (abs(preOffset.x) < WATER_MESH_MORPH_MIN_RADIUS) {
          worldPos.x += preOffset.x * preGrid4.x;
        }
        if (abs(preOffset.y) < WATER_MESH_MORPH_MIN_RADIUS) {
          worldPos.z += preOffset.y * preGrid4.y;
        }
        activeQuadSizeXZ = activeQuadSizeXZ * 2.0;
      }
    }
    let firstPass = morphTranslatedWorldPosition(
      worldPos,
      morphOriginXZ,
      lodLevel,
      waterMaterialDrawData.lodScale,
      activeQuadSizeXZ,
      heightLodFactor,
    );
    worldPos = firstPass.xyz;
    if (firstPass.w >= 1.0 && canMorphTwice) {
      worldPos = morphTranslatedWorldPosition(
        worldPos,
        morphOriginXZ,
        lodLevel + 1.0,
        waterMaterialDrawData.lodScale,
        activeQuadSizeXZ * 2.0,
        0.0,
      ).xyz;
    }
  }

  return WaterMeshTileVertex(
    worldPos,
    lwcTileOffsetXZ(worldPos.xz),
    worldPos.xz,
    worldPos.xz,
    bodyIndex,
    waveBodyIndex,
    isFar,
  );
}

// ABI-1 (cook.ts:1137): Clipper2 per-tile coverage rings abolished; 100% WaterInfo + QuadTree driven
fn waterMeshCoverageContains(instanceIndex: u32, coverageXZ: vec2<f32>) -> bool {
  _ = instanceIndex;
  _ = coverageXZ;
  return true;
}

fn zoneLocalOffsetXZ(worldXZ: vec2<f32>) -> vec2<f32> {
  let deltaXZ = worldXZ - waterZoneData.locationAndExtentXZ.xy;
  let axisX = waterZoneData.zoneAxesXZ.xy;
  let axisZ = waterZoneData.zoneAxesXZ.zw;
  let hasAxes = dot(axisX, axisX) > 1e-6 && dot(axisZ, axisZ) > 1e-6;
  if (!hasAxes) {
    return deltaXZ;
  }
  return vec2<f32>(dot(deltaXZ, axisX), dot(deltaXZ, axisZ));
}

fn waterIsExcludedByVolume(bodyIndex: u32, worldPos: vec3<f32>) -> bool {
  let totalEntries = arrayLength(&waterExclusionVolumes);
  if (bodyIndex >= totalEntries) {
    return false;
  }
  let spanBits = bitcast<vec4<u32>>(waterExclusionVolumes[bodyIndex].planeRowA);
  let obbStart = spanBits.x;
  let obbCount = spanBits.y;
  if (obbCount == 0u || obbStart >= totalEntries) {
    return false;
  }
  let worldPosHomog = vec4<f32>(worldPos, 1.0);
  let obbEnd = min(obbStart + obbCount, totalEntries);
  for (var idx: u32 = obbStart; idx < obbEnd; idx = idx + 1u) {
    let obb = waterExclusionVolumes[idx];
    let ux = abs(dot(obb.planeRowA, worldPosHomog));
    let uy = abs(dot(obb.planeRowB, worldPosHomog));
    let uz = abs(dot(obb.planeRowC, worldPosHomog));
    if (ux <= 1.0 && uy <= 1.0 && uz <= 1.0) {
      return true;
    }
  }
  return false;
}

// ABI-1 (cook.ts:1138) & ClipDynamicBounds ("Clip Outside Bounds") + WaterExclusionVolume 3D OBB clip
fn waterDynamicBoundsContains(bodyIndex: u32, worldPos: vec3<f32>) -> bool {
  if (waterIsExcludedByVolume(bodyIndex, worldPos)) {
    return false;
  }
  let body = readWaterBodyData(bodyIndex);
  if (
    (body.header.w & WATER_BODY_FLAG_DISABLE_DYNAMIC_BOUNDS_CLIP) != 0 ||
    (body.header.w & WATER_BODY_FLAG_USE_WATER_INFO) == 0 ||
    body.header.x < 0 ||
    waterZoneData.heightExtentAndGroundMin.w <= 1.5
  ) {
    return true;
  }
  let extentXZ = waterZoneData.locationAndExtentXZ.zw;
  if (any(extentXZ <= vec2<f32>(0.0))) {
    return true;
  }
  let halfExtentXZ = extentXZ * 0.5;
  let localXZ = zoneLocalOffsetXZ(worldPos.xz);
  return localXZ.x >= -halfExtentXZ.x &&
    localXZ.x <= halfExtentXZ.x &&
    localXZ.y >= -halfExtentXZ.y &&
    localXZ.y <= halfExtentXZ.y;
}

// ABI-1 (cook.ts:1133) & ClipDynamicBounds ("Clip Inside Bounds" for FarMesh) + WaterExclusionVolume 3D OBB clip
fn waterFarMeshOutsideBounds(bodyIndex: u32, worldPos: vec3<f32>) -> bool {
  if (waterIsExcludedByVolume(bodyIndex, worldPos)) {
    return false;
  }
  if (waterZoneData.heightExtentAndGroundMin.w > 0.5) {
    let extentXZ = waterZoneData.locationAndExtentXZ.zw;
    if (all(extentXZ > vec2<f32>(0.0))) {
      let halfExtentXZ = extentXZ * 0.5;
      let localXZ = abs(zoneLocalOffsetXZ(worldPos.xz));
      if (localXZ.x < halfExtentXZ.x && localXZ.y < halfExtentXZ.y) {
        return false;
      }
    }
  }
  return true;
}

// Smoothly taper Gerstner WPO & geometric normal only across the outer 15% border of WaterZone
// so WaterZone converges seamlessly into flat FarMesh while preserving full interior waves
// and CPU-buoyancy parity across the active zone interior.
fn waterZoneBorderWaveFade(worldXZ: vec2<f32>) -> f32 {
  if (waterZoneData.heightExtentAndGroundMin.w <= 0.5) {
    return 0.0;
  }
  let extentXZ = waterZoneData.locationAndExtentXZ.zw;
  if (any(extentXZ <= vec2<f32>(0.0))) {
    return 0.0;
  }
  let halfExtentXZ = extentXZ * 0.5;
  let relXZ = abs(zoneLocalOffsetXZ(worldXZ)) / max(halfExtentXZ, vec2<f32>(1.0e-3));
  let edgeDist = max(relXZ.x, relXZ.y);
  return smoothstep(0.85, 1.0, edgeDist);
}

fn sampleWaterInfoAtWorldXZ(worldXZ: vec2<f32>) -> vec4<f32> {
  let extentXZ = max(waterZoneData.locationAndExtentXZ.zw, vec2<f32>(1e-5));
  let uv = clamp(
    zoneLocalOffsetXZ(worldXZ) / extentXZ + vec2<f32>(0.5),
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
  let dims = max(vec2<i32>(textureDimensions(waterInfoTexture, 0)), vec2<i32>(1));
  if (dims.x < 0) {
    return textureSampleLevel(waterInfoTexture, waterInfoSampler, uv, 0.0);
  }
  let maxIdx = dims - vec2<i32>(1);
  let coord = clamp(
    uv * vec2<f32>(dims) - vec2<f32>(0.5),
    vec2<f32>(0.0),
    vec2<f32>(maxIdx),
  );
  let baseCoord = floor(coord);
  let frac = clamp(coord - baseCoord, vec2<f32>(0.0), vec2<f32>(1.0));
  let idxA = clamp(vec2<i32>(baseCoord), vec2<i32>(0), maxIdx);
  let idxB = min(idxA + vec2<i32>(1), maxIdx);
  let s00 = textureLoad(waterInfoTexture, vec2<i32>(idxA.x, idxA.y), 0);
  let s10 = textureLoad(waterInfoTexture, vec2<i32>(idxB.x, idxA.y), 0);
  let s01 = textureLoad(waterInfoTexture, vec2<i32>(idxA.x, idxB.y), 0);
  let s11 = textureLoad(waterInfoTexture, vec2<i32>(idxB.x, idxB.y), 0);
  let rowA = mix(s00, s10, frac.x);
  let rowB = mix(s01, s11, frac.x);
  return mix(rowA, rowB, frac.y);
}

// Wet-masked 4-tap bilinear velocity sample: dry/dilated texels without wet neighbors store (0, 0)
// in RG; exclude them from velocity interpolation so shoreline taps never decode phantom (-maxV, -maxV) flow.
fn sampleWaterInfoVelocityNormalizedAtWorldXZ(worldXZ: vec2<f32>) -> vec2<f32> {
  let extentXZ = max(waterZoneData.locationAndExtentXZ.zw, vec2<f32>(1e-5));
  let uv = clamp(
    zoneLocalOffsetXZ(worldXZ) / extentXZ + vec2<f32>(0.5),
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
  let dims = max(vec2<i32>(textureDimensions(waterInfoTexture, 0)), vec2<i32>(1));
  let maxIdx = dims - vec2<i32>(1);
  let coord = clamp(
    uv * vec2<f32>(dims) - vec2<f32>(0.5),
    vec2<f32>(0.0),
    vec2<f32>(maxIdx),
  );
  let baseCoord = floor(coord);
  let frac = clamp(coord - baseCoord, vec2<f32>(0.0), vec2<f32>(1.0));
  let idxA = clamp(vec2<i32>(baseCoord), vec2<i32>(0), maxIdx);
  let idxB = min(idxA + vec2<i32>(1), maxIdx);
  let s00 = textureLoad(waterInfoTexture, vec2<i32>(idxA.x, idxA.y), 0);
  let s10 = textureLoad(waterInfoTexture, vec2<i32>(idxB.x, idxA.y), 0);
  let s01 = textureLoad(waterInfoTexture, vec2<i32>(idxA.x, idxB.y), 0);
  let s11 = textureLoad(waterInfoTexture, vec2<i32>(idxB.x, idxB.y), 0);
  let w00 = (1.0 - frac.x) * (1.0 - frac.y);
  let w10 = frac.x * (1.0 - frac.y);
  let w01 = (1.0 - frac.x) * frac.y;
  let w11 = frac.x * frac.y;
  let vw00 = select(0.0, w00, s00.z > 0.0 && any(s00.xy > vec2<f32>(0.0)));
  let vw10 = select(0.0, w10, s10.z > 0.0 && any(s10.xy > vec2<f32>(0.0)));
  let vw01 = select(0.0, w01, s01.z > 0.0 && any(s01.xy > vec2<f32>(0.0)));
  let vw11 = select(0.0, w11, s11.z > 0.0 && any(s11.xy > vec2<f32>(0.0)));
  let vSum = vw00 + vw10 + vw01 + vw11;
  return select(
    vec2<f32>(0.5, 0.5),
    (s00.xy * vw00 + s10.xy * vw10 + s01.xy * vw01 + s11.xy * vw11) / max(vSum, 1e-6),
    vSum > 1e-6,
  );
}

// WaterDataFunctions:182-190 — DecodeWaterInfoGroundHeight
fn decodeWaterInfoGroundHeight(waterInfoSample: vec4<f32>) -> f32 {
  let groundNormalized = waterInfoSample.w;
  let waterHeightMax = waterZoneData.heightExtentAndGroundMin.y;
  let groundMin = waterZoneData.heightExtentAndGroundMin.z;
  let groundScale = waterHeightMax - groundMin;
  return groundNormalized * groundScale + groundMin;
}

// WaterDataFunctions:192-207 — DecodeWaterInfoZHeight (hardware linear sample, <= 0 pushed to GroundHeight - 2.56 m)
fn decodeWaterInfoZHeight(waterInfoSample: vec4<f32>) -> f32 {
  let waterNormalized = waterInfoSample.z;
  let waterMin = waterZoneData.heightExtentAndGroundMin.x;
  let waterMax = waterZoneData.heightExtentAndGroundMin.y;
  var waterY = waterNormalized * (waterMax - waterMin) + waterMin;
  if (waterNormalized <= 0.0) {
    waterY = decodeWaterInfoGroundHeight(waterInfoSample) - WATER_INFO_EMPTY_UNDERGROUND_OFFSET_M;
  }
  return waterY;
}

// WaterDataFunctions:209-213 — DecodeWaterInfoVelocity
fn decodeWaterInfoVelocity(waterInfoSample: vec4<f32>, maxVelocityMPerSec: f32) -> vec2<f32> {
  let normalizedFlow = waterInfoSample.xy;
  return (normalizedFlow - vec2<f32>(0.5)) * 2.0 * maxVelocityMPerSec;
}

// WaterHeightMappingVS & WaterBodyData
fn waterHeightMappingVS(
  bodyIndex: u32,
  worldPositionM: vec3<f32>,
  fallbackOffsetM: vec3<f32>,
) -> WaterHeightMappingResult {
  let hasBody = bodyIndex < arrayLength(&waterBodyData) && arrayLength(&waterBodyData) > 0u;
  let body = readWaterBodyData(bodyIndex);
  let useWaterInfo = hasBody &&
    (body.header.w & WATER_BODY_FLAG_USE_WATER_INFO) != 0 &&
    body.header.x >= 0 &&
    waterZoneData.heightExtentAndGroundMin.w > 0.5;
  let useFixedZ = (body.header.w & WATER_BODY_FLAG_USE_FIXED_Z) != 0 || !useWaterInfo;
  let useFixedDepth = (body.header.w & WATER_BODY_FLAG_USE_FIXED_DEPTH) != 0 || !useWaterInfo;
  let zOffsetM = body.fixedVelocityAndZOffset.w;

  var waterHeightM = select(worldPositionM.y, body.depthsAndHeight.y, hasBody) + zOffsetM;
  var groundHeightM = waterHeightM - body.depthsAndHeight.z;

  if (useWaterInfo) {
    let infoSample = sampleWaterInfoAtWorldXZ(worldPositionM.xz);
    groundHeightM = decodeWaterInfoGroundHeight(infoSample);
    if (!useFixedZ) {
      waterHeightM = decodeWaterInfoZHeight(infoSample) + zOffsetM;
    }
  }

  let waterDepthM = select(waterHeightM - groundHeightM, body.depthsAndHeight.z, useFixedDepth);
  let mappedPos = vec3<f32>(worldPositionM.x, waterHeightM, worldPositionM.z) + fallbackOffsetM;
  return WaterHeightMappingResult(mappedPos, waterHeightM, groundHeightM, waterDepthM);
}

// Water_FarMesh (@ 0x2488..0x2b28): UseWaterInfoTexture = false, UseFixedZ = true, UseFixedWaterDepth = true.
fn waterHeightMappingFixed(
  bodyIndex: u32,
  worldPositionM: vec3<f32>,
) -> WaterHeightMappingResult {
  let hasBody = bodyIndex > 0u && bodyIndex < arrayLength(&waterBodyData);
  let body = readWaterBodyData(bodyIndex);
  let zOffsetM = body.fixedVelocityAndZOffset.w;
  let waterHeightM = select(worldPositionM.y, body.depthsAndHeight.y, hasBody) + zOffsetM;
  let waterDepthM = body.depthsAndHeight.z;
  let groundHeightM = waterHeightM - waterDepthM;
  let mappedPos = vec3<f32>(worldPositionM.x, waterHeightM, worldPositionM.z);
  return WaterHeightMappingResult(mappedPos, waterHeightM, groundHeightM, waterDepthM);
}

// ABI-1 (cook.ts:1146): returns vec2(waterSurfaceBaseYM, waterDepthM)
fn waterBodyHeightDepth(
  bodyIndex: u32,
  worldXZ: vec2<f32>,
  fallbackPosition: vec3<f32>,
) -> vec2<f32> {
  let mapped = waterHeightMappingVS(
    bodyIndex,
    vec3<f32>(worldXZ.x, fallbackPosition.y, worldXZ.y),
    vec3<f32>(0.0),
  );
  return vec2<f32>(mapped.waterHeightM, mapped.waterDepthM);
}

fn waterWaveDepthAt(
  bodyIndex: u32,
  worldXZ: vec2<f32>,
  fallbackPosition: vec3<f32>,
) -> vec2<f32> {
  let hasBody = bodyIndex < arrayLength(&waterBodyData) && arrayLength(&waterBodyData) > 0u;
  if (!hasBody) {
    return vec2<f32>(0.0, 0.0);
  }
  let hd = waterBodyHeightDepth(bodyIndex, worldXZ, fallbackPosition);
  return vec2<f32>(max(hd.y, 0.0), 1.0);
}

// WaterBodyData — flow velocity decode (FixedVelocity / WaterInfoTexture / VertexColor fallback)
fn waterBodyVelocity(
  bodyIndex: u32,
  worldXZ: vec2<f32>,
  vertexFlowMPerSec: vec2<f32>,
) -> vec2<f32> {
  let hasBody = bodyIndex < arrayLength(&waterBodyData) && arrayLength(&waterBodyData) > 0u;
  if (!hasBody) {
    return vertexFlowMPerSec;
  }
  let body = readWaterBodyData(bodyIndex);
  if ((body.header.w & WATER_BODY_FLAG_USE_FIXED_VELOCITY) != 0) {
    return body.fixedVelocityAndZOffset.xz;
  }
  let useWaterInfo = (body.header.w & WATER_BODY_FLAG_USE_WATER_INFO) != 0 &&
    body.header.x >= 0 &&
    waterZoneData.heightExtentAndGroundMin.w > 0.5;
  if (useWaterInfo) {
    let maxVelocity = select(10.24, body.depthsAndHeight.w, body.depthsAndHeight.w > 0.0);
    let normVel = sampleWaterInfoVelocityNormalizedAtWorldXZ(worldXZ);
    return decodeWaterInfoVelocity(vec4<f32>(normVel, 0.0, 0.0), maxVelocity);
  }
  return vertexFlowMPerSec;
}

// GerstnerWaveFunctions:282-285 — FinalizeNormalNew (ForgeaX Y-up: normalize(nx, 1.0 - solveNormalY, nz))
fn finalizeGerstnerNormalYUp(accumulatedNormalXYSolveY: vec3<f32>) -> vec3<f32> {
  let candidate = vec3<f32>(
    accumulatedNormalXYSolveY.x,
    1.0 - accumulatedNormalXYSolveY.y,
    accumulatedNormalXYSolveY.z,
  );
  let lenSq = dot(candidate, candidate);
  if (lenSq <= 1e-12) {
    return vec3<f32>(0.0, 1.0, 0.0);
  }
  return candidate * inverseSqrt(lenSq);
}

// GerstnerWaveFunctions:303-356 — GetSingleGerstnerWaveNew (unattenuated raw amplitude, LWC tile space + 4m border blend)
fn getSingleGerstnerWave(
  absoluteWaveIndex: u32,
  timeSeconds: f32,
  lwcWorldOffsetXZ: vec2<f32>,
) -> WaterRawWaveOutput {
  let waveCount = arrayLength(&waterGerstnerWaves);
  if (absoluteWaveIndex >= waveCount) {
    return WaterRawWaveOutput(vec3<f32>(0.0), vec3<f32>(0.0), vec2<f32>(0.0));
  }
  let wave = waterGerstnerWaves[absoluteWaveIndex];
  let directionXZ = wave.waveDataA.xy;
  let wavelengthM = wave.waveDataA.z;
  let amplitudeM = wave.waveDataA.w;
  let steepness = wave.waveDataB.x;

  if (wavelengthM <= 1e-6 || amplitudeM <= 0.0) {
    return WaterRawWaveOutput(vec3<f32>(0.0), vec3<f32>(0.0), vec2<f32>(0.0));
  }

  let dispersion = WATER_TWO_PI / wavelengthM;
  let waveVector = directionXZ * dispersion;
  let waveSpeed = sqrt(dispersion * WATER_WAVE_GRAVITY_M_PER_SEC2);
  let waveTime = waveSpeed * timeSeconds;

  let wavePos = dot(lwcWorldOffsetXZ, waveVector) - waveTime;
  var waveSin = sin(wavePos);
  var waveCos = cos(wavePos);

  // GerstnerWaveFunctions:324-336 — Fix up LWC tile borders by blending over 4.0 m on each side
  let tileBorderDist = vec2<f32>(WATER_WAVE_LWC_HALF_TILE_SIZE_M) - abs(lwcWorldOffsetXZ);
  if (any(tileBorderDist < vec2<f32>(WATER_WAVE_LWC_BLEND_ZONE_WIDTH_M))) {
    let blendWorldPos = tileBorderDist;
    let blendAlpha2 = clamp(
      tileBorderDist / WATER_WAVE_LWC_BLEND_ZONE_WIDTH_M,
      vec2<f32>(0.0),
      vec2<f32>(1.0),
    );
    let blendAlpha = blendAlpha2.x * blendAlpha2.y;
    let blendWavePos = dot(blendWorldPos, waveVector) - waveTime;
    waveSin = mix(sin(blendWavePos), waveSin, blendAlpha);
    waveCos = mix(cos(blendWavePos), waveCos, blendAlpha);
  }

  let wka = amplitudeM * dispersion;
  let q = select(0.0, steepness / wka, wka > 1e-12);
  let normalXZ = waveSin * wka * directionXZ;
  // GerstnerWaveFunctions:345 — SOLVE_NORMAL_Z = 1
  let steepnessFade = clamp((amplitudeM * WATER_WAVE_STEEPNESS_THRESHOLD) / wavelengthM, 0.0, 1.0);
  let effectiveSteepness = steepness * steepnessFade;
  let solveNormalY = waveCos * effectiveSteepness;
  // Leeward phase lag 0.75 rad: cos(theta + 0.75) = cos(theta)*0.73168887 - sin(theta)*0.68163876
  let leewardWake = effectiveSteepness * (waveCos * 0.73168887 - waveSin * 0.68163876);
  let wpoXZ = -q * waveSin * directionXZ * amplitudeM;
  let wpoY = waveCos * amplitudeM;

  return WaterRawWaveOutput(
    vec3<f32>(wpoXZ.x, wpoY, wpoXZ.y),
    vec3<f32>(normalXZ.x, solveNormalY, normalXZ.y),
    vec2<f32>(solveNormalY, leewardWake),
  );
}

// GerstnerWaveFunctions:358-375 — GetAllGerstnerWavesNew (unattenuated sum + FinalizeNormalNew)
fn getAllGerstnerWavesRaw(
  bodyIndex: u32,
  timeSeconds: f32,
  worldXZ: vec2<f32>,
) -> WaterRawWaveOutput {
  let body = readWaterBodyData(bodyIndex);
  let waveStart = u32(max(body.header.y, 0));
  let numWaves = u32(max(body.header.z, 0));
  if (numWaves == 0u) {
    return WaterRawWaveOutput(vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0), vec2<f32>(0.0));
  }

  let lwcOffsetXZ = lwcTileOffsetXZ(worldXZ);
  var accumDisplacement = vec3<f32>(0.0);
  var accumNormalXYSolveY = vec3<f32>(0.0);
  var accumCrestFields = vec2<f32>(0.0);

  for (var i: u32 = 0u; i < numWaves; i = i + 1u) {
    let single = getSingleGerstnerWave(waveStart + i, timeSeconds, lwcOffsetXZ);
    accumDisplacement += single.displacement;
    accumNormalXYSolveY += single.normal;
    accumCrestFields += single.crestFields;
  }

  return WaterRawWaveOutput(
    accumDisplacement,
    finalizeGerstnerNormalYUp(accumNormalXYSolveY),
    accumCrestFields,
  );
}

// GerstnerWaveFunctions:423-431 — ComputeWaveDepthAttenuationFactorNew
fn computeWaveDepthAttenuationFactor(bodyIndex: u32, waterDepthM: f32) -> f32 {
  let body = readWaterBodyData(bodyIndex);
  let totalErasureFactor = clamp(f32(max(body.header.z, 0)), 0.0, 1.0);
  let targetDepthM = body.depthsAndHeight.x;
  if (targetDepthM <= 1e-6) {
    return totalErasureFactor;
  }
  let strengthCoefficient = exp(-max(waterDepthM, 0.0) / (targetDepthM * 0.5));
  return clamp(1.0 - strengthCoefficient, 0.0, 1.0) * totalErasureFactor;
}

// Loop-external unified depth attenuation (GerstnerWaveFunctions:358-375, 423-431 + WaveVelocityMask Exp[5]):
// sums unattenuated rawAmplitude displacement & solveNormalY first, then applies attenuation once outside the loop.
var<private> waterLatestEvaluatedCrestFields: vec2<f32> = vec2<f32>(0.0);
var<private> waterRecordedVertexCrestFields: vec2<f32> = vec2<f32>(0.0);
var<private> waterRecordedVertexCrestValid: bool = false;

fn latestWaterWaveCrestFields() -> vec2<f32> {
  return waterLatestEvaluatedCrestFields;
}

fn clearRecordedVertexCrestFields() {
  waterRecordedVertexCrestFields = vec2<f32>(0.0);
  waterRecordedVertexCrestValid = false;
}

fn recordCurrentVertexCrestFields(fields: vec2<f32>) {
  waterRecordedVertexCrestFields = fields;
  waterRecordedVertexCrestValid = true;
}

fn evaluateWaterWavesForward(
  bodyIndex: u32,
  worldXZ: vec2<f32>,
  waterDepthM: f32,
  timeSeconds: f32,
) -> WaterWaveEvaluation {
  let attenuation = computeWaveDepthAttenuationFactor(bodyIndex, waterDepthM);
  if (attenuation <= 0.0) {
    waterLatestEvaluatedCrestFields = vec2<f32>(0.0);
    return WaterWaveEvaluation(vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0), 0.0);
  }
  let rawWaves = getAllGerstnerWavesRaw(bodyIndex, timeSeconds, worldXZ);
  waterLatestEvaluatedCrestFields = rawWaves.crestFields * attenuation;
  let planeNormal = vec3<f32>(0.0, 1.0, 0.0);
  let attenuatedDisplacement = rawWaves.displacement * attenuation;
  let attenuatedNormal = mix(planeNormal, rawWaves.normal, attenuation);
  return WaterWaveEvaluation(attenuatedDisplacement, attenuatedNormal, attenuation);
}

fn evaluateWaterWaveCrestFields(
  bodyIndex: u32,
  worldXZ: vec2<f32>,
  waterDepthM: f32,
  fallbackTimeSeconds: f32,
) -> vec2<f32> {
  let bodyCount = arrayLength(&waterBodyData);
  let hasBody = bodyCount > 0u && bodyIndex < bodyCount;
  let body = readWaterBodyData(bodyIndex);
  if (u32(max(body.header.z, 0)) == 0u) {
    return vec2<f32>(0.0);
  }
  let timeSeconds = select(fallbackTimeSeconds, body.timeAndMask.x, hasBody);
  let attenuation = computeWaveDepthAttenuationFactor(bodyIndex, waterDepthM);
  if (attenuation <= 0.0) {
    return vec2<f32>(0.0);
  }
  return getAllGerstnerWavesRaw(bodyIndex, timeSeconds, worldXZ).crestFields * attenuation;
}

fn takeRecordedOrEvaluateWaterWaveCrestFields(
  waveBodyIndex: u32,
  bodyIndex: u32,
  worldXZ: vec2<f32>,
  fallbackTimeSeconds: f32,
) -> vec2<f32> {
  if (waterRecordedVertexCrestValid) {
    return waterRecordedVertexCrestFields;
  }
  let depthM = waterBodyHeightDepth(bodyIndex, worldXZ, vec3<f32>(0.0)).y;
  return evaluateWaterWaveCrestFields(waveBodyIndex, worldXZ, depthM, fallbackTimeSeconds);
}

//  DrawWaveCrests Exp[4, 15, 16, 24, 36, 38, 40, 59, 63, 68, 69, 76, 79]:
// Breaking/high wave-crest foam driver: saturate(-WaveNormalYUp.y) * 10.0 + max((WaveWPO.y - MinWpoM) / WpoDivisorM, 0.0),
// where DrawWaveCrests defaults are Min WPO Foam = 0.48 m (48 cm), Foam WPo Divisor = 0.48 m (48 cm), Normal Amount = 10.0.
fn evaluateWaterWaveCrestConvergence(
  bodyIndex: u32,
  worldXZ: vec2<f32>,
  waterDepthM: f32,
  fallbackTimeSeconds: f32,
) -> f32 {
  let bodyCount = arrayLength(&waterBodyData);
  let hasBody = bodyCount > 0u && bodyIndex < bodyCount;
  let body = readWaterBodyData(bodyIndex);
  if (u32(max(body.header.z, 0)) == 0u) {
    return 0.0;
  }
  let timeSeconds = select(fallbackTimeSeconds, body.timeAndMask.x, hasBody);
  let waveEval = evaluateWaterWavesForward(bodyIndex, worldXZ, waterDepthM, timeSeconds);
  if (waveEval.attenuation <= 0.0) {
    return 0.0;
  }
  let normalCrest = clamp(-waveEval.normal.y, 0.0, 1.0) * 10.0;
  let wpoCrest = max((waveEval.displacement.y - 0.48) / 0.48, 0.0);
  let rawCrest = max(normalCrest + wpoCrest, 0.0);
  //  FoamDeltaCopy Exp[4..6]: D = 0.1, ToneMap(x) = 1.0 - exp(-D * x)
  return clamp(1.0 - exp(-0.1 * rawCrest), 0.0, 1.0);
}
