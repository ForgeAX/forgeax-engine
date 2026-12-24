import { err, ok, type Result } from '@forgeax/engine-types';
import {
  rustUvMeasureFull,
  rustUvPackJob,
  rustUvStraightenJob,
  rustUvUnwrapJob,
} from '@forgeax/modeling-kernel/poly';
import { maxOf, minOf } from '../arrays';
import { fullOpErrorToModelingError } from '../bevel';
import { type ModelingError, modelingError } from '../errors';
import { encodeDenseSnapshotWithMaps } from '../fxem';
import { type CornerChannelName, type EditMesh, NONE } from '../mesh';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type {
  BackendOutput,
  ComputeJobRequest,
  UvIslandMetrics,
  UvPackJobParams,
  UvPlacement,
  UvStraightenIsland,
  WorkMeter,
} from './job';

/** Part density multipliers as the pack job takes them: tag and multiplier, sorted by tag. */
export type PartList = readonly (readonly [string, number])[];

/**
 * `PackOptions.density.parts` as a sorted pair list (equal records give equal job params and
 * cache keys). An empty table is no table: it packs, reports and caches like `undefined`.
 */
export function partList(
  parts: Readonly<Record<string, number>> | undefined,
): PartList | undefined {
  if (parts === undefined || Object.keys(parts).length === 0) return undefined;
  return Object.entries(parts)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([tag, multiplier]) => [tag, multiplier] as const);
}

/** Largest ratio between two island densities of one table (unlisted islands count as 1). */
export const MAX_PART_RATIO = 64;

/**
 * Every tag is a non-empty name and every multiplier a finite number above zero, and the
 * multipliers (with the base 1 of unlisted islands) span at most `MAX_PART_RATIO`: a wider
 * table would collapse an island below a texel.
 */
export function validParts(parts: PartList): boolean {
  return (
    parts.every(
      ([tag, m]) => typeof tag === 'string' && tag.length > 0 && Number.isFinite(m) && m > 0,
    ) &&
    Math.max(1, maxOf(parts.map(([, m]) => m))) / Math.min(1, minOf(parts.map(([, m]) => m))) <=
      MAX_PART_RATIO
  );
}

/** Tag ids of the listed parts in `mesh` (-1 for a tag no face carries). */
export function partTagIds(mesh: EditMesh, parts: PartList): number[] {
  return parts.map(([tag]) => mesh.tagIndex(tag, false));
}

/**
 * The part of an island: the listed tag most of its faces carry (the smallest tag on a tie,
 * the list length when no face carries one), and whether faces of several parts share it.
 */
export function partOfFaces(
  mesh: EditMesh,
  faces: readonly number[],
  ids: readonly number[],
): { readonly part: number; readonly mixed: boolean } {
  let best = ids.length;
  let most = 0;
  let present = 0;
  for (const [k, id] of ids.entries()) {
    if (id < 0) continue;
    let count = 0;
    for (const f of faces) if (mesh.hasTag(f, id)) count++;
    if (count > 0) present++;
    if (count > most) {
      most = count;
      best = k;
    }
  }
  return { part: best, mixed: present > 1 };
}

/** What `uv.pack` and `validate` need of a UV measurement to attribute islands to parts. */
export interface IslandAreas {
  readonly faceIsland: Int32Array;
  readonly islands: readonly { readonly area3d: number; readonly areaUv: number }[];
}

export interface IslandParts {
  /** Part index per island (the list length: no part). */
  readonly part: readonly number[];
  /** Islands carrying faces of more than one part. */
  readonly mixed: number;
}

/** Part of every measured island. */
export function islandParts(mesh: EditMesh, measured: IslandAreas, parts: PartList): IslandParts {
  const ids = partTagIds(mesh, parts);
  const faces: number[][] = measured.islands.map(() => []);
  for (const f of mesh.faces()) {
    const island = measured.faceIsland[f] as number;
    if (island !== NONE) (faces[island] as number[]).push(f);
  }
  let mixed = 0;
  const part = faces.map((list) => {
    const found = partOfFaces(mesh, list, ids);
    if (found.mixed) mixed++;
    return found.part;
  });
  return { part, mixed };
}

