// @forgeax/engine-geometry - Normal reshaping, mesh-to-mesh normal transfer,
// and spatial vertex-color gradient baking.
//
// All operations are pure (never mutate the input MeshAsset), preserve existing
// vertex attributes and storage mode, and recompute orthogonal vec4 tangent
// frames whenever normals change.

import {
  type AssetError,
  err,
  type MeshAsset,
  ok,
  type Result,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { geometryError } from './contour';
import { copyMeshAttribute, interleavedMesh, meshAttributeChannels } from './mesh-storage';
import { computeTangentVec4, writeNormalPlaneTangent } from './tangent';
import { packInterleavedVertexAttributes } from './vertex-attribute-layout';
import { withVertexColors } from './vertex-color';

const NORM_EPSILON = 1e-8;
const SPATIAL_GRID_THRESHOLD = 64;

/** Radial projection mode for `transferRadialNormals`. */
export type RadialNormalMode = 'spherical' | 'hemispherical' | 'ellipsoid';

/** One smooth ellipsoid primitive in an analytic lobe field. */
export interface EllipsoidLobe {
  readonly center: readonly [number, number, number];
  readonly radii: readonly [number, number, number];
  /** Optional positive importance weight (default `1`) scaling smooth-union blending. */
  readonly weight?: number;
}

/** Options for `transferLobeFieldNormals`. */
export interface TransferLobeFieldNormalsOptions {
  /** Smooth-union fillet radius in meters (`>= 0`, default `0.25`; `0` = hard union). */
  readonly smoothness?: number;
  /** Blend factor in `[0, 1]` between original geometric normal (`0`) and lobe-field normal (`1`, default `1`). */
  readonly blend?: number;
  /** Blend factor in `[0, 1]` pulling the resulting normal toward `+Y` (default `0`). */
  readonly upwardBias?: number;
}

/** One position-color stop in `BakeColorRampOptions.stops`. */
export interface ColorRampStop {
  /** Normalized ramp coordinate in `[0, 1]`. */
  readonly t: number;
  /** Linear RGB or RGBA color at this stop. */
  readonly color: LinearColorInput;
}

/** Per-vertex spatial sample passed to `BakeColorRampOptions.colorFn`. */
export interface SpatialColorSample {
  readonly index: number;
  readonly position: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
  readonly verticalT: number;
  readonly radialT: number;
  readonly axisT: number;
  readonly noise: number;
  readonly t: number;
}

/** Options for `bakeColorRamp`. */
export interface BakeColorRampOptions {
  /** Ramp stops with `t` in `[0, 1]` (`>= 2` stops; sorted automatically). Required unless `colorFn` is set. */
  readonly stops?: readonly ColorRampStop[];
  /** Optional per-vertex linear RGB or RGBA color evaluator. */
  readonly colorFn?: (sample: SpatialColorSample) => LinearColorInput;
  /** Center `[x, y, z]` of the radial distance field (defaults to mesh AABB center). */
  readonly center?: readonly [number, number, number];
  /** Positive radial normalization radius (defaults to max vertex distance from `center`). */
  readonly radius?: number;
  /** Weight for vertical height `verticalT` (`>= 0`, default `0.5`). */
  readonly verticalWeight?: number;
  /** Weight for radial distance `radialT` (`>= 0`, default `0.5`). */
  readonly radialWeight?: number;
  /** Optional directional axis `[ax, ay, az]` (non-zero finite vector) for `axisT`. */
  readonly axis?: readonly [number, number, number];
  /** Weight for directional `axisT` contribution (`>= 0`, default `0`). */
  readonly axisWeight?: number;
  /** Signed 3D value-noise perturbation amplitude on `t` (`>= 0`, default `0`). */
  readonly noiseAmplitude?: number;
  /** Spatial frequency for deterministic 3D value noise (`> 0`, default `2`). */
  readonly noiseFreq?: number;
  /** Deterministic PRNG seed for spatial noise (default `1`). */
  readonly seed?: number;
  /** Positive power curve exponent applied to combined `t` (default `1`). */
  readonly exponent?: number;
  /** Multiply against existing `COLOR_0` when present (default `false`). */
  readonly multiplyExisting?: boolean;
}

/** Options for `transferRadialNormals`. */
export interface TransferRadialNormalsOptions {
  /** Center `[x, y, z]` of the radial normal field (defaults to mesh AABB center). */
  readonly center?: readonly [number, number, number];
  /**
   * Radial projection mode (default `'spherical'`):
   * - `'spherical'`: outward direction `normalize(p - center)`.
   * - `'hemispherical'`: outward direction clamped to upper hemisphere (`dy >= 0`).
   * - `'ellipsoid'`: ellipsoid surface normal `normalize((p - center) / radii^2)`.
   */
  readonly mode?: RadialNormalMode;
  /** Positive semi-axes `[rx, ry, rz]` for `'ellipsoid'` mode (defaults to mesh AABB half-extents). */
  readonly radii?: readonly [number, number, number];
  /** Blend factor in `[0, 1]` between original geometric normal (`0`) and radial normal (`1`, default `1`). */
  readonly blend?: number;
  /** Blend factor in `[0, 1]` pulling the resulting normal toward `+Y` (default `0`). */
  readonly upwardBias?: number;
}

/** Options for `transferNormalsFromMesh`. */
export interface TransferNormalsFromMeshOptions {
  /** Blend factor in `[0, 1]` between original geometric normal (`0`) and transferred normal (`1`, default `1`). */
  readonly blend?: number;
  /** Blend factor in `[0, 1]` pulling the resulting normal toward `+Y` (default `0`). */
  readonly upwardBias?: number;
}

/** Linear RGB or RGBA color tuple. RGB tuples default alpha to `1`. */
export type LinearColorInput =
  | readonly [number, number, number]
  | readonly [number, number, number, number];

interface PositionBounds {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly centerZ: number;
}

function isFiniteTriple(
  value: readonly number[] | undefined,
): value is readonly [number, number, number] {
  return (
    value !== undefined &&
    value.length === 3 &&
    Number.isFinite(value[0]) &&
    Number.isFinite(value[1]) &&
    Number.isFinite(value[2])
  );
}

function parseColorInput(
  field: string,
  color: LinearColorInput,
  operation: string,
): Result<readonly [number, number, number, number], AssetError> {
  if (color.length !== 3 && color.length !== 4) {
    return err(geometryError(field, 'must be 3 (RGB) or 4 (RGBA) finite numbers', { operation }));
  }
  const r = color[0];
  const g = color[1];
  const b = color[2];
  const a = color.length === 4 ? color[3] : 1;
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
    return err(geometryError(field, 'must contain finite numbers', { operation }));
  }
  return ok([r, g, b, a]);
}

