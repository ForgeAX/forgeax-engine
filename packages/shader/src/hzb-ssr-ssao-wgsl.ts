// Single-authority WGSL composition for HZB Depth Pyramid, HZB SSR, and HDRP SSAO/GTAO.
// Every shader below is derived directly from the authoritative `.wgsl` modules in
// `packages/shader/src/` with dense `@group(0) @binding(0..N-1)` indices for Android Vulkan
// `PASSTHROUGH_SHADERS`, Dawn WebGPU, and Native wgpu.

import commonSource from './common.wgsl?raw';
import depthPyramidReduceSource from './depth-pyramid-reduce.wgsl?raw';
import depthPyramidSampleSource from './depth-pyramid-sample.wgsl?raw';
import depthPyramidSeedSource from './depth-pyramid-seed.wgsl?raw';
import hdrpSsaoSource from './hdrp-ssao.wgsl?raw';
import sceneTemporalSource from './scene-temporal.wgsl?raw';
import ssrComposeSource from './ssr-compose.wgsl?raw';
import ssrForwardSource from './ssr-forward.wgsl?raw';
import ssrRaySource from './ssr-ray.wgsl?raw';
import ssrTemporalSource from './ssr-temporal.wgsl?raw';
import ssrTraceSource from './ssr-trace.wgsl?raw';
import standardGBufferSource from './standard-gbuffer.wgsl?raw';

function preprocessWgsl(source: string, defines: Readonly<Record<string, boolean>> = {}): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  let inMultilineImport = false;
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (inMultilineImport) {
      if (trimmed.includes('}')) inMultilineImport = false;
      continue;
    }
    if (trimmed.startsWith('#define_import_path')) {
      continue;
    }
    if (trimmed.startsWith('#import')) {
      if (trimmed.includes('{') && !trimmed.includes('}')) inMultilineImport = true;
      continue;
    }
    if (trimmed.startsWith('#if ')) {
      const expr = trimmed.slice(4).trim();
      const negated = expr.startsWith('!');
      const key = negated ? expr.slice(1).trim() : expr;
      const val = Boolean(defines[key]);
      stack.push(negated ? !val : val);
      continue;
    }
    if (trimmed.startsWith('#ifdef ')) {
      const key = trimmed.slice(7).trim();
      stack.push(Boolean(defines[key]));
      continue;
    }
    if (trimmed.startsWith('#ifndef ')) {
      const key = trimmed.slice(8).trim();
      stack.push(!defines[key]);
      continue;
    }
    if (trimmed === '#else') {
      if (stack.length > 0) stack[stack.length - 1] = !stack[stack.length - 1];
      continue;
    }
    if (trimmed === '#endif') {
      stack.pop();
      continue;
    }
    if (stack.every(Boolean)) {
      out.push(line);
    }
  }
  return out.join('\n');
}

function wgslSection(source: string, startMarker: string, endMarker?: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`hzb-ssr-ssao-wgsl: missing start marker "${startMarker}"`);
  }
  if (endMarker === undefined) return source.slice(start);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (end < 0) {
    throw new Error(`hzb-ssr-ssao-wgsl: missing end marker "${endMarker}" after "${startMarker}"`);
  }
  return source.slice(start, end);
}

function stripBindings(wgsl: string): string {
  return wgsl.replace(/^@group\(\d+\)\s+@binding\(\d+\)\s+var[^\n]*\n/gm, '');
}

const DEPTH_PYRAMID_SAMPLE_BODY = preprocessWgsl(depthPyramidSampleSource);
const SCENE_TEMPORAL_BODY = preprocessWgsl(sceneTemporalSource);
const STANDARD_GBUFFER_V2_BODY = preprocessWgsl(standardGBufferSource).replace(
  /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
  'const standardSceneNormalLayout : u32 = 1u;',
);
const FULLSCREEN_COMMON_WGSL = /* wgsl */ `
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

fn fullscreen_triangle(vertex_index : u32) -> FullscreenOutput {
  var x : f32 = -1.0;
  var y : f32 = -1.0;
  if (vertex_index == 1u) { x = 3.0; }
  if (vertex_index == 2u) { y = 3.0; }
  let u : f32 = (x + 1.0) * 0.5;
  let v : f32 = 1.0 - (y + 1.0) * 0.5;
  var out : FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(u, v);
  return out;
}
`;

const COMMON_RECONSTRUCT_DEPTH_WGSL = wgslSection(
  preprocessWgsl(commonSource),
  'struct ReconstructedDepthSurface {',
  'fn sampleMaterialTextureLinear(',
);

const COMMON_SSR_HELPERS_WGSL = wgslSection(
  preprocessWgsl(commonSource),
  'fn screenSpaceReflectionRoughnessFade(',
  'struct Mesh {',
);

// ---------------------------------------------------------------------------
// 1. HZB Depth Pyramid (depth-pyramid-{sample,seed,reduce}.wgsl)
// ---------------------------------------------------------------------------

const DEPTH_PYRAMID_VIEW_STRUCT = /* wgsl */ `
struct View {
  temporalProjection : vec4<f32>,
};
`;

const DEPTH_SEED_COMPUTE_BODY = stripBindings(
  preprocessWgsl(depthPyramidSeedSource, { PORTABLE_FRAGMENT: false }),
);

const DEPTH_SEED_COMPUTE_SINGLE_BODY = DEPTH_SEED_COMPUTE_BODY.slice(
  0,
  DEPTH_SEED_COMPUTE_BODY.indexOf('fn evaluate_seed_furthest_multisampled('),
).concat(
  wgslSection(
    DEPTH_SEED_COMPUTE_BODY,
    '@compute @workgroup_size(8, 8, 1)\nfn depth_pyramid_seed(',
    '@compute @workgroup_size(8, 8, 1)\nfn depth_pyramid_seed_furthest_multisampled(',
  ),
);

