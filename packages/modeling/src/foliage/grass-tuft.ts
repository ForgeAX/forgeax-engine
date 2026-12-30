// Zero-WASM multi-blade radial grass tuft / tussock MeshAsset factory.
//
// Builds a single merged domed tuft geometry with curved arching blades,
// canonical root-to-tip UVs, optional tip-weight UV1, optional linear vertex
// color ramp, and upward-biased hemispherical normals (default) or smooth
// blade normals with valid vec4 tangents.

import { createMeshBuilder, geometryError } from '@forgeax/engine-geometry';
import {
  type AssetError,
  err,
  type MeshAsset,
  ok,
  type Result,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { cos, pow, sin } from '../dmath';
import { createMulberry32 } from './frame-arrays';
import { recomputeNormals } from './mesh-ops-ext';
import { type LinearColorInput, transferRadialNormals } from './normal-transfer';

/** Options for `createGrassTuftGeometry`. */
export interface GrassTuftGeometryOptions {
  /** Number of radial arching blades around `+Y` (integer `>= 3`; default `20`). */
  readonly bladeCount?: number;
  /** Lengthwise quad segments per blade (integer `>= 1`; default `3`). */
  readonly segments?: number;
  /** Min/max blade arch height `[min, max]` in meters (`0 < min <= max`; default `[0.28, 0.54]`). */
  readonly heightRange?: readonly [number, number];
  /** Min/max outward radial reach `[min, max]` in meters (`0 <= min <= max`; default `[0.42, 0.88]`). */
  readonly leanRange?: readonly [number, number];
  /** Min/max full blade base width `[min, max]` in meters (`0 < min <= max`; default `[0.12, 0.2]`). */
  readonly baseWidthRange?: readonly [number, number];
  /** Fraction of blade width removed at the tip in `[0, 1]` (default `0.85`). */
  readonly tipTaper?: number;
  /** Base radial offset from tuft origin in meters (`>= 0`; default `0.04`). */
  readonly innerRadius?: number;
  /** Random azimuth jitter amplitude in radians (`>= 0`; default `0.42`). */
  readonly yawJitter?: number;
  /** Deterministic PRNG seed (default `1337`). */
  readonly seed?: number;
  /**
   * Shading normal strategy:
   * - `'hemisphere'` (default): radial dome normals biased upward so tufts read smoothly at distance (`twoSidedNormalFlip: false`).
   * - `'blade'`: smooth geometric per-blade normals.
   */
  readonly normalMode?: 'hemisphere' | 'blade';
  /** Optional linear RGB/RGBA base color; enables `COLOR_0` root-to-tip ramp when set (with `tipColor` defaulting to `baseColor`). */
  readonly baseColor?: LinearColorInput;
  /** Optional linear RGB/RGBA tip color; enables `COLOR_0` root-to-tip ramp when set (with `baseColor` defaulting to `tipColor`). */
  readonly tipColor?: LinearColorInput;
  /** When `true`, writes `uv1 = [u, t]` (root `0` to tip `1`) for wind/shading weights (default `false`). */
  readonly writeTipWeightUv1?: boolean;
}

const OP_NAME = 'createGrassTuftGeometry';

interface ValidatedTuftOptions {
  readonly bladeCount: number;
  readonly segments: number;
  readonly heightRange: readonly [number, number];
  readonly leanRange: readonly [number, number];
  readonly baseWidthRange: readonly [number, number];
  readonly tipTaper: number;
  readonly innerRadius: number;
  readonly yawJitter: number;
  readonly seed: number;
  readonly normalMode: 'hemisphere' | 'blade';
  readonly baseColor: readonly [number, number, number, number] | undefined;
  readonly tipColor: readonly [number, number, number, number] | undefined;
  readonly writeTipWeightUv1: boolean;
}

function validateRange(
  field: string,
  range: readonly [number, number],
  allowZeroMin: boolean,
): Result<readonly [number, number], AssetError> {
  if (range.length !== 2) {
    return err(geometryError(field, 'must be a [min, max] pair', { operation: OP_NAME }));
  }
  const min = range[0];
  const max = range[1];
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    return err(geometryError(field, 'must contain finite numbers', { operation: OP_NAME }));
  }
  if (allowZeroMin ? min < 0 : min <= 0) {
    return err(
      geometryError(field, allowZeroMin ? 'min must be >= 0' : 'min must be > 0', {
        operation: OP_NAME,
      }),
    );
  }
  if (max < min) {
    return err(geometryError(field, 'max must be >= min', { operation: OP_NAME }));
  }
  return ok([min, max]);
}

