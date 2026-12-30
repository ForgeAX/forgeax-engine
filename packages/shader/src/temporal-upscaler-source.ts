import temporal from './scene-temporal.wgsl?raw';
import { SCENE_VELOCITY_RECONSTRUCTION_WGSL } from './scene-velocity-source';
import analyze from './temporal-upscaler-analyze.wgsl?raw';
import analyzeCommon from './temporal-upscaler-analyze-common.wgsl?raw';
import clamp from './temporal-upscaler-clamp.wgsl?raw';
import clearPrev from './temporal-upscaler-clear-prev.wgsl?raw';
import common from './temporal-upscaler-common.wgsl?raw';
import composeTranslucency from './temporal-upscaler-compose-translucency.wgsl?raw';
import composeTranslucencyCommon from './temporal-upscaler-compose-translucency-common.wgsl?raw';
import detectThinGeometry from './temporal-upscaler-detect-thin-geometry.wgsl?raw';
import dilate from './temporal-upscaler-dilate.wgsl?raw';
import dilateCommon from './temporal-upscaler-dilate-common.wgsl?raw';
import flickerLuma from './temporal-upscaler-flicker-luma.wgsl?raw';
import fullscreen from './temporal-upscaler-fullscreen.wgsl?raw';
import measure from './temporal-upscaler-measure.wgsl?raw';
import measureCoverage from './temporal-upscaler-measure-coverage.wgsl?raw';
import moire from './temporal-upscaler-moire.wgsl?raw';
import moireClamp from './temporal-upscaler-moire-clamp.wgsl?raw';
import moireCommon from './temporal-upscaler-moire-common.wgsl?raw';
import moireHistory from './temporal-upscaler-moire-history.wgsl?raw';
import moireMeasure from './temporal-upscaler-moire-measure.wgsl?raw';
import moireMeasureThin from './temporal-upscaler-moire-measure-thin.wgsl?raw';
import moireUpdate from './temporal-upscaler-moire-update.wgsl?raw';
import opaque from './temporal-upscaler-opaque.wgsl?raw';
import reconstruct from './temporal-upscaler-reconstruct.wgsl?raw';
import reconstructCommon from './temporal-upscaler-reconstruct-common.wgsl?raw';
import reconstructLean from './temporal-upscaler-reconstruct-lean.wgsl?raw';
import reject from './temporal-upscaler-reject.wgsl?raw';
import rejectCommon from './temporal-upscaler-reject-common.wgsl?raw';
import rejectFused from './temporal-upscaler-reject-fused.wgsl?raw';
import resolve from './temporal-upscaler-resolve.wgsl?raw';
import resolveCommon from './temporal-upscaler-resolve-common.wgsl?raw';
import resurrectClamp from './temporal-upscaler-resurrect-clamp.wgsl?raw';
import resurrectCommon from './temporal-upscaler-resurrect-common.wgsl?raw';
import resurrectGuide from './temporal-upscaler-resurrect-guide.wgsl?raw';
import resurrectMeasure from './temporal-upscaler-resurrect-measure.wgsl?raw';
import spatial from './temporal-upscaler-spatial.wgsl?raw';
import spatialCommon from './temporal-upscaler-spatial-common.wgsl?raw';
import thinGeometryCommon from './temporal-upscaler-thin-geometry-common.wgsl?raw';
import weightRelaxation from './temporal-upscaler-weight-relaxation.wgsl?raw';

