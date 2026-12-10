// Dedicated Post-Opaque, Pre-Cloud/Pre-Transparent Opaque Fog Pass (`addOpaqueFogPasses`):
//   - Restores `9f09ae2490~1:packages/render/src/pipeline/analytic-fog-pass.ts` and
//     `7122a08ab8~1:packages/shader/src/analytic-fog.wgsl` on `KernelRenderGraph`
//   - Two exclusive modes:
//       1. Full Atmosphere active -> `atmosphere-opaque-composition` (`atmosphere-compose.wgsl`):
//          fast aerial single draw (`one + src-alpha`) or full RGB two draws
//          (`extinction: zero + src`, `inscatter: one + one`).
//       2. Standalone Analytic Fog -> `analytic-fog`:
//          1x (`fs_main`, `@binding(1) scene_depth`) or 4x MSAA (`fs_msaa` with
//          `@builtin(sample_index)`, `@binding(2) scene_depth_msaa` BEFORE MSAA resolve);
//          blend `color: one + one-minus-src-alpha, alpha: zero + one`.
//   - Exports `forwardOpaqueFogSplit` (`main` -> `addOpaqueFogPasses` -> `main-unfogged`) and
//     infinite Reverse-Z safe depth linearizer (`DTL-P0-6`).

import { ATMOSPHERE_COMPOSE_MSAA_WGSL, ATMOSPHERE_COMPOSE_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi, KernelColorTargetDesc } from '../contract.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphColorAttachment,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from '../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../handles.js';
import { extractProjectionNearFar } from './depth-pyramid.js';
import {
  ATMOSPHERE_COMPOSITION_PASS_NAME,
  ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY,
  type KernelGraphAtmosphereBundle,
  readGraphAtmosphereBundle,
} from './features/atmosphere-sky-feature.js';
import { kernelMat4Invert } from './math.js';
import type { KernelStandardPipelineFrame } from './types.js';

export const OPAQUE_FOG_FEATURE_NAME = 'kernel.opaque-fog';
const ANALYTIC_FOG_STAGE_LABEL = 'analytic-fog';

export { ANALYTIC_FOG_STAGE_LABEL as ANALYTIC_FOG_PASS_NAME };
export const ATMOSPHERE_OPAQUE_COMPOSITION_PASS_NAME = ATMOSPHERE_COMPOSITION_PASS_NAME;
export const ANALYTIC_FOG_POST_PROCESS_ID = 'forgeax.analytic-fog';

/** Canonical `struct View` size matching `@forgeax/engine-shader` `common.wgsl` (1408 B). */
const VIEW_UNIFORM_FLOATS = 352;

/** Premultiplied alpha blend for standalone `analytic-fog`: `out = fog.rgb + dst.rgb * (1 - fog.a)`. */
export const ANALYTIC_FOG_BLEND_STATE: GPUBlendState = Object.freeze({
  color: Object.freeze({
    operation: 'add' as GPUBlendOperation,
    srcFactor: 'one' as GPUBlendFactor,
    dstFactor: 'one-minus-src-alpha' as GPUBlendFactor,
  }),
  alpha: Object.freeze({
    operation: 'add' as GPUBlendOperation,
    srcFactor: 'zero' as GPUBlendFactor,
    dstFactor: 'one' as GPUBlendFactor,
  }),
});

/** Multiplicative extinction blend for full RGB `atmosphere-opaque-composition` draw 1. */
export const ATMOSPHERE_EXTINCTION_BLEND_STATE: GPUBlendState = Object.freeze({
  color: Object.freeze({
    operation: 'add' as GPUBlendOperation,
    srcFactor: 'zero' as GPUBlendFactor,
    dstFactor: 'src' as GPUBlendFactor,
  }),
  alpha: Object.freeze({
    operation: 'add' as GPUBlendOperation,
    srcFactor: 'zero' as GPUBlendFactor,
    dstFactor: 'one' as GPUBlendFactor,
  }),
});

/** Additive inscatter blend for full RGB `atmosphere-opaque-composition` draw 2. */
export const ATMOSPHERE_INSCATTER_BLEND_STATE: GPUBlendState = Object.freeze({
  color: Object.freeze({
    operation: 'add' as GPUBlendOperation,
    srcFactor: 'one' as GPUBlendFactor,
    dstFactor: 'one' as GPUBlendFactor,
  }),
  alpha: Object.freeze({
    operation: 'add' as GPUBlendOperation,
    srcFactor: 'zero' as GPUBlendFactor,
    dstFactor: 'one' as GPUBlendFactor,
  }),
});

