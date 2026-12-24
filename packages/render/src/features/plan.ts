import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, ScheduleWorkScope, World } from '@forgeax/engine-ecs';
import { meshAttributeWindow } from '@forgeax/engine-geometry';
import type { MaterialCookRasterContext } from '@forgeax/engine-pack/material-cook';
import * as K from '@forgeax/engine-render-kernel';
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
import type { ExtractedCloudLayer } from '../cloud/extract';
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

export type AdaptedRenderFeatureRuntime = K.AdaptedRenderFeatureRuntime<World>;
export type RenderFeatureGraphResourceState = K.KernelRenderFeatureGraphResourceState;
export type RenderFeaturePlanView = K.KernelDeclarativePlanView<
  K.MotionBlurParams,
  K.RenderExtent,
  K.RenderFeatureLogicalTarget,
  K.SceneDataCatalog
>;
export type RenderFeaturePlanContext = K.KernelDeclarativePlanContext<
  ScheduleWorkScope,
  K.RenderFeatureNativePlanBuilder,
  Asset,
  RenderResourceScope['resolveMaterialTemplate'],
  MaterialCookRasterContext,
  RenderFeaturePlanView,
  K.RenderFeatureMaterialShaderContract
>;
export type RenderFeatureFrameContext = K.KernelDeclarativeFrameContext<
  ExtractedCloudLayer,
  K.RenderFeatureViewContext
>;
export interface RenderFeatureHiddenEntityReport {
  readonly entity: EntityHandle;
}
export type RenderFeatureExtractView = K.KernelDeclarativeExtractView<
  RenderFeatureFrameContext,
  CameraSnapshot
>;
export type RenderFeatureExtractContext = K.KernelDeclarativeExtractContext<
  World,
  RenderFeatureExtractView,
  MaterialCookRasterContext,
  VisibilitySnapshot,
  EntityHandle,
  K.RenderError,
  ScheduleWorkScope,
  Asset
>;
export type FullscreenRenderFeatureOptions =
  K.FullscreenRenderFeatureOptions<RenderFeatureExtractContext>;
export type RenderFeature<FrameData> = K.KernelDeclarativeRenderFeature<
  FrameData,
  RenderFeatureExtractContext,
  RenderFeaturePlanContext,
  K.RenderError,
  K.RenderFeatureCapturePolicy,
  K.RenderFeatureCompletion,
  K.FrameDomainObservation,
  FrameReceipt,
  K.FeatureTextureReadbackResult,
  K.RenderFeatureCapabilityKey,
  K.RenderFeatureShaderModuleMode,
  K.RenderFeaturePlacement
> & { readonly source?: RenderFeature<unknown> };

export function createFullscreenRenderFeature(
  options: FullscreenRenderFeatureOptions,
): RenderFeature<boolean | undefined> {
  return K.createKernelFullscreenRenderFeature<
    RenderFeatureExtractContext,
    RenderFeaturePlanContext
  >(options) as RenderFeature<boolean | undefined>;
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

const ECS_FEATURE_BRIDGE_HOOKS = K.createKernelFeatureBridgeWorldHooks({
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
  meshPositionWindow: (mesh) => meshAttributeWindow(mesh, 'position'),
});
export function adaptRenderFeatureToKernel<TFrame = unknown>(
  feature: RenderFeature<TFrame>,
  assets: K.KernelAssetApi & Partial<K.KernelOwnedAssetApi>,
  hdrFormat: GPUTextureFormat,
  options?: K.AdaptRenderFeatureOptions,
): AdaptedRenderFeatureRuntime {
  return K.adaptKernelRenderFeature<TFrame, World>(
    feature as unknown as K.KernelAdaptableFeatureLike<TFrame>,
    assets,
    hdrFormat,
    { ...options, worldHooks: ECS_FEATURE_BRIDGE_HOOKS },
  );
}

export class AdaptedRenderFeatureHost extends K.KernelAdaptedRenderFeatureHost<World> {
  constructor() {
    super(undefined, ECS_FEATURE_BRIDGE_HOOKS);
  }
  install<FD>(
    feature: RenderFeature<FD>,
    renderer: K.KernelStandardSceneRenderer,
    assets: K.KernelAssetApi & K.KernelOwnedAssetApi,
    hdrFormat: GPUTextureFormat,
    outputFormat: GPUTextureFormat,
    caps: ReturnType<typeof K.resolveKernelCapabilities>,
  ): K.Result<void, K.KernelError> {
    return this.installFeature(
      feature as unknown as K.KernelAdaptableFeatureLike<unknown> & { readonly identity: string },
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
  renderer: K.KernelStandardSceneRenderer,
): K.ProjectedDecalDrawInput[] {
  const vis = resolveVisibility(world);
  return K.collectKernelProjectedDecalInputs({
    world: world as never,
    comps: { ProjectedDecal, Transform, GlobalTransform },
    isHidden: (e) => vis.effective(e as EntityHandle) === 'hidden',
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
