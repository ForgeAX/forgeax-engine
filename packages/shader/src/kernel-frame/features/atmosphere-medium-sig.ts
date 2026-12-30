// Internal typed-storage medium and view signature helpers for atmosphere LUT freshness.
// Preserves exact IEEE-754 `toFixed`/`toExponential` formatting with zero closure boxing.

import { extractProjectionNearFar } from '../depth-pyramid.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export function writeAtmosphereProjectionBounds(
  out: Float32Array,
  camera: KernelStandardPipelineFrame['camera'],
  vp: Float32Array,
  captureOriginZero: boolean,
): void {
  const range = extractProjectionNearFar(camera);
  const isOrtho =
    camera.projection === 'orthographic' ||
    range.isOrtho > 0.5 ||
    (vp.length >= 16 &&
      Math.abs(vp[3] ?? 0) < 1e-6 &&
      Math.abs(vp[7] ?? 0) < 1e-6 &&
      Math.abs(vp[11] ?? 0) < 1e-6 &&
      Math.abs((vp[15] ?? 0) - 1) < 1e-4);
  out[228] = range.near;
  out[229] = range.far;
  out[230] = captureOriginZero || !isOrtho ? 0 : 1;
  out[231] = 0;
}

export interface AtmosphereMediumSigState {
  readonly physical: boolean;
  readonly planetRadius: number;
  readonly atmosphereHeight: number;
  readonly rayleighScattering: readonly [number, number, number];
  readonly rayleighScaleHeight: number;
  readonly mieScattering: number;
  readonly mieAbsorption: number;
  readonly mieScaleHeight: number;
  readonly mieAnisotropy: number;
  readonly absorption: readonly [number, number, number];
  readonly absorptionPeakHeight: number;
  readonly absorptionHalfWidth: number;
  readonly multipleScattering: number;
  readonly groundColor: readonly [number, number, number];
  readonly aerialPerspectiveDistanceScale: number;
  readonly aerialPerspectiveQuality: string;
  readonly sampleCountMaxPerSlice: number;
}

export class AtmosphereMediumSigTracker {
  private readonly values = new Float64Array(20).fill(Number.NaN);
  private readonly parts: string[] = new Array(20).fill('');
  private sig = '';

  private syncBase(state: AtmosphereMediumSigState): void {
    const vals = this.values;
    const parts = this.parts;
    let v = state.physical ? 1 : 0;
    if (vals[0] !== v) {
      vals[0] = v;
      parts[0] = v.toFixed(0);
      this.sig = '';
    }
    v = state.planetRadius;
    if (vals[1] !== v) {
      vals[1] = v;
      parts[1] = v.toFixed(2);
      this.sig = '';
    }
    v = state.atmosphereHeight;
    if (vals[2] !== v) {
      vals[2] = v;
      parts[2] = v.toFixed(2);
      this.sig = '';
    }
    v = state.rayleighScattering[0];
    if (vals[3] !== v) {
      vals[3] = v;
      parts[3] = v.toExponential(5);
      this.sig = '';
    }
    v = state.rayleighScattering[1];
    if (vals[4] !== v) {
      vals[4] = v;
      parts[4] = v.toExponential(5);
      this.sig = '';
    }
    v = state.rayleighScattering[2];
    if (vals[5] !== v) {
      vals[5] = v;
      parts[5] = v.toExponential(5);
      this.sig = '';
    }
    v = state.rayleighScaleHeight;
    if (vals[6] !== v) {
      vals[6] = v;
      parts[6] = v.toFixed(2);
      this.sig = '';
    }
    v = state.mieScattering;
    if (vals[7] !== v) {
      vals[7] = v;
      parts[7] = v.toExponential(5);
      this.sig = '';
    }
    v = state.mieAbsorption;
    if (vals[8] !== v) {
      vals[8] = v;
      parts[8] = v.toExponential(5);
      this.sig = '';
    }
    v = state.mieScaleHeight;
    if (vals[9] !== v) {
      vals[9] = v;
      parts[9] = v.toFixed(2);
      this.sig = '';
    }
  }

  private syncTail(state: AtmosphereMediumSigState): void {
    const vals = this.values;
    const parts = this.parts;
    let v = state.mieAnisotropy;
    if (vals[10] !== v) {
      vals[10] = v;
      parts[10] = v.toFixed(5);
      this.sig = '';
    }
    v = state.absorption[0];
    if (vals[11] !== v) {
      vals[11] = v;
      parts[11] = v.toExponential(5);
      this.sig = '';
    }
    v = state.absorption[1];
    if (vals[12] !== v) {
      vals[12] = v;
      parts[12] = v.toExponential(5);
      this.sig = '';
    }
    v = state.absorption[2];
    if (vals[13] !== v) {
      vals[13] = v;
      parts[13] = v.toExponential(5);
      this.sig = '';
    }
    v = state.absorptionPeakHeight;
    if (vals[14] !== v) {
      vals[14] = v;
      parts[14] = v.toFixed(2);
      this.sig = '';
    }
    v = state.absorptionHalfWidth;
    if (vals[15] !== v) {
      vals[15] = v;
      parts[15] = v.toFixed(2);
      this.sig = '';
    }
    v = state.multipleScattering;
    if (vals[16] !== v) {
      vals[16] = v;
      parts[16] = v.toFixed(4);
      this.sig = '';
    }
    v = state.groundColor[0];
    if (vals[17] !== v) {
      vals[17] = v;
      parts[17] = v.toFixed(5);
      this.sig = '';
    }
    v = state.groundColor[1];
    if (vals[18] !== v) {
      vals[18] = v;
      parts[18] = v.toFixed(5);
      this.sig = '';
    }
    v = state.groundColor[2];
    if (vals[19] !== v) {
      vals[19] = v;
      parts[19] = v.toFixed(5);
      this.sig = '';
    }
  }

  compute(state: AtmosphereMediumSigState): string {
    this.syncBase(state);
    this.syncTail(state);
    if (!this.sig) this.sig = this.parts.join('|');
    return this.sig;
  }
}

export function formatAtmosphereAerialSig(
  sunDirSig: string,
  frame: KernelStandardPipelineFrame,
  state: AtmosphereMediumSigState,
): string {
  const vp = frame.camera.unjitteredViewProj ?? frame.camera.viewProj;
  const pvt = frame.camera.preViewTranslation;
  const wx = frame.camera.position[0] - (pvt?.[0] ?? 0);
  const wy = frame.camera.position[1] - (pvt?.[1] ?? 0);
  const wz = frame.camera.position[2] - (pvt?.[2] ?? 0);
  if (vp.length >= 16) {
    return `${sunDirSig}|pos:${wx.toFixed(2)},${wy.toFixed(2)},${wz.toFixed(2)}|vp:${(vp[0] ?? 0).toFixed(4)},${(vp[5] ?? 0).toFixed(4)},${(vp[8] ?? 0).toFixed(4)},${(vp[10] ?? 0).toFixed(4)},${(vp[12] ?? 0).toFixed(3)},${(vp[13] ?? 0).toFixed(3)},${(vp[14] ?? 0).toFixed(3)}|ap:${state.aerialPerspectiveDistanceScale.toFixed(4)}|q:${state.aerialPerspectiveQuality}:${state.sampleCountMaxPerSlice}`;
  }
  return `${sunDirSig}|pos:${wx.toFixed(2)},${wy.toFixed(2)},${wz.toFixed(2)}|vp:none|ap:${state.aerialPerspectiveDistanceScale.toFixed(4)}|q:${state.aerialPerspectiveQuality}:${state.sampleCountMaxPerSlice}`;
}