function readValidPositions(
  mesh: MeshAsset,
  field: string,
  operation: string,
): Result<{ readonly positions: Float32Array; readonly vertexCount: number }, AssetError> {
  const positions = copyMeshAttribute(mesh, 'position');
  if (positions === undefined || positions.length < 3 || positions.length % 3 !== 0) {
    return err(
      geometryError(field, 'mesh must contain at least one 3-component position', { operation }),
    );
  }
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) {
      return err(geometryError(field, 'mesh positions must be finite', { operation }));
    }
  }
  return ok({ positions, vertexCount: positions.length / 3 });
}

function computePositionBounds(positions: Float32Array): PositionBounds {
  let minX = positions[0] as number;
  let minY = positions[1] as number;
  let minZ = positions[2] as number;
  let maxX = minX;
  let maxY = minY;
  let maxZ = minZ;
  for (let i = 3; i < positions.length; i += 3) {
    const x = positions[i] as number;
    const y = positions[i + 1] as number;
    const z = positions[i + 2] as number;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return {
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    centerX: (minX + maxX) * 0.5,
    centerY: (minY + maxY) * 0.5,
    centerZ: (minZ + maxZ) * 0.5,
  };
}

function fallbackTangentsForNormals(
  normals: Float32Array,
  vertexCount: number,
  existingTangent: Float32Array | undefined,
): Float32Array {
  const tangents = new Float32Array(vertexCount * 4);
  for (let i = 0; i < vertexCount; i++) {
    const nx = normals[i * 3] as number;
    const ny = normals[i * 3 + 1] as number;
    const nz = normals[i * 3 + 2] as number;
    let written = false;
    let w = 1;
    if (existingTangent !== undefined && existingTangent.length === vertexCount * 4) {
      const tx = existingTangent[i * 4] as number;
      const ty = existingTangent[i * 4 + 1] as number;
      const tz = existingTangent[i * 4 + 2] as number;
      const tw = existingTangent[i * 4 + 3] as number;
      w = tw < 0 ? -1 : 1;
      const dotTN = tx * nx + ty * ny + tz * nz;
      const gx = tx - dotTN * nx;
      const gy = ty - dotTN * ny;
      const gz = tz - dotTN * nz;
      const gLen = Math.hypot(gx, gy, gz);
      if (gLen > NORM_EPSILON && Number.isFinite(gLen)) {
        tangents[i * 4] = gx / gLen;
        tangents[i * 4 + 1] = gy / gLen;
        tangents[i * 4 + 2] = gz / gLen;
        written = true;
      }
    }
    if (!written && !writeNormalPlaneTangent(tangents, i * 4, nx, ny, nz)) {
      tangents[i * 4] = 1;
      tangents[i * 4 + 1] = 0;
      tangents[i * 4 + 2] = 0;
    }
    tangents[i * 4 + 3] = w;
  }
  return tangents;
}

function recomputeTangentsForNormals(
  mesh: MeshAsset,
  positions: Float32Array,
  normals: Float32Array,
  attributes: VertexAttributeMap,
  vertexCount: number,
): Float32Array | undefined {
  const uv = attributes.uv;
  const existingTangent =
    attributes.tangent instanceof Float32Array ? attributes.tangent : undefined;
  if (uv instanceof Float32Array && uv.length === vertexCount * 2) {
    const tanRes = computeTangentVec4(positions, normals, uv, mesh.indices);
    if (tanRes.ok) return tanRes.value;
    return fallbackTangentsForNormals(normals, vertexCount, existingTangent);
  }
  if (existingTangent !== undefined) {
    return fallbackTangentsForNormals(normals, vertexCount, existingTangent);
  }
  return undefined;
}

function normalizeUnit(
  x: number,
  y: number,
  z: number,
  fallbackX: number,
  fallbackY: number,
  fallbackZ: number,
): readonly [number, number, number] {
  const len = Math.hypot(x, y, z);
  if (len > NORM_EPSILON && Number.isFinite(len)) {
    return [x / len, y / len, z / len];
  }
  const fLen = Math.hypot(fallbackX, fallbackY, fallbackZ);
  if (fLen > NORM_EPSILON && Number.isFinite(fLen)) {
    return [fallbackX / fLen, fallbackY / fLen, fallbackZ / fLen];
  }
  return [0, 1, 0];
}

function slerpUnitVec(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  t: number,
): readonly [number, number, number] {
  if (t <= 0) return [ax, ay, az];
  if (t >= 1) return [bx, by, bz];
  const d = Math.max(-1, Math.min(1, ax * bx + ay * by + az * bz));
  if (d > 0.9995) {
    return normalizeUnit(ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t, bx, by, bz);
  }
  if (d < -0.9995) {
    // Rotate smoothly around an axis orthogonal to a so antiparallel vectors never cancel.
    const ortho = new Float32Array(3);
    if (!writeNormalPlaneTangent(ortho, 0, ax, ay, az)) {
      ortho[0] = 1;
    }
    const angle = Math.PI * t;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const ux = ortho[0] as number;
    const uy = ortho[1] as number;
    const uz = ortho[2] as number;
    const cx = uy * az - uz * ay;
    const cy = uz * ax - ux * az;
    const cz = ux * ay - uy * ax;
    return normalizeUnit(ax * c + cx * s, ay * c + cy * s, az * c + cz * s, bx, by, bz);
  }
  const theta = Math.acos(d);
  const invSin = 1 / Math.sin(theta);
  const w0 = Math.sin((1 - t) * theta) * invSin;
  const w1 = Math.sin(t * theta) * invSin;
  return normalizeUnit(ax * w0 + bx * w1, ay * w0 + by * w1, az * w0 + bz * w1, bx, by, bz);
}

function blendAndBiasNormal(
  targetX: number,
  targetY: number,
  targetZ: number,
  srcNormal: Float32Array | undefined,
  vertexIndex: number,
  blend: number,
  upwardBias: number,
): readonly [number, number, number] {
  let nx = targetX;
  let ny = targetY;
  let nz = targetZ;
  if (blend < 1 && srcNormal !== undefined) {
    const o = vertexIndex * 3;
    const [sx, sy, sz] = normalizeUnit(
      srcNormal[o] as number,
      srcNormal[o + 1] as number,
      srcNormal[o + 2] as number,
      nx,
      ny,
      nz,
    );
    [nx, ny, nz] = slerpUnitVec(sx, sy, sz, nx, ny, nz, blend);
  }
  if (upwardBias > 0) {
    [nx, ny, nz] = slerpUnitVec(nx, ny, nz, 0, 1, 0, upwardBias);
  }
  return [nx, ny, nz];
}

function validateBlendAndBias(
  blend: number | undefined,
  upwardBias: number | undefined,
  operation: string,
): Result<{ readonly blend: number; readonly upwardBias: number }, AssetError> {
  const b = blend ?? 1;
  if (!Number.isFinite(b) || b < 0 || b > 1) {
    return err(geometryError('blend', 'must be finite and in [0, 1]', { operation }));
  }
  const u = upwardBias ?? 0;
  if (!Number.isFinite(u) || u < 0 || u > 1) {
    return err(geometryError('upwardBias', 'must be finite and in [0, 1]', { operation }));
  }
  return ok({ blend: b, upwardBias: u });
}

/**
 * Return a copy of `mesh` with explicit normalized per-vertex normals and
 * cleanly recomputed orthogonal `vec4` tangent frames. Never mutates `mesh`.
 */
export function withNormals(
  mesh: MeshAsset,
  normals: Float32Array | readonly number[],
): Result<MeshAsset, AssetError> {
  const op = 'withNormals';
  const posRes = readValidPositions(mesh, 'mesh', op);
  if (!posRes.ok) return posRes;
  const { positions, vertexCount } = posRes.value;

  if (normals.length !== vertexCount * 3) {
    return err(
      geometryError(
        'normals',
        `expected ${vertexCount * 3} normal floats for ${vertexCount} vertices, got ${normals.length}`,
        { operation: op },
      ),
    );
  }

  const normalized = new Float32Array(vertexCount * 3);
  for (let i = 0; i < vertexCount; i++) {
    const o = i * 3;
    const nx = normals[o] as number;
    const ny = normals[o + 1] as number;
    const nz = normals[o + 2] as number;
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
      return err(
        geometryError('normals', 'all normal components must be finite', {
          operation: op,
          pointIndex: i,
        }),
      );
    }
    const len = Math.hypot(nx, ny, nz);
    if (!(len > NORM_EPSILON)) {
      return err(
        geometryError('normals', 'normals must have non-zero length', {
          operation: op,
          pointIndex: i,
        }),
      );
    }
    normalized[o] = nx / len;
    normalized[o + 1] = ny / len;
    normalized[o + 2] = nz / len;
  }

  const channels = meshAttributeChannels(mesh);
  const tangent = recomputeTangentsForNormals(mesh, positions, normalized, channels, vertexCount);
  const attributes: VertexAttributeMap = {
    ...channels,
    normal: normalized,
    ...(tangent !== undefined ? { tangent } : {}),
  };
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

function resolveEllipsoidRadii(
  radii: readonly [number, number, number] | undefined,
  bounds: PositionBounds,
  operation: string,
): Result<readonly [number, number, number], AssetError> {
  if (radii !== undefined) {
    if (!isFiniteTriple(radii) || radii[0] <= 0 || radii[1] <= 0 || radii[2] <= 0) {
      return err(geometryError('radii', 'must be 3 finite positive numbers', { operation }));
    }
    return ok(radii);
  }
  const hx = (bounds.maxX - bounds.minX) * 0.5;
  const hy = (bounds.maxY - bounds.minY) * 0.5;
  const hz = (bounds.maxZ - bounds.minZ) * 0.5;
  const fallback = Math.max(hx, hy, hz, 1e-4);
  return ok([hx > 1e-6 ? hx : fallback, hy > 1e-6 ? hy : fallback, hz > 1e-6 ? hz : fallback]);
}

function radialDirection(
  dx: number,
  dy: number,
  dz: number,
  mode: RadialNormalMode,
  invRx2: number,
  invRy2: number,
  invRz2: number,
): readonly [number, number, number] {
  if (mode === 'hemispherical') return [dx, Math.max(0, dy), dz];
  if (mode === 'ellipsoid') return [dx * invRx2, dy * invRy2, dz * invRz2];
  return [dx, dy, dz];
}

/**
 * Reshape vertex normals radially outward from a center (`spherical`,
 * `hemispherical`, or `ellipsoid`), optionally blending with the original
 * geometric normals and pulling toward `+Y`. Recomputes orthogonal tangent
 * frames cleanly. Never mutates `mesh`.
 */
export function transferRadialNormals(
  mesh: MeshAsset,
  options: TransferRadialNormalsOptions = {},
): Result<MeshAsset, AssetError> {
  const op = 'transferRadialNormals';
  const posRes = readValidPositions(mesh, 'mesh', op);
  if (!posRes.ok) return posRes;
  const { positions, vertexCount } = posRes.value;

  const mode = options.mode ?? 'spherical';
  if (mode !== 'spherical' && mode !== 'hemispherical' && mode !== 'ellipsoid') {
    return err(
      geometryError('mode', "must be 'spherical', 'hemispherical', or 'ellipsoid'", {
        operation: op,
      }),
    );
  }
  const bbRes = validateBlendAndBias(options.blend, options.upwardBias, op);
  if (!bbRes.ok) return bbRes;
  const { blend, upwardBias } = bbRes.value;

  const bounds = computePositionBounds(positions);
  if (options.center !== undefined && !isFiniteTriple(options.center)) {
    return err(geometryError('center', 'must be 3 finite numbers', { operation: op }));
  }
  const cx = options.center?.[0] ?? bounds.centerX;
  const cy = options.center?.[1] ?? bounds.centerY;
  const cz = options.center?.[2] ?? bounds.centerZ;

  const radiiRes = resolveEllipsoidRadii(options.radii, bounds, op);
  if (!radiiRes.ok) return radiiRes;
  const [rx, ry, rz] = radiiRes.value;
  const invRx2 = 1 / (rx * rx);
  const invRy2 = 1 / (ry * ry);
  const invRz2 = 1 / (rz * rz);

  const srcNormal = copyMeshAttribute(mesh, 'normal');
  const outNormals = new Float32Array(vertexCount * 3);
  for (let i = 0; i < vertexCount; i++) {
    const o = i * 3;
    const dx = (positions[o] as number) - cx;
    const dy = (positions[o + 1] as number) - cy;
    const dz = (positions[o + 2] as number) - cz;
    const [rawX, rawY, rawZ] = radialDirection(dx, dy, dz, mode, invRx2, invRy2, invRz2);
    const fbX = srcNormal !== undefined ? (srcNormal[o] as number) : 0;
    const fbY = srcNormal !== undefined ? (srcNormal[o + 1] as number) : 1;
    const fbZ = srcNormal !== undefined ? (srcNormal[o + 2] as number) : 0;
    const [radX, radY, radZ] = normalizeUnit(rawX, rawY, rawZ, fbX, fbY, fbZ);
    const [nx, ny, nz] = blendAndBiasNormal(radX, radY, radZ, srcNormal, i, blend, upwardBias);
    outNormals[o] = nx;
    outNormals[o + 1] = ny;
    outNormals[o + 2] = nz;
  }
  return withNormals(mesh, outNormals);
}

interface SourceSpatialGrid {
  readonly cellSize: number;
  readonly invCellSize: number;
  readonly cells: Map<string, number[]>;
}

function buildSourceSpatialGrid(positions: Float32Array, count: number): SourceSpatialGrid {
  const bounds = computePositionBounds(positions);
  const span = Math.max(
    bounds.maxX - bounds.minX,
    bounds.maxY - bounds.minY,
    bounds.maxZ - bounds.minZ,
  );
  const cellSize = Math.max(span / Math.cbrt(count), 1e-4);
  const invCellSize = 1 / cellSize;
  const cells = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    const gx = Math.floor((positions[i * 3] as number) * invCellSize);
    const gy = Math.floor((positions[i * 3 + 1] as number) * invCellSize);
    const gz = Math.floor((positions[i * 3 + 2] as number) * invCellSize);
    const key = `${gx},${gy},${gz}`;
    let list = cells.get(key);
    if (list === undefined) {
      list = [];
      cells.set(key, list);
    }
    list.push(i);
  }
  return { cellSize, invCellSize, cells };
}

