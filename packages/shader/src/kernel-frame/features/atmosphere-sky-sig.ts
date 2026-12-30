// Zero-buffer signature matching and formatting for atmosphere LUT freshness checks.
// Matches live state/frame inputs directly against the existing cached/pending signature
// strings without allocating intermediate arrays, `join('|')` strings, or resident buffers.
// Each tier defines its ordered field traversal once for both matching and building.

import { resolveAtmosphereSunLightIndex } from '../ground-solar.js';
import type { KernelStandardLightInput, KernelStandardPipelineFrame } from '../types.js';
import {
  type AtmosphereMutableState,
  resolveSunFromFrame,
  SKY_VIEW_HEIGHT,
  usesWorldSkyAxis,
} from './atmosphere-sky-view.js';

const SEP_PIPE = 124; // '|'
const SEP_COMMA = 44; // ','
const SEP_END = 0;

function formatToken(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (v === 0) return '0';
  if (v === 1) return '1';
  if (v === -1) return '-1';
  return `${v}`;
}

function matchToken(s: string, pos: number, v: unknown, sep: number): number {
  const str = formatToken(v);
  if (str.length > 0 && !s.startsWith(str, pos)) return -1;
  const end = pos + str.length;
  if (sep === SEP_END) return end === s.length ? end : -1;
  return end < s.length && s.charCodeAt(end) === sep ? end + 1 : -1;
}

function visitScalar(
  s: string | undefined,
  pos: number,
  v: unknown,
  sep: number,
  parts: unknown[] | undefined,
): number {
  if (parts !== undefined) {
    parts.push(v);
    return 0;
  }
  return s === undefined ? -1 : matchToken(s, pos, v, sep);
}

function visitTuple3(
  s: string | undefined,
  pos: number,
  v: ArrayLike<unknown> | undefined,
  sep: number,
  parts: unknown[] | undefined,
): number {
  if (parts !== undefined) {
    parts.push(v);
    return 0;
  }
  if (s === undefined) return -1;
  if (v === undefined || v === null) return matchToken(s, pos, '', sep);
  if (v.length !== 3) return matchToken(s, pos, String(v), sep);
  let p = matchToken(s, pos, v[0], SEP_COMMA);
  if (p < 0) return -1;
  p = matchToken(s, p, v[1], SEP_COMMA);
  if (p < 0) return -1;
  return matchToken(s, p, v[2], sep);
}

function visitVp(
  s: string | undefined,
  pos: number,
  vp: ArrayLike<unknown>,
  sep: number,
  parts: unknown[] | undefined,
): number {
  if (parts !== undefined) {
    parts.push(vp);
    return 0;
  }
  if (s === undefined) return -1;
  if (vp === undefined || vp === null || vp.length !== 16) {
    return matchToken(s, pos, vp === undefined || vp === null ? '' : String(vp), sep);
  }
  let p = pos;
  for (let i = 0; i < 15; i++) {
    p = matchToken(s, p, vp[i], SEP_COMMA);
    if (p < 0) return -1;
  }
  return matchToken(s, p, vp[15], sep);
}

