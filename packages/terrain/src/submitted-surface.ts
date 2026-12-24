import { err, ok, type Result, type TerrainSource } from '@forgeax/engine-types';
import { decodeTerrainHeight, terrainHeightMipOffset } from './height-atlas.js';
import { terrainVertexCoordinates } from './lod.js';
import { terrainHeight } from './query.js';

/** Submission identity binding a visible terrain surface to one source generation, view and branch. */
export interface TerrainSurfaceIdentity {
  readonly sourceGeneration: number;
  readonly viewIdentity: string;
  readonly branch: string;
  readonly sourceTimeSeconds?: number;
  readonly simulationStep?: number;
}

export type TerrainSubmittedSampleError = Readonly<{
  code:
    | 'terrain-surface-unsubmitted'
    | 'terrain-surface-stale-generation'
    | 'terrain-surface-view-mismatch'
    | 'terrain-surface-branch-mismatch'
    | 'terrain-surface-stale-time'
    | 'terrain-surface-stale-step'
    | 'terrain-surface-out-of-bounds';
  expected: string;
  hint: string;
}>;

export interface TerrainSurfaceComparison {
  readonly unit: 'm';
  readonly authoredHeightM: number;
  readonly submittedHeightM: number;
  readonly signedErrorM: number;
  readonly absErrorM: number;
  readonly lod: number;
}

/** Frozen geometry facts of one drawn subsection; packed bytes use the cooked mip order. */
export interface TerrainSurface {
  readonly vertices: number;
  readonly width: number;
  readonly lod: number;
  readonly neighbors: readonly number[];
  readonly textureWidth: number;
  readonly textureHeight: number;
  readonly sectionIndex: number;
  readonly heights: Uint8Array;
  readonly identity?: TerrainSurfaceIdentity;
}

function height(surface: TerrainSurface, x: number, z: number, mip: number): number {
  const size = surface.vertices / 2 ** mip;
  const tileColumns = surface.textureWidth / surface.vertices;
  const pixel =
    terrainHeightMipOffset(surface.textureWidth, surface.textureHeight, mip) +
    ((Math.floor(surface.sectionIndex / tileColumns) * size + z) * tileColumns * size +
      (surface.sectionIndex % tileColumns) * size +
      x) *
      4;
  return decodeTerrainHeight(surface.heights, pixel);
}

/** Reconstruct the same two-mip XZ/height morph as the cooked vertex shader. */
export function terrainSurfaceVertex(
  surface: TerrainSurface,
  x: number,
  z: number,
  sectionOrigin: readonly [number, number] = [0, 0],
  translation: readonly [number, number, number] = [0, 0, 0],
): readonly [number, number, number] {
  const drawLod = Math.floor(surface.lod),
    n = surface.vertices / 2 ** drawLod;
  let lod = surface.lod;
  if (x === 0) lod = Math.max(lod, surface.neighbors[0] ?? lod);
  if (x === n - 1) lod = Math.max(lod, surface.neighbors[1] ?? lod);
  if (z === 0) lod = Math.max(lod, surface.neighbors[2] ?? lod);
  if (z === n - 1) lod = Math.max(lod, surface.neighbors[3] ?? lod);
  const p = terrainVertexCoordinates(x, z, surface.vertices, drawLod, lod),
    size = surface.vertices / 2 ** p.mip,
    nextSize = Math.max(2, size / 2);
  const h0 = height(
    surface,
    Math.round(p.currentX * (size - 1)),
    Math.round(p.currentZ * (size - 1)),
    p.mip,
  );
  const h1 = height(
    surface,
    Math.round(p.nextX * (nextSize - 1)),
    Math.round(p.nextZ * (nextSize - 1)),
    Math.min(p.mip + 1, Math.log2(surface.vertices) - 1),
  );
  const f = Math.fround;
  return [
    f(f(f(p.x * f(surface.width)) + f(sectionOrigin[0])) + f(translation[0])),
    f(f(f(h0 * f(1 - p.alpha)) + f(h1 * p.alpha)) + f(translation[1])),
    f(f(f(p.z * f(surface.width)) + f(sectionOrigin[1])) + f(translation[2])),
  ];
}

