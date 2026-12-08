import { err, ok, type Result } from '@forgeax/engine-types';
import { rustRegion2dExec } from '@forgeax/modeling-kernel';
import { fullOpErrorToModelingError } from '../bevel';
import { invalidArgument, type ModelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { Point2 } from '../primitives';
import type {
  BackendOutput,
  ComputeJobRequest,
  EdgeProvenance,
  RegionJobParams,
  WorkMeter,
} from './job';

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