/**
 * Compute HZB depth pyramid seed (`depth_pyramid_seed`, `depth_pyramid_seed_furthest`).
 * Dense bindings: 0=sourceDepth(depth), 1=pyramidOutput(r32float storage), 2=view(uniform).
 */
export const DEPTH_PYRAMID_SEED_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  DEPTH_PYRAMID_VIEW_STRUCT,
  '@group(0) @binding(0) var sourceDepth : texture_depth_2d;',
  '@group(0) @binding(1) var pyramidOutput : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(2) var<uniform> view : View;',
  DEPTH_SEED_COMPUTE_SINGLE_BODY,
].join('\n');

const DEPTH_SEED_COMPUTE_MSAA_BODY = [
  wgslSection(DEPTH_SEED_COMPUTE_BODY, 'fn isFinite(', 'fn evaluate_seed('),
  wgslSection(
    DEPTH_SEED_COMPUTE_BODY,
    'fn evaluate_seed_furthest_multisampled(',
    '@compute @workgroup_size(8, 8, 1)\nfn depth_pyramid_seed(',
  ),
  wgslSection(
    DEPTH_SEED_COMPUTE_BODY,
    '@compute @workgroup_size(8, 8, 1)\nfn depth_pyramid_seed_furthest_multisampled(',
  ),
].join('\n');

/**
 * Multisampled compute HZB seed (`depth_pyramid_seed_furthest_multisampled`, `depth_pyramid_seed_furthest_resolve_msaa`).
 * Dense bindings: 0=sourceDepthMultisampled, 1=pyramidOutput(r32float storage), 2=view(uniform).
 */
export const DEPTH_PYRAMID_SEED_MSAA_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  DEPTH_PYRAMID_VIEW_STRUCT,
  '@group(0) @binding(0) var sourceDepthMultisampled : texture_depth_multisampled_2d;',
  '@group(0) @binding(1) var pyramidOutput : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(2) var<uniform> view : View;',
  DEPTH_SEED_COMPUTE_MSAA_BODY,
].join('\n');

const DEPTH_SEED_FRAGMENT_BODY = stripBindings(
  preprocessWgsl(depthPyramidSeedSource, { PORTABLE_FRAGMENT: true }),
);

/**
 * Portable WebGL2 / fragment HZB seed (`depth_pyramid_fullscreen`, `depth_pyramid_seed_furthest_fragment`, `depth_pyramid_seed_furthest_padded_fragment`).
 * Dense bindings: 0=sourceDepth(depth), 1=view(uniform).
 */
export const DEPTH_PYRAMID_SEED_FRAGMENT_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  DEPTH_PYRAMID_VIEW_STRUCT,
  '@group(0) @binding(0) var sourceDepth : texture_depth_2d;',
  '@group(0) @binding(1) var<uniform> view : View;',
  DEPTH_SEED_FRAGMENT_BODY,
].join('\n');

const DEPTH_REDUCE_COMPUTE_RAW = stripBindings(
  preprocessWgsl(depthPyramidReduceSource, { PORTABLE_FRAGMENT: false }),
);

const DEPTH_REDUCE_SINGLE_BODY = DEPTH_REDUCE_COMPUTE_RAW.slice(
  0,
  DEPTH_REDUCE_COMPUTE_RAW.indexOf('var<workgroup> depthTile'),
);

/**
 * Compute HZB depth pyramid reduce (`depth_pyramid_reduce`, `depth_pyramid_reduce_furthest`).
 * Dense bindings: 0=sourcePyramid(f32), 1=pyramidOutput(r32float storage).
 */
export const DEPTH_PYRAMID_REDUCE_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  '@group(0) @binding(0) var sourcePyramid : texture_2d<f32>;',
  '@group(0) @binding(1) var pyramidOutput : texture_storage_2d<r32float, write>;',
  DEPTH_REDUCE_SINGLE_BODY,
].join('\n');

/**
 * Compute 3-level batched padded HZB reduce (`depth_pyramid_reduce_furthest_batch`).
 * Dense bindings: 0=sourcePyramid, 1=pyramidOutput, 2=pyramidOutput2, 3=pyramidOutput3.
 */
export const DEPTH_PYRAMID_REDUCE_BATCH_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  '@group(0) @binding(0) var sourcePyramid : texture_2d<f32>;',
  '@group(0) @binding(1) var pyramidOutput : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(2) var pyramidOutput2 : texture_storage_2d<r32float, write>;',
  '@group(0) @binding(3) var pyramidOutput3 : texture_storage_2d<r32float, write>;',
  DEPTH_REDUCE_COMPUTE_RAW,
].join('\n');

const DEPTH_REDUCE_FRAGMENT_BODY = stripBindings(
  preprocessWgsl(depthPyramidReduceSource, { PORTABLE_FRAGMENT: true }),
);

/**
 * Portable WebGL2 / fragment HZB reduce (`depth_pyramid_fullscreen`, `depth_pyramid_reduce_furthest_fragment`).
 * Dense bindings: 0=sourcePyramid(f32).
 */
export const DEPTH_PYRAMID_REDUCE_FRAGMENT_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  '@group(0) @binding(0) var sourcePyramid : texture_2d<f32>;',
  DEPTH_REDUCE_FRAGMENT_BODY,
].join('\n');

// ---------------------------------------------------------------------------
// 2. HZB Screen-Space Reflections (ssr-{ray,trace,temporal,compose,forward}.wgsl)
// ---------------------------------------------------------------------------

