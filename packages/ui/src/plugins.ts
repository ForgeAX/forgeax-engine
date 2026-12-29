import { definePlugin } from '@forgeax/engine-plugin/core';
import { uiAssetContribution } from './loader.js';

/** Registers the UI asset decoder contribution on an AssetRegistry Context. */
export function uiDecoderPlugin() {
  return definePlugin(
    {
      id: 'forgeax:ui-decoder',
      displayName: 'UI Decoder',
      realm: 'shared',
      origin: 'engine',
      summary: 'Installs the portable UI asset decoder contribution on AssetRegistry.',
    },
    {
      name: 'ui-decoder',
      inject: ['assets'],
      apply(ctx: {
        get(
          key: string,
          required: boolean,
        ):
          | { installDecoder(kind: unknown, decoder: unknown): { dispose(): void } | void }
          | undefined;
        effect(callback: () => () => void, label?: string): void;
      }) {
        const assets = ctx.get('assets', false);
        if (!assets) return;
        const lease = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
        if (lease && typeof lease.dispose === 'function') {
          ctx.effect(() => () => lease.dispose(), 'ui/decoder');
        }
      },
    },
  );
}

/** DOM-backed UI mount capability descriptor plugin. */
export function uiDomPlugin() {
  return definePlugin(
    {
      id: 'forgeax:ui-dom',
      displayName: 'UI DOM Mount',
      realm: 'host',
      capabilities: ['dom'],
      origin: 'engine',
      summary: 'Declares browser DOM UI mounting capability.',
    },
    {
      name: 'ui-dom',
      apply() {},
    },
  );
}

/** Core UI schema and mounting contract plugin descriptor. */
export function uiCorePlugin() {
  return definePlugin(
    {
      id: 'forgeax:ui-core',
      displayName: 'UI Core',
      realm: 'shared',
      origin: 'engine',
      summary: 'Core portable UI contract and resource lifecycle descriptor.',
    },
    {
      name: 'ui-core',
      apply() {},
    },
  );
}
