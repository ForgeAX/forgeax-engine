import { createUiLoader, mountUi } from '@forgeax/engine-ui';
import { expect, it } from 'vitest';
import { createBlitzUi } from '../index.js';
import { required } from './fixture.js';

const BROWSER_BLUR_HUD_PAYLOAD = {
  browserExtensions: ['backdrop-filter'] as const,
  html: '<section class="hud-overlay" aria-label="Status HUD"><section class="hud-card"><p class="hud-title">NEON HARVEST</p><div class="hud-score" data-ui-slot="score">00000</div></section></section>',
  css: '.hud-overlay{position:absolute;inset:0;pointer-events:none;color:#eef7ff;font:500 14px/1.4 ui-sans-serif,system-ui,sans-serif}.hud-card{position:absolute;top:22px;left:22px;min-width:230px;padding:16px 18px;border:1px solid #5ee6ff66;border-radius:14px;background:linear-gradient(145deg,#08162ce8,#10182bd9);backdrop-filter:blur(10px)}.hud-title{margin:0 0 8px;color:#65e7ff;font-size:12px;letter-spacing:.18em;text-transform:uppercase}',
  actions: {},
};

it('keeps browser-extension blur in DOM and rejects its declaration before mutating a native document', async () => {
  const loaded = createUiLoader().load({
    guid: 'browser-blur-hud',
    sourcePath: 'hud.ui.html',
    ...BROWSER_BLUR_HUD_PAYLOAD,
  });
  if (!loaded.ok) throw loaded.error;
  const root = document.createElement('section');
  root.style.cssText =
    'position:absolute;left:0;top:0;width:900px;height:600px;background:repeating-conic-gradient(#0c718d 0 25%,#663859 0 50%) 0/36px 36px';
  document.body.append(root);
  const bytes = new Uint8Array(
    await (await fetch(new URL('../../pkg/ui_blitz_bg.wasm', import.meta.url))).arrayBuffer(),
  );
  const ui = await createBlitzUi({
    wasm: {
      readWasm: async () => bytes,
      instantiate: (imports) => WebAssembly.instantiate(bytes, imports as WebAssembly.Imports),
    },
    html: '<p>Existing UI</p>',
    width: 900,
    height: 600,
    onError: (cause) => {
      throw cause;
    },
  });
  const nativeRoot = required(ui.document.body);
  const before = nativeRoot.innerHTML;
  const rejected = mountUi(loaded.value, { root: nativeRoot, layer: 1 });
  expect(rejected).toMatchObject({
    ok: false,
    error: {
      code: 'invalid-environment',
      detail: {
        diagnostics: [
          expect.objectContaining({
            code: 'ui-browser-extension-unavailable',
            sourcePath: 'hud.ui.css',
          }),
        ],
      },
    },
  });
  expect(nativeRoot.innerHTML).toBe(before);
  const mounted = mountUi(loaded.value, { root, layer: 1 });
  if (!mounted.ok) throw mounted.error;
  try {
    const card = required(mounted.value.host.shadowRoot?.querySelector('.hud-card'));
    expect(getComputedStyle(card).backdropFilter).toBe('blur(10px)');
    expect(card.textContent).toContain('NEON HARVEST');
  } finally {
    mounted.value.dispose();
    ui.dispose();
    root.remove();
  }
});