function walkMedium(
  s: string | undefined,
  pos: number,
  state: AtmosphereMutableState,
  endSep: number,
  parts: unknown[] | undefined,
): number {
  let p = pos;
  p = visitScalar(s, p, state.physical, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.planetRadius, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.atmosphereHeight, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitTuple3(s, p, state.rayleighScattering, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.rayleighScaleHeight, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.mieScattering, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.mieAbsorption, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.mieScaleHeight, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.mieAnisotropy, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitTuple3(s, p, state.absorption, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.absorptionPeakHeight, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.absorptionHalfWidth, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.multipleScattering, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitTuple3(s, p, state.groundColor, SEP_PIPE, parts);
  if (p < 0) return -1;
  return visitScalar(s, p, state.transmittanceSmallFormat, endSep, parts);
}

function walkSunDir(
  s: string | undefined,
  pos: number,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
  endSep: number,
  parts: unknown[] | undefined,
): number {
  let p = walkMedium(s, pos, state, SEP_PIPE, parts);
  if (p < 0) return -1;

  const primary = resolveSunFromFrame(frame, state.explicitSunDir, scratch);
  p = visitTuple3(s, p, scratch, SEP_PIPE, parts);
  if (p < 0) return -1;

  const lights = frame.lights;
  let secondary: KernelStandardLightInput | undefined;
  if (lights !== undefined && lights.length > 0) {
    const sIdx = resolveAtmosphereSunLightIndex(lights, undefined, 1);
    if (sIdx >= 0) secondary = lights[sIdx];
  }

  const sunColor = state.explicitSunColor ?? primary?.color ?? state.sunColor;
  p = visitTuple3(s, p, sunColor, SEP_PIPE, parts);
  if (p < 0) return -1;
  const sunIntensity = state.explicitSunIntensity ?? primary?.intensity ?? state.sunIntensity;
  p = visitScalar(s, p, sunIntensity, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.exposureScale, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitTuple3(s, p, state.skyLuminanceFactor, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitTuple3(s, p, secondary?.direction, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitTuple3(s, p, secondary?.color, SEP_PIPE, parts);
  if (p < 0) return -1;
  return visitScalar(s, p, secondary?.intensity, endSep, parts);
}

// The nonlinear latitude mapping has its tightest spacing at the horizon.
// Restrict any difference in local up to a small fraction of that spacing.
// Rounded components are absolute cells, so slow motion cannot accumulate drift.
const UP_CELL = (2 * Math.PI) / ((SKY_VIEW_HEIGHT - 1) ** 2 * 32);

function walkWorldObserver(
  s: string | undefined,
  pos: number,
  frame: KernelStandardPipelineFrame,
  ground: number,
  parts: unknown[] | undefined,
): number {
  const { position, preViewTranslation: offset } = frame.camera;
  const x = position[0] - (offset?.[0] ?? 0);
  const y = position[1] - (offset?.[1] ?? 0) + ground;
  const z = position[2] - (offset?.[2] ?? 0);
  const radius = Math.hypot(x, y, z);
  const scale = radius > 0.1 ? 1 / (radius * UP_CELL) : 0;
  // atmosphere_observer clamps the radial distance at ground + 0.005 km.
  // Outside the floor retain the actual radius. The polar basis changes
  // discontinuously near +/-X, so compare the exact position there.
  let p = visitScalar(s, pos, Math.max(ground + 5, radius), SEP_PIPE, parts);
  if (p < 0) return -1;
  const polar = Math.abs(x) >= 0.99 * radius;
  p = visitScalar(s, p, polar ? x : Math.round(x * scale), SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, polar ? y : Math.round(y * scale), SEP_PIPE, parts);
  if (p < 0) return -1;
  return visitScalar(s, p, polar ? z : Math.round(z * scale), SEP_END, parts);
}

function walkSkyViewAtAlt(
  s: string | undefined,
  pos: number,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  altitudeMeters: number,
  scratch: [number, number, number],
  endSep: number,
  parts: unknown[] | undefined,
  worldAxis = false,
): number {
  let p = walkSunDir(s, pos, frame, state, scratch, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, worldAxis ? 'world' : altitudeMeters, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.skyViewSampleCountMin, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.skyViewSampleCountMax, SEP_PIPE, parts);
  if (p < 0) return -1;
  if (worldAxis) return walkWorldObserver(s, p, frame, state.planetRadius, parts);
  return visitVp(s, p, frame.camera.unjitteredViewProj ?? frame.camera.viewProj, endSep, parts);
}

function walkIblView(
  s: string | undefined,
  pos: number,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
  parts: unknown[] | undefined,
): number {
  const capPos = state.capture.position;
  const p = walkSkyViewAtAlt(s, pos, frame, state, capPos[1], scratch, SEP_PIPE, parts);
  if (p < 0) return -1;
  return visitTuple3(s, p, capPos, SEP_END, parts);
}

function walkAerial(
  s: string | undefined,
  pos: number,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
  parts: unknown[] | undefined,
): number {
  const camPos = frame.camera.position;
  const pvt = frame.camera.preViewTranslation;
  const altitude = camPos[1] - (pvt?.[1] ?? 0);
  let p = walkSkyViewAtAlt(s, pos, frame, state, altitude, scratch, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitTuple3(s, p, camPos, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitTuple3(s, p, pvt, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.aerialPerspectiveDistanceScale, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.aerialPerspectiveStartDepth, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.aerialPerspectiveQuality, SEP_PIPE, parts);
  if (p < 0) return -1;
  p = visitScalar(s, p, state.fastAerialDepth, SEP_PIPE, parts);
  if (p < 0) return -1;
  return visitScalar(s, p, state.sampleCountMaxPerSlice, SEP_END, parts);
}

export function matchesAtmosphereMediumSig(
  sig: string | undefined,
  state: AtmosphereMutableState,
): boolean {
  return sig !== undefined && walkMedium(sig, 0, state, SEP_END, undefined) >= 0;
}

export function buildAtmosphereMediumSig(state: AtmosphereMutableState): string {
  const parts: unknown[] = [];
  walkMedium(undefined, 0, state, SEP_END, parts);
  return parts.join('|');
}

export function matchesAtmosphereSunDirSig(
  sig: string | undefined,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
): boolean {
  return sig !== undefined && walkSunDir(sig, 0, frame, state, scratch, SEP_END, undefined) >= 0;
}

export function buildAtmosphereSunDirSig(
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
): string {
  const parts: unknown[] = [];
  walkSunDir(undefined, 0, frame, state, scratch, SEP_END, parts);
  return parts.join('|');
}

export function matchesAtmosphereSkyViewSig(
  sig: string | undefined,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
): boolean {
  if (sig === undefined) return false;
  const altitude = frame.camera.position[1] - (frame.camera.preViewTranslation?.[1] ?? 0);
  return (
    walkSkyViewAtAlt(
      sig,
      0,
      frame,
      state,
      altitude,
      scratch,
      SEP_END,
      undefined,
      usesWorldSkyAxis(frame, state),
    ) >= 0
  );
}

export function buildAtmosphereSkyViewSig(
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
): string {
  const parts: unknown[] = [];
  const altitude = frame.camera.position[1] - (frame.camera.preViewTranslation?.[1] ?? 0);
  walkSkyViewAtAlt(
    undefined,
    0,
    frame,
    state,
    altitude,
    scratch,
    SEP_END,
    parts,
    usesWorldSkyAxis(frame, state),
  );
  return parts.join('|');
}

export function matchesAtmosphereIblViewSig(
  sig: string | undefined,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
): boolean {
  return sig !== undefined && walkIblView(sig, 0, frame, state, scratch, undefined) >= 0;
}

export function buildAtmosphereIblViewSig(
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
): string {
  const parts: unknown[] = [];
  walkIblView(undefined, 0, frame, state, scratch, parts);
  return parts.join('|');
}

export function matchesAtmosphereAerialSig(
  sig: string | undefined,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
): boolean {
  return sig !== undefined && walkAerial(sig, 0, frame, state, scratch, undefined) >= 0;
}

export function buildAtmosphereAerialSig(
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMutableState,
  scratch: [number, number, number],
): string {
  const parts: unknown[] = [];
  walkAerial(undefined, 0, frame, state, scratch, parts);
  return parts.join('|');
}
