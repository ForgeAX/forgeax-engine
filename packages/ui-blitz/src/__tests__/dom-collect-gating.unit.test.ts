/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlitzDocument, UiElement } from '../dom.js';
import { createBlitzUi, type UiWasmHost } from '../index.js';
import { required } from './fixture.js';

const bytes = await readFile(new URL('../../pkg/ui_blitz_bg.wasm', import.meta.url));
const host: UiWasmHost = {
  readWasm: async () => bytes,
  instantiate: (imports) => WebAssembly.instantiate(bytes, imports as WebAssembly.Imports),
};
const live: Awaited<ReturnType<typeof createBlitzUi>>[] = [];

async function create(html: string) {
  const ui = await createBlitzUi({
    wasm: host,
    html,
    width: 120,
    height: 80,
    onError: (cause) => {
      throw cause;
    },
  });
  live.push(ui);
  return ui;
}

afterEach(() => {
  for (const ui of live.splice(0)) ui.dispose();
});

function realmOf(doc: Document): BlitzDocument {
  return (doc as unknown as { readonly realm: BlitzDocument }).realm;
}

describe('BlitzDocument.collect gating', () => {
  it('skips redundant WeakRef and Rust scans across steady frames with retained detached nodes', async () => {
    const ui = await create('<div id="host"><span id="hud">100</span></div>');
    const dom = realmOf(ui.document);
    const collectSpy = vi.spyOn(dom.core, 'collect_detached');

    // Retain a detached node in JS so Rust keeps has_detached_candidates = true.
    const pooled = ui.document.createElement('div');
    expect(dom.collect()).toBe(0);
    expect(collectSpy).toHaveBeenCalledTimes(1);

    // Steady paints without DOM detachments or GC finalization must skip collect_detached().
    for (let i = 1; i <= 10; i++) {
      ui.paint(i * 16);
    }
    expect(collectSpy).toHaveBeenCalledTimes(1);

    // High-frequency in-place single-text HUD updates must not spuriously re-trigger collect().
    const hud = required(ui.document.getElementById('hud'));
    hud.textContent = '99';
    hud.textContent = '98';
    expect(dom.collect()).toBe(0);
    expect(collectSpy).toHaveBeenCalledTimes(1);
    expect(hud.textContent).toBe('98');

    // Keep pooled reachable through the assertions.
    expect(pooled.localName).toBe('div');
  });

  it('reclaims unwrapped detached subtrees after remove, innerHTML, and textContent clear', async () => {
    const ui = await create(
      '<div id="box"><p><b>a</b><i>b</i></p></div><div id="hud"><span>x</span><span>y</span></div>',
    );
    const dom = realmOf(ui.document);
    const box = required(ui.document.getElementById('box'));
    const hud = required(ui.document.getElementById('hud'));
    const collectSpy = vi.spyOn(dom.core, 'collect_detached');

    // Initial drain
    dom.collect();
    collectSpy.mockClear();

    // Clearing innerHTML detaches unwrapped descendants and must reclaim on next collect().
    box.innerHTML = '';
    expect(dom.collect()).toBeGreaterThanOrEqual(3);
    expect(collectSpy).toHaveBeenCalledTimes(1);

    // Replacing multi-child textContent detaches old children and must reclaim.
    hud.textContent = 'ready';
    expect(dom.collect()).toBeGreaterThanOrEqual(2);
    expect(collectSpy).toHaveBeenCalledTimes(2);

    // Subsequent in-place single-text mutation skips collect_detached().
    hud.textContent = 'ready-2';
    expect(dom.collect()).toBe(0);
    expect(collectSpy).toHaveBeenCalledTimes(2);

    // Clearing textContent to empty detaches the text node and must reclaim.
    hud.textContent = '';
    expect(dom.collect()).toBeGreaterThanOrEqual(1);
    expect(collectSpy).toHaveBeenCalledTimes(3);
  });

  it('supports forced collection and avoids evicting a live wrapper during stale finalization', async () => {
    const ui = await create('<div id="host"></div>');
    const dom = realmOf(ui.document);
    const hostEl = required(ui.document.getElementById('host'));
    const collectSpy = vi.spyOn(dom.core, 'collect_detached');

    const detached = ui.document.createElement('span');
    dom.collect();
    collectSpy.mockClear();

    // Regular collect skips when clean, while force=true still runs.
    expect(dom.collect()).toBe(0);
    expect(collectSpy).toHaveBeenCalledTimes(0);
    expect(dom.collect(true)).toBe(0);
    expect(collectSpy).toHaveBeenCalledTimes(1);

    // Re-verify live wrapper stays in nodes map.
    const hostNode = hostEl as unknown as UiElement;
    const detachedNode = detached as unknown as UiElement;
    expect(dom.nodes.get(hostNode.coreId)?.deref()).toBe(hostNode);
    expect(dom.nodes.get(detachedNode.coreId)?.deref()).toBe(detachedNode);
  });
});
