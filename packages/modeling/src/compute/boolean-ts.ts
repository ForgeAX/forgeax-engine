import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustFullOpError,
  rustExtBooleanCloseSoup,
  rustFxemBooleanJob,
  rustRegion2dExec,
} from '@forgeax/modeling-kernel/poly';
import { fullOpErrorToModelingError } from '../bevel';
import { invalidArgument, type ModelingError, modelingError } from '../errors';
import { type Tuple3, triangulateLoop } from '../geom';
import { EditMesh } from '../mesh';
import { kernelErrorToModelingError, syncTsToRust } from '../mesh-store-rust';
import type { Point2 } from '../primitives';
import type {
  BackendOutput,
  BooleanJobParams,
  ComputeBackend,
  ComputeJobKind,
  ComputeJobRequest,
  ComputeLocation,
  EdgeProvenance,
  FaceProvenance,
  RegionJobParams,
  WorkMeter,
} from './job';
import { TS_KERNEL_DIGEST } from './kernel-digest';

/**
 * Built-in `region` compute job: 2D boolean, offset and stroke of outlines with holes,
 * backed by the Rust WASM modeling kernel (`mk_region2d_exec`).
 */

/** A shape: one counter-clockwise outline and clockwise holes (any input order is normalized). */
export interface Shape2 {
  readonly outer: readonly Point2[];
  readonly holes?: readonly (readonly Point2[])[];
}

/** A region: disjoint shapes, each an outline with holes. */
export type Region2 = readonly Shape2[];

/** Canonical bytes of a region: f64 shape count, then per shape ring count and rings. */
export function encodeRegion(region: Region2): Uint8Array {
  const values: number[] = [region.length];
  for (const shape of region) {
    const rings = [shape.outer, ...(shape.holes ?? [])];
    values.push(rings.length);
    for (const ring of rings) {
      values.push(ring.length);
      for (const p of ring) values.push(p[0], p[1]);
    }
  }
  const out = new Uint8Array(values.length * 8);
  const view = new DataView(out.buffer);
  for (const [i, v] of values.entries()) view.setFloat64(i * 8, v, true);
  return out;
}

export function decodeRegion(bytes: Uint8Array): Result<Region2, ModelingError> {
  const bad = () =>
    invalidArgument('region bytes come from encodeRegion', {
      bytes: bytes.length,
    });
  if (bytes.length % 8 !== 0) return bad();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.length / 8;
  let at = 0;
  const next = (): number | undefined => (at < count ? view.getFloat64(8 * at++, true) : undefined);
  const counted = (): number | undefined => {
    const n = next();
    return n !== undefined && Number.isInteger(n) && n >= 0 && n <= count ? n : undefined;
  };
  const shapes = counted();
  if (shapes === undefined) return bad();
  const region: Shape2[] = [];
  for (let s = 0; s < shapes; s++) {
    const rings = counted();
    if (rings === undefined || rings < 1) return bad();
    const parsed: Point2[][] = [];
    for (let r = 0; r < rings; r++) {
      const n = counted();
      if (n === undefined) return bad();
      const ring: Point2[] = [];
      for (let i = 0; i < n; i++) {
        const x = next();
        const y = next();
        if (x === undefined || y === undefined) return bad();
        ring.push([x, y]);
      }
      parsed.push(ring);
    }
    const [outer, ...holes] = parsed as [Point2[], ...Point2[][]];
    region.push(holes.length === 0 ? { outer } : { outer, holes });
  }
  if (at !== count) return bad();
  return ok(region);
}

