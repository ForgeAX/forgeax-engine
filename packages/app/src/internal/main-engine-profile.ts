import { animationPlugin } from '@forgeax/engine-animation';
import { createDebugDrawSource, type DebugDrawSource } from '@forgeax/engine-debug-draw';
import {
  type ActionConfig,
  INPUT_MAP_KEY,
  type InputBackend,
  inputBackendPlugin,
  ownedInputBackendPlugin,
} from '@forgeax/engine-input';
import type { Plugin } from '@forgeax/engine-plugin';
import { renderComponentsPlugin } from '@forgeax/engine-render';
import type { RendererHostAssembly } from '@forgeax/engine-render/internal/construct-renderer';
import { waterScenePlugin } from '@forgeax/engine-runtime';
import { scenePlugin } from '@forgeax/engine-scene';
import { statePlugin } from '@forgeax/engine-state';
import { inputPlugin } from '../input-plugin';
import {
  ownedRendererPlugin,
  type RenderFeatureHost,
  renderFeatureHostPlugin,
} from '../renderer-plugin';
import { assetProfilePlugins, type EngineProfileBase } from './engine-profile-common';

function inputMapPlugin(configs: readonly ActionConfig[]): Plugin {
  const deduped = new Map<string, ActionConfig>();
  for (const config of configs) if (config.action.length > 0) deduped.set(config.action, config);
  const inputMap = Object.freeze([...deduped.values()]);
  return {
    name: 'input-map',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => {
        ctx.world.insertResource(INPUT_MAP_KEY, inputMap);
        return () => ctx.world.removeResource(INPUT_MAP_KEY);
      }, 'input/action-map');
    },
  };
}

type RendererDebugDrawHost = Pick<
  RendererHostAssembly['debugDrawHost'],
  'initialization' | '_internal_setRenderOverlay'
>;

/**
 * Install the App-owned CPU debug overlay source once the renderer has
 * initialized. The Renderer owns every GPU object the overlay draws with.
 */
async function createDebugDrawOnReady(context: RendererDebugDrawHost): Promise<DebugDrawSource> {
  const ready = await context.initialization;
  if (!ready.ok) throw ready.error;
  const source = createDebugDrawSource();
  context._internal_setRenderOverlay(source);
  return source;
}

interface MainEngineProfileOptions extends EngineProfileBase {
  readonly rendererDebugDrawHost?: RendererDebugDrawHost;
  readonly rendererFeatureHost?: RenderFeatureHost;
  readonly onDebugDrawReady?: (debugDraw: DebugDrawSource) => void;
  readonly input?: InputBackend | undefined;
  readonly inputDispose?: (() => void) | undefined;
  readonly inputMap?: readonly ActionConfig[] | undefined;
}

function debugDrawPlugin(
  context: RendererDebugDrawHost,
  onReady: (debugDraw: DebugDrawSource) => void,
): Plugin {
  return {
    name: 'debug-draw',
    async apply(ctx) {
      try {
        const debugDraw = await createDebugDrawOnReady(context);
        onReady(debugDraw);
        ctx.effect(
          () => () => {
            context._internal_setRenderOverlay(undefined);
            debugDraw.destroy();
          },
          'render/debug-draw',
        );
      } catch {
        // DebugDraw is optional; renderer error reporting owns creation failures.
      }
    },
  };
}

/** Static browser-main selection; dependency order remains owned by inject/provide. */
export function mainEngineProfile(options: MainEngineProfileOptions): Plugin[] {
  return [
    ownedRendererPlugin(options.renderer),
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
    scenePlugin(),
    waterScenePlugin(),
    animationPlugin(options.animation),
    statePlugin(),
    ...(options.onDebugDrawReady === undefined || options.rendererDebugDrawHost === undefined
      ? []
      : [debugDrawPlugin(options.rendererDebugDrawHost, options.onDebugDrawReady)]),
    ...(options.input === undefined ? [] : [inputPlugin()]),
    ...(options.inputMap === undefined ? [] : [inputMapPlugin(options.inputMap)]),
    ...(options.extensions ?? []),
  ];
}