/** Texel density of the islands of one part (`part: null`: islands of no listed part). */
export interface PartDensity {
  readonly part: string | null;
  readonly multiplier: number;
  readonly islands: number;
  readonly area3d: number;
  readonly texelsPerMeter: number;
}

/** Density table of `parts` (plus the unlisted islands last), from a complete UV measurement. */
export function partDensities(
  mesh: EditMesh,
  measured: IslandAreas,
  parts: PartList,
  resolution: number,
): { readonly rows: PartDensity[]; readonly mixed: number } {
  const owner = islandParts(mesh, measured, parts);
  const sums = Array.from({ length: parts.length + 1 }, () => ({ n: 0, a3: 0, au: 0 }));
  for (const [i, x] of measured.islands.entries()) {
    const s = sums[owner.part[i] as number] as { n: number; a3: number; au: number };
    s.n++;
    s.a3 += x.area3d;
    s.au += x.areaUv;
  }
  const rows = sums.map((s, k): PartDensity => {
    const listed = parts[k];
    return {
      part: listed === undefined ? null : listed[0],
      multiplier: listed === undefined ? 1 : listed[1],
      islands: s.n,
      area3d: s.a3,
      texelsPerMeter: s.a3 > 0 ? resolution * Math.sqrt(s.au / s.a3) : 0,
    };
  });
  return { rows: rows.filter((r) => r.part !== null || r.islands > 0), mixed: owner.mixed };
}

type Uv = [number, number];

const CHANNEL_IDS: Readonly<Record<CornerChannelName, number>> = {
  uv0: 0,
  uv1: 1,
  uv2: 2,
  uv3: 3,
  uv4: 4,
  uv5: 5,
  uv6: 6,
  uv7: 7,
  color: 8,
  domain: 9,
};

const MAX_TILES = 64;

/** Decode corner UVs of every face in face order, corners in loop order, as little-endian f32 pairs. */
export function decodeCornerUvs(mesh: EditMesh, bytes: Uint8Array): Map<number, Uv> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Map<number, Uv>();
  let i = 0;
  for (const f of mesh.faces()) {
    for (const h of mesh.faceHalves(f)) {
      out.set(h, [view.getFloat32(i * 8, true), view.getFloat32(i * 8 + 4, true)]);
      i++;
    }
  }
  return out;
}

/** Distortion facts of a whole UV channel (islands from equal corner values). */
export interface UvMeasurement {
  readonly faceIsland: Int32Array;
  readonly faceStretch: Float32Array;
  readonly faceDensity: Float32Array;
  readonly islands: readonly Omit<UvIslandMetrics, 'iterations' | 'residual'>[];
  readonly stretchL2: number;
  readonly stretchLinf: number;
  readonly areaDistortion: number;
  readonly texelDensityDispersion: number;
  readonly flipped: number;
  readonly zeroArea: number;
}

