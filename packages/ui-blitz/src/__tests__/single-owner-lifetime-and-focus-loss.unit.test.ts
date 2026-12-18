/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBlitzUi, type NativeUiDocumentBinding, type UiWasmHost } from '../index.js';
import { required } from './fixture.js';

const wasm = await readFile(new URL('../../pkg/ui_blitz_bg.wasm', import.meta.url));
const wasmHost: UiWasmHost = {
  readWasm: async () => wasm,
  instantiate: (imports) => WebAssembly.instantiate(wasm, imports as WebAssembly.Imports),
};

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanup.splice(0).reverse()) release();
});

async function createTrackedNativeBinding() {
  const binding = await import('../../pkg/ui-native.mjs');
  await binding.initialize(wasmHost);
  const freeCounts: number[] = [];
  const native: NativeUiDocumentBinding = {
    with_resources(html, width, height, scale, font, fontFamily, baseUrl) {
      const doc = binding.UiDocument.with_resources(
        html,
        width,
        height,
        scale,
        font,
        fontFamily ?? undefined,
        baseUrl ?? undefined,
      );
      const index = freeCounts.length;
      freeCounts.push(0);
      const originalFree = doc.free.bind(doc);
      doc.free = () => {
        freeCounts[index] = (freeCounts[index] ?? 0) + 1;
        originalFree();
      };
      return doc;
    },
  };
  return { native, freeCounts };
}

describe('Blitz single-owner document lifetime and input focus-loss', () => {
  it('releases the native document exactly once across updates, double-dispose, abort, re-entrant blur, and remount', async () => {
    const { native, freeCounts } = await createTrackedNativeBinding();
    const controller = new AbortController();

    const first = await createBlitzUi({
      native,
      html: '<style>html,body{margin:0;width:100%;height:100%}</style><button id="go">Go</button>',
      width: 320,
      height: 200,
      signal: controller.signal,
      onError: (err) => {
        throw err;
      },
    });
    cleanup.push(() => first.dispose());

    const btn = required(first.document.querySelector<HTMLButtonElement>('#go'));
    btn.focus();
    // Re-entrant dispose during blur fired by dispose() must still free core once.
    btn.addEventListener('blur', () => {
      first.dispose();
    });
    // Live text update keeps the same document alive without freeing it.
    btn.textContent = 'Updated';
    first.paint(16);
    expect(freeCounts).toEqual([0]);

    first.dispose();
    first.dispose();
    controller.abort();
    expect(freeCounts).toEqual([1]);

    // Remount creates a fresh owned document and releases it once on dispose.
    const second = await createBlitzUi({
      native,
      html: '<style>html,body{margin:0;width:100%;height:100%}</style><button id="go">Again</button>',
      width: 320,
      height: 200,
      onError: (err) => {
        throw err;
      },
    });
    cleanup.push(() => second.dispose());
    expect(freeCounts).toEqual([1, 0]);
    second.dispose();
    second.dispose();
    expect(freeCounts).toEqual([1, 1]);
  });

  it('dispatches pointer press and text input once, and clears held Space/contacts across focus loss', async () => {
    const ui = await createBlitzUi({
      wasm: wasmHost,
      html: [
        '<style>html,body{margin:0;width:100%;height:100%}',
        '#action{position:absolute;left:10px;top:10px;width:100px;height:40px}',
        '#field{position:absolute;left:10px;top:70px;width:160px;height:32px}</style>',
        '<button id="action">Press</button>',
        '<input id="field" type="text" value="" />',
      ].join(''),
      width: 320,
      height: 200,
      onError: (err) => {
        throw err;
      },
    });
    cleanup.push(() => ui.dispose());
    ui.paint(0);

    const button = required(ui.document.querySelector<HTMLButtonElement>('#action'));
    const input = required(ui.document.querySelector<HTMLInputElement>('#field'));
    const clicks = vi.fn();
    const inputs = vi.fn();
    button.addEventListener('click', clicks);
    input.addEventListener('input', inputs);

    // One pointer press/release produces exactly one click.
    expect(
      ui.input.pointer({ phase: 'down', pointerId: 1, x: 40, y: 25, pointerType: 'mouse' }),
    ).toBe(true);
    expect(
      ui.input.pointer({ phase: 'up', pointerId: 1, x: 40, y: 25, pointerType: 'mouse' }),
    ).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);

    // Held Space cancelled by focus loss (even with preserveFocus: true) must NOT fire a click on keyup.
    button.focus();
    ui.input.key({ type: 'keydown', key: ' ', code: 'Space' });
    ui.input.cancel({ preserveFocus: true });
    ui.input.key({ type: 'keyup', key: ' ', code: 'Space' });
    expect(clicks).toHaveBeenCalledTimes(1);

    // Full cancel releases focus so UI no longer owns input.
    ui.input.cancel();
    expect(ui.input.ownsInput()).toBe(false);

    // Single native text key dispatches input once with exact text.
    input.focus();
    ui.input.key({ type: 'keydown', key: 'a', code: 'KeyA', nativeText: { text: 'a' } });
    expect(inputs).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('a');
  });
});
