// SI-metric (m, m/s, m^-1) ForgeaX Y-up implementation of Underwater Post-Process Volume:
//   * Absorption (@ 0x13567): [25, 5, 2, 7500] -> (RGB / A) * 100 = [1/3, 1/15, 2/75] m^-1
//   * Fog (@ 0x122e0): 0.0002 cm^-1 -> 0.02 m^-1 (independent scalar fog rate)
//   * Fog Scatter Color (@ 0x1393c): [0.5, 1.0, 0.75] * 3.0 = [1.5, 3.0, 2.25]
//   * Fog Ambient Color (@ 0x137f5): [0.1, 0.4, 0.75] * 0.25 = [0.025, 0.10, 0.1875]
//   * Band Color (@ 0x136ae): [0.01, 0.2, 0.3] * 8.0 = [0.08, 1.6, 2.4]
//   * Band Width (@ 0x119e9) = 0.01 m, Band Offset (@ 0x11b0c) = 0.5, Band Opacity (@ 0x11d52) = 1.0
//   * Wet Alpha (@ 0x11c2f) = 0.002 m, Wet Radius (@ 0x12526) = 0.01 m, Wet Hardness (@ 0x12649) = 0.25
//   * Near Plane (@ 0x11f98) = 0.10 m, Scattering Aniso (@ 0x11e75) = 0.2, Max Depth (@ 0x12403) = 2500.0 m
//   * Velocity to Mask waves (@ 0x116ba) = 1.0 m/s, FixedWaterDepth = 5.12 m, TargetWaveMaskDepth = 20.48 m
//   * PostProcessInput0 (@ 0x12753) & SceneDepth (@ 0x12820): Coordinates = None (0 UV refraction, 0 secondary Snell/TIR, 0 fake sun/caustics)
#define_import_path forgeax_material::water_underwater

const UNDERWATER_FOUR_PI: f32 = 12.566370614359172;
const UNDERWATER_TWO_PI: f32 = 6.283185307179586;
const UNDERWATER_WAVE_GRAVITY_M_PER_SEC2: f32 = 9.8;
const UNDERWATER_LWC_TILE_SIZE_M: f32 = 20971.52;
const UNDERWATER_LWC_HALF_TILE_SIZE_M: f32 = 10485.76;
const UNDERWATER_LWC_BLEND_ZONE_WIDTH_M: f32 = 4.0;
const UNDERWATER_EMPTY_INFO_OFFSET_M: f32 = 2.56;
const UNDERWATER_HDR_MAX_FINITE: f32 = 65000.0;

const WATER_BODY_FLAG_USE_WATER_INFO: i32 = 1;
const WATER_BODY_FLAG_USE_FIXED_DEPTH: i32 = 2;
const WATER_BODY_FLAG_USE_FIXED_Z: i32 = 4;
const WATER_BODY_FLAG_USE_FIXED_VELOCITY: i32 = 8;

// 256B (16 x vec4<f32>) Post-Process uniform buffer (@group(0) @binding(0))
struct UnderwaterPostProcessUniforms {
  invViewProj: mat4x4<f32>,
  // xyz = cameraPosWS (m), w = nearPlaneM (default 0.10 m)
  cameraPosAndNearM: vec4<f32>,
  // xy = viewportMinPx, zw = viewportSizePx
  viewportRectPx: vec4<f32>,
  // x = fallbackBaseWaterLevelM, y = fallbackFixedWaterDepthM (5.12 m), z = fallbackTargetWaveMaskDepthM (20.48 m), w = velocityToMaskWavesMps (1.0 m/s)
  waterLevelAndDepthsM: vec4<f32>,
  // xyz = absorptionPerM ([1/3, 1/15, 2/75] m^-1), w = blendWeight ([0, 1])
  absorptionAndBlendWeight: vec4<f32>,
  // xyz = fogScatterColor ([0.5, 1.0, 0.75] * 3.0), w = fogPerM (0.02 m^-1)
  fogScatterColorAndFogPerM: vec4<f32>,
  // xyz = fogAmbientColor ([0.1, 0.4, 0.75] * 0.25), w = maxDepthM (2500.0 m)
  fogAmbientColorAndMaxDepthM: vec4<f32>,
  // xyz = bandColor ([0.01, 0.2, 0.3] * 8.0), w = bandOpacity (1.0)
  bandColorAndOpacity: vec4<f32>,
  // x = bandWidthM (0.01 m), y = bandOffset (0.5), z = wetAlphaM (0.002 m), w = wetRadiusM (0.01 m)
  meniscusParamsM: vec4<f32>,
  // xyz = sunDirectionTowardLightWS, w = scatteringAniso (0.2)
  sunDirAndAniso: vec4<f32>,
  // x = wetHardness (0.25), y = f32(waterBodyIndex), z = hasBodyBoundsXZ (> 0.5 when active), w = fallbackTimeSeconds
  wetHardnessAndBodyIndex: vec4<f32>,
  // xy = minXZ (m), zw = maxXZ (m) when no WaterInfoTexture is bound
  bodyBoundsXZ: vec4<f32>,
  reserved: vec4<f32>,
};

