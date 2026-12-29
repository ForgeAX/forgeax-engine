import type { EntityHandle } from '@forgeax/engine-ecs';
import type {
  AtmosphereSkyKernelFeatureHandle,
  BindingSetBuilder,
  CloudCapabilities,
  CloudLayerInspection,
  CloudNoiseAtlas,
  KernelBindGroupLayoutEntry,
  KernelColorTargetDesc,
  KernelError,
  KernelGraphFrameResources,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelStandardCloudShadowSource,
  KernelStandardPipelineFrame,
  Result,
  ShaderProgramId,
  TemporalHistoryPool,
  TextureId,
} from '@forgeax/engine-render-kernel';
import type { ExtractedVolumeMaterial } from './authoring/extract';
import type { CloudLayerSettings, CloudRenderSettings } from './component';
import type { CloudLightingInput } from './lighting';

export const CLOUD_KERNEL_FEATURE = 'kernel.volumetric-cloud';
export const CLOUD_KERNEL_SHADOW_FEATURE = 'kernel.volumetric-cloud.shadow';

export interface CloudKernelLayer extends CloudLayerSettings {
  readonly owner: EntityHandle;
  readonly rendering: CloudRenderSettings;
  readonly lighting: CloudLightingInput;
  readonly material: ExtractedVolumeMaterial;
  readonly textures: readonly TextureId[];
  readonly blueNoise: TextureId | undefined;
  readonly blueNoiseAtlas: CloudNoiseAtlas | undefined;
}

export interface CloudKernelFeatureOptions {
  readonly historyPool: TemporalHistoryPool;
  readonly capabilities: CloudCapabilities;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly onGraphInvalidate?: (() => void) | undefined;
}

export type CloudKernelSkyCaptureSource = NonNullable<
  Parameters<NonNullable<AtmosphereSkyKernelFeatureHandle['setCloudSkyCaptureSource']>>[0]
>;

export interface CloudKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly shadowFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly surfaceShadow: KernelStandardCloudShadowSource;
  readonly atmosphereShadow: KernelStandardCloudShadowSource;
  readonly skyCapture: CloudKernelSkyCaptureSource;
  setLayer(layer: CloudKernelLayer | undefined): Result<void, KernelError>;
  requiresShadowPass(): boolean;
  resetHistory(): void;
  inspect(): CloudLayerInspection;
  dispose(): void;
}

export interface CloudPrograms {
  raster(
    key: string,
    code: () => string,
    colorFormats: readonly GPUTextureFormat[],
    colorTargets?: readonly KernelColorTargetDesc[],
    vertexEntryPoint?: string,
    sampleCount?: 1 | 4,
    volumeBindings?: readonly KernelBindGroupLayoutEntry[],
  ): Result<ShaderProgramId, KernelError>;
  compute(key: string, code: () => string): Result<ShaderProgramId, KernelError>;
}

export interface CloudRenderContext {
  readonly programs: CloudPrograms;
  readonly layer: CloudKernelLayer | undefined;
  volumeWgsl(view: 'shadow' | 'capture', targets?: KernelPipelineTargets): string;
  bindVolume(
    set: BindingSetBuilder,
    resources: KernelGraphFrameResources,
    frame: KernelStandardPipelineFrame,
    view: 'shadow' | 'capture',
    position?: readonly [number, number, number],
  ): void;
}
