import type { TerrainAsset } from '@forgeax/engine-types';

export interface TerrainSectionLodPlan {
  readonly sectionIndex: number;
  readonly lod: number;
  /** Clamped neighbor LODs in `[west (-X), east (+X), north (-Z), south (+Z)]` order matching `TerrainSurface.neighbors`. */
  readonly neighbors: readonly [number, number, number, number];
  readonly distanceToCamera: number;
}

export interface BuiltTerrainSectionMesh {
  readonly vertices: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
}

/** Converts `Terrain.lod0Diameter` (screen threshold; larger = coarser) into a distance scale. */
export function terrainLodDistanceScale(lod0Diameter: number | undefined): number {
  return lod0Diameter !== undefined && Number.isFinite(lod0Diameter) && lod0Diameter > 0
    ? 1 / lod0Diameter
    : 1;
}

/** Computes the maximum supported power-of-two LOD for a section vertex grid `n`. */
export function terrainMaxLodForSubsection(subsectionVertices: number): number {
  const n = Math.max(2, subsectionVertices | 0);
  return Math.max(0, Math.floor(Math.log2(n - 1)) - 1);
}

/** 4-bit border seam mask indicating adjacent sections at a coarser LOD (W=1, E=2, N=4, S=8). */
export function terrainSectionSeamMask(
  lod: number,
  neighbors: readonly [number, number, number, number],
): number {
  let mask = 0;
  if (neighbors[0] > lod) mask |= 1;
  if (neighbors[1] > lod) mask |= 2;
  if (neighbors[2] > lod) mask |= 4;
  if (neighbors[3] > lod) mask |= 8;
  return mask;
}

function buildFixedLodPlans(
  asset: TerrainAsset,
  translation: readonly [number, number, number],
  cameraPos: readonly [number, number, number],
  sectionWidth: number,
  fixed: number,
): readonly TerrainSectionLodPlan[] {
  const fixedPlans: TerrainSectionLodPlan[] = [];
  for (let i = 0; i < asset.sections.length; i++) {
    const sec = asset.sections[i];
    const cx = translation[0] + (sec?.x ?? 0) + sectionWidth * 0.5;
    const cy = translation[1] + ((sec?.minHeight ?? 0) + (sec?.maxHeight ?? 0)) * 0.5;
    const cz = translation[2] + (sec?.z ?? 0) + sectionWidth * 0.5;
    fixedPlans.push({
      sectionIndex: i,
      lod: fixed,
      neighbors: [fixed, fixed, fixed, fixed],
      distanceToCamera: Math.hypot(cameraPos[0] - cx, cameraPos[1] - cy, cameraPos[2] - cz),
    });
  }
  return fixedPlans;
}

function relaxNeighborLods(rawLods: Int32Array, cols: number, rows: number, maxLod: number): void {
  const count = rawLods.length;
  const readNeighbor = (idx: number, fallback: number): number =>
    idx >= 0 && idx < count ? (rawLods[idx] as number) : fallback;
  for (let pass = 0; pass < maxLod; pass++) {
    let changed = false;
    for (let i = 0; i < count; i++) {
      const gx = i % cols;
      const gz = Math.floor(i / cols);
      let cur = rawLods[i] as number;
      if (gx > 0) cur = Math.min(cur, readNeighbor(gz * cols + gx - 1, cur) + 1);
      if (gx + 1 < cols) cur = Math.min(cur, readNeighbor(gz * cols + gx + 1, cur) + 1);
      if (gz > 0) cur = Math.min(cur, readNeighbor((gz - 1) * cols + gx, cur) + 1);
      if (gz + 1 < rows) cur = Math.min(cur, readNeighbor((gz + 1) * cols + gx, cur) + 1);
      if (cur < (rawLods[i] as number)) {
        rawLods[i] = cur;
        changed = true;
      }
    }
    if (!changed) break;
  }
}

/**
 * Selects per-section 3D camera-distance LODs and enforces the 4-neighbor crack-free invariant
 * (`|lod(a) - lod(b)| <= 1`) across all sections of a `TerrainAsset`.
 * Neighbors follow `[west (-X), east (+X), north (-Z), south (+Z)]` matching `TerrainSurface`.
 * When `forcedLod >= 0`, every section uses the clamped integer LOD with uniform neighbors.
 */
