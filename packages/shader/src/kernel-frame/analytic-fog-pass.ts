// Dedicated Post-Opaque, Pre-Cloud/Pre-Transparent Opaque Fog Pass (`addOpaqueFogPasses`):
//   - Restores `9f09ae2490~1:packages/render/src/pipeline/analytic-fog-pass.ts` and
//     `7122a08ab8~1:packages/shader/src/analytic-fog.wgsl` on `KernelRenderGraph`
//   - Two exclusive modes:
//       1. Full Atmosphere active -> `atmosphere-opaque-composition` (`atmosphere-compose.wgsl`):
//          fast aerial single draw (`one + src-alpha`) or full RGB two draws
//          (`extinction: zero + src`, `inscatter: one + one`).
//       2. Standalone Analytic Fog -> `analytic-fog`:
//          1x (`fs_main`, `binding(1) scene_depth`) or 4x MSAA (`fs_msaa` with
//          `builtin(sample_index)`, `binding(2) scene_depth_msaa` BEFORE MSAA resolve);
//          blend `color: one + one-minus-src-alpha, alpha: zero + one`.
//   - Exports `forwardOpaqueFogSplit` (`main` -> `addOpaqueFogPasses` -> `main-unfogged`) and
//     infinite Reverse-Z safe depth linearizer (`DTL-P0-6`).

import {
  ATMOSPHERE_COMPOSE_MSAA_OCCLUSION_WGSL,
  ATMOSPHERE_COMPOSE_MSAA_WGSL,
  ATMOSPHERE_COMPOSE_OCCLUSION_WGSL,
  ATMOSPHERE_COMPOSE_WGSL,
} from '../atmosphere-source.js';
import {
  ANALYTIC_FOG_1X_OCCLUSION_WGSL,
  ANALYTIC_FOG_1X_WGSL,
  ANALYTIC_FOG_MSAA_OCCLUSION_WGSL,
  ANALYTIC_FOG_MSAA_WGSL,
  ANALYTIC_FOG_REVERSE_Z_LINEAR_DEPTH_WGSL,
} from '../kernel/features-wgsl/analytic-fog.js';
import {
  createAtmosphereCompositionBindings,
  type FastComposition,
  fastCompositionEntry,
} from './atmosphere-composition-bindings.js';
import { extractProjectionNearFar } from './depth-pyramid.js';
import {
  ATMOSPHERE_COMPOSITION_PASS_NAME,
  ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY,
  type ForwardOpaqueFogSplitInput,
  forwardOpaqueFogSplit,
  type KernelGraphAtmosphereBundle,
  LIGHT_SHAFT_OCCLUSION_EXTRA_KEY,
  readGraphAtmosphereBundle,
} from './feature-keys.js';

export { type ForwardOpaqueFogSplitInput, forwardOpaqueFogSplit };

import { atmosphereLightLuminance } from './ground-solar.js';
import { packFogExclusion } from './height-fog-range.js';
import type {
  KernelAssetApi,
  KernelColorTargetDesc,
  KernelGraphColorAttachment,
  KernelGraphTextureHandle,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderFeatureStage,
  KernelRenderGraphBuilderLike,
} from './kernel-interfaces.js';
import type { BindingSetId, ShaderProgramId } from './kernel-primitives.js';
import { type KernelError, ok, type Result } from './kernel-primitives.js';
import { kernelMat4Invert } from './math.js';
import type { KernelStandardPipelineFrame } from './types.js';

export { ANALYTIC_FOG_1X_WGSL, ANALYTIC_FOG_MSAA_WGSL, ANALYTIC_FOG_REVERSE_Z_LINEAR_DEPTH_WGSL };

export const OPAQUE_FOG_FEATURE_NAME = 'kernel.opaque-fog';
const ANALYTIC_FOG_STAGE_LABEL = 'analytic-fog';

export { ANALYTIC_FOG_STAGE_LABEL as ANALYTIC_FOG_PASS_NAME };
export const ATMOSPHERE_OPAQUE_COMPOSITION_PASS_NAME = ATMOSPHERE_COMPOSITION_PASS_NAME;
export const ANALYTIC_FOG_POST_PROCESS_ID = 'forgeax.analytic-fog';

/** Canonical `struct View` size matching `@forgeax/engine-shader` `common.wgsl` (1408 B). */
const VIEW_UNIFORM_FLOATS = 352;
const VIEW_FOG_HAS_PRIMARY_FLOAT = 324;
const VIEW_FOG_CUTOFF_FLOAT = 326;
const VIEW_PRE_EXPOSURE_FLOAT = 327;
const VIEW_FOG_DIRECTIONAL_COLOR_FLOAT = 328;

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

