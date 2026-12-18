import { ok, type RenderTextureSourceToken, type Result } from '@forgeax/engine-types';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import {
  type BufferId,
  type KernelAssetApi,
  type KernelError,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelRenderFeatureStage,
  type KernelStandardPipelineFrame,
  type KernelStandardSceneRenderer,
  kernelErr,
  type TextureId,
} from '../../core-index.js';
import {
  compileKernelFeaturePlanAdapter,
  type FeatureBridgeWorldHooks,
  type KernelAdaptableFeatureLike,
  type RawSceneDepthDraw,
  type RawWorldSdfRow,
  resolveShaderFromRegistry,
  type WorldShaderRegistryLike,
} from '../plan-adapter.js';
import type { resolveKernelCapabilities } from '../viewport-output.js';
import type {
  FullscreenRenderFeatureStage,
  RenderFeatureErrorDescriptor,
  RenderFeatureFullscreenRead,
  RenderFeaturePlan,
  RenderFeatureStatus,
  RenderFeatureWorkScope,
} from './index.js';

export interface RenderFeatureSubmission {
  readonly works: readonly {
    readonly scope: RenderFeatureWorkScope;
    readonly passes: readonly {
      readonly name: string;
      readonly shadowCaster?: true;
      readonly graphics?: { readonly draws: readonly { readonly kind: string }[] };
      readonly resolvedGpuComputeDispatchCount?: number;
      readonly resolvedGpuCompute?: { readonly dispatches: readonly unknown[] };
    }[];
  }[];
}

export type RenderFeatureProfileGraphPass = Readonly<Record<'view' | 'name', string>> & {
  readonly kind: 'raster' | 'compute' | 'copy';
};

export interface RenderFeatureDiagnostics {
  readonly identity: string;
  readonly order: number;
  readonly status: RenderFeatureStatus;
  readonly latestError: RenderFeatureErrorDescriptor | undefined;
  readonly inspection?: unknown;
}

const unusedSurfaceData = Symbol.for('forgeax.render.unused-surface-data');
export function captureUnusedSurfaceData<
  T extends { readonly extract: unknown; readonly plan: unknown },
>(feature: T): T {
  Object.defineProperty(feature, unusedSurfaceData, {
    value: Object.freeze({ extract: feature.extract, plan: feature.plan }),
  });
  return feature;
}

export type FullscreenRenderFeatureDeclaration = Readonly<Record<'identity' | 'source', string>> & {
  readonly params?: {
    readonly byteSize: number;
    readonly defaultValue: Uint8Array;
  };
  readonly stage?: FullscreenRenderFeatureStage;
  readonly reads?: readonly RenderFeatureFullscreenRead[];
};

export interface FullscreenRenderFeatureOptions<TExtractContext = unknown>
  extends FullscreenRenderFeatureDeclaration {
  readonly enabled?: (context: TExtractContext) => boolean;
}

const declarationKey = Symbol.for('forgeax.render.fullscreen-declaration');
export function fullscreenRenderFeatureDeclaration(
  feature: object,
): FullscreenRenderFeatureDeclaration | undefined {
  return (
    feature as {
      readonly [declarationKey]?: FullscreenRenderFeatureDeclaration;
    }
  )[declarationKey];
}

export function createKernelFullscreenRenderFeature<
  TExtractContext = unknown,
  TPlanContext = unknown,
>(options: FullscreenRenderFeatureOptions<TExtractContext>) {
  const resourceName = `fullscreen.${options.identity.replace(/[^a-z0-9.-]/gi, '-').toLowerCase()}`;
  const declaration = Object.freeze({
    identity: options.identity,
    source: options.source,
    ...(options.stage === undefined ? {} : { stage: options.stage }),
    ...(options.reads === undefined
      ? {}
      : {
          reads: Object.freeze(
            options.reads.map((read) =>
              typeof read === 'string' ? read : Object.freeze({ ...read }),
            ),
          ),
        }),
    ...(options.params === undefined
      ? {}
      : {
          params: Object.freeze({
            byteSize: options.params.byteSize,
            defaultValue: options.params.defaultValue.slice(),
          }),
        }),
  });
  const feature = {
    identity: options.identity,
    requiredFullscreenPostProcesses: Object.freeze([
      Object.freeze({ identity: options.identity, source: options.source }),
    ]),
    extract: (context: TExtractContext) => ok(options.enabled?.(context)),
    plan: (enabled: boolean | undefined, _context: TPlanContext) =>
      ok(
        enabled === false
          ? { work: [] }
          : ({
              work: [
                {
                  scope: 'frame',
                  resources: [
                    {
                      kind: 'fullscreen-program',
                      name: resourceName,
                      source: options.source,
                      ...(declaration.stage === undefined ? {} : { stage: declaration.stage }),
                      ...(declaration.reads === undefined ? {} : { reads: declaration.reads }),
                      ...(declaration.params === undefined ? {} : { params: declaration.params }),
                    },
                  ],
                  passes: [],
                },
              ],
            } satisfies RenderFeaturePlan),
      ),
  };
  Object.defineProperty(feature, declarationKey, { value: declaration });
  return Object.freeze(captureUnusedSurfaceData(feature));
}