/**
 * Compact View UBO matching the exact field names read by `ssr-ray.wgsl`,
 * `ssr-trace.wgsl`, `ssr-temporal.wgsl`, `ssr-compose.wgsl`, and `ssr-forward.wgsl`.
 * Total byte size: 352 bytes (4 mat4 = 256 B + 6 vec4 = 96 B).
 */
export const KERNEL_SSR_VIEW_UBO_BYTES = 352;

const KERNEL_SSR_VIEW_STRUCT_WGSL = /* wgsl */ `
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
`;

const SSR_RAY_BODY = preprocessWgsl(ssrRaySource);

const SSR_TRACE_COMPUTE_RAW = stripBindings(
  preprocessWgsl(ssrTraceSource, { PORTABLE_FRAGMENT: false }),
);
const SSR_TRACE_OPAQUE_BODY = [
  wgslSection(SSR_TRACE_COMPUTE_RAW, 'fn isFinite(', 'fn waterReflectionWeight('),
  wgslSection(
    SSR_TRACE_COMPUTE_RAW,
    'struct SsrTraceOutput {',
    '@compute @workgroup_size(8, 8, 1)\nfn ssr_trace_compact(',
  ),
].join('\n');

/**
 * Deferred HZB SSR compute trace (`ssr_trace`), composed verbatim from
 * `depth-pyramid-sample.wgsl` + `standard-gbuffer.wgsl` + `scene-temporal.wgsl` + `ssr-ray.wgsl` + `ssr-trace.wgsl`.
 * Dense bindings:
 *   0=view(uniform), 1=sceneDepth(depth), 2=sceneNormal(u32), 3=sceneColor(f32),
 *   4=depthPyramid(f32), 5=reflectionFallback(f32), 6=sceneTemporal(f32),
 *   7=sceneColorHistory(f32), 8=traceOutput(rgba16float storage), 9=hitReactivityOutput(r32float storage).
 */
export const SSR_TRACE_COMPUTE_WGSL = [
  DEPTH_PYRAMID_SAMPLE_BODY,
  STANDARD_GBUFFER_V2_BODY,
  SCENE_TEMPORAL_BODY,
  KERNEL_SSR_VIEW_STRUCT_WGSL,
  COMMON_SSR_HELPERS_WGSL,
  SSR_RAY_BODY,
  '@group(0) @binding(0) var<uniform> view : View;',
  '@group(0) @binding(1) var sceneDepth : texture_depth_2d;',
  '@group(0) @binding(2) var sceneNormal : texture_2d<u32>;',
  '@group(0) @binding(3) var sceneColor : texture_2d<f32>;',
  '@group(0) @binding(4) var depthPyramid : texture_2d<f32>;',
  '@group(0) @binding(5) var reflectionFallback : texture_2d<f32>;',
  '@group(0) @binding(6) var sceneTemporal : texture_2d<f32>;',
  '@group(0) @binding(7) var sceneColorHistory : texture_2d<f32>;',
  '@group(0) @binding(8) var traceOutput : texture_storage_2d<rgba16float, write>;',
  '@group(0) @binding(9) var hitReactivityOutput : texture_storage_2d<r32float, write>;',
  SSR_TRACE_OPAQUE_BODY,
].join('\n');

const SSR_TEMPORAL_COMPUTE_RAW = stripBindings(
  preprocessWgsl(ssrTemporalSource, { PORTABLE_FRAGMENT: false }),
);
const SSR_TEMPORAL_OPAQUE_BODY = wgslSection(
  SSR_TEMPORAL_COMPUTE_RAW,
  'struct SsrTemporalParams {',
  '@compute @workgroup_size(8, 8, 1)\nfn ssr_reflection_mip(',
).replace(/struct WaterSsrParams[\s\S]*?;\n/, '');

/**
 * Deferred HZB SSR temporal resolve (`ssr_temporal`), composed verbatim from `ssr-temporal.wgsl`.
 * Dense bindings:
 *   0=currentTrace, 1=currentDepth, 2=currentNormal, 3=previousHistory,
 *   4=currentTemporal, 5=params(uniform), 6=view(uniform), 7=previousSurface,
 *   8=currentHitReactivity, 9=historyOutput(rgba16float storage),
 *   10=resolvedOutput(rgba16float storage), 11=surfaceOutput(rgba8unorm storage).
 */
export const SSR_TEMPORAL_COMPUTE_WGSL = [
  STANDARD_GBUFFER_V2_BODY,
  SCENE_TEMPORAL_BODY,
  KERNEL_SSR_VIEW_STRUCT_WGSL,
  '@group(0) @binding(0) var currentTrace : texture_2d<f32>;',
  '@group(0) @binding(1) var currentDepth : texture_depth_2d;',
  '@group(0) @binding(2) var currentNormal : texture_2d<u32>;',
  '@group(0) @binding(3) var previousHistory : texture_2d<f32>;',
  '@group(0) @binding(4) var currentTemporal : texture_2d<f32>;',
  '@group(0) @binding(5) var<uniform> params : SsrTemporalParams;',
  '@group(0) @binding(6) var<uniform> view : View;',
  '@group(0) @binding(7) var previousSurface : texture_2d<f32>;',
  '@group(0) @binding(8) var currentHitReactivity : texture_2d<f32>;',
  '@group(0) @binding(9) var historyOutput : texture_storage_2d<rgba16float, write>;',
  '@group(0) @binding(10) var resolvedOutput : texture_storage_2d<rgba16float, write>;',
  '@group(0) @binding(11) var surfaceOutput : texture_storage_2d<rgba8unorm, write>;',
  SSR_TEMPORAL_OPAQUE_BODY,
].join('\n');

