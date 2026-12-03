import { AssetGuid, isValidPackSourceKey, type PackageId } from '@forgeax/engine-pack/guid';
import { err, type MaterialAsset, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import type { ModelingIntent } from '@forgeax/modeling-kernel';
import type { ArrayOptions } from './array';
import { maxOf, replaceAll } from './arrays';
import { type BevelOptions, bevelOnRustStore, resolveWidthsOnRustStore } from './bevel';
import { resolveBlends } from './blend';
import { type BooleanOptions, booleanOp } from './boolean';
import type * as exact from './brep';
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
import { growOutline } from './contour';
import type { CutPlane, PlaneCutOptions, SupportLoopOptions } from './cut';
import type {
  BendOptions,
  CageOptions,
  CurveDeformOptions,
  LatticeOptions,
  SmoothOptions,
  TaperOptions,
  TwistOptions,
} from './deform';
import {
  type ArapOptions,
  describeHandles,
  describePins,
  type ImplicitSmoothOptions,
} from './deform-solve';
import type { ApplyDraftOptions } from './draft';
import { type Contour, type Drawing, type ResolvedDrawing, resolveDrawing } from './drawing';
import { ModelingError, modelingError } from './errors';
import {
  type ExportOptions,
  type ExportReport,
  type ExportSidecar,
  exportMesh,
  MIRROR_SUFFIX,
  type NormalMode,
} from './finish';
import { encodeSnapshot, notePoisonedSnapshot } from './fxem';
import { type Axis, axisIndex, newell, normalize, type SignedAxis, type Tuple3 } from './geom';
import type { HoleCutOptions } from './hole';
import {
  debugValidate,
  type Generations,
  generationsOf,
  invariantChecksEnabled,
} from './invariants';
import type { KnifeOptions } from './knife';
import type { LayerOptions } from './layer';
import { buildLayout, layoutPatches, type PatchLayoutSpec, resolveLayout } from './layout';
import { type LowpolyOptions, lowpolyFaces } from './lowpoly';
import {
  type CornerChannelName,
  EditMesh,
  FACE_FLOAT,
  FACE_ROLE_MASK,
  FACE_ROLE_SHIFT,
  NONE,
  PART_ROLES,
  type PartRole,
  partRole,
  takeMeshState,
} from './mesh';
import {
  type MeshQualityLimits,
  type MeshQualityReport,
  meshQuality,
  resolveFlowGuides,
} from './mesh-quality';
import { type EditMeshStore, type MeshSnapshotToken, TsEditMeshStore } from './mesh-store';
import {
  createEditMeshStore,
  kernelErrorToModelingError,
  type MeshSelectionMapping,
  mapSelectorIds,
  RustEditMeshStore,
  resolveAuthorSelector,
  syncRustToTs,
  syncTsToRust,
} from './mesh-store-rust';
import {
  type Checkpoint,
  checkedStage,
  contourItem,
  decodeOperand,
  type ExactStage,
  type ExtrudeContourOptions,
  type FinishOptions,
  InvariantError,
  internalError,
  type JournalEntry,
  type ModelDiagnostics,
  type ModelInspection,
  type ModelOptions,
  noExactStage,
  type OpReport,
  type OpStatus,
  PRODUCING_OPS,
  poisonedOperand,
  type SmoothOperation,
  type StepSnapshot,
  shapeSize,
  type ThreeViewOptions,
} from './model-helpers';
import {
  type RustPeerMesh,
  resolveRustFaces,
  rustAppend,
  rustArrayFaces,
  rustArrayPeer,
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
  applyModelIntent,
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
  canExportInRust,
  canValidateCoreInRust,
  encodeRustStoreFxem,
  rustStoreAuditVisibility,
  rustStoreExportMesh,
  rustStoreMeshQuality,
  rustStoreSeamVisibility,
  rustStoreValidateCore,
} from './model-rust-queries';
import { createModelUvOps } from './model-uv-ops';
import {
  type DeclaredLayout,
  runValidationChecks,
  type ValidationInputs,
} from './model-validation';

export {
  type Checkpoint,
  type ExactStage,
  type ExtrudeContourOptions,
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
  type ThreeViewOptions,
} from './model-helpers';

import {
  rustCage,
  rustHole,
  rustKnife,
  rustLayer,
  rustPathExtrude,
  rustPipeNetwork,
  rustSheet,
  rustSnapToLimit,
  rustStrands,
  rustSubdivisionLimit,
  rustSupportLoops,
  rustWeldEdgeSequence,
} from './model-rust-ops';
import { checkCurve, type NurbsSurface } from './nurbs';
import type {
  Attribution,
  OpDiagnostic,
  RegionMode,
  RepairReport,
  RepairSink,
  RoleCounts,
} from './ops';
import { type PanelLineOptions, panelLineOnRustStore } from './panel';
import { assignBakeGroupsOnRustStore, type BakeGroupsOptions } from './part-groups';
import type { PathExtrudeOptions } from './path-extrude';
import type { PipeNetworkOptions } from './pipe-network';
import type { QuadOptions } from './planar';
import type { Point2 } from './primitives';
import {
  appendExtrudePolygon,
  type BoxOptions,
  type ConeOptions,
  type CylinderOptions,
  type ExtrudePolygonOptions,
  type PlaneOptions,
  type PolygonOptions,
  type RevolveOptions,
  type SphereOptions,
  type TorusOptions,
} from './primitives';
import {
  cleanupTiling,
  type RemeshOptions,
  remeshFaces,
  type SimplifyOptions,
  simplifyFaces,
  type TilingOptions,
} from './remesh';
import {
  measureSeamVisibility,
  type SeamVisibilityOptions,
  type SeamVisibilityReport,
} from './seam-visibility';
import {
  type Domain,
  type EdgeSelector,
  type FaceSelector,
  recordSelectors,
  Selector,
  type SelectorLog,
  sel,
  type VertSelector,
} from './selectors';
import type { SheetMetalSpec } from './sheet';
import { type ShellFlange, type ShellOptions, shellOnRustStore } from './shell';
import type { ShrinkwrapOptions } from './shrinkwrap';
import { measureShutLines, type ShutLineOptions, type ShutLineReport } from './shut-lines';
import type { SoftOptions, WeightedTransform } from './soft';
import type { SpherizeOptions } from './spherize';
import type { StrandsOptions } from './strands';
import type { LimitOptions, LimitSurface } from './subd-limit';
import { type SubdivideOptions, subdivide, subdivideOnRustStore } from './subdivide';
import { appendSurface, type SurfaceOptions, type SurfacePatch } from './surface';
import {
  type FeatureLine,
  inflectionRanges,
  type NamedSurface,
  type SurfaceSeam,
} from './surface-quality';
import { type LoftOptions, prepareLoft, prepareSweep, type SweepOptions } from './sweep';
import type { UvContext } from './uv';
import { type Carrier, carrierOverwriteNote, moveDomainToCarrier } from './uv-channel';
import {
  poisonedReport,
  STRICT_QUALITY_CODES,
  type ValidateOptions,
  type ValidationCounts,
  type ValidationReport,
} from './validate';
import { fromView, ORTHO_VIEWS } from './views';
import { auditVisibility, type VisibilityAudit, type VisibilityOptions } from './visibility-audit';
import {
  gridToMesh,
  type ProcessContext,
  SdfGrid,
  type VoxelFillOptions,
  type VoxelizeOptions,
  type VoxelMeshOptions,
  type VoxelOffsetOptions,
  type VoxelUnionOptions,
  voxelize,
  voxelRebuild,
} from './voxel';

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
export class Model {
  readonly tolerance: number;
  private readonly signal: ModelOptions['signal'];
  private readonly faceBudget: number;
  private readonly workBudget: number | undefined;
  private readonly compute: ComputePolicy;
  private readonly native: ComputeBackend | undefined;
  private exactStage: ExactStage | undefined;
  private readonly rollbackOnInternal: boolean | undefined;
  private mesh = new EditMesh();
  private readonly meshStore: TsEditMeshStore = new TsEditMeshStore(this.mesh);
  private rustStore: RustEditMeshStore | undefined;
  private readonly heldRustSnapshots = new Map<RustEditMeshStore, number>();
  private authority: 'ts' | 'rust' = 'ts';
  /** True when `rustStore` was freshly mirrored from `this.mesh` and no Rust op has mutated it yet. */
  private rustMirrorMatchesTs = false;
  private failure: ModelingError | undefined;
  private readonly entries: JournalEntry[] = [];
  private readonly capture: CaptureOptions | undefined;
  private readonly checkpoints: Checkpoint[] = [];
  private readonly steps: StepSnapshot[] = [];
  private stepBytes = 0;
  private readonly drawings: ResolvedDrawing[] = [];
  private readonly contours: Contour[] = [];
  private readonly surfaces: NamedSurface[] = [];
  /** Corner channel holding the patch domain `m.surface` writes (BK56); moves with `uv.lightmap`. */
  private domainChannel: CornerChannelName = 'uv1';
  /**
   * The session holds patch-domain data it did not record itself: a join adopted a carrier from
   * a patched operand. Together with its own surfaces it makes the session patch-holding, so the
   * next join compares carriers instead of adopting again, whether the session is the host or
   * the operand of that join. Rolled back with the session state.
   */
  private adoptedCarrier = false;
  /**
   * Names of the patches adopted from operand sessions (their recorded surfaces and, nested,
   * their own adopted names); the uv guards read them with `surfaces`. A snapshot records no
   * patch names, so a carrier adopted from a snapshot protects nothing. Rolled back like the flag.
   */
  private adoptedPatches: string[] = [];
  private readonly featureLines: FeatureLine[] = [];
  private readonly shapes = new Map<string, exact.Shape>();
  /** Operation index that declared each surface and feature line, for located reports. */
  private readonly qualitySources = new Map<string, number>();
  /** Declared patch layouts, with their matched patches once `surface({ layout })` built them. */
  private readonly layouts: DeclaredLayout[] = [];
  private provenance: ModelDiagnostics['provenance'];
  private output: string | undefined;
  private exportedNormals: NormalMode | undefined;
  private selectorLog: SelectorLog | undefined;
  private generations: Generations | undefined;

  constructor(options: ModelOptions = {}) {
    this.tolerance = options.tolerance ?? 1e-5;
    this.signal = options.signal;
    this.faceBudget = options.budget?.faces ?? Infinity;
    this.workBudget = options.budget?.work;
    this.compute = options.compute ?? 'auto';
    this.native = options.native;
    if (options.exact !== undefined || 'exact' in options) {
      const checked = checkedStage(options.exact);
      if (checked instanceof ModelingError) this.failure = checked;
      else this.exactStage = checked;
    }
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
    if (this.authority === 'rust' && this.rustStore !== undefined && !this.isExposedMeshDirty()) {
      this.checkpoints.push({
        name,
        opIndex: this.entries.length,
        snapshot: encodeRustStoreFxem(this.rustStore),
        faces: this.rustStore.faceCount,
        vertices: this.rustStore.vertexCount,
        ...(source === undefined ? {} : { source }),
      });
      return;
    }
    this.ensureTsAuthority();
    this.checkpoints.push({
      name,
      opIndex: this.entries.length,
      snapshot: encodeSnapshot(this.mesh),
      faces: this.mesh.faceCount,
      vertices: this.mesh.vertexCount,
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
    return { surfaces: [...this.surfaces], domain: this.domainChannel };
  }

  /** The first failure, if any. */
  get poisoned(): ModelingError | undefined {
    return this.failure;
  }

  get journal(): readonly JournalEntry[] {
    return this.entries;
  }

  private editMeshExposed = false;
  private mirroredShapeStamp = -1;
  private mirroredTopologyStamp = -1;

  private isExposedMeshDirty(): boolean {
    return (
      this.editMeshExposed &&
      (this.mesh.shapeStamp !== this.mirroredShapeStamp ||
        this.mesh.topologyStamp !== this.mirroredTopologyStamp)
    );
  }

  /** Read-only access to the underlying editable mesh. */
  get editMesh(): EditMesh {
    this.ensureTsAuthority();
    this.editMeshExposed = true;
    this.mirroredShapeStamp = this.mesh.shapeStamp;
    this.mirroredTopologyStamp = this.mesh.topologyStamp;
    return this.mesh;
  }

  /** Zero-copy storage view over the session's active editable mesh. */
  get store(): EditMeshStore {
    return this.authority === 'rust' && this.rustStore !== undefined
      ? this.rustStore
      : this.meshStore;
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
    this.authority = 'ts';
    this.rustMirrorMatchesTs = false;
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

  private ensureRustAuthority(
    selection?: MeshSelectionMapping,
  ): Result<RustEditMeshStore, ModelingError> {
    if (this.authority === 'rust' && this.rustStore !== undefined && !this.isExposedMeshDirty()) {
      return ok(this.rustStore);
    }
    if (this.rustStore !== undefined) {
      this.disposeRustStoreIfUnheld(this.rustStore);
      this.rustStore = undefined;
    }
    if (this.mesh.faceCount === 0 && this.mesh.vertexCount === 0) {
      const created = createEditMeshStore('rust');
      if (!created.ok) return created;
      this.rustStore = created.value as RustEditMeshStore;
      this.authority = 'rust';
      this.rustMirrorMatchesTs = true;
      return ok(this.rustStore);
    }
    if (invariantChecksEnabled()) {
      const violations = debugValidate(this.mesh, this.generations);
      if (violations.length > 0) throw new InvariantError('sync', violations);
    }
    const synced = syncTsToRust(this.mesh, selection);
    if (!synced.ok) return synced;
    this.rustStore = synced.value;
    this.authority = 'rust';
    this.rustMirrorMatchesTs = true;
    return ok(this.rustStore);
  }

  private ensureTsAuthority(): void {
    if (this.authority === 'ts' || this.rustStore === undefined) return;
    if (!this.isExposedMeshDirty() && !this.rustMirrorMatchesTs) {
      syncRustToTs(this.rustStore, this.mesh);
    }
    this.rustMirrorMatchesTs = false;
    this.disposeRustStoreIfUnheld(this.rustStore);
    this.rustStore = undefined;
    this.authority = 'ts';
    this.generations = invariantChecksEnabled() ? generationsOf(this.mesh) : undefined;
    this.mirroredShapeStamp = this.mesh.shapeStamp;
    this.mirroredTopologyStamp = this.mesh.topologyStamp;
  }

  private activeFaceCount(): number {
    return this.authority === 'rust' && this.rustStore !== undefined
      ? this.rustStore.faceCount
      : this.mesh.faceCount;
  }

  private activeVertexCount(): number {
    return this.authority === 'rust' && this.rustStore !== undefined
      ? this.rustStore.vertexCount
      : this.mesh.vertexCount;
  }

  private activeTopologyStamp(): number {
    return this.authority === 'rust' && this.rustStore !== undefined
      ? this.rustStore.topologyStamp
      : this.mesh.topologyStamp;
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
      authority: other.authority,
      rustStore: other.rustStore,
      poisoned: other.poisoned,
      mesh: other.mesh,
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

  /** Revolve a `[radius, y]` profile about +Y. */
  revolve(options: RevolveOptions & Placement): OpReport {
    return this.runRust('revolve', options, options, (s, a) => rustRevolve(s, a, options));
  }

  /** Extrude an `[x, y]` outline along +Z without holes or bevel. */
  extrudePolygon(options: ExtrudePolygonOptions & Placement): OpReport {
    return this.runRust('extrudePolygon', options, options, (s, a) =>
      rustExtrudePolygon(s, a, options),
    );
  }

  /**
   * Fold a sheet-metal flat pattern (`outline`, `bends`, `thickness`, `kFactor`) into a
   * solid: the pattern is the source, the body derived. Roles `sheet`, `bend` and
   * `sheet-edge`; a pattern that cannot fold is `model-precondition` with
   * `reason: 'not-sheet'`. `sheet.dxf` / `sheet.drawing` project the same pattern.
   */
  sheet(spec: SheetMetalSpec & Placement): OpReport {
    return this.runRust('sheet', spec, spec, (store, attribution) =>
      rustSheet(store, spec, attribution, this.tolerance),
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

  /**
   * Pipe network from a skeleton graph (`nodes`, `edges`, one `radius`): a convex-hull
   * polyhedron per branching node, an equal-ring quad band per strut, a cap per leaf, one
   * Catmull-Clark round into an all-quad mesh. Faces carry label `node:<i>` (role `node`,
   * `cap` on a leaf) or `strut:<i>` (role `strut`). Branches closer than 15 degrees and
   * struts too short or too close are `model-precondition` (`detail.reason`).
   */
  pipeNetwork(options: PipeNetworkOptions): OpReport {
    return this.runRust('pipeNetwork', options, {}, (store, _attribution, diagnostics) =>
      rustPipeNetwork(
        store,
        options,
        this.tolerance,
        this.faceBudget,
        this.workBudget,
        diagnostics,
      ),
    );
  }

  /**
   * Loft through two or more closed planar 3D sections; vertex counts may differ
   * (match 'arclength' resamples them, keeping every corner). Roles `side`, `start`
   * and `end`; `segments` > 1 interpolates rows on a Catmull-Rom curve.
   */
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
   * 'surface') and each imprint's role; uv0 in meters, uv1 the normalized domain. The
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
    const summary = {
      ...options,
      patches: options.patches?.map((p) => ({
        ...(p.name === undefined ? {} : { name: p.name }),
        degree: [p.surface?.degreeU, p.surface?.degreeV],
        net: [p.surface?.points?.length, p.surface?.points?.[0]?.length],
        rational: p.surface?.weights !== undefined,
        trims: p.trims?.length ?? 0,
        imprints: p.imprints?.map((i) => i.role ?? 'imprint') ?? [],
        ...(p.flip === true ? { flip: true } : {}),
        ...(p.support === undefined ? {} : { support: p.support }),
      })),
    };
    return this.run('surface', summary, options, (attribution, diagnostics) => {
      let patches = options.patches ?? [];
      let blends = options.blends ?? [];
      let corners = options.corners ?? [];
      let layout: (typeof this.layouts)[number] | undefined;
      if (options.layout !== undefined) {
        layout = this.layouts.find((l) => l.resolved.name === options.layout);
        if (layout === undefined)
          return err(
            modelingError('model-invalid-argument', 'layout names a declared patchLayout', {
              layout: options.layout,
              declared: this.layouts.map((l) => l.resolved.name),
            }),
          );
        if (layout.built !== undefined)
          return err(
            modelingError('model-invalid-argument', 'a layout is built once', {
              layout: options.layout,
            }),
          );
        const built = buildLayout(layout.resolved);
        if (!built.ok) return built;
        patches = [...layoutPatches(layout.resolved, built.value.surfaces), ...patches];
        blends = [...(layout.resolved.spec.blends ?? []), ...blends];
        corners = [...(layout.resolved.spec.corners ?? []), ...corners];
        layout.built = built.value.surfaces;
        layout.fits = built.value.fits;
        if (built.value.fits.size > 0)
          diagnostics.push({
            severity: 'info',
            message: `${built.value.fits.size} layout patch(es) fit to points: residual per patch`,
            detail: { fits: Object.fromEntries(built.value.fits) },
          });
      }
      if (blends.length > 0) {
        const resolved = resolveBlends(patches, blends, corners, diagnostics);
        if (!resolved.ok) return resolved;
        patches = resolved.value.patches;
        if (layout !== undefined) {
          const quads = new Map<string, NurbsSurface[]>();
          for (const p of patches)
            if (p.transition?.kind === 'corner') {
              const group = (p.name ?? 'corner').replace(/-\d+$/, '');
              quads.set(group, [...(quads.get(group) ?? []), p.surface]);
            }
          layout.corners = quads;
        }
        diagnostics.push({
          severity: 'info',
          message: `${resolved.value.reports.length} blend(s) and corner(s): setback and gap per blend, setback, kink and fill residual per corner`,
          detail: { blends: resolved.value.reports },
        });
      }
      const taken = new Set(this.surfaces.map((s) => s.name));
      const names = patches.map((patch) => {
        const name = patch.name ?? 'surface';
        let id = name;
        for (let k = 1; taken.has(id); k++) id = `${name}.${k}`;
        taken.add(id);
        return id;
      });
      const index = new Map<string, number>();
      for (const [k, patch] of patches.entries())
        if (patch.name !== undefined && !index.has(patch.name)) index.set(patch.name, k);
      const declared = (layout?.resolved.edges ?? []).flatMap((e) => {
        const a = index.get(e.a);
        const b = index.get(e.b);
        return a === undefined || b === undefined ? [] : [{ a, sideA: e.sideA, b, sideB: e.sideB }];
      });
      const trimLoops: Point2[][][] = [];
      const seams: { owner: number; seam: SurfaceSeam }[] = [];
      const before = this.domainChannel === 'uv1' ? undefined : new Set(this.mesh.faces());
      const appended = appendSurface(
        this.mesh,
        { ...options, patches, blends },
        attribution,
        this.tolerance,
        this.computeOptions(),
        diagnostics,
        { names, declared, trimLoops, seams },
      );
      if (appended.ok && before !== undefined)
        moveDomainToCarrier(
          this.mesh,
          this.mesh.faces().filter((f) => !before.has(f)),
          this.domainChannel,
          diagnostics,
        );
      if (appended.ok)
        for (const [k, patch] of patches.entries()) {
          const owned = seams.filter((s) => s.owner === k).map((s) => s.seam);
          this.recordSurface(names[k] as string, patch.surface, {
            ...(patch.inflections === undefined ? {} : { inflections: patch.inflections }),
            ...(patch.transition === undefined ? {} : { transition: patch.transition }),
            ...((trimLoops[k]?.length ?? 0) > 0 ? { trims: trimLoops[k] } : {}),
            ...(owned.length > 0 ? { seams: owned } : {}),
            chord: options.chord ?? 0.001,
            angle: options.angle ?? 12,
          });
        }
      return appended;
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
   * Exact (B-rep) build ops: each stores a named, frozen `Shape` in the session and leaves the
   * mesh unchanged; `fromShape` is the only crossing into the mesh. The journal records the name
   * and plain parameters, never Shape bytes, so a replay rebuilds the Shape.
   */
  readonly brep = {
    box: (name: string, options: exact.BoxOptions) =>
      this.buildShape('brep.box', name, options, (stage, o) => stage.box(o)),
    cylinder: (name: string, options: exact.CylinderOptions) =>
      this.buildShape('brep.cylinder', name, options, (stage, o) => stage.cylinder(o)),
    cone: (name: string, options: exact.ConeOptions) =>
      this.buildShape('brep.cone', name, options, (stage, o) => stage.cone(o)),
    sphere: (name: string, options: exact.SphereOptions) =>
      this.buildShape('brep.sphere', name, options, (stage, o) => stage.sphere(o)),
    torus: (name: string, options: exact.TorusOptions) =>
      this.buildShape('brep.torus', name, options, (stage, o) => stage.torus(o)),
    extrude: (name: string, options: exact.ExtrudeOptions) =>
      this.buildShape('brep.extrude', name, options, (stage, o) => stage.extrude(o)),
    revolve: (name: string, options: exact.RevolveOptions) =>
      this.buildShape('brep.revolve', name, options, (stage, o) => stage.revolve(o)),
  } as const;

  /** The named exact shape of this session, if any. */
  shape(name: string): exact.Shape | undefined {
    return this.shapes.get(name);
  }

  private buildShape<O extends object>(
    op: string,
    name: string,
    options: O,
    make: (stage: ExactStage, options: O) => Result<exact.Shape, ModelingError>,
  ): OpReport {
    return this.runMeta(op, { ...options, name }, {}, () => {
      const stage = this.exactStage;
      if (stage === undefined) return noExactStage(op);
      if (
        typeof name !== 'string' ||
        name.length === 0 ||
        typeof options !== 'object' ||
        options === null
      )
        return err(stage.brepError('brep-bad-argument', 'a shape name and an options object', {}));
      if (this.shapes.has(name))
        return err(stage.brepError('brep-bad-argument', 'shape names are unique', { name }));
      const made = make(stage, options);
      if (!made.ok) return made;
      const size = shapeSize(made.value);
      if (size.faces > stage.BREP_LIMITS.faces || size.edges > stage.BREP_LIMITS.edges)
        return err(
          modelingError(
            'model-work-budget',
            `a shape within ${stage.BREP_LIMITS.faces} faces and ${stage.BREP_LIMITS.edges} edges`,
            { name, ...size },
          ),
        );
      this.shapes.set(name, made.value);
      return ok({});
    });
  }

  /**
   * Tessellate a named exact shape and append it to the mesh beside any authored geometry. Faces
   * keep the shape's labels and roles, analytic creases are flagged sharp, and `uv0` is a metric
   * packed chart per face (option `uv`). The one crossing from the exact stage into the editable mesh.
   */
  fromShape(name: string, options: exact.TessellateOptions = {}): OpReport {
    let read: exact.TessellateOptions | undefined;
    try {
      read = { ...options };
    } catch {
      read = undefined;
    }
    return this.runRust('fromShape', { name, ...read }, {}, (s, attribution) => {
      const stage = this.exactStage;
      if (stage === undefined) return noExactStage('fromShape');
      if (read === undefined)
        return err(
          stage.brepError('brep-bad-argument', 'options are readable (a property access threw)', {
            name,
          }),
        );
      const shape = typeof name === 'string' ? this.shapes.get(name) : undefined;
      if (shape === undefined)
        return err(stage.brepError('brep-bad-argument', 'the name of a built shape', { name }));
      const meshed = stage.tessellate(shape, read);
      if (!meshed.ok) return meshed;
      return rustAppend(
        s,
        attribution,
        false,
        { authority: 'ts', rustStore: undefined, poisoned: undefined, mesh: meshed.value },
        undefined,
      );
    });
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

  /**
   * Extrude a drawing's closed curve item (in an ortho view) along that view's axis between
   * the two view depths: side `side` walls, `top` toward the viewer. The item's tolerance is
   * the curve's sampling and fit tolerance.
   */
  extrudeContour(d: Drawing, id: string, options: ExtrudeContourOptions & Placement): OpReport {
    return this.run(
      'extrudeContour',
      { drawing: d?.name, item: id, ...options },
      options,
      (attribution) => {
        const contour = contourItem(d, id);
        if (!contour.ok) return contour;
        const [near, far] = options.depth ?? [];
        if (
          !Number.isFinite(near) ||
          !Number.isFinite(far) ||
          (far as number) <= (near as number)
        ) {
          return err(
            modelingError('model-invalid-argument', 'depth is [near, far] with near < far', {
              depth: options.depth,
            }),
          );
        }
        const grow = options.grow ?? 0;
        if (!Number.isFinite(grow) || grow < 0) {
          return err(
            modelingError('model-invalid-argument', 'grow is a finite length >= 0', { grow }),
          );
        }
        const points = grow === 0 ? contour.value.points : growOutline(contour.value.points, grow);
        const appended = appendExtrudePolygon(
          this.mesh,
          { points, depth: (far as number) - (near as number) },
          attribution,
          (u, v, w) => fromView(contour.value.view, [u, v], (near as number) + w),
        );
        if (appended.ok) this.contours.push(contour.value);
        return appended;
      },
    );
  }

  /**
   * Three-view intersection: the solid whose silhouette in each view is that view's
   * contour (two or three closed curve items of a drawing, on distinct view axes, e.g.
   * side, top, front).
   * Each contour is extruded through the extent of the others (tag `view-<view>`)
   * and intersected with the result so far, so history and replay show every prism
   * and cut. Faces keep the tag of the view that shaped them.
   */
  threeView(d: Drawing, ids: readonly string[], options: ThreeViewOptions = {}): OpReport {
    const resolved: Contour[] = [];
    const axes = new Set<number>();
    for (const id of ids) {
      const contour = contourItem(d, id);
      if (!contour.ok)
        return this.runMeta('threeView', { drawing: d?.name, items: ids }, options, () => contour);
      axes.add(ORTHO_VIEWS[contour.value.view].toward.findIndex((c) => c !== 0));
      resolved.push(contour.value);
    }
    if (resolved.length < 2 || resolved.length > 3 || axes.size !== resolved.length) {
      return this.runMeta('threeView', { views: resolved.map((c) => c.view) }, options, () =>
        err(
          modelingError(
            'model-invalid-argument',
            'two or three contours on distinct view axes (front/back, right/left, top/bottom)',
            { views: resolved.map((c) => c.view) },
          ),
        ),
      );
    }
    // World extent per axis from the views that draw it.
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const contour of resolved) {
      const frame = ORTHO_VIEWS[contour.view];
      const [u0, v0, u1, v1] = contour.bounds;
      for (const [direction, a, b] of [
        [frame.right, u0, u1],
        [frame.up, v0, v1],
      ] as const) {
        const k = direction.findIndex((c) => c !== 0);
        const sign = direction[k] as number;
        lo[k] = Math.min(lo[k] as number, Math.min(a * sign, b * sign));
        hi[k] = Math.max(hi[k] as number, Math.max(a * sign, b * sign));
      }
    }
    const margin =
      options.margin ?? 0.02 * maxOf([0, 1, 2].map((k) => (hi[k] as number) - (lo[k] as number)));
    const clearance = options.clearance ?? 0.0005;
    let report: OpReport | undefined;
    for (const [i, contour] of resolved.entries()) {
      const toward = ORTHO_VIEWS[contour.view].toward;
      const k = toward.findIndex((c) => c !== 0);
      const sign = toward[k] as number;
      const [a, b] = [(lo[k] as number) * sign, (hi[k] as number) * sign];
      const tag = `view-${contour.view}`;
      report = this.extrudeContour(d, contour.id, {
        depth: [Math.min(a, b) - margin, Math.max(a, b) + margin],
        grow: i * clearance,
        tag,
        ...(options.material === undefined ? {} : { material: options.material }),
      });
      // The first failure poisons the session; later operations would only report `skipped`.
      if (report.status !== 'ok') return report;
      if (i > 0) {
        report = this.intersection(sel.tag(tag), {
          ...(options.label === undefined ? {} : { label: options.label }),
        });
        if (report.status !== 'ok') return report;
      }
    }
    return report as OpReport;
  }

  /**
   * Attach a design drawing (views, hard points, lines, sections, breaks, dimensions, as
   * data; no images). It leaves the mesh unchanged; ortho renders draw it under the subject.
   */
  drawing(d: Drawing): OpReport {
    return this.runMeta('drawing', { name: d?.name }, {}, () => {
      const resolved = resolveDrawing(d);
      if (!resolved.ok) return resolved;
      this.drawings.push(resolved.value);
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
      const res = shellOnRustStore(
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
      if (res.ok) this.generations = undefined;
      return res;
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
   * faces get role `part` instead of their own origins. An operand whose patch domain
   * sits on a different carrier channel than this session's is refused (`carrier-mismatch`).
   */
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
        const joined = this.joinCarrier(part, part.mesh);
        if (!joined.ok) return joined;
        const appended = rustAppend(
          s,
          a,
          part === this,
          this.peerRustOperand(part),
          options.translate,
        );
        if (appended.ok) joined.value();
        return appended;
      }
      const decoded = decodeOperand(part);
      if (!decoded.ok) return decoded;
      const joined = this.joinCarrier(part, decoded.value);
      if (!joined.ok) return joined;
      const appended = rustAppend(
        s,
        a,
        false,
        { authority: 'ts', rustStore: undefined, poisoned: undefined, mesh: decoded.value },
        options.translate,
      );
      if (appended.ok) joined.value();
      return appended;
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
  supportLoops(edges: EdgeSelector, options: SupportLoopOptions): OpReport {
    return this.runRustSelected('supportLoops', edges, options, (store, ids) =>
      rustSupportLoops(store, ids, options),
    );
  }

  /**
   * Replace interior edges by bevel strips (role `bevel`) `width` from the edge in
   * each adjacent face, with `segments` faces across (1 = flat chamfer, more = round).
   * Corners where three or more bevels meet get role `corner`. `width` may list
   * `{ edges, width }` entries (first match wins; selected edges no entry matches stay
   * unbevelled), so mixed widths meet in one corner. Widths that would invert a face are
   * clamped and reported; boundary edges are `model-precondition`.
   * Pass `material` when the faces around a bevel use several slots.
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
  panelLine(
    path:
      | EdgeSelector
      | { readonly faces: FaceSelector; readonly point: Tuple3; readonly normal: Tuple3 },
    options: PanelLineOptions & {
      readonly label?: string;
      readonly tag?: string;
      readonly material?: string;
    },
  ): OpReport {
    const material = (attribution: Attribution) =>
      options.material === undefined ? undefined : attribution.material;
    return path instanceof Selector
      ? this.runRustSelected('panelLine', path, options, (store, ids, diagnostics, attribution) =>
          panelLineOnRustStore(
            store,
            { kind: 'edges', edges: ids },
            options,
            attribution,
            material(attribution),
            this.tolerance,
            diagnostics,
          ),
        )
      : this.runRustSelected(
          'panelLine',
          path.faces,
          { point: path.point, normal: path.normal, ...options },
          (store, ids, diagnostics, attribution) =>
            panelLineOnRustStore(
              store,
              {
                kind: 'plane',
                faces: ids,
                plane: { point: path.point, normal: path.normal },
              },
              options,
              attribution,
              material(attribution),
              this.tolerance,
              diagnostics,
            ),
        );
  }

  /** Split the faces a plane crosses, keeping both sides. */
  bisect(options: CutPlane): OpReport {
    return this.runRust('bisect', options, {}, (s, a, diagnostics) =>
      rustPlaneCut(s, a, options, false, this.tolerance, diagnostics),
    );
  }

  /**
   * Cut the mesh with a plane and keep one side (`positive` = the side `normal`
   * points to). Openings stay open unless `fillHoles` is set; pass `material` when
   * an opening's rim uses several slots.
   */
  planeCut(
    options: PlaneCutOptions & {
      readonly label?: string;
      readonly tag?: string;
      readonly material?: string;
    },
  ): OpReport {
    return this.runRust('planeCut', options, options, (s, a, diagnostics) =>
      rustPlaneCut(s, a, options, true, this.tolerance, diagnostics),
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
  array(
    target: FaceSelector | Model | Uint8Array,
    options: ArrayOptions & { readonly label?: string; readonly tag?: string },
  ): OpReport {
    const prefix = options.label ?? 'copy';
    if (target instanceof Model || target instanceof Uint8Array) {
      return this.runRust('array', options, options, (s, a) => {
        if (target instanceof Model) {
          const joined = this.joinCarrier(target, target.mesh);
          if (!joined.ok) return joined;
          const copies = rustArrayPeer(
            s,
            a,
            target === this,
            this.peerRustOperand(target),
            options,
            prefix,
            this.tolerance,
          );
          if (copies.ok) joined.value();
          return copies;
        }
        const decoded = decodeOperand(target);
        if (!decoded.ok) return decoded;
        const joined = this.joinCarrier(target, decoded.value);
        if (!joined.ok) return joined;
        const copies = rustArrayPeer(
          s,
          a,
          false,
          { authority: 'ts', rustStore: undefined, poisoned: undefined, mesh: decoded.value },
          options,
          prefix,
          this.tolerance,
        );
        if (copies.ok) joined.value();
        return copies;
      });
    }
    return this.runRustSelected('array', target, options, (s, ids, _diagnostics, a) =>
      rustArrayFaces(s, ids, a, options, prefix, this.tolerance),
    );
  }

  /**
   * Mirror the whole mesh across the axis plane through the origin and weld the seam. Each
   * recorded patch gains its reflection, named `${name}.mirror` (`.k` appended if taken), so
   * the mirrored faces keep exact surface normals and surface checks tell the halves apart.
   * The reflection reverses the parameter orientation (su x sv points inward); exact normals
   * take their side from the face, so they still point outward.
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
   * Move the selected vertices. With `falloff` the edit is proportional (soft
   * selection): nearby unselected vertices move by their weight. `symmetry: 'x'` mirrors
   * the selection and the move across x = 0.
   */
  translate(target: FaceSelector | VertSelector, offset: Tuple3, options?: SoftOptions): OpReport {
    const transform: WeightedTransform = { kind: 'translate', offset };
    if (options !== undefined) {
      return this.soft('translate', target, transform, options);
    }
    return this.runRustVertices('translate', target, { offset }, (store, ids) =>
      rustTransform(store, ids, transform),
    );
  }

  /** Scale vertices about a pivot; factors must be positive. Soft options as for translate. */
  scale(
    target: FaceSelector | VertSelector,
    factor: Tuple3,
    pivot: Tuple3 = [0, 0, 0],
    options?: SoftOptions,
  ): OpReport {
    const positive = () =>
      factor.every((s) => Number.isFinite(s) && s > 0)
        ? undefined
        : modelingError(
            'model-invalid-argument',
            'scale factors are positive; use mirror() to reflect',
            { factor },
          );
    const transform: WeightedTransform = { kind: 'scale', factor, pivot };
    if (options !== undefined) {
      return this.soft('scale', target, transform, options, positive);
    }
    return this.runRustVertices('scale', target, { factor, pivot }, (store, ids) => {
      const invalid = positive();
      if (invalid !== undefined) return err(invalid);
      return rustTransform(store, ids, transform);
    });
  }

  /**
   * Rotate vertices about an axis through a pivot (degrees, right-handed). Soft options
   * as for translate: falloff vertices turn by their weight times the angle.
   */
  rotate(
    target: FaceSelector | VertSelector,
    axis: Axis,
    degrees: number,
    pivot: Tuple3 = [0, 0, 0],
    options?: SoftOptions,
  ): OpReport {
    const transform: WeightedTransform = { kind: 'rotate', axis, degrees, pivot };
    if (options !== undefined) return this.soft('rotate', target, transform, options);
    return this.runRustVertices('rotate', target, { axis, degrees, pivot }, (store, ids) =>
      rustTransform(store, ids, transform),
    );
  }

  /**
   * Hair cards / strand array: `count` strands grow from the face region (a scalp) along
   * one authored path placed in each root's frame (surface normal, `comb` direction), with
   * seeded per-strand length and comb-turn variation. Roles `strand` and `tip`; tag
   * `strand:<i>` per strand.
   */
  strands(faces: FaceSelector, options: StrandsOptions & { readonly label?: string }): OpReport {
    return this.runRustSelected('strands', faces, options, (store, ids, diagnostics, attribution) =>
      rustStrands(store, ids, options, attribution, this.tolerance, diagnostics),
    );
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
    const ensured = this.ensureRustAuthority();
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

  private soft(
    op: string,
    target: FaceSelector | VertSelector,
    transform: WeightedTransform,
    options: SoftOptions,
    check: () => ModelingError | undefined = () => undefined,
  ): OpReport {
    const { kind: _kind, ...parameters } = transform;
    return this.runRustVertices(
      op,
      target,
      { ...parameters, ...options },
      (store, ids, diagnostics) => {
        const invalid = check();
        if (invalid !== undefined) return err(invalid);
        return rustSoftTransform(store, op, ids, transform, options, this.tolerance, diagnostics);
      },
    );
  }

  /**
   * Cut a polyline into the faces (default all; `faces` limits and guides the cut):
   * a knife project along `direction` (the visible layer, or every layer with
   * `through`), or a path on the surface. Crossed faces split into valid n-gons,
   * crossings near a vertex go through it (`snap`), `sharp`/`seam` mark the new edges,
   * and a `closed` path gives the enclosed faces role `inside` and the placement tag.
   */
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
    const body = (ids: readonly number[], diagnostics: OpDiagnostic[]) =>
      subdivide(this.mesh, ids, options, context, diagnostics);
    const report =
      faces === undefined
        ? this.run('subdivide', options, {}, (_attribution, diagnostics) =>
            body(this.mesh.faces(), diagnostics),
          )
        : this.runOn('subdivide', faces, options, (ids, _attribution, diagnostics) =>
            body(ids, diagnostics),
          );
    if (report.status === 'ok') this.ensureRustAuthority();
    return report;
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
        const surface =
          onto.authority === 'rust' && onto.rustStore !== undefined
            ? triangulateRustStoreFaces(onto.rustStore)
            : triangulateEditMeshFaces(onto.editMesh);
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
  union(operand: Model | Uint8Array | FaceSelector, options: BooleanOptions = {}): OpReport {
    return this.boolean('union', operand, options);
  }

  /** Remove the operand's volume (role `cutB` as for union). */
  difference(operand: Model | Uint8Array | FaceSelector, options: BooleanOptions = {}): OpReport {
    return this.boolean('difference', operand, options);
  }

  /** Keep only the shared volume (role `cutB` as for union). */
  intersection(operand: Model | Uint8Array | FaceSelector, options: BooleanOptions = {}): OpReport {
    return this.boolean('intersection', operand, options);
  }

  /**
   * Split the target by the operand into two closed pieces: the difference, and the
   * shared volume as a separate shell whose faces get role `piece` when labeled.
   */
  splitBy(operand: Model | Uint8Array | FaceSelector, options: BooleanOptions = {}): OpReport {
    return this.boolean('split', operand, options);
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
    return this.processOn('simplify', faces, options, (ids, diagnostics) =>
      simplifyFaces(this.mesh, ids, options, this.processContext(), diagnostics),
    );
  }

  /**
   * One low-poly shell from faces (default all): their parts (vertex-connected
   * components) unioned (exact boolean, the voxel hard union when it fails in mode
   * 'auto'), edges above `hardAngle` marked sharp, simplified to `targetFaces` export
   * triangles (a quad counts 2) keeping sharp edges and the silhouette views, triangle
   * pairs merged by cleanup.quads, optionally unwrapped by uv.auto with sharp seams, and
   * each output component tagged `tags.groupPrefix + k`. The info diagnostic carries the
   * verdict (`pass`, `issues`) and the measured facts.
   */
  lowpoly(faces: FaceSelector | undefined, options: LowpolyOptions): OpReport {
    return this.processOn('lowpoly', faces, options, (ids, diagnostics) =>
      lowpolyFaces(
        this.mesh,
        ids,
        options,
        {
          remesh: this.processContext(),
          uv: this.uvContext(),
          boolean: { tolerance: this.tolerance, ...this.computeOptions() },
        },
        diagnostics,
      ),
    );
  }

  /**
   * Isotropic remeshing of faces (default all) toward `targetEdgeLength` (Botsch-Kobbelt
   * split / collapse / valence flip / tangential smoothing, reprojected onto the input),
   * with the same `preserve` constraints as simplify.
   */
  remesh(faces: FaceSelector | undefined, options: RemeshOptions): OpReport {
    return this.processOn('remesh', faces, options, (ids, diagnostics) =>
      remeshFaces(this.mesh, ids, options, this.processContext(), diagnostics),
    );
  }

  /**
   * Voxel operations (compute job `voxel`). Their surfaces are new geometry: faces
   * get the operation's label with role `surface`, and the tags and material slot of
   * their nearest source face; corner values, edge intent and source labels are lost.
   */
  readonly voxel = {
    /** Narrow-band signed distance grid of faces (default all); the mesh is unchanged. */
    fromMesh: (faces: FaceSelector | undefined, options: VoxelizeOptions): SdfGrid => {
      let grid = SdfGrid.empty;
      this.processOn('voxel.fromMesh', faces, options, (ids, diagnostics) => {
        const built = voxelize(this.mesh, ids, options, this.processContext(), diagnostics);
        if (!built.ok) return built;
        grid = built.value;
        return ok({});
      });
      return grid;
    },
    /** Append the iso surface of a grid (Surface Nets), role `surface`. */
    toMesh: (grid: SdfGrid, options: VoxelMeshOptions & Placement = {}): OpReport => {
      const summary = { grid: { dims: grid?.dims, voxelSize: grid?.voxelSize }, ...options };
      const report = this.run('voxel.toMesh', summary, options, (attribution, diagnostics) =>
        gridToMesh(
          this.mesh,
          grid,
          options,
          attribution,
          options.material !== undefined,
          this.processContext(),
          diagnostics,
        ),
      );
      if (report.status === 'ok') this.ensureRustAuthority();
      return report;
    },
    /** Replace faces (default all) by the smooth union of their parts (blend `radius`, 0 is hard). */
    union: (faces: FaceSelector | undefined, options: VoxelUnionOptions & Placement): OpReport =>
      this.rebuild('voxel.union', 'union', faces, options),
    /** Replace faces (default all) by their offset surface at `distance` (outward > 0). */
    offset: (faces: FaceSelector | undefined, options: VoxelOffsetOptions & Placement): OpReport =>
      this.rebuild('voxel.offset', 'offset', faces, options),
    /** Replace open faces (default all) by the closed voxel surface their winding number bounds. */
    fillHoles: (faces: FaceSelector | undefined, options: VoxelFillOptions & Placement): OpReport =>
      this.rebuild('voxel.fillHoles', 'fill', faces, options),
  };

  private rebuild(
    op: string,
    operation: 'union' | 'offset' | 'fill',
    faces: FaceSelector | undefined,
    options: (VoxelUnionOptions | VoxelOffsetOptions | VoxelFillOptions) & Placement,
  ): OpReport {
    const body = (ids: number[], attribution: Attribution, diagnostics: OpDiagnostic[]) =>
      voxelRebuild(
        this.mesh,
        ids,
        operation,
        options,
        attribution,
        options.material !== undefined,
        this.processContext(),
        diagnostics,
      );
    const report =
      faces === undefined
        ? this.run(op, options, options, (attribution, diagnostics) =>
            body(this.mesh.faces(), attribution, diagnostics),
          )
        : this.runOn(op, faces, options, body);
    if (report.status === 'ok') this.ensureRustAuthority();
    return report;
  }

  private processOn(
    op: string,
    faces: FaceSelector | undefined,
    options: object,
    body: (ids: number[], diagnostics: OpDiagnostic[]) => Result<RoleCounts, ModelingError>,
  ): OpReport {
    const report =
      faces === undefined
        ? this.run(op, options, {}, (_attribution, diagnostics) =>
            body(this.mesh.faces(), diagnostics),
          )
        : this.runOn(op, faces, options, (ids, _attribution, diagnostics) =>
            body(ids, diagnostics),
          );
    if (report.status === 'ok') this.ensureRustAuthority();
    return report;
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
      return this.processOn('cleanup.tiling', faces, options, (ids, diagnostics) =>
        cleanupTiling(this.mesh, ids, options, this.processContext(), diagnostics),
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

  tag(faces: FaceSelector, name: string): OpReport {
    return this.runRustSelected('tag', faces, { name }, (store, ids) => {
      const res = store.rustMesh.tagFaces(ids, name);
      if (!res.ok) return err(kernelErrorToModelingError(res.error));
      store.internTag(name, true);
      return ok({ tagged: ids.length });
    });
  }

  /** Assign a material slot by name; slot order follows first use. */
  assign(faces: FaceSelector, slot: string): OpReport {
    return this.runRustSelected('assign', faces, { slot }, (store, ids) => {
      const res = store.rustMesh.setMaterial(ids, slot);
      if (!res.ok) return err(kernelErrorToModelingError(res.error));
      store.internMaterial(slot);
      return ok({ assigned: ids.length });
    });
  }

  markSharp(edges: EdgeSelector, sharp = true): OpReport {
    return this.runIntent(
      'markSharp',
      edges,
      { sharp },
      { kind: 'crease', sharpness: sharp ? Infinity : 0 },
    );
  }

  /**
   * Set the crease strength of edges for Catmull-Clark `subdivide`, `limit` and `snapToLimit`:
   * a finite value is a half-sharp crease (DeRose: full crease for sharpness - 1 levels, a
   * blend on the last, steps of 1/4 below 10); `Infinity` equals `markSharp`; 0 clears it. The
   * journal records an infinite sharpness as the string `'Infinity'` (JSON has no infinity).
   */
  markCrease(edges: EdgeSelector, sharpness: number): OpReport {
    const recorded = sharpness === Infinity ? 'Infinity' : sharpness;
    return this.runIntent(
      'markCrease',
      edges,
      { sharpness: recorded },
      { kind: 'crease', sharpness },
    );
  }

  /**
   * Mark what the faces' part is for (BK46): `detail` faces are what booleans' `details`
   * option, `lowpoly({ roles: 'form' })` and the bake read; `tool` faces shape a form.
   */
  markRole(faces: FaceSelector, role: PartRole): OpReport {
    return this.runIntent('markRole', faces, { role }, { kind: 'role', role });
  }

  /**
   * Tag faces with their bake group from the part tags (BK48): `parts` is the ordered
   * part -> group map (first match wins; see `BakeGroupsOptions`), applied to the selected faces
   * (default all). Run it on the low and on the high with the same map, then bake with
   * `tags: { groupPrefix }`; `idMap(m.editMesh)` paints the result in UV space.
   */
  bakeGroups(options: BakeGroupsOptions, faces: FaceSelector = sel.all()): OpReport {
    return this.runRustSelected(
      'bakeGroups',
      faces,
      { parts: options.parts.length },
      (store, ids, diagnostics) => assignBakeGroupsOnRustStore(store, ids, options, diagnostics),
    );
  }

  /**
   * Set or clear the floating flag (`details: 'float'` sets it): floating detail shells ride
   * later booleans untouched and are bake floaters. `markRole` never touches it, so
   * `m.markFloat(sel.all(), false)` is how a floated shell becomes an ordinary part again.
   */
  markFloat(faces: FaceSelector, float = true): OpReport {
    return this.runIntent('markFloat', faces, { float }, { kind: 'float', enabled: float });
  }

  markSeam(edges: EdgeSelector, seam = true): OpReport {
    return this.runIntent('markSeam', edges, { seam }, { kind: 'seam', enabled: seam });
  }

  readonly uv = createModelUvOps({
    getTolerance: () => this.tolerance,
    hasRustMesh: () => this.authority === 'rust',
    getMesh: () => this.mesh,
    hasSurfaces: () => this.surfaces.length > 0 || this.adoptedCarrier,
    domainChannel: () => this.domainChannel,
    setDomainChannel: (channel) => {
      this.domainChannel = channel;
    },
    carrier: () => this.carrier(),
    uvContext: () => this.uvContext(),
    noteCarrierWrite: (op, ids, channel, diagnostics) =>
      this.noteCarrierWrite(op, ids, channel, diagnostics),
    ensureRustAuthority: () => this.ensureRustAuthority(),
    runRust: (op, args, placement, body) => this.runRust(op, args, placement as Placement, body),
    run: (op, args, placement, body) => this.run(op, args, placement as Placement, body),
    runOn: (op, faces, args, body) => this.runOn(op, faces, args, body),
  });

  /** Warn when a UV operator's output channel holds the patch domain of the faces it rewrites. */
  private noteCarrierWrite(
    op: string,
    ids: readonly number[],
    channel: CornerChannelName | undefined,
    diagnostics: OpDiagnostic[],
  ): void {
    carrierOverwriteNote(op, this.mesh, ids, channel, this.carrier(), diagnostics);
  }

  private carrier(): Carrier {
    return {
      channel: this.domainChannel,
      surfaces:
        this.adoptedPatches.length === 0
          ? this.surfaces
          : [...this.surfaces, ...this.adoptedPatches.map((name) => ({ name }))],
    };
  }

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

  /** Number of elements the selector matches now; 0 once the session is poisoned. */
  count(selector: FaceSelector | EdgeSelector | VertSelector): number {
    if (this.failure !== undefined) return 0;
    if (this.authority === 'rust' && this.rustStore !== undefined && !this.isExposedMeshDirty()) {
      if (selector.invalid() !== undefined) return 0;
      if (selector.isPureAst()) {
        const res = this.rustStore.evaluateSelector(selector);
        if (res.ok) return res.value.length;
      }
      const temp = new EditMesh();
      const synced = syncRustToTs(this.rustStore, temp);
      return synced.ok ? selector.evaluate(temp).length : 0;
    }
    this.ensureTsAuthority();
    return selector.evaluate(this.mesh).length;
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
    if (
      this.authority === 'rust' &&
      this.rustStore !== undefined &&
      !this.isExposedMeshDirty() &&
      (options.flow === undefined || options.flow.length === 0)
    ) {
      let resolvedIds: readonly number[] | undefined;
      if (faces !== undefined) {
        const ids = faces.isPureAst()
          ? this.rustStore.resolveSelector(faces)
          : resolveAuthorSelector(this.rustStore, faces);
        if (!ids.ok) return ids;
        resolvedIds = ids.value;
      }
      return rustStoreMeshQuality(this.rustStore, resolvedIds, limits);
    }
    this.ensureTsAuthority();
    const ids = (faces ?? sel.all()).resolve(this.mesh);
    if (!ids.ok) return ids;
    const flow = resolveFlowGuides(this.mesh, options.flow);
    if (!flow.ok) return flow;
    return meshQuality(this.mesh, ids.value, limits, flow.value);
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
    if (this.authority === 'rust' && this.rustStore !== undefined && !this.isExposedMeshDirty()) {
      const resolved = selector.isPureAst()
        ? this.rustStore.resolveSelector(selector)
        : resolveAuthorSelector(this.rustStore, selector);
      if (!resolved.ok) return resolved;
      const v = this.rustStore.views();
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
    this.ensureTsAuthority();
    const ids = selector.resolve(this.mesh);
    if (!ids.ok) return ids;
    const vertices = new Set<number>();
    for (const id of ids.value) {
      if (selector.domain === 'face') for (const v of this.mesh.faceVertices(id)) vertices.add(v);
      else if (selector.domain === 'edge')
        for (const v of this.mesh.edgeVertices(id)) vertices.add(v);
      else vertices.add(id);
    }
    const min: Tuple3 = [Infinity, Infinity, Infinity];
    const max: Tuple3 = [-Infinity, -Infinity, -Infinity];
    for (const v of vertices) {
      const p = this.mesh.position(v);
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k] as number, p[k] as number);
        max[k] = Math.max(max[k] as number, p[k] as number);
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
      if (this.authority === 'rust' && this.rustStore !== undefined && !this.isExposedMeshDirty()) {
        return poisonedReport(rustValidationCounts(this.rustStore), cause);
      }
      return poisonedReport(this.mesh, cause);
    }
    const report = this.validateChecks(options);
    if (options.strict === undefined || options.strict === false) return report;
    const gated = new Set<string>(options.strict === true ? STRICT_QUALITY_CODES : options.strict);
    const failing = report.issues.some((i) => i.severity === 'warn' && gated.has(i.code));
    return failing ? { ...report, pass: false } : report;
  }

  private validationInputs(): ValidationInputs {
    return {
      mesh: this.mesh,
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
    if (
      this.authority === 'rust' &&
      this.rustStore !== undefined &&
      !this.isExposedMeshDirty() &&
      canValidateCoreInRust(options)
    ) {
      const core = rustStoreValidateCore(this.rustStore, options, this.tolerance);
      return runValidationChecks(this.validationInputs(), options, core);
    }
    this.ensureTsAuthority();
    const inputs = this.validationInputs();
    return runValidationChecks(inputs, options);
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
    if (this.authority === 'rust' && this.rustStore !== undefined && !this.isExposedMeshDirty()) {
      let resolvedIds: readonly number[] | undefined;
      if (options.faces !== undefined) {
        const ids = options.faces.isPureAst()
          ? this.rustStore.resolveSelector(options.faces)
          : resolveAuthorSelector(this.rustStore, options.faces);
        if (!ids.ok) return ids;
        resolvedIds = ids.value;
      }
      return rustStoreAuditVisibility(this.rustStore, resolvedIds, options);
    }
    this.ensureTsAuthority();
    const ids =
      options.faces === undefined ? ok(this.mesh.faces()) : options.faces.resolve(this.mesh);
    if (!ids.ok) return ids;
    return auditVisibility(this.mesh, ids.value, options);
  }

  /**
   * Measure how well the UV seams of a channel are hidden from a sphere of viewpoints
   * (see `measureSeamVisibility`). Does not change the session.
   */
  seamVisibility(options: SeamVisibilityOptions = {}): Result<SeamVisibilityReport, ModelingError> {
    if (this.failure !== undefined) return err(this.failure);
    if (this.authority === 'rust' && this.rustStore !== undefined && !this.isExposedMeshDirty()) {
      return rustStoreSeamVisibility(this.rustStore, options);
    }
    this.ensureTsAuthority();
    return measureSeamVisibility(this.mesh, options);
  }

  /**
   * Measure shut lines against a DTS table (gap on the theoretical line, visual gap,
   * flush, parallelism, symmetry; see `measureShutLines`). Does not change the session.
   */
  shutLines(options: ShutLineOptions): Result<ShutLineReport, ModelingError> {
    if (this.failure !== undefined) return err(this.failure);
    this.ensureTsAuthority();
    return measureShutLines(this.mesh, options, this.drawings);
  }

  inspect(): ModelInspection {
    if (this.authority === 'rust' && this.rustStore !== undefined && !this.isExposedMeshDirty()) {
      const store = this.rustStore;
      const v = store.views();
      const labels = store.labelNames.slice(1).map((label) => ({
        label,
        roles: {} as Record<string, number>,
      }));
      const roles = { form: 0, detail: 0, tool: 0, float: 0 };
      for (let f = 0; f < v.faceHighWater; f++) {
        if (((v.fGen[f] ?? 0) & 0x80000000) === 0) continue;
        const flags = v.fFlags[f] ?? 0;
        roles[PART_ROLES[(flags & FACE_ROLE_MASK) >> FACE_ROLE_SHIFT] ?? 'form']++;
        if ((flags & FACE_FLOAT) !== 0) roles.float++;
        const label = labels[(v.fLabel[f] ?? 0) - 1];
        if (label === undefined) continue;
        const role = store.roleNames[v.fRole[f] ?? 0] ?? '';
        label.roles[role] = (label.roles[role] ?? 0) + 1;
      }
      return {
        faces: store.faceCount,
        edges: store.edgeCount,
        vertices: store.vertexCount,
        tags: [...store.tagNames],
        labels,
        materials: [...store.materialNames],
        roles,
        ...(this.output === undefined ? {} : { output: this.output }),
        ...(this.exportedNormals === undefined ? {} : { normals: this.exportedNormals }),
        ...(this.failure === undefined ? {} : { poisoned: this.failure }),
        journal: this.entries,
      };
    }
    this.ensureTsAuthority();
    const labels = this.mesh.labelNames.slice(1).map((label) => ({
      label,
      roles: {} as Record<string, number>,
    }));
    const roles = { form: 0, detail: 0, tool: 0, float: 0 };
    for (const f of this.mesh.faces()) {
      roles[partRole(this.mesh, f)]++;
      if (((this.mesh.fFlags[f] as number) & FACE_FLOAT) !== 0) roles.float++;
      const label = labels[(this.mesh.fLabel[f] as number) - 1];
      if (label === undefined) continue;
      const role = this.mesh.roleNames[this.mesh.fRole[f] as number] ?? '';
      label.roles[role] = (label.roles[role] ?? 0) + 1;
    }
    return {
      faces: this.mesh.faceCount,
      edges: this.mesh.edgeCount,
      vertices: this.mesh.vertexCount,
      tags: [...this.mesh.tagNames],
      labels,
      materials: [...this.mesh.materialNames],
      roles,
      ...(this.output === undefined ? {} : { output: this.output }),
      ...(this.exportedNormals === undefined ? {} : { normals: this.exportedNormals }),
      ...(this.failure === undefined ? {} : { poisoned: this.failure }),
      journal: this.entries,
    };
  }

  /**
   * Canonical FXEM bytes of the current mesh. A poisoned session's bytes are its partial
   * state: used as an operand (append, array, booleans, shrinkwrap), they fail with the
   * session's first failure instead of adding partial geometry.
   */
  snapshot(): Uint8Array {
    let bytes: Uint8Array;
    if (this.authority === 'rust' && this.rustStore !== undefined && !this.rustMirrorMatchesTs) {
      const temp = new EditMesh();
      syncRustToTs(this.rustStore, temp);
      bytes = encodeSnapshot(temp);
    } else {
      bytes = encodeSnapshot(this.mesh);
    }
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
    if (state.rust !== undefined) this.releaseRustSnapshot(state.rust);
  }

  /** Everything an operation can change, for rollback by `try()` and the operation boundary. */
  private captureState(): SessionState {
    let mesh: EditMesh | undefined;
    let rust: RustSessionSnapshot | undefined;
    if (this.authority === 'rust' && this.rustStore !== undefined && !this.isExposedMeshDirty()) {
      const store = this.rustStore;
      rust = {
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
    } else {
      if (this.authority === 'rust' && this.rustStore !== undefined && !this.rustMirrorMatchesTs) {
        syncRustToTs(this.rustStore, this.mesh).unwrap();
        this.rustMirrorMatchesTs = true;
      }
      mesh = this.mesh.clone();
    }
    return {
      mesh,
      rust,
      generations:
        this.generations ??
        (mesh !== undefined && invariantChecksEnabled() ? generationsOf(mesh) : undefined),
      failure: this.failure,
      entries: this.entries.length,
      checkpoints: this.checkpoints.length,
      steps: this.steps.length,
      stepBytes: this.stepBytes,
      drawings: [...this.drawings],
      contours: [...this.contours],
      surfaces: [...this.surfaces],
      domainChannel: this.domainChannel,
      adoptedCarrier: this.adoptedCarrier,
      adoptedPatches: [...this.adoptedPatches],
      featureLines: [...this.featureLines],
      shapes: new Map(this.shapes),
      qualitySources: new Map(this.qualitySources),
      layouts: this.layouts.map((layout) => ({ layout, fields: { ...layout } })),
      provenance: this.provenance,
      output: this.output,
      normals: this.exportedNormals,
    };
  }

  private restoreState(state: SessionState): void {
    if (state.rust !== undefined) {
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
      this.authority = 'rust';
      this.rustMirrorMatchesTs = false;
      this.generations = undefined;
      this.releaseRustSnapshot(state.rust);
      if (this.editMeshExposed) {
        syncRustToTs(this.rustStore, this.mesh);
        this.mirroredShapeStamp = this.mesh.shapeStamp;
        this.mirroredTopologyStamp = this.mesh.topologyStamp;
      }
    } else {
      if (this.rustStore !== undefined) {
        this.disposeRustStoreIfUnheld(this.rustStore);
        this.rustStore = undefined;
      }
      this.authority = 'ts';
      this.rustMirrorMatchesTs = false;
      if (state.mesh !== undefined) takeMeshState(this.mesh, state.mesh);
      this.generations =
        state.generations === undefined
          ? undefined
          : { ...state.generations, replaceEpoch: this.mesh.replaceEpoch };
    }
    this.failure = state.failure;
    this.entries.splice(state.entries);
    this.checkpoints.splice(state.checkpoints);
    this.steps.splice(state.steps);
    this.stepBytes = state.stepBytes;
    replaceAll(this.drawings, state.drawings);
    replaceAll(this.contours, state.contours);
    replaceAll(this.surfaces, state.surfaces);
    this.domainChannel = state.domainChannel;
    this.adoptedCarrier = state.adoptedCarrier;
    this.adoptedPatches = [...state.adoptedPatches];
    replaceAll(this.featureLines, state.featureLines);
    this.shapes.clear();
    for (const [key, value] of state.shapes) this.shapes.set(key, value);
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
    if (
      this.authority === 'rust' &&
      this.rustStore !== undefined &&
      !this.isExposedMeshDirty() &&
      canExportInRust(options)
    ) {
      const exported = rustStoreExportMesh(this.rustStore, options, true);
      if (!exported.ok) return exported;
      if (this.captured) this.provenance = exported.value.sidecar;
      return ok(exported.value);
    }
    this.ensureTsAuthority();
    const { mesh: compacted, faceMap } = this.mesh.compact();
    const exported = exportMesh(
      compacted,
      options.normals?.mode === 'surface'
        ? { ...options, surfaces: this.surfaces, domain: this.domainChannel }
        : options,
    );
    if (!exported.ok) {
      // Report the session's face id, as operations do, not the compacted one.
      const face = exported.error.detail?.face;
      const session = typeof face === 'number' ? faceMap.indexOf(face) : -1;
      if (session < 0) return exported;
      const cause = exported.error;
      return err(
        modelingError(cause.code, cause.expected, { ...cause.detail, face: session }, cause.hint),
      );
    }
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

  /**
   * Whether joining `part` keeps one patch-domain carrier. Only an operand that holds
   * patch-domain data on a different channel than this session's own patch data is refused.
   * A session holds patch data when it records patches (its carrier is `domainChannel`) or
   * adopted a carrier from a patched operand; as an operand it counts the same way, and keeps
   * counting after all its patch faces were deleted (the record outlives the faces, so the
   * refusal errs on the safe side). A snapshot records no patches, so its carrier is only a
   * heuristic derived from its channels: uv2 present reads as a patch domain moved to uv2 (a
   * user-made uv2 is indistinguishable and treated the same), else uv1. A session without
   * patch data adopts the carrier of a patched operand once the join succeeds (the returned
   * thunk, run only for a join that went through) and from then on holds patch data itself,
   * so a later join is compared, not adopted. A uv1-only snapshot never marks a free host:
   * uv1 is the default channel of every lightmapped or projected bare mesh. Joins of sessions
   * that never moved a domain, and of bare meshes, are unaffected; a bare snapshot with uv1
   * is still compared against a host that holds patch data on uv2.
   */
  private joinCarrier(part: Model | Uint8Array, mesh: EditMesh): Result<() => void, ModelingError> {
    let theirs: CornerChannelName | undefined;
    if (part instanceof Model)
      theirs = part.surfaces.length > 0 || part.adoptedCarrier ? part.domainChannel : undefined;
    else if (mesh.channels.has('uv2')) theirs = 'uv2';
    else if (mesh.channels.has('uv1')) theirs = 'uv1';
    if (theirs === undefined) return ok(() => {});
    const adoptPatches = () => {
      if (!(part instanceof Model)) return;
      for (const name of [...part.surfaces.map((x) => x.name), ...part.adoptedPatches])
        if (!this.adoptedPatches.includes(name)) this.adoptedPatches.push(name);
    };
    if (this.surfaces.length === 0 && !this.adoptedCarrier) {
      if (part instanceof Uint8Array && theirs === 'uv1') return ok(() => {});
      return ok(() => {
        this.domainChannel = theirs;
        this.adoptedCarrier = true;
        adoptPatches();
      });
    }
    if (theirs === this.domainChannel) return ok(adoptPatches);
    const snapshot = part instanceof Uint8Array;
    return err(
      modelingError(
        'model-precondition',
        'a join keeps one patch-domain carrier: the operand holds its patch domain on the same channel as this session',
        {
          code: 'carrier-mismatch',
          host: this.domainChannel,
          operand: theirs,
          ...(snapshot ? { derived: true } : {}),
        },
        snapshot
          ? 'a snapshot records no carrier (derived from its uv channels): join the Model session itself, or move the patch domain of this session and the snapshot alike'
          : 'run uv.lightmap with domain copyTo-uv2 on the session that has not moved its patch domain, or move neither',
      ),
    );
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

  private boolean(
    operation: BooleanOperation,
    operand: Model | Uint8Array | FaceSelector,
    options: BooleanOptions,
  ): OpReport {
    const op = operation === 'split' ? 'splitBy' : operation;
    const described =
      operand instanceof Selector
        ? { selector: operand.description }
        : operand instanceof Model
          ? { operand: 'session' }
          : { operand: `fxem(${operand.length} bytes)` };
    const report = this.run(
      op,
      { ...described, ...options },
      options,
      (attribution, diagnostics) => {
        let target: { readonly mesh: EditMesh } | { readonly faces: readonly number[] };
        let adopt = () => {};
        if (operand instanceof Selector) {
          const ids = (operand as FaceSelector).resolve(this.mesh);
          if (!ids.ok) return ids;
          target = { faces: ids.value };
        } else if (operand instanceof Model) {
          if (operand === this) {
            return err(
              modelingError(
                'model-invalid-argument',
                'the operand is another session, an FXEM snapshot or a selection',
                {},
              ),
            );
          }
          if (operand.poisoned !== undefined) {
            return err(poisonedOperand(operand.poisoned));
          }
          const joined = this.joinCarrier(operand, operand.editMesh);
          if (!joined.ok) return joined;
          adopt = joined.value;
          target = { mesh: operand.editMesh };
        } else {
          const decoded = decodeOperand(operand);
          if (!decoded.ok) return decoded;
          const joined = this.joinCarrier(operand, decoded.value);
          if (!joined.ok) return joined;
          adopt = joined.value;
          target = { mesh: decoded.value };
        }
        const combined = booleanOp(
          this.mesh,
          operation,
          target,
          options,
          attribution,
          { tolerance: this.tolerance, ...this.computeOptions() },
          diagnostics,
        );
        if (combined.ok) adopt();
        return combined;
      },
    );
    if (report.status === 'ok') this.ensureRustAuthority();
    return report;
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

  private attribution(placement: Placement): Attribution {
    return {
      label:
        placement.label === undefined
          ? 0
          : this.mesh.nameIndex(this.mesh.labelNames, placement.label),
      material:
        placement.material === undefined
          ? 0
          : this.mesh.nameIndex(this.mesh.materialNames, placement.material),
      tag: placement.tag === undefined ? -1 : this.mesh.tagIndex(placement.tag, true),
    };
  }

  private runOn(
    op: string,
    faces: FaceSelector,
    args: object,
    body: (
      ids: number[],
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
      repair: RepairSink,
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport {
    return this.run(
      op,
      { selector: faces.description, ...args },
      args as Placement,
      (attribution, diagnostics, repair) => {
        const ids = faces.resolve(this.mesh);
        if (!ids.ok) return ids;
        return body(ids.value, attribution, diagnostics, repair);
      },
    );
  }

  private runIntent(
    op: string,
    selector: Selector<'face' | 'edge'>,
    args: object,
    edit: ModelingIntent,
  ): OpReport {
    const input = { selector: selector.description, ...args };
    if (this.authority === 'ts') {
      return this.run(op, input, {}, (_attr, diagnostics) => {
        const ids = selector.resolve(this.mesh);
        return ids.ok
          ? applyModelIntent(() => this.mesh, selector.domain, ids.value, edit, diagnostics)
          : ids;
      });
    }
    return this.runRustSelected(op, selector, args, (store, ids, diagnostics) =>
      applyModelIntent(() => store.views(), selector.domain, ids, edit, diagnostics),
    );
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
      () => {
        const log: SelectorLog = { uses: [], truncated: false };
        this.selectorLog = log;
        return recordSelectors(log, () => {
          const selector = target as Selector<'face' | 'vert'>;
          const native = this.rustStore;
          let store: RustEditMeshStore;
          let selectedIds: number[];
          if (this.authority === 'rust' && native !== undefined && !this.isExposedMeshDirty()) {
            const selected = resolveOnRustStore(native, selector, log);
            if (!selected.ok) return selected;
            store = native;
            selectedIds = selected.value;
          } else {
            const selected = selector.resolve(this.mesh);
            if (!selected.ok) return selected;
            const mapping: MeshSelectionMapping = { domain: selector.domain, ids: [] };
            const ensured = this.ensureRustAuthority(mapping);
            if (!ensured.ok) return ensured;
            const mapped = mapSelectorIds(selector, selected.value, mapping.ids);
            if (!mapped.ok) return mapped;
            store = ensured.value;
            selectedIds = mapped.value;
          }
          if (target.domain === 'vert') {
            verts = selectedIds;
          } else {
            const v = store.views();
            const seen = new Set<number>();
            for (const f of selectedIds) {
              const start = v.fHalf[f] ?? -1;
              let h = start;
              if (h < 0) continue;
              do {
                seen.add(v.hVert[h] ?? 0);
                h = v.hNext[h] ?? -1;
              } while (h >= 0 && h !== start);
            }
            verts = [...seen].sort((a, b) => a - b);
          }
          return ok(store);
        });
      },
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
      () => {
        const log: SelectorLog = { uses: [], truncated: false };
        this.selectorLog = log;
        return recordSelectors(log, () => {
          const native = this.rustStore;
          if (this.authority === 'rust' && native !== undefined && !this.isExposedMeshDirty()) {
            const selected = resolveOnRustStore(native, selector, log);
            if (!selected.ok) return selected;
            ids = selected.value;
            return ok(native);
          }
          const selected = selector.resolve(this.mesh);
          if (!selected.ok) return selected;
          const mapping: MeshSelectionMapping = { domain: selector.domain, ids: [] };
          const store = this.ensureRustAuthority(mapping);
          if (!store.ok) return store;
          const mapped = mapSelectorIds(selector, selected.value, mapping.ids);
          if (!mapped.ok) return mapped;
          ids = mapped.value;
          return store;
        });
      },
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
    prepareStore = () => this.ensureRustAuthority(),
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
        if (!storeRes.ok) {
          outcome = storeRes;
        } else {
          const store = storeRes.value;
          this.rustMirrorMatchesTs = false;
          outcome = body(store, this.rustAttribution(store, placement), diagnostics, repair);
        }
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
    if (!outcome.ok) {
      const cause = outcome.error;
      const failure = modelingError(
        cause.code,
        cause.expected,
        { ...cause.detail, site: base },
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
        {
          site: base,
          faces: currentFaces,
        },
      );
      this.failure = failure;
      return this.record(base, args, 'failed', roles, before, started, failure, diagnostics);
    }
    if (PRODUCING_OPS.has(op)) {
      const produced = Object.values(roles).reduce((sum, n) => sum + n, 0);
      if (produced === 0) {
        const failure = modelingError('model-op-no-effect', `${op} produces at least one face`, {
          site: base,
        });
        this.failure = failure;
        return this.record(base, args, 'failed', roles, before, started, failure, diagnostics);
      }
    }
    if (this.editMeshExposed && this.authority === 'rust' && this.rustStore !== undefined) {
      syncRustToTs(this.rustStore, this.mesh);
      this.mirroredShapeStamp = this.mesh.shapeStamp;
      this.mirroredTopologyStamp = this.mesh.topologyStamp;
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
    if (!outcome.ok) {
      const cause = outcome.error;
      const failure = modelingError(
        cause.code,
        cause.expected,
        { ...cause.detail, site: base },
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
        {
          site: base,
          faces: currentFaces,
        },
      );
      this.failure = failure;
      return this.record(base, args, 'failed', roles, before, started, failure, diagnostics);
    }
    if (PRODUCING_OPS.has(op)) {
      const produced = Object.values(roles).reduce((sum, n) => sum + n, 0);
      if (produced === 0) {
        const failure = modelingError('model-op-no-effect', `${op} produces at least one face`, {
          site: base,
        });
        this.failure = failure;
        return this.record(base, args, 'failed', roles, before, started, failure, diagnostics);
      }
    }
    return this.record(base, args, 'ok', roles, before, started, undefined, diagnostics);
  }

  private run(
    op: string,
    args: unknown,
    placement: Placement,
    body: (
      attribution: Attribution,
      diagnostics: OpDiagnostic[],
      repair: RepairSink,
    ) => Result<RoleCounts, ModelingError>,
  ): OpReport {
    this.ensureTsAuthority();
    const opIndex = this.entries.length;
    const label = placement.label;
    const before = this.mesh.topologyStamp;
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
    let repair: RepairReport | undefined;
    const log: SelectorLog = { uses: [], truncated: false };
    this.selectorLog = log;
    const captureRollback = this.rollbackOnInternal ?? (this.captured || invariantChecksEnabled());
    const saved = captureRollback ? this.captureState() : undefined;
    let outcome: Result<RoleCounts, ModelingError>;
    let restored = false;
    try {
      try {
        outcome = recordSelectors(log, () =>
          body(this.attribution(placement), diagnostics, (report) => {
            repair = report;
          }),
        );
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
    if (!outcome.ok) {
      const cause = outcome.error;
      const failure = modelingError(
        cause.code,
        cause.expected,
        { ...cause.detail, site: base },
        cause.hint,
      );
      this.failure = failure;
      return this.record(base, args, 'failed', {}, before, started, failure, diagnostics);
    }
    const roles = outcome.value;
    if (this.mesh.faceCount > this.faceBudget) {
      const failure = modelingError(
        'model-work-budget',
        `the mesh stays within ${this.faceBudget} faces`,
        {
          site: base,
          faces: this.mesh.faceCount,
        },
      );
      this.failure = failure;
      return this.record(base, args, 'failed', roles, before, started, failure, diagnostics);
    }
    if (PRODUCING_OPS.has(op)) {
      const produced = Object.values(roles).reduce((sum, n) => sum + n, 0);
      if (produced === 0) {
        const failure = modelingError('model-op-no-effect', `${op} produces at least one face`, {
          site: base,
        });
        this.failure = failure;
        return this.record(base, args, 'failed', roles, before, started, failure, diagnostics);
      }
    }
    return this.record(base, args, 'ok', roles, before, started, undefined, diagnostics, repair);
  }

  private assertInvariants(op: string): void {
    if (this.authority === 'rust' && this.rustStore !== undefined && !this.rustMirrorMatchesTs) {
      const probe = new EditMesh();
      syncRustToTs(this.rustStore, probe);
      const violations = debugValidate(probe);
      if (violations.length > 0) throw new InvariantError(op, violations);
      this.generations = undefined;
      return;
    }
    const violations = debugValidate(this.mesh, this.generations);
    if (violations.length > 0) throw new InvariantError(op, violations);
    this.generations = generationsOf(this.mesh);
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
    if (status === 'ok' && invariantChecksEnabled()) this.assertInvariants(base.op);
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
    return err(
      modelingError(
        res.error.code,
        res.error.expected,
        {
          ...res.error.detail,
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
    const expected =
      c.kind === 'nonEmpty'
        ? res.error.expected
        : `selector ${selector.description} matches ${c.kind === 'exactly' ? 'exactly' : 'at least'} ${c.count}`;
    return err(
      modelingError('model-selection-cardinality', expected, {
        selector: selector.description,
        matched: ids.length,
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
  readonly mesh: EditMesh | undefined;
  readonly rust: RustSessionSnapshot | undefined;
  readonly generations: Generations | undefined;
  readonly failure: ModelingError | undefined;
  readonly entries: number;
  readonly checkpoints: number;
  readonly steps: number;
  readonly stepBytes: number;
  readonly drawings: ResolvedDrawing[];
  readonly contours: Contour[];
  readonly surfaces: NamedSurface[];
  readonly domainChannel: CornerChannelName;
  readonly adoptedCarrier: boolean;
  readonly adoptedPatches: string[];
  readonly featureLines: FeatureLine[];
  readonly shapes: Map<string, exact.Shape>;
  readonly qualitySources: Map<string, number>;
  readonly layouts: { readonly layout: DeclaredLayout; readonly fields: DeclaredLayout }[];
  readonly provenance: ModelDiagnostics['provenance'];
  readonly output: string | undefined;
  readonly normals: NormalMode | undefined;
}

export function model(options: ModelOptions = {}): Model {
  return new Model(options);
}
