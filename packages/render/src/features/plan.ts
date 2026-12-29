import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, ScheduleWorkScope, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { meshAttributeWindow } from '@forgeax/engine-geometry';
import type { MaterialCookRasterContext } from '@forgeax/engine-pack/material-cook';
import {
  type AdaptRenderFeatureOptions,
  adaptKernelRenderFeature,
  collectKernelProjectedDecalInputs,
  createKernelFeatureBridgeWorldHooks,
  createKernelFullscreenRenderFeature,
  type FeatureTextureReadbackResult,
  type FrameDomainObservation,
  type KernelAdaptableFeatureLike,
  KernelAdaptedRenderFeatureHost,
  type KernelAssetApi,
  type KernelDeclarativeExtractContext,
  type KernelDeclarativeExtractView,
  type KernelDeclarativeFrameContext,
  type KernelDeclarativePlanContext,
  type KernelDeclarativePlanView,
  type KernelDeclarativeRenderFeature,
  type KernelError,
  type KernelOwnedAssetApi,
  type KernelRenderFeatureGraphResourceState,
  type KernelStandardSceneRenderer,
  type MotionBlurParams,
  type ProjectedDecalDrawInput,
  type RenderError,
  type RenderExtent,
  type RenderFeatureCapabilityKey,
  type RenderFeatureCapturePolicy,
  type RenderFeatureCompletion,
  type RenderFeatureLogicalTarget,
  type RenderFeatureMaterialShaderContract,
  type RenderFeatureNativePlanBuilder,
  type RenderFeaturePlacement,
  type RenderFeatureShaderModuleMode,
  type RenderFeatureViewContext,
  type AdaptedRenderFeatureRuntime as RK_AdaptedRenderFeatureRuntime,
  type FullscreenRenderFeatureOptions as RK_FullscreenRenderFeatureOptions,
  type Result as RK_Result,
  type resolveKernelCapabilities,
  type SceneDataCatalog,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import {
  type Asset,
  AssetError,
  type AssetHandle,
  err,
  ok,
  type Result,
} from '@forgeax/engine-types';
import type { EcsSceneBridge } from '../bridge/ecs-scene-bridge';
import {
  DirectionalLight,
  Fog,
  Instances,
  MeshFilter,
  MeshRenderer,
  PostProcessParams,
  ProjectedDecal,
  Skylight,
} from '../components/index';
import {
  resolveVisibility,
  Visibility,
  type VisibilitySnapshot,
  VisibilityStateValue,
} from '../components/visibility';
import type { CameraSnapshot, FrameReceipt } from '../render-contract';
import type { RenderResourceScope } from '../resource-scope';

export {
  type AdaptedFeatureBatchView,
  type AdaptedFeatureSelectedView,
  type AdaptRenderFeatureOptions,
  captureUnusedSurfaceData,
  cloneOwnedRenderFeaturePlanSignatureSnapshot,
  cloneRenderFeaturePlanSignatureSnapshot,
  type FullscreenRenderFeatureDeclaration,
  type FullscreenRenderFeatureStage,
  featureResourceKey,
  featureScopeKey,
  fullscreenRenderFeatureDeclaration,
  isRenderFeatureTextureSource,
  type MotionBlurInvalidParamsDetail,
  type MotionBlurParams,
  MotionBlurValidationError,
  type PreparedKind,
  type RenderFeatureBindingValue,
  type RenderFeatureCapabilityKey,
  type RenderFeatureCompletion,
  type RenderFeatureDiagnostics,
  type RenderFeatureDispatch,
  type RenderFeatureDraw,
  type RenderFeatureDrawDeclaration,
  type RenderFeatureErrorCode,
  type RenderFeatureFullscreenProgramDeclaration,
  type RenderFeatureFullscreenRead,
  type RenderFeatureGpuBufferInitialization,
  type RenderFeatureLogicalTarget,
  type RenderFeatureMaterialShaderBindingContract,
  type RenderFeatureMaterialShaderContract,
  type RenderFeaturePassDeclaration,
  type RenderFeaturePlacement,
  type RenderFeaturePlan,
  type RenderFeaturePlanSignatureMetrics,
  type RenderFeaturePlanSignatureSnapshot,
  type RenderFeatureProfileGraphPass,
  type RenderFeatureRecovery,
  type RenderFeatureResourceDeclaration,
  type RenderFeatureSampledTarget,
  type RenderFeatureSamplerDescriptor,
  type RenderFeatureSceneSdfDescriptor,
  type RenderFeatureShaderModuleMode,
  type RenderFeatureSignatureTokenReuseMetrics,
  type RenderFeatureSourceFailure,
  type RenderFeatureStage,
  type RenderFeatureStatus,
  type RenderFeatureSubmission,
  type RenderFeatureTemporalStage,
  type RenderFeatureTextureDescriptor,
  type RenderFeatureTextureReference,
  type RenderFeatureTextureSource,
  type RenderFeatureViewContext,
  type RenderFeatureWork,
  type RenderFeatureWorkPlan,
  type RenderFeatureWorkScope,
  renderFeaturePlanSignature,
  renderFeaturePlanSignatureSnapshotEquals,
  renderFeatureTextureSource,
  validateRenderFeaturePlan,
  validRenderFeatureTemporalStage,
} from '@forgeax/engine-render-kernel';

export type AdaptedRenderFeatureRuntime = RK_AdaptedRenderFeatureRuntime<World>;
export type RenderFeatureGraphResourceState = KernelRenderFeatureGraphResourceState;
export type RenderFeaturePlanView = KernelDeclarativePlanView<
  MotionBlurParams,
  RenderExtent,
  RenderFeatureLogicalTarget,
  SceneDataCatalog
>;
export type RenderFeaturePlanContext = KernelDeclarativePlanContext<
  ScheduleWorkScope,
  RenderFeatureNativePlanBuilder,
  Asset,
  RenderResourceScope['resolveMaterialTemplate'],
  MaterialCookRasterContext,
  RenderFeaturePlanView,
  RenderFeatureMaterialShaderContract
>;
export type RenderFeatureFrameContext = KernelDeclarativeFrameContext<RenderFeatureViewContext>;
export interface RenderFeatureHiddenEntityReport {
  readonly entity: EntityHandle;
}
export type RenderFeatureExtractView = KernelDeclarativeExtractView<
  RenderFeatureFrameContext,
  CameraSnapshot
>;
export type RenderFeatureExtractContext = KernelDeclarativeExtractContext<
  World,
  RenderFeatureExtractView,
  MaterialCookRasterContext,
  VisibilitySnapshot,
  EntityHandle,
  RenderError,
  ScheduleWorkScope,
  Asset
>;
export type FullscreenRenderFeatureOptions =
  RK_FullscreenRenderFeatureOptions<RenderFeatureExtractContext>;
export type RenderFeature<FrameData> = KernelDeclarativeRenderFeature<
  FrameData,
  RenderFeatureExtractContext,
  RenderFeaturePlanContext,
  RenderError,
  RenderFeatureCapturePolicy,
  RenderFeatureCompletion,
  FrameDomainObservation,
  FrameReceipt,
  FeatureTextureReadbackResult,
  RenderFeatureCapabilityKey,
  RenderFeatureShaderModuleMode,
  RenderFeaturePlacement
> & { readonly source?: RenderFeature<unknown> };

export function createFullscreenRenderFeature(
  options: FullscreenRenderFeatureOptions,
): RenderFeature<boolean | undefined> {
  return createKernelFullscreenRenderFeature<RenderFeatureExtractContext, RenderFeaturePlanContext>(
    options,
  ) as RenderFeature<boolean | undefined>;
}

export function captureFeatureSourceAssetVersion(
  context: RenderFeatureExtractContext,
  handle: number,
  captured?: Readonly<{ revision: number; value: Asset }>,
): Result<
  Readonly<{ handle: number; revision: number; value: Asset; contentRevision?: number }>,
  AssetError
> {
  if (captured !== undefined) {
    const version = { handle, ...captured };
    context.referenceAssetVersion?.(version);
    return ok(version);
  }
  if (!context.world.assets)
    return err(
      new AssetError({
        code: 'asset-not-found',
        expected: 'a source asset owner',
        hint: 'attach the source AssetRegistry before Feature extraction',
      }),
    );
  const snapshot = runtimeAssets(context.world.assets).snapshot(handle);
  if (!snapshot.ok) return snapshot;
  try {
    const revision = snapshot.value.version(handle);
    if (!revision.ok) return revision;
    const asset = snapshot.value.read<Asset>(handle);
    if (!asset.ok) return asset;
    const version = {
      handle,
      revision: revision.value,
      value: asset.value,
      contentRevision: revision.value,
    };
    context.referenceAssetVersion?.(version);
    return ok(version);
  } finally {
    snapshot.value.dispose();
  }
}

const ECS_FEATURE_BRIDGE_HOOKS = createKernelFeatureBridgeWorldHooks({
  PostProcessParams,
  Fog,
  DirectionalLight,
  Skylight,
  MeshFilter,
  MeshRenderer,
  Transform,
  GlobalTransform,
  Visibility,
  Instances,
  hiddenVisibilityValue: VisibilityStateValue.hidden,
  getWorldRead: (w) => (w as World)[worldRead],
  meshPositionWindow: (mesh) => meshAttributeWindow(mesh, 'position'),
});
export function adaptRenderFeatureToKernel<TFrame = unknown>(
  feature: RenderFeature<TFrame>,
  assets: KernelAssetApi & Partial<KernelOwnedAssetApi>,
  hdrFormat: GPUTextureFormat,
  options?: AdaptRenderFeatureOptions,
): AdaptedRenderFeatureRuntime {
  return adaptKernelRenderFeature<TFrame, World>(
    feature as unknown as KernelAdaptableFeatureLike<TFrame>,
    assets,
    hdrFormat,
    { ...options, worldHooks: ECS_FEATURE_BRIDGE_HOOKS },
  );
}

export class AdaptedRenderFeatureHost extends KernelAdaptedRenderFeatureHost<World> {
  constructor() {
    super(undefined, ECS_FEATURE_BRIDGE_HOOKS);
  }
  install<FD>(
    feature: RenderFeature<FD>,
    renderer: KernelStandardSceneRenderer,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    hdrFormat: GPUTextureFormat,
    outputFormat: GPUTextureFormat,
    caps: ReturnType<typeof resolveKernelCapabilities>,
  ): RK_Result<void, KernelError> {
    return this.installFeature(
      feature as unknown as KernelAdaptableFeatureLike<unknown> & { readonly identity: string },
      renderer,
      assets,
      hdrFormat,
      outputFormat,
      caps,
    );
  }
}

export function collectProjectedDecalInputs(
  world: World,
  ecsSource: EcsSceneBridge<World>,
  renderer: KernelStandardSceneRenderer,
): ProjectedDecalDrawInput[] {
  const dc = world.components.resolve(ProjectedDecal.name) ?? ProjectedDecal;
  const dq = world.query({ read: [dc] });
  if (!dq.ok) return [];
  let hasDecal = false;
  dq.value.forEach(() => {
    hasDecal = true;
  });
  if (!hasDecal) return [];
  let vis: VisibilitySnapshot | undefined;
  return collectKernelProjectedDecalInputs({
    world: world as never,
    comps: { ProjectedDecal, Transform, GlobalTransform },
    isHidden: (e) => {
      vis ??= resolveVisibility(world);
      return vis.effective(e as EntityHandle) === 'hidden';
    },
    readMaterialAsset: (mh) =>
      ecsSource.assets?.materialCache.read(world, mh as AssetHandle)?.asset,
    resolveTexId: (v, mh) => {
      if (typeof v === 'number') {
        return v > 0
          ? ecsSource.resolveMaterialTextureId(
              world,
              renderer,
              { texture: v as AssetHandle<'texture'> },
              mh,
            )
          : undefined;
      }
      if (typeof v === 'string')
        return ecsSource.resolveMaterialTextureId(world, renderer, { texture: v }, mh);
      if (v && typeof v === 'object' && ('texture' in v || 'source' in v)) {
        return ecsSource.resolveMaterialTextureId(
          world,
          renderer,
          v as import('@forgeax/engine-types').MaterialTextureValue,
          mh,
        );
      }
      return undefined;
    },
  });
}
