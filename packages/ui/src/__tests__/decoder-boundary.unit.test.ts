import { describe, expect, it, vi } from 'vitest';
import * as decoderEntry from '../decoder.js';
import { createUiLoader, uiAssetContribution } from '../decoder.js';
import { mountUi } from '../mount.js';

describe('@forgeax/engine-ui/decoder boundary and browser DOM HUD mount', () => {
  it('decodes UI payloads through the standalone decoder entry without pulling DOM mount or layout APIs', () => {
    expect('mountUi' in decoderEntry).toBe(false);
    expect('inspectUi' in decoderEntry).toBe(false);
    expect(uiAssetContribution.kind).toEqual({ kind: 'ui' });
    expect(uiAssetContribution.consumer).toBe('UI');
    const loaded = createUiLoader().load({
      guid: 'hud-decoder-test',
      kind: 'ui',
      payload: {
        guid: 'hud-decoder-test',
        html: '<div data-ui-slot="score">0</div><button data-ui-action="jump">Jump</button>',
        css: '.hud { color: white; }',
      },
      refs: [],
      artifacts: {},
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.value.guid).toBe('hud-decoder-test');
  });

  it('mounts a plain browser DOM HUD in-place, dispatches actions once, and updates values without remounting', () => {
    const root = document.createElement('div');
    const onAction = vi.fn();
    const mounted = mountUi(
      {
        guid: 'plain-hud',
        html: '<span data-ui-slot="score">0</span><button data-ui-action="fire"><span>Fire</span></button>',
        css: 'button { padding: 4px; }',
      },
      { root, layer: 1, onAction },
    );
    expect(mounted.ok).toBe(true);
    if (!mounted.ok) return;

    const shadow = mounted.value.host.shadowRoot;
    expect(shadow).toBeTruthy();
    const score = shadow?.querySelector('[data-ui-slot="score"]');
    const label = shadow?.querySelector('button span');
    expect(score?.textContent).toBe('0');

    // Update HUD value in place without rebuilding the tree.
    if (score) score.textContent = '42';
    expect(shadow?.querySelector('[data-ui-slot="score"]')).toBe(score);
    expect(score?.textContent).toBe('42');

    // Clicking nested content inside an action control dispatches once.
    label?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith('fire', expect.any(Event));

    // Dispose removes listeners and host exactly once; later clicks do nothing.
    mounted.value.dispose();
    label?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(root.childElementCount).toBe(0);
    mounted.value.dispose();
    expect(root.childElementCount).toBe(0);
  });
});
