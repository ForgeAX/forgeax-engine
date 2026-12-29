import type { TerrainSource } from '@forgeax/engine-types';

export type TerrainNormalMode = 'smooth' | 'triangle';

export interface TerrainWorldSample {
  /** World-space Y height in metres (`origin[1] + localHeight`). */
  readonly height: number;
  /** Unit surface normal `[nx, ny, nz]`. */
  readonly normal: readonly [number, number, number];
  /** Surface slope `1 - normal[1]` in `[0, 1]` (`0` flat, `1` vertical). */
  readonly slope: number;
  /** Bilinearly interpolated layer weights (length `source.layers.length`). */
  readonly weights: Float32Array;
}

/** The 10->01 diagonal is shared by mesh, gameplay queries and heightfield conversion. */
export function terrainHeight(source: TerrainSource, x: number, z: number): number | undefined {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(z) ||
    x < 0 ||
    z < 0 ||
    x > (source.columns - 1) * source.spacing ||
    z > (source.rows - 1) * source.spacing
  )
    return undefined;
  return terrainSampleHeight(
    source,
    Math.min(x / source.spacing, source.columns - 1),
    Math.min(z / source.spacing, source.rows - 1),
  );
}

/** Cook and closure admission sample author triangles without a metres round trip. */
export function terrainSampleHeight(
  source: TerrainSource,
  u: number,
  v: number,
  read?: (index: number) => number,
): number | undefined {
  if (
    !Number.isFinite(u) ||
    !Number.isFinite(v) ||
    u < 0 ||
    v < 0 ||
    u > source.columns - 1 ||
    v > source.rows - 1
  )
    return undefined;
  const ix = Math.min(Math.floor(u), source.columns - 2);
  const iz = Math.min(Math.floor(v), source.rows - 2);
  const a = u - ix;
  const b = v - iz;
  const at = (dx: number, dz: number) => {
    const index = (iz + dz) * source.columns + ix + dx;
    return read === undefined ? (source.heights[index] ?? 0) : read(index);
  };
  const h00 = at(0, 0),
    h10 = at(1, 0),
    h01 = at(0, 1),
    h11 = at(1, 1);
  return Math.fround(
    a + b <= 1
      ? h00 + a * (h10 - h00) + b * (h01 - h00)
      : h11 + (1 - b) * (h10 - h11) + (1 - a) * (h01 - h11),
  );
}

function localCoordsInBounds(
  source: TerrainSource,
  x: number,
  z: number,
): readonly [number, number] | undefined {
  const width = (source.columns - 1) * source.spacing;
  const depth = (source.rows - 1) * source.spacing;
  if (!Number.isFinite(x) || !Number.isFinite(z) || x < 0 || z < 0 || x > width || z > depth) {
    return undefined;
  }
  return [
    Math.min(x / source.spacing, source.columns - 1),
    Math.min(z / source.spacing, source.rows - 1),
  ];
}

function gridVertexNormal(
  source: TerrainSource,
  gx: number,
  gz: number,
): readonly [number, number, number] {
  const cols = source.columns;
  const rows = source.rows;
  const xL = Math.max(0, gx - 1);
  const xR = Math.min(cols - 1, gx + 1);
  const zT = Math.max(0, gz - 1);
  const zB = Math.min(rows - 1, gz + 1);
  const hL = source.heights[gz * cols + xL] ?? 0;
  const hR = source.heights[gz * cols + xR] ?? 0;
  const hT = source.heights[zT * cols + gx] ?? 0;
  const hB = source.heights[zB * cols + gx] ?? 0;
  const nx = (hL - hR) / ((xR - xL) * source.spacing);
  const nz = (hT - hB) / ((zB - zT) * source.spacing);
  const len = Math.hypot(nx, 1, nz) || 1;
  return [nx / len, 1 / len, nz / len];
}

/**
 * Unit surface normal `[nx, ny, nz]` at Terrain-local metres `(x, z)`, or `undefined` outside bounds.
 * `'smooth'` (default) bilinearly interpolates central-difference vertex normals across the grid cell;
 * `'triangle'` returns the exact 10->01 split triangle normal matching `terrainHeight` and Rapier.
 */