/**
 * Infinite Reverse-Z safe CPU depth linearizer (`DTL-P0-6`).
 * Uses `invFar = Number.isFinite(far) && far > near ? 1 / far : 0` so `far = Infinity`
 * produces exact finite `near / max(d, 1e-7)` with zero `NaN` or `Infinity`.
 */
export function linearizeAnalyticFogReverseZDepth(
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

function resolvePrimaryDirectionalLight(
  frame: KernelStandardPipelineFrame,
  outDir: [number, number, number],
  outColor: [number, number, number],
): boolean {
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
        return true;
      }
    }
  }
  outDir[0] = 0;
  outDir[1] = -1;
  outDir[2] = 0;
  outColor[0] = 0;
  outColor[1] = 0;
  outColor[2] = 0;
  return false;
}

function packAnalyticFogProjection(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  invVpScratch: Float32Array,
): void {
  const vp = frame.camera.viewProj;
  if (vp.length >= 16) {
    for (let i = 0; i < 16; i++) out[i] = vp[i] as number;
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

function packAnalyticExpFog(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  fog: NonNullable<KernelStandardPipelineFrame['fog']>,
  hasPrimary: boolean,
  lightColor: readonly [number, number, number],
  maxOp: number,
): void {
  const falloff = fog.heightFalloff ?? 0;
  const pvt = frame.camera.preViewTranslation;
  const heightShift =
    pvt !== undefined && falloff !== 0
      ? Math.exp(Math.max(-60, Math.min(60, falloff * pvt[1])))
      : 1;
  out[287] = (fog.density ?? 0) * heightShift;
  out[288] = falloff;
  out[289] = maxOp;
  // Dedicated fullscreen fog views never sample surface textures; carry exponential startDistance in float 348.
  out[348] = Math.max(0, fog.startDistance ?? 0);
  const dirLum = fog.directionalInscatteringLuminance;
  const sunLum = hasPrimary && dirLum ? atmosphereLightLuminance(lightColor, 1) : 0;
  out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT] = dirLum ? Math.max(0, dirLum[0]) * sunLum : 0;
  out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT + 1] = dirLum ? Math.max(0, dirLum[1]) * sunLum : 0;
  out[VIEW_FOG_DIRECTIONAL_COLOR_FLOAT + 2] = dirLum ? Math.max(0, dirLum[2]) * sunLum : 0;
}

function packAnalyticFogMedium(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  hasPrimary: boolean,
  lightColor: readonly [number, number, number],
): void {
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
      packAnalyticExpFog(out, frame, fog, hasPrimary, lightColor, maxOp);
    }
    out[291] = frame.elapsedSeconds ?? 0;
    out[320] = 0;
    out[321] = 0;
    out[VIEW_FOG_HAS_PRIMARY_FLOAT] = fog.mode === 'exp' && hasPrimary ? 1 : 0;
    out[325] = Math.min(1000, Math.max(1e-6, fog.directionalInscatteringExponent ?? 4));
    out[323] = Math.max(0, fog.directionalInscatteringStartDistance ?? 100);
    out[VIEW_FOG_CUTOFF_FLOAT] = Math.max(0, fog.cutoffDistance ?? 0);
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
  const hasPrimary = resolvePrimaryDirectionalLight(frame, dir, color);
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

  packAnalyticFogMedium(out, frame, hasPrimary, color);
  out[VIEW_PRE_EXPOSURE_FLOAT] =
    frame.preExposure !== undefined && Number.isFinite(frame.preExposure) && frame.preExposure > 0
      ? frame.preExposure
      : 1.0;
}

