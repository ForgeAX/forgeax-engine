// Unified `@forgeax/engine-render` ECS + RenderFeature host executing directly on RenderKernel.
// Drives an ECS World through `KernelStandardSceneRenderer` + `KernelRenderGraph`, supporting
// both native `KernelRenderFeature`s and standard `@forgeax/engine-render` `RenderFeature`s
// identically across Desktop Native (Metal/DX12/Vulkan), WebGPU/Dawn, and Browser WebGL2 WASM.

import type { World } from '@forgeax/engine-ecs';
import {
  type AtmosphereSkyKernelFeatureHandle,
  type AtmosphereSkyKernelFeatureOptions,
  type BoundedVolumetricMediaFeatureHandle,
  type BoundedVolumetricMediaFeatureOptions,
  type CompiledKernelGraphInfo,
  createAtmosphereSkyKernelFeature,
  createBoundedVolumetricMediaFeature,
  createDebugDrawKernelFeature,
  createGtaoKernelFeature,
  createSmaaKernelFeature,
  createSsrKernelFeature,
  createTaaKernelFeature,
  createVfxKernelFeature,
  createVolumetricFogKernelFeature,
  type DebugDrawBatchSource,
  type DebugDrawKernelFeatureHandle,
  type DebugDrawKernelFeatureOptions,
  type FrameSubmitReceipt,
  type GtaoKernelFeatureHandle,
  type GtaoKernelFeatureOptions,
  type KernelAssetApi,
  type KernelError,
  type KernelOwnedAssetApi,
  type KernelReadbackResult,
  type KernelRenderFeature,
  type KernelResourceKey,
  type KernelStandardCustomShaderOptions,
  type KernelStandardMaterialInput,
  type KernelStandardMeshInput,
  type KernelStandardPipelineFrame,
  type KernelStandardRendererOptions,
  KernelStandardSceneRenderer,
  type KernelStandardSceneStats,
  type KernelStandardSkyboxInput,
  type KernelStandardTextureInput,
  kernelErr,
  ok,
  type RenderKernelExecutionTarget,
  type Result,
  type SmaaKernelFeatureHandle,
  type SmaaKernelFeatureOptions,
  type SsrKernelFeatureHandle,
  type SsrKernelFeatureOptions,
  type TaaKernelFeatureHandle,
  type TaaKernelFeatureOptions,
  TemporalHistoryPool,
  type VfxKernelFeatureHandle,
  type VfxKernelFeatureOptions,
  type VolumetricFogKernelFeatureHandle,
  type VolumetricFogKernelFeatureOptions,
} from '@forgeax/engine-render-kernel';
import type { RenderFeature } from '../features/types';
import { extractWorldViewToKernel } from './ecs-extract';
import { EcsSceneSource, type EcsSceneSourceOptions } from './ecs-scene-source';
import { type AdaptedRenderFeatureRuntime, adaptRenderFeatureToKernel } from './feature-bridge';

export interface KernelRenderHostOptions extends KernelStandardRendererOptions {
  readonly sceneSourceNamespace?: string | undefined;
  readonly resolveSkin?: EcsSceneSourceOptions['resolveSkin'];
}

export interface KernelRenderHostAttachOptions {
  readonly namespace?: string | undefined;
  readonly resolveSkin?: EcsSceneSourceOptions['resolveSkin'];
  readonly hdrFormat?: GPUTextureFormat | undefined;
}

export interface KernelRenderWorldOptions {
  readonly width: number;
  readonly height: number;
  readonly skybox?: KernelStandardSkyboxInput | undefined;
  readonly readbackTicketId?: number | undefined;
  readonly userData?: unknown;
  readonly deltaSeconds?: number | undefined;
  readonly elapsedSeconds?: number | undefined;
  readonly mrtGBuffer?: boolean | undefined;
  readonly gbufferNormalMode?: 'view' | 'view-packed' | 'world' | undefined;
  /** Optional extra lights (e.g. from a peer `ThreeSceneSource`) merged with ECS lights. */
  readonly extraLights?:
    | readonly import('@forgeax/engine-render-kernel').KernelStandardLightInput[]
    | undefined;
}

export class KernelRenderHost {
  readonly renderer: KernelStandardSceneRenderer;
  readonly ecsSource: EcsSceneSource;
  private readonly assets: KernelAssetApi & KernelOwnedAssetApi;
  private readonly hdrFormat: GPUTextureFormat;
  private readonly ownsRenderer: boolean;
  private readonly adaptedFeatures = new Map<string, AdaptedRenderFeatureRuntime>();
  private readonly ownedFeatureDisposers = new Map<string, () => void>();
  private historyPool: TemporalHistoryPool | undefined;
  private debugDrawHandle: DebugDrawKernelFeatureHandle | undefined;
  private requiresGBuffer = false;
  private frameNumber = 0;