// 48B (3 x vec4<f32>) Zone uniform — 1:1 ABI match with WaterZoneUniform in water-waves.wgsl (@group(0) @binding(4))
struct WaterZoneUniform {
  // xy = zoneViewLocationXZ (m), zw = dynamicWaterInfoExtentXZ (m)
  locationAndExtentXZ: vec4<f32>,
  // x = waterHeightMinM, y = waterHeightMaxM, z = groundYMinM, w = hasWaterInfo (> 0.5 when active)
  heightExtentAndGroundMin: vec4<f32>,
  // xy = zoneRightAxisXZ, zw = zoneForwardAxisXZ (exact inverse-rotation axes for rotated WaterZones)
  zoneAxesXZ: vec4<f32>,
};

// 64B (4 x vec4) WaterBodyData — 1:1 ABI match with WaterBodyData in water-waves.wgsl (@group(0) @binding(5))
struct WaterBodyData {
  header: vec4<i32>,
  depthsAndHeight: vec4<f32>,
  fixedVelocityAndZOffset: vec4<f32>,
  timeAndMask: vec4<f32>,
};

// 32B (2 x vec4) WaterGerstnerWave — 1:1 ABI match with WaterGerstnerWave in water-waves.wgsl (@group(0) @binding(6))
struct WaterGerstnerWave {
  dataA: vec4<f32>,
  dataB: vec4<f32>,
};

struct UnderwaterVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

struct WaterSurfaceSample {
  surfaceYM: f32,
  valid: bool,
};

// ABI-4 (packages/shader-compiler/src/material/cook.ts:1244-1256):
// @group(0) bindings 0..6 statically referenced, @binding(3) strictly 2D float texture, vertexInputCount === 0.
@group(0) @binding(0) var<uniform> params: UnderwaterPostProcessUniforms;
@group(0) @binding(1) var sceneColorTex: texture_2d<f32>;
#ifdef WATER_UNDERWATER_MSAA_DEPTH
@group(0) @binding(2) var sceneDepthTex: texture_depth_multisampled_2d;
#else
@group(0) @binding(2) var sceneDepthTex: texture_depth_2d;
#endif
@group(0) @binding(3) var waterInfoTex: texture_2d<f32>;
@group(0) @binding(4) var<uniform> waterZone: WaterZoneUniform;
@group(0) @binding(5) var<storage, read> waterBodies: array<WaterBodyData>;
@group(0) @binding(6) var<storage, read> waterWaves: array<WaterGerstnerWave>;

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> UnderwaterVertexOutput {
  let x = f32((vertexIndex << 1u) & 2u);
  let y = f32(vertexIndex & 2u);
  var out: UnderwaterVertexOutput;
  out.position = vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
  out.uv = vec2<f32>(x, y);
  return out;
}

fn sanitizeHdrColor(color: vec3<f32>) -> vec3<f32> {
  return select(vec3<f32>(0.0), min(color, vec3<f32>(UNDERWATER_HDR_MAX_FINITE)), color >= vec3<f32>(0.0));
}

fn loadSceneDeviceZ(depthPx: vec2<i32>) -> f32 {
#ifdef WATER_UNDERWATER_MSAA_DEPTH
  let sampleCount = i32(textureNumSamples(sceneDepthTex));
  var nearest = 0.0;
  for (var sampleIndex: i32 = 0; sampleIndex < sampleCount; sampleIndex = sampleIndex + 1) {
    nearest = max(nearest, textureLoad(sceneDepthTex, depthPx, sampleIndex));
  }
  return nearest;
#else
  return textureLoad(sceneDepthTex, depthPx, 0);
#endif
}