export type AdaptedFeatureSelectedView = Readonly<
  Record<'position' | 'right' | 'up' | 'viewProjection', Float32Array>
> & {
  readonly cullMask?: number | undefined;
};

export type AdaptedFeatureBatchView = Readonly<Record<'width' | 'height', number>> & {
  readonly identity: string;
  readonly render: boolean;
  readonly selectedView?: AdaptedFeatureSelectedView | undefined;
};

export type AdaptRenderFeatureOptions = Partial<
  Record<'outputFormat' | 'depthFormat', GPUTextureFormat>
> & {
  readonly readBuffer?:
    | ((bufferId: BufferId, size: number) => Promise<Uint8Array | undefined>)
    | undefined;
  readonly getDeviceGeneration?: (() => number) | undefined;
  readonly caps?: RhiCaps | undefined;
  readonly deviceLimits?: Readonly<Record<string, number>> | undefined;
  readonly resolveShaderSource?: ((id: string) => string | undefined) | undefined;
  readonly onError?: ((e: unknown) => void) | undefined;
  readonly readWorldParams?:
    | ((world: unknown, identity: string) => Uint8Array | undefined)
    | undefined;
  readonly worldHooks?: FeatureBridgeWorldHooks | undefined;
};
export type { FeatureBridgeWorldHooks, RawSceneDepthDraw, RawWorldSdfRow };

export interface AdaptedRenderFeatureRuntime<TWorld = unknown> {
  getBufferId?(name: string): BufferId | undefined;
  resolveBufferReadbacks?(...args: readonly unknown[]): unknown;
  readonly identity: string;
  readonly stage: KernelRenderFeatureStage;
  readonly kernelFeature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly preShadowFeature?: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  readonly shadowCasterFeature?: KernelRenderFeature<KernelStandardPipelineFrame> | undefined;
  hasShadowCasters?(): boolean;
  prepareForFrame(
    world: TWorld,
    frameNumber: number,
    width: number,
    height: number,
    vc?: {
      readonly viewIdentity?: string | undefined;
      readonly renderView?: boolean | undefined;
      readonly selectedView?: AdaptedFeatureSelectedView | undefined;
      readonly publishedData?: unknown;
    },
  ): boolean;
  prepareForBatch?(
    world: TWorld,
    frameNumber: number,
    views: readonly AdaptedFeatureBatchView[],
    publishedData?: unknown,
  ): boolean;
  selectExecution?(runFrameScope: boolean, activeViewIdentity: string | undefined): void;
  getSourceFeedback?(): { readonly feedback: unknown; readonly submission: unknown } | undefined;
  getMaterialTextureId?(name: string): TextureId | undefined;
  getResourceBufferId?(name: string): BufferId | undefined;
  notifySubmitted(): void;
  isFailed(): boolean;
  getDiagnostics(order: number): RenderFeatureDiagnostics;
  dispose(): void;
}

export function adaptKernelRenderFeature<TFrame = unknown, TWorld = unknown>(
  feature: KernelAdaptableFeatureLike<TFrame>,
  assets: KernelAssetApi & Partial<KernelOwnedAssetApi>,
  hdrFormat: GPUTextureFormat,
  options?: AdaptRenderFeatureOptions,
): AdaptedRenderFeatureRuntime<TWorld> {
  return compileKernelFeaturePlanAdapter(feature, assets, hdrFormat, {
    ...options,
    worldHooks: {
      ...options?.worldHooks,
      readWorldParams: options?.worldHooks?.readWorldParams ?? options?.readWorldParams,
    },
  }) as unknown as AdaptedRenderFeatureRuntime<TWorld>;
}