function nearestVertexLinear(
  px: number,
  py: number,
  pz: number,
  sourcePositions: Float32Array,
  sourceCount: number,
): number {
  let bestIndex = 0;
  let bestDistSq = Infinity;
  for (let i = 0; i < sourceCount; i++) {
    const dx = px - (sourcePositions[i * 3] as number);
    const dy = py - (sourcePositions[i * 3 + 1] as number);
    const dz = pz - (sourcePositions[i * 3 + 2] as number);
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      bestIndex = i;
    }
  }
  return bestIndex;
}

function scanGridShell(
  gx: number,
  gy: number,
  gz: number,
  shell: number,
  px: number,
  py: number,
  pz: number,
  grid: SourceSpatialGrid,
  sourcePositions: Float32Array,
  best: { index: number; distSq: number },
): void {
  for (let dx = -shell; dx <= shell; dx++) {
    for (let dy = -shell; dy <= shell; dy++) {
      for (let dz = -shell; dz <= shell; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) !== shell) continue;
        const bucket = grid.cells.get(`${gx + dx},${gy + dy},${gz + dz}`);
        if (bucket === undefined) continue;
        for (let k = 0; k < bucket.length; k++) {
          const idx = bucket[k] as number;
          const vx = px - (sourcePositions[idx * 3] as number);
          const vy = py - (sourcePositions[idx * 3 + 1] as number);
          const vz = pz - (sourcePositions[idx * 3 + 2] as number);
          const d2 = vx * vx + vy * vy + vz * vz;
          if (d2 < best.distSq) {
            best.distSq = d2;
            best.index = idx;
          }
        }
      }
    }
  }
}