fn unprojectNdcToWorldH(ndcXY: vec2<f32>, deviceZ: f32) -> vec4<f32> {
  return params.invViewProj * vec4<f32>(ndcXY.x, ndcXY.y, deviceZ, 1.0);
}

fn perspectiveDivideWorldH(worldH: vec4<f32>) -> vec3<f32> {
  let invW = select(1.0 / worldH.w, 1e6, abs(worldH.w) < 1e-7);
  return worldH.xyz * invW;
}

fn unprojectNdcToWorld(ndcXY: vec2<f32>, deviceZ: f32) -> vec3<f32> {
  return perspectiveDivideWorldH(unprojectNdcToWorldH(ndcXY, deviceZ));
}

// Schlick phase function with direct anisotropy parameter k = Anisotropy
fn evaluateSchlickPhase(anisotropy: f32, cosTheta: f32) -> f32 {
  let k = clamp(anisotropy, -0.99, 0.99);
  let factor = max(1.0 + k * cosTheta, 1e-4);
  return (1.0 - k * k) / (UNDERWATER_FOUR_PI * factor * factor);
}

fn zoneLocalOffsetXZ(worldXZ: vec2<f32>) -> vec2<f32> {
  let deltaXZ = worldXZ - waterZone.locationAndExtentXZ.xy;
  let axisX = waterZone.zoneAxesXZ.xy;
  let axisZ = waterZone.zoneAxesXZ.zw;
  let hasAxes = dot(axisX, axisX) > 1e-6 && dot(axisZ, axisZ) > 1e-6;
  if (!hasAxes) {
    return deltaXZ;
  }
  return vec2<f32>(dot(deltaXZ, axisX), dot(deltaXZ, axisZ));
}

// Bilinear textureLoad on 2D waterInfoTex (@group(0) @binding(3)) without requiring an extra sampler binding
fn sampleWaterInfoBilinear(uv: vec2<f32>) -> vec4<f32> {
  let dims = max(vec2<i32>(textureDimensions(waterInfoTex)), vec2<i32>(1));
  let dimsF = vec2<f32>(dims);
  let clampedUv = clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let pixel = clampedUv * dimsF - vec2<f32>(0.5);
  let base = vec2<i32>(floor(pixel));
  let frac = fract(pixel);
  let maxCoord = dims - vec2<i32>(1);

  let pTL = clamp(base, vec2<i32>(0), maxCoord);
  let pTR = clamp(base + vec2<i32>(1, 0), vec2<i32>(0), maxCoord);
  let pBL = clamp(base + vec2<i32>(0, 1), vec2<i32>(0), maxCoord);
  let pBR = clamp(base + vec2<i32>(1, 1), vec2<i32>(0), maxCoord);

  let sTL = textureLoad(waterInfoTex, pTL, 0);
  let sTR = textureLoad(waterInfoTex, pTR, 0);
  let sBL = textureLoad(waterInfoTex, pBL, 0);
  let sBR = textureLoad(waterInfoTex, pBR, 0);
  return mix(mix(sTL, sTR, frac.x), mix(sBL, sBR, frac.x), frac.y);
}

fn lwcTileOffsetXZ(worldXZ: vec2<f32>) -> vec2<f32> {
  let tile = round(worldXZ / UNDERWATER_LWC_TILE_SIZE_M);
  return worldXZ - tile * UNDERWATER_LWC_TILE_SIZE_M;
}

