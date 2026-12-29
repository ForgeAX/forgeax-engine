// Uniform packing helpers for the UE 5.9.0-aligned Lumen HWRT feature.
// Kept separate from lumen-hwrt-feature.ts to keep UBO layout math isolated and testable.

import { kernelMat4Invert, kernelMat4Multiply, resolveRenderScaledExtent } from '../math.js';
import { unitWeight, writeFogUniform } from '../shared-shaders.js';
import { packAtmosphereAerialUniform } from '../standard-renderer-helpers.js';
import type { KernelStandardPipelineFrame } from '../types.js';
import type { LumenGlobalLightingSnapshot } from './lumen-lighting-state.js';
import {
  computeReflTraceExtent,
  type LumenReflectionDownsampleFactor,
} from './lumen-reflection-passes.js';
import { type LumenViewState, shouldSkipLumenForView } from './lumen-view-state.js';

export type LumenDeferredGbufLayout = 'full' | 'compact';

export const LUMEN_HZB_PYRAMID_MIPS = 6;
/** Total `f32` lanes in `LumenUniforms` (236 floats = 944 bytes, including 4 cloud-shadow `vec4`s). */
export const LUMEN_UNIFORM_FLOATS = 236;
export const LUMEN_UNIFORM_BYTES = LUMEN_UNIFORM_FLOATS * 4;
/** UE 5.9.0 `r.Lumen.MaxTraceDistance = 20000 cm` (`200.0 m`). */
export const LUMEN_DEFAULT_MAX_DISTANCE = 200.0;

/** Bit flags packed into `LumenUniforms.refl_extra.w` (zero UBO size expansion). */
export const LUMEN_REFL_FLAG_RC_REFL = 1 << 0;
export const LUMEN_REFL_FLAG_SECONDARY = 1 << 1;
export const LUMEN_REFL_FLAG_SKIP_DENOISE = 1 << 2;
export const LUMEN_REFL_FLAG_STOCHASTIC_INTERPOLATION = 1 << 3;
export const LUMEN_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT = 1 << 4;
export const LUMEN_REFL_FLAG_DISTANT_SCREEN_TRACES = 1 << 5;
export const LUMEN_REFL_FLAG_USE_FULL_RES_HZB = 1 << 6;

/** UE 5.9.0 `r.EyeAdaptation.CachedLightingPreExposure` default (`4.0` EV -> `2^-4 = 0.0625`). */
export const LUMEN_DEFAULT_CACHED_PRE_EXPOSURE_EV = 4.0;
export const LUMEN_CACHED_PRE_EXPOSURE_MIN_EV = -16.0;
export const LUMEN_CACHED_PRE_EXPOSURE_MAX_EV = 16.0;
/** UE 5.9.0 FP16 safe exposure drift guard around `CachedLightingPreExposure` (`[-12, +8]` EV). */
export const LUMEN_CACHED_PRE_EXPOSURE_SAFE_EV_MIN_DELTA = -12.0;
export const LUMEN_CACHED_PRE_EXPOSURE_SAFE_EV_MAX_DELTA = 8.0;

export interface LumenCachedPreExposureRangeCheck {
  readonly outOfRange: boolean;
  readonly cachedPreExposure: number;
  readonly scenePreExposure: number;
  readonly cachedExposureEv: number;
  readonly sceneExposureEv: number;
  readonly evDrift: number;
  readonly safeRangeEv: readonly [number, number];
  readonly warning?: string | undefined;
}

export interface LumenCachedPreExposureState {
  cachedPreExposure: number;
  cachedPreExposureInitialized: boolean;
  cachedLightingPreExposureEv?: number | undefined;
  lastRangeWarning?: LumenCachedPreExposureRangeCheck | undefined;
}