  private constructor(
    renderer: KernelStandardSceneRenderer,
    ecsSource: EcsSceneSource,
    assets: KernelAssetApi & KernelOwnedAssetApi,
    hdrFormat: GPUTextureFormat,
    ownsRenderer: boolean,
  ) {
    this.renderer = renderer;
    this.ecsSource = ecsSource;
    this.assets = assets;
    this.hdrFormat = hdrFormat;
    this.ownsRenderer = ownsRenderer;
  }

  static create(
    kernel: RenderKernelExecutionTarget,
    options: KernelRenderHostOptions = {},
  ): Result<KernelRenderHost, KernelError> {
    const rendererRes = KernelStandardSceneRenderer.create(kernel, options);
    if (!rendererRes.ok) return rendererRes;
    const assets = kernel.assets as (KernelAssetApi & KernelOwnedAssetApi) | undefined;
    if (assets === undefined) {
      rendererRes.value.dispose();
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelRenderHost.create',
        'RenderKernelExecutionTarget with assets API',
        'missing kernel.assets',
      );
    }
    const ecsSourceRes = EcsSceneSource.create(rendererRes.value, {
      namespace: options.sceneSourceNamespace ?? 'ecs',
      resolveSkin: options.resolveSkin,
    });
    if (!ecsSourceRes.ok) {
      rendererRes.value.dispose();
      return ecsSourceRes;
    }
    const hdrFormat: GPUTextureFormat =
      options.hdrFormat ?? (rendererRes.value.supportsScene4Bgl ? 'rgba16float' : 'rgba8unorm');
    return ok(new KernelRenderHost(rendererRes.value, ecsSourceRes.value, assets, hdrFormat, true));
  }

  /**
   * Attaches a Native ECS host onto an existing shared `KernelStandardSceneRenderer`
   * (e.g. owned by `WebGPURenderer` or a composite `App`). Disposing the host cleans up
   * only this ECS partition and its adapted features without disposing the shared renderer.
   */
  static fromRenderer(
    renderer: KernelStandardSceneRenderer,
    options: KernelRenderHostAttachOptions = {},
  ): Result<KernelRenderHost, KernelError> {
    const assets = renderer.kernel.assets as (KernelAssetApi & KernelOwnedAssetApi) | undefined;
    if (assets === undefined) {
      return kernelErr(
        'kernel-capability-unsupported',
        'KernelRenderHost.fromRenderer',
        'RenderKernelExecutionTarget with assets API',
        'missing kernel.assets',
      );
    }
    const ecsSourceRes = EcsSceneSource.create(renderer, {
      namespace: options.namespace ?? 'ecs',
      resolveSkin: options.resolveSkin,
    });
    if (!ecsSourceRes.ok) return ecsSourceRes;
    const hdrFormat: GPUTextureFormat =
      options.hdrFormat ?? (renderer.supportsScene4Bgl ? 'rgba16float' : 'rgba8unorm');
    return ok(new KernelRenderHost(renderer, ecsSourceRes.value, assets, hdrFormat, false));
  }

  registerMesh(input: KernelStandardMeshInput) {
    return this.ecsSource.registerMesh(input);
  }

  registerTexture(input: KernelStandardTextureInput) {
    return this.ecsSource.registerTexture(input);
  }

  registerMaterial(input: KernelStandardMaterialInput) {
    return this.ecsSource.registerMaterial(input);
  }

  registerCustomShader(
    key: KernelResourceKey,
    code: string,
    options?: KernelStandardCustomShaderOptions,
  ) {
    return this.ecsSource.registerCustomShader(key, code, options);
  }

  setSkinPalette(skinKey: KernelResourceKey, matrices: Float32Array, jointCount?: number): number {
    return this.ecsSource.setSkinPalette(skinKey, matrices, jointCount);
  }

  setSkinJoints(slotOffset: number, jointMatrices: Float32Array) {
    return this.renderer.setSkinJoints(slotOffset, jointMatrices);
  }

  setUiOverlayRgba(width: number, height: number, rgbaBytes: Uint8Array) {
    return this.renderer.setUiOverlayRgba(width, height, rgbaBytes);
  }

  clearUiOverlay(): void {
    this.renderer.clearUiOverlay();
  }

  setDebugLines(vertices: Float32Array | null) {
    return this.renderer.setDebugLines(vertices);
  }

  clearDebugLines(): void {
    this.renderer.clearDebugLines();
  }

  /** Installs a native `KernelRenderFeature` directly onto the compiled `KernelRenderGraph`. */
  installKernelFeature(
    feature: KernelRenderFeature<KernelStandardPipelineFrame>,
  ): Result<void, KernelError> {
    return this.renderer.registerFeature(feature);
  }

  private ensureHistoryPool(): TemporalHistoryPool {
    if (this.historyPool === undefined) {
      this.historyPool = new TemporalHistoryPool(this.assets);
    }
    return this.historyPool;
  }

  private registerOwnedFeature<
    T extends {
      readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
      dispose(): void;
    },
  >(created: Result<T, KernelError>, needsGBuffer = false): Result<T, KernelError> {
    if (!created.ok) return created;
    const handle = created.value;
    const reg = this.renderer.registerFeature(handle.feature);
    if (!reg.ok) {
      handle.dispose();
      return reg;
    }
    this.ownedFeatureDisposers.set(handle.feature.name, () => handle.dispose());
    if (needsGBuffer) this.requiresGBuffer = true;
    return created;
  }

  /**
   * Binds a `@forgeax/engine-debug-draw` `DebugDrawSource` (or any `DebugDrawBatchSource`)
   * directly onto a shared `DebugDrawKernelFeature` on `KernelRenderGraph`.
   */
  bindDebugDrawSource(
    source: DebugDrawBatchSource | null,
    options?: Omit<DebugDrawKernelFeatureOptions, 'source'>,
  ): Result<DebugDrawKernelFeatureHandle | undefined, KernelError> {
    if (this.debugDrawHandle !== undefined) {
      this.debugDrawHandle.bindSource(source);
      return ok(this.debugDrawHandle);
    }
    if (source === null) return ok(undefined);
    const created = this.registerOwnedFeature(
      createDebugDrawKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        ...options,
        source,
      }),
    );
    if (!created.ok) return created;
    this.debugDrawHandle = created.value;
    return created;
  }

  enableVfx(options?: VfxKernelFeatureOptions): Result<VfxKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createVfxKernelFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
    );
  }

  enableAtmosphereSky(
    options?: AtmosphereSkyKernelFeatureOptions,
  ): Result<AtmosphereSkyKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createAtmosphereSkyKernelFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
    );
  }

  enableSsr(options?: SsrKernelFeatureOptions): Result<SsrKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createSsrKernelFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
      true,
    );
  }

  enableTaa(options?: TaaKernelFeatureOptions): Result<TaaKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createTaaKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        historyPool: options?.historyPool ?? this.ensureHistoryPool(),
        ...options,
      }),
    );
  }

  enableSmaa(options?: SmaaKernelFeatureOptions): Result<SmaaKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(createSmaaKernelFeature(this.assets, options));
  }

  enableGtao(options?: GtaoKernelFeatureOptions): Result<GtaoKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createGtaoKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        historyPool: options?.historyPool ?? this.ensureHistoryPool(),
        ...options,
      }),
      true,
    );
  }

  enableVolumetricFog(
    options?: VolumetricFogKernelFeatureOptions,
  ): Result<VolumetricFogKernelFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createVolumetricFogKernelFeature(this.assets, {
        hdrFormat: this.hdrFormat,
        historyPool: options?.historyPool ?? this.ensureHistoryPool(),
        ...options,
      }),
    );
  }

  enableBoundedVolumetricMedia(
    options?: BoundedVolumetricMediaFeatureOptions,
  ): Result<BoundedVolumetricMediaFeatureHandle, KernelError> {
    return this.registerOwnedFeature(
      createBoundedVolumetricMediaFeature(this.assets, { hdrFormat: this.hdrFormat, ...options }),
    );
  }

  /**
   * Adapts and installs a declarative `@forgeax/engine-render` `RenderFeature<FrameData>`
   * so it participates in the same `KernelRenderGraph` ping-pong chain and runs on every backend.
   */
  installRenderFeature<FrameData>(feature: RenderFeature<FrameData>): Result<void, KernelError> {
    if (this.adaptedFeatures.has(feature.identity)) {
      return kernelErr(
        'kernel-handle-invalid',
        'KernelRenderHost.installRenderFeature',
        'unique feature identity',
        `feature '${feature.identity}' is already installed`,
      );
    }
    const adapted = adaptRenderFeatureToKernel(feature, this.assets, this.hdrFormat);
    const reg = this.renderer.registerFeature(adapted.kernelFeature);
    if (!reg.ok) {
      adapted.dispose();
      return reg;
    }
    this.adaptedFeatures.set(feature.identity, adapted);
    return ok(undefined);
  }

  uninstallFeature(name: string): boolean {
    const adapted = this.adaptedFeatures.get(name);
    if (adapted !== undefined) {
      adapted.dispose();
      this.adaptedFeatures.delete(name);
    }
    const ownedDispose = this.ownedFeatureDisposers.get(name);
    if (ownedDispose !== undefined) {
      ownedDispose();
      this.ownedFeatureDisposers.delete(name);
      if (this.debugDrawHandle?.feature.name === name) {
        this.debugDrawHandle = undefined;
      }
    }
    return this.renderer.unregisterFeature(name);
  }

  setFeatureEnabled(name: string, enabled: boolean): boolean {
    return this.renderer.setFeatureEnabled(name, enabled);
  }

  /**
   * Extracts the ECS `World`, refreshes any adapted `RenderFeature` plans, executes the compiled
   * `KernelRenderGraph` in one `submitFrame`, and notifies submitted features.
   */
  renderWorld(
    world: World,
    options: KernelRenderWorldOptions,
  ): Result<FrameSubmitReceipt, KernelError> {
    this.frameNumber += 1;
    let topologyChanged = false;
    for (const adapted of this.adaptedFeatures.values()) {
      if (adapted.prepareForFrame(world, this.frameNumber, options.width, options.height)) {
        topologyChanged = true;
      }
    }
    if (topologyChanged) {
      // Force graph recompile when a RenderFeature changed its program roster or stage.
      for (const adapted of this.adaptedFeatures.values()) {
        this.renderer.setFeatureEnabled(adapted.identity, true);
      }
    }
    const view = extractWorldViewToKernel(world, {
      width: options.width,
      height: options.height,
      ...(options.skybox === undefined ? {} : { skybox: options.skybox }),
      ...(options.readbackTicketId === undefined
        ? {}
        : { readbackTicketId: options.readbackTicketId }),
      ...(options.userData === undefined ? {} : { userData: options.userData }),
    });
    const lights =
      options.extraLights !== undefined && options.extraLights.length > 0
        ? [...view.lights, ...options.extraLights]
        : view.lights;
    const syncRes = this.ecsSource.sync(world, {
      deltaSeconds: options.deltaSeconds,
      elapsedSeconds: options.elapsedSeconds,
    });
    if (!syncRes.ok) return syncRes;
    const mrtGBuffer = options.mrtGBuffer ?? this.requiresGBuffer;
    const receipt = this.renderer.renderCompositeFrame({
      ...view,
      lights,
      ...(mrtGBuffer ? { mrtGBuffer: true } : {}),
      ...(options.gbufferNormalMode === undefined
        ? {}
        : { gbufferNormalMode: options.gbufferNormalMode }),
      ...(options.deltaSeconds === undefined ? {} : { deltaSeconds: options.deltaSeconds }),
      ...(options.elapsedSeconds === undefined ? {} : { elapsedSeconds: options.elapsedSeconds }),
    });
    if (receipt.ok) {
      this.historyPool?.advanceFrame();
      for (const adapted of this.adaptedFeatures.values()) {
        adapted.notifySubmitted();
      }
    }
    return receipt;
  }

  readbackTicket(ticketId: number): Promise<Result<KernelReadbackResult, KernelError>> {
    return this.renderer.readbackTicket(ticketId);
  }

  inspectGraph(): CompiledKernelGraphInfo | undefined {
    return this.renderer.inspectGraph();
  }

  stats(): KernelStandardSceneStats {
    return this.renderer.stats();
  }

  dispose(): void {
    for (const adapted of this.adaptedFeatures.values()) {
      this.renderer.unregisterFeature(adapted.identity);
      adapted.dispose();
    }
    this.adaptedFeatures.clear();
    for (const [name, disposeFn] of this.ownedFeatureDisposers) {
      this.renderer.unregisterFeature(name);
      disposeFn();
    }
    this.ownedFeatureDisposers.clear();
    this.debugDrawHandle = undefined;
    if (this.historyPool !== undefined) {
      this.historyPool.dispose();
      this.historyPool = undefined;
    }
    this.ecsSource.dispose();
    if (this.ownsRenderer) {
      this.renderer.dispose();
    }
  }
}

export function createKernelRenderHost(
  kernel: RenderKernelExecutionTarget,
  options?: KernelRenderHostOptions,
): Result<KernelRenderHost, KernelError> {
  return KernelRenderHost.create(kernel, options);
}

export function createKernelRenderHostFromRenderer(
  renderer: KernelStandardSceneRenderer,
  options?: KernelRenderHostAttachOptions,
): Result<KernelRenderHost, KernelError> {
  return KernelRenderHost.fromRenderer(renderer, options);
}