fn evaluateSingleGerstnerWaveHeightM(
  waveIndex: u32,
  timeSeconds: f32,
  lwcWorldOffsetXZ: vec2<f32>,
) -> f32 {
  let waveCount = arrayLength(&waterWaves);
  if (waveIndex >= waveCount) {
    return 0.0;
  }
  let wave = waterWaves[waveIndex];
  let directionXZ = wave.dataA.xy;
  let wavelengthM = wave.dataA.z;
  let amplitudeM = wave.dataA.w;
  if (wavelengthM <= 1e-6 || amplitudeM <= 0.0) {
    return 0.0;
  }

  let dispersion = UNDERWATER_TWO_PI / wavelengthM;
  let waveVector = directionXZ * dispersion;
  let waveSpeed = sqrt(dispersion * UNDERWATER_WAVE_GRAVITY_M_PER_SEC2);
  let waveTime = waveSpeed * timeSeconds;
  let wavePos = dot(lwcWorldOffsetXZ, waveVector) - waveTime;
  var waveCos = cos(wavePos);

  let tileBorderDist = vec2<f32>(UNDERWATER_LWC_HALF_TILE_SIZE_M) - abs(lwcWorldOffsetXZ);
  if (any(tileBorderDist < vec2<f32>(UNDERWATER_LWC_BLEND_ZONE_WIDTH_M))) {
    let blendAlphaPair = clamp(
      tileBorderDist / UNDERWATER_LWC_BLEND_ZONE_WIDTH_M,
      vec2<f32>(0.0),
      vec2<f32>(1.0),
    );
    let blendAlpha = blendAlphaPair.x * blendAlphaPair.y;
    let blendWavePos = dot(tileBorderDist, waveVector) - waveTime;
    waveCos = mix(cos(blendWavePos), waveCos, blendAlpha);
  }
  return waveCos * amplitudeM;
}

// Evaluates exact water surface Y (m) at worldXZ using WaterInfoTexture + WaterBodyData + GerstnerWaves
fn evaluateWaterSurfaceAtWorldXZ(worldXZ: vec2<f32>) -> WaterSurfaceSample {
  let bodyCount = arrayLength(&waterBodies);
  let requestedIndex = u32(max(params.wetHardnessAndBodyIndex.y, 0.0));
  let hasBody = bodyCount > 0u;
  var body = WaterBodyData(
    vec4<i32>(-1, 0, 0, WATER_BODY_FLAG_USE_FIXED_DEPTH | WATER_BODY_FLAG_USE_FIXED_Z),
    vec4<f32>(
      params.waterLevelAndDepthsM.z,
      params.waterLevelAndDepthsM.x,
      params.waterLevelAndDepthsM.y,
      10.24,
    ),
    vec4<f32>(0.0),
    vec4<f32>(params.wetHardnessAndBodyIndex.w, params.wetHardnessAndBodyIndex.w, 0.0, 0.0),
  );
  if (hasBody) {
    body = waterBodies[min(requestedIndex, bodyCount - 1u)];
  }

  // Always execute a real read on waterInfoTex & waterZone so ABI-4 static reflection sees bindings 3 & 4
  let extentXZ = max(waterZone.locationAndExtentXZ.zw, vec2<f32>(1e-5));
  let localXZ = zoneLocalOffsetXZ(worldXZ);
  let infoUv = localXZ / extentXZ + vec2<f32>(0.5);
  let infoSample = sampleWaterInfoBilinear(infoUv);

  let zoneHasInfo = waterZone.heightExtentAndGroundMin.w > 0.5 &&
    all(waterZone.locationAndExtentXZ.zw > vec2<f32>(0.0));
  let bodyUsesWaterInfo = (body.header.w & WATER_BODY_FLAG_USE_WATER_INFO) != 0 && body.header.x >= 0;
  let useWaterInfo = zoneHasInfo && (!hasBody || bodyUsesWaterInfo);

  var baseWaterYM = select(params.waterLevelAndDepthsM.x, body.depthsAndHeight.y, hasBody) +
    body.fixedVelocityAndZOffset.w;
  var waterDepthM = select(params.waterLevelAndDepthsM.y, body.depthsAndHeight.z, hasBody);
  var flowVelocityXZ = body.fixedVelocityAndZOffset.xz;
  var hasWaterCoverage = true;
  let hasBodyBounds = params.wetHardnessAndBodyIndex.z > 0.5;
  let inFootprint = !hasBodyBounds || (
    worldXZ.x >= params.bodyBoundsXZ.x &&
    worldXZ.x <= params.bodyBoundsXZ.z &&
    worldXZ.y >= params.bodyBoundsXZ.y &&
    worldXZ.y <= params.bodyBoundsXZ.w
  );

  if (useWaterInfo) {
    let insideZone = abs(localXZ.x) <= extentXZ.x * 0.5 && abs(localXZ.y) <= extentXZ.y * 0.5;
    if (insideZone) {
      let waterMin = waterZone.heightExtentAndGroundMin.x;
      let waterMax = waterZone.heightExtentAndGroundMin.y;
      let groundMin = waterZone.heightExtentAndGroundMin.z;
      let groundYM = infoSample.w * (waterMax - groundMin) + groundMin;
      let useFixedZ = (body.header.w & WATER_BODY_FLAG_USE_FIXED_Z) != 0;
      let useFixedDepth = (body.header.w & WATER_BODY_FLAG_USE_FIXED_DEPTH) != 0;

      if (!useFixedZ) {
        if (infoSample.z <= 0.0) {
          // Empty/excluded WaterInfo texel pushed 2.56 m below GroundHeight
          baseWaterYM = groundYM - UNDERWATER_EMPTY_INFO_OFFSET_M;
          hasWaterCoverage = false;
        } else {
          baseWaterYM = infoSample.z * (waterMax - waterMin) + waterMin +
            body.fixedVelocityAndZOffset.w;
        }
      }
      if (!useFixedDepth) {
        waterDepthM = baseWaterYM - groundYM;
      }
      if ((body.header.w & WATER_BODY_FLAG_USE_FIXED_VELOCITY) == 0) {
        let maxVel = select(10.24, body.depthsAndHeight.w, body.depthsAndHeight.w > 0.0);
        flowVelocityXZ = (infoSample.xy - vec2<f32>(0.5)) * (2.0 * maxVel);
      }
    } else if (!inFootprint) {
      return WaterSurfaceSample(baseWaterYM - UNDERWATER_EMPTY_INFO_OFFSET_M, false);
    }
  } else if (!inFootprint) {
    return WaterSurfaceSample(baseWaterYM - UNDERWATER_EMPTY_INFO_OFFSET_M, false);
  }

  // Evaluate Gerstner wave height at worldXZ (always references @binding(6) waterWaves)
  let waveStart = u32(max(body.header.y, 0));
  let numWaves = u32(max(body.header.z, 0));
  let targetWaveDepthM = select(
    params.waterLevelAndDepthsM.z,
    body.depthsAndHeight.x,
    hasBody && body.depthsAndHeight.x > 0.0,
  );
  let lwcXZ = lwcTileOffsetXZ(worldXZ);
  var rawWaveHeightM = evaluateSingleGerstnerWaveHeightM(waveStart, body.timeAndMask.x, lwcXZ) * 0.0;
  if (numWaves > 0u) {
    var waveAttenuation = 1.0;
    if (targetWaveDepthM > 1e-6) {
      waveAttenuation = clamp(1.0 - exp(-max(waterDepthM, 0.0) / (targetWaveDepthM * 0.5)), 0.0, 1.0);
    }
    let velocityThresholdMps = max(params.waterLevelAndDepthsM.w, 1e-4);
    let velocityMask = 1.0 - clamp(length(flowVelocityXZ) / velocityThresholdMps, 0.0, 1.0);
    let combinedScale = waveAttenuation * velocityMask;
    if (combinedScale > 1e-6) {
      var sumY = 0.0;
      for (var i: u32 = 0u; i < numWaves; i = i + 1u) {
        sumY += evaluateSingleGerstnerWaveHeightM(waveStart + i, body.timeAndMask.x, lwcXZ);
      }
      rawWaveHeightM += sumY * combinedScale;
    }
  }

  return WaterSurfaceSample(baseWaterYM + rawWaveHeightM, hasWaterCoverage);
}

