import { err, ok, type Result } from '@forgeax/engine-types';
import {
  rustUvMeasureFull,
  rustUvPackJob,
  rustUvSelfOverlapsFull,
  rustUvUnwrapJob,
} from '@forgeax/modeling-kernel';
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
  WorkMeter,
} from './job';
import { MAX_PART_RATIO, validParts } from './uv-parts';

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

/** Triangle pairs of the same UV island that overlap in `channel`, using exact Rust predicates. */
export function uvSelfOverlaps(
  mesh: EditMesh,
  channel: CornerChannelName = 'uv0',
): Result<readonly number[], ModelingError> {
  const { bytes, faceMap } = encodeDenseSnapshotWithMaps(mesh);
  const res = rustUvSelfOverlapsFull(bytes, CHANNEL_IDS[channel]);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(fullOpErrorToModelingError(res.value.error));
  if (faceMap === undefined || res.value.value.length <= 1) return ok(res.value.value);
  const meas = rustUvMeasureFull(bytes, CHANNEL_IDS[channel]);
  if (!meas.ok || !meas.value.ok) return ok(res.value.value);
  const rawFi = meas.value.value.faceIsland;
  const seen = new Set<number>();
  const ordered: number[] = [];
  for (let f = 0; f < mesh.faceHighWater; f++) {
    const cf = faceMap[f] as number;
    if (cf === NONE) continue;
    const rawIsland = rawFi[cf] as number;
    if (!seen.has(rawIsland)) {
      seen.add(rawIsland);
      ordered.push(res.value.value[rawIsland] as number);
    }
  }
  return ok(ordered);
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