/** Single-draw premultiplied transmittance blend for fast aerial `atmosphere-opaque-composition`. */
export const ATMOSPHERE_FAST_AERIAL_BLEND_STATE: GPUBlendState = Object.freeze({
  color: Object.freeze({
    operation: 'add' as GPUBlendOperation,
    srcFactor: 'one' as GPUBlendFactor,
    dstFactor: 'src-alpha' as GPUBlendFactor,
  }),
  alpha: Object.freeze({
    operation: 'add' as GPUBlendOperation,
    srcFactor: 'zero' as GPUBlendFactor,
    dstFactor: 'one' as GPUBlendFactor,
  }),
});

/** Infinite Reverse-Z safe WGSL depth linearizer (`DTL-P0-6`): `inv_far = 0` when `far = Infinity`. */
export const KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL = /* wgsl */ `
fn kernel_linearize_reverse_z_depth(
  d: f32,
  near_z: f32,
  inv_far: f32,
  far_z: f32,
  is_ortho: f32,
) -> f32 {
  if is_ortho > 0.5 {
    return far_z - d * (far_z - near_z);
  }
  return near_z / max(d + (1.0 - d) * near_z * inv_far, 1e-7);
}
`;

/**
 * Infinite Reverse-Z safe CPU depth linearizer (`DTL-P0-6`).
 * Uses `invFar = Number.isFinite(far) && far > near ? 1 / far : 0` so `far = Infinity`
 * produces exact finite `near / max(d, 1e-7)` with zero `NaN` or `Infinity`.
 */
export function linearizeReverseZDepth(
  depth: number,
  near: number,
  far?: number | undefined,
  orthographic = false,
): number {
  const safeNear = Number.isFinite(near) && near > 0 ? near : 0.1;
  const hasFiniteFar = far !== undefined && Number.isFinite(far) && far > safeNear;
  if (orthographic) {
    const safeFar = hasFiniteFar ? far : safeNear + 1000;
    return safeFar - depth * (safeFar - safeNear);
  }
  const invFar = hasFiniteFar ? 1 / far : 0;
  return safeNear / Math.max(depth + (1 - depth) * safeNear * invFar, 1e-7);
}

/** Input contract for determining whether Forward opaque draws split into `main` -> fog -> `main-unfogged`. */
export interface ForwardOpaqueFogSplitInput {
  readonly lane?: 'forward' | 'deferred' | undefined;
  readonly analyticFog: boolean;
  readonly clouds?: boolean | undefined;
  readonly hasUnfoggedOpaque: boolean;
  readonly atmosphere?: boolean | undefined;
  readonly atmosphereBackgroundOnly?: boolean | undefined;
}

/**
 * Returns `true` when Forward opaque geometry should split into:
 * `main` (fogged opaque) -> `addOpaqueFogPasses` -> `main-unfogged` (`Material.fog === false`).
 */
export function forwardOpaqueFogSplit(input: ForwardOpaqueFogSplitInput): boolean {
  return (
    input.lane !== 'deferred' &&
    input.atmosphere === true &&
    input.atmosphereBackgroundOnly !== true &&
    input.clouds !== true &&
    input.hasUnfoggedOpaque === true &&
    input.analyticFog === true
  );
}

