import type { BufferId, KernelAssetApi, KernelOwnedAssetApi } from '../core-index.js';
import {
  adaptRenderFeatureToKernel,
  type FeatureBridgeWorldHooks,
  mapPlacementToKernelStage,
  type RawSceneDepthDraw,
  type RawWorldSdfRow,
} from './feature-bridge/adapter.js';
import {
  resolveShaderFromRegistry,
  type WorldShaderRegistryLike,
} from './feature-bridge/predicates.js';

export {
  type FeatureBridgeWorldHooks,
  type RawSceneDepthDraw,
  type RawWorldSdfRow,
  resolveShaderFromRegistry,
  type WorldShaderRegistryLike,
};

export interface KernelAdaptableFeatureLike<TFrame = unknown> {
  readonly identity: string;
  readonly placement?: string | undefined;
  readonly requiredCapabilities?: readonly string[] | undefined;
  readonly dependencies?: readonly string[] | undefined;
  extract?(ctx: Record<string, unknown>): {
    readonly ok: boolean;
    readonly value?: TFrame;
    readonly error?: unknown;
  };
  plan(
    data: TFrame,
    ctx: Record<string, unknown>,
  ): { readonly ok: boolean; readonly value?: unknown; readonly error?: unknown };
  onFrameSubmitted?(data: TFrame): void;
  onSourceFrameSubmitted?(data: TFrame, fb: unknown, sub: unknown): void;
  onBufferReadback?(
    data: TFrame,
    res: { readonly tag: unknown; readonly bytes?: Uint8Array; readonly error?: unknown },
  ): void;
}

export interface KernelPlanAdapterOptions {
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly depthFormat?: GPUTextureFormat | undefined;
  readonly getDeviceGeneration?: (() => number) | undefined;
  readonly caps?: unknown;
  readonly deviceLimits?: Readonly<Record<string, number>> | undefined;
  readonly readBuffer?:
    | ((id: BufferId, size: number) => Promise<Uint8Array | undefined>)
    | undefined;
  readonly resolveShaderSource?: ((id: string) => string | undefined) | undefined;
  readonly onError?: ((err: unknown) => void) | undefined;
  readonly worldHooks?: FeatureBridgeWorldHooks | undefined;
}

export { mapPlacementToKernelStage };

export function compileKernelFeaturePlanAdapter<TFrame = unknown>(
  feature: KernelAdaptableFeatureLike<TFrame>,
  assets: KernelAssetApi & Partial<KernelOwnedAssetApi>,
  hdrFormat: GPUTextureFormat,
  options?: KernelPlanAdapterOptions,
) {
  return adaptRenderFeatureToKernel<TFrame>(
    feature,
    assets as KernelAssetApi,
    hdrFormat,
    options as never,
  );
}

export {
  createKernelFeatureBridgeWorldHooks,
  type FeatureBridgeEcsComponents,
} from './feature-bridge/world-hooks.js';