const SSR_REFLECTION_MIP_BODY = [
  wgslSection(
    SSR_TEMPORAL_COMPUTE_RAW,
    'fn evaluateSsrReflectionMip(',
    'struct NeighborhoodBounds {',
  ),
  wgslSection(
    SSR_TEMPORAL_COMPUTE_RAW,
    '@compute @workgroup_size(8, 8, 1)\nfn ssr_reflection_mip(',
    'fn waterWorkingColor(',
  ),
].join('\n');

/**
 * Confidence-premultiplied SSR reflection roughness-mip reducer (`ssr_reflection_mip`).
 * Dense bindings: 0=currentTrace(f32), 1=resolvedOutput(rgba16float storage).
 */
export const SSR_REFLECTION_MIP_COMPUTE_WGSL = [
  '@group(0) @binding(0) var currentTrace : texture_2d<f32>;',
  '@group(0) @binding(1) var resolvedOutput : texture_storage_2d<rgba16float, write>;',
  SSR_REFLECTION_MIP_BODY,
].join('\n');

/**
 * Half-res linear scene color downsample / previous-frame scene color history snapshot
 * (`vs_main` / `fs_main`), matching `ssr/scene-color-input.ts`.
 * Dense bindings: 0=scene(f32), 1=sceneSampler(sampler).
 */
export const SSR_HIT_COLOR_DOWNSAMPLE_WGSL = /* wgsl */ `
struct VertexOutput { @builtin(position) position : vec4<f32>, @location(0) uv : vec2<f32> };
@group(0) @binding(0) var scene : texture_2d<f32>;
@group(0) @binding(1) var sceneSampler : sampler;
@vertex fn vs_main(@builtin(vertex_index) index : u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  let position = positions[index];
  return VertexOutput(vec4<f32>(position, 0.0, 1.0), position * vec2<f32>(0.5, -0.5) + 0.5);
}
@fragment fn fs_main(input : VertexOutput) -> @location(0) vec4<f32> {
  return textureSampleLevel(scene, sceneSampler, input.uv, 0.0);
}
`;

const SSR_COMPOSE_BODY = stripBindings(
  preprocessWgsl(ssrComposeSource, { PORTABLE_FRAGMENT: false }),
)
  .replace(
    /@id\(64008\)\s+override\s+ssrComposeEnvironment\s*:\s*bool\s*=\s*false;/,
    'const ssrComposeEnvironment : bool = true;',
  )
  .replace(/@fragment\s+fn\s+fs_ssr_compose_compact[\s\S]*$/, '');

/**
 * Deferred SSR compose (`vs_ssr_compose`, `fs_ssr_compose`), composed verbatim from `ssr-compose.wgsl`.
 * Uses `ssrComposeEnvironment = true` so additive blending onto `hdrColor` injects
 * `mix(fallback, screenSpecular, confidence)` with zero extra full-res output buffer.
 * Dense bindings: 0=radiance, 1=fallback, 2=response, 3=normalRoughness, 4=radianceSampler, 5=view.
 */
export const SSR_COMPOSE_WGSL = [
  STANDARD_GBUFFER_V2_BODY,
  KERNEL_SSR_VIEW_STRUCT_WGSL,
  COMMON_SSR_HELPERS_WGSL,
  '@group(0) @binding(0) var radiance : texture_2d<f32>;',
  '@group(0) @binding(1) var fallback : texture_2d<f32>;',
  '@group(0) @binding(2) var response : texture_2d<f32>;',
  '@group(0) @binding(3) var normalRoughness : texture_2d<u32>;',
  '@group(0) @binding(4) var radianceSampler : sampler;',
  '@group(0) @binding(5) var<uniform> view : View;',
  SSR_COMPOSE_BODY,
].join('\n');

const SSR_FORWARD_BODY = preprocessWgsl(ssrForwardSource);

function buildForwardHzbSsrWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return [
    DEPTH_PYRAMID_SAMPLE_BODY,
    KERNEL_SSR_VIEW_STRUCT_WGSL,
    COMMON_SSR_HELPERS_WGSL,
    SSR_RAY_BODY,
    SSR_FORWARD_BODY,
    /* wgsl */ `
struct ForwardSsrExtra {
  inv_view : mat4x4<f32>,
  // x: intensity, y: normalMode (0=view, 1=view-packed, 2=world), z: useHistory (0/1), w: unused
  params : vec4<f32>,
};
struct VsOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) i : u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}
@group(0) @binding(0) var<uniform> u_view : View;
@group(0) @binding(1) var<uniform> u_extra : ForwardSsrExtra;
@group(0) @binding(2) var t_color : texture_2d<f32>;
@group(0) @binding(3) var t_depth : ${depthType};
@group(0) @binding(4) var t_hzb : texture_2d<f32>;
@group(0) @binding(5) var t_normal : texture_2d<f32>;
@group(0) @binding(6) var t_rough : texture_2d<f32>;
@group(0) @binding(7) var t_history_color : texture_2d<f32>;

@fragment
fn fs_main(in : VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth <= 0.0) { return base_col; }

  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) { return base_col; }
  let n_mode = u32(u_extra.params.y + 0.5);
  var world_n = raw_n;
  if (n_mode == 0u) {
    world_n = (u_extra.inv_view * vec4<f32>(raw_n, 0.0)).xyz;
  } else if (n_mode == 1u) {
    world_n = (u_extra.inv_view * vec4<f32>(raw_n * 2.0 - vec3<f32>(1.0), 0.0)).xyz;
  }
  let wn_len = length(world_n);
  if (wn_len < 1e-4) { return base_col; }
  world_n = world_n / wn_len;

  let r_dims = vec2<i32>(textureDimensions(t_rough, 0));
  let rp = clamp(vec2<i32>(in.uv * vec2<f32>(r_dims)), vec2<i32>(0), r_dims - vec2<i32>(1));
  let roughness = saturate(textureLoad(t_rough, rp, 0).r);
  let max_rough = max(u_view.ssrParams.z, 0.05);
  let fade = screenSpaceReflectionRoughnessFade(roughness, max_rough, u_view.ssrQuality.w > 0.0);
  if (fade <= 0.0) { return base_col; }

  let uv = (vec2<f32>(dp) + 0.5) / vec2<f32>(d_dims);
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp_h = u_view.inverseViewProj * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);
  let to_cam = normalize(u_view.cameraPos - wp);

  var refl = vec4<f32>(0.0);
  if (u_extra.params.z > 0.5) {
    refl = forwardSsrOpaque(t_hzb, t_history_color, u_view, wp, world_n, to_cam, roughness);
  } else {
    let hit = traceForwardReflection(t_hzb, u_view, wp, world_n, to_cam, roughness, true);
    if (hit.found) {
      let conf = fade * ssrVignette(hit.uv);
      refl = vec4<f32>(sampleSsrSceneColor(t_color, hit.uv) * conf, conf);
    }
  }
  if (refl.a <= 0.0) { return base_col; }
  let ndotv = saturate(dot(world_n, to_cam));
  let fresnel = 0.08 + 0.92 * pow(1.0 - ndotv, 5.0);
  let weight = clamp(refl.a * fresnel * u_extra.params.x, 0.0, 0.95);
  let refl_rgb = refl.rgb / max(refl.a, 1e-6);
  return vec4<f32>(mix(base_col.rgb, refl_rgb, weight), base_col.a);
}
`,
  ].join('\n');
}

/** Forward HZB SSR shader (single-sample depth), using `ssr-ray.wgsl` + `ssr-forward.wgsl`. */
export const SSR_FORWARD_HZB_WGSL = buildForwardHzbSsrWgsl(false);
/** Forward HZB SSR shader (4x MSAA depth), using `ssr-ray.wgsl` + `ssr-forward.wgsl`. */
export const SSR_FORWARD_HZB_MSAA_WGSL = buildForwardHzbSsrWgsl(true);

// ---------------------------------------------------------------------------
// 3. HDRP SSAO & GTAO (hdrp-ssao.wgsl + hdrp-gtao-compute.wgsl)
// ---------------------------------------------------------------------------

const HDRP_SSAO_CLEAN = stripBindings(preprocessWgsl(hdrpSsaoSource));

const HDRP_SSAO_STRUCT_AND_VS = [
  wgslSection(HDRP_SSAO_CLEAN, 'struct SsaoUniform {', 'fn ssaoSurfaceValid('),
  wgslSection(HDRP_SSAO_CLEAN, 'struct SsaoVsOut {', 'fn gtaoSliceIntegral('),
].join('\n');

const HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS = wgslSection(
  HDRP_SSAO_CLEAN,
  'struct ScreenSsaoUniform {',
  'fn screenSsaoNormalData(',
);

export function buildForwardSsaoUpsampleWgsl(fragment: string): string {
  return [
    FULLSCREEN_COMMON_WGSL,
    HDRP_SSAO_STRUCT_AND_VS,
    wgslSection(
      HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
      'struct ScreenSsaoUniform {',
      'fn screenSsaoPositionAtDistance(',
    ),
    fragment,
  ].join('\n');
}

const HDRP_SCREEN_SSAO_NORMAL_DATA = wgslSection(
  HDRP_SSAO_CLEAN,
  'fn screenSsaoNormalData(',
  'fn screenSsaoDownsample(',
);

const HDRP_SCREEN_SSAO_DOWNSAMPLE = wgslSection(
  HDRP_SSAO_CLEAN,
  'fn screenSsaoDownsample(',
  'fn screenSsaoPattern(',
);

const HDRP_SCREEN_SSAO_CORE = wgslSection(
  HDRP_SSAO_CLEAN,
  'fn screenSsaoPattern(',
  '@fragment\nfn fs_ssao_full_depth(',
);

/**
 * Deferred HDRP Screen SSAO full-normal (`vs_ssao`, `fs_ssao_full_normal`),
 * consuming GBuffer `gbuffer_normal` (`rg32uint`), `hdr_depth`, and shared HZB `ssaoFurthestDepth`.
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=gbuffer_normal(u32), 3=ssaoFurthestDepth(f32).
 */