export interface LumenUniformPackState {
  readonly mode: 'off' | 'irradiance-field' | 'screen-probe';
  readonly lightingMode: 'surface-cache' | 'hit-lighting-for-reflections' | 'hit-lighting';
  readonly reflectionsEnabled: boolean;
  readonly reflectionsDownsampleFactor: LumenReflectionDownsampleFactor;
  readonly spDownsampleFactor: 8 | 16 | 32;
  readonly spTracingOctahedronResolution: 8 | 16;
  readonly spNumAdaptiveProbes: 4 | 8 | 16;
  readonly shortRangeAoDownsampleFactor: 1 | 2;
  readonly shortRangeAoSliceCount: 1 | 2;
  readonly shortRangeAoBentNormal: boolean;
  readonly reflMaxRoughnessForFoliage: number;
  readonly giIntensity: number;
  readonly reflectionsIntensity: number;
  readonly raysPerProbe: number;
  readonly maxDistance: number;
  readonly maxReflectionRoughness: number;
  readonly maxReflectionBounces: number;
  readonly temporalAlpha: number;
  readonly bounceFill: number;
  readonly aoRadius: number;
  readonly aoIntensity: number;
  readonly farFieldEnabled: boolean;
  readonly farFieldOcclusionOnly: boolean;
  readonly farFieldMaxTraceDistance: number;
  readonly farFieldBias: number;
  readonly farFieldDitherScale: number;
  readonly nearFieldSceneRadius: number;
  readonly probeGridW: number;
  readonly probeGridH: number;
  readonly probeAtlasH: number;
  readonly maxAdaptiveProbes: number;
  readonly maxSpHwrtRays: number;
  /** UE 5.9.0 `r.Lumen.ScreenProbeGather.StochasticInterpolation` (`refl_extra.w` bit 3; defaults to `spDownsampleFactor >= 32` — `true` on High, `false` on Epic/Cine). */
  readonly stochasticInterpolation?: boolean | undefined;
  /** UE 5.9.0 `r.Lumen.HardwareRayTracing.SampleSceneColorAtHit` (`refl_extra.w` bit 4; default `true`). */
  readonly sampleSceneColorAtHit?: boolean | undefined;
  /** UE 5.9.0 `r.Lumen.Reflections.DistantScreenTraces` (`refl_extra.w` bit 5; default `true`). */
  readonly distantScreenTraces?: boolean | undefined;
  /** UE 5.9.0 `r.Lumen.Reflections.ScreenTraces.FullResDepth` (`refl_extra.w` bit 6; default `true`). */
  readonly useFullResHzb?: boolean | undefined;
}

export function resolveRenderDims(frame: KernelStandardPipelineFrame): { rw: number; rh: number } {
  const ext = resolveRenderScaledExtent(
    frame.width,
    frame.height,
    frame.renderScale,
    frame.fixedSceneScale,
  );
  return { rw: ext.width, rh: ext.height };
}

function extractPrimarySun(frame: KernelStandardPipelineFrame) {
  const lights = frame.lights;
  if (lights !== undefined) {
    for (let i = 0; i < lights.length; i++) {
      const l = lights[i];
      if (l !== undefined && l.kind === 'directional' && l.direction !== undefined) {
        const [lx, ly, lz] = l.direction;
        const len = Math.hypot(lx, ly, lz) || 1;
        return {
          dx: -lx / len,
          dy: -ly / len,
          dz: -lz / len,
          intensity: l.intensity,
          r: l.color[0],
          g: l.color[1],
          b: l.color[2],
        };
      }
    }
  }
  const d = frame.fallbackLightDir;
  const c = frame.fallbackLightColorIntensity;
  const len = Math.hypot(d[0], d[1], d[2]) || 1;
  return {
    dx: d[0] / len,
    dy: d[1] / len,
    dz: d[2] / len,
    intensity: c[3],
    r: c[0],
    g: c[1],
    b: c[2],
  };
}

function packLumenViewMatrices(
  frame: KernelStandardPipelineFrame,
  historyValid: boolean,
  prevUnjitteredVp: Float32Array,
  sc: readonly [Float32Array, Float32Array, Float32Array, Float32Array, Float32Array, Float32Array],
  uboF32: Float32Array,
): void {
  const [invVp, invUnjit, clipToPrev, invView, identity, prevInvVp] = sc;
  const currVp = frame.camera.viewProj;
  const unjitVp = frame.camera.unjitteredViewProj ?? currVp;
  const effPrevVp = historyValid ? prevUnjitteredVp : unjitVp;
  kernelMat4Invert(currVp, invVp);
  kernelMat4Invert(effPrevVp, prevInvVp);
  if (historyValid) {
    kernelMat4Invert(unjitVp, invUnjit);
    kernelMat4Multiply(prevUnjitteredVp, invUnjit, clipToPrev);
  } else {
    clipToPrev.set(identity);
  }
  if (frame.camera.view !== undefined && frame.camera.view.length >= 16) {
    kernelMat4Invert(frame.camera.view, invView);
  } else {
    invView.set(identity);
  }
  uboF32.set(currVp, 0);
  uboF32.set(invVp, 16);
  uboF32.set(effPrevVp, 32);
  uboF32.set(invView, 48);
  uboF32.set(clipToPrev, 116);
  uboF32.set(prevInvVp, 152);
}

