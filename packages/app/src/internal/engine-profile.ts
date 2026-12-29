import type { AnimationPlaybackOptions } from '@forgeax/engine-animation';
import type { AudioBackend } from '@forgeax/engine-audio';
import { inputBackendPlugin, ownedInputBackendPlugin } from '@forgeax/engine-input';
import type { Plugin } from '@forgeax/engine-plugin';
import { renderComponentsPlugin } from '@forgeax/engine-render';
import { pointerTargetsPlugin } from '@forgeax/engine-runtime/picking';
import { scenePlugin } from '@forgeax/engine-scene';
import { inputPlugin } from '../input-plugin';
import { ownedRendererPlugin, renderFeatureHostPlugin } from '../renderer-plugin';
import {
  assetProfilePlugins,
  type CoreEngineProfileOptions,
  debugDrawPlugin,
} from './engine-core-profile';

export {
  assetProfilePlugins,
  assetRegistryPlugin,
  type CoreEngineProfileOptions,
  coreEngineProfile,
  type EngineProfileBase,
} from './engine-core-profile';

export interface EngineProfileOptions extends CoreEngineProfileOptions {
  readonly animation?: AnimationPlaybackOptions | undefined;
  readonly animationEnabled?: boolean | undefined;
  readonly animationPlugins?: readonly Plugin[] | undefined;
  readonly audio?: AudioBackend | undefined;
  readonly audioBackendPlugin?: Plugin | undefined;
}

/**
 * Full 3D Engine plugin preset shared by main-thread and Worker realms.
 * Optional domain addons (`animation`, `audio`, `physics`, `terrain`, `vfx`)
 * are injected via explicit plugin options or `extensions` so kernel builds
 * never statically import them.
 */
export function engineProfile(options: EngineProfileOptions): Plugin[] {
  return [
    ...(options.renderer === undefined ? [] : [ownedRendererPlugin(options.renderer)]),
    renderComponentsPlugin(),
    ...(options.rendererFeatureHost === undefined
      ? []
      : [renderFeatureHostPlugin(options.rendererFeatureHost)]),
    ...assetProfilePlugins(options),
    ...(options.input === undefined
      ? []
      : [
          options.inputDispose === undefined
            ? inputBackendPlugin(options.input)
            : ownedInputBackendPlugin(options.input, options.inputDispose),
        ]),
    ...(options.audio === undefined
      ? []
      : options.audioBackendPlugin !== undefined
        ? [options.audioBackendPlugin]
        : [
            {
              name: 'audio-backend',
              provide: 'audio',
              apply(ctx) {
                (ctx as unknown as { provide(key: string, value: unknown): void }).provide(
                  'audio',
                  options.audio,
                );
              },
            } satisfies Plugin,
          ]),
    scenePlugin(),
    ...(options.water === undefined
      ? []
      : [
          options.water.plugin(
            options.waterFluidImpulses === undefined
              ? {}
              : { fluidImpulses: options.waterFluidImpulses },
          ),
        ]),
    ...(options.animationEnabled === false ? [] : (options.animationPlugins ?? [])),
    ...(options.onDebugDrawReady === undefined || options.rendererDebugDrawHost === undefined
      ? []
      : [debugDrawPlugin(options.rendererDebugDrawHost, options.onDebugDrawReady)]),
    ...(options.input === undefined ? [] : [inputPlugin()]),
    ...(options.input === undefined || options.pointerSurfaceSize === undefined
      ? []
      : [pointerTargetsPlugin(options.pointerSurfaceSize)]),
    ...(options.extensions ?? []),
  ];
}
