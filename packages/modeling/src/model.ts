import { AssetGuid, isValidPackSourceKey, type PackageId } from '@forgeax/engine-pack/guid';
import { err, type MaterialAsset, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import type { RustEditMesh } from '@forgeax/modeling-kernel/poly';
import { replaceAll } from './arrays';
import { type BevelOptions, bevelOnRustStore, resolveWidthsOnRustStore } from './bevel';
import type { BooleanOptions } from './boolean';
import {
  authorSite,
  type CaptureOptions,
  MAX_CHECKPOINTS,
  MAX_STEP_BYTES,
  registerCapturedSession,
} from './capture';
import type {
  BooleanOperation,
  ComputeBackend,
  ComputeOptions,
  ComputePolicy,
} from './compute/job';
import type { FlowGuide } from './compute/line-field';
import type { Contour, ResolvedDrawing } from './drawing';
import { type ModelingError, modelingError } from './errors';
import {
  type ExportOptions,
  type ExportReport,
  type ExportSidecar,
  MIRROR_SUFFIX,
  type NormalMode,
} from './finish';
import { notePoisonedSnapshot } from './fxem';
import { type Axis, axisIndex, newell, normalize, type SignedAxis, type Tuple3 } from './geom';
import { type Generations, invariantChecksEnabled } from './invariants';
import { type PatchLayoutSpec, resolveLayout } from './layout';
import {
  type CornerChannelName,
  EditMesh,
  FACE_FLOAT,
  FACE_ROLE_MASK,
  FACE_ROLE_SHIFT,
  NONE,
  PART_ROLES,
} from './mesh';
import {
  type MeshQualityLimits,
  type MeshQualityReport,
  meshQuality,
  resolveFlowGuides,
} from './mesh-quality';
import type {
  EditMeshStore,
  MeshSnapshotToken,
  ModelSnapshot,
  SnapshotReadOptions,
} from './mesh-store-rust';
import {
  createEditMeshStore,
  kernelErrorToModelingError,
  projectMutableMeshFromStore,
  projectStoreSnapshot,
  RustEditMeshStore,
  resolveAuthorSelector,
  syncTsToRust,
} from './mesh-store-rust';
import {
  type AffineMatrix,
  type AttributeChanges,
  applyModelAttributes,
  type CutPlaneOptions,
  type EdgeAttributeChanges,
  type FaceAttributeChanges,
  parseAffineMatrix,
  summarizeFailureOutputSegments,
  type TransformOptions,
} from './model-attributes';
import {
  type Checkpoint,
  decodeOperand,
  type FinishOptions,
  InvariantError,
  internalError,
  type JournalEntry,
  type ModelDiagnostics,
  type ModelInspection,
  type ModelOptions,
  type OpReport,
  type OpStatus,
  PRODUCING_OPS,
  poisonedOperand,
  type SmoothOperation,
  type StepSnapshot,
} from './model-helpers';
import type {
  BendOptions,
  CageOptions,
  CurveDeformOptions,
  HoleCutOptions,
  KnifeOptions,
  LatticeOptions,
  LayerOptions,
  SmoothOptions,
  TaperOptions,
  TwistOptions,
} from './model-op-types';
import {
  type ArapOptions,
  describeHandles,
  describePins,
  type ImplicitSmoothOptions,
} from './model-op-types';
import {
  debugValidateStore,
  generationsOfStore,
  type RustPeerMesh,
  resolveRustFaces,
  rustAppend,
  rustBox,
  rustCone,
  rustCylinder,
  rustExtrude,
  rustFillHoles,
  rustInset,
  rustOffset,
  rustPlane,
  rustRevolve,
  rustSphere,
  rustTorus,
} from './model-rust';
import {
  emitRustTube,
  rustApplyDraft,
  rustArap,
  rustBend,
  rustBridge,
  rustCleanupPlanar,
  rustCleanupQuads,
  rustCleanupSlivers,
  rustCurveDeform,
  rustDisconnect,
  rustDissolve,
  rustDuplicate,
  rustExtrudePolygon,
  rustImplicitSmooth,
  rustLattice,
  rustLift,
  rustLoopCut,
  rustOrient,
  rustPlaneCut,
  rustPolygon,
  rustResolveTJunctions,
  rustShrinkwrap,
  rustSmooth,
  rustSoftTransform,
  rustSpherize,
  rustSplit,
  rustTaper,
  rustTransform,
  rustTriangulate,
  rustTwist,
  rustWeld,
  triangulateEditMeshFaces,
  triangulateRustStoreFaces,
} from './model-rust-ext';
import {
  cleanupTilingOnRustStore,
  createModelVoxelOps,
  decodeOperandToRustStore,
  executeModelBoolean,
  liveFaceIds,
  remeshOnRustStore,
  simplifyOnRustStore,
} from './model-rust-jobs';
import {
  canValidateCoreOptionsInRust,
  encodeRustStoreFxem,
  runHybridRustValidate,
  rustStoreAuditVisibility,
  rustStoreExportMesh,
  rustStoreMeshQuality,
  rustStoreSeamVisibility,
} from './model-rust-queries';
import { createModelUvOps } from './model-uv-ops';
import {
  type DeclaredLayout,
  runValidationChecks,
  type ValidationInputs,
} from './model-validation';
import type { ApplyDraftOptions } from './shell';

export type {
  AffineMatrix,
  AttributeChanges,
  CutPlaneKeepBoth,
  CutPlaneKeepSide,
  CutPlaneOptions,
  EdgeAttributeChanges,
  FaceAttributeChanges,
  TransformOptions,
} from './model-attributes';
export {
  type Checkpoint,
  type FinishOptions,
  InvariantError,
  type JournalEntry,
  type ModelDiagnostics,
  type ModelInspection,
  type ModelOptions,
  type OpReport,
  type OpStatus,
  type SmoothOperation,
  type StepSnapshot,
} from './model-helpers';

import type {
  PathExtrudeOptions,
  RemeshOptions,
  SimplifyOptions,
  SpherizeOptions,
  TilingOptions,
  WeightedTransform,
} from './model-op-types';
import {
  rustCage,
  rustHole,
  rustKnife,
  rustLayer,
  rustPathExtrude,
  rustSnapToLimit,
  rustSubdivisionLimit,
  rustWeldEdgeSequence,
} from './model-rust-ops';
import {
  poisonedReport,
  STRICT_QUALITY_CODES,
  type ValidateOptions,
  type ValidationCounts,
  type ValidationReport,
} from './model-validation';
import { checkCurve, type NurbsSurface } from './nurbs';
import type {
  Attribution,
  OpDiagnostic,
  RegionMode,
  RepairReport,
  RepairSink,
  RoleCounts,
} from './ops';
import type { QuadOptions } from './planar';
import type {
  BoxOptions,
  ConeOptions,
  CylinderOptions,
  ExtrudePolygonOptions,
  PlaneOptions,
  PolygonOptions,
  RevolveOptions,
  SphereOptions,
  TorusOptions,
} from './primitives';
import type { SeamVisibilityOptions, SeamVisibilityReport } from './seam-visibility';
import {
  type Domain,
  type EdgeSelector,
  extractSelectorTargets,
  type FaceSelector,
  recordSelectors,
  type SelectionCandidateDiagnostic,
  Selector,
  type SelectorLog,
  sel,
  type VertSelector,
} from './selectors';
import type { ShrinkwrapOptions } from './shell';
import { type ShellFlange, type ShellOptions, shellOnRustStore } from './shell';
import type { VisibilityAudit, VisibilityOptions } from './shut-lines';
import type { LimitOptions, LimitSurface } from './subd-limit';
import { type SubdivideOptions, subdivide, subdivideOnRustStore } from './subdivide';
import {
  runSurfaceOnRustStore,
  type SurfaceOptions,
  type SurfacePatch,
  summarizeSurfaceOptions,
} from './surface';
import {
  type FeatureLine,
  inflectionRanges,
  type NamedSurface,
  type SurfaceSeam,
} from './surface-analysis';
import { type LoftOptions, prepareLoft, prepareSweep, type SweepOptions } from './sweep';
import {
  type ParametricSurfaceFn,
  runTessellateOnRustStore,
  type TessellateOptions,
} from './tessellate';
import type { UvContext } from './uv';
import type { ProcessContext } from './voxel';

/** A shell flange; `at` limits it to the open boundary edges of those faces (default all). */
type SelectedFlange = ShellFlange & { readonly at?: FaceSelector };

export interface MaterialFinishOptions extends FinishOptions {
  readonly packageId: PackageId;
  /** An authored material or an existing Pack source key per used slot, as in rig.finish. */
  readonly materials: Readonly<Record<string, MaterialAsset | string>>;
}

interface Placement {
  readonly label?: string;
  readonly tag?: string;
  readonly material?: string;
}

/**
 * Mutable modeling session that owns one editable mesh. The first failing
 * operation poisons the session: later operations are skipped and finish()
 * returns that first cause, so authors never stack geometry on a broken state.
 */
export type { ModelSnapshot, SnapshotReadOptions } from './mesh-store-rust';

/** Version- and session-bound resolved selection token rejecting cross-model or stale writes. */
export interface ModelBoundSelection<D extends Domain = Domain> {
  readonly kind: 'bound-selection';
  readonly modelId: number;
  readonly version: number;
  readonly domain: D;
  readonly ids: readonly number[];
  readonly description: string;
}

/** @internal Module-private bridge used by extracted authoring recipes in `./recipes`. */
export const INTERNAL_MODEL_KERNEL = Symbol('ModelKernel');

/** @internal */
export interface InternalModelKernelHost {
  readonly tolerance: number;
  readonly faceBudget: number;
  readonly workBudget: number | undefined;
  readonly contours: Contour[];
  readonly drawings: ResolvedDrawing[];
  peerRustOperand(other: Model): RustPeerMesh;
  adoptPeerSurfaces(part: Model, transformPoint?: (p: Tuple3) => Tuple3): void;
  runRust(
    op: string,
    args: unknown,
    placement: Placement,
    body: (
      store: RustEditMeshStore,
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
      repair: RepairSink,
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
  runRustSelected(
    op: string,
    selector: Selector<'face' | 'edge'>,
    args: object,
    body: (
      store: RustEditMeshStore,
      ids: number[],
      diagnostics: OpDiagnostic[],
      attribution: Attribution,
      repair: RepairSink,
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport;
  runMeta(
    op: string,
    args: unknown,
    placement: Placement,
    body: (diagnostics: OpDiagnostic[]) => Result<RoleCounts, ModelingError>,
  ): OpReport;
}

export class Model {
  private static nextModelId = 1;
  readonly modelId = Model.nextModelId++;
  readonly tolerance: number;
  private readonly signal: ModelOptions['signal'];
  private readonly faceBudget: number;
  private readonly workBudget: number | undefined;
  private readonly compute: ComputePolicy;
  private readonly native: ComputeBackend | undefined;
  private readonly rollbackOnInternal: boolean | undefined;
  private rustStore: RustEditMeshStore | undefined;
  private readonly heldRustSnapshots = new Map<RustEditMeshStore, number>();
  private rustMutationEpoch = 0;
  /** Strictly monotonic version allocator; never rewound by `restoreState`, so rolled-back branch versions are never reused. */
  private nextVersionId = 0;
  private failure: ModelingError | undefined;
  private readonly entries: JournalEntry[] = [];
  private readonly capture: CaptureOptions | undefined;
  private readonly checkpoints: Checkpoint[] = [];
  private readonly steps: StepSnapshot[] = [];
  private stepBytes = 0;
  private readonly drawings: ResolvedDrawing[] = [];
  private readonly contours: Contour[] = [];
  private readonly surfaces: NamedSurface[] = [];

  private readonly featureLines: FeatureLine[] = [];
  /** Operation index that declared each surface and feature line, for located reports. */
  private readonly qualitySources = new Map<string, number>();
  /** Declared patch layouts, with their matched patches once `surface({ layout })` built them. */
  private readonly layouts: DeclaredLayout[] = [];
  private provenance: ModelDiagnostics['provenance'];
  private output: string | undefined;
  private exportedNormals: NormalMode | undefined;
  private selectorLog: SelectorLog | undefined;
  private generations: Generations | undefined;
  private storeReplaceEpoch = 0;

  constructor(options: ModelOptions = {}) {
    this.tolerance = options.tolerance ?? 1e-5;
    this.signal = options.signal;
    this.faceBudget = options.budget?.faces ?? Infinity;
    this.workBudget = options.budget?.work;
    this.compute = options.compute ?? 'auto';
    this.native = options.native;
    this.rollbackOnInternal = options.rollbackOnInternal;
    this.capture = registerCapturedSession(this);
  }

  private get captured(): boolean {
    return this.capture !== undefined;
  }

  /**
   * Name an intermediate state for inspection tools. A no-op in ordinary builds;
   * inside a capture the first MAX_CHECKPOINTS checkpoints keep an FXEM snapshot.
   */
  checkpoint(name: string): void {
    if (!this.captured || this.checkpoints.length >= MAX_CHECKPOINTS) return;
    const source = authorSite();
    const store = this.ensureRustStore().unwrap();
    this.checkpoints.push({
      name,
      opIndex: this.entries.length,
      snapshot: encodeRustStoreFxem(store),
      faces: store.faceCount,
      vertices: store.vertexCount,
      ...(source === undefined ? {} : { source }),
    });
  }

  /** Diagnostic companion; available on any session, retained data only when captured. */
  diagnostics(): ModelDiagnostics {
    let validation: ValidationReport | undefined;
    let snapshot: Uint8Array | undefined;
    const model = this;
    return {
      inspection: this.inspect(),
      get validation() {
        validation ??= model.validate();
        return validation;
      },
      get snapshot() {
        snapshot ??= model.snapshot();
        return snapshot;
      },
      checkpoints: [...this.checkpoints],
      steps: [...this.steps],
      stepsTruncated: this.stepBytes > MAX_STEP_BYTES,
      drawings: [...this.drawings],
      contours: [...this.contours],
      surfaces: [...this.surfaces],
      featureLines: [...this.featureLines],
      ...(this.provenance === undefined ? {} : { provenance: this.provenance }),
    };
  }

  /**
   * What an analytic bake (BK63) reads from this session: the recorded patches with their
   * tessellation criteria (a detail) and the corner channel holding the patch domain (a base).
   */
  analyticSource(): {
    readonly surfaces: readonly NamedSurface[];
    readonly domain: CornerChannelName;
  } {
    return { surfaces: [...this.surfaces], domain: 'domain' };
  }

  /** The first failure, if any. */
  get poisoned(): ModelingError | undefined {
    return this.failure;
  }

  get journal(): readonly JournalEntry[] {
    return this.entries;
  }

  /** Monotonic mutation version of this session, incremented on each committed operation. */
  get version(): number {
    return this.rustMutationEpoch;
  }

  /**
   * Project an independent `ModelSnapshot` copy carrying `modelId`, `version` and
   * `requestedAttributes`. Each call projects a fresh snapshot from the Rust store; mutating
   * methods on the snapshot throw `ModelingError('model-precondition')`, while its typed-array
   * buffers are caller-local copies that never affect the live `Model` or other snapshots.
   * Reuse one snapshot across unchanged reads instead of calling repeatedly inside loops.
   */
  readSnapshot(options?: SnapshotReadOptions): ModelSnapshot {
    return projectStoreSnapshot(this.rustStore, {
      modelId: this.modelId,
      version: this.rustMutationEpoch,
      ...(options?.attributes === undefined ? {} : { attributes: options.attributes }),
    });
  }

  /**
   * Independent `ModelSnapshot` projection of the session's Rust-authoritative mesh.
   * Each read calls `readSnapshot()` and allocates a fresh copy; capture into a local variable
   * when inspecting multiple faces or vertices of an unchanged state.
   */
  get editMesh(): ModelSnapshot {
    return this.readSnapshot();
  }

  /**
   * Resolve a selector into a version- and session-bound selection token. Passing this token
   * to another `Model` or after further edits is deterministically rejected with `model-precondition`.
   */
  select<D extends Domain>(selector: Selector<D>): Result<ModelBoundSelection<D>, ModelingError> {
    if (this.failure !== undefined) return err(this.failure);
    const ensured = this.ensureRustStore();
    if (!ensured.ok) return ensured;
    const log: SelectorLog = { uses: [], truncated: false };
    const resolved = resolveOnRustStore(ensured.value, selector, log);
    if (!resolved.ok) return resolved;
    return ok(
      Object.freeze({
        kind: 'bound-selection' as const,
        modelId: this.modelId,
        version: this.rustMutationEpoch,
        domain: selector.domain,
        ids: Object.freeze([...resolved.value]),
        description: selector.description,
      }),
    );
  }

  /**
   * Explicitly import a standalone `EditMesh` or FXEM `Uint8Array` into this session as a single
   * audited operation (preserving tag, label, role and material tables).
   */
  importMesh(
    source: EditMesh | Uint8Array,
    options: Placement = {},
  ): Result<{ readonly importedFaces: number; readonly version: number }, ModelingError> {
    if (this.poisoned !== undefined) return err(this.poisoned);
    let imported: Result<RustEditMeshStore, ModelingError>;
    if (source instanceof Uint8Array) {
      imported = decodeOperandToRustStore(source);
    } else {
      if (!(source instanceof EditMesh)) {
        return err(
          modelingError('model-invalid-argument', 'source is an EditMesh or FXEM Uint8Array', {}),
        );
      }
      if (hasCorruptHalfEdgeTopology(source)) {
        return err(
          modelingError('model-precondition', 'imported EditMesh has valid half-edge topology', {}),
        );
      }
      imported = syncTsToRust(source);
    }
    if (!imported.ok) return imported;
    const nextStore = imported.value;
    if (
      options.label !== undefined ||
      options.material !== undefined ||
      options.tag !== undefined
    ) {
      const labelIdx = options.label === undefined ? 0 : nextStore.internLabel(options.label);
      const matIdx =
        options.material === undefined ? 0 : nextStore.internMaterial(options.material);
      const tagIdx = options.tag === undefined ? -1 : nextStore.internTag(options.tag, true);
      const v = nextStore.views();
      for (let f = 0; f < v.faceHighWater; f++) {
        if (((v.fGen[f] ?? 0) & 0x80000000) === 0) continue;
        if (labelIdx !== 0) v.fLabel[f] = labelIdx;
        if (matIdx !== 0) v.fMaterial[f] = matIdx;
        if (tagIdx >= 0) {
          const idx = f * v.tagWords + (tagIdx >>> 5);
          v.fTags[idx] = (v.fTags[idx] ?? 0) | (1 << (tagIdx & 31));
        }
      }
    }
    const importedFaces = nextStore.faceCount;
    this.swapRustStore(nextStore);
    const version = this.advanceVersion();
    return ok({ importedFaces, version });
  }

  #validateSnapshotSource(
    snapshot: ModelSnapshot,
    options: { readonly selection?: ModelBoundSelection<Domain> },
    store: RustEditMeshStore,
    expectedEpoch: number,
  ): Result<void, ModelingError> {
    if (
      snapshot === null ||
      typeof snapshot !== 'object' ||
      typeof snapshot.modelId !== 'number' ||
      typeof snapshot.version !== 'number'
    ) {
      return err(
        modelingError(
          'model-invalid-argument',
          'snapshot is a ModelSnapshot from readSnapshot()',
          {},
        ),
      );
    }
    const activeLabels = store.labelNames.filter((lbl) => lbl.length > 0);
    if (snapshot.modelId !== this.modelId) {
      return err(
        modelingError(
          'model-precondition',
          'snapshot belongs to this modeling session',
          {
            expectedModelId: this.modelId,
            snapshotModelId: snapshot.modelId,
            reselectParts: [...store.tagNames],
            reselectLabels: activeLabels,
          },
          'take a snapshot from the target Model session before editing',
        ),
      );
    }
    if (options.selection !== undefined && options.selection.modelId !== this.modelId) {
      return err(
        modelingError(
          'model-precondition',
          'bound selection belongs to this modeling session',
          {
            expectedModelId: this.modelId,
            selectionModelId: options.selection.modelId,
            domain: options.selection.domain,
            ids: options.selection.ids,
            reselectParts: [...store.tagNames],
          },
          'resolve the selector on the target Model session instead of reusing another model selection',
        ),
      );
    }
    if (snapshot.version !== expectedEpoch) {
      return err(
        modelingError(
          'model-precondition',
          'snapshot version matches current session version; reselect affected parts',
          {
            expectedVersion: expectedEpoch,
            snapshotVersion: snapshot.version,
            reselectParts: [...store.tagNames],
            reselectLabels: activeLabels,
          },
          'call readSnapshot() again and reselect target parts on the updated geometry',
        ),
      );
    }
    if (options.selection !== undefined && options.selection.version !== expectedEpoch) {
      return err(
        modelingError(
          'model-precondition',
          'bound selection version matches current session version; reselect affected parts',
          {
            expectedVersion: expectedEpoch,
            selectionVersion: options.selection.version,
            reselectParts: [...store.tagNames],
            reselectLabels: activeLabels,
          },
          're-evaluate the selector at the current session version',
        ),
      );
    }
    return ok(undefined);
  }

  /**
   * Apply an atomic local write transaction derived from `snapshot`. Rejects cross-model snapshots,
   * cross-model bound selections, and stale versions (returning affected parts to reselect).
   */
  editSnapshot(
    snapshot: ModelSnapshot,
    mutate: (draft: EditMesh) => void | Result<void, ModelingError>,
    options: { readonly selection?: ModelBoundSelection<Domain> } = {},
  ): Result<{ readonly editedFaces: number; readonly version: number }, ModelingError> {
    if (this.poisoned !== undefined) return err(this.poisoned);
    const storeRes = this.ensureRustStore();
    if (!storeRes.ok) return storeRes;
    const store = storeRes.value;
    const expectedEpoch = this.rustMutationEpoch;
    const expectedNext = this.nextVersionId;
    const source = this.#validateSnapshotSource(snapshot, options, store, expectedEpoch);
    if (!source.ok) return source;
    const projected = projectMutableMeshFromStore(store);
    if (!projected.ok) return projected;
    const draft = projected.value;
    const res = mutate(draft);
    if (res !== undefined && !res.ok) return res;
    if (this.poisoned !== undefined) return err(this.poisoned);
    if (this.rustMutationEpoch !== expectedEpoch || this.nextVersionId !== expectedNext) {
      const liveStore = this.rustStore;
      return err(
        modelingError(
          'model-precondition',
          'session was mutated during editSnapshot; reselect affected parts',
          {
            reason: 'concurrent-mutation',
            expectedVersion: expectedEpoch,
            currentVersion: this.rustMutationEpoch,
            reselectParts: liveStore === undefined ? [] : [...liveStore.tagNames],
            reselectLabels:
              liveStore === undefined ? [] : liveStore.labelNames.filter((lbl) => lbl.length > 0),
          },
          'do not mutate the Model session inside editSnapshot; call readSnapshot() again after mutations',
        ),
      );
    }
    if (hasCorruptHalfEdgeTopology(draft)) {
      return err(
        modelingError(
          'model-precondition',
          'editSnapshot transaction preserves valid half-edge topology',
          {},
        ),
      );
    }
    const synced = syncTsToRust(draft);
    if (!synced.ok) return synced;
    this.swapRustStore(synced.value);
    const version = this.advanceVersion();
    return ok({ editedFaces: synced.value.faceCount, version });
  }

  /** Zero-copy storage view over the session's active Rust editable mesh. */
  get store(): EditMeshStore {
    return this.ensureRustStore().unwrap();
  }

  /** @internal Live Rust store when this session is unpoisoned. */
  _liveRustStore(): RustEditMeshStore | undefined {
    if (this.failure !== undefined) return undefined;
    const ensured = this.ensureRustStore();
    return ensured.ok ? ensured.value : undefined;
  }

  /** @internal Live Rust mesh handle when this session is unpoisoned. */
  _liveRustMesh(): RustEditMesh | undefined {
    return this._liveRustStore()?.rustMesh;
  }

  private swapRustStore(next: RustEditMeshStore): void {
    if (this.rustStore !== undefined && this.rustStore !== next) {
      this.disposeRustStoreIfUnheld(this.rustStore);
    }
    this.rustStore = next;
    this.storeReplaceEpoch++;
  }

  /** Release any retained Rust/WASM EditMesh handles owned by this session. */
  dispose(): void {
    if (this.rustStore !== undefined) {
      this.rustStore.dispose();
      this.heldRustSnapshots.delete(this.rustStore);
      this.rustStore = undefined;
    }
    for (const store of this.heldRustSnapshots.keys()) store.dispose();
    this.heldRustSnapshots.clear();
    this.rustMutationEpoch++;
    this.storeReplaceEpoch++;
    this.generations = undefined;
  }

  private retainRustSnapshot(store: RustEditMeshStore): void {
    this.heldRustSnapshots.set(store, (this.heldRustSnapshots.get(store) ?? 0) + 1);
  }

  private releaseRustSnapshot(snap: RustSessionSnapshot): void {
    snap.store.releaseSnapshot(snap.token);
    const remaining = (this.heldRustSnapshots.get(snap.store) ?? 1) - 1;
    if (remaining <= 0) {
      this.heldRustSnapshots.delete(snap.store);
      if (snap.store !== this.rustStore) snap.store.dispose();
    } else {
      this.heldRustSnapshots.set(snap.store, remaining);
    }
  }

  private disposeRustStoreIfUnheld(store: RustEditMeshStore): void {
    if (!this.heldRustSnapshots.has(store)) store.dispose();
  }

  private ensureRustStore(): Result<RustEditMeshStore, ModelingError> {
    if (this.rustStore !== undefined) return ok(this.rustStore);
    const created = createEditMeshStore();
    if (!created.ok) return created;
    this.rustStore = created.value as RustEditMeshStore;
    return ok(this.rustStore);
  }

  private activeFaceCount(): number {
    return this.rustStore?.faceCount ?? 0;
  }

  private activeVertexCount(): number {
    return this.rustStore?.vertexCount ?? 0;
  }

  private activeTopologyStamp(): number {
    return this.rustStore?.topologyStamp ?? 0;
  }

  private rustAttribution(store: RustEditMeshStore, placement: Placement): Attribution {
    return {
      label: placement.label === undefined ? 0 : store.internLabel(placement.label),
      material: placement.material === undefined ? 0 : store.internMaterial(placement.material),
      tag: placement.tag === undefined ? -1 : store.internTag(placement.tag, true),
    };
  }

  private peerRustOperand(other: Model): RustPeerMesh {
    return {
      rustStore: other._liveRustStore(),
      poisoned: other.poisoned,
    };
  }

  // ---- primitives ---------------------------------------------------------

  box(options: BoxOptions & Placement): OpReport {
    return this.runRust('box', options, options, (s, a) => rustBox(s, a, options));
  }

  plane(options: PlaneOptions & Placement): OpReport {
    return this.runRust('plane', options, options, (s, a) => rustPlane(s, a, options));
  }

  polygon(options: PolygonOptions & Placement): OpReport {
    return this.runRust('polygon', options, options, (s, a) => rustPolygon(s, a, options));
  }

  cylinder(options: CylinderOptions & Placement): OpReport {
    return this.runRust('cylinder', options, options, (s, a) => rustCylinder(s, a, options));
  }

  cone(options: ConeOptions & Placement): OpReport {
    return this.runRust('cone', options, options, (s, a) => rustCone(s, a, options));
  }

  sphere(options: SphereOptions & Placement): OpReport {
    return this.runRust('sphere', options, options, (s, a) => rustSphere(s, a, options));
  }

  torus(options: TorusOptions & Placement): OpReport {
    return this.runRust('torus', options, options, (s, a) => rustTorus(s, a, options));
  }

  /**
   * Revolve a `[radius, y]` profile about +Y. `closed: true` joins the last point back to the first: a
   * ring section whose points never reach the axis is otherwise left open between its last and first rows.
   */
  revolve(options: RevolveOptions & Placement & { readonly closed?: boolean }): OpReport {
    const [first, last] = [options.points[0], options.points[options.points.length - 1]];
    const open =
      first !== undefined && last !== undefined && (first[0] !== last[0] || first[1] !== last[1]);
    const profile =
      options.closed === true && open
        ? { ...options, points: [...options.points, first] }
        : options;
    return this.runRust('revolve', options, options, (s, a) => rustRevolve(s, a, profile));
  }

  /** Extrude an `[x, y]` outline along +Z without holes or bevel. */
  extrudePolygon(options: ExtrudePolygonOptions & Placement): OpReport {
    return this.runRust('extrudePolygon', options, options, (s, a) =>
      rustExtrudePolygon(s, a, options),
    );
  }

  /**
   * Sweep a closed `[x, y]` section (or several, morphed by arc length) along a
   * path: polyline (optionally with bent corners), Catmull-Rom, arc or helix. Frames
   * are rotation-minimizing ('rmf', default) or keep `up` ('up'); twist and scale
   * ramp linearly with arc length; `closed` joins the ends into a ring. Roles `side`,
   * `start` and `end`; section corners and path joints sharper than `sharpAngle` get
   * sharp edges; uv0 runs along the section (u) and the path (v) in meters.
   */
  sweep(options: SweepOptions & Placement): OpReport {
    return this.runRust('sweep', options, options, (store, attribution, diagnostics) =>
      emitRustTube(
        store,
        prepareSweep(options, this.tolerance),
        attribution,
        this.tolerance,
        diagnostics,
      ),
    );
  }

  loft(options: LoftOptions & Placement): OpReport {
    return this.runRust('loft', options, options, (store, attribution, diagnostics) =>
      emitRustTube(
        store,
        prepareLoft(options, this.tolerance),
        attribution,
        this.tolerance,
        diagnostics,
      ),
    );
  }

  /**
   * Tessellate NURBS patches (see `nurbs`) adaptively within `chord` meters and
   * `angle` degrees. Trims cut holes and imprints split faces off, both as regions of
   * the normalized parameter domain or as view outlines projected onto the patch;
   * patches that share a boundary weld watertight. Roles: the patch `name` (default
   * 'surface') and each imprint's role; uv0 in meters, normalized coordinates in the domain channel. The
   * journal records a summary of each control net, not its points.
   */
  /**
   * Declare a patch layout: roles, planned degrees and nets, and per
   * side a shared edge with its continuity, a feature line, a mirror plane or a free
   * edge. It leaves the mesh unchanged; `surface({ layout })` builds it and
   * `validate({ layout })` checks the plan and the built patches.
   */
  patchLayout(spec: PatchLayoutSpec): OpReport {
    const summary = {
      name: spec?.name ?? 'layout',
      patches: spec?.patches?.map((p) => ({
        id: p?.id,
        role: p?.role,
        ...(p?.net === undefined ? {} : { net: p.net }),
      })),
      featureLines: spec?.featureLines ?? [],
    };
    return this.runMeta('patchLayout', summary, {}, () => {
      const resolved = resolveLayout(spec);
      if (!resolved.ok) return resolved;
      if (this.layouts.some((l) => l.resolved.name === resolved.value.name))
        return err(
          modelingError('model-invalid-argument', 'layout names are unique', {
            name: resolved.value.name,
          }),
        );
      this.layouts.push({ resolved: resolved.value, opIndex: this.entries.length });
      return ok({});
    });
  }

  /**
   * Tessellate NURBS patches; with `layout`, first build that layout's patches (fit,
   * mirror, match each shared side to the patch built before it) and add its blends.
   */
  surface(
    options: Omit<SurfaceOptions, 'patches'> & {
      readonly patches?: readonly SurfacePatch[];
      /** Name of a declared `patchLayout` to build. */
      readonly layout?: string;
    } & Placement,
  ): OpReport {
    return this.runRust(
      'surface',
      summarizeSurfaceOptions(options),
      options,
      (store, attribution, diagnostics) =>
        runSurfaceOnRustStore(store, options, attribution, diagnostics, {
          layouts: this.layouts,
          surfaces: this.surfaces,
          tolerance: this.tolerance,
          compute: this.computeOptions(),
          recordSurface: (name, surface, facts) => this.recordSurface(name, surface, facts),
        }),
    );
  }

  /**
   * Tessellate a functional parametric surface `P(u, v)` into the session mesh, evaluating
   * analytic derivatives when supplied or central / one-sided finite differences otherwise,
   * supporting optional color, curved thin-shell `thickness`, `mask` and independent `(patchId, u, v)`
   * surface-domain tracking.
   */
  tessellate(surface: ParametricSurfaceFn, options: TessellateOptions = {}): OpReport {
    const args = {
      across: options.across ?? 16,
      along: options.along ?? 16,
      ...(options.domainU === undefined ? {} : { domainU: options.domainU }),
      ...(options.domainV === undefined ? {} : { domainV: options.domainV }),
      ...(options.closedU === true ? { closedU: true } : {}),
      ...(options.closedV === true ? { closedV: true } : {}),
      ...(options.flip === true ? { flip: true } : {}),
      ...(options.thickness === undefined
        ? {}
        : {
            thickness: typeof options.thickness === 'number' ? options.thickness : 'fn(u,v)',
          }),
      ...(options.shellOffset === undefined ? {} : { shellOffset: options.shellOffset }),
      ...(options.color === undefined ? {} : { color: 'fn(u,v)' }),
      ...(options.mask === undefined ? {} : { mask: 'fn(u,v)' }),
      ...(options.uv === undefined ? {} : { uv: 'fn(u,v)' }),
      ...(options.trackDomain === undefined ? {} : { trackDomain: options.trackDomain }),
      ...(options.label === undefined ? {} : { label: options.label }),
      ...(options.tag === undefined ? {} : { tag: options.tag }),
      ...(options.material === undefined ? {} : { material: options.material }),
    };
    return this.runRust('tessellate', args, options, (store, attribution) => {
      const built = runTessellateOnRustStore(store, surface, options, attribution, this.tolerance);
      return built.ok ? ok(built.value.roles) : built;
    });
  }

  private recordSurface(
    name: string,
    surface: NurbsSurface,
    facts: Omit<NamedSurface, 'name' | 'surface'>,
  ): string {
    let id = name;
    for (let k = 1; this.surfaces.some((s) => s.name === id); k++) id = `${name}.${k}`;
    this.surfaces.push({ name: id, surface, ...facts });
    this.qualitySources.set(id, this.entries.length);
    return id;
  }

  /**
   * Declare a styling feature line (shoulder, waist, sill, wheel-arch line) as a NURBS
   * curve. It leaves the mesh unchanged: renders draw its curvature comb, and
   * `validate({ surfaceQuality })` checks its fairness and requires its `continuity`
   * (G0 marks a designed break) of the patch edges that run along it.
   */
  featureLine(line: FeatureLine): OpReport {
    const summary = {
      name: line?.name,
      ...(line?.continuity === undefined ? {} : { continuity: line.continuity }),
      ...(line?.inflections === undefined ? {} : { inflections: line.inflections }),
      degree: line?.curve?.degree,
      points: line?.curve?.points?.length,
    };
    return this.runMeta('featureLine', summary, {}, () => {
      if (typeof line?.name !== 'string' || line.name.length === 0)
        return err(modelingError('model-invalid-argument', 'a feature line has a name', {}));
      if (this.featureLines.some((f) => f.name === line.name))
        return err(
          modelingError('model-invalid-argument', 'feature line names are unique', {
            name: line.name,
          }),
        );
      if (line.continuity !== undefined && !['G0', 'G1', 'G2', 'G3'].includes(line.continuity))
        return err(
          modelingError('model-invalid-argument', 'continuity is G0, G1, G2 or G3', {
            continuity: line.continuity,
          }),
        );
      const checked = checkCurve(line.curve);
      if (!checked.ok) return checked;
      const ranges = inflectionRanges(line);
      if (!ranges.ok) return ranges;
      this.featureLines.push(line);
      this.qualitySources.set(line.name, this.entries.length);
      return ok({});
    });
  }

  // ---- editing ----------------------------------------------------------------

  /**
   * Extrude faces along their region normal by `distance`, or, with `path`, grow the
   * region along a path: its boundary ring is placed at every path station in that
   * station's (rotation-minimizing) frame with the station's `scale` and `twist`; walls
   * get role `side`, the moved region `top`.
   */
  extrude(
    faces: FaceSelector,
    options:
      | { readonly distance: number; readonly region: RegionMode; readonly label?: string }
      | (PathExtrudeOptions & { readonly label?: string }),
  ): OpReport {
    if ('path' in options) {
      return this.runRustSelected(
        'extrude',
        faces,
        options,
        (store, ids, diagnostics, attribution) =>
          rustPathExtrude(store, ids, options, attribution, this.tolerance, diagnostics),
      );
    }
    return this.runRustSelected('extrude', faces, options, (s, ids, diagnostics, a) =>
      rustExtrude(s, ids, a, options, this.tolerance, diagnostics),
    );
  }

  /**
   * Cut round holes into a planar face: simple, counterbore, countersink or tapped (bore =
   * the thread's tap drill, `threads.lookup`). `centers` are `[u, v]` in the face frame: with
   * the face normal's dominant axis a, `u` is the next world axis after a (cyclic X, Y, Z) and
   * `v = normal x u`, so a +Z face reads centers as world (x, y), measured from the world
   * origin projected onto the face plane. One call is one boolean for all centers; faces take
   * `label` (default `hole`) with roles `hole-wall`, `hole-floor`, `counterbore`, `countersink`.
   * `'through'` cuts every component along the axis, not only the selected face's solid.
   */
  hole(faces: FaceSelector, options: HoleCutOptions): OpReport {
    const placed = { ...options, label: options.label ?? 'hole' };
    return this.runRustSelected('hole', faces, placed, (store, ids, diagnostics) =>
      rustHole(store, ids, placed, this.tolerance, this.workBudget, diagnostics),
    );
  }

  inset(
    faces: FaceSelector,
    options: { readonly thickness: number; readonly region: RegionMode; readonly label?: string },
  ): OpReport {
    return this.runRustSelected('inset', faces, options, (s, ids, _diagnostics, a) =>
      rustInset(s, ids, a, options),
    );
  }

  /** Move faces along their vertex normals so each face plane moves by `distance`. */
  offset(
    faces: FaceSelector,
    options: { readonly distance: number; readonly region: RegionMode; readonly label?: string },
  ): OpReport {
    return this.runRustSelected('offset', faces, options, (s, ids, diagnostics, a) =>
      rustOffset(s, ids, a, options, this.tolerance, diagnostics),
    );
  }

  /**
   * Thicken whole parts into walls of `thickness` (roles `inner`, `rim`; the outer
   * surface keeps its identity); `open` faces among them are removed first and
   * become rimmed openings. Known limit: a band tighter than the thickness is mitered
   * between the two planes that bound it, so a corner where three such bands meet (a box
   * with every edge bevelled or rounded below the thickness) still collapses and fails with
   * `limitedBy: 'collapse'`; give those corners a radius of at least the thickness.
   */
  shell(
    faces: FaceSelector,
    options: Omit<ShellOptions, 'flange'> & {
      readonly open?: FaceSelector;
      readonly label?: string;
      /**
       * A return flange, or several with their own settings; `at` limits one to the open
       * boundary edges of those faces (default all).
       */
      readonly flange?: SelectedFlange | readonly SelectedFlange[];
    },
  ): OpReport {
    const { open, flange, ...rest } = options;
    const list = (
      flange === undefined ? [] : Array.isArray(flange) ? flange : [flange]
    ) as readonly SelectedFlange[];
    const flanges = list.map(
      ({ reach, depth, radius, round }): ShellFlange => ({
        reach,
        depth,
        ...(radius === undefined ? {} : { radius }),
        ...(round === undefined ? {} : { round }),
      }),
    );
    const describe = (
      { at }: SelectedFlange,
      i: number,
    ): ShellFlange & { readonly at?: string } => ({
      ...(flanges[i] as ShellFlange),
      ...(at === undefined ? {} : { at: at.description }),
    });
    const args = {
      ...rest,
      ...(open === undefined ? {} : { open: open.description }),
      ...(flange === undefined
        ? {}
        : {
            flange: Array.isArray(flange)
              ? list.map(describe)
              : describe(list[0] as SelectedFlange, 0),
          }),
    };
    return this.runRustSelected('shell', faces, args, (store, ids, diagnostics, attribution) => {
      let opened: number[] = [];
      if (open !== undefined) {
        const resolved = resolveOnRustStore(store, open, this.selectorLog);
        if (!resolved.ok) return resolved;
        opened = resolved.value;
      }
      const at: (number[] | undefined)[] = [];
      for (const { at: selector } of list) {
        if (selector === undefined) {
          at.push(undefined);
          continue;
        }
        const resolved = resolveOnRustStore(store, selector, this.selectorLog);
        if (!resolved.ok) return resolved;
        at.push(resolved.value);
      }
      return shellOnRustStore(
        store,
        ids,
        opened,
        {
          ...rest,
          ...(flange === undefined
            ? {}
            : { flange: Array.isArray(flange) ? flanges : (flanges[0] as ShellFlange) }),
        },
        attribution.label,
        this.tolerance,
        diagnostics,
        at,
      );
    });
  }

  /** Copy faces as a separate island; the copies get role `copy`. */
  duplicate(faces: FaceSelector, options: { readonly label?: string } = {}): OpReport {
    return this.runRustSelected('duplicate', faces, options, (s, ids, _d, a) =>
      rustDuplicate(s, ids, a),
    );
  }

  /** Detach faces from the rest of the mesh in place (shared vertices are duplicated). */
  disconnect(faces: FaceSelector): OpReport {
    return this.runRustSelected('disconnect', faces, {}, (s, ids) => rustDisconnect(s, ids));
  }

  /**
   * Copy another session or an FXEM snapshot into this one. The operand is read
   * only; tags, labels and material slots merge by name. With `label`, the copied
   * faces get role `part` instead of their own origins.
   */
  private adoptPeerSurfaces(part: Model, transformPoint?: (p: Tuple3) => Tuple3): void {
    if (part.surfaces.length === 0) return;
    const renamed = new Map<string, string>();
    const owners: [number, readonly SurfaceSeam[]][] = [];
    for (const { name, surface, seams, ...facts } of part.surfaces) {
      const nextSurface =
        transformPoint === undefined
          ? surface
          : {
              ...surface,
              points: surface.points.map((row) => row.map(transformPoint)),
            };
      const id = this.recordSurface(name, nextSurface, facts);
      renamed.set(name, id);
      if (seams !== undefined) owners.push([this.surfaces.length - 1, seams]);
    }
    for (const [index, seams] of owners) {
      const named = this.surfaces[index] as NamedSurface;
      this.surfaces[index] = {
        ...named,
        seams: seams.map(({ weldAt, ...seam }) => ({
          ...seam,
          a: renamed.get(seam.a) ?? seam.a,
          b: renamed.get(seam.b) ?? seam.b,
          ...(weldAt === undefined
            ? {}
            : { weldAt: transformPoint === undefined ? weldAt : transformPoint(weldAt) }),
        })),
      };
    }
  }

  append(
    part: Model | Uint8Array,
    options: {
      readonly translate?: Tuple3;
      readonly label?: string;
      readonly tag?: string;
    } = {},
  ): OpReport {
    return this.runRust('append', options, options, (s, a) => {
      if (part instanceof Model) {
        const appended = rustAppend(
          s,
          a,
          part === this,
          this.peerRustOperand(part),
          options.translate,
        );
        if (appended.ok) {
          const t = options.translate;
          this.adoptPeerSurfaces(
            part,
            t === undefined ? undefined : (p) => [p[0] + t[0], p[1] + t[1], p[2] + t[2]],
          );
        }
        return appended;
      }
      const decoded = decodeOperandToRustStore(part);
      if (!decoded.ok) return decoded;
      try {
        return rustAppend(
          s,
          a,
          false,
          { rustStore: decoded.value, poisoned: undefined },
          options.translate,
        );
      } finally {
        decoded.value.dispose();
      }
    });
  }

  /**
   * Join two closed boundary loops with a quad strip (role `side`); the shorter loop's
   * longest edges split until the counts match (a limb end into a body opening). Pass
   * `material` when the loops border different material slots.
   */
  bridge(
    edges: EdgeSelector,
    options: {
      readonly segments?: number;
      readonly label?: string;
      readonly tag?: string;
      readonly material?: string;
    } = {},
  ): OpReport {
    return this.runRustSelected('bridge', edges, options, (s, ids, diagnostics, a) =>
      rustBridge(s, ids, a, options, diagnostics),
    );
  }

  /**
   * Cut edge rings through the selected edges with `cuts` evenly spaced loops.
   * Rings cross even-sided n-gons by their opposite edge and stop at odd-sided
   * faces and boundaries.
   */
  loopCut(edges: EdgeSelector, options: { readonly cuts: number }): OpReport {
    return this.runRustSelected('loopCut', edges, options, (store, ids) =>
      rustLoopCut(store, ids, options.cuts),
    );
  }

  /**
   * Subdivision support loops: one or two edge loops at `offset` meters on both sides of
   * the selected edges (measured along the rungs that leave them), so `subdivide` keeps
   * those edges crisp; the thin strips get the tag `support`.
   */
  bevel(
    edges: EdgeSelector,
    options: BevelOptions & {
      readonly label?: string;
      readonly tag?: string;
      readonly material?: string;
    },
  ): OpReport {
    const { width } = options;
    const args =
      typeof width === 'number'
        ? options
        : {
            ...options,
            width: width.map((entry) => ({ edges: entry.edges.description, width: entry.width })),
          };
    if (typeof width === 'number') {
      return this.runRustSelected('bevel', edges, args, (store, ids, diagnostics, attribution) => {
        const done = bevelOnRustStore(
          store,
          ids,
          { ...options, width },
          attribution,
          options.material === undefined ? undefined : attribution.material,
          this.tolerance,
          diagnostics,
        );
        return done.ok ? ok(done.value.counts) : done;
      });
    }
    return this.runRustSelected('bevel', edges, args, (store, ids, diagnostics, attribution) => {
      const resolved = resolveWidthsOnRustStore(store, ids, width);
      if (!resolved.ok) return resolved;
      const done = bevelOnRustStore(
        store,
        resolved.value.edges,
        { ...options, width: resolved.value.widest },
        attribution,
        options.material === undefined ? undefined : attribution.material,
        this.tolerance,
        diagnostics,
        resolved.value.perEdge,
      );
      return done.ok ? ok(done.value.counts) : done;
    });
  }

  /**
   * Cut a groove `width` wide and `depth` deep along an interior edge path, or where a
   * plane crosses the selected faces (`{ faces, point, normal }`; faces outside the
   * selection only gain the cut vertices). `square` (default) sinks a floor (role
   * `groove`) between walls (role `lip`); `v` and `u` sink the strip interior and keep
   * its rim. Rim edges become sharp; `material` assigns the groove faces a slot.
   */
  /**
   * Cut the mesh with a plane:
   * - `keep: 'both'` splits crossed faces along the plane without removing either side (capping options disallowed).
   * - `keep: 'positive' | 'negative'` keeps one side (`positive` = side `normal` points to) and optionally closes openings (`fillHoles`); pass `material` when a mixed-material opening is capped.
   */
  cutPlane(options: CutPlaneOptions): OpReport {
    const keep = (options as { readonly keep?: unknown })?.keep;
    const raw = options as unknown as Record<string, unknown>;
    if (keep === 'both') {
      if (raw.fillHoles !== undefined || raw.material !== undefined || raw.tag !== undefined) {
        return this.runRust('cutPlane', options, {}, () =>
          err(
            modelingError(
              'model-invalid-argument',
              "cutPlane with keep: 'both' only splits faces; capping options (fillHoles, material, tag) require keep: 'positive' or 'negative'",
              { keep, fillHoles: raw.fillHoles, material: raw.material, tag: raw.tag },
            ),
          ),
        );
      }
      return this.runRust('cutPlane', options, options, (st, attr, diagnostics) =>
        rustPlaneCut(st, attr, options, false, this.tolerance, diagnostics),
      );
    }
    if (keep === 'positive' || keep === 'negative') {
      return this.runRust('cutPlane', options, options, (st, attr, diagnostics) =>
        rustPlaneCut(st, attr, options, true, this.tolerance, diagnostics),
      );
    }
    return this.runRust('cutPlane', options, {}, () =>
      err(
        modelingError(
          'model-invalid-argument',
          "cutPlane requires keep: 'both', 'positive', or 'negative'",
          { keep },
        ),
      ),
    );
  }

  /** Remove interior edges, merging the faces on both sides into one n-gon per group. */
  dissolve(edges: EdgeSelector): OpReport {
    return this.runRustSelected('dissolve', edges, {}, (s, ids, diagnostics) =>
      rustDissolve(s, ids, this.tolerance, diagnostics),
    );
  }

  /** Split the mesh open along interior edges whose cut reaches a boundary or closes a loop. */
  split(edges: EdgeSelector): OpReport {
    return this.runRustSelected('split', edges, {}, (s, ids, diagnostics) =>
      rustSplit(s, ids, diagnostics),
    );
  }

  /** Flip inside-out closed components touched by the selection so they face outward. */
  orient(faces: FaceSelector): OpReport {
    return this.runRustSelected('orient', faces, {}, rustOrient);
  }

  /** Triangulate n-gons exactly as export would; a self-overlapping face is `model-degenerate` in both. */
  triangulate(faces: FaceSelector): OpReport {
    return this.runRustSelected('triangulate', faces, {}, rustTriangulate);
  }

  /**
   * Close the boundary loops that contain a selected boundary edge with n-gon caps
   * (role `cap`, sharp rim). Pass `material` when a rim uses several slots.
   */
  fillHoles(
    edges: EdgeSelector,
    options: { readonly material?: string; readonly label?: string; readonly tag?: string } = {},
  ): OpReport {
    return this.runRustSelected('fillHoles', edges, options, (s, ids, _d, a, repair) =>
      rustFillHoles(s, a, ids, options.material, this.tolerance, repair),
    );
  }

  /**
   * Lift a triangle-list MeshAsset into the session: positions weld by exact value,
   * UV and color splits become corner values and normal discontinuities become
   * sharp edges. Non-manifold triangles are detached and reported. Merge the
   * triangles back into n-gons with dissolve(sel.edges.dihedral('<', deg)).
   */
  lift(
    mesh: MeshAsset,
    options: { readonly label?: string; readonly tag?: string } = {},
  ): OpReport {
    return this.runRust('lift', options, options, (s, a, diagnostics) =>
      rustLift(s, a, mesh, diagnostics),
    );
  }

  /**
   * Merge rigid copies of the selected faces, or of another session or FXEM snapshot:
   * `linear` (count, offset), `radial` (count, axis, angle, center) or `onCurve`
   * (count, path, align). Copy `i` gets tag `<label or 'copy'>:<i>`; with a label the
   * new copies get role `copy`, otherwise they keep their sources' origins. Geometry
   * only: instancing belongs to Scene placement.
   */
  mirror(options: { readonly axis: Axis; readonly weldDistance?: number }): OpReport {
    return this.runRust('mirror', options, {}, (store) => {
      const res = store.rustMesh.mirror(options.axis, options.weldDistance ?? this.tolerance);
      if (!res.ok) return err(kernelErrorToModelingError(res.error));
      if (this.surfaces.length > 0) {
        const k = axisIndex(options.axis);
        const reflect = (p: Tuple3): Tuple3 => {
          const q: Tuple3 = [p[0], p[1], p[2]];
          q[k] = -q[k];
          return q;
        };
        const renamed = new Map<string, string>();
        const owners: [number, readonly SurfaceSeam[]][] = [];
        for (const { name, surface, seams, ...facts } of [...this.surfaces]) {
          const points = surface.points.map((row) => row.map(reflect));
          const id = this.recordSurface(`${name}${MIRROR_SUFFIX}`, { ...surface, points }, facts);
          renamed.set(name, id);
          if (seams !== undefined) owners.push([this.surfaces.length - 1, seams]);
        }
        for (const [index, seams] of owners) {
          const named = this.surfaces[index] as NamedSurface;
          this.surfaces[index] = {
            ...named,
            seams: seams.map(({ weldAt, ...seam }) => ({
              ...seam,
              a: renamed.get(seam.a) ?? seam.a,
              b: renamed.get(seam.b) ?? seam.b,
              ...(weldAt === undefined ? {} : { weldAt: reflect(weldAt) }),
            })),
          };
        }
      }
      return ok({ mirrored: res.value });
    });
  }

  /**
   * Transform selected faces or vertices by an affine matrix (16-element column-major Mat4,
   * 12-element row-major 3x4, or 3x4 row tuple), with optional pivot, proportional soft falloff,
   * and x-symmetry. Preserves non-uniform-scale normals and flips face winding on negative
   * determinant whole-component transforms; singular matrices fail with `model-invalid-argument`.
   */
  transform(
    target: FaceSelector | VertSelector | ModelBoundSelection<'face' | 'vert'>,
    matrix: AffineMatrix,
    options?: TransformOptions,
  ): OpReport {
    const parsed = parseAffineMatrix(matrix, options?.pivot);
    const hasSoft = options?.falloff !== undefined || options?.symmetry !== undefined;
    const argsRecord = {
      matrix: parsed.ok ? [...parsed.value.matrix12] : matrix,
      ...(options === undefined ? {} : options),
    };
    const applyOnVerts = (
      store: RustEditMeshStore,
      verts: number[],
      diagnostics: OpDiagnostic[],
    ): Result<RoleCounts, ModelingError> => {
      if (!parsed.ok) return parsed;
      const weighted: WeightedTransform = {
        kind: 'matrix',
        matrix: parsed.value.matrix12,
        ...(parsed.value.pivot === undefined ? {} : { pivot: parsed.value.pivot }),
      };
      if (hasSoft && options !== undefined) {
        return rustSoftTransform(
          store,
          'transform',
          verts,
          weighted,
          options,
          this.tolerance,
          diagnostics,
        );
      }
      return rustTransform(store, verts, weighted);
    };
    if (!(target instanceof Selector)) {
      return this.runRustBoundVertices('transform', target, argsRecord, applyOnVerts);
    }
    return this.runRustVertices('transform', target, argsRecord, applyOnVerts);
  }

  /**
   * Cast toward a sphere or ellipsoid: each vertex moves along its
   * direction from `center` toward the surface by `factor` (times its falloff weight).
   * A spherized subdivided box is a pole-free quad-cage head.
   */
  spherize(target: FaceSelector | VertSelector, options: SpherizeOptions): OpReport {
    return this.runRustVertices('spherize', target, options, (store, ids, diagnostics) =>
      rustSpherize(store, ids, options, this.tolerance, diagnostics),
    );
  }

  /**
   * Catmull-Clark limit positions and normals of the selected vertices (default all): the
   * closed-form surface `subdivide` converges to, without refining. See `LimitSurface`.
   */
  limit(
    target?: FaceSelector | VertSelector,
    options: Omit<LimitOptions, 'vertices'> = {},
  ): Result<LimitSurface, ModelingError> {
    if (this.failure !== undefined) return err(this.failure);
    const ensured = this.ensureRustStore();
    if (!ensured.ok) return ensured;
    const store = ensured.value;
    if (target === undefined) return rustSubdivisionLimit(store, options);
    const ids = resolveOnRustStore(store, target as Selector<'face' | 'vert'>);
    if (!ids.ok) return ids;
    if (target.domain === 'vert') {
      return rustSubdivisionLimit(store, { ...options, vertices: ids.value });
    }
    const v = store.views();
    const seen = new Set<number>();
    for (const f of ids.value) {
      const start = v.fHalf[f] ?? -1;
      let h = start;
      if (h < 0) continue;
      do {
        seen.add(v.hVert[h] ?? 0);
        h = v.hNext[h] ?? -1;
      } while (h >= 0 && h !== start);
    }
    return rustSubdivisionLimit(store, { ...options, vertices: [...seen].sort((a, b) => a - b) });
  }

  /**
   * Move the selected vertices onto the limit surface of the current cage. All limit points
   * are evaluated before any vertex moves, so the result does not depend on vertex order.
   */
  snapToLimit(
    target: FaceSelector | VertSelector,
    options: Omit<LimitOptions, 'vertices'> = {},
  ): OpReport {
    return this.runRustVertices('snapToLimit', target, options, (store, ids) =>
      rustSnapToLimit(store, ids, options),
    );
  }

  knife(
    options: KnifeOptions & {
      readonly faces?: FaceSelector;
      readonly label?: string;
      readonly tag?: string;
    },
  ): OpReport {
    const { faces, ...rest } = options ?? ({} as typeof options);
    if (faces === undefined) {
      return this.runRust('knife', rest, rest, (store, attribution, diagnostics) => {
        const scope = resolveRustFaces(store, undefined);
        if (!scope.ok) return scope;
        return rustKnife(store, scope.value, rest, attribution, this.tolerance, diagnostics);
      });
    }
    return this.runRustSelected('knife', faces, rest, (store, ids, diagnostics, attribution) =>
      rustKnife(store, ids, rest, attribution, this.tolerance, diagnostics),
    );
  }

  flip(faces: FaceSelector): OpReport {
    return this.runRustSelected('flip', faces, {}, (store, ids) => {
      const result = store.rustMesh.flipFaces(ids);
      return result.ok
        ? ok({ flipped: result.value })
        : err(kernelErrorToModelingError(result.error));
    });
  }

  delete(faces: FaceSelector): OpReport {
    return this.runRustSelected('delete', faces, {}, (store, ids) => {
      const res = store.rustMesh.deleteFaces(ids);
      return res.ok ? ok({ deleted: res.value }) : err(kernelErrorToModelingError(res.error));
    });
  }

  /** Merge vertices closer than `distance` (meters). */
  weld(options: { readonly distance: number }): OpReport {
    return this.runRust('weld', options, {}, (s, _a, _d, repair) =>
      rustWeld(s, options.distance, repair),
    );
  }

  // ---- subdivision and deformation (design 8: subdiv, deform) ----------------------

  /**
   * Subdivide faces (default all) as a compute job: Catmull-Clark (sharp edges stay
   * infinitely sharp creases) or Simple. Children keep their face's material, label,
   * role and tags; corner values interpolate linearly. Vertices next to unselected
   * faces stay put, so the neighbours only gain edge points.
   */
  subdivide(faces: FaceSelector | undefined, options: SubdivideOptions): OpReport {
    const context = {
      tolerance: this.tolerance,
      policy: this.compute,
      faceBudget: this.faceBudget,
      ...(this.native === undefined ? {} : { native: this.native }),
      ...(this.signal === undefined ? {} : { signal: this.signal }),
      ...(this.workBudget === undefined ? {} : { budget: this.workBudget }),
    };
    if (this.native === undefined && (options?.compute ?? this.compute) !== 'native') {
      return faces === undefined
        ? this.runRust('subdivide', options, {}, (store, _attribution, diagnostics) =>
            subdivideOnRustStore(store, undefined, options, context, diagnostics),
          )
        : this.runRustSelected('subdivide', faces, options, (store, ids, diagnostics) =>
            subdivideOnRustStore(store, ids, options, context, diagnostics),
          );
    }
    const recordedArgs =
      faces === undefined ? options : { selector: faces.description, ...options };
    return this.runRust('subdivide', recordedArgs, {}, (store, _attr, diagnostics) => {
      const log: SelectorLog = { uses: [], truncated: false };
      this.selectorLog = log;
      return recordSelectors(log, () => {
        const projected = projectMutableMeshFromStore(store);
        if (!projected.ok) return projected;
        const mesh = projected.value;
        let ids: number[];
        if (faces === undefined) {
          ids = mesh.faces();
        } else {
          const resolved = faces.resolve(mesh);
          if (!resolved.ok) return resolved;
          ids = resolved.value;
        }
        const res = subdivide(mesh, ids, options, context, diagnostics);
        if (!res.ok) return res;
        const synced = syncTsToRust(mesh);
        if (!synced.ok) return synced;
        this.swapRustStore(synced.value);
        return res;
      });
    });
  }

  /** Free-form deformation: move lattice control points; Bernstein weights move the vertices. */
  lattice(target: FaceSelector | VertSelector, options: LatticeOptions): OpReport {
    return this.runRustVertices('lattice', target, options, (s, verts, diagnostics) =>
      rustLattice(s, verts, options, this.tolerance, diagnostics),
    );
  }

  /** Cage deformation by mean value coordinates of a closed rest cage and its moved points. */
  cage(target: FaceSelector | VertSelector, options: CageOptions): OpReport {
    return this.runRustVertices('cage', target, options, (store, ids, diagnostics) =>
      rustCage(store, ids, options, this.tolerance, diagnostics),
    );
  }

  /** Bend the `range` along `axis` into a circular arc of `angle` degrees curling `toward`. */
  bend(target: FaceSelector | VertSelector, options: BendOptions): OpReport {
    return this.runRustVertices('bend', target, options, (s, verts, diagnostics) =>
      rustBend(s, verts, options, this.tolerance, diagnostics),
    );
  }

  /** Twist about `axis`, ramping from 0 to `angle` degrees over `range`. */
  twist(target: FaceSelector | VertSelector, options: TwistOptions): OpReport {
    return this.runRustVertices('twist', target, options, (s, verts, diagnostics) =>
      rustTwist(s, verts, options, this.tolerance, diagnostics),
    );
  }

  /** Scale cross sections of `axis`, ramping from 1 to `factor` over `range`. */
  taper(target: FaceSelector | VertSelector, options: TaperOptions): OpReport {
    return this.runRustVertices('taper', target, options, (s, verts, diagnostics) =>
      rustTaper(s, verts, options, this.tolerance, diagnostics),
    );
  }

  /**
   * Draft prism walls `faces` by `angle` degrees toward `direction`, pivoting each wall about
   * its line on the plane of the `neutral` faces, which keep their exact positions.
   */
  applyDraft(faces: FaceSelector, options: ApplyDraftOptions): OpReport {
    const { neutral, ...rest } = options;
    return this.runRustSelected(
      'applyDraft',
      faces,
      { ...rest, neutral: neutral.description },
      (s, ids) => rustApplyDraft(s, ids, options, this.tolerance),
    );
  }

  /** Lay the mesh along a path: distance along `axis` becomes arc length. */
  curveDeform(target: FaceSelector | VertSelector, options: CurveDeformOptions): OpReport {
    return this.runRustVertices('curveDeform', target, options, (s, verts, diagnostics) =>
      rustCurveDeform(s, verts, options, this.tolerance, diagnostics),
    );
  }

  /**
   * Taubin lambda/mu smoothing; mesh-boundary and sharp-edge vertices stay pinned by
   * default. `smooth.implicit` is backward-Euler cotangent-Laplacian fairing solved by
   * solve.sparse jobs.
   */
  readonly smooth: SmoothOperation = Object.assign(
    (target: FaceSelector | VertSelector, options: SmoothOptions): OpReport =>
      this.runRustVertices('smooth', target, options, (s, verts, diagnostics) =>
        rustSmooth(s, verts, options, this.tolerance, diagnostics),
      ),
    {
      implicit: (
        target: FaceSelector | VertSelector | undefined,
        options: ImplicitSmoothOptions,
      ): OpReport => {
        const args = { ...options, pin: describePins(options?.pin) };
        if (target === undefined) {
          return this.runRust('smooth.implicit', args, {}, (s, _a, diagnostics) =>
            rustImplicitSmooth(
              s,
              undefined,
              options,
              this.tolerance,
              this.compute,
              this.native !== undefined,
              diagnostics,
            ),
          );
        }
        return this.runRustVertices('smooth.implicit', target, args, (s, verts, diagnostics) =>
          rustImplicitSmooth(
            s,
            verts,
            options,
            this.tolerance,
            this.compute,
            this.native !== undefined,
            diagnostics,
          ),
        );
      },
    },
  );

  /**
   * As-rigid-as-possible deformation of the selected region: handles move rigidly to
   * their targets, pins stay, the rest follows as rigidly as possible (local/global
   * iterations, each global step a solve.sparse job per coordinate). Reports the energy
   * after every iteration and warns on faces turned against their fitted rotation.
   */
  arap(target: FaceSelector | VertSelector, options: ArapOptions): OpReport {
    const args = {
      ...options,
      handles: describeHandles(options?.handles),
      pin: describePins(options?.pin),
    };
    return this.runRustVertices('arap', target, args, (s, verts, diagnostics) =>
      rustArap(
        s,
        verts,
        options,
        this.tolerance,
        this.compute,
        this.native !== undefined,
        diagnostics,
      ),
    );
  }

  /**
   * Move the selected vertices onto another surface (garments onto a body, a hair cap
   * onto the scalp, armor onto a limb): `onto` is another session, an FXEM snapshot or
   * faces of this session that the wrapped vertices do not touch. `nearest` (default)
   * takes the closest surface point, `project` the nearest hit along `direction` (or each
   * vertex normal) both ways; `offset` is signed along the surface's interpolated normal.
   * Vertices without a surface point within `maxDistance` stay and are reported; a
   * `falloff` blends nearby unselected vertices.
   */
  shrinkwrap(
    target: FaceSelector | VertSelector,
    options: ShrinkwrapOptions & { readonly onto: Model | Uint8Array | FaceSelector },
  ): OpReport {
    const { onto, ...rest } = options ?? ({} as typeof options);
    const args = { onto: this.describeOperand(onto), ...rest };
    return this.runRustVertices('shrinkwrap', target, args, (s, verts, diagnostics) => {
      if (onto instanceof Model) {
        if (onto === this) {
          return err(
            modelingError(
              'model-invalid-argument',
              'onto is another session, a snapshot or a face selector',
              {},
            ),
          );
        }
        if (onto.poisoned !== undefined) {
          return err(poisonedOperand(onto.poisoned));
        }
        const ontoStore = onto._liveRustStore();
        if (ontoStore === undefined) {
          return err(modelingError('model-internal', 'operand Rust store is available', {}));
        }
        const surface = triangulateRustStoreFaces(ontoStore);
        return rustShrinkwrap(s, verts, surface, undefined, rest, this.tolerance, diagnostics);
      }
      if (onto instanceof Uint8Array) {
        const decoded = decodeOperand(onto);
        if (!decoded.ok) return decoded;
        const surface = triangulateEditMeshFaces(decoded.value);
        return rustShrinkwrap(s, verts, surface, undefined, rest, this.tolerance, diagnostics);
      }
      if (onto instanceof Selector && onto.domain === 'face') {
        const resolved = resolveOnRustStore(s, onto, this.selectorLog);
        if (!resolved.ok) return resolved;
        const surface = triangulateRustStoreFaces(s, resolved.value);
        return rustShrinkwrap(s, verts, surface, resolved.value, rest, this.tolerance, diagnostics);
      }
      return err(
        modelingError(
          'model-invalid-argument',
          'onto is a Model, an FXEM snapshot or a face selector',
          {},
        ),
      );
    });
  }

  /**
   * Region offset shell: a copy of the faces `offset` from them along their normals
   * (role `layer`), with a `thickness` grown outward into a wall (roles `inner`, `rim`;
   * `rim: 'open'` leaves the two sheets apart); `conform` wraps the copy to a constant gap
   * over curved regions. The source faces stay; the copies drop their tags and get the
   * placement `tag` and `material`.
   */
  layer(
    faces: FaceSelector,
    options: LayerOptions & {
      readonly label?: string;
      readonly tag?: string;
      readonly material?: string;
    },
  ): OpReport {
    return this.runRustSelected('layer', faces, options, (store, ids, diagnostics, attribution) =>
      rustLayer(store, ids, options, attribution, this.tolerance, diagnostics),
    );
  }

  // ---- booleans and repair (compute jobs, design 4.1 / 8.1) ------------------------

  /**
   * Add the operand's volume. The operand is another session, an FXEM snapshot, or a
   * selection of closed components of this session (then the rest is the target).
   * With `label`, operand faces get role `cutB`; target faces keep their label and role.
   */
  /**
   * Mesh boolean operation (`'union' | 'difference' | 'intersection' | 'split'`):
   * - `'split'` retains both closed pieces (the difference and the shared volume, role `piece` when labeled) and cut-face provenance (`cutB`).
   * - Through-cuts preserve target material slots and bevel border targets.
   */
  boolean(
    kind: BooleanOperation,
    operand: Model | Uint8Array | FaceSelector,
    options: BooleanOptions = {},
  ): OpReport {
    return executeModelBoolean<Model>(
      {
        failed: this.failure !== undefined,
        context: { tolerance: this.tolerance, ...this.computeOptions() },
        isSelf: (peer) => peer === this,
        isPeer: (x): x is Model => x instanceof Model,
        liveRustStore: () => this._liveRustStore(),
        swapRustStore: (next) => this.swapRustStore(next),
        adoptPeerSurfaces: (part) => this.adoptPeerSurfaces(part),
        runRust: (op, args, placement, body) =>
          this.runRust(op, args, placement as Placement, body),
      },
      kind,
      operand,
      options,
    );
  }

  // ---- voxels, simplification and remeshing (compute jobs voxel / remesh) -------------

  /**
   * QEM simplification of faces (default all) to `targetFaces` triangles or until a
   * collapse would exceed `maxError`. Triangles keep their face's label, role, tags,
   * material and flags; `preserve` keeps boundaries, sharp edges, label and material
   * borders and UV seams as curves (default all true). Hausdorff distance and volume
   * change are in the info diagnostic.
   */
  simplify(faces: FaceSelector | undefined, options: SimplifyOptions): OpReport {
    const ctx = this.processContext();
    return this.runRustSwap('simplify', faces, options, (store, ids, diagnostics) =>
      simplifyOnRustStore(store, ids, options, ctx, diagnostics),
    );
  }

  /**
   * Isotropic remeshing of faces (default all) toward `targetEdgeLength` (Botsch-Kobbelt
   * split / collapse / valence flip / tangential smoothing, reprojected onto the input),
   * with the same `preserve` constraints as simplify.
   */
  remesh(faces: FaceSelector | undefined, options: RemeshOptions): OpReport {
    const ctx = this.processContext();
    return this.runRustSwap('remesh', faces, options, (store, ids, diagnostics) =>
      remeshOnRustStore(store, ids, options, ctx, diagnostics),
    );
  }

  /**
   * Voxel operations (compute job `voxel`). Their surfaces are new geometry: faces
   * get the operation's label with role `surface`, and the tags and material slot of
   * their nearest source face; corner values, edge intent and source labels are lost.
   */
  readonly voxel = createModelVoxelOps({
    processContext: () => this.processContext(),
    runRust: (op, args, placement, body) => this.runRust(op, args, placement as Placement, body),
    runRustSelected: (op, faces, args, body) =>
      this.runRustSelected(op, faces, args as Placement, body),
    runRustSwap: (op, faces, options, body) =>
      this.runRustSwap(op, faces, options as Placement, body),
  });

  private runRustSwap(
    op: string,
    faces: FaceSelector | undefined,
    options: object,
    body: (
      store: RustEditMeshStore,
      ids: number[],
      diagnostics: OpDiagnostic[],
      attribution: Attribution,
    ) => Result<{ readonly next: RustEditMeshStore; readonly roles: RoleCounts }, ModelingError>,
  ): OpReport {
    const placement = options as Placement;
    const runBody = (
      store: RustEditMeshStore,
      ids: number[],
      diagnostics: OpDiagnostic[],
      attribution: Attribution,
    ): Result<RoleCounts, ModelingError> => {
      const res = body(store, ids, diagnostics, attribution);
      if (!res.ok) return res;
      this.swapRustStore(res.value.next);
      return ok(res.value.roles);
    };
    if (faces === undefined) {
      return this.runRust(op, options, placement, (store, attribution, diagnostics) =>
        runBody(store, liveFaceIds(store), diagnostics, attribution),
      );
    }
    return this.runRustSelected(op, faces, placement, (store, ids, diagnostics, attribution) =>
      runBody(store, ids, diagnostics, attribution),
    );
  }

  private processContext(): ProcessContext {
    return { tolerance: this.tolerance, faceBudget: this.faceBudget, ...this.computeOptions() };
  }

  readonly cleanup = {
    /**
     * Merge coplanar adjacent faces with identical attributes into hole-free n-gons and
     * drop collinear vertices (design 8, the boolean's return to face regions).
     */
    planar: (faces?: FaceSelector): OpReport => {
      return this.runRust(
        'cleanup.planar',
        faces === undefined ? {} : { selector: faces.description },
        {},
        (s) => rustCleanupPlanar(s, faces, this.tolerance),
      );
    },
    /**
     * Pair adjacent triangles (default all faces) into quads: an edge without intent
     * (sharp, seam) between triangles of equal attributes and continuous corner values
     * joins when their normals are within `maxAngle` (default 15 degrees), the quad is
     * convex with every corner under 170 degrees, and its diagonals lie within
     * `maxPlanarity` (default 0.02) of the longer diagonal of each other; triangles with
     * the fewest candidates pair first. The info reports the quad area ratio, planarity
     * p99 and valence.
     */
    quads: (faces?: FaceSelector, options: QuadOptions = {}): OpReport => {
      return this.runRust(
        'cleanup.quads',
        faces === undefined ? options : { selector: faces.description, ...options },
        {},
        (s, _attribution, diagnostics) => rustCleanupQuads(s, faces, options, diagnostics),
      );
    },
    /**
     * Collapse sliver faces (default all) narrower than `width` meters: each sliver goes
     * whole or not at all, its short edges merging at the least-squares meet of the
     * planes around them, only where every neighbour stays planar, oriented, simple and
     * manifold, and needles only into a neighbour whose plane holds their apex. Local: no
     * other face is retriangulated. Reports removed and kept slivers; `quiet` turns
     * finding none into an info instead of `model-op-no-effect`.
     */
    slivers: (
      faces: FaceSelector | undefined,
      options: { readonly width: number; readonly quiet?: boolean },
    ): OpReport => {
      return this.runRust(
        'cleanup.slivers',
        faces === undefined ? options : { selector: faces.description, ...options },
        {},
        (s, _attribution, diagnostics, repair) =>
          rustCleanupSlivers(s, faces, options, this.tolerance, diagnostics, repair),
      );
    },
    /**
     * Even out a triangle tiling (default all faces): flips toward
     * Delaunay that raise the smallest angle (caps first) and collapses of the shortest edge
     * of triangles above `maxAspect`, within `maxError` of the input and, with `clearance`,
     * off other surfaces (`TilingOptions`); a remesh job like simplify.
     */
    tiling: (faces: FaceSelector | undefined, options: TilingOptions): OpReport => {
      const ctx = this.processContext();
      return this.runRustSwap('cleanup.tiling', faces, options, (store, ids, diagnostics) =>
        cleanupTilingOnRustStore(store, ids, options, ctx, diagnostics),
      );
    },
  };

  /** Insert boundary vertices that lie on other boundary edges (default distance: tolerance). */
  resolveTJunctions(options: { readonly distance?: number } = {}): OpReport {
    return this.runRust('resolveTJunctions', options, {}, (s, _attribution, _diagnostics, repair) =>
      rustResolveTJunctions(s, options.distance ?? this.tolerance, repair),
    );
  }

  /**
   * Stitch two facing boundary edge sequences: vertices are matched by arc length
   * (missing ones are inserted) and merged at their midpoints.
   */
  weldEdgeSequence(edges: EdgeSelector, options: { readonly maxDistance?: number } = {}): OpReport {
    return this.runRustSelected(
      'weldEdgeSequence',
      edges,
      options,
      (store, ids, _diagnostics, _attribution, repair) =>
        rustWeldEdgeSequence(store, ids, options.maxDistance ?? Infinity, repair),
    );
  }

  // ---- intent and attributes ------------------------------------------------------

  /**
   * Set domain-scoped attributes on faces (`tag`, `material`, `color`, `role`, `float`, `bakeGroups`)
   * or edges (`sharp`, `crease`, `seam`). Validates every field and domain compatibility up front
   * before committing atomically.
   */
  attributes(
    selection: FaceSelector | ModelBoundSelection<'face'>,
    changes: FaceAttributeChanges,
  ): OpReport;
  attributes(
    selection: EdgeSelector | ModelBoundSelection<'edge'>,
    changes: EdgeAttributeChanges,
  ): OpReport;
  attributes(
    selection: FaceSelector | EdgeSelector | ModelBoundSelection<'face' | 'edge'>,
    changes: AttributeChanges,
  ): OpReport {
    const recordedChanges =
      changes !== null &&
      typeof changes === 'object' &&
      'crease' in changes &&
      (changes as EdgeAttributeChanges).crease === Infinity
        ? { ...changes, crease: 'Infinity' }
        : changes;
    if (!(selection instanceof Selector)) {
      return this.runRustBoundSelected(
        'attributes',
        selection,
        { changes: recordedChanges },
        (store, ids, diagnostics) =>
          applyModelAttributes(store, selection.domain, ids, changes, diagnostics),
      );
    }
    return this.runRustSelected(
      'attributes',
      selection,
      { changes: recordedChanges },
      (store, ids, diagnostics) =>
        applyModelAttributes(store, selection.domain, ids, changes, diagnostics),
    );
  }

  readonly uv = createModelUvOps({
    getTolerance: () => this.tolerance,
    liveRustStore: () => this._liveRustStore(),
    uvContext: () => this.uvContext(),
    runRust: (op, args, placement, body) => this.runRust(op, args, placement as Placement, body),
  });

  private uvContext(): UvContext {
    return {
      tolerance: this.tolerance,
      policy: this.compute,
      ...(this.native === undefined ? {} : { native: this.native }),
      ...(this.signal === undefined ? {} : { signal: this.signal }),
      ...(this.workBudget === undefined ? {} : { budget: this.workBudget }),
    };
  }

  // ---- queries ---------------------------------------------------------------------

  private readMirrorFromStore(store: RustEditMeshStore): EditMesh {
    const projected = projectMutableMeshFromStore(store);
    if (!projected.ok) throw projected.error;
    return projected.value;
  }

  /** Number of elements the selector matches now; 0 once the session is poisoned. */
  count(selector: FaceSelector | EdgeSelector | VertSelector): number {
    if (this.failure !== undefined) return 0;
    if (selector.invalid() !== undefined) return 0;
    const ensured = this.ensureRustStore();
    if (!ensured.ok) return 0;
    const store = ensured.value;
    if (selector.isPureAst()) {
      const res = store.evaluateSelector(selector);
      if (res.ok) return res.value.length;
    }
    return selector.evaluate(this.readMirrorFromStore(store)).length;
  }

  /**
   * Triangle tiling quality of faces (default all): aspect, smallest angle, interior valence
   * and neighbour size ratio against `limits` (default the R5 faceting thresholds); see
   * `MeshQualityReport`. `validate({ quality })` gates named parts with it. With `flow` it also
   * measures how the triangles' long edges follow the guides (`flowP75`, `flowSkipped`; with a
   * guide's `border`, the border rows apart and `flowBorderShare`).
   */
  meshQuality(
    faces?: FaceSelector,
    limits?: Partial<MeshQualityLimits>,
    options: { readonly flow?: readonly FlowGuide[] } = {},
  ): Result<MeshQualityReport, ModelingError> {
    if (this.failure !== undefined) return err(this.failure);
    const ensured = this.ensureRustStore();
    if (!ensured.ok) return ensured;
    const store = ensured.value;
    if (options.flow === undefined || options.flow.length === 0) {
      let resolvedIds: readonly number[] | undefined;
      if (faces !== undefined) {
        const ids = faces.isPureAst()
          ? store.resolveSelector(faces)
          : resolveAuthorSelector(store, faces);
        if (!ids.ok) return ids;
        resolvedIds = ids.value;
      }
      return rustStoreMeshQuality(store, resolvedIds, limits);
    }
    const mesh = this.readMirrorFromStore(store);
    const ids = (faces ?? sel.all()).resolve(mesh);
    if (!ids.ok) return ids;
    const flow = resolveFlowGuides(mesh, options.flow);
    if (!flow.ok) return flow;
    return meshQuality(mesh, ids.value, limits, flow.value);
  }

  /**
   * Axis-aligned bounds of the vertices the selector touches. A poisoned session
   * returns its first failure instead of stale numbers; an empty selection is
   * `model-selection-empty`.
   */
  bounds(
    selector: FaceSelector | EdgeSelector | VertSelector,
  ): Result<{ readonly min: Tuple3; readonly max: Tuple3 }, ModelingError> {
    if (this.failure !== undefined) return err(this.failure);
    const ensured = this.ensureRustStore();
    if (!ensured.ok) return ensured;
    const store = ensured.value;
    const resolved = selector.isPureAst()
      ? store.resolveSelector(selector)
      : resolveAuthorSelector(store, selector);
    if (!resolved.ok) return resolved;
    const v = store.views();
    const vertices = new Set<number>();
    for (const id of resolved.value) {
      if (selector.domain === 'face') {
        const start = v.fHalf[id] ?? -1;
        let h = start;
        if (h >= 0) {
          do {
            vertices.add(v.hVert[h] ?? 0);
            h = v.hNext[h] ?? -1;
          } while (h >= 0 && h !== start);
        }
      } else if (selector.domain === 'edge') {
        vertices.add(v.hVert[id * 2] ?? 0);
        vertices.add(v.hVert[id * 2 + 1] ?? 0);
      } else {
        vertices.add(id);
      }
    }
    const min: Tuple3 = [Infinity, Infinity, Infinity];
    const max: Tuple3 = [-Infinity, -Infinity, -Infinity];
    for (const vi of vertices) {
      const base = vi * 3;
      for (let k = 0; k < 3; k++) {
        const coord = v.pos[base + k] as number;
        min[k] = Math.min(min[k] as number, coord);
        max[k] = Math.max(max[k] as number, coord);
      }
    }
    return ok({ min, max });
  }

  /** Kernel invariants and asset-quality facts; `options` enables thickness and unique-UV checks. */
  validate(options: ValidateOptions = {}): ValidationReport {
    if (this.failure !== undefined) {
      const site = this.failure.detail?.site as { readonly opIndex?: number } | undefined;
      const cause = {
        code: this.failure.code,
        ...(site?.opIndex === undefined ? {} : { opIndex: site.opIndex }),
      };
      const counts =
        this.rustStore !== undefined
          ? rustValidationCounts(this.rustStore)
          : EMPTY_VALIDATION_COUNTS;
      return poisonedReport(counts, cause);
    }
    const report = this.validateChecks(options);
    if (options.strict === undefined || options.strict === false) return report;
    const gated = new Set<string>(options.strict === true ? STRICT_QUALITY_CODES : options.strict);
    const failing = report.issues.some((i) => i.severity === 'warn' && gated.has(i.code));
    return failing ? { ...report, pass: false } : report;
  }

  private validationInputs(mesh: EditMesh): ValidationInputs {
    return {
      mesh,
      tolerance: this.tolerance,
      entries: this.entries,
      drawings: this.drawings,
      surfaces: this.surfaces,
      featureLines: this.featureLines,
      qualitySources: this.qualitySources,
      layouts: this.layouts,
    };
  }

  private validateChecks(options: ValidateOptions): ValidationReport {
    const ensured = this.ensureRustStore();
    if (!ensured.ok) {
      throw ensured.error;
    }
    const store = ensured.value;
    if (canValidateCoreOptionsInRust(options)) {
      return runHybridRustValidate(
        store,
        options,
        {
          tolerance: this.tolerance,
          entries: this.entries,
          drawings: this.drawings,
          surfaces: this.surfaces,
          featureLines: this.featureLines,
          qualitySources: this.qualitySources,
          layouts: this.layouts,
        },
        () => this.readMirrorFromStore(store),
      );
    }
    return runValidationChecks(this.validationInputs(this.readMirrorFromStore(store)), options);
  }

  /**
   * Audit part roles by geometric visibility (BK64): from a sphere of viewpoints, how much of
   * each part can be seen, and which `detail` / `tool` parts show or `form` parts are hidden.
   * Does not change the session.
   */
  auditVisibility(
    options: VisibilityOptions & { readonly faces?: FaceSelector } = {},
  ): Result<VisibilityAudit, ModelingError> {
    if (this.failure !== undefined) return err(this.failure);
    const ensured = this.ensureRustStore();
    if (!ensured.ok) return ensured;
    const store = ensured.value;
    let resolvedIds: readonly number[] | undefined;
    if (options.faces !== undefined) {
      const ids = options.faces.isPureAst()
        ? store.resolveSelector(options.faces)
        : resolveAuthorSelector(store, options.faces);
      if (!ids.ok) return ids;
      resolvedIds = ids.value;
    }
    return rustStoreAuditVisibility(store, resolvedIds, options);
  }

  /**
   * Measure how well the UV seams of a channel are hidden from a sphere of viewpoints
   * (see `measureSeamVisibility`). Does not change the session.
   */
  seamVisibility(options: SeamVisibilityOptions = {}): Result<SeamVisibilityReport, ModelingError> {
    if (this.failure !== undefined) return err(this.failure);
    const ensured = this.ensureRustStore();
    if (!ensured.ok) return ensured;
    return rustStoreSeamVisibility(ensured.value, options);
  }

  /**
   * Measure shut lines against a DTS table (gap on the theoretical line, visual gap,
   * flush, parallelism, symmetry; see `measureShutLines`). Does not change the session.
   */
  private inspectTail() {
    return {
      ...(this.output === undefined ? {} : { output: this.output }),
      ...(this.exportedNormals === undefined ? {} : { normals: this.exportedNormals }),
      ...(this.failure === undefined ? {} : { poisoned: this.failure }),
      journal: this.entries,
    };
  }

  inspect(): ModelInspection {
    const store = this.rustStore;
    if (store === undefined) {
      return {
        faces: 0,
        edges: 0,
        vertices: 0,
        tags: [],
        labels: [],
        materials: ['Default'],
        roles: { form: 0, detail: 0, tool: 0, float: 0 },
        ...this.inspectTail(),
      };
    }
    const { labels, roles } = summarizeStoreFaces(store);
    return {
      faces: store.faceCount,
      edges: store.edgeCount,
      vertices: store.vertexCount,
      tags: [...store.tagNames],
      labels,
      materials: [...store.materialNames],
      roles,
      ...this.inspectTail(),
    };
  }

  /**
   * Canonical FXEM bytes of the current mesh. A poisoned session's bytes are its partial
   * state: used as an operand (append, array, booleans, shrinkwrap), they fail with the
   * session's first failure instead of adding partial geometry.
   */
  snapshot(): Uint8Array {
    const store = this.ensureRustStore().unwrap();
    const bytes = encodeRustStoreFxem(store);
    if (this.failure !== undefined) notePoisonedSnapshot(bytes, this.failure);
    return bytes;
  }

  /**
   * Run `body` and roll the mesh back when it fails. Costs one full copy of the
   * mesh; use it only where a failure should choose another construction path.
   * Cancellation and an exceeded budget end the build instead (design 7.2): they
   * stay poisoned, with no rollback.
   */
  try(body: (model: Model) => void): Result<void, ModelingError> {
    if (this.failure !== undefined) return err(this.failure);
    const saved = this.captureState();
    let restored = false;
    try {
      let thrown: ModelingError | undefined;
      try {
        body(this);
      } catch (cause) {
        if (cause instanceof InvariantError) throw cause;
        thrown = internalError({ op: 'try', opIndex: this.entries.length }, cause);
      }
      const cause = thrown ?? this.poisoned;
      if (cause === undefined) return ok(undefined);
      if (
        thrown === undefined &&
        (cause.code === 'model-cancelled' || cause.code === 'model-work-budget')
      )
        return err(cause);
      this.restoreState(saved);
      restored = true;
      return err(cause);
    } finally {
      if (!restored) this.releaseState(saved);
    }
  }

  private releaseState(state: SessionState): void {
    this.releaseRustSnapshot(state.rust);
  }

  /** Everything an operation can change, for rollback by `try()` and the operation boundary. */
  private captureState(): SessionState {
    const store = this.ensureRustStore().unwrap();
    const rust: RustSessionSnapshot = {
      store,
      token: store.takeSnapshot(),
      names: {
        tags: [...store.tagNames],
        labels: [...store.labelNames],
        roles: [...store.roleNames],
        materials: [...store.materialNames],
      },
    };
    this.retainRustSnapshot(store);
    return {
      rust,
      generations: this.generations,
      storeReplaceEpoch: this.storeReplaceEpoch,
      rustMutationEpoch: this.rustMutationEpoch,
      failure: this.failure,
      entries: this.entries.length,
      checkpoints: this.checkpoints.length,
      steps: this.steps.length,
      stepBytes: this.stepBytes,
      drawings: [...this.drawings],
      contours: [...this.contours],
      surfaces: [...this.surfaces],
      featureLines: [...this.featureLines],
      qualitySources: new Map(this.qualitySources),
      layouts: this.layouts.map((layout) => ({ layout, fields: { ...layout } })),
      provenance: this.provenance,
      output: this.output,
      normals: this.exportedNormals,
    };
  }

  private restoreState(state: SessionState): void {
    const { store, token, names } = state.rust;
    if (this.rustStore !== undefined && this.rustStore !== store) {
      this.disposeRustStoreIfUnheld(this.rustStore);
    }
    store.restoreSnapshot(token);
    const namesChanged =
      store.tagNames.length !== names.tags.length ||
      store.labelNames.length !== names.labels.length ||
      store.roleNames.length !== names.roles.length ||
      store.materialNames.length !== names.materials.length;
    if (namesChanged) {
      const cloned = store.rustMesh.clone();
      if (!cloned.ok) throw new Error(cloned.error.reason);
      const fresh = new RustEditMeshStore(cloned.value);
      fresh.registerRustNames(names);
      this.rustStore = fresh;
    } else {
      this.rustStore = store;
    }
    this.rustMutationEpoch = state.rustMutationEpoch;
    this.generations = state.generations;
    this.storeReplaceEpoch = state.storeReplaceEpoch;
    this.releaseRustSnapshot(state.rust);
    this.failure = state.failure;
    this.entries.splice(state.entries);
    this.checkpoints.splice(state.checkpoints);
    this.steps.splice(state.steps);
    this.stepBytes = state.stepBytes;
    replaceAll(this.drawings, state.drawings);
    replaceAll(this.contours, state.contours);
    replaceAll(this.surfaces, state.surfaces);
    replaceAll(this.featureLines, state.featureLines);
    this.qualitySources.clear();
    for (const [key, value] of state.qualitySources) this.qualitySources.set(key, value);
    this.layouts.length = 0;
    for (const { layout, fields } of state.layouts) {
      delete layout.built;
      delete layout.corners;
      delete layout.fits;
      Object.assign(layout, fields);
      this.layouts.push(layout);
    }
    this.provenance = state.provenance;
    this.output = state.output;
    this.exportedNormals = state.normals;
  }

  /** @internal Mesh and rig finish share one successful shading policy for inspection. */
  _recordExportNormals(normals: NormalMode): void {
    this.exportedNormals = { ...normals };
  }

  // ---- output -----------------------------------------------------------------------

  /** Export the compacted mesh with its report. */
  toMesh(
    options: ExportOptions = {},
  ): Result<
    { readonly mesh: MeshAsset; readonly report: ExportReport; readonly sidecar: ExportSidecar },
    ModelingError
  > {
    if (this.failure !== undefined) return err(this.failure);
    const ensured = this.ensureRustStore();
    if (!ensured.ok) return ensured;
    const effectiveOptions =
      options.normals?.mode === 'surface'
        ? { ...options, surfaces: this.surfaces, domain: options.domain ?? 'domain' }
        : options;
    const exported = rustStoreExportMesh(ensured.value, effectiveOptions, true);
    if (!exported.ok) return exported;
    if (this.captured) this.provenance = exported.value.sidecar;
    return ok(exported.value);
  }

  /** Export the mesh with its used Pack materials, or just the mesh when no palette is supplied. */
  finish(
    options: MaterialFinishOptions,
  ): Result<Readonly<Record<string, MeshAsset | MaterialAsset>>, ModelingError>;
  finish(options: FinishOptions): Result<Readonly<Record<string, MeshAsset>>, ModelingError>;
  finish(
    options: FinishOptions | MaterialFinishOptions,
  ): Result<Readonly<Record<string, MeshAsset | MaterialAsset>>, ModelingError> {
    if (!/^[a-z0-9][a-z0-9_.-]*$/.test(options.key)) {
      return err(
        modelingError('model-invalid-argument', 'key is a lowercase source key segment', {
          key: options.key,
        }),
      );
    }
    const exported = this.toMesh(options);
    if (!exported.ok) {
      const cause = exported.error;
      if (cause === this.failure) return exported;
      return err(
        modelingError(
          cause.code,
          cause.expected,
          { output: `mesh/${options.key}`, ...cause.detail },
          cause.hint,
        ),
      );
    }
    const key = `mesh/${options.key}`;
    const mesh = exported.value.mesh;
    const outputs: Record<string, MeshAsset | MaterialAsset> = { [key]: mesh };
    if ('materials' in options) {
      const slots = [];
      for (const slot of mesh.materialSlots) {
        const name = slot.slotName;
        const material = options.materials[name];
        const sourceKey = typeof material === 'string' ? material : `material/${name}`;
        if (
          !isValidPackSourceKey(sourceKey) ||
          !Object.hasOwn(options.materials, name) ||
          (typeof material !== 'string' && material?.kind !== 'material')
        ) {
          return err(
            modelingError(
              'model-invalid-argument',
              'each used slot names a material with a valid Pack source key',
              { output: key, slot: name },
            ),
          );
        }
        if (typeof material !== 'string') outputs[sourceKey] = material;
        slots.push({ ...slot, defaultMaterial: AssetGuid.derive(options.packageId, sourceKey) });
      }
      outputs[key] = { ...mesh, materialSlots: slots };
    }
    this._recordExportNormals(options.normals ?? { mode: 'weighted' });
    this.output = key;
    return ok(outputs);
  }

  private describeOperand(operand: Model | Uint8Array | FaceSelector | undefined): unknown {
    return operand instanceof Selector
      ? { selector: operand.description }
      : operand instanceof Model
        ? 'session'
        : operand instanceof Uint8Array
          ? `fxem(${operand.length} bytes)`
          : operand;
  }

  /** @internal Policy, native backend, signal and budget of this session's compute jobs. */
  get computeContext(): ComputeOptions & { readonly policy: ComputePolicy } {
    return this.computeOptions();
  }

  private computeOptions(): ComputeOptions & { readonly policy: ComputePolicy } {
    return {
      policy: this.compute,
      ...(this.native === undefined ? {} : { native: this.native }),
      ...(this.signal === undefined ? {} : { signal: this.signal }),
      ...(this.workBudget === undefined ? {} : { budget: this.workBudget }),
    };
  }

  /** Only package recipes import the symbol that grants access to the kernel host. */
  [INTERNAL_MODEL_KERNEL](
    exec: (host: InternalModelKernelHost, unwrappedPeer?: Model) => OpReport,
    selectorOrPeer?: Selector<Domain> | Model,
  ): OpReport {
    const host: InternalModelKernelHost = {
      tolerance: this.tolerance,
      faceBudget: this.faceBudget,
      workBudget: this.workBudget,
      contours: this.contours,
      drawings: this.drawings,
      peerRustOperand: (other) => this.peerRustOperand(other),
      adoptPeerSurfaces: (part, transformPoint) => this.adoptPeerSurfaces(part, transformPoint),
      runRust: (op, args, placement, body) => this.runRust(op, args, placement, body),
      runRustSelected: (op, selector, args, body) => this.runRustSelected(op, selector, args, body),
      runMeta: (op, args, placement, body) => this.runMeta(op, args, placement, body),
    };
    return exec(host, selectorOrPeer instanceof Model ? selectorOrPeer : undefined);
  }

  private boundSelectionIds<D extends Domain>(
    store: RustEditMeshStore,
    bound: ModelBoundSelection<D>,
    expectedEpoch: number,
  ): Result<readonly number[], ModelingError> {
    if (
      bound === null ||
      typeof bound !== 'object' ||
      typeof bound.modelId !== 'number' ||
      typeof bound.version !== 'number' ||
      !Array.isArray(bound.ids)
    ) {
      return err(
        modelingError(
          'model-invalid-argument',
          'selection is a Selector or ModelBoundSelection',
          {},
        ),
      );
    }
    const activeLabels = store.labelNames.filter((lbl) => lbl.length > 0);
    if (bound.modelId !== this.modelId) {
      return err(
        modelingError(
          'model-precondition',
          'bound selection belongs to this modeling session',
          {
            reason: 'cross-model-selection',
            expectedModelId: this.modelId,
            selectionModelId: bound.modelId,
            domain: bound.domain,
            ids: bound.ids,
            reselectParts: [...store.tagNames],
            reselectLabels: activeLabels,
          },
          'resolve the selector on the target Model session instead of reusing another model selection',
        ),
      );
    }
    if (bound.version !== expectedEpoch) {
      return err(
        modelingError(
          'model-precondition',
          'bound selection version matches current session version; reselect affected parts',
          {
            reason: 'stale-selection',
            expectedVersion: expectedEpoch,
            selectionVersion: bound.version,
            domain: bound.domain,
            reselectParts: [...store.tagNames],
            reselectLabels: activeLabels,
          },
          're-evaluate the selector at the current session version',
        ),
      );
    }
    if (bound.ids.length === 0) {
      return err(
        modelingError(
          'model-selection-empty',
          `localized modification requires at least one selected ${bound.domain} (${bound.description})`,
          {
            selector: bound.description,
            domain: bound.domain,
            matched: 0,
            reason: 'empty-local-selection',
            candidates: [],
          },
        ),
      );
    }
    return ok(bound.ids);
  }

  private runRustBoundSelected(
    op: string,
    bound: ModelBoundSelection<'face' | 'edge'>,
    args: object,
    body: (
      store: RustEditMeshStore,
      ids: number[],
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport {
    const expectedEpoch = this.rustMutationEpoch;
    let ids: number[] = [];
    return this.runRust(
      op,
      { selector: bound?.description ?? 'bound', ...args },
      {},
      (store, _attr, diagnostics) => body(store, ids, diagnostics),
      () => {
        const ensured = this.ensureRustStore();
        if (!ensured.ok) return ensured;
        const checked = this.boundSelectionIds(ensured.value, bound, expectedEpoch);
        if (!checked.ok) return checked;
        ids = [...checked.value];
        return ensured;
      },
    );
  }

  private runRustBoundVertices(
    op: string,
    bound: ModelBoundSelection<'face' | 'vert'>,
    args: object,
    body: (
      store: RustEditMeshStore,
      verts: number[],
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport {
    const expectedEpoch = this.rustMutationEpoch;
    let verts: number[] = [];
    return this.runRust(
      op,
      { selector: bound?.description ?? 'bound', ...args },
      {},
      (store, _attr, diagnostics) => body(store, verts, diagnostics),
      () => {
        const ensured = this.ensureRustStore();
        if (!ensured.ok) return ensured;
        const store = ensured.value;
        const checked = this.boundSelectionIds(store, bound, expectedEpoch);
        if (!checked.ok) return checked;
        if (bound.domain === 'vert') {
          verts = [...checked.value];
          return ensured;
        }
        const v = store.views();
        const seen = new Set<number>();
        for (const f of checked.value) {
          const start = v.fHalf[f] ?? -1;
          let h = start;
          if (h < 0) continue;
          do {
            seen.add(v.hVert[h] ?? 0);
            h = v.hNext[h] ?? -1;
          } while (h >= 0 && h !== start);
        }
        verts = [...seen].sort((a, b) => a - b);
        return ensured;
      },
    );
  }

  private prepareRustSelection(
    selector: Selector<Domain>,
    accept: (store: RustEditMeshStore, ids: number[]) => void,
    allowEmpty = false,
  ): Result<RustEditMeshStore, ModelingError> {
    const log: SelectorLog = { uses: [], truncated: false };
    this.selectorLog = log;
    return recordSelectors(log, () => {
      const ensured = this.ensureRustStore();
      if (!ensured.ok) return ensured;
      const store = ensured.value;
      const selected = resolveOnRustStore(store, selector, log);
      if (!selected.ok) return selected;
      if (!allowEmpty && selected.value.length === 0) {
        const target = extractSelectorTargets(selector.ast);
        return err(
          modelingError(
            'model-selection-empty',
            `localized modification requires at least one selected ${selector.domain} (${selector.description})`,
            {
              selector: selector.description,
              domain: selector.domain,
              expectedCardinality: selector.cardinality,
              matched: 0,
              reason: 'empty-local-selection',
              ...(target === undefined ? {} : { target }),
              candidates: [],
              ...rustEmptySelectionHints(store, selector.description),
            },
          ),
        );
      }
      accept(store, selected.value);
      return ensured;
    });
  }

  private runRustVertices(
    op: string,
    target: FaceSelector | VertSelector,
    args: object,
    body: (
      store: RustEditMeshStore,
      verts: number[],
      diagnostics: OpDiagnostic[],
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport {
    let verts: number[] = [];
    return this.runRust(
      op,
      { selector: target.description, ...args },
      {},
      (store, _attr, diagnostics) => body(store, verts, diagnostics),
      () =>
        this.prepareRustSelection(target, (store, facesOrVerts) => {
          if (target.domain === 'vert') {
            verts = facesOrVerts;
            return;
          }
          const v = store.views();
          const seen = new Set<number>();
          for (const f of facesOrVerts) {
            const start = v.fHalf[f] ?? -1;
            let h = start;
            if (h < 0) continue;
            do {
              seen.add(v.hVert[h] ?? 0);
              h = v.hNext[h] ?? -1;
            } while (h >= 0 && h !== start);
          }
          verts = [...seen].sort((a, b) => a - b);
        }),
    );
  }

  private runRustSelected(
    op: string,
    selector: Selector<'face' | 'edge'>,
    args: object,
    body: (
      store: RustEditMeshStore,
      ids: number[],
      diagnostics: OpDiagnostic[],
      attribution: Attribution,
      repair: RepairSink,
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport {
    let ids: number[] = [];
    return this.runRust(
      op,
      { selector: selector.description, ...args },
      args as Placement,
      (store, attr, diagnostics, repair) => body(store, ids, diagnostics, attr, repair),
      () =>
        this.prepareRustSelection(
          selector,
          (_store, selected) => {
            ids = selected;
          },
          op === 'delete',
        ),
    );
  }

  private finalizeOpOutcome(
    base: { op: string; opIndex: number; label?: string },
    args: unknown,
    before: number,
    started: number,
    outcome: Result<RoleCounts, ModelingError>,
    diagnostics: readonly OpDiagnostic[],
    repairReport?: RepairReport,
  ): OpReport {
    if (!outcome.ok) {
      const cause = outcome.error;
      const safeArgs = sanitizeFailureArgs(args);
      const causeTarget = cause.detail?.target as
        | { readonly tags?: readonly string[]; readonly labels?: readonly string[] }
        | undefined;
      const argRec =
        args !== null && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
      const inferredPart =
        base.label ??
        causeTarget?.tags?.[0] ??
        causeTarget?.labels?.[0] ??
        (typeof argRec?.tag === 'string' ? argRec.tag : undefined) ??
        (typeof argRec?.label === 'string' ? argRec.label : undefined);
      const failure = modelingError(
        cause.code,
        cause.expected,
        {
          ...(inferredPart === undefined ? {} : { part: inferredPart }),
          ...(safeArgs === undefined ? {} : { args: safeArgs }),
          expectedRange: {
            cardinality: cause.detail?.expectedCardinality ?? null,
            ...(causeTarget === undefined ? {} : { target: causeTarget }),
          },
          candidates: Array.isArray(cause.detail?.candidates) ? cause.detail.candidates : [],
          outputRange: {
            faces: [0, this.activeFaceCount()],
            vertices: [0, this.activeVertexCount()],
          },
          outputSegments: summarizeFailureOutputSegments(this.rustStore),
          reproSlice: this.entries.slice(Math.max(0, base.opIndex - 4)).map((entry) => ({
            opIndex: entry.opIndex,
            op: entry.op,
            ...(entry.label === undefined ? {} : { label: entry.label }),
            status: entry.status,
          })),
          ...cause.detail,
          site: base,
        },
        cause.hint,
      );
      this.failure = failure;
      return this.record(base, args, 'failed', {}, before, started, failure, diagnostics);
    }
    const roles = outcome.value;
    const currentFaces = this.activeFaceCount();
    if (currentFaces > this.faceBudget) {
      const failure = modelingError(
        'model-work-budget',
        `the mesh stays within ${this.faceBudget} faces`,
        { site: base, faces: currentFaces },
      );
      this.failure = failure;
      return this.record(base, args, 'failed', roles, before, started, failure, diagnostics);
    }
    if (PRODUCING_OPS.has(base.op)) {
      const produced = Object.values(roles).reduce((sum, n) => sum + n, 0);
      if (produced === 0) {
        const failure = modelingError(
          'model-op-no-effect',
          `${base.op} produces at least one face`,
          { site: base },
        );
        this.failure = failure;
        return this.record(base, args, 'failed', roles, before, started, failure, diagnostics);
      }
    }
    return this.record(
      base,
      args,
      'ok',
      roles,
      before,
      started,
      undefined,
      diagnostics,
      repairReport,
    );
  }

  private runRust(
    op: string,
    args: unknown,
    placement: Placement,
    body: (
      store: RustEditMeshStore,
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
      repair: RepairSink,
    ) => Result<RoleCounts, ModelingError>,
    prepareStore = () => this.ensureRustStore(),
  ): OpReport {
    const opIndex = this.entries.length;
    const label = placement.label;
    const before = this.activeTopologyStamp();
    const started = now();
    const base = { op, opIndex, ...(label === undefined ? {} : { label }) };
    if (this.failure !== undefined) {
      return this.record(base, args, 'skipped', {}, before, started);
    }
    if (this.signal?.aborted === true) {
      const failure = modelingError('model-cancelled', 'the build is not cancelled', {
        site: base,
      });
      this.failure = failure;
      return this.record(base, args, 'failed', {}, before, started, failure);
    }
    const diagnostics: OpDiagnostic[] = [];
    let repairReport: RepairReport | undefined;
    const repair: RepairSink = (report) => {
      repairReport = report;
    };
    const captureRollback = this.rollbackOnInternal ?? (this.captured || invariantChecksEnabled());
    const saved = captureRollback ? this.captureState() : undefined;
    let outcome: Result<RoleCounts, ModelingError>;
    let restored = false;
    try {
      try {
        const storeRes = prepareStore();
        outcome = storeRes.ok
          ? body(
              storeRes.value,
              this.rustAttribution(storeRes.value, placement),
              diagnostics,
              repair,
            )
          : storeRes;
      } catch (cause) {
        if (cause instanceof InvariantError) throw cause;
        outcome = err(internalError(base, cause));
      }
      if (!outcome.ok && outcome.error.code === 'model-internal' && saved !== undefined) {
        this.restoreState(saved);
        restored = true;
      }
    } finally {
      if (saved !== undefined && !restored) this.releaseState(saved);
    }
    if (outcome.ok) {
      this.advanceVersion();
    }
    return this.finalizeOpOutcome(base, args, before, started, outcome, diagnostics, repairReport);
  }

  private advanceVersion(): number {
    this.nextVersionId = Math.max(this.nextVersionId, this.rustMutationEpoch) + 1;
    this.rustMutationEpoch = this.nextVersionId;
    return this.rustMutationEpoch;
  }

  private runMeta(
    op: string,
    args: unknown,
    placement: Placement,
    body: (diagnostics: OpDiagnostic[]) => Result<RoleCounts, ModelingError>,
  ): OpReport {
    const opIndex = this.entries.length;
    const label = placement.label;
    const before = this.activeTopologyStamp();
    const started = now();
    const base = { op, opIndex, ...(label === undefined ? {} : { label }) };
    if (this.failure !== undefined) {
      return this.record(base, args, 'skipped', {}, before, started);
    }
    if (this.signal?.aborted === true) {
      const failure = modelingError('model-cancelled', 'the build is not cancelled', {
        site: base,
      });
      this.failure = failure;
      return this.record(base, args, 'failed', {}, before, started, failure);
    }
    const diagnostics: OpDiagnostic[] = [];
    const log: SelectorLog = { uses: [], truncated: false };
    this.selectorLog = log;
    const captureRollback = this.rollbackOnInternal ?? (this.captured || invariantChecksEnabled());
    const saved = captureRollback ? this.captureState() : undefined;
    let outcome: Result<RoleCounts, ModelingError>;
    let restored = false;
    try {
      try {
        outcome = recordSelectors(log, () => body(diagnostics));
      } catch (cause) {
        if (cause instanceof InvariantError) throw cause;
        outcome = err(internalError(base, cause));
      }
      if (!outcome.ok && outcome.error.code === 'model-internal' && saved !== undefined) {
        this.restoreState(saved);
        restored = true;
      }
    } finally {
      if (saved !== undefined && !restored) this.releaseState(saved);
    }
    return this.finalizeOpOutcome(base, args, before, started, outcome, diagnostics);
  }

  private assertInvariants(op: string, beforeTopologyStamp: number): void {
    if (this.rustStore === undefined) return;
    const sameTopology =
      this.rustStore.topologyStamp === beforeTopologyStamp && !FULL_REBUILD_INVARIANT_OPS.has(op);
    const since = sameTopology ? this.generations : undefined;
    const violations = debugValidateStore(this.rustStore, since, this.storeReplaceEpoch);
    if (violations.length > 0) throw new InvariantError(op, violations);
    this.generations = generationsOfStore(this.rustStore, this.storeReplaceEpoch);
  }

  private record(
    base: { op: string; opIndex: number; label?: string },
    args: unknown,
    status: OpStatus,
    roles: RoleCounts,
    before: number,
    started: number,
    error?: ModelingError,
    diagnostics: readonly OpDiagnostic[] = [],
    repair?: RepairReport,
  ): OpReport {
    const log = this.selectorLog;
    this.selectorLog = undefined;
    if (status === 'ok' && invariantChecksEnabled()) this.assertInvariants(base.op, before);
    const report: OpReport = {
      ...base,
      status,
      roles,
      faces: this.activeFaceCount(),
      vertices: this.activeVertexCount(),
      ...(error === undefined ? {} : { error }),
      ...(diagnostics.length === 0 ? {} : { diagnostics }),
      ...(repair === undefined ? {} : { repair }),
    };
    const source = this.captured ? authorSite() : undefined;
    if (status === 'ok' && this.capture?.steps === true && this.stepBytes <= MAX_STEP_BYTES) {
      const snapshot = this.snapshot();
      this.stepBytes += snapshot.byteLength;
      if (this.stepBytes <= MAX_STEP_BYTES) this.steps.push({ opIndex: base.opIndex, snapshot });
    }
    this.entries.push({
      ...report,
      args,
      topologyStamp: [before, this.activeTopologyStamp()],
      durationMs: now() - started,
      ...(source === undefined ? {} : { source }),
      ...(log === undefined || log.uses.length === 0 ? {} : { selectors: log.uses }),
      ...(log?.truncated === true ? { selectorsTruncated: true as const } : {}),
    });
    return report;
  }
}

const ALIVE = 0x80000000;
const FULL_REBUILD_INVARIANT_OPS = new Set([
  'boolean',
  'cutPlane',
  'transform',
  'array',
  'remesh',
  'simplify',
  'lowpoly',
  'repair',
  'subdivide',
  'mirror',
  'solidify',
  'mergeByDistance',
  'weld',
  'skin',
  'surface',
  'voxel.union',
  'voxel.offset',
  'voxel.fill',
  'hole',
  'bevel',
  'knife',
  'shell',
  'layer',
  'pipe',
  'pipeNetwork',
]);
const EMPTY_VALIDATION_COUNTS: ValidationCounts = {
  faces: 0,
  edges: 0,
  vertices: 0,
  boundaryEdges: 0,
  closed: false,
  volume: 0,
};

function summarizeStoreFaces(store: RustEditMeshStore): {
  readonly labels: { readonly label: string; readonly roles: Record<string, number> }[];
  readonly roles: { form: number; detail: number; tool: number; float: number };
} {
  const v = store.views();
  const labels = store.labelNames.slice(1).map((label) => ({
    label,
    roles: {} as Record<string, number>,
  }));
  const roles = { form: 0, detail: 0, tool: 0, float: 0 };
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    const flags = v.fFlags[f] ?? 0;
    roles[PART_ROLES[(flags & FACE_ROLE_MASK) >> FACE_ROLE_SHIFT] ?? 'form']++;
    if ((flags & FACE_FLOAT) !== 0) roles.float++;
    const label = labels[(v.fLabel[f] ?? 0) - 1];
    if (label === undefined) continue;
    const role = store.roleNames[v.fRole[f] ?? 0] ?? '';
    label.roles[role] = (label.roles[role] ?? 0) + 1;
  }
  return { labels, roles };
}

function hasCorruptHalfEdgeTopology(mesh: EditMesh): boolean {
  for (let f = 0; f < mesh.faceHighWater; f++) {
    if (!mesh.isFaceAlive(f)) continue;
    const start = mesh.fHalf[f] as number;
    if (start < 0 || start >= mesh.halfHighWater) return true;
    let h = start;
    let steps = 0;
    do {
      const next = mesh.hNext[h] as number;
      if (next < 0 || next >= mesh.halfHighWater) return true;
      if ((mesh.hPrev[next] as number) !== h) return true;
      if (!mesh.isVertexAlive(mesh.hVert[h] as number)) return true;
      if ((mesh.hVert[h ^ 1] as number) !== (mesh.hVert[next] as number)) return true;
      h = next;
      if (++steps > mesh.halfHighWater) return true;
    } while (h !== start);
  }
  return false;
}
const MAX_SELECTOR_USES = 256;
const MAX_PROVENANCE_KEYS = 16;
const SIGNATURE_LIMIT = 512;
const NORMAL_ZERO_BAND = 0.4;

function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function boundedList(keys: readonly string[]): string[] {
  if (keys.length <= MAX_PROVENANCE_KEYS) return [...keys];
  const rest = keys.slice(MAX_PROVENANCE_KEYS);
  return [...keys.slice(0, MAX_PROVENANCE_KEYS), `+${rest.length}#${fnv1a(rest.join('|'))}`];
}

function rustIncidentFaces(store: RustEditMeshStore, verts: readonly number[]): number[] {
  const v = store.views();
  const mark = new Uint8Array(v.vertexHighWater);
  for (const vert of verts) mark[vert] = 1;
  const found = new Set<number>();
  for (let h = 0; h < v.halfHighWater; h++) {
    const f = v.hFace[h] as number;
    if (
      f !== NONE &&
      mark[v.hVert[h] as number] === 1 &&
      (v.hVert[(h >> 1) * 2] as number) !== NONE
    )
      found.add(f);
  }
  return [...found].sort((a, b) => a - b);
}

function rustProvenanceCounts(
  store: RustEditMeshStore,
  domain: Domain,
  ids: readonly number[],
): string[] {
  const v = store.views();
  const roles = store.roleNames.length;
  const counts = new Int32Array(store.labelNames.length * roles);
  const bump = (idx: number) => {
    counts[idx] = (counts[idx] as number) + 1;
  };
  if (domain === 'face') {
    for (let i = 0; i < ids.length; i++) {
      const f = ids[i] as number;
      bump((v.fLabel[f] as number) * roles + (v.fRole[f] as number));
    }
  } else if (domain === 'edge') {
    for (let i = 0; i < ids.length; i++) {
      for (let side = 0; side < 2; side++) {
        const f = v.hFace[(ids[i] as number) * 2 + side] as number;
        if (f !== NONE) bump((v.fLabel[f] as number) * roles + (v.fRole[f] as number));
      }
    }
  } else {
    for (const f of rustIncidentFaces(store, ids)) {
      bump((v.fLabel[f] as number) * roles + (v.fRole[f] as number));
    }
  }
  const keys: string[] = [];
  for (let i = 0; i < counts.length; i++) {
    const n = counts[i] as number;
    if (n > 0) {
      keys.push(`${store.labelNames[Math.floor(i / roles)]}/${store.roleNames[i % roles]}:${n}`);
    }
  }
  return boundedList(keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
}

function rustNormalClass(n: Tuple3): string {
  let out = '';
  const names = ['x', 'y', 'z'];
  for (let a = 0; a < 3; a++) {
    const c = n[a] as number;
    if (c >= NORMAL_ZERO_BAND) out += `+${names[a]}`;
    else if (c <= -NORMAL_ZERO_BAND) out += `-${names[a]}`;
  }
  return out === '' ? '0' : out;
}

function rustSignatureOf(store: RustEditMeshStore, domain: Domain, ids: readonly number[]): string {
  if (ids.length > SIGNATURE_LIMIT) return 'n[*] a[*]';
  const v = store.views();
  let faces: number[];
  if (domain === 'face') faces = [...ids];
  else if (domain === 'edge') {
    faces = [];
    for (const id of ids) {
      for (const h of [id * 2, id * 2 + 1]) {
        const f = v.hFace[h] as number;
        if (f !== NONE) faces.push(f);
      }
    }
  } else faces = rustIncidentFaces(store, ids);
  const classes = new Set<string>();
  const across = new Set<string>();
  for (const f of new Set(faces)) {
    const start = v.fHalf[f] as number;
    if (start === NONE) continue;
    const points: Tuple3[] = [];
    let h = start;
    do {
      const vi = (v.hVert[h] as number) * 3;
      points.push([v.pos[vi] as number, v.pos[vi + 1] as number, v.pos[vi + 2] as number]);
      const g = v.hFace[h ^ 1] as number;
      if (g !== NONE) {
        across.add(
          `${store.labelNames[v.fLabel[g] as number] ?? ''}/${store.roleNames[v.fRole[g] as number] ?? ''}`,
        );
      }
      h = v.hNext[h] as number;
    } while (h !== start && h !== NONE);
    classes.add(rustNormalClass(normalize(newell(points))));
  }
  const sorted = (set: Set<string>) => [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `n[${sorted(classes).join(' ')}] a[${boundedList(sorted(across)).join(' ')}]`;
}

function recordRustSelectorUse(
  log: SelectorLog | undefined,
  store: RustEditMeshStore,
  selector: Selector<Domain>,
  ids: readonly number[],
): void {
  if (log === undefined) return;
  if (log.uses.length < MAX_SELECTOR_USES) {
    log.uses.push({
      text: selector.description,
      domain: selector.domain,
      matched: ids.length,
      assert: selector.cardinality,
      provenance: rustProvenanceCounts(store, selector.domain, ids),
      signature: rustSignatureOf(store, selector.domain, ids),
    });
  } else {
    log.truncated = true;
  }
}

function rustEmptySelectionHints(
  store: RustEditMeshStore,
  description: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    availableTags: [...store.tagNames],
    availableLabels: store.labelNames.slice(1),
  };
  const facing =
    /facing\(([+-][xyz])/.exec(description) ?? /extreme\(([+-][xyz])/.exec(description);
  if (facing?.[1]?.endsWith('z')) {
    const sign = facing[1][0] as '+' | '-';
    const up = `${sign}y` as SignedAxis;
    const hits = store.evaluateSelector(sel.facing(up, 1));
    if (hits.ok && hits.value.length > 0) {
      out.coordinateHint = `the engine is Y-up; facing('${up}') matches ${hits.value.length} faces`;
    }
  }
  return out;
}

function resolveOnRustStore<D extends Domain>(
  store: RustEditMeshStore,
  selector: Selector<D>,
  log?: SelectorLog,
): Result<number[], ModelingError> {
  if (!selector.isPureAst()) {
    return resolveAuthorSelector(store, selector);
  }
  const invalid = selector.invalid();
  if (invalid !== undefined) return err(invalid);
  const res = store.resolveSelector(selector);
  if (res.ok) {
    recordRustSelectorUse(log, store, selector, res.value);
    return res;
  }
  if (res.error.code === 'model-selection-empty') {
    recordRustSelectorUse(log, store, selector, []);
    const target = extractSelectorTargets(selector.ast);
    return err(
      modelingError(
        res.error.code,
        res.error.expected,
        {
          ...res.error.detail,
          domain: selector.domain,
          expectedCardinality: selector.cardinality,
          matched: 0,
          ...(target === undefined ? {} : { target }),
          candidates: [],
          ...rustEmptySelectionHints(store, selector.description),
        },
        res.error.hint,
      ),
    );
  }
  if (res.error.code === 'model-selection-cardinality') {
    const evaluated = store.evaluateSelector(selector);
    const ids = evaluated.ok ? evaluated.value : [];
    recordRustSelectorUse(log, store, selector, ids);
    const c = selector.cardinality;
    const target = extractSelectorTargets(selector.ast);
    const expected =
      c.kind === 'nonEmpty'
        ? res.error.expected
        : `selector ${selector.description} matches ${c.kind === 'exactly' ? 'exactly' : 'at least'} ${c.count}`;
    return err(
      modelingError('model-selection-cardinality', expected, {
        selector: selector.description,
        domain: selector.domain,
        expectedCardinality: c,
        matched: ids.length,
        ...(target === undefined ? {} : { target }),
        provenance: rustProvenanceCounts(store, selector.domain, ids),
        candidates: rustMeasureCandidates(store, selector.domain, ids),
      }),
    );
  }
  return res;
}

function rustValidationCounts(store: RustEditMeshStore): ValidationCounts {
  const v = store.views();
  const edgeHW = v.halfHighWater >> 1;
  let boundaryEdges = 0;
  for (let e = 0; e < edgeHW; e++) {
    if ((v.hVert[e * 2] as number) === NONE) continue;
    const a = v.hFace[e * 2] as number;
    const b = v.hFace[e * 2 + 1] as number;
    if ((a === NONE) !== (b === NONE)) boundaryEdges++;
  }
  const faces = store.faceCount;
  const closed = boundaryEdges === 0 && faces > 0;
  let volume = 0;
  if (closed) {
    let refX = 0;
    let refY = 0;
    let refZ = 0;
    let hasRef = false;
    for (let f = 0; f < v.faceHighWater; f++) {
      if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
      const start = v.fHalf[f] as number;
      if (start === NONE) continue;
      if (!hasRef) {
        const rv = (v.hVert[start] as number) * 3;
        refX = v.pos[rv] as number;
        refY = v.pos[rv + 1] as number;
        refZ = v.pos[rv + 2] as number;
        hasRef = true;
      }
      const origin = (v.hVert[start] as number) * 3;
      const ox = (v.pos[origin] as number) - refX;
      const oy = (v.pos[origin + 1] as number) - refY;
      const oz = (v.pos[origin + 2] as number) - refZ;
      let half = v.hNext[start] as number;
      let i = (v.hVert[half] as number) * 3;
      let ax = (v.pos[i] as number) - refX;
      let ay = (v.pos[i + 1] as number) - refY;
      let az = (v.pos[i + 2] as number) - refZ;
      for (half = v.hNext[half] as number; half !== start; half = v.hNext[half] as number) {
        i = (v.hVert[half] as number) * 3;
        const bx = (v.pos[i] as number) - refX;
        const by = (v.pos[i + 1] as number) - refY;
        const bz = (v.pos[i + 2] as number) - refZ;
        volume +=
          (ox * (ay * bz - az * by) + oy * (az * bx - ax * bz) + oz * (ax * by - ay * bx)) / 6;
        ax = bx;
        ay = by;
        az = bz;
      }
    }
  }
  return {
    faces,
    edges: store.edgeCount,
    vertices: store.vertexCount,
    boundaryEdges,
    closed,
    volume,
  };
}

/** Wall-clock milliseconds, guarding environments without `performance`. */
function now(): number {
  return typeof performance === 'undefined' ? 0 : performance.now();
}

interface RustSnapshotNames {
  readonly tags: readonly string[];
  readonly labels: readonly string[];
  readonly roles: readonly string[];
  readonly materials: readonly string[];
}

interface RustSessionSnapshot {
  readonly store: RustEditMeshStore;
  readonly token: MeshSnapshotToken;
  readonly names: RustSnapshotNames;
}

interface SessionState {
  readonly rust: RustSessionSnapshot;
  readonly generations: Generations | undefined;
  readonly storeReplaceEpoch: number;
  readonly rustMutationEpoch: number;
  readonly failure: ModelingError | undefined;
  readonly entries: number;
  readonly checkpoints: number;
  readonly steps: number;
  readonly stepBytes: number;
  readonly drawings: ResolvedDrawing[];
  readonly contours: Contour[];
  readonly surfaces: NamedSurface[];
  readonly featureLines: FeatureLine[];
  readonly qualitySources: Map<string, number>;
  readonly layouts: { readonly layout: DeclaredLayout; readonly fields: DeclaredLayout }[];
  readonly provenance: ModelDiagnostics['provenance'];
  readonly output: string | undefined;
  readonly normals: NormalMode | undefined;
}

export function model(options: ModelOptions = {}): Model {
  return new Model(options);
}

function sanitizeFailureArgs(args: unknown, depth = 0): unknown {
  if (args === undefined || args === null) return args;
  if (typeof args === 'number' || typeof args === 'string' || typeof args === 'boolean') {
    return args;
  }
  if (typeof args === 'function') return '[Function]';
  if (args instanceof Uint8Array) return `Uint8Array(${args.byteLength})`;
  if (depth >= 3) return '[Object]';
  if (Array.isArray(args)) {
    return args.slice(0, 16).map((item) => sanitizeFailureArgs(item, depth + 1));
  }
  if (typeof args === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(args as Record<string, unknown>)) {
      if (val !== undefined) out[k] = sanitizeFailureArgs(val, depth + 1);
    }
    return out;
  }
  return String(args);
}

function collectRustCandidatePoints(
  v: ReturnType<RustEditMeshStore['views']>,
  domain: Domain,
  id: number,
): { readonly pts: Tuple3[]; readonly faceRef?: number } {
  const readVert = (vid: number): Tuple3 => [
    v.pos[vid * 3] ?? 0,
    v.pos[vid * 3 + 1] ?? 0,
    v.pos[vid * 3 + 2] ?? 0,
  ];
  if (domain === 'face') {
    const pts: Tuple3[] = [];
    const start = v.fHalf[id] ?? NONE;
    let h = start;
    while (h !== NONE) {
      pts.push(readVert(v.hVert[h] ?? 0));
      h = v.hNext[h] ?? NONE;
      if (h === start) break;
    }
    return { pts, faceRef: id };
  }
  if (domain === 'edge') {
    const pts = [readVert(v.hVert[id * 2] ?? 0), readVert(v.hVert[id * 2 + 1] ?? 0)];
    const f0 = v.hFace[id * 2] ?? NONE;
    return f0 === NONE ? { pts } : { pts, faceRef: f0 };
  }
  return { pts: [readVert(id)] };
}

function pointsBoundsAndCenter(pts: readonly Tuple3[]): {
  readonly bounds: readonly [number, number, number, number, number, number];
  readonly center: Tuple3;
} {
  if (pts.length === 0) {
    return { bounds: [0, 0, 0, 0, 0, 0], center: [0, 0, 0] };
  }
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const p of pts) {
    minX = Math.min(minX, p[0]);
    minY = Math.min(minY, p[1]);
    minZ = Math.min(minZ, p[2]);
    maxX = Math.max(maxX, p[0]);
    maxY = Math.max(maxY, p[1]);
    maxZ = Math.max(maxZ, p[2]);
  }
  return {
    bounds: [minX, minY, minZ, maxX, maxY, maxZ],
    center: [0.5 * (minX + maxX), 0.5 * (minY + maxY), 0.5 * (minZ + maxZ)],
  };
}

function readRustFaceTags(
  store: RustEditMeshStore,
  v: ReturnType<RustEditMeshStore['views']>,
  faceRef: number,
): string[] {
  const faceTags: string[] = [];
  for (let t = 0; t < store.tagNames.length; t++) {
    const word = t >>> 5;
    const mask = v.fTags[faceRef * v.tagWords + word] ?? 0;
    if (word < v.tagWords && ((mask >>> (t & 31)) & 1) !== 0) {
      faceTags.push(store.tagNames[t] as string);
    }
  }
  return faceTags;
}

function rustMeasureCandidates(
  store: RustEditMeshStore,
  domain: Domain,
  ids: readonly number[],
): SelectionCandidateDiagnostic[] {
  const v = store.views();
  const out: SelectionCandidateDiagnostic[] = [];
  const cap = Math.min(ids.length, 16);
  for (let idx = 0; idx < cap; idx++) {
    const id = ids[idx] as number;
    const { pts, faceRef } = collectRustCandidatePoints(v, domain, id);
    const { bounds, center } = pointsBoundsAndCenter(pts);
    if (faceRef === undefined) {
      out.push({ id, bounds, center });
      continue;
    }
    const label = store.labelNames[v.fLabel[faceRef] ?? 0] ?? '';
    const role = store.roleNames[v.fRole[faceRef] ?? 0] ?? '';
    const material = store.materialNames[v.fMaterial[faceRef] ?? 0] ?? '';
    const faceTags = readRustFaceTags(store, v, faceRef);
    out.push({
      id,
      ...(label.length > 0 ? { label } : {}),
      ...(role.length > 0 ? { role } : {}),
      ...(material.length > 0 ? { material } : {}),
      ...(faceTags.length > 0 ? { tags: faceTags } : {}),
      bounds,
      center,
    });
  }
  return out;
}
