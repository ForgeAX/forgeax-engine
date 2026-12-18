#define_import_path forgeax::single-layer-water
#import forgeax_view::common::{forwardScreenSurface}
#import forgeax_cloud::layer::{viewLinearSampler}

#import forgeax_ssr::forward::{forwardSsrWater}
#import forgeax_pbr::sky_sh_polynomial::{SkyShPolynomial}
#pragma material_slot surface
#pragma material_slot deformation
#import forgeax_material::slot::surface::{evaluate_surface}
#if MATERIAL_WATER_DEFORMATION_AVAILABLE == true
#import forgeax_material::slot::deformation::{deform_water_vertex}
#import forgeax_material::water_deformation_input::{waterDeformationInput, waterVertexFlowMPerSec}
#endif
#import forgeax_material::water_fluid::{waterFluidSample}
#import forgeax_material::water_deformation_input::{waterVertexFlowXZ}
#import forgeax_material::single_layer_water_surface_v1::{SingleLayerWaterSurfaceInput, SingleLayerWaterSurfaceData}
#import forgeax_material::water_waves::{waterMeshTileVertex, waterMeshCoverageContains, waterDynamicBoundsContains, waterBodyData, waterMaterialDrawData, waterMeshWavePhaseAt, waterMeshInstanceTransformIndex}
#import forgeax_view::common::{view, transformNormal, meshReceivesShadows}
#ifdef GPU_DRIVEN_SCENE_INDEX_AVAILABLE
#import forgeax_view::common::{sceneIndexDraw}
#import forgeax_material::parameters::{MATERIAL_SCENE_ROW_VEC4_COUNT}
#else
#import forgeax_view::common::{meshes, instances}
#endif
#import forgeax_pbr::gbuffer::{encodeStandardNormalRoughness, encodeCompactWaterGBuffer, encodeFullWaterGBufferNormal, encodeFullWaterGBufferSpecular, COMPACT_WATER_FLAG_REFLECTIONS, COMPACT_WATER_FLAG_SSR}
#import forgeax_scene_temporal::{encodeSceneVelocity, packSceneTemporalV1, sceneTemporalUv, sceneViewZ}
#import forgeax_clipping::planes::{applyViewClipping}
#import forgeax_shadow::surface::{projectShadowPosition}
#if WATER_SHADOW_PASS == false
#import forgeax_pbr::lighting_directional::{evalDirectionalShadowFactorAtPixel}
#import forgeax_pbr::standard_lighting::{SkylightUniforms, sampleSkylightDiffuse, sampleStandardReflectionRadiance, evaluateStandardDirect}
#import forgeax_pbr::brdf::{standardDielectricF0}
#import forgeax_view::atmosphere::{view_apply_ground_direct_solar}
#import forgeax_view::fog::{view_fog}
#import forgeax_atmosphere::optics::{AtmosphereTransport}
#ifdef CLUSTER_FORWARD_AVAILABLE
#import forgeax_standard::cluster::{sampleStandardAmbientOcclusion}
#endif
#endif

struct WaterVertexInput {
  @location(0) position: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,
#ifdef VERTEX_COLOR_AVAILABLE
  @location(13) color: vec4<f32>,
#endif
};
struct WaterVertexOutput {
  @builtin(position) clip: vec4<f32>,
  @location(0) positionOS: vec3<f32>,
  @location(1) positionWS: vec3<f32>,
  @location(2) normalWS: vec3<f32>,
  @location(3) uv: vec2<f32>,
  @location(4) currentClip: vec4<f32>,
  @location(5) previousClip: vec4<f32>,
  @location(6) coverageXZ: vec2<f32>,
  @location(7) @interpolate(flat) instanceIndex: u32,
  @location(8) @interpolate(flat) materialIndex: u32,
  @location(9) maskAndVertexFlow: vec3<f32>,
  @location(10) @interpolate(flat) bodyIndex: u32,
  @location(11) tangentWS: vec4<f32>,
  @location(12) originalNormalWS: vec3<f32>,
  @location(13) @interpolate(flat) lighting: vec2<u32>,
  @location(14) originalPositionWS: vec3<f32>,
#ifdef VERTEX_COLOR_AVAILABLE
  @location(15) color: vec4<f32>,
#endif
};
#ifdef GPU_DRIVEN_SCENE_INDEX_AVAILABLE
struct WaterSceneMaterialRow { payload: array<vec4<f32>, MATERIAL_SCENE_ROW_VEC4_COUNT> };
@group(1) @binding(46) var<storage, read> sceneMaterials: array<WaterSceneMaterialRow>;
@group(3) @binding(2) var<storage, read> visibleItems: array<vec4<u32>>;
#endif

// User textures precede this region. Cook relocates these exact engine names.
#if WATER_SHADOW_PASS == false
@group(1) @binding(1) var<uniform> mediumSkySh: SkyShPolynomial;
@group(1) @binding(2) var mediumIrradianceSampler: sampler;
@group(1) @binding(3) var mediumPrefilterMap: texture_2d<f32>;
@group(1) @binding(4) var mediumPrefilterSampler: sampler;
@group(1) @binding(5) var mediumBrdfLut: texture_2d<f32>;
@group(1) @binding(6) var<uniform> mediumSkylight: SkylightUniforms;
#ifdef EXTENDED_LIGHTING_AVAILABLE
#if WATER_USE_SSR == true
@group(0) @binding(27) var forwardHiZ: texture_2d<f32>;
@group(0) @binding(28) var forwardSsrColor: texture_2d<f32>;
#endif
#endif
@group(1) @binding(7) var surfaceBackdropSampler: sampler;
@group(1) @binding(8) var surfaceBackdropTexture: texture_2d<f32>;
@group(1) @binding(9) var surfaceRawDepthSampler: sampler;
@group(1) @binding(10) var surfaceRawDepthTexture: texture_2d<f32>;
@group(1) @binding(11) var surfaceNearestLayerSampler: sampler;
@group(1) @binding(12) var surfaceNearestLayerTexture: texture_2d<f32>;
@group(1) @binding(13) var surfaceNearestDepthSampler: sampler;
@group(1) @binding(14) var surfaceNearestDepthTexture: texture_2d<f32>;
#if WATER_DYNAMIC_FOAM_AVAILABLE == true
@group(1) @binding(17) var surfaceFoamSimulationSampler: sampler;
@group(1) @binding(18) var surfaceFoamSimulationTexture: texture_2d<f32>;
@group(1) @binding(19) var surfaceFoamHeightSampler: sampler;
#endif
#endif

