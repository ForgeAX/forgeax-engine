import type {} from '@forgeax/engine/app';
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { Plugin } from '@forgeax/engine/plugin';
import { inspectUi, mountUi, uiAssetContribution } from '@forgeax/engine/ui';
import { bindUiLocalization, createUiLocalization } from '@forgeax/engine/ui/localization';
import type { AssetGuid } from '@forgeax/engine/types';

export const hudPlugin: Plugin.Object<{ readonly asset: AssetGuid }> = {
  name: 'example/hud',
  inject: ['assets', 'gameHost'],
  async apply(ctx, config) {
    const assets = ctx.get('assets') as unknown as AssetRegistry;
    const host = ctx.gameHost!;
    if (!host.uiRoot) throw new Error('UI plugin requires GameHost.uiRoot in frontend realm');

    await ctx.effect(async function* () {
      const lease = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
      yield () => lease.dispose();

      const loaded = await assets.load(config.asset, uiAssetContribution.kind);
      if (!loaded.ok) throw loaded.error;
      const asset = assets.read(loaded.value).unwrap();
      assets.release(loaded.value).unwrap();

      const mounted = mountUi(asset, {
        root: host.uiRoot!,
        layer: 50,
        onAction: (action) => {
          const port = host.presentationPort ?? host.port;
          port?.postMessage({ channel: 'ui:intent', action });
        },
      });
      if (!mounted.ok) throw mounted.error;
      const ui = mounted.value;
      yield () => ui.dispose();

      // Optional offline localization bound to ui.signal
      const localized = await createUiLocalization(asset, { lng: 'en' });
      if (localized.ok) {
        const i18n = localized.value;
        const titleEl = ui.host.shadowRoot?.querySelector<HTMLElement>('[data-ui-part="title"]');
        bindUiLocalization(ui, i18n, (t) => {
          if (titleEl) titleEl.textContent = t('hud.title');
          ui.host.lang = i18n.resolvedLanguage ?? i18n.language;
          ui.host.dir = i18n.dir();
        });
      }

      // Synchronous runtime UI tree inspection
      const snapshot = inspectUi(host.uiRoot!, {
        selector: 'button, [data-ui-part]',
        styles: ['display', 'pointer-events', 'opacity'],
        limit: 128,
      });
      if (snapshot.ok) void snapshot.value.nodes.length;
    });
  },
};