export const HDRP_SCREEN_SSAO_FULL_NORMAL_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  STANDARD_GBUFFER_V2_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;',
  '@group(0) @binding(3) var ssaoFurthestDepth : texture_2d<f32>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_SCREEN_SSAO_NORMAL_DATA,
  wgslSection(HDRP_SCREEN_SSAO_CORE, 'fn screenSsaoPattern(', 'fn screenSsaoCombine('),
  wgslSection(HDRP_SCREEN_SSAO_CORE, 'fn screenSsaoQuad('),
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_ssao_full_normal(',
    '@fragment\nfn fs_ssao_full_normal_upsample(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen SSAO half-res setup (`vs_ssao`, `fs_ssao_setup`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=gbuffer_normal(u32).
 */
export const HDRP_SCREEN_SSAO_SETUP_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  STANDARD_GBUFFER_V2_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenAoResolvedAtPixel(',
  ),
  HDRP_SCREEN_SSAO_NORMAL_DATA,
  wgslSection(
    HDRP_SCREEN_SSAO_DOWNSAMPLE,
    'fn screenSsaoDownsample(',
    '@fragment\nfn fs_ssao_setup_coarse(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen SSAO quarter-res coarse setup (`vs_ssao`, `fs_ssao_setup_coarse`).
 * Dense bindings: 0=screenSsao(uniform), 1=ssaoSetup(f32).
 */
export const HDRP_SCREEN_SSAO_SETUP_COARSE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var ssaoSetup : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoDepthData(',
  ),
  wgslSection(
    HDRP_SCREEN_SSAO_DOWNSAMPLE,
    'fn screenSsaoDownsample(',
    '@fragment\nfn fs_ssao_setup(',
  ),
  wgslSection(
    HDRP_SCREEN_SSAO_DOWNSAMPLE,
    '@fragment\nfn fs_ssao_setup_coarse(',
    '@fragment\nfn fs_ssao_setup_depth(',
  ),
].join('\n');

/**
 * Forward Screen SSAO half-res depth-only setup (`vs_ssao`, `fs_ssao_setup_depth`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth).
 */
export const HDRP_SCREEN_SSAO_SETUP_DEPTH_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenAoResolvedAtPixel(',
  ),
  wgslSection(
    HDRP_SCREEN_SSAO_DOWNSAMPLE,
    'fn screenSsaoDownsample(',
    '@fragment\nfn fs_ssao_setup(',
  ),
  wgslSection(HDRP_SCREEN_SSAO_DOWNSAMPLE, '@fragment\nfn fs_ssao_setup_depth('),
].join('\n');

/**
 * Deferred HDRP Screen SSAO coarse (`vs_ssao`, `fs_ssao_coarse`).
 * Dense bindings: 0=screenSsao(uniform), 1=ssaoSetup(f32), 2=ssaoFurthestDepth(f32).
 */
export const HDRP_SCREEN_SSAO_COARSE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var ssaoSetup : texture_2d<f32>;',
  '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoDepthData(',
  ),
  wgslSection(HDRP_SCREEN_SSAO_CORE, 'fn screenSsaoPattern(', 'fn screenSsaoCombine('),
  wgslSection(HDRP_SCREEN_SSAO_CORE, 'fn screenSsaoQuad('),
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_ssao_coarse(',
    '@fragment\nfn fs_ssao_coarse_upsample(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen SSAO coarse with quarter-res upsample (`vs_ssao`, `fs_ssao_coarse_upsample`).
 * Dense bindings: 0=screenSsao(uniform), 1=ssaoSetup(f32), 2=ssaoFurthestDepth(f32),
 *                 3=ssaoCoarseSetup(f32), 4=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_SSAO_COARSE_UPSAMPLE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var ssaoSetup : texture_2d<f32>;',
  '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  '@group(0) @binding(3) var ssaoCoarseSetup : texture_2d<f32>;',
  '@group(0) @binding(4) var ssaoCoarseVisibility : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoDepthData(',
  ),
  HDRP_SCREEN_SSAO_CORE,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_ssao_coarse_upsample(',
    '@fragment\nfn fs_ssao_full_depth_upsample(',
  ),
].join('\n');

/**
 * Forward Screen SSAO full-depth with half-res coarse upsample (`vs_ssao`, `fs_ssao_full_depth_upsample`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoFurthestDepth(f32),
 *                 3=ssaoCoarseSetup(f32), 4=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_SSAO_FULL_DEPTH_UPSAMPLE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  '@group(0) @binding(3) var ssaoCoarseSetup : texture_2d<f32>;',
  '@group(0) @binding(4) var ssaoCoarseVisibility : texture_2d<f32>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_SCREEN_SSAO_CORE,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_ssao_full_depth_upsample(',
    '@fragment\nfn fs_ssao_smooth(',
  ),
].join('\n');

/**
 * Screen SSAO plane-predicted 5x5 depth-aware smooth filter (`vs_ssao`, `fs_ssao_smooth`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_SSAO_SMOOTH_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, '@fragment\nfn fs_ssao_smooth(', 'fn screenAoPixel('),
].join('\n');

/**
 * Deferred HDRP Screen SSAO full-normal with coarse upsample (`vs_ssao`, `fs_ssao_full_normal_upsample`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=gbuffer_normal(u32),
 *                 3=ssaoFurthestDepth(f32), 4=ssaoCoarseSetup(f32), 5=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_SSAO_FULL_NORMAL_UPSAMPLE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  STANDARD_GBUFFER_V2_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;',
  '@group(0) @binding(3) var ssaoFurthestDepth : texture_2d<f32>;',
  '@group(0) @binding(4) var ssaoCoarseSetup : texture_2d<f32>;',
  '@group(0) @binding(5) var ssaoCoarseVisibility : texture_2d<f32>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_SCREEN_SSAO_NORMAL_DATA,
  HDRP_SCREEN_SSAO_CORE,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_ssao_full_normal_upsample(',
    '@fragment\nfn fs_ssao_coarse(',
  ),
].join('\n');

const HDRP_GTAO_RAW_DEPTH_SECTION = wgslSection(
  HDRP_SSAO_CLEAN,
  'fn screenAoPixel(',
  'fn screenGtaoNormal(',
);

const HDRP_GTAO_RAW_SECTION = wgslSection(
  HDRP_SSAO_CLEAN,
  'fn screenAoPixel(',
  'fn screenGtaoDepthAt(',
);

/**
 * Deferred HDRP Screen GTAO depth-only raw calculation (`vs_ssao`, `fs_gtao_depth`),
 * consuming `hdr_depth` and shared HZB `ssaoFurthestDepth` (no GBuffer normals).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoFurthestDepth(f32).
 */