export function computeTerrainSectionLodPlan(
  asset: TerrainAsset,
  translation: readonly [number, number, number],
  cameraPos: readonly [number, number, number],
  lodDistanceScale = 1.0,
  forcedLod = -1,
): readonly TerrainSectionLodPlan[] {
  const step = Math.max(1, (asset.subsectionVertices | 0) - 1);
  const cols = Math.max(1, Math.round(Math.max(1, (asset.columns | 0) - 1) / step));
  const rows = Math.max(1, Math.round(Math.max(1, (asset.rows | 0) - 1) / step));
  const sectionWidth = Math.max(1e-4, step * asset.spacing);
  const maxLod = terrainMaxLodForSubsection(asset.subsectionVertices);
  const count = asset.sections.length;
  const scale = Number.isFinite(lodDistanceScale) && lodDistanceScale > 0 ? lodDistanceScale : 1;

  if (Number.isFinite(forcedLod) && forcedLod >= 0) {
    return buildFixedLodPlans(
      asset,
      translation,
      cameraPos,
      sectionWidth,
      Math.max(0, Math.min(maxLod, Math.floor(forcedLod))),
    );
  }

  const rawLods = new Int32Array(count);
  const dists = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const sec = asset.sections[i];
    if (sec === undefined) continue;
    const cx = translation[0] + sec.x + sectionWidth * 0.5;
    const cy = translation[1] + (sec.minHeight + sec.maxHeight) * 0.5;
    const cz = translation[2] + sec.z + sectionWidth * 0.5;
    const dist = Math.hypot(cameraPos[0] - cx, cameraPos[1] - cy, cameraPos[2] - cz);
    dists[i] = dist;
    const ratio = dist / (sectionWidth * 1.5 * scale);
    rawLods[i] = Math.max(0, Math.min(maxLod, ratio <= 1 ? 0 : Math.floor(Math.log2(ratio))));
  }

  relaxNeighborLods(rawLods, cols, rows, maxLod);

  const readNeighbor = (idx: number, fallback: number): number =>
    idx >= 0 && idx < count ? (rawLods[idx] as number) : fallback;
  const plans: TerrainSectionLodPlan[] = [];
  for (let i = 0; i < count; i++) {
    const gx = i % cols;
    const gz = Math.floor(i / cols);
    const selfLod = rawLods[i] as number;
    plans.push({
      sectionIndex: i,
      lod: selfLod,
      neighbors: [
        gx > 0 ? readNeighbor(gz * cols + gx - 1, selfLod) : selfLod,
        gx + 1 < cols ? readNeighbor(gz * cols + gx + 1, selfLod) : selfLod,
        gz > 0 ? readNeighbor((gz - 1) * cols + gx, selfLod) : selfLod,
        gz + 1 < rows ? readNeighbor((gz + 1) * cols + gx, selfLod) : selfLod,
      ],
      distanceToCamera: dists[i] as number,
    });
  }
  return plans;
}

function sampleAuthorHeightAt(
  heights: Float32Array,
  totalCols: number,
  totalRows: number,
  u: number,
  v: number,
): number {
  const cu = Math.max(0, Math.min(totalCols - 1, u));
  const cv = Math.max(0, Math.min(totalRows - 1, v));
  const ix = Math.min(Math.floor(cu), totalCols - 2);
  const iz = Math.min(Math.floor(cv), totalRows - 2);
  const a = cu - ix;
  const b = cv - iz;
  const h00 = heights[iz * totalCols + ix] ?? 0;
  const h10 = heights[iz * totalCols + ix + 1] ?? 0;
  const h01 = heights[(iz + 1) * totalCols + ix] ?? 0;
  const h11 = heights[(iz + 1) * totalCols + ix + 1] ?? 0;
  return a + b <= 1
    ? h00 + a * (h10 - h00) + b * (h01 - h00)
    : h11 + (1 - b) * (h10 - h11) + (1 - a) * (h01 - h11);
}