export function runRegion(
  request: ComputeJobRequest<'region'>,
  work?: WorkMeter,
): Result<BackendOutput<'region'>, ModelingError> {
  if (work !== undefined && !work.spend(0)) return err(work.failure as ModelingError);
  const params: RegionJobParams = request.params;
  const remaining = work !== undefined ? Math.max(0, work.budget - work.units) : Infinity;
  const res = rustRegion2dExec(request.inputs, {
    operation: params.operation,
    tolerance: params.tolerance,
    ...(params.delta === undefined ? {} : { delta: params.delta }),
    ...(params.join === undefined ? {} : { join: params.join }),
    ...(params.cap === undefined ? {} : { cap: params.cap }),
    ...(params.miterLimit === undefined ? {} : { miterLimit: params.miterLimit }),
    ...(params.arcTolerance === undefined ? {} : { arcTolerance: params.arcTolerance }),
    workBudget: remaining,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    if (work !== undefined && res.value.error.code === 'model-work-budget') {
      work.spend(Math.max(1, work.budget - work.units + 1));
      if (work.failure !== undefined) return err(work.failure);
    }
    return err(fullOpErrorToModelingError(res.value.error));
  }
  const out = res.value.value;
  if (work !== undefined && !work.spend(out.workUnits)) return err(work.failure as ModelingError);
  const provenance: EdgeProvenance[] = out.provenance.map((p) => ({
    operand: Uint8Array.from(p.operand),
    ring: Int32Array.from(p.ring),
    edge: Int32Array.from(p.edge),
  }));
  return ok({
    status: 'ok',
    outputs: [out.outputBytes],
    provenance,
    metrics: {
      segments: out.metrics.segments,
      intersections: out.metrics.intersections,
      vertices: out.metrics.vertices,
      edges: out.metrics.edges,
      shapes: out.metrics.shapes,
    },
    locations: [],
  });
}

/** Cache identity of the built-in backend, derived from its source (see kernel-digest.ts). */
export const TS_BACKEND_IDENTITY = `forgeax-modeling-ts@${TS_KERNEL_DIGEST}`;

/**
 * Canonical triangulation of every face of a decoded FXEM mesh, as triples of
 * half-edges: the same ear-clipping rule export uses, from each face's first
 * (canonical) corner. Both backends and the front end share it, so a triangle index
 * in the provenance means the same triangle everywhere. Undefined when a face
 * overlaps itself in its best-fit plane.
 */
export function jobTriangles(mesh: EditMesh): (number[][] | undefined)[] {
  return mesh.faces().map((f) => {
    const halves = mesh.faceHalves(f);
    const indices = triangulateLoop(halves.map((h) => mesh.position(mesh.hVert[h] as number)));
    if (indices === undefined) return undefined;
    const out: number[][] = [];
    for (let i = 0; i < indices.length; i += 3) {
      out.push([0, 1, 2].map((k) => halves[indices[i + k] as number] as number));
    }
    return out;
  });
}

/** A component the evaluation cannot represent as a solid with voids. */
export interface CavityFault {
  readonly kind: 'nested' | 'flat' | 'orphan' | 'touching' | 'crossing';
  readonly component: number;
  readonly polygons: number;
}

function mapBooleanOpError(error: RustFullOpError, work: WorkMeter): ModelingError {
  if (error.code === 'model-work-budget') {
    work.spend(Math.max(1, work.budget - work.units + 1));
    if (work.failure !== undefined) return work.failure;
  }
  return fullOpErrorToModelingError(error);
}

/** Close a welded polygon soup via the Rust seam-closing pass (`close_soup`). */
export function closeSoup(
  ids: readonly (readonly number[])[],
  sources: readonly number[],
  positions: readonly Tuple3[],
  eps: number,
): {
  loops: { loop: number[]; source: number }[];
  slivers: number;
  inserted: number;
  collapsed: number;
} {
  const storeRes = syncTsToRust(new EditMesh());
  if (!storeRes.ok) throw storeRes.error;
  const store = storeRes.value;
  try {
    const res = rustExtBooleanCloseSoup(store.rustMesh, ids, sources, positions, eps);
    if (!res.ok) throw new Error(res.error.message);
    return {
      loops: res.value.loops.map((l) => ({ loop: [...l.loop], source: l.source })),
      slivers: res.value.slivers,
      inserted: res.value.inserted,
      collapsed: res.value.collapsed,
    };
  } finally {
    store.dispose();
  }
}

function runBoolean(
  request: ComputeJobRequest<'boolean'>,
  work: WorkMeter,
): Result<BackendOutput<'boolean'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const params: BooleanJobParams = request.params;
  if (!Number.isFinite(params.tolerance) || params.tolerance <= 0) {
    return err(
      modelingError('model-invalid-argument', 'tolerance is a positive number', {
        tolerance: params.tolerance,
      }),
    );
  }
  if (request.inputs.length !== 2) {
    return err(
      modelingError('model-invalid-argument', 'a boolean job has two FXEM inputs', {
        inputs: request.inputs.length,
      }),
    );
  }
  const remaining = Math.max(0, work.budget - work.units);
  const res = rustFxemBooleanJob(request.inputs[0] as Uint8Array, request.inputs[1] as Uint8Array, {
    operation: params.operation,
    tolerance: params.tolerance,
    workBudget: remaining,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) return err(mapBooleanOpError(res.value.error, work));
  const rep = res.value.value;
  if (!work.spend(rep.workSpent)) return err(work.failure as ModelingError);
  const provenance: FaceProvenance[] = rep.provenance.map((p) => ({
    operand: p.operand,
    face: p.face,
    triangle: p.triangle,
  }));
  const locations: ComputeLocation[] = rep.locations.map((l) => ({
    reason: l.reason as ComputeLocation['reason'],
    position: [l.position[0], l.position[1], l.position[2]] as Tuple3,
    ...(l.detail === undefined ? {} : { detail: l.detail }),
  }));
  return ok({
    status: rep.status,
    outputs: [...rep.outputs],
    provenance,
    metrics: rep.metrics,
    locations,
  });
}

/** Built-in `boolean` (Rust BSP CSG) and `region` compute backend. */
export const tsBackend: ComputeBackend = {
  name: 'ts',
  identity: TS_BACKEND_IDENTITY,
  supports: (kind: ComputeJobKind) => kind === 'boolean' || kind === 'region',
  quality: () => 'baseline',
  run<K extends ComputeJobKind>(
    request: ComputeJobRequest<K>,
    work: WorkMeter,
  ): Result<BackendOutput<K>, ModelingError> {
    const out =
      request.kind === 'region'
        ? runRegion(request as ComputeJobRequest<'region'>, work)
        : runBoolean(request as ComputeJobRequest<'boolean'>, work);
    return out as Result<BackendOutput<K>, ModelingError>;
  },
};

/**
 * Minimal geometric queries retained in TypeScript: point-to-segment squared distance
 * (used by 2D/3D drawing clearance) and one-sided signed surface deviation (delegated
 * to the Rust/WASM modeling kernel).
 */

/** Squared distance from p to segment ef; `out` receives the closest point and weights [1 - t, t, 0]. */
export function segmentDistance2(
  px: number,
  py: number,
  pz: number,
  ex: number,
  ey: number,
  ez: number,
  fx: number,
  fy: number,
  fz: number,
  out?: Float64Array,
): number {
  const d0 = fx - ex;
  const d1 = fy - ey;
  const d2 = fz - ez;
  const len2 = d0 * d0 + d1 * d1 + d2 * d2;
  let t = len2 > 0 ? ((px - ex) * d0 + (py - ey) * d1 + (pz - ez) * d2) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const u = 1 - t;
  const qx = ex * u + fx * t;
  const qy = ey * u + fy * t;
  const qz = ez * u + fz * t;
  if (out !== undefined) {
    out[0] = qx;
    out[1] = qy;
    out[2] = qz;
    out[3] = u;
    out[4] = t;
    out[5] = 0;
  }
  const dx = px - qx;
  const dy = py - qy;
  const dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

export interface Soup {
  readonly points: Float64Array;
  readonly corners: Int32Array;
}

export interface SideDeviation {
  /** Largest distance of a sample on this side. */
  readonly max: number;
  /** Area-weighted 95th percentile over all samples, zero for those on the other side. */
  readonly p95: number;
}
