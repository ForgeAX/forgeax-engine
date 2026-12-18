import temporal from './scene-temporal.wgsl?raw';
import { SCENE_VELOCITY_RECONSTRUCTION_WGSL } from './scene-velocity-source';
import analyze from './tsr-analyze.wgsl?raw';
import analyzeCommon from './tsr-analyze-common.wgsl?raw';
import clamp from './tsr-clamp.wgsl?raw';
import common from './tsr-common.wgsl?raw';
import dilate from './tsr-dilate.wgsl?raw';
import dilateCommon from './tsr-dilate-common.wgsl?raw';
import flickerLuma from './tsr-flicker-luma.wgsl?raw';
import fullscreen from './tsr-fullscreen.wgsl?raw';
import measure from './tsr-measure.wgsl?raw';
import moire from './tsr-moire.wgsl?raw';
import moireClamp from './tsr-moire-clamp.wgsl?raw';
import moireCommon from './tsr-moire-common.wgsl?raw';
import moireHistory from './tsr-moire-history.wgsl?raw';
import moireMeasure from './tsr-moire-measure.wgsl?raw';
import moireUpdate from './tsr-moire-update.wgsl?raw';
import opaque from './tsr-opaque.wgsl?raw';
import reconstruct from './tsr-reconstruct.wgsl?raw';
import reconstructCommon from './tsr-reconstruct-common.wgsl?raw';
import reconstructLean from './tsr-reconstruct-lean.wgsl?raw';
import reject from './tsr-reject.wgsl?raw';
import rejectCommon from './tsr-reject-common.wgsl?raw';
import rejectFused from './tsr-reject-fused.wgsl?raw';
import resolve from './tsr-resolve.wgsl?raw';
import resolveCommon from './tsr-resolve-common.wgsl?raw';
import resurrectClamp from './tsr-resurrect-clamp.wgsl?raw';
import resurrectCommon from './tsr-resurrect-common.wgsl?raw';
import resurrectGuide from './tsr-resurrect-guide.wgsl?raw';
import resurrectMeasure from './tsr-resurrect-measure.wgsl?raw';
import spatial from './tsr-spatial.wgsl?raw';
import spatialCommon from './tsr-spatial-common.wgsl?raw';

// Reuse the sole temporal-v1 decoder. The module marker is composition metadata.
const sceneData = temporal.replace(/^#define_import_path.*$/gm, '');

const loadedTemporal = `
fn loadSceneTemporal(pixel : vec2<i32>) -> vec4<f32> { return textureLoad(sceneTemporal, pixel, 0); }
fn tsrClosestSceneTemporalAt(center : vec2<i32>, radius : i32) -> TsrGeometry {
  return tsrClosestTemporalAt(sceneTemporal, center, radius);
}
`;

const velocityTemporal = `
@group(0) @binding(17) var velocityDepth : texture_depth_2d;
@group(0) @binding(18) var<uniform> velocityView : View;
fn loadSceneTemporal(pixel : vec2<i32>) -> vec4<f32> {
  return sceneTemporalFromVelocity(pixel, velocityDepth, sceneTemporal, velocityView);
}
fn tsrClosestSceneTemporalAt(center : vec2<i32>, radius : i32) -> TsrGeometry {
  let closest = closestSceneVelocity(center, radius, velocityDepth, sceneTemporal, velocityView);
  return TsrGeometry(closest.packed, closest.depthEdge);
}
`;

const closestScene = `
fn tsrClosestSceneTemporal(uv : vec2<f32>, radius : i32) -> TsrGeometry {
  return tsrClosestSceneTemporalAt(tsrPixel(uv, textureDimensions(sceneTemporal)), radius);
}
`;

function tsrFragmentStage(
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
      `@group(0) @binding(${textures.length + 1}) var<uniform> params: TsrParams;`,
    )
    .join('\n');
  return `${fullscreen}${bindings}\n${helpers}\n@fragment\nfn ${entry}(@builtin(position) position: vec4<f32>) -> ${ret} {\n${body}\n}\n`;
}

