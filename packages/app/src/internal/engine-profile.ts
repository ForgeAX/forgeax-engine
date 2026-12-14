import { type AnimationPlaybackOptions, animationPlugin } from '@forgeax/engine-animation';
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type AudioBackend, audioBackendPlugin } from '@forgeax/engine-audio';
import {
  type ActionConfig,
  type InputBackend,
  inputBackendPlugin,
  installInputMap,
  ownedInputBackendPlugin,
} from '@forgeax/engine-input';
import type { Plugin, PluginPrograms } from '@forgeax/engine-plugin';
import { type Renderer, renderComponentsPlugin } from '@forgeax/engine-render';
import { createDebugDrawSource, type DebugDrawSource } from '@forgeax/engine-render/debug-draw';
import type { RendererHostAssembly } from '@forgeax/engine-render/internal/host-contract';
import { animationVisibilityPlugin } from '@forgeax/engine-runtime';
import { type PointerSurfaceSize, pointerTargetsPlugin } from '@forgeax/engine-runtime/picking';
import { scenePlugin } from '@forgeax/engine-scene';
import type { AssetRuntimeAssembly } from '../asset-runtime-catalog';
import { inputPlugin } from '../input-plugin';
import {
  ownedRendererPlugin,
  type RenderFeatureHost,
  renderFeatureHostPlugin,
} from '../renderer-plugin';
import { assembleRuntimePacks, type RuntimePackOptions } from '../runtime-packs.js';
import type { AppWater } from '../types';

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    /** App-owned AssetRegistry projected into the World resource seam. */
    assets?: AssetRegistry;
  }
}

export interface EngineProfileBase {
  readonly assetAssembly?: AssetRuntimeAssembly | undefined;
  readonly renderer: Renderer;
  readonly animation?: AnimationPlaybackOptions | undefined;
  readonly assets?: AssetRegistry | undefined;
  readonly pluginPrograms?: PluginPrograms | undefined;
  readonly runtimePacks?: RuntimePackOptions | undefined;
  readonly extensions?: readonly Plugin[];
}

export function assetRegistryPlugin(
  assembly: AssetRuntimeAssembly,
  programs?: PluginPrograms,
  runtimePacks?: RuntimePackOptions,
): Plugin {
  return {
    name: 'asset-registry',
    provide: [
      'assets',
      ...(programs ? ['pluginPrograms'] : []),
      ...(runtimePacks ? ['runtimePacks'] : []),
    ],
    apply(ctx) {
      if (runtimePacks && !programs)
        throw new TypeError('Runtime Pack assembly requires the realm program projection');
      ctx.provide('assets', assembly.registry);
      ctx.effect(() => () => assembly.dispose(), 'assets/registry');
      if (programs) ctx.provide('pluginPrograms', programs);
      if (runtimePacks)
        ctx.provide('runtimePacks', assembleRuntimePacks(ctx, assembly, runtimePacks));
    },
  };
}

/** The same asset authority and World lease are installed by every Engine profile. */
export function assetProfilePlugins(
  options: Pick<EngineProfileBase, 'assets' | 'assetAssembly' | 'pluginPrograms' | 'runtimePacks'>,
): Plugin[] {
  return [
    options.assetAssembly === undefined
      ? {
          name: 'renderer-assets',
          inject: ['renderer'],
          provide: 'assets',
          apply(ctx) {
            if (options.assets !== undefined) ctx.provide('assets', options.assets);
          },
        }
      : assetRegistryPlugin(options.assetAssembly, options.pluginPrograms, options.runtimePacks),
    {
      name: 'assets-world',
      inject: ['world', 'assets'],
      apply(ctx) {
        if (ctx.assets !== undefined) ctx.world.bindAssets(ctx.assets).unwrap();
      },
    },
  ];
}

function inputMapPlugin(inputMap: readonly ActionConfig[]): Plugin {
  return {
    name: 'input-map',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => installInputMap(ctx.world, inputMap), 'input/action-map');
    },
  };
}

type RendererDebugDrawHost = Pick<
  RendererHostAssembly['debugDrawHost'],
  'initialization' | '_internal_setRenderOverlay'
>;

function debugDrawPlugin(
  context: RendererDebugDrawHost,
  onReady: (debugDraw: DebugDrawSource) => void,
): Plugin {
  return {
    name: 'debug-draw',
    async apply(ctx) {
      try {
        const ready = await context.initialization;
        if (!ready.ok) throw ready.error;
        const debugDraw = createDebugDrawSource();
        context._internal_setRenderOverlay(debugDraw);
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

export interface EngineProfileOptions extends Omit<EngineProfileBase, 'renderer'> {
  readonly renderer?: Renderer;
  readonly rendererDebugDrawHost?: RendererDebugDrawHost;
  readonly rendererFeatureHost?: RenderFeatureHost;
  readonly onDebugDrawReady?: (debugDraw: DebugDrawSource) => void;
  readonly input?: InputBackend | undefined;
  readonly inputDispose?: (() => void) | undefined;
  readonly inputMap?: readonly ActionConfig[] | undefined;
  /** Extent that input positions are measured in; with `input`, publishes `PointerTargets`. */
  readonly pointerSurfaceSize?: PointerSurfaceSize | undefined;
  readonly audio?: AudioBackend | undefined;
  readonly water?: AppWater | undefined;
  /** Set when a render Worker steps this World's fluid simulations. */
  readonly waterFluidImpulses?: 'publish' | undefined;
}

/** Unified Engine plugin profile shared by main-thread and Worker realms. */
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
    ...(options.audio === undefined ? [] : [audioBackendPlugin(options.audio)]),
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
    animationPlugin(options.animation),
    animationVisibilityPlugin(),
    ...(options.onDebugDrawReady === undefined || options.rendererDebugDrawHost === undefined
      ? []
      : [debugDrawPlugin(options.rendererDebugDrawHost, options.onDebugDrawReady)]),
    ...(options.input === undefined ? [] : [inputPlugin()]),
    ...(options.input === undefined || options.pointerSurfaceSize === undefined
      ? []
      : [pointerTargetsPlugin(options.pointerSurfaceSize)]),
    ...(options.inputMap === undefined ? [] : [inputMapPlugin(options.inputMap)]),
    ...(options.extensions ?? []),
  ];
}
