import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  rustBrepQuadrangulate,
  rustBrepQuadrangulateToMesh,
  rustBrepRelaxOwned,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { decodeSnapshot } from '../fxem';
import type { EditMesh } from '../mesh';
import {
  adoptRustMesh,
  kernelErrorToModelingError,
  type RustEditMeshStore,
} from '../mesh-store-rust';
import { structureError } from './structure';
import { brepFail, type Shape } from './types';
import { cross3, dot3, len3, type P3, scale3, sub3, unit3 } from './vec';

/** Scaled Jacobian of one quad: min over corners of dot(cross(a, b), N) with unit edges and N from the diagonals. */
export function scaledJacobian(p: readonly P3[]): number {
  const n = cross3(sub3(p[2] as P3, p[0] as P3), sub3(p[3] as P3, p[1] as P3));
  const length = len3(n);
  if (length === 0) return 0;
  const normal = scale3(n, 1 / length);
  let min = Infinity;
  for (let i = 0; i < 4; i++) {
    const here = p[i] as P3;
    const d1 = sub3(p[(i + 1) % 4] as P3, here);
    const d2 = sub3(p[(i + 3) % 4] as P3, here);
    if (len3(d1) === 0 || len3(d2) === 0) return 0;
    min = Math.min(min, dot3(cross3(unit3(d1), unit3(d2)), normal));
  }
  return min;
}

export type QuadSource = 'analytic' | 'boolean' | 'cut' | 'trim' | 'merge';

export interface QuadOptions {
  /** Target quad edge length, in metres. */
  readonly size: number;
  /** Edges whose adjacent face normals differ by more than this, in radians, are `EDGE_SHARP` (default pi / 6). */
  readonly crease?: number;
  /** Provenance of the Shape (default `analytic`); every other value is unsupported until E1c. */
  readonly source?: QuadSource;
  /**
   * Planar faces with holes: `blossom` (default) pairs the trim triangulation into quads; `reject`
   * keeps the earlier behaviour of failing those faces with `trimmed-loop`. `blossom-penalty` is an
   * opt-in best effort: folded quads are split where possible and the rest kept, with per-face
   * `faceQuality` in the result instead of a failure. `quad-dominant` is opt-in too: it pairs as many
   * convex triangles as possible and emits the leftover triangles as triangles, never a fold.
   */
  readonly trimmed?: 'blossom' | 'blossom-penalty' | 'quad-dominant' | 'blossom-row' | 'reject';
  /**
   * Opt-in: trimmed faces on a developable quadric (a holed or non-rectangular cylinder face) are meshed in the
   * developed plane with boundary rows, so hole loops get rings and rows follow the iso lines. Other quadrics fail
   * closed with an `iso-*` reason. Off by default.
   */
  readonly isoQuadric?: boolean;
  /**
   * Opt-in, trimmed faces only: when a face has no perfect matching, split each triangle into three
   * quads (Blossom-Quad fallback). Every shared edge of a trimmed planar face gets an even sample count,
   * so the split conforms to neighbours by edge id. Faces that fail the split keep a named reason.
   */
  readonly fallback?: 'split-3';
  /**
   * Opt-in, `trimmed: 'quad-dominant'` only: a pair whose scaled Jacobian is below 0.3 stays two triangles.
   * Trades sliver quads (rim fans on dense-sampled flange caps) for extra triangles. Off by default.
   */
  readonly dominantSjFloor?: boolean;
}

/**
 * Quality of one trimmed planar face under `blossom-penalty` or `quad-dominant`. `minSj` is over the
 * quads only (0 when there are none); `triangles` counts leftover triangles (quad-dominant only).
 */
export interface FaceQuality {
  readonly face: number;
  readonly minSj: number;
  readonly foldedPairs: number;
  readonly unresolved: number;
  readonly quads: number;
  readonly triangles: number;
  /** Row-front mode only: rings kept as boundary (thin web), and whether the interior fell back to quad-dominant. */
  readonly rowSkipped: number;
  readonly fallback: boolean;
  /** Row-front mode only: quads from the boundary row (the first `rowQuads` quads of the face). */
  readonly rowQuads: number;
  /** True when the split-3 fallback produced this face's interior quads (strict matching had no perfect matching). */
  readonly split3: boolean;
}

export interface QuadReport {
  readonly faces: number;
  readonly quads: number;
  /** Triangle faces (quad-dominant leftovers); their scaled Jacobian is not in `scaledJacobian`. */
  readonly triangles: number;
  readonly degenerate: number;
  readonly scaledJacobian: { readonly min: number; readonly mean: number };
  readonly openEdges: number;
  readonly nonManifoldEdges: number;
  readonly singularities: number;
}