function parseOptionalColor(
  field: string,
  color: LinearColorInput | undefined,
): Result<readonly [number, number, number, number] | undefined, AssetError> {
  if (color === undefined) return ok(undefined);
  if (color.length !== 3 && color.length !== 4) {
    return err(
      geometryError(field, 'must be 3 (RGB) or 4 (RGBA) finite numbers', { operation: OP_NAME }),
    );
  }
  const a = color.length === 4 ? color[3] : 1;
  if (
    !Number.isFinite(color[0]) ||
    !Number.isFinite(color[1]) ||
    !Number.isFinite(color[2]) ||
    !Number.isFinite(a)
  ) {
    return err(geometryError(field, 'must contain finite numbers', { operation: OP_NAME }));
  }
  return ok([color[0], color[1], color[2], a]);
}

function validateTuftCounts(
  options: GrassTuftGeometryOptions,
): Result<{ readonly bladeCount: number; readonly segments: number }, AssetError> {
  const bladeCount = options.bladeCount ?? 20;
  if (!Number.isSafeInteger(bladeCount) || bladeCount < 3) {
    return err(geometryError('bladeCount', 'must be an integer >= 3', { operation: OP_NAME }));
  }
  const segments = options.segments ?? 3;
  if (!Number.isSafeInteger(segments) || segments < 1) {
    return err(geometryError('segments', 'must be an integer >= 1', { operation: OP_NAME }));
  }
  return ok({ bladeCount, segments });
}

function validateTuftScalars(options: GrassTuftGeometryOptions): Result<
  {
    readonly tipTaper: number;
    readonly innerRadius: number;
    readonly yawJitter: number;
    readonly seed: number;
  },
  AssetError
> {
  const tipTaper = options.tipTaper ?? 0.85;
  if (!Number.isFinite(tipTaper) || tipTaper < 0 || tipTaper > 1) {
    return err(geometryError('tipTaper', 'must be finite and in [0, 1]', { operation: OP_NAME }));
  }
  const innerRadius = options.innerRadius ?? 0.04;
  if (!Number.isFinite(innerRadius) || innerRadius < 0) {
    return err(geometryError('innerRadius', 'must be finite and >= 0', { operation: OP_NAME }));
  }
  const yawJitter = options.yawJitter ?? 0.42;
  if (!Number.isFinite(yawJitter) || yawJitter < 0) {
    return err(geometryError('yawJitter', 'must be finite and >= 0', { operation: OP_NAME }));
  }
  const seed = options.seed ?? 1337;
  if (!Number.isFinite(seed)) {
    return err(geometryError('seed', 'must be finite', { operation: OP_NAME }));
  }
  return ok({ tipTaper, innerRadius, yawJitter, seed });
}

