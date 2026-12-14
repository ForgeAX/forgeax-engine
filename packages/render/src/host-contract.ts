import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { RhiError } from '@forgeax/engine-types/internal/rhi';
import type { RenderError } from './errors/render';
import type { RenderFeature } from './features/types';
import type { RenderDebugOverlay, Renderer, RenderResult } from './render-contract';

export type { BundlerOptions, RendererHostBundlerOptions } from './assembly/bundler-contract';
export { cameraViewExtent } from './components/camera-view';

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
  /** Scene preparation may fail while the same graphics/UI host stays usable. */
  readonly initialization: Promise<RenderResult<void, RenderError>>;
  readonly debugDrawHost: RendererDebugDrawHost;
  readonly featureHost: RendererFeatureAssemblyHost;
  readonly assets: AssetRegistry;
}
