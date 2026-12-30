import {
  COMMON_SSR_HELPERS_WGSL,
  DEPTH_PYRAMID_SAMPLE_BODY,
  preprocessWgsl,
  SCENE_TEMPORAL_BODY,
  STANDARD_GBUFFER_V2_BODY,
  stripBindings,
  wgslSection,
} from './hzb-ssr-common-wgsl.js';
import ssrComposeSource from './ssr-compose.wgsl?raw';
import ssrForwardSource from './ssr-forward.wgsl?raw';
import ssrRaySource from './ssr-ray.wgsl?raw';
import ssrTemporalSource from './ssr-temporal.wgsl?raw';
import ssrTraceSource from './ssr-trace.wgsl?raw';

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

const SSR_RAY_BODY = /*#__PURE__*/ (() => preprocessWgsl(ssrRaySource))();

const SSR_TRACE_COMPUTE_RAW = /*#__PURE__*/ (() =>
  stripBindings(preprocessWgsl(ssrTraceSource, { PORTABLE_FRAGMENT: false })))();
const SSR_TRACE_OPAQUE_BODY = /*#__PURE__*/ (() =>
  [
    wgslSection(SSR_TRACE_COMPUTE_RAW, 'fn isFinite(', 'fn waterReflectionWeight('),
    wgslSection(
      SSR_TRACE_COMPUTE_RAW,
      'struct SsrTraceOutput {',
      '@compute @workgroup_size(8, 8, 1)\nfn ssr_trace_compact(',
    ),
  ].join('\n'))();

/**
 * Deferred HZB SSR compute trace (`ssr_trace`), composed verbatim from
 * `depth-pyramid-sample.wgsl` + `standard-gbuffer.wgsl` + `scene-temporal.wgsl` + `ssr-ray.wgsl` + `ssr-trace.wgsl`.
 * Dense bindings:
 *   0=view(uniform), 1=sceneDepth(depth), 2=sceneNormal(u32), 3=sceneColor(f32),
 *   4=depthPyramid(f32), 5=reflectionFallback(f32), 6=sceneTemporal(f32),
 *   7=sceneColorHistory(f32), 8=traceOutput(rgba16float storage), 9=hitReactivityOutput(r32float storage).
 */
export const SSR_TRACE_COMPUTE_WGSL = /*#__PURE__*/ (() =>
  [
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
  ].join('\n'))();

const SSR_TEMPORAL_COMPUTE_RAW = /*#__PURE__*/ (() =>
  stripBindings(preprocessWgsl(ssrTemporalSource, { PORTABLE_FRAGMENT: false })))();
const SSR_TEMPORAL_OPAQUE_BODY = /*#__PURE__*/ (() =>
  wgslSection(
    SSR_TEMPORAL_COMPUTE_RAW,
    'struct SsrTemporalParams {',
    '@compute @workgroup_size(8, 8, 1)\nfn ssr_reflection_mip(',
  ).replace(/struct WaterSsrParams[\s\S]*?;\n/, ''))();

/**
 * Deferred HZB SSR temporal resolve (`ssr_temporal`), composed verbatim from `ssr-temporal.wgsl`.
 * Dense bindings:
 *   0=currentTrace, 1=currentDepth, 2=currentNormal, 3=previousHistory,
 *   4=currentTemporal, 5=params(uniform), 6=view(uniform), 7=previousSurface,
 *   8=currentHitReactivity, 9=historyOutput(rgba16float storage),
 *   10=resolvedOutput(rgba16float storage), 11=surfaceOutput(rgba8unorm storage).
 */
export const SSR_TEMPORAL_COMPUTE_WGSL = /*#__PURE__*/ (() =>
  [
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
  ].join('\n'))();

const SSR_REFLECTION_MIP_BODY = /*#__PURE__*/ (() =>
  [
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
  ].join('\n'))();

/**
 * Confidence-premultiplied SSR reflection roughness-mip reducer (`ssr_reflection_mip`).
 * Dense bindings: 0=currentTrace(f32), 1=resolvedOutput(rgba16float storage).
 */
export const SSR_REFLECTION_MIP_COMPUTE_WGSL = /*#__PURE__*/ (() =>
  [
    '@group(0) @binding(0) var currentTrace : texture_2d<f32>;',
    '@group(0) @binding(1) var resolvedOutput : texture_storage_2d<rgba16float, write>;',
    SSR_REFLECTION_MIP_BODY,
  ].join('\n'))();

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

/**
 * Deferred SSR current-frame half-res source color downsample combining the split
 * lighting HDR target with its separated indirect-specular fallback MRT before
 * `ssr-compose`. Because `reflectionFallback.rgb` is zero on sky/unlit pixels
 * and `apply_view_fog(..., true)` applies linear transmittance only, summing
 * before bilinear reduction preserves exact non-recursive scene radiance
 * without double-counting or silhouette darkening.
 * Dense bindings: 0=scene(f32), 1=reflectionFallback(f32), 2=sceneSampler(sampler).
 */
export const SSR_DEFERRED_HIT_COLOR_DOWNSAMPLE_WGSL = /* wgsl */ `
struct VertexOutput { @builtin(position) position : vec4<f32>, @location(0) uv : vec2<f32> };
@group(0) @binding(0) var scene : texture_2d<f32>;
@group(0) @binding(1) var reflectionFallback : texture_2d<f32>;
@group(0) @binding(2) var sceneSampler : sampler;
@vertex fn vs_main(@builtin(vertex_index) index : u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  let position = positions[index];
  return VertexOutput(vec4<f32>(position, 0.0, 1.0), position * vec2<f32>(0.5, -0.5) + 0.5);
}
@fragment fn fs_main(input : VertexOutput) -> @location(0) vec4<f32> {
  let base = textureSampleLevel(scene, sceneSampler, input.uv, 0.0).rgb;
  let refl = textureSampleLevel(reflectionFallback, sceneSampler, input.uv, 0.0).rgb;
  return vec4<f32>(base + refl, 1.0);
}
`;

const SSR_COMPOSE_BODY = /*#__PURE__*/ (() =>
  stripBindings(preprocessWgsl(ssrComposeSource, { PORTABLE_FRAGMENT: false }))
    .replace(
      /@id\(64008\)\s+override\s+ssrComposeEnvironment\s*:\s*bool\s*=\s*false;/,
      'const ssrComposeEnvironment : bool = true;',
    )
    .replace(/@fragment\s+fn\s+fs_ssr_compose_compact[\s\S]*$/, ''))();

/**
 * Deferred SSR compose (`vs_ssr_compose`, `fs_ssr_compose`), composed verbatim from `ssr-compose.wgsl`.
 * Uses `ssrComposeEnvironment = true` so additive blending onto `hdrColor` injects
 * `mix(fallback, screenSpecular, confidence)` with zero extra full-res output buffer.
 * Dense bindings: 0=radiance, 1=fallback, 2=response, 3=normalRoughness, 4=radianceSampler, 5=view.
 */
export const SSR_COMPOSE_WGSL = /*#__PURE__*/ (() =>
  [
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
  ].join('\n'))();

const SSR_FORWARD_BODY = /*#__PURE__*/ (() => preprocessWgsl(ssrForwardSource))();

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
export const SSR_FORWARD_HZB_WGSL = /*#__PURE__*/ buildForwardHzbSsrWgsl(false);
/** Forward HZB SSR shader (4x MSAA depth), using `ssr-ray.wgsl` + `ssr-forward.wgsl`. */
export const SSR_FORWARD_HZB_MSAA_WGSL = /*#__PURE__*/ buildForwardHzbSsrWgsl(true);

// ---------------------------------------------------------------------------
