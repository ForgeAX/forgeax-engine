import * as RK from '@forgeax/engine-render-kernel';
import type * as THREE from 'three/src/Three.Core.js';
import { unsupported } from '../errors.js';
import * as SC from '../scene/static-contract.js';
import type { ForgeaxWGSLNodeBuilder } from '../tsl/forgeax-wgsl-node-builder.js';
import { filteredEnvironmentSource } from '../webgl-environment.js';

export {
  bakeEquirectCubemapPayload,
  type CustomGeometryGroup as CustomGroup,
  canBlendReduceOpaqueAlpha,
  type EnsureRetainedMaterialOptions,
  isTwoPassDoubleSideTransparent as isTwoPassDoubleSideTransparentMaterial,
  type KernelAssetBridgeTarget as KernelAssetTarget,
  type LooseProps as Loose,
  type PackGeometryStreamsOptions as PackGeomOpts,
  type PointsBillboardOptions as PointsBbOpts,
  type ResolvedMaterialBlend,
  type RetainedRuntimeGeometryEntry as RuntimeGeometryEntry,
  type RetainedRuntimeTextureEntry as RuntimeTextureEntry,
  resolveMaterialBlendState as resolveThreeMaterialBlend,
  stripUndefinedProps as clean,
  type VersionedAssetBackend as ThinAssetBackend,
  type VersionedGeometryLike as ThreeGeometryLike,
  type VersionedMaterialLike as ThreeMaterialLike,
  type VersionedTextureLike as ThreeTextureLike,
} from '@forgeax/engine-render-kernel';

export type EnsureRuntimeMaterialOptions = RK.EnsureRetainedMaterialOptions<THREE.BufferGeometry>;
export type RuntimeMaterialEntry = RK.RetainedRuntimeMaterialEntry<THREE.Texture>;

export interface ThinThreeAssetBridgeOptions {
  readonly tslBuilder?: ForgeaxWGSLNodeBuilder | undefined;
  readonly maxTextureDimension2D?: number | undefined;
  readonly supportsNativeEnvPrefilter?: boolean | undefined;
  readonly opaqueDepthProvider?: (() => RK.TextureId | undefined) | undefined;
  readonly resolvePreserveOpaqueAlpha?: (() => boolean) | undefined;
  readonly flipYRenderTargetBaseColor?: boolean | undefined;
}

export class ThinThreeAssetBridge extends RK.KernelRetainedAssetBridge<
  THREE.Texture,
  THREE.BufferGeometry,
  THREE.Material
> {
  constructor(
    backendOrTarget: RK.VersionedAssetBackend | RK.KernelAssetBridgeTarget,
    options?: ThinThreeAssetBridgeOptions,
  ) {
    super(backendOrTarget, {
      surfaceCompiler: options?.tslBuilder,
      maxTextureDimension2D: options?.maxTextureDimension2D,
      supportsNativeEnvPrefilter: options?.supportsNativeEnvPrefilter,
      opaqueDepthProvider: options?.opaqueDepthProvider,
      resolvePreserveOpaqueAlpha: options?.resolvePreserveOpaqueAlpha,
      flipYRenderTargetBaseColor: options?.flipYRenderTargetBaseColor,
      resolveEnvironmentSource: filteredEnvironmentSource,
      isStaticMaterial: SC.isStaticMaterial,
      getStaticMaterialMeta: SC.getStaticMaterialMeta,
      auditStaticMaterial: SC.auditStaticMaterialFastPath,
      clearStaticMaterialDirty: SC.clearStaticMaterialDirty,
      isStrictMaterialAudit: SC.isMaterialContractAuditStrict,
      reportMaterialAuditViolation: SC.reportMaterialContractAuditViolation,
      onUnsupportedTexture: (reason) => unsupported(reason).unwrap(),
    });
  }
}
