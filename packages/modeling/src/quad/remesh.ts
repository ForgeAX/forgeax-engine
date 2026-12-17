import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type KernelResult,
  type RustBrepDomainOutcome,
  type RustZonePinReport,
  rustBrepConstrainedFaceField,
  rustBrepFieldQuads,
  rustQuadIntegerFlow,
  rustQuadRemesh,
} from '@forgeax/modeling-kernel';
import type { TessellateOptions } from '../brep/tessellate';
import type { Shape } from '../brep/types';
import type { FeatureConstraintSet } from '../brep/validate';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { decodeSnapshot } from '../fxem';
import type { Tuple3 } from '../geom';
import { EditMesh, NONE } from '../mesh';
import {
  kernelErrorToModelingError,
  RustEditMeshStore,
  syncRustToTs,
  syncTsToRust,
} from '../mesh-store-rust';

export interface TriMesh {
  readonly positions: Float64Array;
  readonly triangles: Uint32Array;
}

export interface TriTopology {
  readonly vertexCount: number;
  readonly faceCount: number;
  readonly edgeCount: number;
  readonly twin: Int32Array;
  readonly edgeOf: Uint32Array;
  readonly edgeHalfedge: Uint32Array;
  readonly ringOffset: Uint32Array;
  readonly ring: Uint32Array;
  readonly boundary: Uint8Array;
  readonly closed: boolean;
  readonly chi: number;
}

export interface FeatureOptions {
  readonly creaseAngleDeg?: number;
  readonly sharpEdges?: readonly (readonly [number, number])[];
}

export type FieldSite = 'face' | 'vertex';

export interface CrossField {
  readonly site: FieldSite;
  readonly mesh: TriMesh;
  readonly normal: Float64Array;
  readonly direction: Float64Array;
  readonly fixed: Uint8Array;
  readonly singularities: readonly Singularity[];
}

export interface Singularity {
  readonly at: number;
  readonly index: number;
}

export interface CrossFieldReport {
  readonly splitTriangles: number;
  readonly splitMap?: Uint32Array;
  readonly featureEdges: number;
  readonly constrainedTriangles: number;
  readonly components: number;
  readonly solves: readonly {
    readonly kind: 'eigen' | 'dirichlet' | 'aligned';
    readonly triangles: number;
    readonly iterations: number;
    readonly residual: number;
  }[];
  readonly energy: number;
  readonly chi: number | null;
  readonly indexSum: number | null;
  readonly indexRounding: number;
  readonly featureAngleError: { readonly max: number; readonly samples: number };
  readonly zonePin?: RustZonePinReport;
}

export interface ConstrainedFieldOptions {
  readonly tessellate?: TessellateOptions;
  /** B-rep faces to mesh (default all). Mesh edges on the border of the selection are boundary features. */
  readonly faces?: readonly number[];
  /**
   * Half-width of the no-singularity zone, in median hard-loop segment lengths (default 2). A triangle
   * joins the zone when its centroid is that close to a hard loop and the loop reaches it without
   * crossing a feature edge; no singularity may lie that close, or on a vertex of a zone triangle. 0
   * turns the zone off (the M-QF5 falsifier).
   */
  readonly zoneWidth?: number;
  /** Largest disagreement, in degrees mod 90, between neighbouring zone pins (default 40, at most 45). */
  readonly maxPinJumpDegrees?: number;
}

export interface ConstrainedFieldReport {
  readonly cross: CrossFieldReport;
  /** Mesh edges (vertex pairs) taken from `align-tangent` constraints. */
  readonly alignedEdges: number;
  /** Segments of the loops that carry a hard constraint. */
  readonly hardSegments: number;
  /** Zone half-width in mesh units: `zoneWidth` times the median hard-loop segment length. */
  readonly zoneDistance: number;
  readonly zoneTriangles: number;
  /** Largest mod-90 disagreement between neighbouring pinned zone triangles, in degrees. */
  readonly maxPinJumpDegrees: number;
  /** Nonzero-index vertices of the solved field, and how many touch a zone triangle (always 0 on success). */
  readonly singularities: number;
  readonly singularitiesInZone: number;
}