function packLumenEnvUniforms(
  frame: KernelStandardPipelineFrame,
  aoIntensity: number,
  uboF32: Float32Array,
): void {
  const rot = frame.envCubeRotation;
  if (rot !== undefined) {
    const len = Math.hypot(rot[0] ?? 0, rot[1] ?? 0, rot[2] ?? 0, rot[3] ?? 1) || 1;
    uboF32[104] = (rot[0] ?? 0) / len;
    uboF32[105] = (rot[1] ?? 0) / len;
    uboF32[106] = (rot[2] ?? 0) / len;
    uboF32[107] = (rot[3] ?? 1) / len;
  } else {
    uboF32[104] = 0;
    uboF32[105] = 0;
    uboF32[106] = 0;
    uboF32[107] = 1;
  }
  const hasRealCube = frame.envCubeTextureId !== undefined;
  const rawIntensity = hasRealCube ? Math.max(0, frame.envCubeIntensity ?? 1.0) : 0.0;
  const hasEnvCube = hasRealCube && rawIntensity > 1e-4;
  const mipCount = Math.max(1, frame.envCubeMipCount ?? 1);
  const isPmrem = frame.envCubePrefiltered === true;
  const specMaxMip = isPmrem ? Math.max(0, mipCount - 2) : Math.max(0, mipCount - 1);
  const envFlags =
    (hasEnvCube ? 1 : 0) | (frame.envCubeYInverted === true ? 2 : 0) | (isPmrem ? 4 : 0);
  uboF32[108] = hasEnvCube ? rawIntensity : 0.0;
  uboF32[109] = specMaxMip;
  uboF32[110] = envFlags;
  uboF32[111] = aoIntensity;
}

function encodeLightingMode(
  mode: 'surface-cache' | 'hit-lighting-for-reflections' | 'hit-lighting',
): number {
  if (mode === 'hit-lighting') return 1;
  if (mode === 'hit-lighting-for-reflections') return 2;
  return 0;
}

function positiveFiniteOrOne(v: number | undefined): number {
  return v !== undefined && Number.isFinite(v) && v > 0 ? v : 1.0;
}

const CACHED_PRE_EXP_MIN = 2 ** -16;
const CACHED_PRE_EXP_MAX = 2 ** 16;

function snapCachedPreExposure(raw: number): number {
  const clamped = Math.min(CACHED_PRE_EXP_MAX, Math.max(CACHED_PRE_EXP_MIN, raw));
  return 2 ** Math.round(Math.log2(clamped));
}

/**
 * UE 5.9.0 `EyeAdaptation::GetCachedLightingPreExposure()` (`PostProcessEyeAdaptation.cpp:240-250`):
 * clamps EV to `[-16, +16]` and returns `1 / 2^EV` (`0.0625` at default EV `4.0`).
 */
export function cachedLightingPreExposureFromEv(ev: number): number {
  const finiteEv = Number.isFinite(ev) ? ev : LUMEN_DEFAULT_CACHED_PRE_EXPOSURE_EV;
  const clamped = Math.min(
    LUMEN_CACHED_PRE_EXPOSURE_MAX_EV,
    Math.max(LUMEN_CACHED_PRE_EXPOSURE_MIN_EV, finiteEv),
  );
  return 2 ** -clamped;
}

/**
 * UE 5.9.0 FP16 Surface Cache exposure-range guard (`PostProcessEyeAdaptation.cpp:252-283`).
 * Flags when `log2(scenePreExp / cachedPreExp)` drifts outside `[-12, +8]` EV so callers can
 * surface structured telemetry warnings before cached lighting clips in FP16 atlases.
 */
