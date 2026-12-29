import commonSource from '../common.wgsl?raw';
import depthPyramidSampleSource from '../depth-pyramid-sample.wgsl?raw';
import sceneTemporalSource from '../scene-temporal.wgsl?raw';
import singleLayerWaterSource from '../single-layer-water.wgsl?raw';
import singleLayerWaterSurfaceV1Source from '../single-layer-water-surface_v1.wgsl?raw';
import ssrRaySource from '../ssr-ray.wgsl?raw';
import ssrTraceSource from '../ssr-trace.wgsl?raw';
import standardGBufferSource from '../standard-gbuffer.wgsl?raw';
import waterReflectionCompositeSource from '../water-reflection-composite.wgsl?raw';
import waterTileClassifySource from '../water-tile-classify.wgsl?raw';
import { joinWgsl, preprocessWgslDefines, shaderSection, withoutImportPath } from './helpers.js';

const SCENE_TEMPORAL_WGSL = /*#__PURE__*/ (() =>
  sceneTemporalSource.replace(/^#define_import_path[^\n]*\n/, ''))();

// --- Authoritative Water WGSL ---

/** Single-source authoritative Single-Layer Water WGSL module (`single-layer-water.wgsl`). */
export const SINGLE_LAYER_WATER_WGSL = /*#__PURE__*/ withoutImportPath(singleLayerWaterSource);

/** Single-source authoritative `SingleLayerWaterSurfaceInput` / `SingleLayerWaterSurfaceData` ABI. */
export const SINGLE_LAYER_WATER_SURFACE_V1_WGSL = /*#__PURE__*/ withoutImportPath(
  singleLayerWaterSurfaceV1Source,
);

// --- End Wave E Authoritative Material & Surface WGSL ---

// --- Single-Layer Water Deferred Tile Classify, HZB Water SSR & Reflection Composite (RT-U01-B3) ---
const WATER_SLW_STANDARD_GBUFFER_BODY = /*#__PURE__*/ preprocessWgslDefines(
  withoutImportPath(standardGBufferSource),
  new Set(),
).replace(
  /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
  'const standardSceneNormalLayout : u32 = 1u;',
);

const WATER_SLW_DEPTH_PYRAMID_SAMPLE_BODY = /*#__PURE__*/ preprocessWgslDefines(
  withoutImportPath(depthPyramidSampleSource),
  new Set(),
);

const WATER_SLW_SSR_RAY_BODY = /*#__PURE__*/ preprocessWgslDefines(
  withoutImportPath(ssrRaySource),
  new Set(),
);

const WATER_SLW_COMMON_SSR_HELPERS_WGSL = /*#__PURE__*/ shaderSection(
  preprocessWgslDefines(withoutImportPath(commonSource), new Set()),
  'fn screenSpaceReflectionRoughnessFade(',
  'struct Mesh {',
);

const WATER_SLW_SSR_VIEW_STRUCT_WGSL = /* wgsl */ `
struct View {
  worldViewProj : mat4x4<f32>,
  inverseViewProj : mat4x4<f32>,
  temporalPreviousViewProj : mat4x4<f32>,
  temporalCurrentViewProj : mat4x4<f32>,
  temporalProjection : vec4<f32>,
  cameraPos : vec3<f32>,
  viewportWidth : f32,
  temporalPreviousCameraPos : vec4<f32>,
  ssrParams : vec4<f32>,
  ssrQuality : vec4<f32>,
  viewportHeight : f32,
  _pad0 : f32,
  _pad1 : f32,
  _pad2 : f32,
};
struct WaterSsrParams {
  historyUvScaleBias : vec4<f32>,
  historyUvClamp : vec4<f32>,
  hitColorUvScaleBias : vec4<f32>,
  hitColorUvClamp : vec4<f32>,
  hitColorParams : vec4<f32>,
};
`;

const WATER_SLW_SSR_TRACE_CLEAN = /*#__PURE__*/ preprocessWgslDefines(
  withoutImportPath(ssrTraceSource),
  new Set(),
).replace(/^@group\(\d+\)\s+@binding\(\d+\)\s+var[^\n]*\n/gm, '');

const WATER_SLW_SSR_TRACE_SHARED_BODY = /*#__PURE__*/ (() =>
  joinWgsl(
    shaderSection(WATER_SLW_SSR_TRACE_CLEAN, 'fn isFinite(', 'fn ssrSourceReactivity('),
    shaderSection(WATER_SLW_SSR_TRACE_CLEAN, 'fn ssrPreviousHitUv(', 'fn waterSsrReceiver('),
    shaderSection(
      WATER_SLW_SSR_TRACE_CLEAN,
      'fn waterHitHistoryColor(',
      'fn ssrPreviousHitUvFromRawDepth(',
    ),
    shaderSection(
      WATER_SLW_SSR_TRACE_CLEAN,
      'fn waterGBufferReceiver(',
      'fn traceWaterGBufferWorldRay(',
    ),
    shaderSection(WATER_SLW_SSR_TRACE_CLEAN, 'fn waterTiledPixel(', 'fn storeWaterReflection('),
    /* wgsl */ `
fn traceWaterGBufferDepthRay(receiver : WaterSsrReceiver, size : vec2<u32>) -> SsrRayHit {
  let direction = reflect(-receiver.toCamera, receiver.normal);
  if (dot(receiver.normal, direction) <= 0.0) { return SsrRayHit(vec2<f32>(0.0), 0.0, false); }
  return traceSsrRayAtDepth(depthPyramid, sceneDepth, view, size, receiver.origin,
    direction, 0.0, ssrStepCount(0.0), false);
}

fn storeWaterGBufferDepthReflection(
  pixelCoord : vec2<u32>,
  context : texture_2d<u32>,
  compact : bool,
) {
  let size = textureDimensions(waterOriginDepth, 0);
  if (any(pixelCoord >= size)) { return; }
  let pixel = vec2<i32>(pixelCoord);
  let receiver = waterGBufferReceiver(pixel, size, context, compact);
  var reflection = vec4<f32>(0.0);
  if (receiver.valid && screenSpaceReflectionRoughnessFade(receiver.roughness, view.ssrParams.z, false) > 0.0) {
    let hit = traceWaterGBufferDepthRay(receiver, size);
    if (hit.found) {
      reflection = waterHistoryReflection(hit, receiver.roughness);
    }
  }
  textureStore(traceOutput, pixel, reflection);
}
`,
  ))();

const WATER_SLW_SSR_TRACE_BASE_BINDINGS = /*#__PURE__*/ (() =>
  joinWgsl(
    '@group(0) @binding(0) var<uniform> view : View;',
    '@group(0) @binding(1) var<uniform> waterParams : WaterSsrParams;',
    '@group(0) @binding(2) var waterOriginDepth : texture_depth_2d;',
    '@group(0) @binding(3) var sceneDepth : texture_depth_2d;',
    '@group(0) @binding(4) var depthPyramid : texture_2d<f32>;',
    '@group(0) @binding(5) var sceneNormal : texture_2d<u32>;',
    '@group(0) @binding(6) var sceneColor : texture_2d<f32>;',
    '@group(0) @binding(7) var sceneTemporal : texture_2d<f32>;',
    '@group(0) @binding(8) var sceneColorHistory : texture_2d<f32>;',
    '@group(0) @binding(9) var<storage, read> waterTileList : array<u32>;',
    '@group(0) @binding(10) var traceOutput : texture_storage_2d<rgba16float, write>;',
  ))();

/**
 * Authoritative 8x8 Single-Layer Water GBuffer tile reset + classification compute WGSL
 * (`water_tile_reset`, `water_tile_classify_compact`, `water_tile_classify_full`),
 * aligned with UE 5.8 `SingleLayerWaterComposite.usf:283-387`.
 */
export const WATER_TILE_CLASSIFY_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(WATER_SLW_STANDARD_GBUFFER_BODY, waterTileClassifySource))();

/**
 * Authoritative tiled Single-Layer Water HZB SSR compute shader for Full Water GBuffer
 * (`ssr_water_trace_gbuffer_full_tiled_history`), tracing from `waterOriginDepth` against
 * pre-water opaque HZB `depthPyramid` and `sceneDepth`.
 */
export const WATER_SSR_TRACE_FULL_TILED_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    WATER_SLW_DEPTH_PYRAMID_SAMPLE_BODY,
    WATER_SLW_STANDARD_GBUFFER_BODY,
    SCENE_TEMPORAL_WGSL,
    WATER_SLW_SSR_VIEW_STRUCT_WGSL,
    WATER_SLW_COMMON_SSR_HELPERS_WGSL,
    WATER_SLW_SSR_RAY_BODY,
    WATER_SLW_SSR_TRACE_BASE_BINDINGS,
    WATER_SLW_SSR_TRACE_SHARED_BODY,
    /* wgsl */ `
@compute @workgroup_size(8, 8, 1)
fn ssr_water_trace_gbuffer_full_tiled_history(
  @builtin(workgroup_id) groupId : vec3<u32>,
  @builtin(local_invocation_id) localId : vec3<u32>,
) {
  storeWaterGBufferDepthReflection(waterTiledPixel(groupId, localId), sceneNormal, false);
}
`,
  ))();