function nearestVertexInGrid(
  px: number,
  py: number,
  pz: number,
  grid: SourceSpatialGrid,
  sourcePositions: Float32Array,
  sourceCount: number,
): number {
  const gx = Math.floor(px * grid.invCellSize);
  const gy = Math.floor(py * grid.invCellSize);
  const gz = Math.floor(pz * grid.invCellSize);
  const best = { index: -1, distSq: Infinity };
  let maxShell = 4;
  for (let shell = 0; shell <= maxShell; shell++) {
    scanGridShell(gx, gy, gz, shell, px, py, pz, grid, sourcePositions, best);
    if (best.index >= 0) {
      const needed = Math.ceil(Math.sqrt(best.distSq) * grid.invCellSize) + 1;
      if (needed < maxShell) maxShell = needed;
    }
  }
  if (best.index >= 0) return best.index;
  return nearestVertexLinear(px, py, pz, sourcePositions, sourceCount);
}

/**
 * Transfer nearest-vertex normals from a `source` proxy mesh onto `target`
 * (equivalent to Blender's Data Transfer normal modifier), with optional
 * geometric normal blending, upward bias, and clean orthogonal tangent
 * recomputation. Uses a lightweight spatial hash grid when `source` has more
 * than 64 vertices. Never mutates `target` or `source`.
 */