const ANALYTIC_FOG_VIEW_AND_MATH_WGSL = /* wgsl */ `
struct AnalyticFogView {
  worldViewProj: mat4x4<f32>,
  lightDir: vec3<f32>,
  lightingChannels: u32,
  lightColor: vec3<f32>,
  viewportWidth: f32,
  cameraPos: vec3<f32>,
  viewportHeight: f32,
  lightViewProj_A: mat4x4<f32>,
  inverseViewProj: mat4x4<f32>,
  _pad_shadow_temporal: array<vec4<f32>, 42>,
  temporalProjection: vec4<f32>,
  _pad_post_proj: array<vec4<f32>, 13>,
  fogColorDensity: vec4<f32>,
  fogHeightOpacity: vec4<f32>,
  _pad_atmo: array<vec4<f32>, 7>,
  fogSky: vec4<f32>,
  _pad_tail: array<vec4<f32>, 6>,
  surfaceMipBias: vec4<f32>,
};

struct FullscreenOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

struct FogViewParams {
  color: vec3<f32>,
  density: f32,
  heightFalloff: f32,
  maxOpacity: f32,
};

struct FogRay {
  origin: vec3<f32>,
  direction: vec3<f32>,
  distance: f32,
};

struct FogSample {
  inscatter: vec3<f32>,
  transmittance: f32,
};

${KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL}

fn fullscreen_triangle(index: u32) -> FullscreenOutput {
  let x = select(-1.0, 3.0, index == 1u);
  let y = select(-1.0, 3.0, index == 2u);
  var out: FullscreenOutput;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 0.5 - y * 0.5);
  return out;
}

fn fogHeightIntegral(t: f32) -> f32 {
  var integral = 1.0 - t * 0.5 + t * t / 6.0;
  if abs(t) >= 0.001 {
    integral = (1.0 - exp(-t)) / t;
  }
  return integral;
}

fn fogOpticalDepth(params: FogViewParams, ray: FogRay) -> f32 {
  let rho = params.density * exp(clamp(-params.heightFalloff * ray.origin.y, -60.0, 60.0));
  let t = clamp(params.heightFalloff * ray.direction.y * ray.distance, -60.0, 60.0);
  return clamp(rho * ray.distance * fogHeightIntegral(t), 0.0, 80.0);
}

fn view_fog_starts_at_mirror(v: AnalyticFogView) -> bool {
  return v.surfaceMipBias.w > 0.5;
}

fn mirror_fog_origin(v: AnalyticFogView, worldPos: vec3<f32>) -> vec3<f32> {
  let m = v.worldViewProj;
  let plane = vec4<f32>(m[0].w - m[0].z, m[1].w - m[1].z, m[2].w - m[2].z, m[3].w - m[3].z);
  let eye = dot(plane, vec4<f32>(v.cameraPos, 1.0));
  let surface = dot(plane, vec4<f32>(worldPos, 1.0));
  let t = clamp(eye / min(eye - surface, -1e-20), 0.0, 1.0);
  return mix(v.cameraPos, worldPos, t);
}

fn three_fog_opacity(v: AnalyticFogView, worldPos: vec3<f32>, rayLength: f32) -> f32 {
  var depth = rayLength;
  if v.temporalProjection.z < 0.5 && !view_fog_starts_at_mirror(v) {
    depth = (v.worldViewProj * vec4<f32>(worldPos, 1.0)).w;
  }
  if v.fogHeightOpacity.y < 0.0 {
    return -v.fogHeightOpacity.y * smoothstep(v.fogHeightOpacity.x, v.fogColorDensity.w, depth);
  }
  let scaled = v.fogColorDensity.w * depth;
  return v.fogHeightOpacity.y * (1.0 - exp(-scaled * scaled));
}

fn height_fog_with_source(v: AnalyticFogView, worldPos: vec3<f32>, source: vec3<f32>) -> FogSample {
  var origin = v.cameraPos;
  if v.temporalProjection.z > 0.5 {
    let forward = -normalize(vec3<f32>(v.worldViewProj[0].z, v.worldViewProj[1].z, v.worldViewProj[2].z));
    origin = worldPos - forward * dot(worldPos - v.cameraPos, forward);
  } else if view_fog_starts_at_mirror(v) {
    origin = mirror_fog_origin(v, worldPos);
  }
  let delta = worldPos - origin;
  let distance = length(delta);
  if distance < 0.00001 {
    return FogSample(vec3<f32>(0.0), 1.0);
  }
  if v.fogHeightOpacity.y < 0.0 || v.fogColorDensity.w < 0.0 {
    let opacity = three_fog_opacity(v, worldPos, distance);
    return FogSample(source * opacity, 1.0 - opacity);
  }
  let params = FogViewParams(
    v.fogColorDensity.xyz,
    v.fogColorDensity.w,
    v.fogHeightOpacity.x,
    v.fogHeightOpacity.y,
  );
  let opacity = params.maxOpacity * (1.0 - exp(-fogOpticalDepth(params, FogRay(origin, delta / distance, distance))));
  return FogSample(source * opacity, 1.0 - opacity);
}

fn height_fog(v: AnalyticFogView, worldPos: vec3<f32>) -> FogSample {
  if v.fogHeightOpacity.y == 0.0 {
    return FogSample(vec3<f32>(0.0), 1.0);
  }
  var source = v.fogColorDensity.xyz;
  let towards = worldPos - v.cameraPos;
  let ray = towards / max(length(towards), 0.00001);
  source += v.lightColor * pow(max(dot(ray, normalize(-v.lightDir)), 0.0), 8.0) * max(v.fogSky.y, 0.0);
  return height_fog_with_source(v, worldPos, source);
}

@group(0) @binding(0) var<uniform> fog_view: AnalyticFogView;

@vertex fn vs_main(@builtin(vertex_index) index: u32) -> FullscreenOutput {
  return fullscreen_triangle(index);
}

fn fog_at_depth(position: vec2<f32>, size: vec2<u32>, depth: f32) -> vec4<f32> {
  if depth <= 0.0 {
    return vec4<f32>(0.0);
  }
  let uv = position / vec2<f32>(max(size, vec2<u32>(1u)));
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0);
  let projected = fog_view.inverseViewProj * ndc;
  let inv_w = select(1.0 / projected.w, 0.0, abs(projected.w) < 1e-7);
  let fog = height_fog(fog_view, projected.xyz * inv_w);
  return vec4<f32>(fog.inscatter, 1.0 - fog.transmittance);
}
`;

