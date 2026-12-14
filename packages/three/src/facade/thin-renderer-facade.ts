/**
 * ThinRendererFacade (Stage 3 · Minimal Three.js Renderer Facade over Universal Engine Primitives).
 *
 * Composes:
 * - `SceneSlabSet` (zero-copy `matrixWorld` slab)
 * - `ThinThreeSceneSync` (single-path scene walker + static subtree skip)
 * - `ThinThreeAssetBridge` (contract-trusting `needsUpdate` + frame-scoped texture `gpuGeneration`)
 * - `ForgeaxWGSLNodeBuilder` (official `WGSLNodeBuilder` -> `SURFACE_HOST_WGSL` & SRP PostFeature)
 * - `SrpPipelineComposer` (`Mobile1PassForward` / `DesktopForward` / `Deferred`)
 */

import {
  createDeferredPipeline,
  createDesktopForwardPipeline,
  createMobile1PassForwardPipeline,
  SceneSlabSet,
  type SlabTransformFlushTarget,
  type SrpGraphSink,
  type SrpPipelineComposer,
  type SrpPipelineKind,
  type SrpRenderFeature,
} from '@forgeax/engine-render-kernel';
import {
  type ThinAssetBackend,
  ThinThreeAssetBridge,
  type ThreeGeometryLike,
  type ThreeMaterialLike,
} from '../assets/thin-asset-bridge.js';
import {
  type ThinSceneSyncStats,
  ThinThreeSceneSync,
  type ThreeObject3DLike,
} from '../scene/thin-scene-sync.js';
import { ForgeaxWGSLNodeBuilder } from '../tsl/forgeax-wgsl-node-builder.js';

export interface ThinRendererFacadeOptions {
  readonly pipelineKind?: SrpPipelineKind;
  readonly assetBackend: ThinAssetBackend;
  readonly transformFlushTarget: SlabTransformFlushTarget;
  readonly fusedNativeUiBg?: boolean;
}

export interface ThinRenderFrameReport {
  readonly frameIndex: number;
  readonly syncStats: ThinSceneSyncStats;
  readonly activeFeatures: number;
}

export class ThinRendererFacade {
  readonly slabs = new SceneSlabSet();
  readonly sceneSync: ThinThreeSceneSync;
  readonly assets: ThinThreeAssetBridge;
  readonly tsl = new ForgeaxWGSLNodeBuilder();
  readonly pipeline: SrpPipelineComposer;

  private readonly flushTarget: SlabTransformFlushTarget;
  private width = 1280;
  private height = 720;
  private frameIndex = 0;

  constructor(options: ThinRendererFacadeOptions) {
    this.flushTarget = options.transformFlushTarget;
    this.sceneSync = new ThinThreeSceneSync(this.slabs);
    this.assets = new ThinThreeAssetBridge(options.assetBackend);

    const kind = options.pipelineKind ?? 'mobile-1pass-forward';
    if (kind === 'mobile-1pass-forward') {
      this.pipeline = createMobile1PassForwardPipeline({
        fusedNativeUiBg: options.fusedNativeUiBg ?? true,
      });
    } else if (kind === 'desktop-forward') {
      this.pipeline = createDesktopForwardPipeline();
    } else {
      this.pipeline = createDeferredPipeline();
    }
  }

  setSize(width: number, height: number): void {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
  }

  addRenderFeature(feature: SrpRenderFeature): this {
    this.pipeline.register(feature);
    return this;
  }

  renderFrame(
    sceneRoot: ThreeObject3DLike,
    graph: SrpGraphSink,
    elapsedSeconds = 0,
  ): ThinRenderFrameReport {
    this.frameIndex += 1;
    this.assets.beginFrame();

    const syncStats = this.sceneSync.sync(sceneRoot, this.flushTarget, (rec) => {
      if (rec.object.geometry) {
        this.assets.ensureGeometry(rec.object.geometry as ThreeGeometryLike);
      }
      if (rec.object.material) {
        const mats = Array.isArray(rec.object.material)
          ? rec.object.material
          : [rec.object.material];
        for (const m of mats) {
          this.assets.ensureMaterial(m as ThreeMaterialLike);
          this.tsl.compileMaterial(m as Record<string, unknown>);
        }
      }
    });

    const activeFeatures = this.pipeline.recordFrame({
      pipelineKind: this.pipeline.kind,
      width: this.width,
      height: this.height,
      frameIndex: this.frameIndex,
      elapsedSeconds,
      resources: {},
      graph,
    });

    return {
      frameIndex: this.frameIndex,
      syncStats,
      activeFeatures,
    };
  }

  dispose(): void {
    this.sceneSync.dispose();
    this.tsl.clearCache();
    this.pipeline.dispose();
  }
}
