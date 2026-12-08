import type { AnimationPlaybackOptions } from '@forgeax/engine-animation';
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { Plugin, PluginPrograms } from '@forgeax/engine-plugin';
import type { Renderer } from '@forgeax/engine-render';
import type { AssetRuntimeAssembly } from '../assets-runtime-assembly';
import { assembleRuntimePacks, type RuntimePackOptions } from '../runtime-packs.js';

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