fn waterVertex(vertex: WaterVertexInput, index: u32, shadow: bool) -> WaterVertexOutput {
#ifdef GPU_DRIVEN_SCENE_INDEX_AVAILABLE
  let visible = visibleItems[index];
  let draw = sceneIndexDraw(visible.x);
  let currentMatrix = draw.world;
  let previousMatrix = draw.previousWorld;
  let materialIndex = visible.y;
  let lighting = vec2<u32>(draw.lightingChannels, select(0u, 1u, draw.receivesShadows));
#else
  let transformIndex = waterMeshInstanceTransformIndex(index);
  let currentMatrix = meshes[0u].worldFromLocal * instances[transformIndex].localFromInstance;
  let previousMatrix = meshes[0u].previousWorldFromLocal * instances[transformIndex].previousLocalFromInstance;
  let materialIndex = 0u;
#if STORAGE_BUFFER_AVAILABLE == true
  let lighting = vec2<u32>(meshes[0u].surface.z, select(0u, 1u, meshReceivesShadows(meshes[0u].temporal.y)));
#else
  let lighting = vec2<u32>(meshes[0u].surface.z, 1u);
#endif
#endif
  let tile = waterMeshTileVertex(vertex.position, index);
  let current = (currentMatrix * vec4<f32>(tile.position, 1.0)).xyz;
  let previous = (previousMatrix * vec4<f32>(tile.position, 1.0)).xyz;
  let normal = normalize(transformNormal(currentMatrix, vertex.normal));
  var color = vec4<f32>(1.0);
#ifdef VERTEX_COLOR_AVAILABLE
  color = vertex.color;
#endif
  let flow = waterVertexFlowXZ(color, currentMatrix);
  var currentPosition = current;
  var previousPosition = previous;
  var currentNormal = normal;
  var waterMask = 1.0;
  var bodyIndex = tile.bodyIndex;
#if MATERIAL_WATER_DEFORMATION_AVAILABLE == true
  let deformationInput = waterDeformationInput(tile.bodyIndex, tile.waveBodyIndex, current, previous, normal,
    view.cameraPos, tile.waveRelativeXZ, select(0u, 1u, tile.far), waterVertexFlowMPerSec(flow));
  var deformation = deform_water_vertex(deformationInput);
  currentPosition = deformation.currentPositionM;
  previousPosition = deformation.previousPositionM;
  currentNormal = deformation.currentNormalYUp;
  waterMask = deformation.waterMask;
  bodyIndex = deformation.bodyRenderIndex;
#endif
#if WATER_FLUID_SIMULATION == true
  let fluid = waterFluidSample(bodyIndex, currentPosition.xz, 0u);
  let fluidPrevious = waterFluidSample(bodyIndex, previousPosition.xz, 4u);
  let fluidScale = material.fluidDisplacementMultiplier * material.showFluidSimulation;
  currentPosition.y += clamp(fluid.b * fluidScale, -material.maximumFluidDisplacementM, material.maximumFluidDisplacementM);
  previousPosition.y += clamp(fluidPrevious.b * fluidScale, -material.maximumFluidDisplacementM, material.maximumFluidDisplacementM);
#endif
  var output: WaterVertexOutput;
  output.clip = view.worldViewProj * vec4<f32>(currentPosition, 1.0);
  if (shadow) { output.clip = projectShadowPosition(vec4<f32>(currentPosition, 1.0), currentNormal); }
  output.positionOS = vertex.position;
  output.positionWS = currentPosition;
  output.normalWS = currentNormal;
  output.originalNormalWS = normal;
  output.originalPositionWS = current;
  output.uv = vertex.uv;
  output.currentClip = view.temporalCurrentViewProj * vec4<f32>(currentPosition, 1.0);
  output.previousClip = view.temporalPreviousViewProj * vec4<f32>(previousPosition, 1.0);
  output.coverageXZ = tile.coverageXZ;
  output.instanceIndex = index;
  output.materialIndex = materialIndex;
#ifdef VERTEX_COLOR_AVAILABLE
  output.color = color;
#endif
  output.maskAndVertexFlow = vec3<f32>(waterMask, flow);
  output.bodyIndex = bodyIndex;
  output.tangentWS = vec4<f32>(normalize((currentMatrix * vec4<f32>(vertex.tangent.xyz, 0.0)).xyz), vertex.tangent.w);
  output.lighting = lighting;
  return output;
}
@vertex fn vs_main(vertex: WaterVertexInput, @builtin(instance_index) index: u32) -> WaterVertexOutput {
  return waterVertex(vertex, index, false);
}
@vertex fn vs_scene_index(vertex: WaterVertexInput, @builtin(instance_index) index: u32) -> WaterVertexOutput {
  return waterVertex(vertex, index, false);
}
@vertex fn vs_water_shadow(vertex: WaterVertexInput, @builtin(instance_index) index: u32) -> WaterVertexOutput {
  return waterVertex(vertex, index, true);
}