export class KernelAdaptedRenderFeatureHost<TWorld = unknown> {
  readonly map = new Map<string, AdaptedRenderFeatureRuntime<TWorld>>();
  pendingPublished: ReadonlyMap<string, unknown> | undefined;
  errorListener: ((e: unknown) => void) | undefined;
  fallbackShaderRegistry: unknown;
  deviceGen = 0;
  constructor(
    private readonly readWorldParams?: (world: TWorld, identity: string) => Uint8Array | undefined,
    private readonly worldHooks?: FeatureBridgeWorldHooks,
  ) {}

  installFeature(
    feature: KernelAdaptableFeatureLike<unknown> & { readonly identity: string },
    renderer: KernelStandardSceneRenderer,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    hdrFormat: GPUTextureFormat,
    outputFormat: GPUTextureFormat,
    caps: ReturnType<typeof resolveKernelCapabilities>,
  ): Result<void, KernelError> {
    if (this.map.has(feature.identity)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelRenderHost.installRenderFeature',
        'unique feature identity',
        `feature '${feature.identity}' is already installed`,
      );
    }
    const rb = assets.readBuffer;
    const ad = adaptKernelRenderFeature<unknown, TWorld>(feature, assets, hdrFormat, {
      outputFormat,
      depthFormat: caps.supportsDepth32FloatStencil8 ? 'depth32float-stencil8' : 'depth32float',
      getDeviceGeneration: () => this.deviceGen,
      caps: caps.rhiCaps,
      ...(caps.deviceLimits ? { deviceLimits: caps.deviceLimits } : {}),
      ...(rb ? { readBuffer: (id, sz) => rb.call(assets, id, sz) } : {}),
      resolveShaderSource: (id) =>
        resolveShaderFromRegistry(
          this.fallbackShaderRegistry as WorldShaderRegistryLike | undefined,
          id,
          caps.deviceLimits,
        ),
      onError: (e) => this.errorListener?.(e),
      worldHooks: {
        ...this.worldHooks,
        readWorldParams: (w: unknown, id: string) =>
          this.worldHooks?.readWorldParams?.(w, id) ?? this.readWorldParams?.(w as TWorld, id),
      },
    });
    const reg = renderer.registerFeature(ad.kernelFeature);
    if (!reg.ok) {
      ad.dispose();
      return reg;
    }
    if (ad.preShadowFeature) renderer.registerFeature(ad.preShadowFeature);
    if (ad.shadowCasterFeature) renderer.registerFeature(ad.shadowCasterFeature);
    this.map.set(feature.identity, ad);
    return ok(undefined);
  }

  uninstall(name: string, renderer: KernelStandardSceneRenderer): void {
    const ad = this.map.get(name);
    if (ad) {
      if (ad.preShadowFeature) renderer.unregisterFeature(ad.preShadowFeature.name);
      if (ad.shadowCasterFeature) renderer.unregisterFeature(ad.shadowCasterFeature.name);
      ad.dispose();
      this.map.delete(name);
    }
  }

  collectFeedback() {
    const out: {
      readonly identity: string;
      readonly feedback: unknown;
      readonly submission: never;
    }[] = [];
    for (const ad of this.map.values()) {
      const fb = ad.getSourceFeedback?.();
      if (fb) {
        out.push({
          identity: ad.identity,
          feedback: fb.feedback,
          submission: fb.submission as never,
        });
      }
    }
    return out;
  }

  prepareBatch(
    world: TWorld,
    renderer: KernelStandardSceneRenderer,
    bv: readonly AdaptedFeatureBatchView[],
    frameNumber: number,
  ): void {
    if (!this.map.size || !bv.length) return;
    let ch = false;
    for (const ad of this.map.values()) {
      const pub = this.pendingPublished?.get(ad.identity);
      const c = ad.prepareForBatch
        ? ad.prepareForBatch(world, frameNumber, bv, pub)
        : ad.prepareForFrame(world, frameNumber, bv[0]?.width ?? 1, bv[0]?.height ?? 1, {
            viewIdentity: bv[0]?.identity ?? 'main',
            renderView: bv[0]?.render ?? true,
            selectedView: bv[0]?.selectedView,
            publishedData: pub,
          });
      if (c) ch = true;
      renderer.setFeatureEnabled(ad.identity, !ad.isFailed());
    }
    if (ch) renderer.invalidateFeatureGraph();
  }

  prepareSingle(
    world: TWorld,
    renderer: KernelStandardSceneRenderer,
    frameNumber: number,
    width: number,
    height: number,
    vid: string,
    selectedView: AdaptedFeatureSelectedView,
  ): void {
    let topo = false;
    for (const ad of this.map.values()) {
      if (
        ad.prepareForFrame(world, frameNumber, width, height, {
          viewIdentity: vid,
          renderView: true,
          selectedView,
          publishedData: this.pendingPublished?.get(ad.identity),
        })
      ) {
        topo = true;
      }
      renderer.setFeatureEnabled(ad.identity, !ad.isFailed());
    }
    if (topo) renderer.invalidateFeatureGraph();
  }

  hasShadowCasters(): boolean {
    for (const ad of this.map.values()) if (ad.hasShadowCasters?.() === true) return true;
    return false;
  }

  notifySubmitted(): void {
    for (const ad of this.map.values()) ad.notifySubmitted();
  }

  dispose(renderer: KernelStandardSceneRenderer): void {
    for (const ad of this.map.values()) {
      renderer.unregisterFeature(ad.identity);
      if (ad.preShadowFeature) renderer.unregisterFeature(ad.preShadowFeature.name);
      if (ad.shadowCasterFeature) renderer.unregisterFeature(ad.shadowCasterFeature.name);
      ad.dispose();
    }
    this.map.clear();
  }
}

