import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { enableModelingKernelAutoInit } from '@forgeax/modeling-kernel/wasm/auto';

enableModelingKernelAutoInit();

import { loadModelingKernel } from '@forgeax/modeling-kernel/wasm';

export { loadModelingKernelPoly } from '@forgeax/modeling-kernel/wasm/poly';
export { loadModelingKernel };

/** Load full `modeling_kernel.wasm` on demand for legacy `model()` / NURBS / bake APIs. */
export async function loadModelingFull(): Promise<void> {
  await loadModelingKernel();
}
export type { Affine, Angles } from '../affine';
export {
  type AssetMaterialUv,
  type AssetPart,
  type AssetStats,
  type AssetStatsOptions,
  assetStats,
  textureBytes,
} from '../asset-budget';
export type { BakeCheck, BakeValidateOptions } from '../bake-checks';
export type { BevelOptions } from '../bevel';
export type { BooleanOptions } from '../boolean';
export type { SourceSite } from '../capture';
export type {
  BooleanOperation,
  ComputeBackend,
  ComputeBackendName,
  ComputeJobKind,
  ComputeJobParams,
  ComputeJobProvenance,
  ComputeJobReport,
  ComputeJobRequest,
  ComputeJobResult,
  ComputeLocation,
  ComputeLocationReason,
  ComputeOptions,
  ComputePolicy,
  ComputeQuality,
  ConstraintLevel,
  EdgeProvenance,
  FaceProvenance,
  QuadricKind,
  RegionJobParams,
  RegionOperation,
  RemeshConstraints,
  RemeshJobParams,
  RemeshOperation,
  SkinBindJobParams,
  SkinBone,
  SolveMethod,
  SolveSparseParams,
  SourceFaceProvenance,
  SubdivideJobParams,
  SubdivisionBoundary,
  SubdivisionScheme,
  UnwrapMethod,
  UvChartJobParams,
  UvChartMetrics,
  UvChartProvenance,
  UvIslandMetrics,
  UvIslandProvenance,
  UvPackJobParams,
  UvPackProvenance,
  UvPinRule,
  UvPlacement,
  UvRefineStatus,
  UvStraightenIsland,
  UvStraightenJobParams,
  UvStraightenProvenance,
  UvStraightenStatus,
  UvUnwrapJobParams,
  VoxelJobParams,
  VoxelOperation,
  VoxelSign,
} from '../compute/job';
export type { Flow, FlowGuide } from '../compute/line-field';
export {
  type Frame,
  type FrameAtOptions,
  type FrameMode,
  type ParametricCurveOptions,
  type PathBend,
  type PathInput,
  type PathSampleOptions,
  type PathSpec,
  type PathStationsOptions,
  path,
  type SampledPath,
} from '../curve';
export type {
  ClipReport,
  ExportOptions,
  ExportReport,
  ExportResult,
  ExportSidecar,
  NormalMode,
} from '../finish';
export type {
  ConnectivityOptions,
  ConnectivityPose,
  ConnectivityReport,
  DesignedContact,
  FitCheck,
  FloatingPart,
  InterferenceBasis,
  InterferenceOptions,
  InterferencePair,
  InterferenceReason,
  InterferenceReport,
  InterferenceStatus,
  ScanOptions,
  ScanPair,
  ScanReport,
  ScanSample,
  ScanStatus,
} from '../interference';
export type { PatchLayoutSpec } from '../layout';
export type { CornerChannelName, PartRole } from '../mesh';
export {
  type BatchedMeshDelivery,
  batchMeshDeliveryParts,
  type MeshBatchRangeMapping,
  type MeshDeliveryPartInput,
  type MeshPartRange,
} from '../mesh-delivery';
export type { MeshQualityLimits, MeshQualityReport } from '../mesh-quality';
export type {
  CornerChannelView,
  EditMeshSoaViews,
  EditMeshStore,
  MeshSnapshotToken,
} from '../mesh-store-rust';
export type { ExportTopology } from '../mesh-topology';
export {
  type AffineMatrix,
  type AttributeChanges,
  type Checkpoint,
  type CutPlaneKeepBoth,
  type CutPlaneKeepSide,
  type CutPlaneOptions,
  type EdgeAttributeChanges,
  type FaceAttributeChanges,
  type FinishOptions,
  type JournalEntry,
  type MaterialFinishOptions,
  type Model,
  type ModelBoundSelection,
  type ModelDiagnostics,
  type ModelInspection,
  type ModelOptions,
  type ModelSnapshot,
  model,
  type OpReport,
  type OpStatus,
  type SmoothOperation,
  type SnapshotReadOptions,
  type StepSnapshot,
  type TransformOptions,
} from '../model';
export type {
  ArapHandle,
  ArapOptions,
  AxisRange,
  BendOptions,
  CageOptions,
  CurveDeformOptions,
  CutPlane,
  DeformBounds,
  DeformSolverOptions,
  Falloff,
  FalloffCurve,
  FalloffDistance,
  HandleRotation,
  HoleCutOptions,
  HoleKind,
  ImplicitSmoothOptions,
  KnifeOptions,
  LatticeOptions,
  LayerOptions,
  LoopCutOptions,
  PathExtrudeOptions,
  PinRule,
  PlaneCutOptions,
  PreserveLevel,
  PreserveOptions,
  RemeshOptions,
  SimplifyOptions,
  SmoothOptions,
  SoftOptions,
  SpherizeOptions,
  TaperOptions,
  TilingOptions,
  TwistOptions,
} from '../model-op-types';
export type {
  BoundaryChain,
  ChainCounts,
  ChainKind,
  CoverageReference,
  CoverageReport,
  CrossPart,
  DesignedBoundary,
  ValidateOptions,
  ValidationCode,
  ValidationReport,
  WatertightOptions,
  WatertightPart,
  WatertightReport,
} from '../model-validation';
export type {
  OpDiagnostic,
  ProjectionMode,
  ProjectOptions,
  RegionMode,
  RepairReport,
  RepairSite,
  RoleCounts,
} from '../ops';
export type { BakeGroupsOptions, PartGroup } from '../part-groups';
export type { QuadMetrics, QuadOptions } from '../planar';
export type { PoseReport, PoseReportOptions } from '../pose-report';
export type {
  BoxOptions,
  ConeOptions,
  CylinderOptions,
  ExtrudePolygonOptions,
  PlaneOptions,
  Point2,
  PolygonOptions,
  RevolveOptions,
  SphereOptions,
  TorusOptions,
} from '../primitives';
export {
  type OffsetOptions,
  type Region2,
  type RegionInput,
  type RegionOptions,
  type RegionResult,
  region2d,
  type Shape2,
} from '../region2d';
export type { Issue, Severity } from '../report';
export {
  type AutoWeightOptions,
  type BindReport,
  type ClaimConflict,
  type Clamp,
  type JointEffort,
  type JointKind,
  type JointPose,
  type JointSpec,
  type JointStop,
  type JointValue,
  type LimitMode,
  type LoopSolution,
  type MobilityReport,
  type MotionReport,
  type MotionReportOptions,
  type PathInterpolation,
  type PhaseClaim,
  type PhaseClaimsCode,
  type PhaseClaimsOptions,
  type PhaseClaimsReport,
  type Pose,
  type PoseKey,
  type PoseOptions,
  type PosePath,
  type PoseResult,
  type Range,
  type ReleaseFace,
  type ReleaseOptions,
  type ReleaseReport,
  type Rig,
  type RigClipSpec,
  type RigExportForm,
  type RigFinishOptions,
  type RigPart,
  type RigSpec,
  type RigSweepOptions,
  rig,
  type SkinWeights,
  type StopCheck,
  type StopFinding,
  type StopReport,
  type StopReportOptions,
} from '../rig';
export type { LoopClosure, LoopSpec } from '../rig-loops';
export type { SeamVisibilityOptions, SeamVisibilityReport } from '../seam-visibility';
export {
  type Cardinality,
  type Domain,
  type EdgeSelector,
  type FaceSelector,
  type HitRule,
  type Inclusion,
  type Selector,
  type SelectorAst,
  type SelectorUse,
  sel,
  type VertSelector,
} from '../selectors';
export type {
  ApplyDraftOptions,
  ShellDirection,
  ShellFlange,
  ShellOptions,
  ShrinkwrapMode,
  ShrinkwrapOptions,
} from '../shell';
export type {
  PartVisibility,
  VisibilityAudit,
  VisibilityFinding,
  VisibilityFindingCode,
  VisibilityOptions,
} from '../shut-lines';
export {
  type SketchConstraint,
  type SketchCurve,
  type SketchOptions,
  type SketchSolution,
  type SketchSpec,
  sketch,
} from '../sketch';
export type { LimitKind, LimitOptions, LimitSurface } from '../subd-limit';
export type { SubdivideOptions } from '../subdivide';
export type {
  DomainRegion,
  SurfaceImprint,
  SurfaceOptions,
  SurfacePatch,
} from '../surface';
export type { FeatureLine, NamedSurface, SurfaceSeam } from '../surface-analysis';
export type { SurfaceChannel, SurfaceCheck, SurfaceContract } from '../surface-contract';
export type { LoftMatch, LoftOptions, SweepOptions } from '../sweep';
export type {
  DomainAttachmentMatch,
  ParametricSurfaceFn,
  ParametricSurfacePoint,
  SurfaceSample,
  TessellateOptions,
  TessellateShellOffset,
} from '../tessellate';
export type { ThreadSpec } from '../threads';
export type {
  AutoUvOptions,
  ChannelOp,
  ChannelOptions,
  FromPatchOptions,
  LightmapOptions,
  PackOptions,
  PatchUvMode,
  SeamSource,
  StraightenOptions,
  SwatchUvOptions,
  TrimFit,
  TrimRegion,
  TrimTiling,
  TrimUvOptions,
  TrimVariation,
  UnwrapOptions,
  UvChannel,
  UvPadding,
  UvScaleSpec,
  UvScaleUnit,
} from '../uv';
export {
  CANONICAL_UV_SCALE_UNIT,
  resolveMetersPerUv,
  resolveUvPerMeter,
} from '../uv';
export type {
  VoxelFillOptions,
  VoxelizeOptions,
  VoxelMeshOptions,
  VoxelOffsetOptions,
  VoxelSurfaceOptions,
  VoxelUnionOptions,
} from '../voxel';

/** Descriptor plugin for the core procedural modeling API and Rust/WASM bridge. */
export function modelingCorePlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.modeling.core',
      displayName: 'Modeling Core',
      realm: 'shared',
      origin: 'engine',
      summary: 'Procedural geometry authoring, selectors, curves, rigs, and model session API.',
    },
    {
      name: 'modeling-core',
      apply() {
        enableModelingKernelAutoInit();
      },
    },
  );
}