fn waterSurfaceInput(input: WaterVertexOutput, frontFacing: bool) -> SingleLayerWaterSurfaceInput {
  var surface: SingleLayerWaterSurfaceInput;
  surface.positionOS = input.positionOS;
  surface.positionWS = input.positionWS;
  surface.geometricNormalWS = input.normalWS;
  surface.tangentWS = input.tangentWS;
  surface.viewDirectionWS = view.cameraPos - input.positionWS;
  surface.uv0 = input.uv;
  surface.uv1 = vec2<f32>(0.0); surface.uv2 = vec2<f32>(0.0); surface.uv3 = vec2<f32>(0.0);
  surface.uv4 = vec2<f32>(0.0); surface.uv5 = vec2<f32>(0.0); surface.uv6 = vec2<f32>(0.0); surface.uv7 = vec2<f32>(0.0);
  surface.vertexColor = vec4<f32>(1.0);
#ifdef VERTEX_COLOR_AVAILABLE
  surface.vertexColor = input.color;
#endif
  surface.vertexFlowXZ = input.maskAndVertexFlow.yz;
  surface.frontFacing = frontFacing;
  surface.frameTime = waterBodyData[input.bodyIndex].timeAndMask.x;
  surface.instanceIndex = input.instanceIndex;
  surface.eventRangeStart = 0u; surface.eventRangeCount = 0u;
  surface.pixelDepthM = max(0.0, -sceneViewZ(input.currentClip, view.temporalProjection));
  surface.originalNormalWS = input.originalNormalWS;
  surface.originalPositionWS = input.originalPositionWS;
  surface.wavePhaseXZ = waterMeshWavePhaseAt(input.instanceIndex, input.coverageXZ, input.originalPositionWS.xz);
#if WATER_SHADOW_PASS == false
  let sceneSize = vec2<f32>(textureDimensions(surfaceRawDepthTexture));
  let sceneUv = input.clip.xy / sceneSize;
  let sceneRawDepth = textureLoad(surfaceRawDepthTexture, vec2<i32>(input.clip.xy), 0).r;
  surface.sceneDepthWithoutWaterM = select(view.temporalProjection.y,
    waterViewDepth(sceneUv, sceneRawDepth), sceneRawDepth > 0.0);
#else
  surface.sceneDepthWithoutWaterM = surface.pixelDepthM;
#endif
  return surface;
}
fn waterCoverage(input: WaterVertexOutput, surface: SingleLayerWaterSurfaceData) -> bool {
  applyViewClipping(input.positionWS, false);
  return waterDynamicBoundsContains(input.bodyIndex, input.positionWS)
    && !(input.maskAndVertexFlow.x <= 0.0) && !(surface.coverage <= 0.0)
    && waterMeshCoverageContains(input.instanceIndex, input.coverageXZ);
}