export function transferNormalsFromMesh(
  target: MeshAsset,
  source: MeshAsset,
  options: TransferNormalsFromMeshOptions = {},
): Result<MeshAsset, AssetError> {
  const op = 'transferNormalsFromMesh';
  const targetPosRes = readValidPositions(target, 'target', op);
  if (!targetPosRes.ok) return targetPosRes;
  const sourcePosRes = readValidPositions(source, 'source', op);
  if (!sourcePosRes.ok) return sourcePosRes;

  const sourceNormals = copyMeshAttribute(source, 'normal');
  const { positions: sourcePositions, vertexCount: sourceCount } = sourcePosRes.value;
  if (sourceNormals === undefined || sourceNormals.length !== sourceCount * 3) {
    return err(
      geometryError('source', 'source mesh must contain 3-component normals', { operation: op }),
    );
  }
  for (let i = 0; i < sourceNormals.length; i++) {
    if (!Number.isFinite(sourceNormals[i])) {
      return err(geometryError('source', 'source mesh normals must be finite', { operation: op }));
    }
  }

  const bbRes = validateBlendAndBias(options.blend, options.upwardBias, op);
  if (!bbRes.ok) return bbRes;
  const { blend, upwardBias } = bbRes.value;

  const { positions: targetPositions, vertexCount: targetCount } = targetPosRes.value;
  const targetSrcNormals = copyMeshAttribute(target, 'normal');
  const grid =
    sourceCount > SPATIAL_GRID_THRESHOLD
      ? buildSourceSpatialGrid(sourcePositions, sourceCount)
      : undefined;

  const outNormals = new Float32Array(targetCount * 3);
  for (let i = 0; i < targetCount; i++) {
    const o = i * 3;
    const px = targetPositions[o] as number;
    const py = targetPositions[o + 1] as number;
    const pz = targetPositions[o + 2] as number;
    const nearest =
      grid !== undefined
        ? nearestVertexInGrid(px, py, pz, grid, sourcePositions, sourceCount)
        : nearestVertexLinear(px, py, pz, sourcePositions, sourceCount);
    const so = nearest * 3;
    const [tx, ty, tz] = normalizeUnit(
      sourceNormals[so] as number,
      sourceNormals[so + 1] as number,
      sourceNormals[so + 2] as number,
      0,
      1,
      0,
    );
    const [nx, ny, nz] = blendAndBiasNormal(tx, ty, tz, targetSrcNormals, i, blend, upwardBias);
    outNormals[o] = nx;
    outNormals[o + 1] = ny;
    outNormals[o + 2] = nz;
  }
  return withNormals(target, outNormals);
}

function maxDistanceFromCenter(
  positions: Float32Array,
  cx: number,
  cy: number,
  cz: number,
): number {
  let maxDistSq = 0;
  for (let i = 0; i < positions.length; i += 3) {
    const dx = (positions[i] as number) - cx;
    const dy = (positions[i + 1] as number) - cy;
    const dz = (positions[i + 2] as number) - cz;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > maxDistSq) maxDistSq = d2;
  }
  return maxDistSq > 1e-12 ? Math.sqrt(maxDistSq) : 1;
}

/** @internal Precomputed ellipsoid lobe parameters for fast SDF/gradient evaluation. */
export interface PreparedEllipsoidLobe {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
  readonly invRx: number;
  readonly invRy: number;
  readonly invRz: number;
  readonly invRx2: number;
  readonly invRy2: number;
  readonly invRz2: number;
  readonly rEff: number;
  readonly weight: number;
}

/** @internal Validate an array of ellipsoid lobes and precompute reciprocals. */
export function prepareEllipsoidLobes(
  lobes: readonly EllipsoidLobe[],
  operation: string,
): Result<readonly PreparedEllipsoidLobe[], AssetError> {
  if (lobes.length < 1) {
    return err(geometryError('lobes', 'must contain at least one ellipsoid lobe', { operation }));
  }
  const prepared: PreparedEllipsoidLobe[] = [];
  for (let i = 0; i < lobes.length; i++) {
    const lobe = lobes[i] as EllipsoidLobe;
    if (!isFiniteTriple(lobe.center)) {
      return err(
        geometryError(`lobes[${i}].center`, 'must be 3 finite numbers', {
          operation,
          pointIndex: i,
        }),
      );
    }
    if (
      !isFiniteTriple(lobe.radii) ||
      lobe.radii[0] <= 0 ||
      lobe.radii[1] <= 0 ||
      lobe.radii[2] <= 0
    ) {
      return err(
        geometryError(`lobes[${i}].radii`, 'must be 3 finite positive numbers', {
          operation,
          pointIndex: i,
        }),
      );
    }
    const weight = lobe.weight ?? 1;
    if (!Number.isFinite(weight) || weight <= 0) {
      return err(
        geometryError(`lobes[${i}].weight`, 'must be finite and positive', {
          operation,
          pointIndex: i,
        }),
      );
    }
    const [rx, ry, rz] = lobe.radii;
    const invRx = 1 / rx;
    const invRy = 1 / ry;
    const invRz = 1 / rz;
    prepared.push({
      cx: lobe.center[0],
      cy: lobe.center[1],
      cz: lobe.center[2],
      rx,
      ry,
      rz,
      invRx,
      invRy,
      invRz,
      invRx2: invRx * invRx,
      invRy2: invRy * invRy,
      invRz2: invRz * invRz,
      rEff: Math.cbrt(rx * ry * rz),
      weight,
    });
  }
  return ok(prepared);
}

/** @internal Evaluate convex ellipsoid signed distance in meters (`0` on exact ellipsoid surface). */
export function evaluateSingleLobeSdf(
  px: number,
  py: number,
  pz: number,
  lobe: PreparedEllipsoidLobe,
): number {
  const k0 = Math.hypot(
    (px - lobe.cx) * lobe.invRx,
    (py - lobe.cy) * lobe.invRy,
    (pz - lobe.cz) * lobe.invRz,
  );
  return (k0 - 1) * lobe.rEff;
}