export function terrainNormal(
  source: TerrainSource,
  x: number,
  z: number,
  mode: TerrainNormalMode = 'smooth',
): readonly [number, number, number] | undefined {
  const uv = localCoordsInBounds(source, x, z);
  if (uv === undefined) return undefined;
  const [u, v] = uv;
  const ix = Math.min(Math.floor(u), source.columns - 2);
  const iz = Math.min(Math.floor(v), source.rows - 2);
  const a = u - ix;
  const b = v - iz;
  if (mode === 'triangle') {
    const cols = source.columns;
    const h00 = source.heights[iz * cols + ix] ?? 0;
    const h10 = source.heights[iz * cols + ix + 1] ?? 0;
    const h01 = source.heights[(iz + 1) * cols + ix] ?? 0;
    const h11 = source.heights[(iz + 1) * cols + ix + 1] ?? 0;
    const dhdx = (a + b <= 1 ? h10 - h00 : h11 - h01) / source.spacing;
    const dhdz = (a + b <= 1 ? h01 - h00 : h11 - h10) / source.spacing;
    const len = Math.hypot(dhdx, 1, dhdz) || 1;
    return [-dhdx / len, 1 / len, -dhdz / len];
  }
  const n00 = gridVertexNormal(source, ix, iz);
  const n10 = gridVertexNormal(source, ix + 1, iz);
  const n01 = gridVertexNormal(source, ix, iz + 1);
  const n11 = gridVertexNormal(source, ix + 1, iz + 1);
  const w00 = (1 - a) * (1 - b);
  const w10 = a * (1 - b);
  const w01 = (1 - a) * b;
  const w11 = a * b;
  const nx = n00[0] * w00 + n10[0] * w10 + n01[0] * w01 + n11[0] * w11;
  const ny = n00[1] * w00 + n10[1] * w10 + n01[1] * w01 + n11[1] * w11;
  const nz = n00[2] * w00 + n10[2] * w10 + n01[2] * w01 + n11[2] * w11;
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/**
 * Surface slope `1 - normal.y` in `[0, 1]` at Terrain-local metres `(x, z)`,
 * matching `terrainWeightsFromSlopeHeight` (`0` = flat horizontal ground, `1` = vertical cliff).
 */
export function terrainSlope(
  source: TerrainSource,
  x: number,
  z: number,
  mode: TerrainNormalMode = 'smooth',
): number | undefined {
  const n = terrainNormal(source, x, z, mode);
  return n === undefined ? undefined : Math.max(0, Math.min(1, 1 - n[1]));
}

/**
 * Bilinearly interpolated layer weights at Terrain-local metres `(x, z)` matching GPU splat
 * sampling, or `undefined` outside the Terrain footprint.
 */
export function terrainLayerWeights(
  source: TerrainSource,
  x: number,
  z: number,
): Float32Array | undefined {
  const uv = localCoordsInBounds(source, x, z);
  if (uv === undefined) return undefined;
  const [u, v] = uv;
  const layers = source.layers.length;
  const out = new Float32Array(layers);
  if (layers === 0) return out;
  const ix = Math.min(Math.floor(u), source.columns - 2);
  const iz = Math.min(Math.floor(v), source.rows - 2);
  const a = u - ix;
  const b = v - iz;
  const w00 = (1 - a) * (1 - b);
  const w10 = a * (1 - b);
  const w01 = (1 - a) * b;
  const w11 = a * b;
  const cols = source.columns;
  const i00 = (iz * cols + ix) * layers;
  const i10 = (iz * cols + ix + 1) * layers;
  const i01 = ((iz + 1) * cols + ix) * layers;
  const i11 = ((iz + 1) * cols + ix + 1) * layers;
  for (let l = 0; l < layers; l++) {
    out[l] =
      (source.weights[i00 + l] ?? 0) * w00 +
      (source.weights[i10 + l] ?? 0) * w10 +
      (source.weights[i01 + l] ?? 0) * w01 +
      (source.weights[i11 + l] ?? 0) * w11;
  }
  return out;
}

/**
 * Samples world height, unit normal, slope (`1 - normal.y`), and bilinear layer weights at world
 * `(worldX, worldZ)` for a Terrain placed at `origin` (`Transform.pos`, default `[0, 0, 0]`).
 */
export function terrainSampleWorld(
  source: TerrainSource,
  worldX: number,
  worldZ: number,
  origin: readonly [number, number, number] = [0, 0, 0],
  mode: TerrainNormalMode = 'smooth',
): TerrainWorldSample | undefined {
  if (!Number.isFinite(origin[0]) || !Number.isFinite(origin[1]) || !Number.isFinite(origin[2])) {
    return undefined;
  }
  const lx = worldX - origin[0];
  const lz = worldZ - origin[2];
  const localHeight = terrainHeight(source, lx, lz);
  if (localHeight === undefined) return undefined;
  const normal = terrainNormal(source, lx, lz, mode);
  const weights = terrainLayerWeights(source, lx, lz);
  if (normal === undefined || weights === undefined) return undefined;
  return {
    height: origin[1] + localHeight,
    normal,
    slope: Math.max(0, Math.min(1, 1 - normal[1])),
    weights,
  };
}

/** Rapier's height matrix is Z-fast column-major, unlike author X-fast input. */
export function terrainHeightfield(source: TerrainSource): {
  readonly rows: number;
  readonly columns: number;
  readonly heights: Float32Array;
  readonly scale: readonly [number, number, number];
  readonly origin: readonly [number, number, number];
} {
  const heights = new Float32Array(source.heights.length);
  for (let z = 0; z < source.rows; z++)
    for (let x = 0; x < source.columns; x++)
      heights[x * source.rows + z] = source.heights[z * source.columns + x] ?? 0;
  const width = (source.columns - 1) * source.spacing,
    depth = (source.rows - 1) * source.spacing;
  return {
    rows: source.rows - 1,
    columns: source.columns - 1,
    heights,
    scale: [width, 1, depth],
    origin: [width / 2, 0, depth / 2],
  };
}
