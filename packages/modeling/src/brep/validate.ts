import { rustBrepValidate } from '@forgeax/modeling-kernel';
import { type BrepIssue, precheckJsShape } from './structure';
import type { Shape } from './types';

export type { BrepIssue };

export interface ShellTopology {
  readonly vertices: number;
  readonly edges: number;
  readonly faces: number;
  readonly euler: number;
  readonly genus: number;
}

/** Exact solid facts, present only when the Shape validates. */
export interface SolidReport {
  readonly source: 'exact';
  readonly volume: number;
  /** Present only when a density option was supplied. */
  readonly mass?: number;
}

export interface ValidationOptions {
  /** Mass density; must be a finite number above 0. */
  readonly density?: number;
}

export interface ValidationReport {
  readonly ok: boolean;
  readonly issues: readonly BrepIssue[];
  /** Per shell; degenerate edges (poles, apexes) are not edges of the surface complex. */
  readonly shells: readonly ShellTopology[];
  readonly solid?: SolidReport;
}

const settled = new WeakMap<Shape, ValidationReport>();

/** A Shape whose top level and tables are all frozen is an immutable value, so its report cannot go stale. */
function isImmutable(shape: Shape): boolean {
  return (
    Object.isFrozen(shape) &&
    Object.isFrozen(shape.vertices) &&
    Object.isFrozen(shape.curves) &&
    Object.isFrozen(shape.surfaces) &&
    Object.isFrozen(shape.edges) &&
    Object.isFrozen(shape.coedges) &&
    Object.isFrozen(shape.loops) &&
    Object.isFrozen(shape.faces) &&
    Object.isFrozen(shape.shells)
  );
}

function validateShape(shape: Shape, options?: ValidationOptions): ValidationReport {
  const density = options?.density;
  if (
    density !== undefined &&
    !(typeof density === 'number' && Number.isFinite(density) && density > 0)
  ) {
    return {
      ok: false,
      issues: [{ code: 'brep-bad-argument', message: 'a finite density above 0', ids: {} }],
      shells: [],
    };
  }
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return { ok: false, issues: [guard], shells: [] };
  const res = rustBrepValidate(shape, options);
  if (!res.ok) {
    return {
      ok: false,
      issues: [{ code: 'brep-bad-argument', message: res.error.reason, ids: {} }],
      shells: [],
    };
  }
  return res.value as ValidationReport;
}

/**
 * Structural and geometric consistency of a Shape; never throws. An immutable Shape is validated once: the
 * assembler validates every Shape it builds, so a kernel result passed back in as an operand is not re-measured.
 */
export function validate(shape: Shape, options?: ValidationOptions): ValidationReport {
  try {
    if (options !== undefined || shape === null || typeof shape !== 'object' || !isImmutable(shape))
      return validateShape(shape, options);
    const known = settled.get(shape);
    if (known !== undefined) return known;
    const report = validateShape(shape, options);
    settled.set(shape, report);
    return report;
  } catch {
    return {
      ok: false,
      issues: [{ code: 'brep-bad-argument', message: 'a well-formed Shape value', ids: {} }],
      shells: [],
    };
  }
}