export function renderFeatureTextureSource(
  targetName: string,
): RenderTextureSourceToken & { readonly source: 'feature' } {
  if (!/^[a-z][a-z0-9.-]{0,127}$/.test(targetName)) {
    throw new TypeError('A feature texture source requires a valid declared graph target name');
  }
  return Object.freeze({
    kind: 'render-texture-source',
    source: 'feature',
    owner: targetName,
    id: 1,
  });
}

export interface KernelRenderFeatureGraphResourceState {
  readonly owner: object;
  readonly retained: boolean;
}

export interface KernelDeclarativePlanView<TMotionBlur, TExtent, TTarget, TSceneData> {
  readonly motionBlur?: {
    readonly params: Partial<TMotionBlur> | undefined;
    readonly frameDeltaSeconds?: number;
    readonly reset?: boolean;
  };
  readonly identity: string;
  readonly render: boolean;
  readonly graphResources?: KernelRenderFeatureGraphResourceState;
  readonly frame: {
    readonly width?: number;
    readonly height?: number;
    readonly frameNumber: number;
    readonly extent?: TExtent;
  };
  readonly selectedView?: AdaptedFeatureSelectedView;
  readonly targets: readonly TTarget[];
  readonly sceneData: TSceneData;
}

export interface KernelDeclarativePlanContext<
  TScope,
  TNativeBuilder,
  TAsset,
  TMatTemplate,
  TMatContext,
  TPlanView,
  TMatContract,
> {
  readonly beginProfileWork?: (work: string) => TScope | undefined;
  readonly createNativePlan?: () => TNativeBuilder;
  readonly resolveAsset?: (handle: number, revision?: number) => Result<TAsset, unknown>;
  readonly resolveMaterialTemplate?: TMatTemplate;
  readonly resolveResidentTextureView?: (
    sourceWorldIndex: number,
    guid: string,
    revision: number,
  ) => Result<Readonly<{ view: unknown; retain(): (evict?: boolean) => void }>, unknown>;
  readonly getFeatureShaderSource?: ((identifier: string) => string | undefined) | undefined;
  readonly materialContext?: TMatContext;
  readonly caps: Readonly<RhiCaps>;
  readonly limits?: Readonly<Partial<GPUSupportedLimits>>;
  readonly frame: { readonly frameNumber: number };
  readonly deviceGeneration?: number;
  readonly generation: number;
  readonly views: readonly TPlanView[];
  readonly materialShaderBindingContract?: (materialShaderId: string) => TMatContract;
}

