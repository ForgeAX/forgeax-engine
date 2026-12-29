// @forgeax/engine-geometry - Tapered ribbon, curved card, and crossed-card primitive.
//
// Builds cleanly on createParametricGridGeometry, transformGeometry, and
// mergeGeometries so smooth welded normals, valid vec4 tangents, optional
// root-to-tip UV1 weights, and tight AABBs share the single geometry authority.

import {
  copyMeshAttribute,
  geometryError,
  interleavedMesh,
  mergeGeometries,
  meshAttributeChannels,
  packInterleavedVertexAttributes,
  transformGeometry,
} from '@forgeax/engine-geometry';
import {
  type AssetError,
  err,
  type MeshAsset,
  ok,
  type Result,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { cos, sin } from '../dmath';
import { createParametricGridGeometry } from './parametric-grid';

/** Pivot placement along the ribbon spine. */
export type RibbonPivot = 'base' | 'center' | 'top';

/** Options for `createRibbonGeometry`. */
export interface RibbonGeometryOptions {
  /** Arc length along the spine in meters (finite, `> 0`; default `1`). */
  readonly length?: number;
  /** Nominal base width in meters (finite, `> 0`; default `0.15`). */
  readonly width?: number;
  /** Dimensionless width profile `widthFn(t) >= 0` for `t` in `[0, 1]` from base to tip (default `() => 1`). */
  readonly widthFn?: (t: number) => number;
  /**
   * Transverse parabolic cup displacement across width in meters (finite; default `0`).
   * Positive values bow the spine centerline toward local `+Z` (edges toward `-Z`);
   * negative values cup the edges toward `+Z`.
   */
  readonly arch?: number;
  /**
   * Linear midrib V-fold displacement across width (`|2u - 1|`) in meters (finite; default `0`).
   * Positive values form a raised center keel toward `+Z` (edges toward `-Z`);
   * negative values form a V-trough channel along the centerline.
   */
  readonly fold?: number;
  /**
   * Mid-span spine bow offset (`bow * sin(pi * t)`) along local `+Z` in meters (finite; default `0`).
   * Combine with `droop` for natural rise-then-droop S-arch blade and frond curves.
   */
  readonly bow?: number;
  /**
   * Longitudinal bend/droop angle along length in **radians** (finite; default `0`).
   * Typical graceful arching blades/fronds use `0.8–1.8` rad (not meter-scale values like `0.2`).
   * Positive values bend the tip toward local `+Z`. When placed via `placementFrameToMat4`
   * (`alignAxis: 'y'`) on `generatePhyllotaxisFrames` (where `frame.normal` -> `+Z` points
   * inward-and-upward), negative `droop` bends outward/downward and positive `droop` cups inward.
   */
  readonly droop?: number;
  /** Longitudinal twist angle along length in radians (finite; default `0`). */
  readonly twist?: number;
  /** Subdivisions across width (integer `>= 1`; default `2`). */
  readonly uSegments?: number;
  /** Subdivisions along length (integer `>= 1`; default `4`). */
  readonly vSegments?: number;
  /** Number of crossed planes around `+Y`: `1` single ribbon, `2` 90° X-card, `3` 60° star-card (default `1`). */
  readonly crossCount?: 1 | 2 | 3;
  /**
   * Spine pivot placement:
   * - `'base'` (`t = 0` at origin, grows along `+Y`, default)
   * - `'center'` (`t = 0.5` at origin, grows along `+Y`)
   * - `'top'` (`t = 0` at origin, hangs downward along `-Y` for weeping fronds, curtains, and vines)
   */
  readonly pivot?: RibbonPivot;
  /** When `true`, writes `uv1 = [u, t]` (root `0` to tip `1`) for vertex animation or shading (default `false`). */
  readonly writeTipWeightUv1?: boolean;
}

const OP_NAME = 'createRibbonGeometry';

interface ValidatedRibbonOptions {
  readonly length: number;
  readonly width: number;
  readonly widthFn: (t: number) => number;
  readonly arch: number;
  readonly fold: number;
  readonly bow: number;
  readonly droop: number;
  readonly twist: number;
  readonly uSegments: number;
  readonly vSegments: number;
  readonly crossCount: 1 | 2 | 3;
  readonly pivot: RibbonPivot;
  readonly writeTipWeightUv1: boolean;
}

function validateRibbonDimensions(options: RibbonGeometryOptions): Result<
  {
    readonly length: number;
    readonly width: number;
    readonly arch: number;
    readonly fold: number;
    readonly bow: number;
    readonly droop: number;
    readonly twist: number;
  },
  AssetError
> {
  const length = options.length ?? 1;
  if (!Number.isFinite(length) || length <= 0) {
    return err(geometryError('length', 'must be finite and positive', { operation: OP_NAME }));
  }
  const width = options.width ?? 0.15;
  if (!Number.isFinite(width) || width <= 0) {
    return err(geometryError('width', 'must be finite and positive', { operation: OP_NAME }));
  }
  const arch = options.arch ?? 0;
  if (!Number.isFinite(arch)) {
    return err(geometryError('arch', 'must be finite', { operation: OP_NAME }));
  }
  const fold = options.fold ?? 0;
  if (!Number.isFinite(fold)) {
    return err(geometryError('fold', 'must be finite', { operation: OP_NAME }));
  }
  const bow = options.bow ?? 0;
  if (!Number.isFinite(bow)) {
    return err(geometryError('bow', 'must be finite', { operation: OP_NAME }));
  }
  const droop = options.droop ?? 0;
  if (!Number.isFinite(droop)) {
    return err(geometryError('droop', 'must be finite', { operation: OP_NAME }));
  }
  const twist = options.twist ?? 0;
  if (!Number.isFinite(twist)) {
    return err(geometryError('twist', 'must be finite', { operation: OP_NAME }));
  }
  return ok({ length, width, arch, fold, bow, droop, twist });
}

function validateRibbonOptions(
  options: RibbonGeometryOptions,
): Result<ValidatedRibbonOptions, AssetError> {
  const dimRes = validateRibbonDimensions(options);
  if (!dimRes.ok) return dimRes;

  const widthFn = options.widthFn ?? (() => 1);
  if (typeof widthFn !== 'function') {
    return err(geometryError('widthFn', 'must be a function', { operation: OP_NAME }));
  }
  const uSegments = options.uSegments ?? 2;
  if (!Number.isSafeInteger(uSegments) || uSegments < 1) {
    return err(geometryError('uSegments', 'must be an integer >= 1', { operation: OP_NAME }));
  }
  const vSegments = options.vSegments ?? 4;
  if (!Number.isSafeInteger(vSegments) || vSegments < 1) {
    return err(geometryError('vSegments', 'must be an integer >= 1', { operation: OP_NAME }));
  }
  const crossCount = options.crossCount ?? 1;
  if (crossCount !== 1 && crossCount !== 2 && crossCount !== 3) {
    return err(geometryError('crossCount', 'must be 1, 2, or 3', { operation: OP_NAME }));
  }
  const pivot = options.pivot ?? 'base';
  if (pivot !== 'base' && pivot !== 'center' && pivot !== 'top') {
    return err(
      geometryError('pivot', "must be 'base', 'center', or 'top'", { operation: OP_NAME }),
    );
  }
  return ok({
    ...dimRes.value,
    widthFn,
    uSegments,
    vSegments,
    crossCount,
    pivot,
    writeTipWeightUv1: options.writeTipWeightUv1 === true,
  });
}

function sampleSpinePosition(
  t: number,
  length: number,
  droop: number,
  bow: number,
  hanging: boolean,
): readonly [number, number, number] {
  const bowOffset = bow !== 0 ? bow * sin(Math.PI * t) : 0;
  if (Math.abs(droop) < 1e-6) {
    return [0, hanging ? -t * length : t * length, bowOffset];
  }
  const radius = length / droop;
  const theta = droop * t;
  const sinT = sin(theta);
  const cosT = cos(theta);
  if (hanging) {
    return [0, -radius * sinT + sinT * bowOffset, radius * (1 - cosT) + cosT * bowOffset];
  }
  return [0, radius * sinT - sinT * bowOffset, radius * (1 - cosT) + cosT * bowOffset];
}

function evaluateWidthProfile(
  vSegments: number,
  widthFn: (t: number) => number,
): Result<Float64Array, AssetError> {
  const scales = new Float64Array(vSegments + 1);
  let maxScale = 0;
  for (let iv = 0; iv <= vSegments; iv++) {
    const t = iv / vSegments;
    const scale = widthFn(t);
    if (!Number.isFinite(scale) || scale < 0) {
      return err(
        geometryError('widthFn', 'must return finite non-negative numbers', {
          operation: OP_NAME,
          pointIndex: iv,
        }),
      );
    }
    scales[iv] = scale;
    if (scale > maxScale) maxScale = scale;
  }
  if (!(maxScale > 1e-8)) {
    return err(
      geometryError('widthFn', 'must produce positive width on at least one row', {
        operation: OP_NAME,
      }),
    );
  }
  return ok(scales);
}

function attachTipWeightUv1(mesh: MeshAsset): Result<MeshAsset, AssetError> {
  const uv = copyMeshAttribute(mesh, 'uv');
  const pos = copyMeshAttribute(mesh, 'position');
  if (uv === undefined || pos === undefined) {
    return err(
      geometryError('mesh', 'ribbon missing required position/uv attributes', {
        operation: OP_NAME,
      }),
    );
  }
  const vertexCount = pos.length / 3;
  const uv1 = new Float32Array(uv);
  const channels = meshAttributeChannels(mesh);
  const attributes: VertexAttributeMap = { ...channels, uv1 };
  const packed = packInterleavedVertexAttributes(attributes, vertexCount);
  if (!packed.ok) return packed;
  const result: MeshAsset = {
    ...mesh,
    attributeStorage: undefined,
    vertices: packed.value.vertices,
    attributes,
  };
  return ok(mesh.attributeStorage === 'interleaved' ? interleavedMesh(result) : result);
}

/**
 * Create a tapered, arched, drooping, and optionally twisted ribbon or crossed
 * card `MeshAsset`.
 *
 * The ribbon grows along `+Y` for `pivot: 'base' | 'center'` or hangs downward
 * along `-Y` from `[0, 0, 0]` for `pivot: 'top'` (front face `+Z` before
 * droop/twist in all pivot modes), with UV coordinates `[u, t]` in `[0, 1]^2`.
 * Setting `crossCount: 2` or `3` builds rotated copies around `Y` (90° or 60°
 * spacing) and merges them cleanly.
 */
export function createRibbonGeometry(
  options: RibbonGeometryOptions = {},
): Result<MeshAsset, AssetError> {
  const valid = validateRibbonOptions(options);
  if (!valid.ok) return valid;
  const cfg = valid.value;

  const scalesRes = evaluateWidthProfile(cfg.vSegments, cfg.widthFn);
  if (!scalesRes.ok) return scalesRes;
  const widthScales = scalesRes.value;

  const hanging = cfg.pivot === 'top';
  const pivotOffset =
    cfg.pivot === 'center'
      ? sampleSpinePosition(0.5, cfg.length, cfg.droop, cfg.bow, false)
      : ([0, 0, 0] as const);

  const gridRes = createParametricGridGeometry(
    cfg.uSegments,
    cfg.vSegments,
    (u, v) => {
      const iv = Math.round(v * cfg.vSegments);
      const widthScale = widthScales[iv] as number;
      const spine = sampleSpinePosition(v, cfg.length, cfg.droop, cfg.bow, hanging);
      const theta = cfg.droop * v;
      const sinTheta = sin(theta);
      const cosTheta = cos(theta);
      const nyBase = hanging ? sinTheta : -sinTheta;

      // Un-twisted frame: W0 = (1, 0, 0), N0 = (0, nyBase, cosTheta).
      const phi = cfg.twist * (cfg.pivot === 'center' ? v - 0.5 : v);
      const cosPhi = cos(phi);
      const sinPhi = sin(phi);

      const wx = cosPhi;
      const wy = sinPhi * nyBase;
      const wz = sinPhi * cosTheta;

      const nx = -sinPhi;
      const ny = cosPhi * nyBase;
      const nz = cosPhi * cosTheta;

      const s = 2 * u - 1;
      const halfSpan = 0.5 * cfg.width * widthScale * s;
      const transverseOffset = (cfg.arch * s * s - cfg.fold * Math.abs(s)) * widthScale;

      return {
        position: [
          spine[0] - pivotOffset[0] + wx * halfSpan + nx * transverseOffset,
          spine[1] - pivotOffset[1] + wy * halfSpan + ny * transverseOffset,
          spine[2] - pivotOffset[2] + wz * halfSpan + nz * transverseOffset,
        ],
        uv: [u, v],
      };
    },
    { flipWinding: !hanging },
  );
  if (!gridRes.ok) return gridRes;

  let baseRibbon = gridRes.value;
  if (cfg.writeTipWeightUv1) {
    const withUv1 = attachTipWeightUv1(baseRibbon);
    if (!withUv1.ok) return withUv1;
    baseRibbon = withUv1.value;
  }

  if (cfg.crossCount === 1) return ok(baseRibbon);

  const planes: MeshAsset[] = [baseRibbon];
  const stepAngle = Math.PI / cfg.crossCount;
  for (let i = 1; i < cfg.crossCount; i++) {
    const rotated = transformGeometry(baseRibbon, { euler: [0, stepAngle * i, 0] });
    if (!rotated.ok) return rotated;
    planes.push(rotated.value);
  }
  return mergeGeometries(planes);
}
