// Peer Three.js Direct SceneSource frontend for multi-frontend convergence on KernelStandardSceneRenderer.
// Lets an App-led (or composite) host attach a Three.js scene onto an existing shared
// KernelStandardSceneRenderer without owning the frame loop or stealing swapchain presentation.

import type {
  KernelError,
  KernelSceneSource,
  KernelStandardCameraInput,
  KernelStandardFogInput,
  KernelStandardSceneRenderer,
  Result,
} from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import { type Camera, Color, type Object3D, type ToneMapping } from 'three/src/Three.Core.js';
import { ThreeDirectAssetCache } from './direct-asset-cache';
import { extractDirectCameraInput, extractDirectFogInput } from './direct-camera-env';
import { DirectCompatibilityLedger, type DirectCompatibilityReport } from './direct-compat-ledger';
import { type DirectSceneSyncOutput, ThreeDirectSceneSink } from './direct-scene-sink';

export interface ThreeSceneSourceOptions {
  readonly namespace?: string | undefined;
  readonly ledger?: DirectCompatibilityLedger | undefined;
}

export interface ThreeSceneSourceSyncOptions {
  readonly shadowMapEnabled?: boolean | undefined;
  readonly shadowMapAutoUpdate?: boolean | undefined;
  readonly updateMatrices?: boolean | undefined;
  readonly camera?: Camera | undefined;
  readonly viewportWidth?: number | undefined;
  readonly viewportHeight?: number | undefined;
  readonly elapsedSeconds?: number | undefined;
  /**
   * When false, keeps Three.js lights in the returned sync output without publishing them into
   * the kernel SceneDelta (e.g. when the composite host merges ECS + Three.js lights explicitly).
   */
  readonly publishLights?: boolean | undefined;
}

export interface ThreeSceneSourceCameraOptions {
  readonly scene?: Object3D | undefined;
  readonly clearColor?: Color | readonly [number, number, number] | undefined;
  readonly clearAlpha?: number | undefined;
  readonly exposure?: number | undefined;
  readonly toneMapping?: ToneMapping | undefined;
  readonly isRenderTarget?: boolean | undefined;
}

/**
 * Lightweight Three.js scene producer backed by an isolated `KernelSceneSource` partition.
 * Shares a `KernelStandardSceneRenderer` with Native ECS (`EcsSceneSource`) so both frontends
 * render in one unified shadow atlas, opaque/G-Buffer pass, transparent sort, and Present.
 */
export class ThreeSceneSource {
  readonly renderer: KernelStandardSceneRenderer;
  readonly source: KernelSceneSource;
  readonly assets: ThreeDirectAssetCache;
  readonly sink: ThreeDirectSceneSink;
  readonly ledger: DirectCompatibilityLedger;
  private readonly viewProjScratch = new Float32Array(16);
  private readonly clearColorScratch = new Color(0.05, 0.06, 0.08);
  private isDisposed = false;

  private constructor(
    renderer: KernelStandardSceneRenderer,
    source: KernelSceneSource,
    ledger: DirectCompatibilityLedger,
  ) {
    this.renderer = renderer;
    this.source = source;
    this.ledger = ledger;
    this.assets = new ThreeDirectAssetCache(renderer, ledger);
    this.sink = new ThreeDirectSceneSink(renderer.kernel, renderer, this.assets, ledger, source);
  }

  static create(
    renderer: KernelStandardSceneRenderer,
    options?: ThreeSceneSourceOptions,
  ): Result<ThreeSceneSource, KernelError> {
    const sourceRes = renderer.createSceneSource(options?.namespace ?? 'three');
    if (!sourceRes.ok) return sourceRes;
    const ledger = options?.ledger ?? new DirectCompatibilityLedger();
    return ok(new ThreeSceneSource(renderer, sourceRes.value, ledger));
  }

  get namespace(): string {
    return this.source.namespace;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  /**
   * Synchronizes the Three.js scene into this source's isolated `KernelSceneSource` partition.
   * Never triggers GPU submission or swapchain presentation.
   */
  sync(
    scene: Object3D,
    options: ThreeSceneSourceSyncOptions = {},
  ): Result<DirectSceneSyncOutput, KernelError> {
    if (options.camera !== undefined) {
      if (options.updateMatrices !== false) {
        options.camera.updateMatrixWorld(true);
      }
      this.assets.setFrameTime(
        options.elapsedSeconds ?? 0,
        options.camera,
        options.viewportWidth ?? 1,
        options.viewportHeight ?? 1,
      );
    } else if (options.elapsedSeconds !== undefined) {
      this.assets.setFrameTime(
        options.elapsedSeconds,
        undefined,
        options.viewportWidth ?? 1,
        options.viewportHeight ?? 1,
      );
    }
    return this.sink.syncScene(scene, {
      shadowMapEnabled: options.shadowMapEnabled !== false,
      shadowMapAutoUpdate: options.shadowMapAutoUpdate,
      updateMatrices: options.updateMatrices !== false,
      cameraMatrixWorld: options.camera?.matrixWorld.elements,
      cameraLayerMask: options.camera?.layers.mask,
      publishLights: options.publishLights ?? false,
    });
  }

  extractCamera(
    camera: Camera,
    options: ThreeSceneSourceCameraOptions = {},
  ): KernelStandardCameraInput {
    const clear = options.clearColor;
    if (clear === undefined) {
      this.clearColorScratch.setRGB(0.05, 0.06, 0.08);
    } else if ('isColor' in clear) {
      this.clearColorScratch.copy(clear);
    } else {
      this.clearColorScratch.setRGB(clear[0] ?? 0, clear[1] ?? 0, clear[2] ?? 0);
    }
    return extractDirectCameraInput(camera, options.scene ?? camera, this.viewProjScratch, {
      clearColor: this.clearColorScratch,
      clearAlpha: options.clearAlpha ?? 1,
      toneMapping: options.toneMapping ?? 0,
      toneMappingExposure: options.exposure ?? 1.0,
      isRenderTarget: options.isRenderTarget === true,
    });
  }

  extractFog(scene: Object3D): KernelStandardFogInput | undefined {
    return extractDirectFogInput(scene, this.ledger);
  }

  compatibilityReport(): DirectCompatibilityReport {
    return this.ledger.snapshot();
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.sink.dispose();
    this.source.dispose();
  }
}

export function createThreeSceneSource(
  renderer: KernelStandardSceneRenderer,
  options?: ThreeSceneSourceOptions,
): Result<ThreeSceneSource, KernelError> {
  return ThreeSceneSource.create(renderer, options);
}