/**
 * Authoritative tiled Single-Layer Water HZB SSR compute shader for Compact Water GBuffer
 * (`ssr_water_trace_gbuffer_compact_tiled_history`), adding `@binding(11) defaultGBufferB`.
 */
export const WATER_SSR_TRACE_COMPACT_TILED_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(
    WATER_SLW_DEPTH_PYRAMID_SAMPLE_BODY,
    WATER_SLW_STANDARD_GBUFFER_BODY,
    SCENE_TEMPORAL_WGSL,
    WATER_SLW_SSR_VIEW_STRUCT_WGSL,
    WATER_SLW_COMMON_SSR_HELPERS_WGSL,
    WATER_SLW_SSR_RAY_BODY,
    WATER_SLW_SSR_TRACE_BASE_BINDINGS,
    '@group(0) @binding(11) var defaultGBufferB : texture_2d<u32>;',
    WATER_SLW_SSR_TRACE_SHARED_BODY,
    /* wgsl */ `
@compute @workgroup_size(8, 8, 1)
fn ssr_water_trace_gbuffer_compact_tiled_history(
  @builtin(workgroup_id) groupId : vec3<u32>,
  @builtin(local_invocation_id) localId : vec3<u32>,
) {
  storeWaterGBufferDepthReflection(waterTiledPixel(groupId, localId), defaultGBufferB, true);
}
`,
  ))();

/**
 * Authoritative Deferred Single-Layer Water Reflection Composite WGSL
 * (`vs_water_reflection_composite`, `fs_water_reflection_composite_compact`, `fs_water_reflection_composite_full`),
 * aligned with UE 5.8 `SingleLayerWaterComposite.usf:170-278` & `SingleLayerWaterRendering.cpp:1770-1849`.
 */
export const WATER_REFLECTION_COMPOSITE_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(WATER_SLW_STANDARD_GBUFFER_BODY, waterReflectionCompositeSource))();