/** @internal Evaluate exact polynomial smooth-minimum SDF and analytic gradient across all lobes. */
export function evaluateLobeFieldSdfAndGrad(
  px: number,
  py: number,
  pz: number,
  lobes: readonly PreparedEllipsoidLobe[],
  smoothness: number,
): {
  readonly value: number;
  readonly gx: number;
  readonly gy: number;
  readonly gz: number;
  readonly closestLobeIndex: number;
} {
  let accD = 0;
  let accGx = 0;
  let accGy = 1;
  let accGz = 0;
  let accWeight = 1;
  let closestLobeIndex = 0;
  let minRawD = Infinity;

  for (let i = 0; i < lobes.length; i++) {
    const lobe = lobes[i] as PreparedEllipsoidLobe;
    const qx = px - lobe.cx;
    const qy = py - lobe.cy;
    const qz = pz - lobe.cz;
    const k0 = Math.hypot(qx * lobe.invRx, qy * lobe.invRy, qz * lobe.invRz);
    const d = (k0 - 1) * lobe.rEff;

    let gx = 0;
    let gy = 1;
    let gz = 0;
    if (k0 > 1e-12) {
      const scale = lobe.rEff / k0;
      gx = qx * lobe.invRx2 * scale;
      gy = qy * lobe.invRy2 * scale;
      gz = qz * lobe.invRz2 * scale;
    }

    if (d < minRawD) {
      minRawD = d;
      closestLobeIndex = i;
    }

    if (i === 0) {
      accD = d;
      accGx = gx;
      accGy = gy;
      accGz = gz;
      accWeight = lobe.weight;
      continue;
    }

    const kEff = smoothness * 0.5 * (accWeight + lobe.weight);
    const diff = accD - d;
    if (kEff <= 0 || Math.abs(diff) >= kEff) {
      if (d < accD) {
        accD = d;
        accGx = gx;
        accGy = gy;
        accGz = gz;
        accWeight = lobe.weight;
      }
      continue;
    }
    const h = (kEff - Math.abs(diff)) / kEff;
    const minD = accD <= d ? accD : d;
    const wB = accD <= d ? 0.5 * h : 1 - 0.5 * h;
    const wA = 1 - wB;
    accD = minD - 0.25 * kEff * h * h;
    accGx = wA * accGx + wB * gx;
    accGy = wA * accGy + wB * gy;
    accGz = wA * accGz + wB * gz;
    accWeight = wA * accWeight + wB * lobe.weight;
  }

  return { value: accD, gx: accGx, gy: accGy, gz: accGz, closestLobeIndex };
}

/**
 * Reshape vertex normals along the outward gradient `∇SDF(p)` of a polynomial
 * smooth-union ellipsoid lobe field (`O(V * K)`), eliminating interior
 * occluded-face artifacts. Blends optionally with existing normals and `+Y`
 * upward bias, then recomputes orthogonal `vec4` tangents cleanly.
 */
export function transferLobeFieldNormals(
  mesh: MeshAsset,
  lobes: readonly EllipsoidLobe[],
  options: TransferLobeFieldNormalsOptions = {},
): Result<MeshAsset, AssetError> {
  const op = 'transferLobeFieldNormals';
  const posRes = readValidPositions(mesh, 'mesh', op);
  if (!posRes.ok) return posRes;
  const { positions, vertexCount } = posRes.value;

  const lobesRes = prepareEllipsoidLobes(lobes, op);
  if (!lobesRes.ok) return lobesRes;
  const preparedLobes = lobesRes.value;

  const smoothness = options.smoothness ?? 0.25;
  if (!Number.isFinite(smoothness) || smoothness < 0) {
    return err(geometryError('smoothness', 'must be finite and >= 0', { operation: op }));
  }
  const bbRes = validateBlendAndBias(options.blend, options.upwardBias, op);
  if (!bbRes.ok) return bbRes;
  const { blend, upwardBias } = bbRes.value;

  const srcNormal = copyMeshAttribute(mesh, 'normal');
  const outNormals = new Float32Array(vertexCount * 3);
  for (let i = 0; i < vertexCount; i++) {
    const o = i * 3;
    const sample = evaluateLobeFieldSdfAndGrad(
      positions[o] as number,
      positions[o + 1] as number,
      positions[o + 2] as number,
      preparedLobes,
      smoothness,
    );
    const fbX = srcNormal !== undefined ? (srcNormal[o] as number) : 0;
    const fbY = srcNormal !== undefined ? (srcNormal[o + 1] as number) : 1;
    const fbZ = srcNormal !== undefined ? (srcNormal[o + 2] as number) : 0;
    const [gx, gy, gz] = normalizeUnit(sample.gx, sample.gy, sample.gz, fbX, fbY, fbZ);
    const [nx, ny, nz] = blendAndBiasNormal(gx, gy, gz, srcNormal, i, blend, upwardBias);
    outNormals[o] = nx;
    outNormals[o + 1] = ny;
    outNormals[o + 2] = nz;
  }
  return withNormals(mesh, outNormals);
}

interface ParsedRampStop {
  readonly t: number;
  readonly color: readonly [number, number, number, number];
}

interface ResolvedColorRampParams {
  readonly stops: readonly ParsedRampStop[] | undefined;
  readonly colorFn: ((sample: SpatialColorSample) => LinearColorInput) | undefined;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly radius: number;
  readonly minY: number;
  readonly heightSpan: number;
  readonly verticalWeight: number;
  readonly radialWeight: number;
  readonly axis: readonly [number, number, number] | undefined;
  readonly axisWeight: number;
  readonly noiseAmplitude: number;
  readonly noiseFreq: number;
  readonly seed: number;
  readonly exponent: number;
  readonly multiplyExisting: boolean;
}

function hashLattice3D(ix: number, iy: number, iz: number, seed: number): number {
  let h =
    (Math.imul(ix | 0, 374761393) +
      Math.imul(iy | 0, 668265263) +
      Math.imul(iz | 0, 2147483647) +
      Math.imul(seed | 0, 1274126177)) |
    0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return ((h >>> 0) / 4294967295) * 2 - 1;
}

function valueNoise3D(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const uz = fz * fz * (3 - 2 * fz);

  const c000 = hashLattice3D(ix, iy, iz, seed);
  const c100 = hashLattice3D(ix + 1, iy, iz, seed);
  const c010 = hashLattice3D(ix, iy + 1, iz, seed);
  const c110 = hashLattice3D(ix + 1, iy + 1, iz, seed);
  const c001 = hashLattice3D(ix, iy, iz + 1, seed);
  const c101 = hashLattice3D(ix + 1, iy, iz + 1, seed);
  const c011 = hashLattice3D(ix, iy + 1, iz + 1, seed);
  const c111 = hashLattice3D(ix + 1, iy + 1, iz + 1, seed);

  const x00 = c000 + (c100 - c000) * ux;
  const x10 = c010 + (c110 - c010) * ux;
  const x01 = c001 + (c101 - c001) * ux;
  const x11 = c011 + (c111 - c011) * ux;
  const y0 = x00 + (x10 - x00) * uy;
  const y1 = x01 + (x11 - x01) * uy;
  return y0 + (y1 - y0) * uz;
}