/** Canonical height on the submitted topology/mips/pose, subject to shader f32 arithmetic error. */
export function terrainSurfaceHeight(
  surface: TerrainSurface,
  x: number,
  z: number,
  sectionOrigin: readonly [number, number] = [0, 0],
  translation: readonly [number, number, number] = [0, 0, 0],
): number | undefined {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(z) ||
    x < Math.fround(Math.fround(sectionOrigin[0]) + Math.fround(translation[0])) ||
    z < Math.fround(Math.fround(sectionOrigin[1]) + Math.fround(translation[2])) ||
    x >
      Math.fround(
        Math.fround(Math.fround(surface.width) + Math.fround(sectionOrigin[0])) +
          Math.fround(translation[0]),
      ) ||
    z >
      Math.fround(
        Math.fround(Math.fround(surface.width) + Math.fround(sectionOrigin[1])) +
          Math.fround(translation[2]),
      )
  )
    return undefined;
  const n = surface.vertices / 2 ** Math.floor(surface.lod);
  const triangle = (
    a: readonly number[],
    b: readonly number[],
    c: readonly number[],
  ): number | undefined => {
    const ax = a[0] ?? 0,
      az = a[2] ?? 0,
      bx = b[0] ?? 0,
      bz = b[2] ?? 0,
      cx = c[0] ?? 0,
      cz = c[2] ?? 0;
    const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (d === 0 || !Number.isFinite(d)) return undefined;
    const u = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / d,
      v = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / d,
      w = 1 - u - v;
    if (u < -1e-7 || v < -1e-7 || w < -1e-7) return undefined;
    return u * (a[1] ?? 0) + v * (b[1] ?? 0) + w * (c[1] ?? 0);
  };
  for (let iz = 0; iz < n - 1; iz++)
    for (let ix = 0; ix < n - 1; ix++) {
      const a = terrainSurfaceVertex(surface, ix, iz, sectionOrigin, translation),
        b = terrainSurfaceVertex(surface, ix + 1, iz, sectionOrigin, translation),
        c = terrainSurfaceVertex(surface, ix, iz + 1, sectionOrigin, translation),
        d = terrainSurfaceVertex(surface, ix + 1, iz + 1, sectionOrigin, translation);
      const h = triangle(a, c, b) ?? triangle(b, c, d);
      if (h !== undefined) return h;
    }
  return undefined;
}

/** Sample a submitted terrain subsection only when its generation, view, branch and step match. */
export function terrainSubmittedSurfaceHeight(
  surface: TerrainSurface,
  x: number,
  z: number,
  expected: TerrainSurfaceIdentity,
  sectionOrigin: readonly [number, number] = [0, 0],
  translation: readonly [number, number, number] = [0, 0, 0],
): Result<number, TerrainSubmittedSampleError> {
  const actual = surface.identity;
  if (actual === undefined)
    return err({
      code: 'terrain-surface-unsubmitted',
      expected: 'a submitted TerrainSurface carrying explicit generation, view and branch identity',
      hint: 'wait for terrain surface submission before querying visible contact height',
    });
  if (actual.sourceGeneration !== expected.sourceGeneration)
    return err({
      code: 'terrain-surface-stale-generation',
      expected: `source generation ${expected.sourceGeneration}`,
      hint: 'discard obsolete submitted terrain surfaces after source replacement',
    });
  if (actual.viewIdentity !== expected.viewIdentity)
    return err({
      code: 'terrain-surface-view-mismatch',
      expected: `view ${expected.viewIdentity}`,
      hint: 'query the submitted terrain surface owned by the active view',
    });
  if (actual.branch !== expected.branch)
    return err({
      code: 'terrain-surface-branch-mismatch',
      expected: `branch ${expected.branch}`,
      hint: 'match the render branch that produced the submitted terrain LOD',
    });
  if (
    expected.sourceTimeSeconds !== undefined &&
    actual.sourceTimeSeconds !== undefined &&
    actual.sourceTimeSeconds < expected.sourceTimeSeconds
  )
    return err({
      code: 'terrain-surface-stale-time',
      expected: `source time >= ${expected.sourceTimeSeconds}`,
      hint: 'reject terrain samples older than the requested source time',
    });
  if (
    expected.simulationStep !== undefined &&
    actual.simulationStep !== undefined &&
    actual.simulationStep < expected.simulationStep
  )
    return err({
      code: 'terrain-surface-stale-step',
      expected: `simulation step >= ${expected.simulationStep}`,
      hint: 'reject terrain samples from an earlier simulation step',
    });
  const sampled = terrainSurfaceHeight(surface, x, z, sectionOrigin, translation);
  if (sampled === undefined)
    return err({
      code: 'terrain-surface-out-of-bounds',
      expected: 'world XZ inside the submitted subsection footprint',
      hint: 'select the subsection covering the queried XZ coordinates',
    });
  return ok(sampled);
}

/** Compare authored CPU height against the submitted LOD surface in explicit world metres. */
export function terrainSurfaceComparison(
  authored: TerrainSource,
  surface: TerrainSurface,
  x: number,
  z: number,
  sectionOrigin: readonly [number, number] = [0, 0],
  translation: readonly [number, number, number] = [0, 0, 0],
): TerrainSurfaceComparison | undefined {
  const localAuthored = terrainHeight(authored, x - translation[0], z - translation[2]);
  const submittedHeightM = terrainSurfaceHeight(surface, x, z, sectionOrigin, translation);
  if (localAuthored === undefined || submittedHeightM === undefined) return undefined;
  const authoredHeightM = Math.fround(localAuthored + translation[1]);
  const signedErrorM = submittedHeightM - authoredHeightM;
  return Object.freeze({
    unit: 'm',
    authoredHeightM,
    submittedHeightM,
    signedErrorM,
    absErrorM: Math.abs(signedErrorM),
    lod: surface.lod,
  });
}