export const HDRP_SCREEN_GTAO_DEPTH_RASTER_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_GTAO_RAW_DEPTH_SECTION,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_gtao_depth(',
    '@compute @workgroup_size(8, 8)\nfn cs_gtao_depth(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen GTAO depth-only compute calculation (`cs_gtao_depth`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoFurthestDepth(f32),
 *                 3=gtaoRawOutput(rgba8unorm storage).
 */
export const HDRP_SCREEN_GTAO_DEPTH_COMPUTE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoFurthestDepth : texture_2d<f32>;',
  '@group(0) @binding(3) var gtaoRawOutput : texture_storage_2d<rgba8unorm, write>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_GTAO_RAW_DEPTH_SECTION,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@compute @workgroup_size(8, 8)\nfn cs_gtao_depth(',
    '@fragment\nfn fs_gtao_normal(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen GTAO raw calculation (`vs_ssao`, `fs_gtao_normal`, `cs_gtao_normal`),
 * consuming GBuffer `gbuffer_normal` (`rg32uint`), `hdr_depth`, and shared HZB `ssaoFurthestDepth`.
 * Dense bindings (raster): 0=screenSsao(uniform), 1=hdr_depth(depth), 2=gbuffer_normal(u32), 3=ssaoFurthestDepth(f32).
 */
export const HDRP_SCREEN_GTAO_NORMAL_RASTER_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  STANDARD_GBUFFER_V2_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;',
  '@group(0) @binding(3) var ssaoFurthestDepth : texture_2d<f32>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_SCREEN_SSAO_NORMAL_DATA,
  HDRP_GTAO_RAW_SECTION,
  wgslSection(
    HDRP_SSAO_CLEAN,
    '@fragment\nfn fs_gtao_normal(',
    '@compute @workgroup_size(8, 8)\nfn cs_gtao_normal(',
  ),
].join('\n');

/**
 * Deferred HDRP Screen GTAO compute calculation (`cs_gtao_normal`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=gbuffer_normal(u32),
 *                 3=ssaoFurthestDepth(f32), 4=gtaoRawOutput(rgba8unorm storage).
 */
export const HDRP_SCREEN_GTAO_NORMAL_COMPUTE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  STANDARD_GBUFFER_V2_BODY,
  COMMON_RECONSTRUCT_DEPTH_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var gbuffer_normal : texture_2d<u32>;',
  '@group(0) @binding(3) var ssaoFurthestDepth : texture_2d<f32>;',
  '@group(0) @binding(4) var gtaoRawOutput : texture_storage_2d<rgba8unorm, write>;',
  HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
  HDRP_SCREEN_SSAO_NORMAL_DATA,
  HDRP_GTAO_RAW_SECTION,
  wgslSection(HDRP_SSAO_CLEAN, '@compute @workgroup_size(8, 8)\nfn cs_gtao_normal('),
].join('\n');

/**
 * HDRP Screen GTAO spatial bilateral filter (`vs_ssao`, `fs_gtao_spatial`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_GTAO_SPATIAL_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoPixel(', 'fn screenGtaoHorizon('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenGtaoDepthAt(', 'fn screenAoBilinear('),
].join('\n');

/**
 * HDRP Screen GTAO temporal filter with camera-only motion (`vs_ssao`, `fs_gtao_temporal`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32), 3=gtaoPrevious(f32).
 */
export const HDRP_SCREEN_GTAO_TEMPORAL_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  '@group(0) @binding(3) var gtaoPrevious : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoPixel(', 'fn screenGtaoHorizon('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoBilinear(', 'fn screenGtaoPackedMotion('),
].join('\n');

/**
 * HDRP Screen GTAO temporal filter with GBuffer scene-data temporal velocity (`vs_ssao`, `fs_gtao_temporal_scene_data`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32),
 *                 3=gtaoPrevious(f32), 4=gtaoSceneData(f32).
 */
export const HDRP_SCREEN_GTAO_TEMPORAL_SCENE_DATA_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  '@group(0) @binding(3) var gtaoPrevious : texture_2d<f32>;',
  '@group(0) @binding(4) var gtaoSceneData : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoPixel(', 'fn screenGtaoHorizon('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoBilinear(', '@fragment\nfn fs_gtao_temporal('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenGtaoSceneDataMotion(', '@fragment\nfn fs_gtao_resolve('),
].join('\n');

/**
 * HDRP Screen GTAO temporal filter with packed `r32uint` velocity (`vs_ssao`, `fs_gtao_temporal_velocity`).
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32),
 *                 3=gtaoPrevious(f32), 4=gtaoVelocity(u32).
 */
export const HDRP_SCREEN_GTAO_TEMPORAL_VELOCITY_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  SCENE_TEMPORAL_BODY,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  '@group(0) @binding(3) var gtaoPrevious : texture_2d<f32>;',
  '@group(0) @binding(4) var gtaoVelocity : texture_2d<u32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoPixel(', 'fn screenGtaoHorizon('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoBilinear(', '@fragment\nfn fs_gtao_temporal('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenGtaoPackedMotion(', 'fn screenGtaoSceneDataMotion('),
].join('\n');

/**
 * Screen GTAO depth-aware 4-tap bilateral upsample (`vs_ssao`, `fs_gtao_resolve`),
 * used only when `downsample === true`.
 * Dense bindings: 0=screenSsao(uniform), 1=hdr_depth(depth), 2=ssaoCoarseVisibility(f32).
 */
export const HDRP_SCREEN_GTAO_RESOLVE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> screenSsao : ScreenSsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoCoarseVisibility : texture_2d<f32>;',
  wgslSection(
    HDRP_SCREEN_SSAO_STRUCT_AND_HELPERS,
    'struct ScreenSsaoUniform {',
    'fn screenSsaoPositionAtDistance(',
  ),
  wgslSection(HDRP_SSAO_CLEAN, 'fn screenAoPixel(', 'fn screenGtaoHorizon('),
  wgslSection(HDRP_SSAO_CLEAN, '@fragment\nfn fs_gtao_resolve(', '@fragment\nfn fs_gtao_depth('),
].join('\n');