const analyzeFragment = tsrFragmentStage(
  [
    'scene',
    'dilated',
    'previousGuide',
    'previousMoire',
    'previousTemporal',
    'coverage',
    'dilatedEdgeTex',
  ],
  'tsr_analyze_fragment',
  'TsrAnalysisResult',
  '  return tsrAnalyze(vec2<i32>(position.xy), vec2<i32>(0));',
  `fn tsrAnalyzeDilatedMotion(p: vec2<i32>, origin: vec2<i32>) -> vec2<f32> {
  return textureLoad(dilated, clamp(p, vec2<i32>(0), vec2<i32>(params.inputSize) - 1), 0).xy;
}`,
);
const dilateFragment = tsrFragmentStage(
  ['sceneTemporal'],
  'tsr_dilate_fragment',
  'TsrDilateResult',
  '  return tsrDilate(vec2<i32>(position.xy), vec2<i32>(0));',
  `fn tsrDilateSample(p: vec2<i32>, origin: vec2<i32>) -> vec4<f32> {
  return loadSceneTemporal(clamp(p, vec2<i32>(0), vec2<i32>(textureDimensions(sceneTemporal)) - 1));
}
fn tsrDilateZSample(p: vec2<i32>, origin: vec2<i32>) -> f32 {
  return tsrDeviceZ(tsrDilateSample(p, origin));
}`,
);
const reconstructFragment = tsrFragmentStage(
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
  'tsr_reconstruct_fragment',
  'TsrReconstructionResult',
  `  return tsrReconstruct(tsrReconstructionInput(vec2<u32>(position.xy), textureDimensions(previousColor)),
    textureDimensions(previousColor), vec2<i32>(0), vec2<i32>(0), vec2<i32>(0), false);`,
  `fn tsrCachedScene(p: vec2<i32>, origin: vec2<i32>) -> vec4<f32> {
  return textureLoad(scene, p, 0);
}
fn tsrLoadInputDecision(p: vec2<i32>) -> vec4<f32> { return textureLoad(decision, p, 0); }
fn tsrLoadInputDilated(p: vec2<i32>) -> vec4<f32> { return textureLoad(dilated, p, 0); }
fn tsrLoadInputDilatedEdge(p: vec2<i32>) -> vec4<f32> { return textureLoad(dilatedEdge, p, 0); }
fn tsrLoadInputDilatedEdgeB(p: vec2<i32>) -> f32 { return textureLoad(dilatedEdge, p, 0).b; }
fn tsrLoadInputSpatial(p: vec2<i32>) -> vec4<f32> { return textureLoad(spatial, p, 0); }
fn tsrCoverageGeometry(center: vec2<i32>, radius: i32, origin: vec2<i32>, column: u32) -> TsrGeometry {
  return tsrClosestTemporalAt(coverage, center, radius);
}
fn tsrSecondaryReactive(center: vec2<i32>, origin: vec2<i32>, cached: bool) -> f32 {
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
const clampFragment = tsrFragmentStage(
  ['tsrInput', 'tsrHistory'],
  'tsr_clamp_fragment',
  'TsrClampResult',
  '  let p = vec2<i32>(position.xy);\n  return tsrClamp(tsrInput, tsrHistory, p);',
);
const measureFragment = tsrFragmentStage(
  ['tsrInput', 'tsrClampedInput', 'tsrClampedHistory', 'tsrMoireError'],
  'tsr_measure_fragment',
  'TsrMeasureResult',
  '  let p = vec2<i32>(position.xy);\n  return tsrMeasure(tsrInput, tsrClampedInput, tsrClampedHistory, tsrLoadIn(tsrMoireError, p).rg, p);',
);
const rejectFragment = tsrFragmentStage(
  [
    'tsrInput',
    'tsrHistory',
    'tsrRaw',
    'tsrDelta',
    'tsrDecimate',
    'tsrResurrected',
    'tsrResurrectedRaw',
    'tsrResurrectedDelta',
  ],
  'tsr_reject_fragment',
  'TsrRejectResult',
  `  let p = vec2<i32>(position.xy);
  return tsrReject(tsrInput, tsrHistory, tsrRaw, tsrDelta, tsrDecimate, tsrResurrected,
    tsrResurrectedRaw, tsrResurrectedDelta, p);`,
);
const resurrectClampFragment = tsrFragmentStage(
  ['tsrInput', 'tsrHistory', 'tsrClampEnergy'],
  'tsr_clamp_fragment',
  'TsrClampResult',
  '  let p = vec2<i32>(position.xy);\n  return tsrClamp(tsrInput, tsrHistory, p);',
);
const resurrectMeasureFragment = tsrFragmentStage(
  ['tsrInput', 'tsrClampedInput', 'tsrClampedHistory', 'tsrClampEnergy'],
  'tsr_resurrect_measure_fragment',
  'TsrMeasureResult',
  '  let p = vec2<i32>(position.xy);\n  return tsrMeasure(tsrInput, tsrClampedInput, tsrClampedHistory, vec2<f32>(0.0), p);',
);
const resurrectGuideFragment = tsrFragmentStage(
  ['dilated', 'resurrectionGuide'],
  'tsr_resurrect_guide_fragment',
  '@location(0) vec4<f32>',
  '  return tsrResurrectGuide(vec2<i32>(position.xy));',
);
const spatialFragment = tsrFragmentStage(
  ['tsrScene', 'tsrDecision'],
  'tsr_spatial_fragment',
  '@location(0) vec4<f32>',
  '  return tsrSpatial(vec2<i32>(position.xy));',
);
const resolveFragment = tsrFragmentStage(
  ['tsrHistory'],
  'tsr_resolve_fragment',
  '@location(0) vec4<f32>',
  '  return tsrResolveHistory(vec2<i32>(position.xy));',
);
const flickerLumaFragment = tsrFragmentStage(
  ['tsrScene'],
  'tsr_flicker_luma_fragment',
  '@location(0) vec4<f32>',
  '  let exposure = tsrExposure(params.flicker.z);\n  return vec4<f32>(tsrFlickerLuma(textureLoad(tsrScene, vec2<i32>(position.xy), 0).rgb * exposure), 0.0, 0.0, 0.0);',
);
const moireClampFragment = tsrFragmentStage(
  ['moireInputTex', 'moireHistoryTex', 'moireOpaqueTex'],
  'tsr_moire_clamp_fragment',
  '@location(0) vec4<f32>',
  '  return tsrMoireClamp(moireInputTex, moireHistoryTex, moireOpaqueTex, vec2<i32>(position.xy));',
);
const moireMeasureFragment = tsrFragmentStage(
  ['moireFieldTex'],
  'tsr_moire_measure_fragment',
  '@location(0) vec4<f32>',
  '  return tsrMoireMeasure(moireFieldTex, vec2<i32>(position.xy));',
);
const moireUpdateFragment = tsrFragmentStage(
  ['moireRawTex', 'moireFieldTex', 'moireHistoryTex'],
  'tsr_moire_update_fragment',
  '@location(0) vec4<f32>',
  '  return tsrMoireUpdate(moireRawTex, moireFieldTex, moireHistoryTex, vec2<i32>(position.xy));',
);
const moireHistoryFragment = tsrFragmentStage(
  ['moireUpdateTex', 'moireFieldTex', 'moirePreviousTex', 'moireGuideTex', 'moireEdgeTex'],
  'tsr_moire_history_fragment',
  'TsrMoireHistoryResult',
  '  return tsrMoireHistory(moireUpdateTex, moireFieldTex, moirePreviousTex, moireGuideTex, moireEdgeTex,\n    vec2<i32>(position.xy));',
);
const opaqueFragment = `// UE 5.8.1 TSRMeasureFlickeringLuma: pre-fog/pre-translucency exposed GLuma in rgba8unorm.
@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var<uniform> opaqueParams: vec4<f32>;
@fragment
fn tsr_measure_opaque_fragment(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let maxScene = max(vec2<i32>(textureDimensions(scene)) - vec2<i32>(1), vec2<i32>(0));
  let scenePixel = clamp(vec2<i32>(position.xy), vec2<i32>(0), maxScene);
  let exposure = tsrExposure(opaqueParams.x);
  let gluma = tsrFlickerLuma(textureLoad(scene, scenePixel, 0).rgb * exposure);
  return vec4<f32>(gluma, 0.0, 0.0, 1.0);
}
`;

function tsrSource(stage: string, logic: string, velocity: boolean): string {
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
fn tsrPublishHalf(pixel: vec2<u32>, lane: u32, size: vec2<u32>, color: vec4<f32>) {}
`;

const halfOutput = /* wgsl */ `
@group(0) @binding(17) var halfColorOutput: texture_storage_2d<rgba16float, write>;
// Quantize each lane to match a separate read of the resolved FP16 color.
// Clamped lanes compute the border pixel to fill the last 2x2 footprint.
var<workgroup> tileColor: array<vec2<u32>, 64>;
fn tsrPublishHalf(pixel: vec2<u32>, lane: u32, size: vec2<u32>, color: vec4<f32>) {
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
fn tsrPublishHalf(pixel: vec2<u32>, lane: u32, size: vec2<u32>, color: vec4<f32>) {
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
const TSR_RECONSTRUCT_HAS_COVERAGE: bool = true;
const TSR_RECONSTRUCT_HAS_SECONDARY: bool = true;
`;

const leanReconstructCaps = /* wgsl */ `
const TSR_RECONSTRUCT_HAS_COVERAGE: bool = false;
const TSR_RECONSTRUCT_HAS_SECONDARY: bool = false;
`;

// The half-output program needs every lane to reach the box filter barrier.
const guardedReconstruct = reconstruct.replace(
  '// TSR_RECONSTRUCTION_EDGE_GUARD',
  'if (!inside) { return; }',
);
const guardedReconstructLean = reconstructLean.replace(
  '// TSR_RECONSTRUCTION_EDGE_GUARD',
  'if (!inside) { return; }',
);

export const TSR_ANALYZE_WGSL = analysisSource(analyze);
export const TSR_DILATE_WGSL = tsrSource(dilate, dilateCommon, false);
export const TSR_DILATE_VELOCITY_WGSL = tsrSource(dilate, dilateCommon, true);
export const TSR_DILATE_FRAGMENT_WGSL = tsrSource(dilateFragment, dilateCommon, false);
export const TSR_DILATE_FRAGMENT_VELOCITY_WGSL = tsrSource(dilateFragment, dilateCommon, true);
// Reconstruct consumes pre-dilated tuples from tsr-dilate, never raw scene velocity.
const reconstructSource = (stage: string, caps = fullReconstructCaps) =>
  [sceneData, common, caps, stage, reconstructCommon].join('\n');
export const TSR_RECONSTRUCT_WGSL = reconstructSource(noHalfOutput + guardedReconstruct);
export const TSR_RECONSTRUCT_HALF_WGSL = reconstructSource(halfOutput + reconstruct);
export const TSR_RECONSTRUCT_LEAN_WGSL = reconstructSource(
  noHalfOutput + guardedReconstructLean,
  leanReconstructCaps,
);
export const TSR_RECONSTRUCT_LEAN_HALF_WGSL = reconstructSource(
  halfOutputLean + reconstructLean,
  leanReconstructCaps,
);
export const TSR_OPAQUE_WGSL = `${sceneData}\n${common}\n${opaque}`;
export const TSR_ANALYZE_FRAGMENT_WGSL = analysisSource(analyzeFragment);
export const TSR_RECONSTRUCT_FRAGMENT_WGSL = reconstructSource(reconstructFragment);
// Shading rejection stages read only their declared input-resolution textures.
const rejectionSource = (stage: string) => [sceneData, common, stage, rejectCommon].join('\n');
export const TSR_CLAMP_WGSL = rejectionSource(clamp);
export const TSR_MEASURE_WGSL = rejectionSource(measure);
export const TSR_REJECT_WGSL = rejectionSource(reject);
export const TSR_REJECT_FUSED_WGSL = rejectionSource(rejectFused);
export const TSR_CLAMP_FRAGMENT_WGSL = rejectionSource(clampFragment);
export const TSR_MEASURE_FRAGMENT_WGSL = rejectionSource(measureFragment);
export const TSR_REJECT_FRAGMENT_WGSL = rejectionSource(rejectFragment);
// The resurrected guide is clamped with clampEnergy tile-ballot early-out and measured without flicker error.
export const TSR_RESURRECT_CLAMP_WGSL = rejectionSource(resurrectClamp);
export const TSR_RESURRECT_CLAMP_FRAGMENT_WGSL = rejectionSource(resurrectClampFragment);
export const TSR_RESURRECT_MEASURE_WGSL = rejectionSource(resurrectMeasure);
export const TSR_RESURRECT_MEASURE_FRAGMENT_WGSL = rejectionSource(resurrectMeasureFragment);
// UE DecimateHistory resurrection reprojection of the persistent snapshot guide.
const resurrectSource = (stage: string) => [sceneData, common, stage, resurrectCommon].join('\n');
export const TSR_RESURRECT_GUIDE_WGSL = resurrectSource(resurrectGuide);
export const TSR_RESURRECT_GUIDE_FRAGMENT_WGSL = resurrectSource(resurrectGuideFragment);
// UE TSRSpatialAntiAliasing reads scene color and the reject decision at the input lattice.
const spatialSource = (stage: string) => [sceneData, common, stage, spatialCommon].join('\n');
export const TSR_SPATIAL_WGSL = spatialSource(spatial);
export const TSR_SPATIAL_FRAGMENT_WGSL = spatialSource(spatialFragment);
// UE TSRResolveHistory downsamples the history to the output lattice.
const resolveSource = (stage: string) => [sceneData, common, stage, resolveCommon].join('\n');
export const TSR_RESOLVE_WGSL = resolveSource(resolve);
export const TSR_RESOLVE_FRAGMENT_WGSL = resolveSource(resolveFragment);
// UE MeasureFlickeringLuma reads scene color at the input lattice.
const flickerLumaSource = (stage: string) => [sceneData, common, stage].join('\n');
export const TSR_FLICKER_LUMA_WGSL = flickerLumaSource(flickerLuma);
export const TSR_FLICKER_LUMA_FRAGMENT_WGSL = flickerLumaSource(flickerLumaFragment);
// UE ComputeMoireError: fused single-pass compute + multi-pass raster fallback.
const moireSource = (stage: string) =>
  [sceneData, common, stage, rejectCommon, moireCommon].join('\n');
export const TSR_MOIRE_WGSL = moireSource(moire);
export const TSR_MOIRE_CLAMP_WGSL = moireSource(moireClamp);
export const TSR_MOIRE_MEASURE_WGSL = moireSource(moireMeasure);
export const TSR_MOIRE_UPDATE_WGSL = moireSource(moireUpdate);
export const TSR_MOIRE_HISTORY_WGSL = moireSource(moireHistory);
export const TSR_MOIRE_CLAMP_FRAGMENT_WGSL = moireSource(moireClampFragment);
export const TSR_MOIRE_MEASURE_FRAGMENT_WGSL = moireSource(moireMeasureFragment);
export const TSR_MOIRE_UPDATE_FRAGMENT_WGSL = moireSource(moireUpdateFragment);
export const TSR_MOIRE_HISTORY_FRAGMENT_WGSL = moireSource(moireHistoryFragment);
export const TSR_OPAQUE_FRAGMENT_WGSL = `${sceneData}\n${common}\n${fullscreen}\n${opaqueFragment}`;

export const TSR_RECONSTRUCT_VELOCITY_WGSL = TSR_RECONSTRUCT_WGSL;
export const TSR_RECONSTRUCT_HALF_VELOCITY_WGSL = TSR_RECONSTRUCT_HALF_WGSL;
export const TSR_RECONSTRUCT_FRAGMENT_VELOCITY_WGSL = TSR_RECONSTRUCT_FRAGMENT_WGSL;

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
@group(0) @binding(13) var<uniform> params: TsrParams;
@group(0) @binding(14) var finalColorTex: texture_2d<f32>;
@group(0) @binding(15) var<uniform> diagParams: vec4<u32>;
@group(0) @binding(16) var diagOutput: texture_storage_2d<rgba16float, write>;

fn tsrCachedScene(p: vec2<i32>, origin: vec2<i32>) -> vec4<f32> { return textureLoad(scene, p, 0); }
fn tsrLoadInputDecision(p: vec2<i32>) -> vec4<f32> { return textureLoad(decision, p, 0); }
fn tsrLoadInputDilated(p: vec2<i32>) -> vec4<f32> { return textureLoad(dilated, p, 0); }
fn tsrLoadInputDilatedEdge(p: vec2<i32>) -> vec4<f32> { return textureLoad(dilatedEdge, p, 0); }
fn tsrLoadInputDilatedEdgeB(p: vec2<i32>) -> f32 { return textureLoad(dilatedEdge, p, 0).b; }
fn tsrLoadInputSpatial(p: vec2<i32>) -> vec4<f32> { return textureLoad(spatial, p, 0); }
fn tsrCoverageGeometry(center: vec2<i32>, radius: i32, origin: vec2<i32>, column: u32) -> TsrGeometry {
  return tsrClosestTemporalAt(coverage, center, radius);
}
fn tsrSecondaryReactive(center: vec2<i32>, origin: vec2<i32>, cached: bool) -> f32 {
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
fn tsr_diagnostic_capture(@builtin(global_invocation_id) id: vec3<u32>) {
  let regionW = diagParams.z;
  let regionH = diagParams.w;
  if (id.x >= regionW || id.y >= regionH) { return; }
  let outSize = textureDimensions(finalColorTex);
  let outSizeF = vec2<f32>(outSize);
  let pixel = min(vec2<u32>(diagParams.x + id.x, diagParams.y + id.y), outSize - vec2<u32>(1u));
  let input = tsrReconstructionInput(pixel, outSize);
  let trace = tsrReconstructTrace(input, outSize, vec2<i32>(0), vec2<i32>(0), vec2<i32>(0), false);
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

export const TSR_DIAGNOSTIC_CAPTURE_WGSL = reconstructSource(diagnosticCaptureStage);