export interface ConstrainedField {
  readonly field: CrossField;
  /** B-rep face of each triangle of `field.mesh`. */
  readonly faceOf: Uint32Array;
  /** 1 for triangles of the no-singularity zone, per triangle of `field.mesh`. */
  readonly zone: Uint8Array;
  /** Mesh-vertex pairs (ids of `field.mesh`) of the aligned feature edges and of the hard-loop segments. */
  readonly aligned: readonly (readonly [number, number])[];
  readonly hardLoops: readonly (readonly [number, number])[];
  readonly constraints: FeatureConstraintSet;
  readonly report: ConstrainedFieldReport;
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
 * The smoothest cross field on the selected faces of `shape` that is aligned to every `align-tangent`
 * constraint edge and has no singularity within `zoneWidth` median segment lengths of a hard loop.
 */
export function constrainedFaceField(
  shape: Shape,
  options: ConstrainedFieldOptions = {},
): Result<ConstrainedField, ModelingError> {
  return unwrapBrep(rustBrepConstrainedFaceField(shape, options));
}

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

function __field_quads_unwrapBrep<T>(
  res: KernelResult<RustBrepDomainOutcome<T>>,
): Result<T, ModelingError> {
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
  const raw = __field_quads_unwrapBrep(rustBrepFieldQuads(shape, face, options));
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

export interface PositionField {
  readonly orientation: CrossField;
  readonly scale: number;
  readonly origin: Float64Array;
  readonly vertexSource: Uint32Array;
}

export type QuarterTurn = 0 | 1 | 2 | 3;

export interface PositionMatch {
  readonly pi: [number, number, number];
  readonly pj: [number, number, number];
  readonly error: number;
  readonly offset: readonly [number, number];
}

export interface IntegerEdgeOffset {
  readonly vertices: readonly [number, number];
  readonly offset: readonly [number, number];
}

export interface IntegerFlowOptions {
  /** Skip the flow adjustment, for the falsifier test. */
  readonly flowDisabled?: boolean;
  /** Maximum absolute corrected edge offset. Default max(8, largest input offset). */
  readonly maxCapacity?: number;
  /** Maximum phases for the underlying min-cost flow. */
  readonly maxPhases?: number;
}

export interface IntegerFlowReport {
  readonly faces: number;
  readonly edges: number;
  readonly boundaryEdges: number;
  readonly initialSingularities: number;
  readonly finalSingularities: number;
  readonly initialChargeL1: number;
  readonly finalChargeL1: number;
  readonly changedEdges: number;
  readonly changeL1: number;
  readonly capacity: number;
  readonly flowDisabled: boolean;
}

export interface IntegerFlowResult {
  readonly offsets: readonly IntegerEdgeOffset[];
  readonly report: IntegerFlowReport;
}

/** Minimum-L1 offset correction; invalid or bounded-infeasible fields return a structured error. */
export function solveIntegerOffsets(
  field: PositionField,
  options: IntegerFlowOptions = {},
): Result<IntegerFlowResult, ModelingError> {
  const res = rustQuadIntegerFlow(field, options);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}

export interface FeatureConstraint {
  readonly id: string;
  readonly polyline: readonly Tuple3[];
  readonly tolerance: number;
}

export interface FeatureDeviation {
  readonly max: number;
  readonly byConstraint: Readonly<Record<string, number>>;
  readonly unresolved: readonly string[];
}

export interface QuadQuality {
  readonly quadRatio: number;
  readonly scaledJacobian: { readonly min: number; readonly mean: number };
  readonly interiorNon4Valence: number;
  readonly boundaryEdges: number;
  readonly nonQuadFaces: number;
}

export interface QuadRemeshOptions {
  readonly constraints?: readonly FeatureConstraint[];
  /** Dihedral angle in degrees above which an input edge is a sharp feature (default 30). */
  readonly sharpDegrees?: number;
  /** Largest angle in degrees between the two triangle normals of a pair (default 15). */
  readonly maxAngle?: number;
  /** Largest pair planarity over the longer diagonal (default 0.02). */
  readonly maxPlanarity?: number;
}

export interface QuadFaceProvenance {
  /** Output face id after compaction. */
  readonly face: number;
  /** Input face ids this output face came from: two for a quad pair, one otherwise. */
  readonly sources: readonly number[];
  /**
   * quad: a selected triangle pair merged into one quad. residual: a selected triangle no partner paired.
   * passthrough: a selected non-triangle carried unchanged, never a triangle left over.
   */
  readonly kind: 'quad' | 'residual' | 'passthrough';
}

export interface QuadRemeshReport {
  readonly quality: QuadQuality;
  readonly featureDeviation: {
    readonly max: number;
    readonly byConstraint: Readonly<Record<string, number>>;
  };
  readonly unresolvedFeatures: readonly string[];
  /** Selected triangles left unpaired: no partner passed the pairing gates. Input quads and n-gons are not counted. */
  readonly residualTriangles: number;
  readonly scope: 'selected-faces';
  readonly measuredFaces: number;
}

export interface QuadRemeshResult {
  readonly mesh: EditMesh;
  readonly provenance: readonly QuadFaceProvenance[];
  readonly report: QuadRemeshReport;
}

/**
 * Mirror the pruned & canonical name tables that Rust `compact_edit_mesh` produced on `outStore`
 * from `input`'s live faces (quad pairing only merges faces with identical attributes, so the live
 * name sets are preserved identically across pairing).
 */
function registerCompactedNames(input: EditMesh, outStore: RustEditMeshStore): void {
  const usedLabels = new Uint8Array(input.labelNames.length);
  const usedRoles = new Uint8Array(input.roleNames.length);
  const usedMaterials = new Uint8Array(input.materialNames.length);
  const usedTagWords = new Uint32Array(Math.ceil(input.tagNames.length / 32));
  const tw = input.tagWords;
  for (const f of input.faces()) {
    const lbl = input.fLabel[f] as number;
    if (lbl >= 0 && lbl < usedLabels.length) usedLabels[lbl] = 1;
    const rol = input.fRole[f] as number;
    if (rol >= 0 && rol < usedRoles.length) usedRoles[rol] = 1;
    const mat = input.fMaterial[f] as number;
    if (mat >= 0 && mat < usedMaterials.length) usedMaterials[mat] = 1;
    const base = f * tw;
    const copyWords = Math.min(tw, usedTagWords.length);
    for (let w = 0; w < copyWords; w++) {
      usedTagWords[w] = (usedTagWords[w] as number) | (input.fTags[base + w] as number);
    }
  }
  const tags: string[] = [];
  for (let t = 0; t < input.tagNames.length; t++) {
    if (((usedTagWords[t >>> 5] as number) & (1 << (t & 31))) !== 0) {
      tags.push(input.tagNames[t] as string);
    }
  }
  tags.sort();
  const labels: string[] = [];
  for (let i = 1; i < input.labelNames.length; i++) {
    if (usedLabels[i] === 1) labels.push(input.labelNames[i] as string);
  }
  const roles: string[] = [];
  for (let i = 1; i < input.roleNames.length; i++) {
    if (usedRoles[i] === 1) roles.push(input.roleNames[i] as string);
  }
  const materials: string[] = [];
  for (let i = 1; i < input.materialNames.length; i++) {
    if (usedMaterials[i] === 1) materials.push(input.materialNames[i] as string);
  }
  outStore.registerRustNames({ tags, labels, roles, materials });
}

/**
 * Pair selected triangles into quads across non-protected edges, then verify each constraint against the output.
 * A constraint the output cannot hold within its tolerance returns model-partial with the constraint ids.
 * Delegates the pairing, rewrite, compaction, quality, and certified feature deviation pass to Rust/WASM.
 */
export function quadRemesh(
  input: EditMesh,
  faces: readonly number[],
  options: QuadRemeshOptions = {},
): Result<QuadRemeshResult, ModelingError> {
  const tsFaces = input.faces();
  const faceMap = new Array<number>(input.faceHighWater).fill(NONE);
  const synced = syncTsToRust(input, { domain: 'face', ids: faceMap });
  if (!synced.ok) return synced;
  const store = synced.value;
  try {
    const rustFaces: number[] = [];
    for (const f of faces) {
      if (!input.isFaceAlive(f)) continue;
      const rf = faceMap[f];
      if (rf !== undefined && rf !== NONE) rustFaces.push(rf);
    }
    const res = rustQuadRemesh(store.rustMesh, rustFaces, options);
    if (!res.ok) return err(kernelErrorToModelingError(res.error));
    if (!res.value.ok) {
      const e = res.value.error;
      let detail = e.detail;
      if (typeof e.detail.vertex === 'number') {
        const tsVertex = input.vertices()[e.detail.vertex] ?? e.detail.vertex;
        const axis = typeof e.detail.axis === 'number' ? e.detail.axis : undefined;
        detail = {
          ...e.detail,
          vertex: tsVertex,
          ...(axis !== undefined && e.detail.coordinate === null
            ? { coordinate: input.position(tsVertex)[axis] }
            : {}),
        };
      }
      return err(
        modelingError(e.code as ModelingErrorCode, e.expected, detail, e.hint ?? undefined),
      );
    }
    const { mesh: outRustMesh, provenance: rawProvenance, report } = res.value.value;
    const outStore = new RustEditMeshStore(outRustMesh);
    try {
      registerCompactedNames(input, outStore);
      const outMesh = new EditMesh();
      const projected = syncRustToTs(outStore, outMesh);
      if (!projected.ok) return projected;
      const provenance: QuadFaceProvenance[] = rawProvenance.map((entry) => ({
        face: entry.face,
        sources: entry.sources.map((rf) => tsFaces[rf] ?? rf),
        kind: entry.kind,
      }));
      return ok({ mesh: outMesh, provenance, report });
    } finally {
      outStore.dispose();
    }
  } finally {
    store.dispose();
  }
}
