import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { RenderError } from '@forgeax/engine-render-kernel';
import type { RhiError } from '@forgeax/engine-types/internal/rhi';
import type { RenderFeature } from './features/plan';
import type { RenderDebugOverlay, Renderer, RenderResult } from './render-contract';

export type { BundlerOptions, RendererHostBundlerOptions } from '@forgeax/engine-render-kernel';
export { cameraViewExtent } from './components/index';
export interface RendererFeatureAssemblyHost {
  installRenderFeature(feature: RenderFeature<unknown>): Promise<RenderResult<void, RenderError>>;
  uninstallRenderFeature(feature: RenderFeature<unknown>): Promise<RenderResult<void, RenderError>>;
}
export interface RendererDebugDrawHost {
  readonly initialization: Promise<RenderResult<void, RhiError | RenderError>>;
  onError?(listener: (error: RenderError) => void): () => void;
  /** @internal */
  _internal_setRenderOverlay(source: RenderDebugOverlay | undefined): void;
}
export interface RendererHostAssembly {
  readonly renderer: Renderer;
  readonly initialization: Promise<RenderResult<void, RenderError>>;
  readonly debugDrawHost: RendererDebugDrawHost;
  readonly featureHost: RendererFeatureAssemblyHost;
  readonly assets: AssetRegistry;
}
export type RendererLegacyHostAdapter = unknown;