/** Lazy shader cache shared across `addAnalyticFogPass` and `addOpaqueFogPasses`. */
export interface OpaqueFogShaderCache {
  getAnalyticFogShader(
    format: GPUTextureFormat,
    sampleCount: 1 | 4,
    hasLightShaftOcclusion?: boolean,
    depthSampleCount?: 1 | 4,
  ): ShaderProgramId | undefined;
  getAtmosphereComposeShader(
    kind: 'extinction' | 'inscatter' | FastComposition,
    format: GPUTextureFormat,
    supportsCompute: boolean,
    sampleCount: 1 | 4,
    hasLightShaftOcclusion?: boolean,
    depthSampleCount?: 1 | 4,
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
    getAnalyticFogShader(format, sampleCount, occ = false, depthSampleCount = sampleCount) {
      const msaaDepth = depthSampleCount === 4;
      const key = `af:${format}:${sampleCount}:${depthSampleCount}:${occ}`;
      return registerCachedShader(assets, cache, key, {
        code: occ
          ? msaaDepth
            ? ANALYTIC_FOG_MSAA_OCCLUSION_WGSL
            : ANALYTIC_FOG_1X_OCCLUSION_WGSL
          : msaaDepth
            ? ANALYTIC_FOG_MSAA_WGSL
            : ANALYTIC_FOG_1X_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: msaaDepth ? 'fs_msaa' : 'fs_main',
        colorTargets: [{ format, blendState: ANALYTIC_FOG_BLEND_STATE }],
        sampleCount,
        label: msaaDepth
          ? 'forgeax::analytic-fog-msaa'
          : sampleCount === 4
            ? 'forgeax::analytic-fog-1xdepth-msaa4'
            : 'forgeax::analytic-fog',
      });
    },
    getAtmosphereComposeShader(
      kind,
      format,
      supportsCompute,
      sampleCount,
      hasLightShaftOcclusion = false,
      depthSampleCount = sampleCount,
    ) {
      const occ = hasLightShaftOcclusion && kind !== 'extinction';
      const msaaDepth = depthSampleCount === 4;
      const key = `ac:${occ}:${kind}:${format}:${supportsCompute ? 1 : 0}:${sampleCount}:${depthSampleCount}`;
      const fast = kind === 'fast' || kind === 'fast-height';
      const entry = fast
        ? fastCompositionEntry(kind, supportsCompute)
        : kind === 'extinction'
          ? supportsCompute
            ? 'atmosphere_extinction_fs'
            : 'atmosphere_packed_extinction_fs'
          : supportsCompute
            ? 'atmosphere_inscatter_fs'
            : 'atmosphere_packed_inscatter_fs';
      const blendState = fast
        ? ATMOSPHERE_FAST_AERIAL_BLEND_STATE
        : kind === 'extinction'
          ? ATMOSPHERE_EXTINCTION_BLEND_STATE
          : ATMOSPHERE_INSCATTER_BLEND_STATE;
      return registerCachedShader(assets, cache, key, {
        code: occ
          ? msaaDepth
            ? ATMOSPHERE_COMPOSE_MSAA_OCCLUSION_WGSL
            : ATMOSPHERE_COMPOSE_OCCLUSION_WGSL
          : msaaDepth
            ? ATMOSPHERE_COMPOSE_MSAA_WGSL
            : ATMOSPHERE_COMPOSE_WGSL,
        vertexEntryPoint: 'atmosphere_compose_vs',
        fragmentEntryPoint: entry,
        colorTargets: [{ format, blendState }],
        sampleCount,
        label: `forgeax::atmosphere-opaque-composition-${kind}${msaaDepth ? '-msaa' : sampleCount === 4 ? '-1xdepth-msaa4' : ''}`,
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
  readonly targets?: KernelPipelineTargets | undefined;
  readonly shaders: OpaqueFogShaderCache;
  readonly color: KernelGraphTextureHandle;
  /** Optional single-sample resolve target when fogging 4x MSAA color right before resolve. */
  readonly resolveTarget?: KernelGraphTextureHandle | undefined;
  readonly depth: KernelGraphTextureHandle;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly depthSampleCount?: 1 | 4 | undefined;
  readonly when?: ((frame: KernelStandardPipelineFrame) => boolean) | undefined;
  readonly passName?: string | undefined;
}

/**
 * Adds the standalone `'analytic-fog'` fullscreen pass (`fs_main` for 1x `scene_depth` at
 * `binding(1)`; `fs_msaa` with `builtin(sample_index)` for 4x `scene_depth_msaa` at `binding(2)`
 * BEFORE MSAA resolve; blend `color: one + one-minus-src-alpha, alpha: zero + one`).
 */
const ANALYTIC_FOG_HANDLED_EXTRA_SLOT = 'analytic-fog-handled' as const;

export function addAnalyticFogPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  input: AddAnalyticFogPassInput,
): Result<void, KernelError> {
  const sampleCount: 1 | 4 = input.sampleCount === 4 ? 4 : 1;
  const depthSampleCount: 1 | 4 = input.depthSampleCount ?? sampleCount;
  const resolveTarget = sampleCount === 4 ? input.resolveTarget : undefined;
  const occ = input.targets?.extras?.[LIGHT_SHAFT_OCCLUSION_EXTRA_KEY];
  const depthBinding = depthSampleCount === 4 ? 2 : 1;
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

  const active = (frame: KernelStandardPipelineFrame) => {
    if (input.when !== undefined && !input.when(frame)) return false;
    return frame.fog !== undefined && frame.fog.mode !== 'none';
  };
  return builder.addRasterPass(input.passName ?? ANALYTIC_FOG_STAGE_LABEL, {
    when: active,
    reads: occ ? [depthView, occ] : [depthView],
    colorAttachments: [attachment],
    prepare(frame, res) {
      packAnalyticFogViewUniform(uboF32, frame, invVpScratch);
      packFogExclusion(uboF32, frame, input.targets);
      const slice = res.writeUniform(uboBytes);
      const b = res.beginBindingSet();
      b.bindUniformSlice(0, slice.offset, slice.length);
      res.bindTexture(b, depthBinding, depthView);
      if (occ) {
        res.bindTexture(b, 3, occ);
        b.bindSampler(4, frame.postSampler);
      }
      bg = b.finish();
    },
    encode(pass, frame) {
      if (!active(frame)) return;
      if (bg === 0) return;
      const sh = input.shaders.getAnalyticFogShader(
        input.color.format,
        sampleCount,
        !!occ,
        depthSampleCount,
      );
      if (sh !== undefined) pass.drawFullscreen(sh, bg as BindingSetId);
    },
  });
}

export interface AddOpaqueFogPassesInput {
  readonly shaders: OpaqueFogShaderCache;
  readonly color: KernelGraphTextureHandle;
  readonly resolveTarget?: KernelGraphTextureHandle | undefined;
  readonly depth: KernelGraphTextureHandle;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly depthSampleCount?: 1 | 4 | undefined;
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
 *     `fs_msaa` 4x with `builtin(sample_index)` before MSAA resolve).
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
    const depthSampleCount: 1 | 4 = input.depthSampleCount ?? sampleCount;
    const resolveTarget = sampleCount === 4 ? input.resolveTarget : undefined;
    const depthView = builder.view(input.depth, { aspect: 'depth-only' });
    const occ = input.targets?.extras?.[LIGHT_SHAFT_OCCLUSION_EXTRA_KEY];
    const bindings = createAtmosphereCompositionBindings(depthView, atmosphere, occ);
    const uboF32 = new Float32Array(VIEW_UNIFORM_FLOATS);
    const uboBytes = new Uint8Array(uboF32.buffer);

    input.targets?.setExtra?.(ATMOSPHERE_OPAQUE_FOG_HANDLED_EXTRA_KEY, input.color);

    const attachment: KernelGraphColorAttachment<KernelStandardPipelineFrame> = {
      target: input.color,
      ...(resolveTarget !== undefined ? { resolveTarget } : {}),
      loadOp: 'load',
      storeOp: resolveTarget !== undefined ? 'auto' : 'store',
    };

    const active = (frame: KernelStandardPipelineFrame) => {
      if (input.when !== undefined && !input.when(frame)) return false;
      return (
        atmosphere.hasAerialPerspective() || (frame.fog !== undefined && frame.fog.mode !== 'none')
      );
    };
    return builder.addRasterPass(ATMOSPHERE_OPAQUE_COMPOSITION_PASS_NAME, {
      when: active,
      reads: bindings.reads,
      colorAttachments: [attachment],
      prepare(frame, res) {
        atmosphere.packViewUniform(uboF32, frame, { ownsOpaqueFog: true });
        packFogExclusion(uboF32, frame, input.targets);
        bindings.prepare(frame, res, uboF32, uboBytes, atmosphere.isFastAerialPerspective());
      },
      encode(pass, frame) {
        if (!active(frame)) return;
        if (bindings.scatterBg === 0) return;
        const fmt = input.color.format;
        const sc = atmosphere.supportsCompute;
        if (atmosphere.isFastAerialPerspective()) {
          const fastSh = input.shaders.getAtmosphereComposeShader(
            bindings.fastKind,
            fmt,
            sc,
            sampleCount,
            !!occ,
            depthSampleCount,
          );
          if (fastSh !== undefined) pass.drawFullscreen(fastSh, bindings.scatterBg);
          return;
        }
        const extSh = input.shaders.getAtmosphereComposeShader(
          'extinction',
          fmt,
          sc,
          sampleCount,
          false,
          depthSampleCount,
        );
        const inscSh = input.shaders.getAtmosphereComposeShader(
          'inscatter',
          fmt,
          sc,
          sampleCount,
          !!occ,
          depthSampleCount,
        );
        if (extSh !== undefined) pass.drawFullscreen(extSh, bindings.extBg);
        if (inscSh !== undefined) pass.drawFullscreen(inscSh, bindings.scatterBg);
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
    targets: input.targets,
    shaders: input.shaders,
    color: input.color,
    resolveTarget: input.resolveTarget,
    depth: input.depth,
    sampleCount: input.sampleCount,
    depthSampleCount: input.depthSampleCount,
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
      const resolved1x = targets.resolvedDepth;
      const useResolved1x =
        options.sampleCount === 4 &&
        targets.usesMsaaCenterDepthOnly === true &&
        resolved1x !== undefined;
      return addOpaqueFogPasses(builder, {
        shaders,
        color,
        depth: useResolved1x ? resolved1x : targets.sceneDepth,
        sampleCount: options.sampleCount,
        ...(useResolved1x ? { depthSampleCount: 1 as const } : {}),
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