/**
 * Single-sample standalone analytic fog shader (`vs_main`, `fs_main`), reading `@binding(1)`
 * `scene_depth: texture_depth_2d` (zero `texture_depth_multisampled_2d`, WebGL2-safe).
 */
export const ANALYTIC_FOG_1X_WGSL = /* wgsl */ `
${ANALYTIC_FOG_VIEW_AND_MATH_WGSL}
@group(0) @binding(1) var scene_depth: texture_depth_2d;

@fragment fn fs_main(input: FullscreenOutput) -> @location(0) vec4<f32> {
  let size = textureDimensions(scene_depth);
  let pixel = clamp(vec2<i32>(input.position.xy), vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
  return fog_at_depth(input.position.xy, size, textureLoad(scene_depth, pixel, 0));
}
`;

/**
 * 4x MSAA sample-frequency standalone analytic fog shader (`vs_main`, `fs_msaa`, `fs_resolve_depth`),
 * reading `@binding(2)` `scene_depth_msaa: texture_depth_multisampled_2d` with `@builtin(sample_index)`
 * BEFORE MSAA color resolve (compiled lazily only when `sampleCount === 4`).
 */
export const ANALYTIC_FOG_MSAA_WGSL = /* wgsl */ `
${ANALYTIC_FOG_VIEW_AND_MATH_WGSL}
@group(0) @binding(2) var scene_depth_msaa: texture_depth_multisampled_2d;

@fragment fn fs_msaa(
  input: FullscreenOutput,
  @builtin(sample_index) sample: u32,
) -> @location(0) vec4<f32> {
  let size = textureDimensions(scene_depth_msaa);
  let pixel = clamp(vec2<i32>(input.position.xy), vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
  return fog_at_depth(input.position.xy, size, textureLoad(scene_depth_msaa, pixel, i32(sample)));
}

@fragment fn fs_resolve_depth(input: FullscreenOutput) -> @builtin(frag_depth) f32 {
  let size = textureDimensions(scene_depth_msaa);
  let pixel = clamp(vec2<i32>(input.position.xy), vec2<i32>(0), vec2<i32>(size) - vec2<i32>(1));
  var depth = 0.0;
  for (var sample = 0u; sample < textureNumSamples(scene_depth_msaa); sample++) {
    depth = max(depth, textureLoad(scene_depth_msaa, pixel, i32(sample)));
  }
  return depth;
}
`;

function resolvePrimaryDirectionalLight(
  frame: KernelStandardPipelineFrame,
  outDir: [number, number, number],
  outColor: [number, number, number],
): void {
  const lights = frame.lights;
  if (lights !== undefined) {
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i];
      if (l?.kind === 'directional' && l.direction !== undefined) {
        const len = Math.hypot(l.direction[0], l.direction[1], l.direction[2]) || 1;
        outDir[0] = l.direction[0] / len;
        outDir[1] = l.direction[1] / len;
        outDir[2] = l.direction[2] / len;
        const intensity = l.intensity ?? 1;
        outColor[0] = (l.color?.[0] ?? 1) * intensity;
        outColor[1] = (l.color?.[1] ?? 1) * intensity;
        outColor[2] = (l.color?.[2] ?? 1) * intensity;
        return;
      }
    }
  }
  outDir[0] = 0;
  outDir[1] = -1;
  outDir[2] = 0;
  outColor[0] = 0;
  outColor[1] = 0;
  outColor[2] = 0;
}

function packAnalyticFogProjection(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  invVpScratch: Float32Array,
): void {
  const vp = frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
  if (vp.length >= 16) {
    out.set(vp.subarray(0, 16), 0);
    kernelMat4Invert(vp, invVpScratch);
    out.set(invVpScratch, 44);
  } else {
    out[0] = out[5] = out[10] = out[15] = 1;
    out[44] = out[49] = out[54] = out[59] = 1;
  }
  const projRange = extractProjectionNearFar(frame.camera);
  const rawFar = frame.camera.far;
  const finiteFar =
    rawFar !== undefined &&
    Number.isFinite(rawFar) &&
    rawFar > projRange.near &&
    !projRange.isInfiniteFar
      ? rawFar
      : projRange.isInfiniteFar
        ? 0
        : projRange.far;
  out[228] = projRange.near;
  out[229] = finiteFar;
  out[230] = frame.camera.projection === 'orthographic' || projRange.isOrtho > 0.5 ? 1 : 0;
  out[231] = finiteFar > 0 ? 1 / finiteFar : 0;
}