/** Measure a UV channel using the Rust WASM kernel. */
export function measureUv(
  mesh: EditMesh,
  channel: CornerChannelName = 'uv0',
): Result<UvMeasurement, ModelingError> {
  const { bytes, faceMap } = encodeDenseSnapshotWithMaps(mesh);
  const res = rustUvMeasureFull(bytes, CHANNEL_IDS[channel]);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    // Remap compacted face ID in precondition error detail back to mesh face ID if present.
    const e = res.value.error;
    if (faceMap !== undefined && typeof e.detail.face === 'number') {
      const cf = e.detail.face;
      for (let f = 0; f < mesh.faceHighWater; f++) {
        if (faceMap[f] === cf) {
          return err(fullOpErrorToModelingError({ ...e, detail: { ...e.detail, face: f } }));
        }
      }
    }
    return err(fullOpErrorToModelingError(e));
  }
  const r = res.value.value;
  if (faceMap === undefined) {
    return ok({
      faceIsland: r.faceIsland,
      faceStretch: r.faceStretch,
      faceDensity: r.faceDensity,
      islands: r.islands,
      stretchL2: r.stretchL2,
      stretchLinf: r.stretchLinf,
      areaDistortion: r.areaDistortion,
      texelDensityDispersion: r.texelDensityDispersion,
      flipped: r.flipped,
      zeroArea: r.zeroArea,
    });
  }
  const fh = mesh.faceHighWater;
  const faceIsland = new Int32Array(fh).fill(NONE);
  const faceStretch = new Float32Array(fh);
  const faceDensity = new Float32Array(fh);
  // Restore island ordering by lowest face id in the uncompacted mesh.
  const islandRemap = new Map<number, number>();
  const orderedIslands: UvMeasurement['islands'][number][] = [];
  for (let f = 0; f < fh; f++) {
    const cf = faceMap[f] as number;
    if (cf === NONE) continue;
    const rawIsland = r.faceIsland[cf] as number;
    let mapped = islandRemap.get(rawIsland);
    if (mapped === undefined) {
      mapped = orderedIslands.length;
      islandRemap.set(rawIsland, mapped);
      orderedIslands.push(r.islands[rawIsland] as UvMeasurement['islands'][number]);
    }
    faceIsland[f] = mapped;
    faceStretch[f] = r.faceStretch[cf] as number;
    faceDensity[f] = r.faceDensity[cf] as number;
  }
  return ok({
    faceIsland,
    faceStretch,
    faceDensity,
    islands: orderedIslands,
    stretchL2: r.stretchL2,
    stretchLinf: r.stretchLinf,
    areaDistortion: r.areaDistortion,
    texelDensityDispersion: r.texelDensityDispersion,
    flipped: r.flipped,
    zeroArea: r.zeroArea,
  });
}