// Reuse the sole temporal-v1 decoder. The module marker is composition metadata.
const sceneData = temporal.replace(/^#define_import_path.*$/gm, '');

const loadedTemporal = `
struct LoadedTemporalAux {
  currDeviceZ : f32,
  prevDeviceZ : f32,
  hasPrevDeviceZ : bool,
};
fn loadSceneTemporal(pixel : vec2<i32>) -> vec4<f32> { return textureLoad(sceneTemporal, pixel, 0); }
fn loadSceneTemporalAux(pixel : vec2<i32>) -> LoadedTemporalAux {
  let packed = textureLoad(sceneTemporal, pixel, 0);
  let unpacked = unpackSceneTemporalV1(packed);
  if (!unpacked.validDepth) { return LoadedTemporalAux(0.0, 0.0, false); }
  if (!unpacked.motionValid) { return LoadedTemporalAux(temporalUpscalerConvertToDeviceZ(max(unpacked.viewDepth, 1e-6), params.depthModel, params.projectionZ), 0.0, false); }
  let d = max(exp2(packed.z) - 1.0, 1e-6);
  let currZ = temporalUpscalerConvertToDeviceZ(d, params.depthModel, params.projectionZ);
  let uv = (vec2<f32>(pixel) + 0.5) / max(params.inputSize, vec2<f32>(1.0));
  let prevD = temporalUpscalerExpectedPrevDepth(uv, d, params.depthModel, params.clipToPrevClip, params.projectionZ);
  let prevZ = temporalUpscalerConvertToDeviceZ(prevD, params.depthModel, params.projectionZ);
  return LoadedTemporalAux(currZ, prevZ, true);
}
fn temporalUpscalerClosestSceneTemporalAt(center : vec2<i32>, radius : i32) -> TemporalUpscalerGeometry {
  return temporalUpscalerClosestTemporalAt(sceneTemporal, center, radius);
}
`;

const velocityTemporal = `
@group(0) @binding(17) var velocityDepth : texture_depth_2d;
@group(0) @binding(18) var<uniform> velocityView : View;
fn loadSceneTemporal(pixel : vec2<i32>) -> vec4<f32> {
  return sceneTemporalFromVelocity(pixel, velocityDepth, sceneTemporal, velocityView);
}
fn loadSceneTemporalAux(pixel : vec2<i32>) -> SceneTemporalAux {
  return sceneTemporalAuxFromVelocity(pixel, velocityDepth, sceneTemporal, velocityView);
}
fn temporalUpscalerClosestSceneTemporalAt(center : vec2<i32>, radius : i32) -> TemporalUpscalerGeometry {
  let closest = closestSceneVelocity(center, radius, velocityDepth, sceneTemporal, velocityView);
  return TemporalUpscalerGeometry(closest.packed, closest.depthEdge);
}
`;

const closestScene = `
fn temporalUpscalerClosestSceneTemporal(uv : vec2<f32>, radius : i32) -> TemporalUpscalerGeometry {
  return temporalUpscalerClosestSceneTemporalAt(temporalUpscalerPixel(uv, textureDimensions(sceneTemporal)), radius);
}
`;

function temporalUpscalerFragmentStage(
  textures: readonly string[],
  entry: string,
  ret: string,
  body: string,
  helpers = '',
): string {
  const bindings = textures
    .map((name, i) => `@group(0) @binding(${i}) var ${name}: texture_2d<f32>;`)
    .concat(
      `@group(0) @binding(${textures.length}) var linearSampler: sampler;`,
      `@group(0) @binding(${textures.length + 1}) var<uniform> params: TemporalUpscalerParams;`,
    )
    .join('\n');
  return `${fullscreen}${bindings}\n${helpers}\n@fragment\nfn ${entry}(@builtin(position) position: vec4<f32>) -> ${ret} {\n${body}\n}\n`;
}

const analyzeFragment = temporalUpscalerFragmentStage(
  [
    'scene',
    'dilated',
    'previousGuide',
    'previousMoire',
    'previousTemporal',
    'coverage',
    'dilatedEdgeTex',
  ],
  'temporal_upscaler_analyze_fragment',
  'TemporalUpscalerAnalysisResult',
  '  return temporalUpscalerAnalyze(vec2<i32>(position.xy), vec2<i32>(0));',
  `fn temporalUpscalerAnalyzeDilatedMotion(p: vec2<i32>, origin: vec2<i32>) -> vec2<f32> {
  return textureLoad(dilated, clamp(p, vec2<i32>(0), vec2<i32>(params.inputSize) - 1), 0).xy;
}
fn temporalUpscalerAnalyzeHasAtomics() -> bool { return false; }
fn temporalUpscalerAnalyzeLoadPrevAtomic(pixelPos: vec2<u32>, slice: u32, inputExtent: vec2<u32>) -> u32 { return 0u; }
fn temporalUpscalerAnalyzeLoadRf(idx: u32) -> vec4<u32> { return vec4<u32>(0u); }
fn temporalUpscalerAnalyzeStoreRf(idx: u32, word: vec4<u32>) {}`,
);
const dilateFragment = temporalUpscalerFragmentStage(
  ['sceneTemporal'],
  'temporal_upscaler_dilate_fragment',
  'TemporalUpscalerDilateResult',
  '  return temporalUpscalerDilate(vec2<i32>(position.xy), vec2<i32>(0));',
  `struct TemporalUpscalerFragCachedAux {
  prevDeviceZ: f32,
  hasPrevDeviceZ: bool,
};
fn temporalUpscalerDilateSample(p: vec2<i32>, origin: vec2<i32>) -> vec4<f32> {
  return loadSceneTemporal(clamp(p, vec2<i32>(0), vec2<i32>(textureDimensions(sceneTemporal)) - 1));
}
fn temporalUpscalerDilateZSample(p: vec2<i32>, origin: vec2<i32>) -> f32 {
  return temporalUpscalerDeviceZ(temporalUpscalerDilateSample(p, origin));
}
fn temporalUpscalerDilateAuxSample(p: vec2<i32>, origin: vec2<i32>) -> TemporalUpscalerFragCachedAux {
  let cp = clamp(p, vec2<i32>(0), vec2<i32>(textureDimensions(sceneTemporal)) - 1);
  let a = loadSceneTemporalAux(cp);
  return TemporalUpscalerFragCachedAux(a.prevDeviceZ, a.hasPrevDeviceZ);
}`,
);
const reconstructFragment = temporalUpscalerFragmentStage(
  [
    'scene',
    'dilated',
    'previousColor',
    'previousTemporal',
    'previousMetadata',
    'decision',
    'secondary',
    'coverage',
    'spatial',
    'resurrectedColor',
    'resurrectedMetadata',
    'dilatedEdge',
  ],
  'temporal_upscaler_reconstruct_fragment',
  'TemporalUpscalerReconstructionResult',
  `  return temporalUpscalerReconstruct(temporalUpscalerReconstructionInput(vec2<u32>(position.xy), textureDimensions(previousColor)),
    textureDimensions(previousColor), vec2<i32>(0), vec2<i32>(0), vec2<i32>(0), false);`,
  `fn temporalUpscalerCachedScene(p: vec2<i32>, origin: vec2<i32>) -> vec4<f32> {
  return textureLoad(scene, p, 0);
}
fn temporalUpscalerLoadInputDecision(p: vec2<i32>) -> vec4<f32> { return textureLoad(decision, p, 0); }
fn temporalUpscalerLoadInputDilated(p: vec2<i32>) -> vec4<f32> { return textureLoad(dilated, p, 0); }
fn temporalUpscalerLoadInputDilatedEdge(p: vec2<i32>) -> vec4<f32> { return textureLoad(dilatedEdge, p, 0); }
fn temporalUpscalerLoadInputDilatedEdgeB(p: vec2<i32>) -> f32 { return textureLoad(dilatedEdge, p, 0).b; }
fn temporalUpscalerLoadInputSpatial(p: vec2<i32>) -> vec4<f32> { return textureLoad(spatial, p, 0); }
fn temporalUpscalerHasReprojectionFieldBuffer() -> bool { return false; }
fn temporalUpscalerLoadReprojectionField(p: vec2<i32>) -> vec4<u32> { return vec4<u32>(0u); }
fn temporalUpscalerCoverageGeometry(center: vec2<i32>, radius: i32, origin: vec2<i32>, column: u32) -> TemporalUpscalerGeometry {
  return temporalUpscalerClosestTemporalAt(coverage, center, radius);
}
fn temporalUpscalerSecondaryReactive(center: vec2<i32>, origin: vec2<i32>, cached: bool) -> f32 {
  let extent = vec2<i32>(textureDimensions(secondary));
  var reactive = 0.0;
  for (var y = -3; y <= 3; y++) {
    for (var x = -3; x <= 3; x++) {
      let p = clamp(center + vec2<i32>(x, y), vec2<i32>(0), extent - 1);
      reactive = max(reactive, textureLoad(secondary, p, 0).r);
    }
  }
  return reactive;
}`,
);
const clampFragment = temporalUpscalerFragmentStage(
  ['temporalUpscalerInput', 'temporalUpscalerHistory'],
  'temporal_upscaler_clamp_fragment',
  'TemporalUpscalerClampResult',
  '  let p = vec2<i32>(position.xy);\n  return temporalUpscalerClamp(temporalUpscalerInput, temporalUpscalerHistory, p);',
);
const measureFragment = temporalUpscalerFragmentStage(
  [
    'temporalUpscalerInput',
    'temporalUpscalerClampedInput',
    'temporalUpscalerClampedHistory',
    'temporalUpscalerMoireError',
  ],
  'temporal_upscaler_measure_fragment',
  'TemporalUpscalerMeasureResult',
  '  let p = vec2<i32>(position.xy);\n  return temporalUpscalerMeasureRelaxed(temporalUpscalerInput, temporalUpscalerClampedInput, temporalUpscalerClampedHistory, temporalUpscalerMoireError, p);',
);
const rejectFragment = temporalUpscalerFragmentStage(
  [
    'temporalUpscalerInput',
    'temporalUpscalerHistory',
    'temporalUpscalerRaw',
    'temporalUpscalerDelta',
    'temporalUpscalerDecimate',
    'temporalUpscalerResurrected',
    'temporalUpscalerResurrectedRaw',
    'temporalUpscalerResurrectedDelta',
  ],
  'temporal_upscaler_reject_fragment',
  'TemporalUpscalerRejectResult',
  `  let p = vec2<i32>(position.xy);
  return temporalUpscalerReject(temporalUpscalerInput, temporalUpscalerHistory, temporalUpscalerRaw, temporalUpscalerDelta, temporalUpscalerDecimate, temporalUpscalerResurrected,
    temporalUpscalerResurrectedRaw, temporalUpscalerResurrectedDelta, p);`,
);
const resurrectClampFragment = temporalUpscalerFragmentStage(
  ['temporalUpscalerInput', 'temporalUpscalerHistory', 'temporalUpscalerClampEnergy'],
  'temporal_upscaler_clamp_fragment',
  'TemporalUpscalerClampResult',
  '  let p = vec2<i32>(position.xy);\n  return temporalUpscalerClamp(temporalUpscalerInput, temporalUpscalerHistory, p);',
);
const resurrectMeasureFragment = temporalUpscalerFragmentStage(
  [
    'temporalUpscalerInput',
    'temporalUpscalerClampedInput',
    'temporalUpscalerClampedHistory',
    'temporalUpscalerClampEnergy',
  ],
  'temporal_upscaler_resurrect_measure_fragment',
  'TemporalUpscalerMeasureResult',
  '  let p = vec2<i32>(position.xy);\n  return temporalUpscalerMeasure(temporalUpscalerInput, temporalUpscalerClampedInput, temporalUpscalerClampedHistory, vec2<f32>(0.0), p);',
);
const resurrectGuideFragment = temporalUpscalerFragmentStage(
  ['dilated', 'resurrectionGuide'],
  'temporal_upscaler_resurrect_guide_fragment',
  '@location(0) vec4<f32>',
  '  return temporalUpscalerResurrectGuide(vec2<i32>(position.xy));',
);
const spatialFragment = temporalUpscalerFragmentStage(
  ['temporalUpscalerScene', 'temporalUpscalerDecision'],
  'temporal_upscaler_spatial_fragment',
  '@location(0) vec4<f32>',
  '  return temporalUpscalerSpatial(vec2<i32>(position.xy));',
);
const resolveFragment = temporalUpscalerFragmentStage(
  ['temporalUpscalerHistory'],
  'temporal_upscaler_resolve_fragment',
  '@location(0) vec4<f32>',
  '  return temporalUpscalerResolveHistory(vec2<i32>(position.xy));',
);
const flickerLumaFragment = temporalUpscalerFragmentStage(
  ['temporalUpscalerScene'],
  'temporal_upscaler_flicker_luma_fragment',
  '@location(0) vec4<f32>',
  '  let exposure = temporalUpscalerSceneToExposed(params.flicker.z, params.preExposure.x);\n  return vec4<f32>(temporalUpscalerFlickerLuma(textureLoad(temporalUpscalerScene, vec2<i32>(position.xy), 0).rgb * exposure), 0.0, 0.0, 0.0);',
);
const moireClampFragment = temporalUpscalerFragmentStage(
  ['moireInputTex', 'moireHistoryTex', 'moireOpaqueTex'],
  'temporal_upscaler_moire_clamp_fragment',
  '@location(0) vec4<f32>',
  '  return temporalUpscalerMoireClamp(moireInputTex, moireHistoryTex, moireOpaqueTex, vec2<i32>(position.xy));',
);
const moireMeasureFragment = temporalUpscalerFragmentStage(
  ['moireFieldTex'],
  'temporal_upscaler_moire_measure_fragment',
  '@location(0) vec4<f32>',
  '  return temporalUpscalerMoireMeasure(moireFieldTex, vec2<i32>(position.xy));',
);
const moireUpdateFragment = temporalUpscalerFragmentStage(
  ['moireRawTex', 'moireFieldTex', 'moireHistoryTex'],
  'temporal_upscaler_moire_update_fragment',
  '@location(0) vec4<f32>',
  '  return temporalUpscalerMoireUpdate(moireRawTex, moireFieldTex, moireHistoryTex, vec2<i32>(position.xy));',
);
const moireHistoryFragment = temporalUpscalerFragmentStage(
  ['moireUpdateTex', 'moireFieldTex', 'moirePreviousTex', 'moireGuideTex', 'moireEdgeTex'],
  'temporal_upscaler_moire_history_fragment',
  'TemporalUpscalerMoireHistoryResult',
  '  return temporalUpscalerMoireHistory(moireUpdateTex, moireFieldTex, moirePreviousTex, moireGuideTex, moireEdgeTex,\n    vec2<i32>(position.xy));',
);
const opaqueFragment = `// Pre-fog / pre-translucency exposed guide luma (GLuma) in rgba8unorm.
@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var<uniform> opaqueParams: vec4<f32>;
@fragment
fn temporal_upscaler_measure_opaque_fragment(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let maxScene = max(vec2<i32>(textureDimensions(scene)) - vec2<i32>(1), vec2<i32>(0));
  let scenePixel = clamp(vec2<i32>(position.xy), vec2<i32>(0), maxScene);
  let exposure = temporalUpscalerSceneToExposed(opaqueParams.x, opaqueParams.y);
  let gluma = temporalUpscalerFlickerLuma(textureLoad(scene, scenePixel, 0).rgb * exposure);
  return vec4<f32>(gluma, 0.0, 0.0, 1.0);
}
`;

function temporalUpscalerSource(stage: string, logic: string, velocity: boolean): string {
  return [
    velocity ? SCENE_VELOCITY_RECONSTRUCTION_WGSL : sceneData,
    common,
    velocity
      ? stage.replace('var sceneTemporal: texture_2d<f32>;', 'var sceneTemporal: texture_2d<u32>;')
      : stage,
    velocity ? velocityTemporal : loadedTemporal,
    closestScene,
    logic,
  ].join('\n');
}

// Analysis reads the dilated tuples and previous-frame textures, never the raw scene tuple source.
const analysisSource = (stage: string) => [sceneData, common, stage, analyzeCommon].join('\n');
const noHalfOutput = /* wgsl */ `
fn temporalUpscalerPublishHalf(pixel: vec2<u32>, lane: u32, size: vec2<u32>, color: vec4<f32>) {}
`;

const halfOutput = /* wgsl */ `
@group(0) @binding(17) var halfColorOutput: texture_storage_2d<rgba16float, write>;
// Quantize each lane to match a separate read of the resolved FP16 color.
// Clamped lanes compute the border pixel to fill the last 2x2 footprint.
var<workgroup> tileColor: array<vec2<u32>, 64>;
fn temporalUpscalerPublishHalf(pixel: vec2<u32>, lane: u32, size: vec2<u32>, color: vec4<f32>) {
  tileColor[lane] = vec2<u32>(pack2x16float(color.xy), pack2x16float(color.zw));
  workgroupBarrier();
  if (all(pixel < size) && all(pixel % 2u == vec2<u32>(0u))) {
    let a = tileColor[lane];
    let b = tileColor[lane + 1u];
    let c = tileColor[lane + 8u];
    let d = tileColor[lane + 9u];
    let xy = (unpack2x16float(a.x) + unpack2x16float(b.x) + unpack2x16float(c.x) + unpack2x16float(d.x)) * 0.25;
    let zw = (unpack2x16float(a.y) + unpack2x16float(b.y) + unpack2x16float(c.y) + unpack2x16float(d.y)) * 0.25;
    textureStore(halfColorOutput, vec2<i32>(pixel / 2u), vec4<f32>(xy, zw));
  }
}
`;

const halfOutputLean = /* wgsl */ `
@group(0) @binding(16) var halfColorOutput: texture_storage_2d<rgba16float, write>;
var<workgroup> tileColor: array<vec2<u32>, 128>;
fn temporalUpscalerPublishHalf(pixel: vec2<u32>, lane: u32, size: vec2<u32>, color: vec4<f32>) {
  tileColor[lane] = vec2<u32>(pack2x16float(color.xy), pack2x16float(color.zw));
  workgroupBarrier();
  if (all(pixel < size) && all(pixel % 2u == vec2<u32>(0u))) {
    let a = tileColor[lane];
    let b = tileColor[lane + 1u];
    let c = tileColor[lane + 16u];
    let d = tileColor[lane + 17u];
    let xy = (unpack2x16float(a.x) + unpack2x16float(b.x) + unpack2x16float(c.x) + unpack2x16float(d.x)) * 0.25;
    let zw = (unpack2x16float(a.y) + unpack2x16float(b.y) + unpack2x16float(c.y) + unpack2x16float(d.y)) * 0.25;
    textureStore(halfColorOutput, vec2<i32>(pixel / 2u), vec4<f32>(xy, zw));
  }
}
`;

const fullReconstructCaps = /* wgsl */ `
const TEMPORAL_UPSCALER_RECONSTRUCT_HAS_COVERAGE: bool = true;
const TEMPORAL_UPSCALER_RECONSTRUCT_HAS_SECONDARY: bool = true;
`;

const leanReconstructCaps = /* wgsl */ `
const TEMPORAL_UPSCALER_RECONSTRUCT_HAS_COVERAGE: bool = false;
const TEMPORAL_UPSCALER_RECONSTRUCT_HAS_SECONDARY: bool = false;
`;

// The half-output program needs every lane to reach the box filter barrier.
const guardedReconstruct = reconstruct.replace(
  '// TEMPORAL_UPSCALER_RECONSTRUCTION_EDGE_GUARD',
  'if (!inside) { return; }',
);
const guardedReconstructLean = reconstructLean.replace(
  '// TEMPORAL_UPSCALER_RECONSTRUCTION_EDGE_GUARD',
  'if (!inside) { return; }',
);

export const TEMPORAL_UPSCALER_CLEAR_PREV_WGSL = `${sceneData}\n${common}\n${clearPrev}`;
export const TEMPORAL_UPSCALER_ANALYZE_WGSL = analysisSource(analyze);
export const TEMPORAL_UPSCALER_DILATE_WGSL = temporalUpscalerSource(dilate, dilateCommon, false);
export const TEMPORAL_UPSCALER_DILATE_VELOCITY_WGSL = temporalUpscalerSource(
  dilate,
  dilateCommon,
  true,
);
export const TEMPORAL_UPSCALER_DILATE_FRAGMENT_WGSL = temporalUpscalerSource(
  dilateFragment,
  dilateCommon,
  false,
);
export const TEMPORAL_UPSCALER_DILATE_FRAGMENT_VELOCITY_WGSL = temporalUpscalerSource(
  dilateFragment,
  dilateCommon,
  true,
);
// Reconstruct consumes pre-dilated tuples from temporal-upscaler-dilate, never raw scene velocity.
const reconstructSource = (stage: string, caps = fullReconstructCaps) =>
  [sceneData, common, caps, stage, reconstructCommon].join('\n');
export const TEMPORAL_UPSCALER_RECONSTRUCT_WGSL = reconstructSource(
  noHalfOutput + guardedReconstruct,
);
export const TEMPORAL_UPSCALER_RECONSTRUCT_HALF_WGSL = reconstructSource(halfOutput + reconstruct);
export const TEMPORAL_UPSCALER_RECONSTRUCT_LEAN_WGSL = reconstructSource(
  noHalfOutput + guardedReconstructLean,
  leanReconstructCaps,
);
export const TEMPORAL_UPSCALER_RECONSTRUCT_LEAN_HALF_WGSL = reconstructSource(
  halfOutputLean + reconstructLean,
  leanReconstructCaps,
);
export const TEMPORAL_UPSCALER_OPAQUE_WGSL = `${sceneData}\n${common}\n${opaque}`;
export const TEMPORAL_UPSCALER_ANALYZE_FRAGMENT_WGSL = analysisSource(analyzeFragment);
export const TEMPORAL_UPSCALER_RECONSTRUCT_FRAGMENT_WGSL = reconstructSource(reconstructFragment);
// Shading rejection stages read only their declared input-resolution textures.
const rejectionSource = (stage: string) => [sceneData, common, stage, rejectCommon].join('\n');
export const TEMPORAL_UPSCALER_CLAMP_WGSL = rejectionSource(clamp);
export const TEMPORAL_UPSCALER_MEASURE_WGSL = rejectionSource(measure);
export const TEMPORAL_UPSCALER_REJECT_WGSL = rejectionSource(reject);
export const TEMPORAL_UPSCALER_REJECT_FUSED_WGSL = rejectionSource(rejectFused);
export const TEMPORAL_UPSCALER_CLAMP_FRAGMENT_WGSL = rejectionSource(clampFragment);
export const TEMPORAL_UPSCALER_MEASURE_FRAGMENT_WGSL = rejectionSource(measureFragment);
export const TEMPORAL_UPSCALER_REJECT_FRAGMENT_WGSL = rejectionSource(rejectFragment);
// The resurrected guide is clamped with clampEnergy tile-ballot early-out and measured without flicker error.
export const TEMPORAL_UPSCALER_RESURRECT_CLAMP_WGSL = rejectionSource(resurrectClamp);
export const TEMPORAL_UPSCALER_RESURRECT_CLAMP_FRAGMENT_WGSL =
  rejectionSource(resurrectClampFragment);
export const TEMPORAL_UPSCALER_RESURRECT_MEASURE_WGSL = rejectionSource(resurrectMeasure);
export const TEMPORAL_UPSCALER_RESURRECT_MEASURE_FRAGMENT_WGSL =
  rejectionSource(resurrectMeasureFragment);
// DecimateHistory resurrection reprojection of the persistent snapshot guide.
const resurrectSource = (stage: string) => [sceneData, common, stage, resurrectCommon].join('\n');
export const TEMPORAL_UPSCALER_RESURRECT_GUIDE_WGSL = resurrectSource(resurrectGuide);
export const TEMPORAL_UPSCALER_RESURRECT_GUIDE_FRAGMENT_WGSL =
  resurrectSource(resurrectGuideFragment);
// TemporalUpscalerSpatialAntiAliasing reads scene color and the reject decision at the input lattice.
const spatialSource = (stage: string) => [sceneData, common, stage, spatialCommon].join('\n');
export const TEMPORAL_UPSCALER_SPATIAL_WGSL = spatialSource(spatial);
export const TEMPORAL_UPSCALER_SPATIAL_FRAGMENT_WGSL = spatialSource(spatialFragment);
// TemporalUpscalerResolveHistory downsamples the history to the output lattice.
const resolveSource = (stage: string) => [sceneData, common, stage, resolveCommon].join('\n');
const resolveHalfStage = /* wgsl */ `
@group(0) @binding(0) var temporalUpscalerHistory: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(3) var resolveOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var halfColorOutput: texture_storage_2d<rgba16float, write>;

var<workgroup> resolveTileQuarter: array<vec4<f32>, 64>;

@compute @workgroup_size(8, 8)
fn temporal_upscaler_resolve(
  @builtin(global_invocation_id) id: vec3<u32>,
  @builtin(local_invocation_index) lane: u32,
) {
  let outSize = max(vec2<u32>(params.outputSize), vec2<u32>(1u));
  let clampedId = min(id.xy, outSize - vec2<u32>(1u));
  let finalColor = temporalUpscalerResolveHistory(vec2<i32>(clampedId));
  if (all(id.xy < outSize)) {
    textureStore(resolveOutput, vec2<i32>(id.xy), finalColor);
  }
  resolveTileQuarter[lane] = min(finalColor * 0.25, vec4<f32>(TEMPORAL_UPSCALER_RESOLVE_MAX_10_BIT * 0.25));
  workgroupBarrier();
  let halfDim = textureDimensions(halfColorOutput);
  if ((id.x & 1u) == 0u && (id.y & 1u) == 0u && all(id.xy / 2u < halfDim)) {
    let sum =
      resolveTileQuarter[lane] +
      resolveTileQuarter[lane + 1u] +
      resolveTileQuarter[lane + 8u] +
      resolveTileQuarter[lane + 9u];
    textureStore(halfColorOutput, vec2<i32>(id.xy / 2u), sum);
  }
}
`;
export const TEMPORAL_UPSCALER_RESOLVE_WGSL = resolveSource(resolve);
export const TEMPORAL_UPSCALER_RESOLVE_HALF_WGSL = resolveSource(resolveHalfStage);
export const TEMPORAL_UPSCALER_RESOLVE_FRAGMENT_WGSL = resolveSource(resolveFragment);
// MeasureFlickeringLuma reads scene color at the input lattice.
const flickerLumaSource = (stage: string) => [sceneData, common, stage].join('\n');
export const TEMPORAL_UPSCALER_FLICKER_LUMA_WGSL = flickerLumaSource(flickerLuma);
export const TEMPORAL_UPSCALER_FLICKER_LUMA_FRAGMENT_WGSL = flickerLumaSource(flickerLumaFragment);
// ComputeMoireError: fused single-pass compute + multi-pass raster fallback.
const moireSource = (stage: string) =>
  [sceneData, common, thinGeometryCommon, stage, rejectCommon, moireCommon].join('\n');
export const TEMPORAL_UPSCALER_MEASURE_COVERAGE_WGSL = [
  sceneData,
  common,
  thinGeometryCommon,
  measureCoverage,
].join('\n');
export const TEMPORAL_UPSCALER_DETECT_THIN_GEOMETRY_WGSL = [
  sceneData,
  common,
  thinGeometryCommon,
  detectThinGeometry,
].join('\n');
export const TEMPORAL_UPSCALER_WEIGHT_RELAXATION_WGSL = [
  sceneData,
  common,
  thinGeometryCommon,
  weightRelaxation,
].join('\n');
export const TEMPORAL_UPSCALER_MOIRE_WGSL = moireSource(moire);
export const TEMPORAL_UPSCALER_MOIRE_CLAMP_WGSL = moireSource(moireClamp);
export const TEMPORAL_UPSCALER_MOIRE_MEASURE_WGSL = moireSource(moireMeasure);
export const TEMPORAL_UPSCALER_MOIRE_MEASURE_THIN_WGSL = moireSource(moireMeasureThin);
export const TEMPORAL_UPSCALER_MOIRE_UPDATE_WGSL = moireSource(moireUpdate);
export const TEMPORAL_UPSCALER_MOIRE_HISTORY_WGSL = moireSource(moireHistory);
export const TEMPORAL_UPSCALER_MOIRE_CLAMP_FRAGMENT_WGSL = moireSource(moireClampFragment);
export const TEMPORAL_UPSCALER_MOIRE_MEASURE_FRAGMENT_WGSL = moireSource(moireMeasureFragment);
export const TEMPORAL_UPSCALER_MOIRE_UPDATE_FRAGMENT_WGSL = moireSource(moireUpdateFragment);
export const TEMPORAL_UPSCALER_MOIRE_HISTORY_FRAGMENT_WGSL = moireSource(moireHistoryFragment);
export const TEMPORAL_UPSCALER_OPAQUE_FRAGMENT_WGSL = `${sceneData}\n${common}\n${fullscreen}\n${opaqueFragment}`;

export const TEMPORAL_UPSCALER_RECONSTRUCT_VELOCITY_WGSL = TEMPORAL_UPSCALER_RECONSTRUCT_WGSL;
export const TEMPORAL_UPSCALER_RECONSTRUCT_HALF_VELOCITY_WGSL =
  TEMPORAL_UPSCALER_RECONSTRUCT_HALF_WGSL;
export const TEMPORAL_UPSCALER_RECONSTRUCT_FRAGMENT_VELOCITY_WGSL =
  TEMPORAL_UPSCALER_RECONSTRUCT_FRAGMENT_WGSL;

const diagnosticCaptureStage = /* wgsl */ `
@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var dilated: texture_2d<f32>;
@group(0) @binding(2) var previousColor: texture_2d<f32>;
@group(0) @binding(3) var previousTemporal: texture_2d<f32>;
@group(0) @binding(4) var previousMetadata: texture_2d<f32>;
@group(0) @binding(5) var decision: texture_2d<f32>;
@group(0) @binding(6) var secondary: texture_2d<f32>;
@group(0) @binding(7) var coverage: texture_2d<f32>;
@group(0) @binding(8) var spatial: texture_2d<f32>;
@group(0) @binding(9) var resurrectedColor: texture_2d<f32>;
@group(0) @binding(10) var resurrectedMetadata: texture_2d<f32>;
@group(0) @binding(11) var dilatedEdge: texture_2d<f32>;
@group(0) @binding(12) var linearSampler: sampler;
@group(0) @binding(13) var<uniform> params: TemporalUpscalerParams;
@group(0) @binding(14) var finalColorTex: texture_2d<f32>;
@group(0) @binding(15) var<uniform> diagParams: vec4<u32>;
@group(0) @binding(16) var diagOutput: texture_storage_2d<rgba16float, write>;

fn temporalUpscalerCachedScene(p: vec2<i32>, origin: vec2<i32>) -> vec4<f32> { return textureLoad(scene, p, 0); }
fn temporalUpscalerLoadInputDecision(p: vec2<i32>) -> vec4<f32> { return textureLoad(decision, p, 0); }
fn temporalUpscalerLoadInputDilated(p: vec2<i32>) -> vec4<f32> { return textureLoad(dilated, p, 0); }
fn temporalUpscalerLoadInputDilatedEdge(p: vec2<i32>) -> vec4<f32> { return textureLoad(dilatedEdge, p, 0); }
fn temporalUpscalerLoadInputDilatedEdgeB(p: vec2<i32>) -> f32 { return textureLoad(dilatedEdge, p, 0).b; }
@group(0) @binding(20) var<storage, read> reprojectionFieldBuffer: array<vec4<u32>>;
fn temporalUpscalerHasReprojectionFieldBuffer() -> bool { let vp = max(vec2<u32>(params.inputSize), vec2<u32>(1u)); return arrayLength(&reprojectionFieldBuffer) >= vp.x * vp.y; }
fn temporalUpscalerLoadReprojectionField(p: vec2<i32>) -> vec4<u32> {
  let vp = max(vec2<i32>(params.inputSize), vec2<i32>(1));
  let cp = clamp(p, vec2<i32>(0), vp - vec2<i32>(1));
  let idx = u32(cp.y) * u32(vp.x) + u32(cp.x);
  if (idx >= arrayLength(&reprojectionFieldBuffer)) { return vec4<u32>(0u); }
  return reprojectionFieldBuffer[idx];
}
fn temporalUpscalerLoadInputSpatial(p: vec2<i32>) -> vec4<f32> { return textureLoad(spatial, p, 0); }
fn temporalUpscalerCoverageGeometry(center: vec2<i32>, radius: i32, origin: vec2<i32>, column: u32) -> TemporalUpscalerGeometry {
  return temporalUpscalerClosestTemporalAt(coverage, center, radius);
}
fn temporalUpscalerSecondaryReactive(center: vec2<i32>, origin: vec2<i32>, cached: bool) -> f32 {
  let extent = vec2<i32>(textureDimensions(secondary));
  var reactive = 0.0;
  for (var y = -3; y <= 3; y++) {
    for (var x = -3; x <= 3; x++) {
      let p = clamp(center + vec2<i32>(x, y), vec2<i32>(0), extent - 1);
      reactive = max(reactive, textureLoad(secondary, p, 0).r);
    }
  }
  return reactive;
}

@compute @workgroup_size(8, 8)
fn temporal_upscaler_diagnostic_capture(@builtin(global_invocation_id) id: vec3<u32>) {
  let regionW = diagParams.z;
  let regionH = diagParams.w;
  if (id.x >= regionW || id.y >= regionH) { return; }
  let outSize = textureDimensions(finalColorTex);
  let outSizeF = vec2<f32>(outSize);
  let pixel = min(vec2<u32>(diagParams.x + id.x, diagParams.y + id.y), outSize - vec2<u32>(1u));
  let input = temporalUpscalerReconstructionInput(pixel, outSize);
  let trace = temporalUpscalerReconstructTrace(input, outSize, vec2<i32>(0), vec2<i32>(0), vec2<i32>(0), false);
  let measuredFinal = textureLoad(finalColorTex, vec2<i32>(pixel), 0);
  let flags =
    select(0u, 1u, trace.historySampleValid) |
    select(0u, 2u, trace.disoccluded) |
    select(0u, 4u, trace.resurrected) |
    select(0u, 8u, params.historyValid != 0u);
  let motionPx = trace.reprojectionMotionUv * outSizeF;
  let prevOffsetPx = trace.previousUv * outSizeF - (vec2<f32>(pixel) + vec2<f32>(0.5));
  let baseX = i32(id.x * 6u);
  let rowY = i32(id.y);
  textureStore(diagOutput, vec2<i32>(baseX + 0, rowY), vec4<f32>(trace.filteredColor, trace.normCurrentWeight));
  textureStore(diagOutput, vec2<i32>(baseX + 1, rowY), vec4<f32>(trace.rawHistory, trace.normHistoryWeight));
  textureStore(diagOutput, vec2<i32>(baseX + 2, rowY), vec4<f32>(trace.clampedHistory, trace.disableClamp));
  textureStore(diagOutput, vec2<i32>(baseX + 3, rowY), vec4<f32>(measuredFinal.rgb, trace.output.metadata.r));
  textureStore(diagOutput, vec2<i32>(baseX + 4, rowY), vec4<f32>(motionPx, prevOffsetPx));
  textureStore(diagOutput, vec2<i32>(baseX + 5, rowY), vec4<f32>(trace.prevValidity, trace.lfr, trace.reactive, f32(flags)));
}
`;

export const TEMPORAL_UPSCALER_DIAGNOSTIC_CAPTURE_WGSL = reconstructSource(diagnosticCaptureStage);

const composeTranslucencyFragment = temporalUpscalerFragmentStage(
  ['opaqueSceneTex', 'separateTransTex', 'decimateTex', 'transAnimTex'],
  'temporal_upscaler_compose_translucency_fragment',
  'TemporalUpscalerComposeResult',
  '  let p = vec2<i32>(position.xy);\n  return temporalUpscalerComposeTranslucencyForRejection(opaqueSceneTex, separateTransTex, decimateTex, transAnimTex, p);',
);

export const TEMPORAL_UPSCALER_COMPOSE_TRANSLUCENCY_WGSL = [
  sceneData,
  common,
  composeTranslucencyCommon,
  composeTranslucency,
].join('\n');

export const TEMPORAL_UPSCALER_COMPOSE_TRANSLUCENCY_FRAGMENT_WGSL = [
  sceneData,
  common,
  composeTranslucencyCommon,
  composeTranslucencyFragment,
].join('\n');

function stripDilateStorageBindings(code: string): string {
  return code
    .replace('@group(0) @binding(19) var<storage, read_write> prevAtomics: array<atomic<u32>>;', '')
    .replace(
      '@group(0) @binding(20) var<storage, read_write> reprojectionFieldOut: array<vec4<u32>>;',
      '',
    )
    .replace(
      /fn temporalUpscalerScatterClosestOccluder[\s\S]*?@compute @workgroup_size\(8, 8\)/,
      '@compute @workgroup_size(8, 8)',
    )
    .replace(/let rfCap = viewportMax\.x \* viewportMax\.y;[\s\S]*?\}\n\}/, '}');
}

