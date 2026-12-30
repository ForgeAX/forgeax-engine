import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { Context, type Plugin, readPluginDescriptor } from '@forgeax/engine-plugin/core';
import type { AssetDecoderContributionRef } from '@forgeax/engine-types';
import type { AssetDecoderSelectionMode } from '../asset-runtime-core';
import type { PreparedExecutionBootstrap } from './bootstrap-entry';

export interface WorkerRendererDecoderOptions {
  readonly assetDecoderContributions?: readonly AssetDecoderContributionRef[] | undefined;
  readonly assetDecoderMode?: AssetDecoderSelectionMode | undefined;
}

/**
 * Resolve renderer decoder options from a prepared execution bootstrap.
 *
 * Preserves `'explicit'` subsets and also forwards `'extend'` additions so the
 * Render Worker does not silently drop bootstrap `assetDecoders` in default mode.
 */
export function resolveWorkerRendererDecoderOptions(
  prepared: Pick<PreparedExecutionBootstrap, 'assetDecoders' | 'assetDecoderMode'>,
): WorkerRendererDecoderOptions {
  if (prepared.assetDecoderMode === 'explicit') {
    return {
      assetDecoderMode: 'explicit',
      assetDecoderContributions: prepared.assetDecoders ?? [],
    };
  }
  if (prepared.assetDecoders !== undefined && prepared.assetDecoders.length > 0) {
    return {
      assetDecoderMode: 'extend',
      assetDecoderContributions: prepared.assetDecoders,
    };
  }
  return {};
}

function readPluginInjectKeys(plugin: Plugin): readonly string[] | undefined {
  const raw = (plugin as { readonly inject?: unknown }).inject;
  if (Array.isArray(raw)) {
    return raw.every((entry): entry is string => typeof entry === 'string') ? raw : undefined;
  }
  if (raw !== null && typeof raw === 'object') {
    return Object.keys(raw);
  }
  return undefined;
}

function isApplicablePlugin(plugin: Plugin): boolean {
  if (plugin === null || (typeof plugin !== 'object' && typeof plugin !== 'function')) {
    return false;
  }
  return typeof plugin !== 'object' || typeof (plugin as { apply?: unknown }).apply === 'function';
}

/**
 * True when a bootstrap plugin targets only the realm's `AssetRegistry` service
 * (e.g. `terrainAssetPlugin`, `audioDecoderPlugin`, `animationClipsPlugin`,
 * `uiDecoderPlugin`, or `assetDecoderPlugin(...)`) and is eligible for the
 * Render Worker realm (`realm: 'shared' | 'render'` or undescribed).
 */
export function isRenderWorkerAssetPlugin(plugin: Plugin): boolean {
  if (!isApplicablePlugin(plugin)) return false;
  const descriptor = readPluginDescriptor(plugin);
  if (descriptor !== undefined && descriptor.realm !== 'shared' && descriptor.realm !== 'render') {
    return false;
  }
  const injectKeys = readPluginInjectKeys(plugin);
  return injectKeys !== undefined && injectKeys.length === 1 && injectKeys[0] === 'assets';
}

/**
 * True when a bootstrap plugin explicitly declares `realm: 'render'` and only
 * injects `'world'` (e.g. `terrainRenderPlugin` registering the kernel terrain
 * host bridge and render-world extension components).
 */
export function isRenderWorkerRenderWorldPlugin(plugin: Plugin): boolean {
  if (!isApplicablePlugin(plugin)) return false;
  const descriptor = readPluginDescriptor(plugin);
  if (descriptor?.realm !== 'render') return false;
  const injectKeys = readPluginInjectKeys(plugin);
  return injectKeys !== undefined && injectKeys.length === 1 && injectKeys[0] === 'world';
}

/**
 * Select `realm: 'shared'` CPU-usable plugins from `prepared.renderPlugins`
 * (such as `glyphGeometryPlugin` needed by Sim Worker `pick-core`) that do not
 * require GPU `renderPluginSlots` when Sim runs in a split Worker without a local Renderer.
 */
export function selectSimWorkerSharedRenderPlugins(
  renderPlugins: readonly Plugin[] | undefined,
): readonly Plugin[] {
  if (renderPlugins === undefined || renderPlugins.length === 0) return [];
  const selected: Plugin[] = [];
  for (const plugin of renderPlugins) {
    if (!isApplicablePlugin(plugin)) continue;
    const descriptor = readPluginDescriptor(plugin);
    if (descriptor?.realm !== 'shared') continue;
    const injectKeys = readPluginInjectKeys(plugin);
    if (injectKeys !== undefined && injectKeys.length > 0) continue;
    selected.push(plugin);
  }
  return selected;
}

/**
 * Mount shared/render asset-only plugins and explicit `realm: 'render'` host-bridge
 * plugins from a prepared execution bootstrap onto the Render Worker realm, returning
 * an async disposer for teardown. Allocates no Context or World when no plugins match.
 */
export async function mountRenderWorkerAssetPlugins(
  assets: AssetRegistry,
  plugins: readonly Plugin[] | undefined,
): Promise<() => Promise<void>> {
  if (plugins === undefined || plugins.length === 0) return async () => {};
  const assetPlugins = plugins.filter(isRenderWorkerAssetPlugin);
  const renderWorldPlugins = plugins.filter(isRenderWorkerRenderWorldPlugin);
  if (assetPlugins.length === 0 && renderWorldPlugins.length === 0) return async () => {};

  const context = new Context();
  const provider = context as unknown as { provide(name: string, value: unknown): void };
  if (assetPlugins.length > 0) provider.provide('assets', assets);
  if (renderWorldPlugins.length > 0) provider.provide('world', new World());
  try {
    for (const plugin of [...renderWorldPlugins, ...assetPlugins]) {
      const fiber = context.plugin(plugin);
      await fiber.await();
    }
  } catch (cause) {
    await context.fiber.dispose();
    throw cause;
  }
  let disposed = false;
  return async () => {
    if (disposed) return;
    disposed = true;
    await context.fiber.dispose();
  };
}