function packAnalyticFogMedium(out: Float32Array, frame: KernelStandardPipelineFrame): void {
  const fog = frame.fog;
  if (fog !== undefined && fog.mode !== 'none') {
    out[284] = fog.color[0];
    out[285] = fog.color[1];
    out[286] = fog.color[2];
    const maxOp = fog.maxOpacity ?? 1;
    if (fog.mode === 'linear') {
      out[287] = fog.far ?? 100;
      out[288] = fog.near ?? 1;
      out[289] = -maxOp;
    } else if (fog.mode === 'exp2') {
      out[287] = -(fog.density ?? 0);
      out[288] = 0;
      out[289] = maxOp;
    } else {
      out[287] = fog.density ?? 0;
      out[288] = fog.heightFalloff ?? 0;
      out[289] = maxOp;
    }
    out[291] = frame.elapsedSeconds ?? 0;
    out[320] = fog.skyOpacity ?? 1;
    out[321] = 0;
  }
  out[351] = frame.camera.fogStartsAtMirror === true ? 1 : 0;
}

/**
 * Packs the canonical 1408-byte `View` UBO for `analytic-fog` (`fs_main` / `fs_msaa`),
 * including infinite Reverse-Z safe `temporalProjection = (near, finiteFarOrZero, isOrtho, invFar)`.
 */
export function packAnalyticFogViewUniform(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  invVpScratch: Float32Array,
): void {
  out.fill(0);
  packAnalyticFogProjection(out, frame, invVpScratch);

  const dir: [number, number, number] = [0, -1, 0];
  const color: [number, number, number] = [0, 0, 0];
  resolvePrimaryDirectionalLight(frame, dir, color);
  out[16] = dir[0];
  out[17] = dir[1];
  out[18] = dir[2];
  out[20] = color[0];
  out[21] = color[1];
  out[22] = color[2];
  out[23] = frame.width;
  out[24] = frame.camera.position[0];
  out[25] = frame.camera.position[1];
  out[26] = frame.camera.position[2];
  out[27] = frame.height;

  packAnalyticFogMedium(out, frame);
}

/** Lazy shader cache shared across `addAnalyticFogPass` and `addOpaqueFogPasses`. */
export interface OpaqueFogShaderCache {
  getAnalyticFogShader(format: GPUTextureFormat, sampleCount: 1 | 4): ShaderProgramId | undefined;
  getAtmosphereComposeShader(
    kind: 'extinction' | 'inscatter' | 'fast',
    format: GPUTextureFormat,
    supportsCompute: boolean,
    sampleCount: 1 | 4,
  ): ShaderProgramId | undefined;
  dispose(): void;
}

function registerCachedShader(
  assets: KernelAssetApi,
  cache: Map<string, ShaderProgramId>,
  key: string,
  desc: {
    readonly code: string;
    readonly vertexEntryPoint: string;
    readonly fragmentEntryPoint: string;
    readonly colorTargets: readonly KernelColorTargetDesc[];
    readonly sampleCount?: 1 | 4;
    readonly label: string;
  },
): ShaderProgramId | undefined {
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const res = assets.registerShaderProgram({
    code: desc.code,
    vertexEntryPoint: desc.vertexEntryPoint,
    fragmentEntryPoint: desc.fragmentEntryPoint,
    layoutFamilyId: 0,
    colorTargets: desc.colorTargets,
    ...(desc.sampleCount !== undefined ? { sampleCount: desc.sampleCount } : {}),
    label: desc.label,
  });
  if (!res.ok) return undefined;
  cache.set(key, res.value);
  return res.value;
}