export function checkCachedPreExposureRange(
  cachedPreExp: number,
  scenePreExp: number,
): LumenCachedPreExposureRangeCheck {
  const safeCached = positiveFiniteOrOne(cachedPreExp);
  const safeScene = positiveFiniteOrOne(scenePreExp);
  const cachedExposureEv = -Math.log2(safeCached);
  const sceneExposureEv = -Math.log2(safeScene);
  const evDrift = Math.log2(safeScene / safeCached);
  const minDelta = LUMEN_CACHED_PRE_EXPOSURE_SAFE_EV_MIN_DELTA;
  const maxDelta = LUMEN_CACHED_PRE_EXPOSURE_SAFE_EV_MAX_DELTA;
  const outOfRange = evDrift < minDelta || evDrift > maxDelta;
  return {
    outOfRange,
    cachedPreExposure: safeCached,
    scenePreExposure: safeScene,
    cachedExposureEv,
    sceneExposureEv,
    evDrift,
    safeRangeEv: [cachedExposureEv + minDelta, cachedExposureEv + maxDelta] as const,
    ...(outOfRange
      ? {
          warning: `Cached lighting pre-exposure drift ${evDrift.toFixed(1)} EV is outside safe FP16 range [${minDelta}, +${maxDelta}] EV (scene EV ${sceneExposureEv.toFixed(1)}, cached EV ${cachedExposureEv.toFixed(1)}). Adjust cachedLightingPreExposureEv to avoid Surface Cache clipping.`,
        }
      : {}),
  };
}

// UE 5.9.0 FLumenSceneData::CachedLightingPreExposure: scene-wide invariant pre-exposure scale
// for the persistent Surface Cache atlases (direct/indirect/final + radiosity SH). Supports an
// optional deterministic Fixed-EV anchor (`cachedLightingPreExposureEv`, UE default 4.0 EV -> 0.0625)
// while preserving snapped Frame-0 invariance when unset so existing non-auto-exposure scenes stay
// bit-identical in brightness.
export function updateCachedPreExposure(
  view: LumenViewState,
  state: LumenCachedPreExposureState,
  framePreExposure: number | undefined,
  fixedPreExposureEv?: number | undefined,
): number {
  const cur = positiveFiniteOrOne(framePreExposure);
  const targetFixedEv =
    fixedPreExposureEv !== undefined && Number.isFinite(fixedPreExposureEv)
      ? fixedPreExposureEv
      : state.cachedLightingPreExposureEv !== undefined &&
          Number.isFinite(state.cachedLightingPreExposureEv)
        ? state.cachedLightingPreExposureEv
        : undefined;
  if (!state.cachedPreExposureInitialized) {
    state.cachedPreExposure =
      targetFixedEv !== undefined
        ? cachedLightingPreExposureFromEv(targetFixedEv)
        : snapCachedPreExposure(cur);
    state.cachedPreExposureInitialized = true;
  } else if (targetFixedEv !== undefined && state.cachedLightingPreExposureEv !== targetFixedEv) {
    state.cachedPreExposure = cachedLightingPreExposureFromEv(targetFixedEv);
  }
  if (targetFixedEv !== undefined) {
    state.cachedLightingPreExposureEv = targetFixedEv;
  }
  state.lastRangeWarning = checkCachedPreExposureRange(state.cachedPreExposure, cur);
  view.cachedPreExposure = state.cachedPreExposure;
  view.cachedPreExposureInitialized = true;
  return state.cachedPreExposure;
}

function packLumenPreExposure(
  frame: KernelStandardPipelineFrame,
  historyValid: boolean,
  globalFastUpdateAmount: number,
  uboF32: Float32Array,
): void {
  const preExp = positiveFiniteOrOne(frame.preExposure);
  const prevCorr = historyValid
    ? positiveFiniteOrOne(frame.prevSceneColorPreExposureCorrection)
    : 1.0;
  uboF32[132] = preExp;
  uboF32[133] = 1.0 / preExp;
  uboF32[134] = prevCorr;
  uboF32[135] = globalFastUpdateAmount;
}

function resolveLumenNormalMode(
  frameNormalMode: KernelStandardPipelineFrame['gbufferNormalMode'],
  deferredLayout: LumenDeferredGbufLayout | undefined,
): number {
  if (deferredLayout === 'compact') return 3;
  if (deferredLayout === 'full') return 2;
  if (frameNormalMode === 'view-packed') return 1;
  return frameNormalMode === 'world' ? 2 : 0;
}

function packLumenReflFlags(state: LumenUniformPackState): number {
  let flags = 0;
  // UE 5.9.0 BaseScalability.ini: StochasticInterpolation = 1 at High (DownsampleFactor 32), 0 at Epic/Cine (<= 16).
  const stochasticInterp = state.stochasticInterpolation ?? state.spDownsampleFactor >= 32;
  if (stochasticInterp) flags |= LUMEN_REFL_FLAG_STOCHASTIC_INTERPOLATION;
  if (state.sampleSceneColorAtHit !== false) flags |= LUMEN_REFL_FLAG_SAMPLE_SCENE_COLOR_AT_HIT;
  if (state.distantScreenTraces !== false) flags |= LUMEN_REFL_FLAG_DISTANT_SCREEN_TRACES;
  // UE 5.9.0 default: r.Lumen.Reflections.ScreenTraces.FullResDepth = 1.
  if (state.useFullResHzb !== false) flags |= LUMEN_REFL_FLAG_USE_FULL_RES_HZB;
  return flags;
}