function stripAnalyzeStorageBindings(code: string): string {
  return code
    .replace('@group(0) @binding(19) var<storage, read> prevAtomics: array<u32>;', '')
    .replace(
      '@group(0) @binding(20) var<storage, read_write> reprojectionField: array<vec4<u32>>;',
      '',
    )
    .replace(
      /fn temporalUpscalerAnalyzeHasAtomics\(\) -> bool \{[\s\S]*?fn temporalUpscalerAnalyzeStoreRf\(idx: u32, word: vec4<u32>\) \{[\s\S]*?\n\}/,
      `fn temporalUpscalerAnalyzeHasAtomics() -> bool { return false; }
fn temporalUpscalerAnalyzeLoadPrevAtomic(pixelPos: vec2<u32>, slice: u32, inputExtent: vec2<u32>) -> u32 { return 0u; }
fn temporalUpscalerAnalyzeLoadRf(idx: u32) -> vec4<u32> { return vec4<u32>(0u); }
fn temporalUpscalerAnalyzeStoreRf(idx: u32, word: vec4<u32>) {}`,
    );
}

function stripRejectStorageBindings(code: string): string {
  return code
    .replace(
      '@group(0) @binding(20) var<storage, read_write> reprojectionField: array<vec4<u32>>;',
      '',
    )
    .replace(
      /fn temporalUpscalerOverwriteReprojectionFieldWithResurrection\(pixel: vec2<i32>, resurrectActive: bool\) \{[\s\S]*?\n\}/,
      'fn temporalUpscalerOverwriteReprojectionFieldWithResurrection(pixel: vec2<i32>, resurrectActive: bool) {}',
    );
}

function stripReconstructStorageBindings(code: string): string {
  return code
    .replace(
      '@group(0) @binding(20) var<storage, read> reprojectionFieldBuffer: array<vec4<u32>>;',
      '',
    )
    .replace(
      /fn temporalUpscalerHasReprojectionFieldBuffer\(\) -> bool \{[^\n]*\}\nfn temporalUpscalerLoadReprojectionField\(p: vec2<i32>\) -> vec4<u32> \{[\s\S]*?return reprojectionFieldBuffer\[idx\];\n\}/,
      `fn temporalUpscalerHasReprojectionFieldBuffer() -> bool { return false; }
fn temporalUpscalerLoadReprojectionField(p: vec2<i32>) -> vec4<u32> { return vec4<u32>(0u); }`,
    );
}

export const TEMPORAL_UPSCALER_DILATE_NO_ATOMICS_VELOCITY_WGSL = temporalUpscalerSource(
  stripDilateStorageBindings(dilate),
  dilateCommon,
  true,
);
export const TEMPORAL_UPSCALER_ANALYZE_NO_ATOMICS_WGSL = analysisSource(
  stripAnalyzeStorageBindings(analyze),
);
export const TEMPORAL_UPSCALER_REJECT_NO_ATOMICS_WGSL = rejectionSource(
  stripRejectStorageBindings(reject),
);
export const TEMPORAL_UPSCALER_RECONSTRUCT_NO_ATOMICS_WGSL = reconstructSource(
  noHalfOutput + stripReconstructStorageBindings(guardedReconstruct),
);
export const TEMPORAL_UPSCALER_RECONSTRUCT_HALF_NO_ATOMICS_WGSL = reconstructSource(
  halfOutput + stripReconstructStorageBindings(reconstruct),
);
export const TEMPORAL_UPSCALER_RECONSTRUCT_LEAN_NO_ATOMICS_WGSL = reconstructSource(
  noHalfOutput + stripReconstructStorageBindings(guardedReconstructLean),
  leanReconstructCaps,
);
export const TEMPORAL_UPSCALER_RECONSTRUCT_LEAN_HALF_NO_ATOMICS_WGSL = reconstructSource(
  halfOutputLean + stripReconstructStorageBindings(reconstructLean),
  leanReconstructCaps,
);
export const TEMPORAL_UPSCALER_DIAGNOSTIC_CAPTURE_NO_ATOMICS_WGSL = reconstructSource(
  stripReconstructStorageBindings(diagnosticCaptureStage),
);