function sampleAuthorNormalAt(
  heights: Float32Array,
  totalCols: number,
  totalRows: number,
  spacing: number,
  gx: number,
  gz: number,
): readonly [number, number, number] {
  const x = Math.max(0, Math.min(totalCols - 1, gx));
  const z = Math.max(0, Math.min(totalRows - 1, gz));
  const hAt = (px: number, pz: number) =>
    heights[
      Math.max(0, Math.min(totalRows - 1, pz)) * totalCols +
        Math.max(0, Math.min(totalCols - 1, px))
    ] ?? 0;
  const hL = hAt(x - 1, z);
  const hR = hAt(x + 1, z);
  const hD = hAt(x, z - 1);
  const hU = hAt(x, z + 1);
  const spanX = (x === 0 || x === totalCols - 1 ? 1 : 2) * spacing;
  const spanZ = (z === 0 || z === totalRows - 1 ? 1 : 2) * spacing;
  const nx = (hL - hR) / spanX;
  const nz = (hD - hU) / spanZ;
  const nLen = Math.hypot(nx, 1, nz) || 1;
  return [nx / nLen, 1 / nLen, nz / nLen];
}

function sampleSmoothNormalAt(
  heights: Float32Array,
  totalCols: number,
  totalRows: number,
  spacing: number,
  u: number,
  v: number,
): readonly [number, number, number] {
  const cu = Math.max(0, Math.min(totalCols - 1, u));
  const cv = Math.max(0, Math.min(totalRows - 1, v));
  const ix = Math.min(Math.floor(cu), totalCols - 2);
  const iz = Math.min(Math.floor(cv), totalRows - 2);
  const fx = cu - ix;
  const fz = cv - iz;
  if (fx === 0 && fz === 0)
    return sampleAuthorNormalAt(heights, totalCols, totalRows, spacing, ix, iz);
  const n00 = sampleAuthorNormalAt(heights, totalCols, totalRows, spacing, ix, iz);
  const n10 = sampleAuthorNormalAt(heights, totalCols, totalRows, spacing, ix + 1, iz);
  const n01 = sampleAuthorNormalAt(heights, totalCols, totalRows, spacing, ix, iz + 1);
  const n11 = sampleAuthorNormalAt(heights, totalCols, totalRows, spacing, ix + 1, iz + 1);
  const w00 = (1 - fx) * (1 - fz);
  const w10 = fx * (1 - fz);
  const w01 = (1 - fx) * fz;
  const w11 = fx * fz;
  const nx = n00[0] * w00 + n10[0] * w10 + n01[0] * w01 + n11[0] * w11;
  const ny = n00[1] * w00 + n10[1] * w10 + n01[1] * w01 + n11[1] * w11;
  const nz = n00[2] * w00 + n10[2] * w10 + n01[2] * w01 + n11[2] * w11;
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

function writeTerrainVertex(
  vertices: Float32Array,
  offset: number,
  x: number,
  y: number,
  z: number,
  nx: number,
  ny: number,
  nz: number,
  u: number,
  v: number,
): void {
  // Orthonormal surface tangent aligned with +X (with non-collinear +Z fallback on +-X walls)
  // and handedness w = -1 so B = cross(N, T) * (-1) = +Z = +dP/dv matching createTerrainGrids.
  const tx = 1 - nx * nx;
  const ty = -nx * ny;
  const tz = -nx * nz;
  const tLen = Math.hypot(tx, ty, tz);
  vertices[offset] = x;
  vertices[offset + 1] = y;
  vertices[offset + 2] = z;
  vertices[offset + 3] = nx;
  vertices[offset + 4] = ny;
  vertices[offset + 5] = nz;
  vertices[offset + 6] = u;
  vertices[offset + 7] = v;
  vertices[offset + 8] = tLen > 1e-6 ? tx / tLen : 0;
  vertices[offset + 9] = tLen > 1e-6 ? ty / tLen : 0;
  vertices[offset + 10] = tLen > 1e-6 ? tz / tLen : 1;
  vertices[offset + 11] = -1;
}

/**
 * Resolves snapped border coordinates matching `terrainVertexCoordinates` / `submitted-surface.ts`
 * whenever an edge borders a coarser neighbor (`seamMask`: W=1, E=2, N=4, S=8), ensuring exact
 * zero-crack vertex identity and submitted-height receipt parity across the border strip.
 */
function resolveBorderNormCoords(
  rx: number,
  rz: number,
  gridCols: number,
  gridRows: number,
  seamMask: number,
): readonly [number, number] {
  let uNorm = rx / Math.max(1, gridCols - 1);
  let vNorm = rz / Math.max(1, gridRows - 1);
  if (seamMask === 0) return [uNorm, vNorm];
  const coarseX = Math.max(2, gridCols >> 1);
  const coarseZ = Math.max(2, gridRows >> 1);
  const onWest = rx === 0 && (seamMask & 1) !== 0;
  const onEast = rx === gridCols - 1 && (seamMask & 2) !== 0;
  const onNorth = rz === 0 && (seamMask & 4) !== 0;
  const onSouth = rz === gridRows - 1 && (seamMask & 8) !== 0;
  if (onWest || onEast) {
    vNorm = Math.floor(rz / 2) / Math.max(1, coarseZ - 1);
  }
  if (onNorth || onSouth) {
    uNorm = Math.floor(rx / 2) / Math.max(1, coarseX - 1);
  }
  return [uNorm, vNorm];
}

/**
 * Builds one terrain section mesh at integer `lod` with orthonormal tangents (`w = -1`),
 * compact 16-bit indices when `gridCols * gridRows <= 65535`, and border vertex snapping
 * matching `terrainVertexCoordinates` / `submitted-surface.ts` along coarser neighbor edges.
 */
export function buildTerrainSectionLodMeshData(
  asset: TerrainAsset,
  secColStart: number,
  secRowStart: number,
  secCols: number,
  secRows: number,
  lod = 0,
  seamMask = 0,
): BuiltTerrainSectionMesh {
  const totalCols = Math.max(2, asset.columns | 0);
  const totalRows = Math.max(2, asset.rows | 0);
  const spacing = asset.spacing;
  const heights = asset.heights;
  const clampedLod = Math.max(0, lod | 0);
  const gridCols = clampedLod === 0 ? secCols : Math.max(2, secCols >> clampedLod);
  const gridRows = clampedLod === 0 ? secRows : Math.max(2, secRows >> clampedLod);
  const vertexCount = gridCols * gridRows;
  const vertices = new Float32Array(vertexCount * 12);
  let minY = Infinity;
  let maxY = -Infinity;

  for (let rz = 0; rz < gridRows; rz++) {
    for (let rx = 0; rx < gridCols; rx++) {
      const [uNorm, vNorm] = resolveBorderNormCoords(rx, rz, gridCols, gridRows, seamMask);
      const gxFloat = secColStart + uNorm * (secCols - 1);
      const gzFloat = secRowStart + vNorm * (secRows - 1);
      const y = sampleAuthorHeightAt(heights, totalCols, totalRows, gxFloat, gzFloat);
      const [nx, ny, nz] = sampleSmoothNormalAt(
        heights,
        totalCols,
        totalRows,
        spacing,
        gxFloat,
        gzFloat,
      );
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      writeTerrainVertex(
        vertices,
        (rz * gridCols + rx) * 12,
        gxFloat * spacing,
        y,
        gzFloat * spacing,
        nx,
        ny,
        nz,
        uNorm,
        vNorm,
      );
    }
  }

  const quadCount = (gridCols - 1) * (gridRows - 1);
  const indices =
    vertexCount <= 65535 ? new Uint16Array(quadCount * 6) : new Uint32Array(quadCount * 6);
  let w = 0;
  for (let z = 0; z < gridRows - 1; z++) {
    for (let x = 0; x < gridCols - 1; x++) {
      const a = z * gridCols + x;
      const b = a + 1;
      const c = a + gridCols;
      const d = c + 1;
      indices[w++] = a;
      indices[w++] = c;
      indices[w++] = b;
      indices[w++] = b;
      indices[w++] = c;
      indices[w++] = d;
    }
  }

  return {
    vertices,
    indices,
    boundsMin: [secColStart * spacing, Number.isFinite(minY) ? minY : 0, secRowStart * spacing],
    boundsMax: [
      (secColStart + secCols - 1) * spacing,
      Number.isFinite(maxY) ? maxY : 1,
      (secRowStart + secRows - 1) * spacing,
    ],
  };
}