function packLumenCloudShadow(frame: KernelStandardPipelineFrame, uboF32: Float32Array): void {
  if (uboF32.length < LUMEN_UNIFORM_FLOATS) return;
  const cs = frame.cloudShadow;
  if (cs === undefined || cs.extentMeters <= 0 || cs.strength <= 0) {
    uboF32.fill(0, 220, LUMEN_UNIFORM_FLOATS);
    return;
  }
  // 220..223 (bytes 880..896): cloud_shadow_origin = (origin, extentMeters).
  // cs.origin is already in translated-world space (projected from translated-world camera.position).
  uboF32[220] = cs.origin[0];
  uboF32[221] = cs.origin[1];
  uboF32[222] = cs.origin[2];
  uboF32[223] = cs.extentMeters;
  // 224..227 (bytes 896..912): cloud_shadow_dir = (directionToLight, depthMeters)
  uboF32[224] = cs.directionToLight[0];
  uboF32[225] = cs.directionToLight[1];
  uboF32[226] = cs.directionToLight[2];
  uboF32[227] = cs.depthMeters;
  // 228..231 (bytes 912..928): cloud_shadow_right = (right, strength)
  uboF32[228] = cs.right[0];
  uboF32[229] = cs.right[1];
  uboF32[230] = cs.right[2];
  uboF32[231] = cs.strength;
  // 232..235 (bytes 928..944): cloud_shadow_up = (up, 0)
  uboF32[232] = cs.up[0];
  uboF32[233] = cs.up[1];
  uboF32[234] = cs.up[2];
  uboF32[235] = 0.0;
}

function packLumenFogAndReflUniforms(
  frame: KernelStandardPipelineFrame,
  state: LumenUniformPackState,
  view: LumenViewState,
  lightingSnap: LumenGlobalLightingSnapshot,
  rw: number,
  rh: number,
  uboF32: Float32Array,
): void {
  const [tr, tg, tb] = lightingSnap.solar.transmittance;
  const sunIdxF = lightingSnap.solar.sunLightIndex >= 0 ? lightingSnap.solar.sunLightIndex : -1.0;
  uboF32[136] = tr;
  uboF32[137] = tg;
  uboF32[138] = tb;
  uboF32[139] = sunIdxF;
  const ls = lightingSnap.localDirtySphere;
  uboF32[140] = ls[0];
  uboF32[141] = ls[1];
  uboF32[142] = ls[2];
  uboF32[143] = lightingSnap.localFastUpdateAmount > 0 ? ls[3] : 0.0;
  uboF32[144] = state.farFieldEnabled ? 1.0 : 0.0;
  uboF32[145] = state.farFieldOcclusionOnly ? 1.0 : 0.0;
  uboF32[146] = Math.max(state.maxDistance, state.farFieldMaxTraceDistance);
  uboF32[147] = Math.max(0.0, state.farFieldBias);
  uboF32[148] = Math.max(1.0, state.nearFieldSceneRadius);
  uboF32[149] = Math.max(0.0, state.farFieldDitherScale);
  uboF32[150] = frame.lights?.length ?? 0;
  uboF32[151] = 1.0 / positiveFiniteOrOne(view.cachedPreExposure);
  // 152..167 (bytes 608..672): prev_inv_view_proj is written by packLumenViewMatrices.
  // UE 5.9.0 LumenTracingUtils.cpp:31-36 (r.Lumen.HeightFog = 1, HeightFogOnGI = 0):
  // Reuse authoritative scene height-fog & sky-atmosphere aerial perspective uniform packers.
  writeFogUniform(uboF32, 168, frame.fog, frame.camera.preViewTranslation, frame.atmosphereAerial);
  uboF32[177] = unitWeight(frame.fog?.skyOpacity ?? 1);
  uboF32[178] = 1.0;
  uboF32[179] = 0.0;
  packAtmosphereAerialUniform(uboF32, 180, frame.atmosphereAerial, frame.lights);
  // 208..211 (bytes 832..848): refl_extra (x = reflDownsampleFactor: 1=full, 2=half; y = maxReflRays; z = reflMaxRoughnessForFoliage; w = reflFlags).
  const { maxReflRays } = computeReflTraceExtent(rw, rh, state.reflectionsDownsampleFactor);
  uboF32[208] = state.reflectionsDownsampleFactor;
  uboF32[209] = maxReflRays;
  uboF32[210] = state.reflMaxRoughnessForFoliage;
  uboF32[211] = packLumenReflFlags(state);
  // 212..215 (bytes 848..864): sp_scalability (x = spDownsampleFactor, y = spTracingOctRes, z = spNumAdaptiveProbes, w = spIrradianceFormat [0=SH3, 1=Oct6x6+2]).
  const spIrradianceFormat = state.spDownsampleFactor <= 16 ? 0.0 : 1.0;
  uboF32[212] = state.spDownsampleFactor;
  uboF32[213] = state.spTracingOctahedronResolution;
  uboF32[214] = state.spNumAdaptiveProbes;
  uboF32[215] = spIrradianceFormat;
  // 216..219 (bytes 864..880): ao_scalability (x = shortRangeAoDownsampleFactor, y = shortRangeAoSliceCount, z = shortRangeAoBentNormal, w = hzbMipCount).
  uboF32[216] = state.shortRangeAoDownsampleFactor;
  uboF32[217] = state.shortRangeAoSliceCount;
  uboF32[218] = state.shortRangeAoBentNormal ? 1.0 : 0.0;
  uboF32[219] = LUMEN_HZB_PYRAMID_MIPS;
  // 220..235 (bytes 880..944): cloud_shadow_{origin,dir,right,up}.
  packLumenCloudShadow(frame, uboF32);
}