/** Creates a lazy per-(mode, format, sampleCount) shader cache for opaque fog passes. */
export function createOpaqueFogShaderCache(assets: KernelAssetApi): OpaqueFogShaderCache {
  const cache = new Map<string, ShaderProgramId>();
  return {
    getAnalyticFogShader(format, sampleCount) {
      const msaa = sampleCount === 4;
      const key = `af:${format}:${sampleCount}`;
      return registerCachedShader(assets, cache, key, {
        code: msaa ? ANALYTIC_FOG_MSAA_WGSL : ANALYTIC_FOG_1X_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: msaa ? 'fs_msaa' : 'fs_main',
        colorTargets: [{ format, blendState: ANALYTIC_FOG_BLEND_STATE }],
        sampleCount,
        label: msaa ? 'forgeax::analytic-fog-msaa' : 'forgeax::analytic-fog',
      });
    },
    getAtmosphereComposeShader(kind, format, supportsCompute, sampleCount) {
      const msaa = sampleCount === 4;
      const key = `ac:${kind}:${format}:${supportsCompute ? 1 : 0}:${sampleCount}`;
      const entry =
        kind === 'fast'
          ? supportsCompute
            ? 'atmosphere_fast_fs'
            : 'atmosphere_packed_fast_fs'
          : kind === 'extinction'
            ? supportsCompute
              ? 'atmosphere_extinction_fs'
              : 'atmosphere_packed_extinction_fs'
            : supportsCompute
              ? 'atmosphere_inscatter_fs'
              : 'atmosphere_packed_inscatter_fs';
      const blendState =
        kind === 'fast'
          ? ATMOSPHERE_FAST_AERIAL_BLEND_STATE
          : kind === 'extinction'
            ? ATMOSPHERE_EXTINCTION_BLEND_STATE
            : ATMOSPHERE_INSCATTER_BLEND_STATE;
      return registerCachedShader(assets, cache, key, {
        code: msaa ? ATMOSPHERE_COMPOSE_MSAA_WGSL : ATMOSPHERE_COMPOSE_WGSL,
        vertexEntryPoint: 'atmosphere_compose_vs',
        fragmentEntryPoint: entry,
        colorTargets: [{ format, blendState }],
        sampleCount,
        label: `forgeax::atmosphere-opaque-composition-${kind}${msaa ? '-msaa' : ''}`,
      });
    },
    dispose() {
      for (const id of cache.values()) {
        if (id !== 0) assets.destroyShaderProgram(id);
      }
      cache.clear();
    },
  };
}

export interface AddAnalyticFogPassInput {
  readonly shaders: OpaqueFogShaderCache;
  readonly color: KernelGraphTextureHandle;
  /** Optional single-sample resolve target when fogging 4x MSAA color right before resolve. */
  readonly resolveTarget?: KernelGraphTextureHandle | undefined;
  readonly depth: KernelGraphTextureHandle;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
  readonly passName?: string | undefined;
}

/**
 * Adds the standalone `'analytic-fog'` fullscreen pass (`fs_main` for 1x `scene_depth` at
 * `@binding(1)`; `fs_msaa` with `@builtin(sample_index)` for 4x `scene_depth_msaa` at `@binding(2)`
 * BEFORE MSAA resolve; blend `color: one + one-minus-src-alpha, alpha: zero + one`).
 */
const ANALYTIC_FOG_HANDLED_EXTRA_SLOT = 'analytic-fog-handled' as const;

export function addAnalyticFogPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: AddAnalyticFogPassInput,
): Result<void, KernelError> {
  const sampleCount: 1 | 4 = input.sampleCount === 4 ? 4 : 1;
  const resolveTarget = sampleCount === 4 ? input.resolveTarget : undefined;
  const depthBinding = sampleCount === 4 ? 2 : 1;
  const depthView = builder.view(input.depth, { aspect: 'depth-only' });
  const uboF32 = new Float32Array(VIEW_UNIFORM_FLOATS);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);
  let bg = 0;

  const attachment: KernelGraphColorAttachment<KernelStandardPipelineFrame> = {
    target: input.color,
    ...(resolveTarget !== undefined ? { resolveTarget } : {}),
    loadOp: 'load',
    storeOp: resolveTarget !== undefined ? 'auto' : 'store',
  };

  return builder.addRasterPass(input.passName ?? ANALYTIC_FOG_STAGE_LABEL, {
    when: (frame) => {
      if (input.when !== undefined && !input.when(frame)) return false;
      return frame.fog !== undefined && frame.fog.mode !== 'none';
    },
    reads: [depthView],
    colorAttachments: [attachment],
    prepare(frame, res) {
      packAnalyticFogViewUniform(uboF32, frame, invVpScratch);
      const slice = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      res.bindTexture(b, depthBinding, depthView);
      bg = b.finish();
    },
    encode(pass) {
      if (bg === 0) return;
      const sh = input.shaders.getAnalyticFogShader(input.color.format, sampleCount);
      if (sh !== undefined) pass.drawFullscreen(sh, bg as BindingSetId);
    },
  });
}

