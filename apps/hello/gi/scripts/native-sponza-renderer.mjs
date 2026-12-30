// @ts-check
import { World } from '@forgeax/engine-ecs';
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
import { standard3dBrowserPlugin } from '../../../../packages/render-kernel/dist/plugins/standard-3d-browser.mjs';

/** @typedef {ReturnType<import('@forgeax/engine-render').Renderer['inspect']>['gi']} NativeGiInspection */
/**
 * @param {NativeGiInspection | undefined} state
 * @returns {{state: 'off' | 'ready' | 'failed', requestedMode: 'off' | 'dynamic-gi', effectiveMode: 'off' | 'dynamic-gi', gather: 'screen-probe' | 'irradiance-field' | null, active: boolean, activePasses: readonly string[], failed: boolean, traversal: 'ray-query' | 'off', traversalFallback: NativeGiInspection['fallbackReason']}}
 */
export function inspectNativeSponzaGi(state) {
  if (state === undefined || state.requestedMode === 'off') {
    return {
      state: 'off',
      requestedMode: 'off',
      effectiveMode: 'off',
      gather: null,
      active: false,
      activePasses: [],
      failed: false,
      traversal: 'off',
      traversalFallback: state?.fallbackReason ?? 'disabled-by-config',
    };
  }
  const failed = state.fallbackReason === 'feature-init-failed';
  return {
    state: state.active ? 'ready' : failed ? 'failed' : 'off',
    requestedMode: state.requestedMode,
    effectiveMode: state.effectiveMode,
    gather: state.gather,
    active: state.active,
    activePasses: state.activePasses,
    failed,
    traversal: state.active ? 'ray-query' : 'off',
    traversalFallback: state.fallbackReason,
  };
}

/**
 * Read the renderer-owned configuration only after a frame has been driven.
 * Native Renderer configures its borrowed Surface lazily during draw setup.
 *
 * @param {{ getConfiguration(): GPUCanvasConfiguration | null; supportedTextureUsages?: number | undefined; supportedAlphaModes?: readonly GPUCanvasAlphaMode[] | undefined } | null | undefined} context
 * @param {{ readonly info?: GPUAdapterInfo }} adapterRequest
 * @param {number} frameId
 * @param {{ width: number; height: number; scaleFactor: number; visible: boolean } | undefined} extent
 */
export function captureNativeSurfaceAfterFrame(context, adapterRequest, frameId, extent) {
  const configuration = context?.getConfiguration();
  if (configuration == null || context == null) return undefined;

  const device = configuration.device;
  const adapterInfo = device.adapterInfo;
  if (adapterInfo === undefined)
    throw new Error('native Renderer device did not expose adapter identity');

  const identityFields = /** @type {const} */ (['vendor', 'device', 'architecture']);
  const mismatchedIdentity = identityFields.filter((field) =>
    adapterRequest.info?.[field] && adapterInfo[field] && adapterRequest.info[field] !== adapterInfo[field]);
  if (mismatchedIdentity.length > 0)
    throw new Error(`Renderer device differs from Surface-compatible adapter request: ${mismatchedIdentity.join(', ')}`);

  return {
    configuredFrameId: frameId,
    rendererDevice: {
      info: adapterInfo,
      features: [...device.features].sort(),
    },
    surface: {
      format: configuration.format,
      usage: configuration.usage,
      viewFormats: [...(configuration.viewFormats ?? [])],
      alphaMode: configuration.alphaMode,
      colorSpace: configuration.colorSpace,
      extent: extent === undefined ? undefined : {
        width: extent.width,
        height: extent.height,
        scaleFactor: extent.scaleFactor,
      },
      supportedTextureUsages: context.supportedTextureUsages,
      supportedAlphaModes: [...(context.supportedAlphaModes ?? [])],
    },
  };
}

/**
 * A completed receipt may still be blocked while the real Surface is prepared.
 * Once presentation claims readiness, missing Surface configuration is fatal.
 *
 * @param {string} presentation
 * @param {boolean} surfaceConfigured
 */
export function evaluateNativeSurfacePresentation(presentation, surfaceConfigured) {
  return {
    ready: presentation === 'ready' && surfaceConfigured,
    invalid: presentation === 'ready' && !surfaceConfigured,
  };
}

/** @param {Awaited<ReturnType<typeof createKernelCompatRenderer>>} created
 *  @param {unknown[]} errors
 */
export function assembleNativeSponzaRendererHost(created, errors = []) {
  if (created.ok === false) throw new Error(`native Renderer bootstrap failed: ${JSON.stringify(created.error)}`);

  const { renderer, assets } = created.value;
  renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });

  return { renderer, assets, world: new World({ assets }), errors };
}

/**
 * Assemble the ordinary Runtime Renderer and its single host asset owner for
 * an already-created native Surface.
 *
 * @param {Parameters<typeof createKernelCompatRenderer>[0]} canvas
 * @param {NonNullable<Parameters<typeof createKernelCompatRenderer>[1]>} options
 * @param {NonNullable<Parameters<typeof createKernelCompatRenderer>[1]>['bundler']} bundler
 * @param {unknown[]} errors
 */
export async function createNativeSponzaRendererHost(canvas, options, bundler, errors = []) {
  return assembleNativeSponzaRendererHost(
    await createKernelCompatRenderer(canvas, {
      ...options,
      renderPlugins: options.renderPlugins ?? [standard3dBrowserPlugin()],
      bundler,
    }),
    errors,
  );
}