function validateTuftOptions(
  options: GrassTuftGeometryOptions,
): Result<ValidatedTuftOptions, AssetError> {
  const countsRes = validateTuftCounts(options);
  if (!countsRes.ok) return countsRes;
  const heightRes = validateRange('heightRange', options.heightRange ?? [0.28, 0.54], false);
  if (!heightRes.ok) return heightRes;
  const leanRes = validateRange('leanRange', options.leanRange ?? [0.42, 0.88], true);
  if (!leanRes.ok) return leanRes;
  const widthRes = validateRange('baseWidthRange', options.baseWidthRange ?? [0.12, 0.2], false);
  if (!widthRes.ok) return widthRes;
  const scalarsRes = validateTuftScalars(options);
  if (!scalarsRes.ok) return scalarsRes;

  const normalMode = options.normalMode ?? 'hemisphere';
  if (normalMode !== 'hemisphere' && normalMode !== 'blade') {
    return err(
      geometryError('normalMode', "must be 'hemisphere' or 'blade'", { operation: OP_NAME }),
    );
  }
  const baseRes = parseOptionalColor('baseColor', options.baseColor);
  if (!baseRes.ok) return baseRes;
  const tipRes = parseOptionalColor('tipColor', options.tipColor);
  if (!tipRes.ok) return tipRes;

  return ok({
    ...countsRes.value,
    heightRange: heightRes.value,
    leanRange: leanRes.value,
    baseWidthRange: widthRes.value,
    ...scalarsRes.value,
    normalMode,
    baseColor: baseRes.value ?? tipRes.value,
    tipColor: tipRes.value ?? baseRes.value,
    writeTipWeightUv1: options.writeTipWeightUv1 === true,
  });
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Create a deterministic, zero-WASM radial multi-blade grass tuft / tussock `MeshAsset`.
 *
 * Defaults build a low domed 20-blade tussock (~1.1–1.8 m wide × 0.3–0.54 m tall)
 * that stays legible in mid/far landscape shots, with canonical root-to-tip UVs,
 * optional `COLOR_0` ramp and `uv1` tip weights, and upward-biased hemispherical
 * normals suited for `twoSidedNormalFlip: false`.
 */
export function createGrassTuftGeometry(
  options: GrassTuftGeometryOptions = {},
): Result<MeshAsset, AssetError> {
  const valid = validateTuftOptions(options);
  if (!valid.ok) return valid;
  const cfg = valid.value;

  const vertsPerBlade = (cfg.segments + 1) * 2;
  const vertexCount = cfg.bladeCount * vertsPerBlade;
  const indexCount = cfg.bladeCount * cfg.segments * 6;
  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const uv1s = cfg.writeTipWeightUv1 ? new Float32Array(vertexCount * 2) : undefined;
  const hasColor = cfg.baseColor !== undefined && cfg.tipColor !== undefined;
  const colors = hasColor ? new Float32Array(vertexCount * 4) : undefined;
  const indices = vertexCount > 65535 ? new Uint32Array(indexCount) : new Uint16Array(indexCount);

  const rng = createMulberry32(cfg.seed);
  const tau = Math.PI * 2;
  let vOff = 0;
  let iOff = 0;

  for (let b = 0; b < cfg.bladeCount; b++) {
    const yaw = (b / cfg.bladeCount) * tau + (rng() - 0.5) * cfg.yawJitter;
    const dx = cos(yaw);
    const dz = sin(yaw);
    const px = -dz;
    const pz = dx;
    const height = lerp(cfg.heightRange[0], cfg.heightRange[1], rng());
    const lean = lerp(cfg.leanRange[0], cfg.leanRange[1], rng());
    const halfBaseW = 0.5 * lerp(cfg.baseWidthRange[0], cfg.baseWidthRange[1], rng());
    const baseR = cfg.innerRadius * (0.5 + 0.5 * rng());

    for (let s = 0; s <= cfg.segments; s++) {
      const t = s / cfg.segments;
      const rOut = baseR + sin(t * Math.PI * 0.52) * lean;
      const cy = sin(t * Math.PI * 0.72) * height;
      const halfW = halfBaseW * (1 - t * cfg.tipTaper);

      const vi = vOff + s * 2;
      const p3 = vi * 3;
      positions[p3] = dx * rOut - px * halfW;
      positions[p3 + 1] = cy;
      positions[p3 + 2] = dz * rOut - pz * halfW;
      positions[p3 + 3] = dx * rOut + px * halfW;
      positions[p3 + 4] = cy;
      positions[p3 + 5] = dz * rOut + pz * halfW;

      const u2 = vi * 2;
      uvs[u2] = 0;
      uvs[u2 + 1] = t;
      uvs[u2 + 2] = 1;
      uvs[u2 + 3] = t;
      if (uv1s !== undefined) {
        uv1s[u2] = 0;
        uv1s[u2 + 1] = t;
        uv1s[u2 + 2] = 1;
        uv1s[u2 + 3] = t;
      }
      if (colors !== undefined && cfg.baseColor !== undefined && cfg.tipColor !== undefined) {
        const ct = pow(t, 0.65);
        const r = lerp(cfg.baseColor[0], cfg.tipColor[0], ct);
        const g = lerp(cfg.baseColor[1], cfg.tipColor[1], ct);
        const bl = lerp(cfg.baseColor[2], cfg.tipColor[2], ct);
        const a = lerp(cfg.baseColor[3], cfg.tipColor[3], ct);
        const c4 = vi * 4;
        colors[c4] = r;
        colors[c4 + 1] = g;
        colors[c4 + 2] = bl;
        colors[c4 + 3] = a;
        colors[c4 + 4] = r;
        colors[c4 + 5] = g;
        colors[c4 + 6] = bl;
        colors[c4 + 7] = a;
      }
    }

    for (let s = 0; s < cfg.segments; s++) {
      const a = vOff + s * 2;
      const b0 = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices[iOff++] = a;
      indices[iOff++] = b0;
      indices[iOff++] = c;
      indices[iOff++] = b0;
      indices[iOff++] = d;
      indices[iOff++] = c;
    }
    vOff += vertsPerBlade;
  }

  const attributes: VertexAttributeMap = {
    position: positions,
    uv: uvs,
    ...(uv1s !== undefined ? { uv1: uv1s } : {}),
    ...(colors !== undefined ? { color: colors } : {}),
  };
  const built = createMeshBuilder({ attributes, indices }).build();
  if (!built.ok) return built;

  const recomputed = recomputeNormals(built.value, {});
  if (!recomputed.ok) return recomputed;

  if (cfg.normalMode === 'blade') return recomputed;
  return transferRadialNormals(recomputed.value, {
    center: [0, 0, 0],
    mode: 'hemispherical',
    upwardBias: 0.25,
  });
}
