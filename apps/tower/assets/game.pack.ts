import type {} from '@forgeax/engine/app';
import type {} from '@forgeax/engine/devkit/plugin-build';
import { definePack } from '@forgeax/engine/pack/source';
import { type Plugin, joinPluginFiber, mountPluginAsset } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';
import { soulsHudPlugin } from './player/hud/souls-hud-plugin.ts';
import {
  PACKAGE_IDS,
  PLUGIN_GUIDS,
  UI_GUIDS,
  guidText,
} from './shared/asset-refs.ts';
import { sanctuaryDebugHudPlugin } from './viewer/debug-hud/hud-controller.ts';

/**
 * Frozen Engine root (`PLUGIN_GUIDS.engine` bound in `forge.json`).
 * Mounts `plugin/world`, which owns `scene/sanctuary` and all engine-realm runtime plugins.
 */
export const engineRoot: Plugin.Object<{ readonly children: readonly string[] }> = {
  name: 'astral-clocktower/engine',
  inject: ['assets', 'pluginPrograms'],
  async apply(ctx, config) {
    const definitions = config.children.map(async (guid) => {
      await ctx.assets?.readPluginDefinition(guid).catch(() => undefined);
      return guid;
    });
    await ctx.effect(async function* () {
      for (const definition of definitions) {
        const mounted = await mountPluginAsset(ctx, await definition);
        if (!mounted.ok) throw mounted.error;
        yield joinPluginFiber(mounted.value);
      }
    }, 'astral-clocktower/engine-root');
  },
};

/**
 * Frozen Frontend root (`PLUGIN_GUIDS.frontend` bound in `forge.json`).
 * Mounts the collapsible dark-gothic Debug HUD (`UI_GUIDS.debugHud`), hidden by default
 * until `H` or `?hud=on`, and bridges URL query overrides to the Engine realm.
 */
export const frontendRoot: Plugin.Object<{ readonly hud?: string }> = {
  name: 'astral-clocktower/frontend',
  inject: ['assets', 'gameHost'],
  async apply(ctx, config) {
    await ctx.effect(async function* () {
      const hudFork = ctx.plugin(sanctuaryDebugHudPlugin, {
        hud: config?.hud ?? guidText(UI_GUIDS.debugHud),
      });
      yield joinPluginFiber(hudFork.ctx.fiber);

      const soulsHudFork = ctx.plugin(soulsHudPlugin, { layer: 40 });
      yield joinPluginFiber(soulsHudFork.ctx.fiber);
    }, 'astral-clocktower/frontend-root');
  },
};

/**
 * Frozen Build root (`PLUGIN_GUIDS.build` bound in `forge.json`).
 */
export const buildRoot: Plugin = {
  name: 'astral-clocktower/build',
  provide: ['devkitAppOptions'],
  apply(ctx) {
    ctx.provide('devkitAppOptions', {
      configuration: { quality: { base: { kind: 'device-default' } } },
    });
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.game,
  name: 'Astral Clocktower / Roots',
  build: () =>
    ok({
      'plugin/engine': {
        kind: 'plugin',
        module: { specifier: './game.pack.ts', export: 'engineRoot' },
        config: {
          children: [{ $asset: guidText(PLUGIN_GUIDS.world) }],
        },
      },
      'plugin/frontend': {
        kind: 'plugin',
        module: { specifier: './game.pack.ts', export: 'frontendRoot' },
        config: {
          hud: { $asset: guidText(UI_GUIDS.debugHud) },
        },
      },
      'plugin/build': {
        kind: 'plugin',
        module: { specifier: './game.pack.ts', export: 'buildRoot' },
      },
    }),
});