export function packLumenUniforms(
  frame: KernelStandardPipelineFrame,
  state: LumenUniformPackState,
  view: LumenViewState,
  sc: readonly [Float32Array, Float32Array, Float32Array, Float32Array, Float32Array, Float32Array],
  lightingSnap: LumenGlobalLightingSnapshot,
  deferredLayout: LumenDeferredGbufLayout | undefined,
  uboF32: Float32Array,
): void {
  const skipView = shouldSkipLumenForView(frame);
  const histOk = view.historyValid && !skipView;
  packLumenViewMatrices(frame, histOk, view.prevUnjitteredVp, sc, uboF32);

  const sun = extractPrimarySun(frame);
  const { rw, rh } = resolveRenderDims(frame);
  const nMode = resolveLumenNormalMode(frame.gbufferNormalMode, deferredLayout);
  const effMode = skipView ? 'off' : state.mode;
  const modeCode = effMode === 'off' ? 0 : effMode === 'irradiance-field' ? 1 : 2;
  const v4 = (off: number, x: number, y: number, z: number, w: number) => {
    uboF32[off] = x;
    uboF32[off + 1] = y;
    uboF32[off + 2] = z;
    uboF32[off + 3] = w;
  };
  const p = frame.camera.position;
  const pp = histOk ? view.prevCamPos : p;
  v4(64, p[0], p[1], p[2], state.maxDistance);
  v4(68, sun.dx, sun.dy, sun.dz, sun.intensity);
  v4(72, sun.r, sun.g, sun.b, state.bounceFill);
  const sky = lightingSnap.missSky;
  v4(76, sky[0], sky[1], sky[2], sky[3]);
  v4(80, rw, rh, view.frameIndex, nMode);
  v4(84, state.giIntensity, state.raysPerProbe, modeCode, state.temporalAlpha);
  v4(
    88,
    state.reflectionsIntensity,
    state.maxReflectionRoughness,
    effMode !== 'off' && state.reflectionsEnabled ? (view.reflHistoryValid ? 2 : 1) : 0,
    histOk ? 1 : 0,
  );
  v4(92, state.probeGridW, state.probeGridH, 1, state.aoRadius);
  v4(
    96,
    state.probeAtlasH,
    state.maxAdaptiveProbes,
    state.maxSpHwrtRays,
    lightingSnap.localFastUpdateAmount,
  );
  const pvt = frame.camera.preViewTranslation;
  v4(100, pvt?.[0] ?? 0, pvt?.[1] ?? 0, pvt?.[2] ?? 0, state.maxReflectionBounces);
  packLumenEnvUniforms(frame, state.aoIntensity, uboF32);
  v4(112, pp[0], pp[1], pp[2], encodeLightingMode(state.lightingMode));
  packLumenPreExposure(frame, histOk, lightingSnap.globalFastUpdateAmount, uboF32);
  packLumenFogAndReflUniforms(frame, state, view, lightingSnap, rw, rh, uboF32);
}