@fragment
fn fs_main(input: UnderwaterVertexOutput) -> @location(0) vec4<f32> {
  let colorDims = max(vec2<i32>(textureDimensions(sceneColorTex)), vec2<i32>(1));
  let depthDims = max(vec2<i32>(textureDimensions(sceneDepthTex)), vec2<i32>(1));
  let colorDimsF = vec2<f32>(colorDims);
  let depthDimsF = vec2<f32>(depthDims);

  let colorPx = clamp(vec2<i32>(floor(input.position.xy)), vec2<i32>(0), colorDims - vec2<i32>(1));
  let depthPx = clamp(
    vec2<i32>(floor(input.position.xy * (depthDimsF / colorDimsF))),
    vec2<i32>(0),
    depthDims - vec2<i32>(1),
  );

  // underwater post-process volume material Exp[110, 111]: unaltered screen UV (0 UV refraction!)
  let rawSceneColor = textureLoad(sceneColorTex, colorPx, 0);
  let deviceZ = loadSceneDeviceZ(depthPx);

  let blendWeight = clamp(params.absorptionAndBlendWeight.w, 0.0, 1.0);
  if (blendWeight <= 1e-5) {
    // Keep static binding references alive for Naga reflection while returning original color
    let _unusedSurface = evaluateWaterSurfaceAtWorldXZ(params.cameraPosAndNearM.xz);
    _ = _unusedSurface.surfaceYM;
    return rawSceneColor;
  }

  let vpMin = params.viewportRectPx.xy;
  let vpSize = select(
    colorDimsF,
    params.viewportRectPx.zw,
    params.viewportRectPx.z > 0.0 && params.viewportRectPx.w > 0.0,
  );
  let screenUv = clamp((input.position.xy - vpMin) / max(vpSize, vec2<f32>(1.0)), vec2<f32>(0.0), vec2<f32>(1.0));
  let ndcXY = vec2<f32>(screenUv.x * 2.0 - 1.0, 1.0 - screenUv.y * 2.0);

  // Camera forward axis & virtual observation plane at fixed nearPlaneM (default 0.10 m)
  let centerNearWS = unprojectNdcToWorld(vec2<f32>(0.0), 1.0);
  let centerMidWS = unprojectNdcToWorld(vec2<f32>(0.0), 0.5);
  let centerFwdVec = centerMidWS - centerNearWS;
  let centerFwdLenSq = dot(centerFwdVec, centerFwdVec);
  let camFwdWS = select(
    vec3<f32>(0.0, 0.0, -1.0),
    centerFwdVec * inverseSqrt(max(centerFwdLenSq, 1e-12)),
    centerFwdLenSq > 1e-12,
  );

  let worldNearH = unprojectNdcToWorldH(ndcXY, 1.0);
  let worldMidH = unprojectNdcToWorldH(ndcXY, 0.5);
  let hwNearWorldPos = perspectiveDivideWorldH(worldNearH);
  let midWorldPos = perspectiveDivideWorldH(worldMidH);
  let cameraPosWS = params.cameraPosAndNearM.xyz;
  let nearPlaneM = max(params.cameraPosAndNearM.w, 1e-3);
  let rayVec = midWorldPos - hwNearWorldPos;
  let rayLenSq = dot(rayVec, rayVec);
  let rayDir = select(
    camFwdWS,
    rayVec * inverseSqrt(max(rayLenSq, 1e-12)),
    rayLenSq > 1e-12,
  );
  let rayCos = max(dot(rayDir, camFwdWS), 1e-4);
  let isPerspective = abs(worldNearH.w - worldMidH.w) > 1e-6;
  let orthoNearAlongFwdM = dot(hwNearWorldPos - cameraPosWS, camFwdWS);
  let nearWorldPos = select(
    hwNearWorldPos + camFwdWS * (nearPlaneM - orthoNearAlongFwdM),
    cameraPosWS + rayDir * (nearPlaneM / rayCos),
    isPerspective,
  );

  // Evaluate exact water surface height at virtual near-plane world XZ
  let surfaceSample = evaluateWaterSurfaceAtWorldXZ(nearWorldPos.xz);
  let waterSurfaceYM = surfaceSample.surfaceYM;

  let bandWidthM = max(params.meniscusParamsM.x, 1e-5);
  let bandOffset = params.meniscusParamsM.y;
  let wetAlphaM = max(params.meniscusParamsM.z, 1e-5);
  let wetRadiusM = max(params.meniscusParamsM.w, 1e-5) * length(camFwdWS.xz);
  let wetHardness = clamp(params.wetHardnessAndBodyIndex.x, 0.0, 0.999);
  let maxDepthM = max(params.fogAmbientColorAndMaxDepthM.w, 1.0);

  let submergedNearM = waterSurfaceYM - nearWorldPos.y;

  // Linear view-plane depth ViewZ (deviceZ == 0 in Reverse-Z means sky / far clear)
  var sceneDistM = maxDepthM;
  if (deviceZ > 1e-7) {
    let hitWorldPos = unprojectNdcToWorld(ndcXY, deviceZ);
    sceneDistM = max(dot(hitWorldPos - cameraPosWS, camFwdWS), 0.0);
  }

  // Trust post-water sceneDepth when deviceZ > 1e-7 outside near-clip surface crossings;
  // apply horizontal-plane exitViewZM fallback only for open-sky pixels (deviceZ <= 1e-7)
  // or when the upward water-surface exit lies at or behind the hardware near clip plane.
  let hwNearViewZM = max(dot(hwNearWorldPos - cameraPosWS, camFwdWS), nearPlaneM);

  var underwaterAlpha = 0.0;
  var inWaterDistM = 0.0;
  if (surfaceSample.valid && submergedNearM >= -wetAlphaM) {
    underwaterAlpha = clamp((submergedNearM + wetAlphaM) / wetAlphaM, 0.0, 1.0);
    var cappedDistM = sceneDistM;
    if (rayDir.y > 1e-4) {
      let exitViewZM = (max(waterSurfaceYM - cameraPosWS.y, 0.0) / rayDir.y) * rayCos;
      if ((deviceZ <= 1e-7) || (exitViewZM <= hwNearViewZM)) {
        cappedDistM = min(cappedDistM, exitViewZM);
      }
    }
    inWaterDistM = clamp(cappedDistM, 0.0, maxDepthM);
  }

  // SchlickPhase(dot(SkyAtmosphereLightDirection0, CameraVectorWS), ScatteringAniso = 0.2)
  let sunDirLenSq = dot(params.sunDirAndAniso.xyz, params.sunDirAndAniso.xyz);
  let sunTowardLightWS = select(
    vec3<f32>(0.0, 1.0, 0.0),
    params.sunDirAndAniso.xyz * inverseSqrt(max(sunDirLenSq, 1e-12)),
    sunDirLenSq > 1e-12,
  );
  let cameraVectorWS = -rayDir;
  let scatteringAniso = clamp(params.sunDirAndAniso.w, -0.99, 0.99);
  let phase = evaluateSchlickPhase(scatteringAniso, dot(sunTowardLightWS, cameraVectorWS));

  // Exact underwater post-process volume material optical equations (V7-P0-02 & S1E §1.3.1):
  //   FogColor = Phase * FogScatterColor + FogAmbientColor
  //   Absorbed = SceneColor * exp(-Dist * Absorption)
  //   OutColor = mix(FogColor, Absorbed, exp(-Dist * Fog))
  let fogScatterColor = params.fogScatterColorAndFogPerM.xyz;
  let fogPerM = max(params.fogScatterColorAndFogPerM.w, 0.0);
  let fogAmbientColor = params.fogAmbientColorAndMaxDepthM.xyz;
  let absorptionPerM = max(params.absorptionAndBlendWeight.xyz, vec3<f32>(0.0));

  // Post-tonemap display domain (POST_PROCESS_MATERIAL_BEFORE_TONEMAP = 0): no preExposure scaling
  let fogColor = phase * fogScatterColor + fogAmbientColor;
  let absorbedScene = rawSceneColor.rgb * exp(-inWaterDistM * absorptionPerM);
  let fogTransmittance = exp(-inWaterDistM * fogPerM);
  let underwaterColor = mix(fogColor, absorbedScene, fogTransmittance);

  // Waterline Meniscus Band (underwater post-process volume material Exp[44, 53, 61, 67, 70, 77]):
  //   BandRamp = saturate((AdjustedViewPos.y - WaterSurfaceY) / BandWidth + BandOffset)
  //   MeniscusColor = lerp(0.5 * BandColor, 2.0 * BandColor, BandRamp) * Phase
  let bandColor = params.bandColorAndOpacity.xyz;
  let bandOpacity = clamp(params.bandColorAndOpacity.w, 0.0, 1.0);
  let bandRamp = clamp((nearWorldPos.y - waterSurfaceYM) / bandWidthM + bandOffset, 0.0, 1.0);
  let meniscusColor = mix(0.5 * bandColor, 2.0 * bandColor, bandRamp) * phase;
  let sphereMask = select(
    0.0,
    clamp(
      (1.0 - abs(submergedNearM) / max(wetRadiusM, 1e-6)) / max(1.0 - wetHardness, 1e-5),
      0.0,
      1.0,
    ),
    wetRadiusM > 1e-6,
  );
  let bandAlpha = select(0.0, clamp(sphereMask * bandOpacity, 0.0, 1.0), surfaceSample.valid);

  let effectiveUnderwaterAlpha = select(0.0, underwaterAlpha, surfaceSample.valid);
  var composited = mix(rawSceneColor.rgb, underwaterColor, effectiveUnderwaterAlpha);
  composited = mix(composited, meniscusColor, bandAlpha);

  let finalRgb = mix(rawSceneColor.rgb, composited, blendWeight);
  return vec4<f32>(sanitizeHdrColor(finalRgb), rawSceneColor.a);
}