function collectAtmosphereCompositionReads(
  depthView: KernelGraphTextureRef,
  atmosphere: KernelGraphAtmosphereBundle,
): KernelGraphTextureRef[] {
  const optional = atmosphere.supportsCompute
    ? [atmosphere.aerialPerspective, atmosphere.aerialTransmittance, atmosphere.aerialFast]
    : [atmosphere.packedMedium, atmosphere.packedAerial, atmosphere.packedAerialFast];
  return [
    depthView,
    atmosphere.transmittance,
    atmosphere.multipleScattering,
    atmosphere.distantSkyLight,
    ...optional.filter((h): h is KernelGraphTextureHandle => h !== undefined),
  ];
}

function bindAtmosphereComposition(
  frame: KernelStandardPipelineFrame,
  res: Parameters<
    NonNullable<
      Parameters<
        KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>['addRasterPass']
      >[1]['prepare']
    >
  >[1],
  depthView: KernelGraphTextureRef,
  atmosphere: KernelGraphAtmosphereBundle,
  uboF32: Float32Array,
  uboBytes: Uint8Array,
): number {
  atmosphere.packViewUniform(uboF32, frame, { ownsOpaqueFog: true });
  const slice = res.writeUniform(uboBytes);
  const b = res.beginBindingSet();
  b.bindUniformSlice(0, slice.offset, slice.length);
  res.bindTexture(b, 1, depthView);
  const isFast = atmosphere.isFastAerialPerspective();
  if (atmosphere.supportsCompute) {
    if (isFast && atmosphere.aerialFast !== undefined) {
      res.bindTexture(b, 4, atmosphere.aerialFast);
      res.bindTexture(b, 6, atmosphere.distantSkyLight);
      b.bindSampler(7, frame.postSampler);
    } else if (
      atmosphere.aerialPerspective !== undefined &&
      atmosphere.aerialTransmittance !== undefined
    ) {
      res.bindTexture(b, 2, atmosphere.transmittance);
      res.bindTexture(b, 3, atmosphere.multipleScattering);
      res.bindTexture(b, 4, atmosphere.aerialPerspective);
      res.bindTexture(b, 5, atmosphere.aerialTransmittance);
      res.bindTexture(b, 6, atmosphere.distantSkyLight);
      b.bindSampler(7, frame.postSampler);
    }
    return b.finish();
  }
  if (isFast && atmosphere.packedAerialFast !== undefined) {
    res.bindTexture(b, 6, atmosphere.distantSkyLight);
    res.bindTexture(b, 8, atmosphere.packedAerialFast);
  } else if (atmosphere.packedAerial !== undefined) {
    res.bindTexture(b, 2, atmosphere.transmittance);
    res.bindTexture(b, 3, atmosphere.multipleScattering);
    res.bindTexture(b, 6, atmosphere.distantSkyLight);
    b.bindSampler(7, frame.postSampler);
    res.bindTexture(b, 8, atmosphere.packedAerial);
  }
  return b.finish();
}

export interface AddOpaqueFogPassesInput {
  readonly shaders: OpaqueFogShaderCache;
  readonly color: KernelGraphTextureHandle;
  readonly resolveTarget?: KernelGraphTextureHandle | undefined;
  readonly depth: KernelGraphTextureHandle;
  readonly sampleCount?: 1 | 4 | undefined;
  /** Pre-opaque atmosphere bundle (or read automatically from `targets.extras['atmosphere']`). */
  readonly atmosphere?: KernelGraphAtmosphereBundle | undefined;
  /** True when standalone analytic fog should run when full atmosphere is absent. */
  readonly analyticFog?: boolean | undefined;
  /** Optional targets carrier to mark `opaque-fog-handled` so `aerialFeature` skips duplicate compose. */
  readonly targets?: KernelPipelineTargets | undefined;
  readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
}

/**
 * Adds the dedicated post-opaque, pre-cloud/pre-transparent opaque fog pass:
 *   - Full Atmosphere active -> `'atmosphere-opaque-composition'` (`atmosphere-compose.wgsl`:
 *     fast aerial 1-draw `one + src-alpha`, or full RGB 2-draw `extinction zero+src` + `inscatter one+one`).
 *   - Standalone Analytic Fog active (no full Atmosphere) -> `'analytic-fog'` (`fs_main` 1x or
 *     `fs_msaa` 4x with `@builtin(sample_index)` before MSAA resolve).
 */