export interface QuadResult {
  readonly mesh: EditMesh;
  /** Mesh face ids emitted by each source B-rep face, in face order (inclusive-exclusive ranges). */
  readonly faceRanges: readonly (readonly [number, number])[];
  readonly report: QuadReport;
  /** Per trimmed face, only in `blossom-penalty` and `quad-dominant` modes; empty otherwise. */
  readonly faceQuality: readonly FaceQuality[];
  /** Curved-edge count multiplier that produced this layout: 1, or the split-3 retry density. */
  readonly curvedDensity: number;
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

export interface QuadStoreResult {
  readonly store: RustEditMeshStore;
  /** Mesh face ids emitted by each source B-rep face, in face order (inclusive-exclusive ranges). */
  readonly faceRanges: readonly (readonly [number, number])[];
  readonly report: QuadReport;
  /** Per trimmed face, only in `blossom-penalty` and `quad-dominant` modes; empty otherwise. */
  readonly faceQuality: readonly FaceQuality[];
  /** Curved-edge count multiplier that produced this layout: 1, or the split-3 retry density. */
  readonly curvedDensity: number;
}

function validateQuadInputs(shape: Shape, options: QuadOptions): Result<void, ModelingError> {
  const { size } = options;
  const crease = options.crease ?? Math.PI / 6;
  if (!Number.isFinite(size) || size <= 0) {
    return brepFail('brep-bad-argument', 'size is a finite number greater than 0', { size });
  }
  if (!Number.isFinite(crease) || crease < 0 || crease > Math.PI) {
    return brepFail('brep-bad-argument', 'crease in [0, pi]', { crease });
  }
  const source = options.source ?? 'analytic';
  if (source !== 'analytic' && source !== 'boolean') {
    return brepFail(
      'brep-quad-unsupported-source',
      'an analytic or boolean Shape (cuts, trims and merges are not wired yet)',
      { source },
    );
  }
  const broken = structureError(shape);
  if (broken !== undefined) return err(broken);
  return ok(undefined);
}

/** Quadrangulates an exact B-rep `Shape` directly into a live `RustEditMeshStore` (zero FXEM round-trip). */
export function quadrangulateToRustStore(
  shape: Shape,
  options: QuadOptions,
): Result<QuadStoreResult, ModelingError> {
  const valid = validateQuadInputs(shape, options);
  if (!valid.ok) return valid;
  const raw = unwrapBrep(rustBrepQuadrangulateToMesh(shape, options));
  if (!raw.ok) return raw;
  return ok({
    store: adoptRustMesh(raw.value.mesh, raw.value.names),
    faceRanges: raw.value.faceRanges,
    report: raw.value.report,
    faceQuality: raw.value.faceQuality,
    curvedDensity: raw.value.curvedDensity,
  });
}

/** Quadrangulates an exact B-rep `Shape` into an `EditMesh`, delegated to the Rust/WASM kernel. */
export function quadrangulate(
  shape: Shape,
  options: QuadOptions,
): Result<QuadResult, ModelingError> {
  const valid = validateQuadInputs(shape, options);
  if (!valid.ok) return valid;
  const raw = unwrapBrep(rustBrepQuadrangulate(shape, options));
  if (!raw.ok) return raw;
  const mesh = decodeSnapshot(raw.value.fxem);
  if (!mesh.ok) return mesh;
  return ok({
    mesh: mesh.value,
    faceRanges: raw.value.faceRanges,
    report: raw.value.report,
    faceQuality: raw.value.faceQuality,
    curvedDensity: raw.value.curvedDensity,
  });
}

/** @internal Direct Rust-handle companion attached for bundle-isolated `deliverAsset`. */
(
  quadrangulate as typeof quadrangulate & {
    toRustStore?: typeof quadrangulateToRustStore;
  }
).toRustStore = quadrangulateToRustStore;

/** Fail-closed Laplacian relaxation of interior vertices owned by a single source face, delegated to Rust/WASM. */
export function relaxOwned(
  quads: readonly (readonly [number, number, number, number])[],
  owned: readonly number[],
  position: (id: number) => P3,
): Map<number, P3> {
  if (quads.length === 0 || owned.length === 0) return new Map();
  const res = rustBrepRelaxOwned(quads, owned, position);
  return res.ok ? res.value : new Map();
}
