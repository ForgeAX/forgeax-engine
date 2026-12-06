// M-QF5b: the constrained cross field drives a loop-aligned quad network on one trimmed NURBS (or
// plane) face. Delegates constrained cross-field solving, boundary row-front peeling, CDT interior
// triangulation, field-aligned matching, and FXEM mesh assembly to the Rust/WASM kernel.

import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepFieldQuads,
} from '@forgeax/modeling-kernel';
import type { Shape } from '../brep/types';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { decodeSnapshot } from '../fxem';
import type { EditMesh } from '../mesh';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type {
  ConstrainedField,
  ConstrainedFieldOptions,
  ConstrainedFieldReport,
} from './constrained-field';

export interface FieldQuadsOptions {
  /** Passed to `constrainedFaceField` (`faces` is set to the chosen face). */
  readonly field?: Omit<ConstrainedFieldOptions, 'faces'>;
  /** Target boundary sample spacing in model units (default: the median trim-edge length). */
  readonly spacing?: number;
  /** Cap on the interior triangle edge length (default 1.5 times the boundary spacing; `Infinity` leaves the trimmer's coarse default). */
  readonly interiorSpacing?: number;
  /** Boundary quad layers peeled from every loop (default 2, at least 1). */
  readonly rows?: number;
  /** Weight of the field misalignment in the interior pair cost (default 1; 0 is the unguided baseline). */
  readonly alignmentWeight?: number;
  /** `fallback: 'triangles'` also takes over when the strict interior has a quad below this scaled Jacobian (default 0.3). */
  readonly sjFloor?: number;
  /** Cap on triangles entering the interior matching (default 1500). */
  readonly maxTriangles?: number;
  /**
   * What happens when the interior has no perfect matching (default `fail`: `model-partial`,
   * `quad-no-perfect-matching`). `triangles` keeps a maximum-cardinality set of pairs above the
   * scaled-Jacobian floor and leaves the rest as triangles (quad-dominant); `split-3` is the exact
   * mesher's all-quad fallback (every triangle into three quads).
   */
  readonly fallback?: 'triangles' | 'split-3';
}

export interface AlignmentStats {
  readonly edges: number;
  readonly mean: number;
  readonly p95: number;
  readonly max: number;
}

export interface FieldQuadsReport {
  readonly quads: number;
  readonly triangles: number;
  readonly rowQuads: number;
  readonly interiorQuads: number;
  readonly rowsPeeled: number;
  /** The interior used the quad-dominant fallback (leftover triangles). */
  readonly dominantFallback: boolean;
  readonly boundarySamples: number;
  readonly minSj: number;
  readonly meanSj: number;
  /** Interior mesh vertices whose valence (edges) is not 4. */
  readonly irregularVertices: number;
  /** Field misalignment of the network's edges, in degrees mod 90 (0 = along a field axis). */
  readonly alignment: {
    readonly all: AlignmentStats;
    readonly rows: AlignmentStats;
    /** Boundary-row edges lying on the trim loop, and the rungs across the first row. */
    readonly loopEdges: AlignmentStats;
    readonly rungs: AlignmentStats;
    readonly interior: AlignmentStats;
  };
  readonly field: ConstrainedFieldReport;
}

export interface FieldQuadsResult {
  readonly mesh: EditMesh;
  readonly field: ConstrainedField;
  readonly report: FieldQuadsReport;
  /** The first `rowQuadCount` mesh faces (in `mesh.faces()` order) are boundary-row quads. */
  readonly rowQuadCount: number;
}

function unwrapBrep<T>(res: KernelResult<RustBrepDomainOutcome<T>>): Result<T, ModelingError> {
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}

/**
 * A quad network of one trimmed face of `shape`, guided by its constrained cross field,
 * delegated to the Rust/WASM kernel.
 */
export function fieldQuads(
  shape: Shape,
  face: number,
  options: FieldQuadsOptions = {},
): Result<FieldQuadsResult, ModelingError> {
  const raw = unwrapBrep(rustBrepFieldQuads(shape, face, options));
  if (!raw.ok) return raw;
  const mesh = decodeSnapshot(raw.value.fxem);
  if (!mesh.ok) return mesh;
  return ok({
    mesh: mesh.value,
    field: raw.value.field,
    report: raw.value.report,
    rowQuadCount: raw.value.rowQuadCount,
  });
}