// Forward-path depth-only HDRP SSAO (UE bandwidth-cut #3498: half-res rgba8unorm
// visibility + packed octahedral world normal -> 5x5 bilateral blur -> r8unorm,
// preserving #5763 exact half-texel-center depth reconstruction).
const HDRP_DEPTH_CALC_BASE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> ssao_uniform : SsaoUniform;',
  '@group(0) @binding(1) var<uniform> ssao_kernel : array<vec4<f32>, 64>;',
  '@group(0) @binding(2) var ssao_noise_texture : texture_2d<f32>;',
  '@group(0) @binding(3) var ssao_noise_sampler : sampler;',
  '@group(0) @binding(4) var hdr_depth : texture_depth_2d;',
  wgslSection(HDRP_SSAO_CLEAN, 'fn ssaoDepth(', 'struct SsaoVsOut {'),
  wgslSection(HDRP_SSAO_CLEAN, 'fn gtaoSliceIntegral(', 'fn gtaoVisibility('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn ssaoAxisDelta(', 'fn hemisphereVisibility('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn hemisphereVisibilityAt(', 'fn gtaoRawVisibility('),
  wgslSection(HDRP_SSAO_CLEAN, 'fn ssaoIntensity(', 'fn ssaoBlurDepth('),
].join('\n');

/**
 * Forward HDRP depth-only AO calc (`vs_ssao`, `fs_ssao_calc_depth`), outputting
 * `rgba8unorm` (R = visibility, GB = encoded world normal, A = 1.0) per `#3498`
 * and preserving `#5763` half-texel-center depth reconstruction.
 * Dense bindings: 0=ssao_uniform, 1=ssao_kernel, 2=ssao_noise_texture, 3=ssao_noise_sampler, 4=hdr_depth.
 */
export const HDRP_SSAO_DEPTH_CALC_WGSL = HDRP_DEPTH_CALC_BASE_WGSL;

/** Multisampled depth variant of `HDRP_SSAO_DEPTH_CALC_WGSL` (4x MSAA forward depth). */
export const HDRP_SSAO_DEPTH_CALC_MSAA_WGSL = HDRP_DEPTH_CALC_BASE_WGSL.replace(
  'var hdr_depth : texture_depth_2d;',
  'var hdr_depth : texture_depth_multisampled_2d;',
);

const HDRP_DEPTH_BLUR_BASE_WGSL = [
  FULLSCREEN_COMMON_WGSL,
  HDRP_SSAO_STRUCT_AND_VS,
  '@group(0) @binding(0) var<uniform> ssao_uniform : SsaoUniform;',
  '@group(0) @binding(1) var hdr_depth : texture_depth_2d;',
  '@group(0) @binding(2) var ssaoRaw : texture_2d<f32>;',
  wgslSection(HDRP_SSAO_CLEAN, 'fn ssaoDepth(', 'struct SsaoVsOut {'),
  wgslSection(HDRP_SSAO_CLEAN, 'fn ssaoBlurDepth(', 'fn ssaoViewZ('),
].join('\n');

/**
 * Forward HDRP 5x5 depth-plane bilateral blur (`vs_ssao`, `fs_ssao_blur_depth`) -> `r8unorm`.
 * Dense bindings: 0=ssao_uniform, 1=hdr_depth, 2=ssaoRaw.
 */
export const HDRP_SSAO_DEPTH_BLUR_WGSL = HDRP_DEPTH_BLUR_BASE_WGSL;

/** Multisampled depth variant of `HDRP_SSAO_DEPTH_BLUR_WGSL`. */
export const HDRP_SSAO_DEPTH_BLUR_MSAA_WGSL = HDRP_DEPTH_BLUR_BASE_WGSL.replace(
  'var hdr_depth : texture_depth_2d;',
  'var hdr_depth : texture_depth_multisampled_2d;',
);

/**
 * Forward HDRP AO modulate pass (`vs_ssao`, `fs_ao_modulate`) for forward scenes without
 * `forwardScreenShadow` (when `forwardScreenShadow` is active, AO is packed into channel A per `#5353`).
 * Dense bindings: 0=t_hdr, 1=t_ao, 2=s_lin.
 */
export const HDRP_AO_MODULATE_WGSL = /* wgsl */ `
${FULLSCREEN_COMMON_WGSL}
@group(0) @binding(0) var t_hdr : texture_2d<f32>;
@group(0) @binding(1) var t_ao : texture_2d<f32>;
@group(0) @binding(2) var s_lin : sampler;

@vertex
fn vs_ssao(@builtin(vertex_index) vertex_index : u32) -> FullscreenOutput {
  return fullscreen_triangle(vertex_index);
}

@fragment
fn fs_ao_modulate(in : FullscreenOutput) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_hdr, 0));
  let px = clamp(vec2<i32>(in.position.xy), vec2<i32>(0), dims - 1);
  let hdr = textureLoad(t_hdr, px, 0);
  let ao = textureSampleLevel(t_ao, s_lin, in.uv, 0.0).r;
  return vec4<f32>(hdr.rgb * ao, hdr.a);
}
`;
