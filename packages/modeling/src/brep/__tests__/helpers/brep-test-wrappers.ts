import { err, type Result } from '@forgeax/engine-types';
import {
  rustBrepMeasureVolume,
  rustBrepOpsSnapshot,
  rustBrepRelaxOwned,
} from '@forgeax/modeling-kernel';
import type { ModelingError } from '../../../errors';
import {
  getActiveOpCounts,
  OP_KINDS,
  type OpCounts,
  setActiveOpCounts,
  unwrapBrepDomain,
} from '../../ops';
import { precheckJsShape } from '../../structure';
import { brepError, type Shape } from '../../types';
import type { P3 } from '../../vec';

function flushRustOps(target: OpCounts | undefined): void {
  const snap = rustBrepOpsSnapshot(true);
  if (!snap.ok || target === undefined) return;
  for (const k of OP_KINDS) target[k] += snap.value[k];
}

export function countOps<T>(run: () => T): { value: T; counts: OpCounts } {
  const outer = getActiveOpCounts();
  flushRustOps(outer);
  const counts: OpCounts = {
    segmentPairs: 0,
    segmentGaps: 0,
    surfaceEvals: 0,
    curveEvals: 0,
    quadratureEvals: 0,
    triangulations: 0,
    triangulationPoints: 0,
    vertexCalls: 0,
    vertexProbes: 0,
    finiteChecks: 0,
  };
  setActiveOpCounts(counts);
  try {
    const value = run();
    flushRustOps(counts);
    if (outer !== undefined) for (const k of OP_KINDS) outer[k] += counts[k];
    return { value, counts };
  } catch (cause) {
    flushRustOps(outer);
    throw cause;
  } finally {
    setActiveOpCounts(outer);
  }
}

export function measureVolume(
  shape: Shape,
): Result<{ readonly volume: number; readonly shells: readonly number[] }, ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  return unwrapBrepDomain(rustBrepMeasureVolume(shape));
}

export function relaxOwned(
  quads: readonly (readonly [number, number, number, number])[],
  owned: readonly number[],
  position: (id: number) => P3,
): Map<number, P3> {
  if (quads.length === 0 || owned.length === 0) return new Map();
  const res = rustBrepRelaxOwned(quads, owned, position);
  return res.ok ? res.value : new Map();
}