function parseColorRampStops(
  stops: readonly ColorRampStop[] | undefined,
  op: string,
): Result<readonly ParsedRampStop[] | undefined, AssetError> {
  if (stops === undefined) return ok(undefined);
  if (stops.length < 2) {
    return err(geometryError('stops', 'must contain at least 2 stops', { operation: op }));
  }
  const parsed: ParsedRampStop[] = [];
  for (let i = 0; i < stops.length; i++) {
    const stop = stops[i] as ColorRampStop;
    if (!Number.isFinite(stop.t) || stop.t < 0 || stop.t > 1) {
      return err(
        geometryError(`stops[${i}].t`, 'must be finite and in [0, 1]', {
          operation: op,
          pointIndex: i,
        }),
      );
    }
    const colorRes = parseColorInput(`stops[${i}].color`, stop.color, op);
    if (!colorRes.ok) return colorRes;
    parsed.push({ t: stop.t, color: colorRes.value });
  }
  parsed.sort((a, b) => a.t - b.t);
  return ok(parsed);
}

function validateColorRampWeights(
  options: BakeColorRampOptions,
  op: string,
): Result<
  {
    readonly verticalWeight: number;
    readonly radialWeight: number;
    readonly axis: readonly [number, number, number] | undefined;
    readonly axisWeight: number;
  },
  AssetError
> {
  const verticalWeight = options.verticalWeight ?? 0.5;
  const radialWeight = options.radialWeight ?? 0.5;
  const axisWeight = options.axisWeight ?? 0;
  if (!Number.isFinite(verticalWeight) || verticalWeight < 0) {
    return err(geometryError('verticalWeight', 'must be finite and >= 0', { operation: op }));
  }
  if (!Number.isFinite(radialWeight) || radialWeight < 0) {
    return err(geometryError('radialWeight', 'must be finite and >= 0', { operation: op }));
  }
  if (!Number.isFinite(axisWeight) || axisWeight < 0) {
    return err(geometryError('axisWeight', 'must be finite and >= 0', { operation: op }));
  }
  let axis: readonly [number, number, number] | undefined;
  if (options.axis !== undefined) {
    if (!isFiniteTriple(options.axis)) {
      return err(geometryError('axis', 'must be 3 finite numbers', { operation: op }));
    }
    const len = Math.hypot(options.axis[0], options.axis[1], options.axis[2]);
    if (!(len > NORM_EPSILON)) {
      return err(geometryError('axis', 'must have non-zero length', { operation: op }));
    }
    axis = [options.axis[0] / len, options.axis[1] / len, options.axis[2] / len];
  } else if (axisWeight > 0) {
    return err(geometryError('axis', 'axis is required when axisWeight > 0', { operation: op }));
  }
  return ok({ verticalWeight, radialWeight, axis, axisWeight });
}

function validateColorRampScalars(
  options: BakeColorRampOptions,
  op: string,
): Result<
  {
    readonly noiseAmplitude: number;
    readonly noiseFreq: number;
    readonly seed: number;
    readonly exponent: number;
  },
  AssetError
> {
  const noiseAmplitude = options.noiseAmplitude ?? 0;
  const noiseFreq = options.noiseFreq ?? 2;
  const seed = options.seed ?? 1;
  const exponent = options.exponent ?? 1;
  if (!Number.isFinite(noiseAmplitude) || noiseAmplitude < 0) {
    return err(geometryError('noiseAmplitude', 'must be finite and >= 0', { operation: op }));
  }
  if (!Number.isFinite(noiseFreq) || noiseFreq <= 0) {
    return err(geometryError('noiseFreq', 'must be finite and positive', { operation: op }));
  }
  if (!Number.isFinite(seed)) {
    return err(geometryError('seed', 'must be finite', { operation: op }));
  }
  if (!Number.isFinite(exponent) || exponent <= 0) {
    return err(geometryError('exponent', 'must be finite and positive', { operation: op }));
  }
  return ok({ noiseAmplitude, noiseFreq, seed: Math.trunc(seed), exponent });
}

function validateColorRampOptions(
  positions: Float32Array,
  options: BakeColorRampOptions,
): Result<ResolvedColorRampParams, AssetError> {
  const op = 'bakeColorRamp';
  if (options.stops === undefined && options.colorFn === undefined) {
    return err(geometryError('stops', 'provide either stops or colorFn', { operation: op }));
  }
  if (options.colorFn !== undefined && typeof options.colorFn !== 'function') {
    return err(geometryError('colorFn', 'must be a function', { operation: op }));
  }
  const stopsRes = parseColorRampStops(options.stops, op);
  if (!stopsRes.ok) return stopsRes;

  const weightRes = validateColorRampWeights(options, op);
  if (!weightRes.ok) return weightRes;

  const scalarRes = validateColorRampScalars(options, op);
  if (!scalarRes.ok) return scalarRes;

  if (options.center !== undefined && !isFiniteTriple(options.center)) {
    return err(geometryError('center', 'must be 3 finite numbers', { operation: op }));
  }
  if (options.radius !== undefined && (!Number.isFinite(options.radius) || options.radius <= 0)) {
    return err(geometryError('radius', 'must be finite and positive', { operation: op }));
  }

  const bounds = computePositionBounds(positions);
  const cx = options.center?.[0] ?? bounds.centerX;
  const cy = options.center?.[1] ?? bounds.centerY;
  const cz = options.center?.[2] ?? bounds.centerZ;
  const radius = options.radius ?? maxDistanceFromCenter(positions, cx, cy, cz);
  return ok({
    stops: stopsRes.value,
    colorFn: options.colorFn,
    cx,
    cy,
    cz,
    radius,
    minY: bounds.minY,
    heightSpan: bounds.maxY - bounds.minY,
    verticalWeight: weightRes.value.verticalWeight,
    radialWeight: weightRes.value.radialWeight,
    axis: weightRes.value.axis,
    axisWeight: weightRes.value.axisWeight,
    noiseAmplitude: scalarRes.value.noiseAmplitude,
    noiseFreq: scalarRes.value.noiseFreq,
    seed: scalarRes.value.seed,
    exponent: scalarRes.value.exponent,
    multiplyExisting: options.multiplyExisting === true,
  });
}