export interface KernelDeclarativeFrameContext<TCloudLayer, TViewCtx> {
  readonly cloudLayer?: TCloudLayer;
  readonly cloudSun?: {
    readonly direction: ArrayLike<number>;
    readonly intensity: number;
    readonly color?: ArrayLike<number>;
  };
  readonly view?: TViewCtx;
  readonly aerialPerspectiveIdentity?: string;
}

export interface KernelDeclarativeExtractView<TFrameCtx, TCameraSnap> {
  readonly identity: string;
  readonly render: boolean;
  readonly graphResources?: KernelRenderFeatureGraphResourceState;
  readonly frameSize?: { readonly width: number; readonly height: number };
  readonly frame?: TFrameCtx;
  readonly selectedCamera?: TCameraSnap;
  readonly selectedView?: Readonly<
    Record<'position' | 'right' | 'up' | 'viewProjection', Float32Array>
  > & { readonly cullMask?: number };
}

export interface KernelDeclarativeExtractContext<
  TWorld,
  TExtractView,
  TMatContext,
  TVisSnap,
  TEntity,
  TRenderErr,
  TScope,
  TAsset,
> {
  readonly world: TWorld;
  readonly frameNumber: number;
  readonly receiverSession?: string;
  readonly views: readonly TExtractView[];
  readonly caps?: Readonly<RhiCaps>;
  readonly materialContext?: TMatContext;
  readonly visibilitySnapshot?: TVisSnap | undefined;
  readonly reportHiddenEntity?: (report: { readonly entity: TEntity }) => void;
  readonly reportError?: (error: TRenderErr) => void;
  readonly beginProfileWork?: (work: string) => TScope | undefined;
  readonly referenceMaterialProgram?: (specializationKey: string) => void;
  readonly referenceAssetVersion?: (
    version: Readonly<Record<'handle' | 'revision', number>> & { readonly value: TAsset },
  ) => void;
  readonly referenceAsset?: (identity: string | number, captured: TAsset) => number | undefined;
}

export type KernelDeclarativeRenderFeature<
  FrameData,
  TExtractCtx,
  TPlanCtx,
  TRenderErr,
  TCapturePolicy,
  TCompletion,
  TObservation,
  TReceipt,
  TReadbacks,
  TCapKey,
  TShaderMode,
  TPlacement,
> = {
  readonly [K in 'dependencies' | 'requiredMaterialShaders']?: readonly string[];
} & {
  readonly capture?: TCapturePolicy;
  readonly profileWorkNames?: readonly string[];
  readonly profileGraphPasses?: (
    viewScopes: readonly string[],
  ) => readonly RenderFeatureProfileGraphPass[];
  readonly requiredFullscreenPostProcesses?: readonly {
    readonly identity: string;
    readonly source: string;
  }[];
  extract(context: TExtractCtx): Result<FrameData, TRenderErr>;
  assetDependencies?(data: FrameData): readonly (string | number)[];
  requiresPreparation?(data: FrameData): boolean;
  plan(data: FrameData, context: TPlanCtx): Result<RenderFeaturePlan, TRenderErr>;
  onFrameSubmitted?(data: FrameData, submission?: RenderFeatureSubmission): void;
  onBufferReadback?(
    data: FrameData,
    result: { readonly tag: unknown; readonly bytes?: Uint8Array; readonly error?: unknown },
  ): void;
  onFrameReceipt?(
    receipt: TReceipt,
    observations: Promise<Result<readonly TObservation[], TRenderErr>>,
  ): void;
  onSourceFrameSubmitted?(
    data: FrameData,
    feedback: unknown,
    submission?: RenderFeatureSubmission,
  ): void;
  onSourceFrameCompleted?(
    data: FrameData,
    completion: TCompletion,
    feedback: unknown,
    submission?: RenderFeatureSubmission,
    readbacks?: TReadbacks,
  ): void;
  onSourceFrameDiscarded?(data: FrameData): void;
  onFrameAborted?(data: FrameData): void;
  readonly identity: string;
  readonly inactiveSourceData?: FrameData;
  readonly placement?: TPlacement;
  readonly viewGraph?: 'transient';
  readonly requiredCapabilities?: readonly TCapKey[];
  readonly shaderModuleMode?: TShaderMode;
  readonly source?: unknown;
};
