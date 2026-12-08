import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepLoft,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { ToleranceOptions } from './tolerance';
import { deepFreeze, type Frame, type Shape } from './types';
import type { P2 } from './vec';

export interface LoftSection {
  /** Closed polygonal outline in the frame's xy plane; any vertex count. */
  readonly profile: readonly P2[];
  /** Through holes; every section must have the same number of holes, matched by position in the list. */
  readonly holes?: readonly (readonly P2[])[];
  /** Placement; z must point along the loft direction (towards the next section). */
  readonly frame: Frame;
}

export interface LoftOptions extends ToleranceOptions {
  /** Two or more sections in order along the loft. */
  readonly sections: readonly LoftSection[];
  /** `ruled`: straight rails between consecutive sections; `smooth` (default): one NURBS rail through all. */
  readonly mode?: 'ruled' | 'smooth';
  /** Vertices per ring after resampling by arc length (default: the largest ring size, at least 3). */
  readonly samples?: number;
  readonly label?: string;
  readonly role?: string;
}

const MAX_SAMPLES = 256;

function bad(expected: string, detail: Record<string, unknown> = {}): Result<never, ModelingError> {
  return err(
    modelingError('model-invalid-argument', expected, { brep: 'brep-bad-argument', ...detail }),
  );
}

function validateLoftInput(options: LoftOptions): Result<void, ModelingError> {
  const { sections } = options;
  if (!Array.isArray(sections) || sections.length < 2) {
    return bad('at least two loft sections', { reason: 'too-few-sections' });
  }
  const mode = options.mode ?? 'smooth';
  if (mode !== 'ruled' && mode !== 'smooth') return bad('mode ruled or smooth', { mode });
  for (let si = 0; si < sections.length; si++) {
    const section = sections[si] as LoftSection | undefined;
    if (section === undefined || !Array.isArray(section.profile)) {
      return bad('a non-degenerate polygonal profile with at least 3 finite points', {
        section: si,
      });
    }
    if (section.holes !== undefined && !Array.isArray(section.holes)) {
      return bad('holes that are non-degenerate polygonal rings', { section: si });
    }
    if (section.frame === undefined) {
      return bad('an orthonormal right-handed section frame', {
        reason: 'missing-frame',
        section: si,
      });
    }
  }
  if (
    options.samples !== undefined &&
    (!Number.isInteger(options.samples) || options.samples < 3 || options.samples > MAX_SAMPLES)
  ) {
    return bad(`an integer sample count from 3 through ${MAX_SAMPLES}`, {
      samples: options.samples,
    });
  }
  return ok(undefined);
}

function unwrapShape(
  res: KernelResult<RustBrepDomainOutcome<Shape>>,
): Result<Shape, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(deepFreeze(res.value.value));
}

/** Lofts planar polygonal sections (optionally with holes and different vertex counts) into one solid. */
export function loft(options: LoftOptions): Result<Shape, ModelingError> {
  const checked = validateLoftInput(options);
  if (!checked.ok) return checked;
  return unwrapShape(rustBrepLoft(options));
}