function sampleColorStops(
  stops: readonly ParsedRampStop[],
  t: number,
): readonly [number, number, number, number] {
  const first = stops[0] as ParsedRampStop;
  if (t <= first.t) return first.color;
  const last = stops[stops.length - 1] as ParsedRampStop;
  if (t >= last.t) return last.color;
  for (let i = 1; i < stops.length; i++) {
    const hi = stops[i] as ParsedRampStop;
    if (t <= hi.t) {
      const lo = stops[i - 1] as ParsedRampStop;
      const span = hi.t - lo.t;
      const f = span > NORM_EPSILON ? (t - lo.t) / span : 0;
      return [
        lo.color[0] + (hi.color[0] - lo.color[0]) * f,
        lo.color[1] + (hi.color[1] - lo.color[1]) * f,
        lo.color[2] + (hi.color[2] - lo.color[2]) * f,
        lo.color[3] + (hi.color[3] - lo.color[3]) * f,
      ];
    }
  }
  return last.color;
}

function computeAxisProjectionRange(
  positions: Float32Array,
  axis: readonly [number, number, number],
): { readonly minProj: number; readonly projSpan: number } {
  let minProj = Infinity;
  let maxProj = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const proj =
      (positions[i] as number) * axis[0] +
      (positions[i + 1] as number) * axis[1] +
      (positions[i + 2] as number) * axis[2];
    if (proj < minProj) minProj = proj;
    if (proj > maxProj) maxProj = proj;
  }
  return { minProj, projSpan: maxProj - minProj };
}

function evaluateRampVertexRgba(
  i: number,
  px: number,
  py: number,
  pz: number,
  p: ResolvedColorRampParams,
  invRadius: number,
  totalWeight: number,
  needNoise: boolean,
  axisRange: { readonly minProj: number; readonly projSpan: number } | undefined,
  srcNormals: Float32Array | undefined,
): Result<readonly [number, number, number, number], AssetError> {
  const verticalT =
    p.heightSpan > NORM_EPSILON ? Math.max(0, Math.min(1, (py - p.minY) / p.heightSpan)) : 0.5;
  const radialT = Math.min(1, Math.hypot(px - p.cx, py - p.cy, pz - p.cz) * invRadius);
  let axisT = 0.5;
  if (p.axis !== undefined && axisRange !== undefined && axisRange.projSpan > NORM_EPSILON) {
    const proj = px * p.axis[0] + py * p.axis[1] + pz * p.axis[2];
    axisT = Math.max(0, Math.min(1, (proj - axisRange.minProj) / axisRange.projSpan));
  }
  const noise = needNoise
    ? valueNoise3D(px * p.noiseFreq, py * p.noiseFreq, pz * p.noiseFreq, p.seed)
    : 0;
  const baseT =
    totalWeight > NORM_EPSILON
      ? (verticalT * p.verticalWeight + radialT * p.radialWeight + axisT * p.axisWeight) /
        totalWeight
      : 0.5;
  const clampedT = Math.max(0, Math.min(1, baseT + noise * p.noiseAmplitude));
  const t = p.exponent === 1 ? clampedT : clampedT ** p.exponent;

  if (p.colorFn !== undefined) {
    const po = i * 3;
    const normal: readonly [number, number, number] =
      srcNormals !== undefined
        ? [srcNormals[po] as number, srcNormals[po + 1] as number, srcNormals[po + 2] as number]
        : [0, 1, 0];
    return parseColorInput(
      'colorFn',
      p.colorFn({ index: i, position: [px, py, pz], normal, verticalT, radialT, axisT, noise, t }),
      'bakeColorRamp',
    );
  }
  return ok(sampleColorStops(p.stops as readonly ParsedRampStop[], t));
}

/**
 * Bake a multi-stop spatial + directional + optional functional linear RGBA
 * vertex color ramp into `COLOR_0` (`attributes.color`). Supports vertical,
 * radial, arbitrary directional axis projection, smooth 3D value noise, power
 * exponent, and `multiplyExisting`. Never mutates `mesh`.
 */
export function bakeColorRamp(
  mesh: MeshAsset,
  options: BakeColorRampOptions,
): Result<MeshAsset, AssetError> {
  const op = 'bakeColorRamp';
  const posRes = readValidPositions(mesh, 'mesh', op);
  if (!posRes.ok) return posRes;
  const { positions, vertexCount } = posRes.value;

  const paramsRes = validateColorRampOptions(positions, options);
  if (!paramsRes.ok) return paramsRes;
  const p = paramsRes.value;

  const axisRange =
    p.axis !== undefined ? computeAxisProjectionRange(positions, p.axis) : undefined;
  const srcNormals = p.colorFn !== undefined ? copyMeshAttribute(mesh, 'normal') : undefined;
  const existingColor = p.multiplyExisting ? copyMeshAttribute(mesh, 'color') : undefined;
  const hasExisting = existingColor !== undefined && existingColor.length === vertexCount * 4;
  const colors = new Float32Array(vertexCount * 4);
  const invRadius = 1 / p.radius;
  const totalWeight = p.verticalWeight + p.radialWeight + p.axisWeight;
  const needNoise = p.noiseAmplitude > 0 || p.colorFn !== undefined;

  for (let i = 0; i < vertexCount; i++) {
    const po = i * 3;
    const rgbaRes = evaluateRampVertexRgba(
      i,
      positions[po] as number,
      positions[po + 1] as number,
      positions[po + 2] as number,
      p,
      invRadius,
      totalWeight,
      needNoise,
      axisRange,
      srcNormals,
    );
    if (!rgbaRes.ok) return rgbaRes;
    const rgba = rgbaRes.value;
    const co = i * 4;
    for (let c = 0; c < 4; c++) {
      const val = rgba[c] as number;
      colors[co + c] = hasExisting ? val * (existingColor[co + c] as number) : val;
    }
  }
  return withVertexColors(mesh, colors);
}