struct WaterPrepassOutput {
  @location(0) normalRoughness: u32,
  @location(1) coverage: vec4<f32>,
  @location(2) temporal: vec4<f32>,
};
fn waterShadingReactivity(input: SingleLayerWaterSurfaceInput, surface: SingleLayerWaterSurfaceData,
  previousTime: f32) -> f32 {
  // Normal-only animation changes reflected radiance without moving geometry.
  // Reuse the Surface and accepted Body clocks instead of inventing velocity.
  var previousInput = input;
  previousInput.frameTime = previousTime;
  let previousNormal = evaluate_surface(previousInput).normalWS;
  let reactive = clamp(length(surface.normalWS - previousNormal) * 64.0, 0.0, 1.0);
  return select(reactive, 0.0, input.frameTime == previousTime);
}
@fragment fn fs_water_prepass(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterPrepassOutput {
  let surfaceInput = waterSurfaceInput(input, frontFacing);
  let surface = evaluate_surface(surfaceInput);
  let reactivity = waterShadingReactivity(surfaceInput, surface, waterBodyData[input.bodyIndex].timeAndMask.y);
  if (!waterCoverage(input, surface)) { discard; }
  let normal = select(-surface.normalWS, surface.normalWS, frontFacing);
  let coverage = clamp(surface.coverage * input.maskAndVertexFlow.x, 0.0, 1.0);
  var ssrCoverage = 0.0;
#if WATER_USE_REFLECTIONS == true
#if WATER_USE_SSR == true
  ssrCoverage = coverage;
#endif
#endif
  return WaterPrepassOutput(encodeStandardNormalRoughness(normal, surface.roughness),
    vec4<f32>(ssrCoverage, 0.0, 0.0, coverage),
    packSceneTemporalV1(input.currentClip, input.previousClip, view.temporalProjection, reactivity));
}
struct WaterVisibilityOutput {
  @location(0) coverage: vec4<f32>,
  @location(1) temporal: vec4<f32>,
};
fn waterVisibility(input: WaterVertexOutput, frontFacing: bool) -> vec4<f32> {
  let surface = evaluate_surface(waterSurfaceInput(input, frontFacing));
  // A negative alpha signals rejection without changing depth or color.
  let coverage = clamp(surface.coverage * input.maskAndVertexFlow.x, 0.0, 1.0);
  return vec4<f32>(0.0, 0.0, 0.0, select(-1.0, coverage, waterCoverage(input, surface)));
}
fn waterPackedVelocity(input: WaterVertexOutput) -> u32 {
  return encodeSceneVelocity(sceneTemporalUv(input.currentClip) - sceneTemporalUv(input.previousClip));
}
@fragment fn fs_water_coverage(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4<f32> {
  let coverage = waterVisibility(input, frontFacing);
  if (coverage.a < 0.0) { discard; }
  return coverage;
}
struct WaterDepthVelocityOutput {
  @location(0) coverage: vec4<f32>,
  @location(1) velocity: u32,
};
@fragment fn fs_water_depth_velocity(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterDepthVelocityOutput {
  let coverage = waterVisibility(input, frontFacing);
  if (coverage.a < 0.0) { discard; }
  return WaterDepthVelocityOutput(coverage, waterPackedVelocity(input));
}
@fragment fn fs_water_visibility(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterVisibilityOutput {
  let coverage = waterVisibility(input, frontFacing);
  if (coverage.a < 0.0) { discard; }
  return WaterVisibilityOutput(coverage,
    packSceneTemporalV1(input.currentClip, input.previousClip, view.temporalProjection, 0.0));
}
@fragment fn fs_water_velocity(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4<f32> {
  let surfaceInput = waterSurfaceInput(input, frontFacing);
  let surface = evaluate_surface(surfaceInput);
  let reactivity = waterShadingReactivity(surfaceInput, surface, waterBodyData[input.bodyIndex].timeAndMask.y);
  if (!waterCoverage(input, surface)) { discard; }
  return packSceneTemporalV1(input.currentClip, input.previousClip, view.temporalProjection, reactivity);
}
@fragment fn fs_water_shadow(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) {
  let surfaceInput = waterSurfaceInput(input, frontFacing);
  let surface = evaluate_surface(surfaceInput);
  if (!waterCoverage(input, surface)) { discard; }
}

#if WATER_SHADOW_PASS == false
fn waterWorld(uv: vec2<f32>, rawDepth: f32) -> vec3<f32> {
  let h = view.inverseViewProj * vec4<f32>(uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0), rawDepth, 1.0);
  return h.xyz / h.w;
}
fn waterViewDepth(uv: vec2<f32>, rawDepth: f32) -> f32 {
  let world = waterWorld(uv, rawDepth);
  return -sceneViewZ(view.worldViewProj * vec4<f32>(world, 1.0), view.temporalProjection);
}
struct WaterSceneSample {
  color: vec3<f32>,
  rawDepth: f32,
  uv: vec2<f32>,
};

fn waterSceneSample(pixelPosition: vec2<f32>) -> WaterSceneSample {
  let sizeF = vec2<f32>(max(textureDimensions(surfaceBackdropTexture), vec2<u32>(1u)));
  return waterSceneSampleInRect(pixelPosition, vec2<f32>(0.0), sizeF);
}

fn waterSceneSampleInRect(
  pixelPosition: vec2<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
) -> WaterSceneSample {
  let colorSize = max(vec2<i32>(textureDimensions(surfaceBackdropTexture)), vec2<i32>(1));
  let depthSize = max(vec2<i32>(textureDimensions(surfaceRawDepthTexture)), vec2<i32>(1));
  let colorSizeF = vec2<f32>(colorSize);
  let depthSizeF = vec2<f32>(depthSize);
  let rect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, colorSizeF);
  let clampedPos = waterClampSubViewportRectPos(pixelPosition, rect.xy, rect.zw, colorSizeF);
  let minColorPx = vec2<i32>(floor(rect.xy));
  let maxColorPx = max(minColorPx, vec2<i32>(floor(rect.zw)) - vec2<i32>(1));
  let colorPixel = clamp(vec2<i32>(floor(clampedPos)), minColorPx, maxColorPx);
  let depthScale = depthSizeF / colorSizeF;
  let depthRect = waterNormalizeSubViewportRectPx(rect.xy * depthScale, rect.zw * depthScale, depthSizeF);
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let depthPixel = clamp(vec2<i32>(floor(clampedPos * depthScale)), minDepthPx, maxDepthPx);
  let activeSpan = max(rect.zw - rect.xy, vec2<f32>(1.0));
  let uv = clamp((vec2<f32>(colorPixel) + vec2<f32>(0.5) - rect.xy) / activeSpan, vec2<f32>(0.0), vec2<f32>(1.0));
  return WaterSceneSample(
    textureLoad(surfaceBackdropTexture, colorPixel, 0).rgb,
    textureLoad(surfaceRawDepthTexture, depthPixel, 0).r,
    uv,
  );
}

// UE 5.8 SingleLayerWaterCommon.ush:47-61 GetSingleLayerWaterRefractionUVMinMax (PixelSafeGuardBand = 0.55)
// & SampleSceneDepthWithoutWaterBilateral: clamp refracted color & depth taps strictly inside the active
// sub-viewport / DRS rectangle [uvMin + 0.55 * invTexSize, uvMax - 0.55 * invTexSize] so distorted UVs
// never bleed into unrendered texels outside the active viewport.
fn waterClampSubViewportPos(pixelPos: vec2<f32>, sizeF: vec2<f32>) -> vec2<f32> {
  return waterClampSubViewportRectPos(pixelPos, vec2<f32>(0.0), sizeF, sizeF);
}

fn waterNormalizeSubViewportRectPx(
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  sizeF: vec2<f32>,
) -> vec4<f32> {
  let safeSize = max(sizeF, vec2<f32>(1.0));
  let validRect = rectMaxPx.x > rectMinPx.x + 1e-4 && rectMaxPx.y > rectMinPx.y + 1e-4;
  let minPx = select(vec2<f32>(0.0), clamp(floor(rectMinPx), vec2<f32>(0.0), safeSize - vec2<f32>(1.0)), validRect);
  let maxPx = select(safeSize, clamp(floor(rectMaxPx), minPx + vec2<f32>(1.0), safeSize), validRect);
  return vec4<f32>(minPx, maxPx);
}

fn waterRefractionSafeRectPx(
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  sizeF: vec2<f32>,
) -> vec4<f32> {
  let rect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, sizeF);
  let midPx = 0.5 * (rect.xy + rect.zw);
  let safeMin = min(rect.xy + vec2<f32>(0.55), midPx);
  let safeMax = max(safeMin, rect.zw - vec2<f32>(0.55));
  return vec4<f32>(safeMin, safeMax);
}

fn waterRefractionSafeUvMinMax(
  uvMin: vec2<f32>,
  uvMax: vec2<f32>,
  invTexSize: vec2<f32>,
) -> vec4<f32> {
  let lo = clamp(uvMin, vec2<f32>(0.0), vec2<f32>(1.0));
  let hi = clamp(uvMax, lo, vec2<f32>(1.0));
  let midUv = 0.5 * (lo + hi);
  let guardUv = vec2<f32>(0.55) * max(invTexSize, vec2<f32>(0.0));
  let safeMin = min(lo + guardUv, midUv);
  let safeMax = max(safeMin, hi - guardUv);
  return vec4<f32>(safeMin, safeMax);
}

fn waterClampRefractionUv(
  uv: vec2<f32>,
  uvMin: vec2<f32>,
  uvMax: vec2<f32>,
  invTexSize: vec2<f32>,
) -> vec2<f32> {
  let bounds = waterRefractionSafeUvMinMax(uvMin, uvMax, invTexSize);
  return clamp(uv, bounds.xy, bounds.zw);
}

fn waterClampSubViewportRectPos(
  pixelPos: vec2<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
  sizeF: vec2<f32>,
) -> vec2<f32> {
  let bounds = waterRefractionSafeRectPx(rectMinPx, rectMaxPx, sizeF);
  return clamp(pixelPos, bounds.xy, bounds.zw);
}

fn waterBilateralTapValid(
  tapDepth: f32,
  tapPosition: vec2<f32>,
  waterPosition: vec3<f32>,
  waterDepthGradient: vec2<f32>,
  slopeTolerance: f32,
) -> bool {
  let projectedWaterDepth = waterPosition.z + dot(waterDepthGradient, tapPosition - waterPosition.xy);
  return tapDepth > 0.0 && tapDepth < min(projectedWaterDepth + slopeTolerance, 1.0);
}

fn waterRefractedSceneSample(
  original: WaterSceneSample,
  waterPosition: vec3<f32>,
  waterDepthGradient: vec2<f32>,
  offset: vec2<f32>,
) -> WaterSceneSample {
  let sizeF = vec2<f32>(max(textureDimensions(surfaceBackdropTexture), vec2<u32>(1u)));
  return waterRefractedSceneSampleInRect(original, waterPosition, waterDepthGradient, offset, vec2<f32>(0.0), sizeF);
}

fn waterRefractedSceneSampleInRect(
  original: WaterSceneSample,
  waterPosition: vec3<f32>,
  waterDepthGradient: vec2<f32>,
  offset: vec2<f32>,
  rectMinPx: vec2<f32>,
  rectMaxPx: vec2<f32>,
) -> WaterSceneSample {
  if (!(original.rawDepth > 0.0 && original.rawDepth < waterPosition.z) ||
      all(abs(offset) <= vec2<f32>(1e-5))) {
    return original;
  }
  let colorSize = max(vec2<i32>(textureDimensions(surfaceBackdropTexture)), vec2<i32>(1));
  let depthSize = max(vec2<i32>(textureDimensions(surfaceRawDepthTexture)), vec2<i32>(1));
  let colorSizeF = vec2<f32>(colorSize);
  let depthSizeF = vec2<f32>(depthSize);
  let rect = waterNormalizeSubViewportRectPx(rectMinPx, rectMaxPx, colorSizeF);
  let minColorPx = vec2<i32>(floor(rect.xy));
  let maxColorPx = max(minColorPx, vec2<i32>(floor(rect.zw)) - vec2<i32>(1));
  let depthScale = depthSizeF / colorSizeF;
  let depthRect = waterNormalizeSubViewportRectPx(rect.xy * depthScale, rect.zw * depthScale, depthSizeF);
  let minDepthPx = vec2<i32>(floor(depthRect.xy));
  let maxDepthPx = max(minDepthPx, vec2<i32>(floor(depthRect.zw)) - vec2<i32>(1));
  let displacedPosition = waterClampSubViewportRectPos(waterPosition.xy + offset, rect.xy, rect.zw, colorSizeF);
  let position = displacedPosition - vec2<f32>(0.5);
  let first = vec2<i32>(floor(position));
  let fraction = fract(position);
  let slopeTolerance = max(abs(waterDepthGradient.x), abs(waterDepthGradient.y));
  var colorSum = vec3<f32>(0.0);
  var depthSum = 0.0;
  var uvSum = vec2<f32>(0.0);
  var weightSum = 0.0;
  for (var y = 0; y < 2; y++) {
    for (var x = 0; x < 2; x++) {
      let bilinearWeight = select(1.0 - fraction.x, fraction.x, x == 1) *
        select(1.0 - fraction.y, fraction.y, y == 1);
      if (bilinearWeight <= 0.0) { continue; }
      let colorPixel = clamp(first + vec2<i32>(x, y), minColorPx, maxColorPx);
      let tapPosition = vec2<f32>(colorPixel) + vec2<f32>(0.5);
      let depthTapPos = waterClampSubViewportRectPos(tapPosition * depthScale, depthRect.xy, depthRect.zw, depthSizeF);
      let depthPixel = clamp(vec2<i32>(floor(depthTapPos)), minDepthPx, maxDepthPx);
      let tapDepth = textureLoad(surfaceRawDepthTexture, depthPixel, 0).r;
      if (waterBilateralTapValid(tapDepth, tapPosition, waterPosition, waterDepthGradient, slopeTolerance)) {
        weightSum += bilinearWeight;
        depthSum += tapDepth * bilinearWeight;
        colorSum += textureLoad(surfaceBackdropTexture, colorPixel, 0).rgb * bilinearWeight;
        uvSum += tapPosition * bilinearWeight;
      }
    }
  }
  if (weightSum <= 1e-5) {
    return original;
  }
  let invWeight = 1.0 / weightSum;
  let activeSpan = max(rect.zw - rect.xy, vec2<f32>(1.0));
  let viewportUv = clamp((uvSum * invWeight - rect.xy) / activeSpan, vec2<f32>(0.0), vec2<f32>(1.0));
  return WaterSceneSample(colorSum * invWeight, depthSum * invWeight, viewportUv);
}
fn waterEnvBrdf(normal: vec3<f32>, toCamera: vec3<f32>, ior: f32, roughness: f32) -> f32 {
  let f = (ior - 1.0) / (ior + 1.0);
  let f0 = f * f;
  let lut = textureSampleLevel(mediumBrdfLut, mediumPrefilterSampler, vec2<f32>(max(dot(normal, toCamera), 0.0), roughness), 0.0).rg;
  return clamp(f0 * lut.x + clamp(50.0 * f0, 0.0, 1.0) * lut.y, 0.0, 1.0);
}
struct WaterColorOutput {
  @location(0) color: vec4<f32>,
  @location(1) captureSky: vec4<f32>,
  @location(2) reflectionWeight: vec4<f32>,
};
fn waterAerialColor(
  color: vec3<f32>, carried: vec3<f32>, throughput: vec3<f32>, air: AtmosphereTransport,
) -> vec3<f32> {
  // The opaque backdrop already includes its own camera-to-surface atmospheric transport.
  let opacity = vec3<f32>(1.0) - clamp(throughput, vec3<f32>(0.0), vec3<f32>(1.0));
  return (color - carried) * air.transmittance + carried + opacity * air.luminance;
}
fn waterColor(
  input: WaterVertexOutput, surface: SingleLayerWaterSurfaceData, frontFacing: bool, applyAerial: bool,
) -> WaterColorOutput {
  let surfaceDepthM = -sceneViewZ(input.currentClip, view.temporalProjection);
  let backdropExtent = vec2<f32>(max(textureDimensions(surfaceBackdropTexture), vec2<u32>(1u)));
  let activeViewExtent = select(
    backdropExtent,
    min(backdropExtent, vec2<f32>(view.viewportWidth, view.viewportHeight)),
    view.viewportWidth > 0.0 && view.viewportHeight > 0.0,
  );
  let original = waterSceneSampleInRect(input.clip.xy, vec2<f32>(0.0), activeViewExtent);
  let normal = normalize(select(-surface.normalWS, surface.normalWS, frontFacing));
  let toCamera = normalize(view.cameraPos - input.positionWS);
  let roughness = clamp(surface.roughness, 0.0, 1.0);
  let ior = max(surface.physicalIor, 1.0);
  var behind = original;
#if WATER_USE_REFRACTION == true
  // The unjittered rows contain projection scale times the camera basis.
  let rightRow = vec3<f32>(view.temporalCurrentViewProj[0].x, view.temporalCurrentViewProj[1].x, view.temporalCurrentViewProj[2].x);
  let upRow = vec3<f32>(view.temporalCurrentViewProj[0].y, view.temporalCurrentViewProj[1].y, view.temporalCurrentViewProj[2].y);
  let projectionScale = vec2<f32>(length(rightRow), length(upRow));
  let originalNormal = normalize(input.originalNormalWS);
  let normalDelta = originalNormal - normal;
  // Preserve the authored offset at the stock water IOR and fade near index matching.
  let interfaceStrength = clamp((ior - 1.0) / (1.31 - 1.0), 0.0, 1.0);
  let viewportOffset = vec2<f32>(dot(normalDelta, normalize(rightRow)), dot(normalDelta, normalize(upRow)))
    * (surface.refractionPixelNormalStrength - 1.0) * interfaceStrength;
  // Offset in backdrop texels. Use its extent so render scale and jitter
  // affect the water fragment and the depth sample on the same lattice.
  let backdropSize = vec2<f32>(textureDimensions(surfaceRawDepthTexture));
  let bufferOffset = viewportOffset * vec2<f32>(view.viewportWidth, view.viewportHeight)
    * vec2<f32>(0.00023, -0.00023) * projectionScale * backdropSize;
  let originalDepthM = waterViewDepth(original.uv, original.rawDepth);
  let thicknessM = originalDepthM - surfaceDepthM;
  let biasRangeM = clamp(abs(surface.refractionDepthBias) * 0.005, 0.0, 0.50);
  let biasFade = clamp(thicknessM / max(0.01, biasRangeM) - surface.refractionDepthBias, 0.0, 1.0);
  let shallowFade = clamp(thicknessM / 0.30, 0.0, 1.0);
  let waterDepthGradient = vec2<f32>(dpdxFine(input.clip.z), dpdyFine(input.clip.z));
  let offset = 4.0 * bufferOffset * biasFade * shallowFade;
  behind = waterRefractedSceneSampleInRect(original, input.clip.xyz, waterDepthGradient, offset, vec2<f32>(0.0), activeViewExtent);
#endif
  let behindWorld = waterWorld(behind.uv, behind.rawDepth);
  let behindDepthM = -sceneViewZ(view.worldViewProj * vec4<f32>(behindWorld, 1.0), view.temporalProjection);
  // Full-quality SLW BasePass integrates behind the surface on both faces.
  let distanceM = clamp(max(0.0, behindDepthM - surfaceDepthM),
    0.0, max(surface.maxDistanceMeters, 0.0));
  let sigmaS = max(surface.scattering, vec3<f32>(0.0));
  let sigmaT = max(surface.absorption, vec3<f32>(0.0)) + sigmaS;
  let transmittance = exp(-sigmaT * distanceM);
  let integral = clamp(sigmaS * (vec3<f32>(1.0) - transmittance) / max(sigmaT, vec3<f32>(0.001)), vec3<f32>(0.0), vec3<f32>(1.0));
  let g = clamp(surface.phaseG, -1.0, 1.0);
  let k = 1.55 * g - 0.55 * g * g * g;
  let refracted = refract(-toCamera, normal, 1.0 / max(ior, 1e-5));
  let cosine = dot(normalize(-view.lightDir), refracted);
  let phaseDenominator = 1.0 + k * cosine;
  let phase = select(0.0, (1.0 - k * k) / (12.5663706144 * max(phaseDenominator * phaseDenominator, 1e-8)), dot(refracted, refracted) > 0.0);
  let skyDiffuse = sampleSkylightDiffuse(mediumSkylight, normal, mediumSkySh)
    + mediumSkylight.ambientIrradiance.xyz * 0.3183098861837907;
  // Diffuse indirect E/pi combines with the isotropic 1/(4*pi) phase as one quarter.
  let ambient = skyDiffuse * 0.25;
  var shadow = 1.0;
  if (input.lighting.y != 0u) {
    shadow = evalDirectionalShadowFactorAtPixel(normal, input.positionWS, -surfaceDepthM, 0u, input.clip.xy);
  }
  let volumeSun = view_apply_ground_direct_solar(view, view.lightColor * shadow * phase, input.positionWS);
  let scattered = integral * (ambient + volumeSun);
  let envBrdf = waterEnvBrdf(normal, toCamera, ior, roughness);
  let colorScale = mix(vec3<f32>(1.0), max(surface.colorScaleBehindWater, vec3<f32>(0.0)), clamp(distanceM * 2.0, 0.0, 1.0));
  let lightDistanceM = max(0.0, input.positionWS.y - behindWorld.y);
  let lightTransmittance = exp(-sigmaT * lightDistanceM);
  let transmission = transmittance * lightTransmittance * behind.color * colorScale;
  let volume = scattered * (1.0 - envBrdf) + transmission;
  let baseMaterialCoverageOverWater = clamp(surface.opacity, 0.0, 1.0);
  let waterVisibility = 1.0 - baseMaterialCoverageOverWater;
  // Opacity weights surface diffuse; specular retains its own F0.
  let direct = evaluateStandardDirect(input.positionWS, input.currentClip.xyz / input.currentClip.w,
    -surfaceDepthM, input.clip.xy, normal, toCamera,
    max(surface.baseColor, vec3<f32>(0.0)) * baseMaterialCoverageOverWater, vec3<f32>(0.0),
    0.0, max(roughness * roughness, 0.0001), vec3<f32>(standardDielectricF0(ior)), shadow,
    input.lighting.y != 0u, input.lighting.x, false,
#ifdef DIRECT_DFG_LUT_AVAILABLE
    mediumBrdfLut, mediumPrefilterSampler,
#endif
  );
  var surfaceVisibility = 1.0;
#ifdef CLUSTER_FORWARD_AVAILABLE
  surfaceVisibility = sampleStandardAmbientOcclusion(input.positionWS, view.worldViewProj, forwardScreenSurface, viewLinearSampler);
#endif
  let surfaceDiffuse = skyDiffuse * surfaceVisibility * max(surface.baseColor, vec3<f32>(0.0)) * baseMaterialCoverageOverWater;
  let basePassColor = direct.radiance + surfaceDiffuse + volume * waterVisibility + surface.emissive;
  var captureSky = vec3<f32>(0.0);
  var reflectionWeight = 0.0;
#if WATER_USE_REFLECTIONS == true
  // Legacy SLW keeps its dominant direction unnormalized before probe projection.
  let r2 = roughness * roughness;
  let reflectionDirection = mix(normal, reflect(-toCamera, normal), (1.0 - r2) * (sqrt(1.0 - r2) + r2));
  captureSky = sampleStandardReflectionRadiance(mediumSkylight, input.positionWS, reflectionDirection, roughness,
    mediumPrefilterMap, mediumPrefilterSampler);
  let shoreFade = clamp(max(0.0, behindDepthM - surfaceDepthM) * 2.0, 0.0, 1.0);
  reflectionWeight = envBrdf * shoreFade;
#endif
  let coverage = clamp(surface.coverage * input.maskAndVertexFlow.x, 0.0, 1.0);
  var color = basePassColor;
  if (applyAerial && frontFacing) {
    let fog = view_fog(view, input.positionWS);
    let air = AtmosphereTransport(fog.inscatter, fog.transmittance);
    let throughput = transmittance * lightTransmittance * colorScale * waterVisibility;
    color = waterAerialColor(basePassColor, transmission * waterVisibility, throughput, air);
  }
  return WaterColorOutput(vec4<f32>(max(color, vec3<f32>(0.0)), coverage), vec4<f32>(captureSky, coverage), vec4<f32>(reflectionWeight, roughness, 0.0, coverage));
}
fn waterDeferredFlags() -> u32 {
  var flags = 0u;
#if WATER_USE_REFLECTIONS == true
  flags |= COMPACT_WATER_FLAG_REFLECTIONS;
#if WATER_USE_SSR == true
  flags |= COMPACT_WATER_FLAG_SSR;
#endif
#endif
  return flags;
}
struct WaterDeferredCompactOutput {
  @location(0) color: vec4<f32>,
  @location(1) gbufferA: u32,
  @location(2) gbufferB: u32,
};
struct WaterDeferredCompactVelocityOutput {
  @location(0) color: vec4<f32>,
  @location(1) gbufferA: u32,
  @location(2) gbufferB: u32,
  @location(3) velocity: u32,
};
struct WaterDeferredCompactTemporalOutput {
  @location(0) color: vec4<f32>,
  @location(1) gbufferA: u32,
  @location(2) gbufferB: u32,
  @location(3) temporal: vec4<f32>,
};
struct WaterDeferredFullOutput {
  @location(0) color: vec4<f32>,
  @location(1) gbufferA: vec2<u32>,
  @location(2) gbufferB: u32,
};
struct WaterDeferredFullVelocityOutput {
  @location(0) color: vec4<f32>,
  @location(1) gbufferA: vec2<u32>,
  @location(2) gbufferB: u32,
  @location(3) velocity: u32,
};
struct WaterDeferredFullTemporalOutput {
  @location(0) color: vec4<f32>,
  @location(1) gbufferA: vec2<u32>,
  @location(2) gbufferB: u32,
  @location(3) temporal: vec4<f32>,
};
@fragment fn fs_water_deferred_compact(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterDeferredCompactOutput {
  let surface = evaluate_surface(waterSurfaceInput(input, frontFacing));
  let lit = waterColor(input, surface, frontFacing, true);
  if (!waterCoverage(input, surface)) { discard; }
  let normal = normalize(select(-surface.normalWS, surface.normalWS, frontFacing));
  let gb = encodeCompactWaterGBuffer(normal, lit.color.a, standardDielectricF0(max(surface.physicalIor, 1.0)), clamp(surface.roughness, 0.0, 1.0), waterDeferredFlags());
  return WaterDeferredCompactOutput(lit.color, gb.x, gb.y);
}
@fragment fn fs_water_deferred_compact_velocity(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterDeferredCompactVelocityOutput {
  let surface = evaluate_surface(waterSurfaceInput(input, frontFacing));
  let lit = waterColor(input, surface, frontFacing, true);
  if (!waterCoverage(input, surface)) { discard; }
  let normal = normalize(select(-surface.normalWS, surface.normalWS, frontFacing));
  let gb = encodeCompactWaterGBuffer(normal, lit.color.a, standardDielectricF0(max(surface.physicalIor, 1.0)), clamp(surface.roughness, 0.0, 1.0), waterDeferredFlags());
  return WaterDeferredCompactVelocityOutput(lit.color, gb.x, gb.y, waterPackedVelocity(input));
}
@fragment fn fs_water_deferred_compact_temporal(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterDeferredCompactTemporalOutput {
  let surfaceInput = waterSurfaceInput(input, frontFacing);
  let surface = evaluate_surface(surfaceInput);
  let reactivity = waterShadingReactivity(surfaceInput, surface, waterBodyData[input.bodyIndex].timeAndMask.y);
  let lit = waterColor(input, surface, frontFacing, true);
  if (!waterCoverage(input, surface)) { discard; }
  let normal = normalize(select(-surface.normalWS, surface.normalWS, frontFacing));
  let gb = encodeCompactWaterGBuffer(normal, lit.color.a, standardDielectricF0(max(surface.physicalIor, 1.0)), clamp(surface.roughness, 0.0, 1.0), waterDeferredFlags());
  return WaterDeferredCompactTemporalOutput(lit.color, gb.x, gb.y,
    packSceneTemporalV1(input.currentClip, input.previousClip, view.temporalProjection, reactivity));
}
@fragment fn fs_water_deferred_full(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterDeferredFullOutput {
  let surface = evaluate_surface(waterSurfaceInput(input, frontFacing));
  let lit = waterColor(input, surface, frontFacing, true);
  if (!waterCoverage(input, surface)) { discard; }
  let normal = normalize(select(-surface.normalWS, surface.normalWS, frontFacing));
  let gbA = encodeFullWaterGBufferNormal(normal, clamp(surface.roughness, 0.0, 1.0), lit.color.a, waterDeferredFlags());
  let gbB = encodeFullWaterGBufferSpecular(standardDielectricF0(max(surface.physicalIor, 1.0)), lit.color.a);
  return WaterDeferredFullOutput(lit.color, gbA, gbB);
}
@fragment fn fs_water_deferred_full_velocity(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterDeferredFullVelocityOutput {
  let surface = evaluate_surface(waterSurfaceInput(input, frontFacing));
  let lit = waterColor(input, surface, frontFacing, true);
  if (!waterCoverage(input, surface)) { discard; }
  let normal = normalize(select(-surface.normalWS, surface.normalWS, frontFacing));
  let gbA = encodeFullWaterGBufferNormal(normal, clamp(surface.roughness, 0.0, 1.0), lit.color.a, waterDeferredFlags());
  let gbB = encodeFullWaterGBufferSpecular(standardDielectricF0(max(surface.physicalIor, 1.0)), lit.color.a);
  return WaterDeferredFullVelocityOutput(lit.color, gbA, gbB, waterPackedVelocity(input));
}
@fragment fn fs_water_deferred_full_temporal(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterDeferredFullTemporalOutput {
  let surfaceInput = waterSurfaceInput(input, frontFacing);
  let surface = evaluate_surface(surfaceInput);
  let reactivity = waterShadingReactivity(surfaceInput, surface, waterBodyData[input.bodyIndex].timeAndMask.y);
  let lit = waterColor(input, surface, frontFacing, true);
  if (!waterCoverage(input, surface)) { discard; }
  let normal = normalize(select(-surface.normalWS, surface.normalWS, frontFacing));
  let gbA = encodeFullWaterGBufferNormal(normal, clamp(surface.roughness, 0.0, 1.0), lit.color.a, waterDeferredFlags());
  let gbB = encodeFullWaterGBufferSpecular(standardDielectricF0(max(surface.physicalIor, 1.0)), lit.color.a);
  return WaterDeferredFullTemporalOutput(lit.color, gbA, gbB,
    packSceneTemporalV1(input.currentClip, input.previousClip, view.temporalProjection, reactivity));
}
fn waterColorVisible(input: WaterVertexOutput, surface: SingleLayerWaterSurfaceData) -> bool {
  if (!waterCoverage(input, surface)) { return false; }
  let nearest = textureLoad(surfaceNearestDepthTexture, vec2<i32>(input.clip.xy), 0).r;
  return !(input.clip.z + 1e-7 < nearest);
}
@fragment fn fs_water_color(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterColorOutput {
  let surface = evaluate_surface(waterSurfaceInput(input, frontFacing));
  if (!waterColorVisible(input, surface)) { discard; }
  return waterColor(input, surface, frontFacing, false);
}
fn waterForwardColor(input: WaterVertexOutput, surface: SingleLayerWaterSurfaceData, frontFacing: bool) -> vec4<f32> {
  let lit = waterColor(input, surface, frontFacing, false);
  var reflected = lit.captureSky.rgb;
#if WATER_USE_REFLECTIONS == true
#ifdef EXTENDED_LIGHTING_AVAILABLE
#if WATER_USE_SSR == true
  let normal = normalize(select(-surface.normalWS, surface.normalWS, frontFacing));
  let toCamera = normalize(view.cameraPos - input.positionWS);
  let screenReflection = forwardSsrWater(forwardHiZ, forwardSsrColor, view,
    input.positionWS, normal, toCamera, clamp(surface.roughness, 0.0, 1.0));
  reflected = screenReflection.rgb + reflected * (1.0 - screenReflection.a);
#endif
#endif
#endif
  return vec4<f32>(lit.color.rgb + reflected * lit.reflectionWeight.r, lit.color.a);
}
@fragment fn fs_water_forward_color(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4<f32> {
  let surface = evaluate_surface(waterSurfaceInput(input, frontFacing));
  if (!waterCoverage(input, surface)) { discard; }
  return waterForwardColor(input, surface, frontFacing);
}
struct WaterForwardTemporalOutput {
  @location(0) color: vec4<f32>,
  @location(1) temporal: vec4<f32>,
};
@fragment fn fs_water_forward_color_temporal(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterForwardTemporalOutput {
  let surface = evaluate_surface(waterSurfaceInput(input, frontFacing));
  if (!waterCoverage(input, surface)) { discard; }
  return WaterForwardTemporalOutput(waterForwardColor(input, surface, frontFacing),
    packSceneTemporalV1(input.currentClip, input.previousClip, view.temporalProjection, 0.0));
}
struct WaterForwardVelocityOutput {
  @location(0) color: vec4<f32>,
  @location(1) velocity: u32,
};
@fragment fn fs_water_forward_color_velocity(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterForwardVelocityOutput {
  let surface = evaluate_surface(waterSurfaceInput(input, frontFacing));
  if (!waterCoverage(input, surface)) { discard; }
  return WaterForwardVelocityOutput(waterForwardColor(input, surface, frontFacing), waterPackedVelocity(input));
}
@fragment fn fs_main(input: WaterVertexOutput, @builtin(front_facing) frontFacing: bool) -> WaterColorOutput {
  let surfaceInput = waterSurfaceInput(input, frontFacing);
  let surface = evaluate_surface(surfaceInput);
  if (!waterCoverage(input, surface)) { discard; }
  return waterColor(input, surface, frontFacing, false);
}
#endif