export function addOpaqueFogPasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: AddOpaqueFogPassesInput,
): Result<void, KernelError> {
  if (input.targets?.extras?.[ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY] !== undefined) {
    return ok(undefined);
  }
  const atmosphere =
    input.atmosphere ??
    (input.targets !== undefined ? readGraphAtmosphereBundle(input.targets) : undefined);
  const fullAtmosphere = atmosphere !== undefined && !atmosphere.isBackgroundOnly();

  if (fullAtmosphere) {
    const sampleCount: 1 | 4 = input.sampleCount === 4 ? 4 : 1;
    const resolveTarget = sampleCount === 4 ? input.resolveTarget : undefined;
    const depthView = builder.view(input.depth, { aspect: 'depth-only' });
    const reads = collectAtmosphereCompositionReads(depthView, atmosphere);
    const uboF32 = new Float32Array(VIEW_UNIFORM_FLOATS);
    const uboBytes = new Uint8Array(uboF32.buffer);
    let bg = 0;

    input.targets?.setExtra?.(ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY, input.color);

    const attachment: KernelGraphColorAttachment<KernelStandardPipelineFrame> = {
      target: input.color,
      ...(resolveTarget !== undefined ? { resolveTarget } : {}),
      loadOp: 'load',
      storeOp: resolveTarget !== undefined ? 'auto' : 'store',
    };

    return builder.addRasterPass(ATMOSPHERE_OPAQUE_COMPOSITION_PASS_NAME, {
      when: (frame) => {
        if (input.when !== undefined && !input.when(frame)) return false;
        return (
          atmosphere.hasAerialPerspective() ||
          (frame.fog !== undefined && frame.fog.mode !== 'none')
        );
      },
      reads,
      colorAttachments: [attachment],
      prepare(frame, res) {
        bg = bindAtmosphereComposition(frame, res, depthView, atmosphere, uboF32, uboBytes);
      },
      encode(pass) {
        if (bg === 0) return;
        const fmt = input.color.format;
        const sc = atmosphere.supportsCompute;
        if (atmosphere.isFastAerialPerspective()) {
          const fastSh = input.shaders.getAtmosphereComposeShader('fast', fmt, sc, sampleCount);
          if (fastSh !== undefined) pass.drawFullscreen(fastSh, bg as BindingSetId);
          return;
        }
        const extSh = input.shaders.getAtmosphereComposeShader('extinction', fmt, sc, sampleCount);
        const inscSh = input.shaders.getAtmosphereComposeShader('inscatter', fmt, sc, sampleCount);
        if (extSh !== undefined) pass.drawFullscreen(extSh, bg as BindingSetId);
        if (inscSh !== undefined) pass.drawFullscreen(inscSh, bg as BindingSetId);
      },
    });
  }

  if (input.analyticFog !== true) return ok(undefined);
  if (input.targets?.extras?.[ANALYTIC_FOG_HANDLED_EXTRA_SLOT] !== undefined) {
    return ok(undefined);
  }
  // Do NOT set `ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY` on standalone analytic fallback:
  // `analytic-fog` never composes atmosphere aerial perspective and must not suppress `aerialFeature`.
  input.targets?.setExtra?.(ANALYTIC_FOG_HANDLED_EXTRA_SLOT, input.color);
  return addAnalyticFogPass(builder, {
    shaders: input.shaders,
    color: input.color,
    resolveTarget: input.resolveTarget,
    depth: input.depth,
    sampleCount: input.sampleCount,
    when: input.when,
  });
}

export interface OpaqueFogKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly enabled?: boolean | undefined;
}

export interface OpaqueFogKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  dispose(): void;
}

/**
 * Creates a `KernelRenderFeature` wrapper around `addOpaqueFogPasses` (`'kernel.opaque-fog'`),
 * ordered strictly after SSS/SSR/planar-reflection and before volumetric clouds & water.
 */
export function createOpaqueFogKernelFeature(
  assets: KernelAssetApi,
  options: OpaqueFogKernelFeatureOptions = {},
): Result<OpaqueFogKernelFeatureHandle, KernelError> {
  const featureName = options.name ?? OPAQUE_FOG_FEATURE_NAME;
  const shaders = createOpaqueFogShaderCache(assets);

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-opaque',
    after: [
      'kernel.subsurface-scatter',
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.atmosphere-sky',
    ],
    before: ['kernel.volumetric-cloud', 'kernel.water-advanced', 'kernel.points-lines'],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const color = targets.currentColor ?? targets.sceneColor;
      return addOpaqueFogPasses(builder, {
        shaders,
        color,
        depth: targets.sceneDepth,
        sampleCount: options.sampleCount,
        analyticFog: true,
        targets,
      });
    },
  };

  return ok({
    feature,
    featureName,
    dispose() {
      shaders.dispose();
    },
  });
}
