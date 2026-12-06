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

  it('caches textContent and nodeType across steady frames and invalidates on DOM mutations', async () => {
    const ui = await create('<div id="host"><span id="hud">100</span></div>');
    const dom = realmOf(ui.document);
    const hud = required(ui.document.getElementById('hud'));
    const hostEl = required(ui.document.getElementById('host'));

    const textReadSpy = vi.spyOn(dom.core, 'text_content');
    const textWriteSpy = vi.spyOn(dom.core, 'set_text_content');
    const nodeTypeSpy = vi.spyOn(dom.core, 'node_type');

    // First read populates cache; subsequent reads and identical writes do 0 core calls.
    expect(hud.textContent).toBe('100');
    expect(hud.textContent).toBe('100');
    hud.textContent = '100';
    expect(textReadSpy).toHaveBeenCalledTimes(1);
    expect(textWriteSpy).toHaveBeenCalledTimes(0);

    // nodeType is cached after first read.
    expect(hud.nodeType).toBe(1);
    expect(hud.nodeType).toBe(1);
    expect(nodeTypeSpy).toHaveBeenCalledTimes(1);

    // Changing textContent writes once and keeps cache warm for repeated reads/writes.
    hud.textContent = '95';
    expect(hud.textContent).toBe('95');
    hud.textContent = '95';
    expect(textReadSpy).toHaveBeenCalledTimes(1);
    expect(textWriteSpy).toHaveBeenCalledTimes(1);

    // Ancestor textContent sees the updated child text after epoch invalidation.
    expect(hostEl.textContent).toBe('95');
    expect(hostEl.textContent).toBe('95');
    expect(textReadSpy).toHaveBeenCalledTimes(2);

    // Structural mutation (appendChild / innerHTML) invalidates cached textContent.
    const extra = ui.document.createElement('span');
    extra.textContent = '!';
    hostEl.appendChild(extra);
    expect(hostEl.textContent).toBe('95!');
    expect(textReadSpy).toHaveBeenCalledTimes(3);

    hostEl.innerHTML = '<span>reset</span>';
    expect(hostEl.textContent).toBe('reset');
    expect(textReadSpy).toHaveBeenCalledTimes(4);
  });

  it('caches promoted canvas element_layer_rect until layoutMutationEpoch advances', async () => {
    const ui = await create('<canvas id="mini" width="64" height="64"></canvas>');
    const dom = realmOf(ui.document);
    const canvas = required(ui.document.getElementById('mini')) as unknown as UiElement;

    const promotedSpy = vi.fn();
    let rectCalls = 0;
    const rectSpy = vi.fn(() => {
      rectCalls++;
      return new Float64Array([10, 20, 64, 64, 4, 120, 80]);
    });
    const coreAny = dom.core as unknown as {
      set_canvas_layer_promoted?: (id: bigint, promoted: boolean) => void;
      element_layer_rect?: (id: bigint) => Float64Array;
    };
    coreAny.set_canvas_layer_promoted = promotedSpy;
    coreAny.element_layer_rect = rectSpy;

    const uploadToKernel = vi.fn((_k: unknown, _tex: number, _seq: number, _prev: number) => 1);
    Object.defineProperty(canvas, 'nativeCanvasHandle', {
      configurable: true,
      get: () => ({ width: 64, height: 64, uploadToKernel }),
    });
    dom.registerCanvas(canvas);

    const alloc = vi.fn(() => 77);
    const destroy = vi.fn();

    // First sync reads element_layer_rect once; subsequent steady frames reuse cached rect.
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    expect(rectCalls).toBe(1);
    expect(promotedSpy).toHaveBeenCalledTimes(1);

    // Style/layout mutation bumps layoutMutationEpoch and refreshes element_layer_rect once.
    canvas.style.left = '24px';
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    expect(rectCalls).toBe(2);

    // Viewport resize also invalidates cached layer rect.
    ui.resize(200, 100, 1);
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    expect(rectCalls).toBe(3);
  });

  it('skips layoutMutationEpoch bump for non-visual metadata attrs and short-circuits identical canvas dimensions', async () => {
    const ui = await create(
      '<span id="wpn">Rifle</span><div id="stamina"></div><canvas id="hudc" width="128" height="64"></canvas>',
    );
    const dom = realmOf(ui.document);
    const wpn = required(ui.document.getElementById('wpn')) as unknown as UiElement;
    const stamina = required(ui.document.getElementById('stamina')) as unknown as UiElement;
    const canvas = required(ui.document.getElementById('hudc')) as unknown as UiElement;
    const setAttrSpy = vi.spyOn(dom.core, 'set_attribute');

    const startEpoch = dom.layoutMutationEpoch;
    wpn.setAttribute('title', 'AK-47');
    wpn.setAttribute('title', 'M4A1');
    stamina.setAttribute('aria-valuenow', '85');
    stamina.setAttribute('aria-valuenow', '86');
    wpn.removeAttribute('title');
    expect(dom.layoutMutationEpoch).toBe(startEpoch);
    expect(stamina.getAttribute('aria-valuenow')).toBe('86');
    expect(wpn.getAttribute('title')).toBeNull();

    // Visual-candidate attributes (class, aria-hidden, style) still advance layoutMutationEpoch.
    wpn.setAttribute('aria-hidden', 'true');
    expect(dom.layoutMutationEpoch).toBe(startEpoch + 1);
    wpn.setAttribute('class', 'active');
    expect(dom.layoutMutationEpoch).toBe(startEpoch + 2);

    // Repeated identical canvas width/height writes hit attrCache and skip core FFI + epoch bumps.
    setAttrSpy.mockClear();
    canvas.width = 256;
    canvas.height = 128;
    const afterResizeEpoch = dom.layoutMutationEpoch;
    expect(setAttrSpy).toHaveBeenCalledTimes(2);
    canvas.width = 256;
    canvas.height = 128;
    expect(setAttrSpy).toHaveBeenCalledTimes(2);
    expect(dom.layoutMutationEpoch).toBe(afterResizeEpoch);
  });
});