/** Full-contract `uv.unwrap` job executed in the Rust WASM kernel. */
export function runUnwrapJob(
  request: ComputeJobRequest<'uv.unwrap'>,
  work: WorkMeter,
): Result<BackendOutput<'uv.unwrap'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const params = request.params;
  if (!(params.tolerance > 0 && params.tolerance < 1)) {
    return err(
      modelingError('model-invalid-argument', 'tolerance is in (0, 1)', {
        tolerance: params.tolerance,
      }),
    );
  }
  if (
    params.maxIterations !== undefined &&
    !(Number.isInteger(params.maxIterations) && params.maxIterations >= 1)
  ) {
    return err(
      modelingError('model-invalid-argument', 'maxIterations is an integer >= 1', {
        maxIterations: params.maxIterations,
      }),
    );
  }
  if (params.start !== undefined && params.start !== 'expmap') {
    return err(
      modelingError('model-invalid-argument', "start is 'expmap' when given", {
        start: params.start,
      }),
    );
  }
  if (params.refine !== undefined && params.refine !== 'slim') {
    return err(
      modelingError('model-invalid-argument', "refine is 'slim' when given", {
        refine: params.refine,
      }),
    );
  }
  if (request.inputs.length !== 1) {
    return err(
      modelingError('model-invalid-argument', 'uv.unwrap takes one FXEM input', {
        inputs: request.inputs.length,
      }),
    );
  }
  const res = rustUvUnwrapJob(request.inputs[0] as Uint8Array, {
    method: params.method,
    pins: params.pins,
    tolerance: params.tolerance,
    ...(params.maxIterations === undefined ? {} : { maxIterations: params.maxIterations }),
    ...(params.start === undefined ? {} : { start: params.start }),
    ...(params.refine === undefined ? {} : { refine: params.refine }),
    budget: Math.max(0, work.budget - work.units),
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  if (!work.spend(res.value.value.workSpent)) return err(work.failure as ModelingError);
  return ok({
    status: 'ok',
    outputs: [res.value.value.cornerUvs],
    provenance: {
      faceIsland: res.value.value.faceIsland,
      islands: res.value.value.islands as unknown as UvIslandMetrics[],
    },
    metrics: res.value.value.metrics,
    locations: [],
  });
}

function checkPackParams(params: UvPackJobParams, inputs: number): ModelingError | undefined {
  const { resolution, padding } = params;
  if (!(Number.isInteger(resolution) && resolution >= 16 && resolution <= 16384)) {
    return modelingError('model-invalid-argument', 'resolution is an integer in [16, 16384]', {
      resolution,
    });
  }
  if (!(Number.isInteger(padding) && padding >= 0 && padding < resolution / 4)) {
    return modelingError(
      'model-invalid-argument',
      'padding is an integer texel count in [0, resolution / 4)',
      { padding },
    );
  }
  if (
    params.orient !== undefined &&
    params.orient !== 'minimal' &&
    params.orient !== 'straight' &&
    params.orient !== 'worldUp'
  ) {
    return modelingError('model-invalid-argument', "orient is 'minimal', 'straight' or 'worldUp'", {
      orient: params.orient,
    });
  }
  const method = params.method ?? 'skyline';
  if (method !== 'skyline' && method !== 'raster') {
    return modelingError('model-invalid-argument', "method is 'skyline' or 'raster'", { method });
  }
  if (params.groups !== undefined && (method !== 'raster' || params.groups.length === 0)) {
    return modelingError('model-invalid-argument', "groups need method 'raster' and a tag list", {
      method,
      groups: params.groups.length,
    });
  }
  if (params.priority !== undefined) {
    if (
      method !== 'raster' ||
      !params.priority.every(
        ([tag, value]) => typeof tag === 'string' && tag.length > 0 && Number.isFinite(value),
      )
    ) {
      return modelingError(
        'model-invalid-argument',
        "priority maps non-empty face tags to finite numbers and needs method 'raster'",
        { method },
      );
    }
  }
  const tiles = params.tiles;
  if (tiles !== undefined) {
    const down = tiles.down ?? 1;
    const zones = tiles.zones;
    const inGrid = (cell: readonly number[]) =>
      Number.isInteger(cell[0]) &&
      Number.isInteger(cell[1]) &&
      (cell[0] as number) >= 0 &&
      (cell[0] as number) < tiles.across &&
      (cell[1] as number) >= 0 &&
      (tiles.down === undefined || (cell[1] as number) < down);
    if (
      method !== 'raster' ||
      !(Number.isInteger(tiles.across) && tiles.across >= 1) ||
      !(Number.isInteger(down) && down >= 1) ||
      tiles.across * down > MAX_TILES ||
      (tiles.by !== 'group' && tiles.by !== 'zone' && tiles.by !== 'fit') ||
      (tiles.by !== 'fit' && params.groups === undefined) ||
      (tiles.by === 'zone') !== (zones !== undefined) ||
      (zones !== undefined && !zones.every(([tag, cell]) => tag.length > 0 && inGrid(cell)))
    ) {
      return modelingError(
        'model-invalid-argument',
        `tiles is { across >= 1, down >= 1, by: 'group' | 'zone' | 'fit' } with at most ${MAX_TILES} tiles, method 'raster', groups for group and zone, and zones (cells inside the grid) only for zone`,
        { tiles },
      );
    }
  }
  if (
    params.fill !== undefined &&
    (params.groups === undefined || (params.fill !== 'proportional' && params.fill !== 'tight'))
  ) {
    return modelingError(
      'model-invalid-argument',
      "fill is 'proportional' or 'tight' and needs groups",
      { fill: params.fill },
    );
  }
  if (
    params.stack !== undefined &&
    typeof params.stack !== 'boolean' &&
    params.stack !== 'mirrored'
  ) {
    return modelingError('model-invalid-argument', "stack is a boolean or 'mirrored'", {
      stack: params.stack,
    });
  }
  if (
    params.mirrorTolerance !== undefined &&
    !(Number.isFinite(params.mirrorTolerance) && params.mirrorTolerance >= 0)
  ) {
    return modelingError(
      'model-invalid-argument',
      'mirrorTolerance is a finite number of at least 0',
      { mirrorTolerance: params.mirrorTolerance },
    );
  }
  if (params.rotateStep !== undefined && params.rotateStep !== 90 && params.rotateStep !== 45) {
    return modelingError('model-invalid-argument', 'rotate step is 90 or 45 degrees', {
      step: params.rotateStep,
    });
  }
  const density = params.density;
  if (density !== undefined) {
    const parts = density.parts;
    if (
      !(
        (density.target === undefined || (Number.isFinite(density.target) && density.target > 0)) &&
        Number.isFinite(density.tolerance) &&
        density.tolerance >= 0 &&
        density.tolerance < 1 &&
        (density.target !== undefined || density.tolerance === 0)
      )
    ) {
      return modelingError(
        'model-invalid-argument',
        'density is { target > 0 texels per meter, tolerance in [0, 1) } (tolerance needs a target)',
        { density },
      );
    }
    if (parts !== undefined && !(params.normalize && validParts(parts))) {
      return modelingError(
        'model-invalid-argument',
        `density parts are tag names with multipliers above 0 that, with the base 1, span at most ${MAX_PART_RATIO}x, on normalized islands`,
        { parts, normalize: params.normalize },
        `give each tag a finite multiplier > 0 (1 = the base density) with largest / smallest (1 included) at most ${MAX_PART_RATIO}; keep normalize on`,
      );
    }
  }
  if (inputs < 1) {
    return modelingError('model-invalid-argument', 'uv.pack takes at least one FXEM input', {
      inputs,
    });
  }
  return undefined;
}

/** Full-contract `uv.pack` job executed in the Rust WASM kernel. */
export function runPackJob(
  request: ComputeJobRequest<'uv.pack'>,
  work: WorkMeter,
): Result<BackendOutput<'uv.pack'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const bad = checkPackParams(request.params, request.inputs.length);
  if (bad !== undefined) return err(bad);
  const res = rustUvPackJob(request.inputs, {
    ...request.params,
    budget: Math.max(0, work.budget - work.units),
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  if (!work.spend(res.value.value.workSpent)) return err(work.failure as ModelingError);
  return ok({
    status: 'ok',
    outputs: [...res.value.value.outputs],
    provenance: {
      faceIsland: res.value.value.faceIsland,
      placements: [...res.value.value.placements] as UvPlacement[],
    },
    metrics: res.value.value.metrics,
    locations: [],
  });
}

/**
 * uv.straighten: per uv0 island, boundary chains between corners are placed on their chords
 * and interiors relaxed by SLIM, executed in the Rust WASM kernel.
 */
export function runStraightenJob(
  request: ComputeJobRequest<'uv.straighten'>,
  work: WorkMeter,
): Result<BackendOutput<'uv.straighten'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const { maxAngle, maxStretch } = request.params;
  if (!(Number.isFinite(maxAngle) && maxAngle > 0 && maxAngle < 90)) {
    return err(
      modelingError('model-invalid-argument', 'maxAngle is a number of degrees in (0, 90)', {
        maxAngle,
      }),
    );
  }
  if (!(Number.isFinite(maxStretch) && maxStretch >= 1)) {
    return err(
      modelingError('model-invalid-argument', 'maxStretch is a finite number of at least 1', {
        maxStretch,
      }),
    );
  }
  if (request.inputs.length !== 1) {
    return err(
      modelingError('model-invalid-argument', 'uv.straighten takes one FXEM input', {
        inputs: request.inputs.length,
      }),
    );
  }
  const res = rustUvStraightenJob(request.inputs[0] as Uint8Array, {
    maxAngle,
    maxStretch,
    selected: request.params.selected === true,
    budget: Math.max(0, work.budget - work.units),
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  if (!work.spend(res.value.value.workSpent)) return err(work.failure as ModelingError);
  return ok({
    status: 'ok',
    outputs: [res.value.value.cornerUvs],
    provenance: {
      faceIsland: res.value.value.faceIsland,
      islands: res.value.value.islands as unknown as UvStraightenIsland[],
    },
    metrics: res.value.value.metrics,
    locations: [],
  });
}
