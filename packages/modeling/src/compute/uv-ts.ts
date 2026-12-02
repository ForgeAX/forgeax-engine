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
import { cross, dot, length, sub, type Tuple3, triangulateLoop } from '../geom';
import { type CornerChannelName, type EditMesh, NONE } from '../mesh';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import { UnionFind } from '../mesh-topology';
import {
  type BackendOutput,
  type ComputeJobRequest,
  type UvIslandMetrics,
  type UvPackJobParams,
  type UvPlacement,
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

const DISTORTION_CLIP = 100;
const MAX_TILES = 64;

/** Corner UVs of every face in face order, corners in loop order, as little-endian f32 pairs. */
export function encodeCornerUvs(mesh: EditMesh, uv: (h: number) => readonly number[]): Uint8Array {
  const halves = mesh.faces().flatMap((f) => mesh.faceHalves(f));
  const bytes = new Uint8Array(halves.length * 8);
  const view = new DataView(bytes.buffer);
  for (const [i, h] of halves.entries()) {
    const value = uv(h);
    view.setFloat32(i * 8, value[0] as number, true);
    view.setFloat32(i * 8 + 4, value[1] as number, true);
  }
  return bytes;
}

/** Inverse of encodeCornerUvs: half-edge -> value for the same mesh. */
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

/** One island: faces, their corner elements and the canonical triangles over elements. */
export interface Island {
  readonly faces: number[];
  /** Mesh vertex per local element. */
  readonly vertexOf: number[];
  /** Local element per half-edge of the island's faces. */
  readonly element: Map<number, number>;
  /** Element triples, three per triangle. */
  readonly triangles: number[];
  /** Halves whose edge bounds the island (seam, island change or mesh boundary). */
  readonly boundary: number[];
}

/** Per-triangle facts shared by UV metrics and straighten rejection tests. */
export interface TriangleSample {
  readonly area3d: number;
  readonly areaUv: number;
  readonly l2: number;
  readonly linf: number;
}

function signedArea(a: readonly number[], b: readonly number[], c: readonly number[]): number {
  return (
    (((b[0] as number) - (a[0] as number)) * ((c[1] as number) - (a[1] as number)) -
      ((c[0] as number) - (a[0] as number)) * ((b[1] as number) - (a[1] as number))) /
    2
  );
}

function sampleTriangle(q: readonly Tuple3[], p: readonly (readonly number[])[]): TriangleSample {
  const [q0, q1, q2] = q as [Tuple3, Tuple3, Tuple3];
  const [p0, p1, p2] = p as [readonly number[], readonly number[], readonly number[]];
  const area3d = length(cross(sub(q1, q0), sub(q2, q0))) / 2;
  const areaUv = signedArea(p0, p1, p2);
  if (!(areaUv > 0)) return { area3d, areaUv, l2: Infinity, linf: Infinity };
  const [s0, s1, s2] = [p0[0], p1[0], p2[0]] as [number, number, number];
  const [t0, t1, t2] = [p0[1], p1[1], p2[1]] as [number, number, number];
  const ss = [0, 1, 2].map(
    (c) =>
      ((q0[c] as number) * (t1 - t2) +
        (q1[c] as number) * (t2 - t0) +
        (q2[c] as number) * (t0 - t1)) /
      (2 * areaUv),
  ) as Tuple3;
  const st = [0, 1, 2].map(
    (c) =>
      ((q0[c] as number) * (s2 - s1) +
        (q1[c] as number) * (s0 - s2) +
        (q2[c] as number) * (s1 - s0)) /
      (2 * areaUv),
  ) as Tuple3;
  const a = dot(ss, ss);
  const b = dot(ss, st);
  const c = dot(st, st);
  const root = Math.sqrt((a - c) * (a - c) + 4 * b * b);
  return { area3d, areaUv, l2: Math.sqrt((a + c) / 2), linf: Math.sqrt((a + c + root) / 2) };
}

/** Sander stretch and relative-area distortion of one island, normalized for its scale. */
export function metricsOf(
  samples: readonly TriangleSample[],
): Omit<UvIslandMetrics, 'faces' | 'iterations' | 'residual'> {
  let area3d = 0;
  let areaUv = 0;
  for (const s of samples) {
    area3d += s.area3d;
    areaUv += Math.max(0, s.areaUv);
  }
  const norm = area3d > 0 ? Math.sqrt(areaUv / area3d) : 0;
  let l2 = 0;
  let weight = 0;
  let linf = 0;
  let distortion = 1;
  let flipped = 0;
  let zeroArea = 0;
  for (const s of samples) {
    if (!(s.areaUv > 0)) {
      if (s.areaUv < 0) flipped++;
      else zeroArea++;
      if (s.area3d > 0) distortion = DISTORTION_CLIP;
      continue;
    }
    l2 += s.l2 * s.l2 * s.area3d;
    weight += s.area3d;
    linf = Math.max(linf, s.linf * norm);
    if (s.area3d > 0) {
      const rho = s.areaUv / areaUv / (s.area3d / area3d);
      distortion = Math.max(distortion, Math.min(DISTORTION_CLIP, Math.max(rho, 1 / rho)));
    } else {
      distortion = DISTORTION_CLIP;
    }
  }
  return {
    area3d,
    areaUv,
    stretchL2: weight > 0 ? Math.sqrt(l2 / weight) * norm : Infinity,
    stretchLinf: linf,
    areaDistortion: distortion,
    flipped,
    zeroArea,
  };
}

export function samplesOf(
  mesh: EditMesh,
  island: Island,
  uv: readonly (readonly number[])[],
): TriangleSample[] {
  const out: TriangleSample[] = [];
  const tris = island.triangles;
  for (let t = 0; t < tris.length; t += 3) {
    const ids = [0, 1, 2].map((j) => tris[t + j] as number);
    out.push(
      sampleTriangle(
        ids.map((k) => mesh.position(island.vertexOf[k] as number)),
        ids.map((k) => uv[k] as readonly number[]),
      ),
    );
  }
  return out;
}

/** Islands of a complete UV channel: faces joined where both corner values match bit for bit. */
export function channelIslands(
  mesh: EditMesh,
  channel: CornerChannelName,
  work = new WorkMeter(Infinity),
): Result<{ islands: Island[]; faceIsland: Int32Array }, ModelingError> {
  const value = (h: number) => mesh.corner(channel, h);
  const faces = mesh.faces();
  for (const f of faces) {
    for (const h of mesh.faceHalves(f)) {
      if (value(h) === undefined) {
        return err(
          modelingError(
            'model-precondition',
            `every face has ${channel}`,
            { face: f, channel },
            'unwrap (m.uv.unwrap) or project (m.uv.project) the faces first',
          ),
        );
      }
    }
  }
  const same = (a: number, b: number) => {
    const x = value(a) as Float32Array;
    const y = value(b) as Float32Array;
    return x[0] === y[0] && x[1] === y[1];
  };
  const joined = (h: number) =>
    same(h, mesh.hNext[h ^ 1] as number) && same(mesh.hNext[h] as number, h ^ 1);

  const faceLocal = new Map<number, number>();
  const halfLocal = new Map<number, number>();
  for (const f of faces) {
    faceLocal.set(f, faceLocal.size);
    for (const h of mesh.faceHalves(f)) halfLocal.set(h, halfLocal.size);
  }
  if (!work.spend(halfLocal.size)) return err(work.failure as ModelingError);
  const faceSets = new UnionFind(faceLocal.size);
  const corners = new UnionFind(halfLocal.size);
  for (const f of faces) {
    for (const h of mesh.faceHalves(f)) {
      const t = h ^ 1;
      const g = faceLocal.get(mesh.hFace[t] as number);
      if (g === undefined || !joined(h)) continue;
      faceSets.union(faceLocal.get(f) as number, g);
      corners.union(halfLocal.get(h) as number, halfLocal.get(mesh.hNext[t] as number) as number);
      corners.union(halfLocal.get(mesh.hNext[h] as number) as number, halfLocal.get(t) as number);
    }
  }
  const index = new Map<number, number>();
  const faceIsland = new Int32Array(mesh.faceHighWater).fill(NONE);
  const islands: Island[] = [];
  const locals: Map<number, number>[] = [];
  for (const f of faces) {
    const root = faceSets.find(faceLocal.get(f) as number);
    let i = index.get(root);
    if (i === undefined) {
      i = islands.length;
      index.set(root, i);
      islands.push({ faces: [], vertexOf: [], element: new Map(), triangles: [], boundary: [] });
      locals.push(new Map());
    }
    faceIsland[f] = i;
    const island = islands[i] as Island;
    const local = locals[i] as Map<number, number>;
    island.faces.push(f);
    const halves = mesh.faceHalves(f);
    for (const h of halves) {
      const croot = corners.find(halfLocal.get(h) as number);
      let k = local.get(croot);
      if (k === undefined) {
        k = island.vertexOf.length;
        local.set(croot, k);
        island.vertexOf.push(mesh.hVert[h] as number);
      }
      island.element.set(h, k);
    }
    const indices = triangulateLoop(halves.map((h) => mesh.position(mesh.hVert[h] as number)));
    if (indices === undefined) {
      return err(
        modelingError(
          'model-degenerate',
          'every face triangulates in its best-fit plane',
          { face: f },
          'the face overlaps itself; split or repair it before unwrapping',
        ),
      );
    }
    for (const k of indices)
      island.triangles.push(island.element.get(halves[k] as number) as number);
  }
  for (const island of islands) {
    for (const f of island.faces) {
      for (const h of mesh.faceHalves(f)) {
        const g = mesh.hFace[h ^ 1] as number;
        if (g === NONE || !joined(h) || faceIsland[g] !== faceIsland[f]) island.boundary.push(h);
      }
    }
  }
  return ok({ islands, faceIsland });
}

function hull(points: readonly Uv[]): Uv[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length < 3) return sorted;
  const turn = (o: Uv, a: Uv, b: Uv) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Uv[] = [];
  for (const p of sorted) {
    while (
      lower.length >= 2 &&
      turn(lower[lower.length - 2] as Uv, lower[lower.length - 1] as Uv, p) <= 0
    )
      lower.pop();
    lower.push(p);
  }
  const upper: Uv[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i] as Uv;
    while (
      upper.length >= 2 &&
      turn(upper[upper.length - 2] as Uv, upper[upper.length - 1] as Uv, p) <= 0
    )
      upper.pop();
    upper.push(p);
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

/** Orientation of the minimal-area bounding rectangle, wider than tall; unit direction mapped onto +u. */
export function orientation(points: readonly Uv[]): Uv {
  const h = hull(points);
  let best: Uv = [1, 0];
  let bestArea = Infinity;
  let bestWide = true;
  for (let i = 0; i < h.length; i++) {
    const a = h[i] as Uv;
    const b = h[(i + 1) % h.length] as Uv;
    const len = Math.sqrt((b[0] - a[0]) * (b[0] - a[0]) + (b[1] - a[1]) * (b[1] - a[1]));
    if (!(len > 0)) continue;
    const d: Uv = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    let [x0, x1, y0, y1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const p of h) {
      const x = p[0] * d[0] + p[1] * d[1];
      const y = d[0] * p[1] - d[1] * p[0];
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
    const area = (x1 - x0) * (y1 - y0);
    if (area < bestArea * (1 - 1e-9)) {
      bestArea = area;
      best = d;
      bestWide = x1 - x0 >= y1 - y0;
    }
  }
  return bestWide ? best : [-best[1], best[0]];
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
