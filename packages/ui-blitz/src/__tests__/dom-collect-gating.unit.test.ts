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

    // nodeType is seeded on wrap and cached with 0 extra core calls.
    expect(hud.nodeType).toBe(1);
    expect(hud.nodeType).toBe(1);
    expect(nodeTypeSpy).toHaveBeenCalledTimes(0);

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
      batch_geometry?: ((ids: BigUint64Array) => Float64Array) | undefined;
    };
    const origBatchGeometry = coreAny.batch_geometry;
    // Exercise the per-element `element_layer_rect` cache path first, then verify `batch_geometry`.
    coreAny.batch_geometry = undefined;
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

    // Hidden promoted canvas (0x0 rect) must also cache layoutEpoch and skip steady re-queries.
    const hiddenEl = ui.document.createElement('canvas');
    ui.document.body?.appendChild(hiddenEl);
    const hidden = hiddenEl as unknown as UiElement;
    Object.defineProperty(hidden, 'nativeCanvasHandle', {
      configurable: true,
      get: () => ({ width: 32, height: 32, uploadToKernel }),
    });
    dom.registerCanvas(hidden);
    const hiddenRectSpy = vi.fn((id: bigint) =>
      id === hidden.coreId
        ? new Float64Array([0, 0, 0, 0, 0, 200, 100])
        : new Float64Array([10, 20, 64, 64, 4, 200, 100]),
    );
    coreAny.element_layer_rect = hiddenRectSpy;
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    expect(hiddenRectSpy).toHaveBeenCalledTimes(2);

    // Restore native `batch_geometry` and verify batched geometry caching across steady frames.
    if (typeof origBatchGeometry === 'function') {
      coreAny.batch_geometry = origBatchGeometry;
      (hiddenEl as HTMLElement).style.display = 'none';
      const batchSpy = vi.spyOn(
        coreAny as { batch_geometry: (ids: BigUint64Array) => Float64Array },
        'batch_geometry',
      );
      expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
      expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
      expect(batchSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('mirrors DOM topology, document landmarks, shadow host, and leaf text updates without redundant FFI reads', async () => {
    const ui = await create('<div id="host"><span id="fps">60 FPS</span></div>');
    const dom = realmOf(ui.document);
    const docElSpy = vi.spyOn(dom.core, 'document_element');
    const querySpy = vi.spyOn(dom.core, 'query');
    const parentSpy = vi.spyOn(dom.core, 'parent');
    const childrenSpy = vi.spyOn(dom.core, 'children');
    const focusedSpy = vi.spyOn(dom.core, 'focused');
    const shadowHostSpy = vi.spyOn(dom.core, 'shadow_host');

    // Warm document landmarks and verify repeated reads hit JS mirror.
    const d1 = ui.document.documentElement;
    const b1 = ui.document.body;
    const a1 = ui.document.activeElement;
    expect(d1).toBe(ui.document.documentElement);
    expect(b1).toBe(ui.document.body);
    expect(a1).toBe(b1);
    expect(ui.document.activeElement).toBe(b1);
    expect(docElSpy).toHaveBeenCalledTimes(1);
    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(focusedSpy.mock.calls.length).toBeLessThanOrEqual(1);
    focusedSpy.mockClear();
    expect(ui.document.activeElement).toBe(b1);
    expect(focusedSpy).toHaveBeenCalledTimes(0);

    // Shadow root host & created element parentNode mirror require 0 extra FFI reads.
    const host = required(ui.document.getElementById('host')) as unknown as UiElement;
    const shadow = host.attachShadow({ mode: 'open' });
    const child = ui.document.createElement('div') as unknown as UiElement;
    shadow.appendChild(child);
    parentSpy.mockClear();
    shadowHostSpy.mockClear();
    expect(child.parentNode).toBe(shadow);
    expect(shadow.host).toBe(host);
    expect(shadow.host).toBe(host);
    expect(parentSpy).toHaveBeenCalledTimes(0);
    expect(shadowHostSpy).toHaveBeenCalledTimes(0);

    // Repeated leaf textContent ticks skip children() and focused() queries and preserve sibling textCache.
    const sibEl = ui.document.createElement('span');
    sibEl.textContent = 'Static';
    ui.document.body?.appendChild(sibEl);
    const sib = sibEl as unknown as UiElement;
    const fps = required(ui.document.getElementById('fps')) as unknown as UiElement;
    fps.textContent = '59 FPS';
    const textReadSpy = vi.spyOn(dom.core, 'text_content');
    expect(sib.textContent).toBe('Static');
    childrenSpy.mockClear();
    focusedSpy.mockClear();
    textReadSpy.mockClear();
    querySpy.mockClear();
    fps.textContent = '58 FPS';
    fps.textContent = '57 FPS';
    fps.textContent = '56 FPS';
    expect(childrenSpy).toHaveBeenCalledTimes(0);
    expect(focusedSpy).toHaveBeenCalledTimes(0);
    expect(fps.textContent).toBe('56 FPS');
    expect(sib.textContent).toBe('Static');
    expect(textReadSpy).toHaveBeenCalledTimes(0);

    // Repeated querySelector calls without structural/attribute changes hit the selector cache.
    expect(ui.document.querySelector('.nonexistent-overlay')).toBeNull();
    expect(ui.document.querySelector('.nonexistent-overlay')).toBeNull();
    expect(ui.document.querySelector('.nonexistent-overlay')).toBeNull();
    expect(querySpy).toHaveBeenCalledTimes(1);
    // Adding a matching class invalidates the selector cache immediately.
    sib.className = 'nonexistent-overlay';
    expect(ui.document.querySelector('.nonexistent-overlay')).toBe(sib);
    expect(querySpy).toHaveBeenCalledTimes(2);

    // Pseudo-class and [style] selectors bypass cache and still handle BigUint64Array returns safely.
    expect(ui.document.body?.querySelectorAll(':scope > #host').length).toBe(1);
    expect(ui.document.querySelectorAll('[style]').length).toBeGreaterThanOrEqual(0);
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
  it('binds promoted <canvas> into L3 Z-order set_canvas_texture on vello_gpu and unbinds on hide/removal', async () => {
    const ui = await create('<canvas id="zc" width="96" height="48"></canvas>');
    const dom = realmOf(ui.document);
    const canvas = required(ui.document.getElementById('zc')) as unknown as UiElement;

    let compositorActive = true;
    const promotedSpy = vi.fn();
    const bindTexSpy = vi.fn();
    let visible = true;
    const rectSpy = vi.fn(() =>
      visible
        ? new Float64Array([16, 24, 96, 48, 6, 320, 240])
        : new Float64Array([16, 24, 0, 0, 6, 320, 240]),
    );
    const coreAny = dom.core as unknown as {
      paint_backend?: () => string;
      is_compositor_active?: () => boolean;
      set_canvas_layer_promoted?: (id: bigint, promoted: boolean) => void;
      set_canvas_texture?: (id: bigint, texture: number, width: number, height: number) => void;
      element_layer_rect?: (id: bigint) => Float64Array;
    };
    coreAny.paint_backend = () => 'vello_gpu';
    coreAny.is_compositor_active = () => compositorActive;
    coreAny.set_canvas_layer_promoted = promotedSpy;
    coreAny.set_canvas_texture = bindTexSpy;
    coreAny.element_layer_rect = rectSpy;

    const uploadToKernel = vi.fn(() => 1);
    Object.defineProperty(canvas, 'nativeCanvasHandle', {
      configurable: true,
      get: () => ({ width: 96, height: 48, uploadToKernel }),
    });
    dom.registerCanvas(canvas);

    const alloc = vi.fn(() => 42);
    const destroy = vi.fn();

    const layers1 = ui.syncPromotedCanvases({}, alloc, destroy);
    expect(layers1).toHaveLength(1);
    expect(layers1[0]?.compositedInNativeUi).toBe(true);
    expect(promotedSpy).toHaveBeenCalledTimes(0);
    expect(bindTexSpy).toHaveBeenCalledTimes(1);
    expect(bindTexSpy).toHaveBeenLastCalledWith(canvas.coreId, (42 | 0x80000000) >>> 0, 96, 48);

    // Steady-state frame does not redundantly re-invoke set_canvas_texture.
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    expect(bindTexSpy).toHaveBeenCalledTimes(1);

    // Hiding (0x0 rect) immediately unbinds texture 0 in DOM so stale pixels cannot draw.
    visible = false;
    canvas.style.display = 'none';
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(0);
    expect(bindTexSpy).toHaveBeenLastCalledWith(canvas.coreId, 0, 0, 0);

    // Restoring visibility rebinds, and removing from DOM unbinds + destroys GPU dynamic texture.
    visible = true;
    canvas.style.display = 'block';
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(1);
    canvas.remove();
    expect(ui.syncPromotedCanvases({}, alloc, destroy)).toHaveLength(0);
    expect(destroy).toHaveBeenCalledWith(42);

    // Oracle Mode active=false reports isCompositorActive() === false.
    compositorActive = false;
    expect(ui.isCompositorActive?.()).toBe(false);
  });

  it('caches paint_backend and is_compositor_active across steady syncPromotedCanvases frames and refreshes on setCompositorEnabled', async () => {
    const ui = await create('<canvas id="zc2" width="64" height="64"></canvas>');
    const dom = realmOf(ui.document);
    const canvas = required(ui.document.getElementById('zc2')) as unknown as UiElement;

    let compositorActive = true;
    const paintBackendSpy = vi.fn(() => 'vello_gpu');
    const compositorActiveSpy = vi.fn(() => compositorActive);
    const setCompositorEnabledSpy = vi.fn((enabled: boolean) => {
      compositorActive = enabled;
    });
    const rectSpy = vi.fn(() => new Float64Array([0, 0, 64, 64, 0, 320, 240]));
    const coreAny = dom.core as unknown as {
      paint_backend?: () => string;
      is_compositor_active?: () => boolean;
      set_compositor_enabled?: (enabled: boolean) => void;
      set_canvas_layer_promoted?: (id: bigint, promoted: boolean) => void;
      set_canvas_texture?: (id: bigint, texture: number, width: number, height: number) => void;
      element_layer_rect?: (id: bigint) => Float64Array;
      batch_geometry?: ((ids: BigUint64Array) => Float64Array) | undefined;
    };
    coreAny.batch_geometry = undefined;
    coreAny.paint_backend = paintBackendSpy;
    coreAny.is_compositor_active = compositorActiveSpy;
    coreAny.set_compositor_enabled = setCompositorEnabledSpy;
    coreAny.set_canvas_layer_promoted = vi.fn();
    coreAny.set_canvas_texture = vi.fn();
    coreAny.element_layer_rect = rectSpy;

    const uploadToKernel = vi.fn(() => 1);
    Object.defineProperty(canvas, 'nativeCanvasHandle', {
      configurable: true,
      get: () => ({ width: 64, height: 64, uploadToKernel }),
    });
    dom.registerCanvas(canvas);

    const alloc = vi.fn(() => 7);
    const destroy = vi.fn();

    // First sync populates capability cache (1 call each, not 2+).
    expect(ui.syncPromotedCanvases({}, alloc, destroy)[0]?.compositedInNativeUi).toBe(true);
    expect(paintBackendSpy).toHaveBeenCalledTimes(1);
    expect(compositorActiveSpy).toHaveBeenCalledTimes(1);

    // 10 steady frames perform ZERO additional paint_backend / is_compositor_active / rect queries.
    for (let f = 0; f < 10; f++) {
      expect(ui.syncPromotedCanvases({}, alloc, destroy)[0]?.compositedInNativeUi).toBe(true);
    }
    expect(paintBackendSpy).toHaveBeenCalledTimes(1);
    expect(compositorActiveSpy).toHaveBeenCalledTimes(1);
    expect(rectSpy).toHaveBeenCalledTimes(1);

    // Toggling compositor invalidates the capability cache so the next sync observes the change.
    ui.setCompositorEnabled?.(false);
    expect(ui.syncPromotedCanvases({}, alloc, destroy)[0]?.compositedInNativeUi).toBeUndefined();
    expect(paintBackendSpy).toHaveBeenCalledTimes(1);
    expect(compositorActiveSpy).toHaveBeenCalledTimes(2);
  });
});
