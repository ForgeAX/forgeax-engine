import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustZonePinReport,
  rustQuadIntegerFlow,
  rustQuadRemesh,
} from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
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
