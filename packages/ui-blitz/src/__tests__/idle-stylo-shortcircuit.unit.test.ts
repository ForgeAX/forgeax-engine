/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlitzDocument } from '../dom.js';
import { createBlitzUi, UiDomError, type UiWasmHost } from '../index.js';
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
    width: 160,
    height: 100,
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

describe('Idle frame zero-FFI short-circuit & Stylo constant-plateau wake scheduling', () => {
  it('executes zero set_time and zero paint FFI calls across steady idle frames', async () => {
    const ui = await create(
      '<style>body{margin:0}div{width:40px;height:20px;background:red}</style><div id="box"></div>',
    );
    const dom = realmOf(ui.document);
    const core = dom.core as typeof dom.core & {
      paint_into_kernel?: (
        target: unknown,
        texId: number,
        rev: number,
        backdrop: boolean,
      ) => boolean;
      needs_clock_tick?: () => boolean;
      next_animation_wake_ms?: () => number;
    };
    let kernelPaints = 0;
    core.paint_into_kernel = () => {
      kernelPaints++;
      return true;
    };

    // Initial dirty mount frame renders once.
    expect(ui.paint(0)).not.toBeNull();
    expect(core.needs_clock_tick?.()).toBe(false);
    expect(core.next_animation_wake_ms?.()).toBe(Number.POSITIVE_INFINITY);

    const setTimeSpy = vi.spyOn(dom.core, 'set_time');
    const paintSpy = vi.spyOn(dom.core, 'paint');

    // 60 steady frames with no mutations and no animations: 0 FFI across both paint() and paintIntoKernel().
    for (let f = 1; f <= 60; f++) {
      const t = f * 16;
      expect(
        ui.syncPromotedCanvases(
          {},
          () => 1,
          () => {},
          t,
        ),
      ).toEqual([]);
      expect(ui.paint(t)).toBeNull();
      expect(ui.paintIntoKernel(t, {}, 1, f, false)).toBe(false);
    }
    expect(setTimeSpy).toHaveBeenCalledTimes(0);
    expect(paintSpy).toHaveBeenCalledTimes(0);
    expect(kernelPaints).toBe(0);
    expect(dom.time).toBe(60 * 16);

    // Non-monotonic / invalid timestamps must still reject with UiDomError(cause: ui-invalid-clock).
    for (const bad of [500, Number.NaN]) {
      let caught: unknown;
      try {
        ui.paint(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(UiDomError);
      expect(String((caught as UiDomError).cause)).toMatch(/ui-invalid-clock/);
    }
  });

  it('short-circuits FFI throughout .hud-locname.on keyframe plateau and wakes on exact exit frame', async () => {
    const ui = await create(
      '<style>' +
        'body{margin:0}' +
        '.hud-locname.on{width:80px;height:24px;background:red;animation:locfade 1000ms linear infinite}' +
        '@keyframes locfade{0%{opacity:0}10%{opacity:1}90%{opacity:1}100%{opacity:0}}' +
        '</style>' +
        '<div class="hud-locname on"></div>',
    );
    const dom = realmOf(ui.document);
    const hud = required(ui.document.querySelector('.hud-locname'));

    // t=0ms (ramp 0%..10%) and t=150ms (first frame entering 10%..90% plateau)
    expect(ui.paint(0)).not.toBeNull();
    expect(ui.paint(150)).not.toBeNull();
    expect(ui.getComputedStyle(hud).getPropertyValue('opacity')).toBe('1');

    const setTimeSpy = vi.spyOn(dom.core, 'set_time');
    const paintSpy = vi.spyOn(dom.core, 'paint');

    // Across 200ms..890ms inside the 10%..90% plateau: zero FFI!
    for (let t = 200; t <= 890; t += 30) {
      expect(
        ui.syncPromotedCanvases(
          {},
          () => 1,
          () => {},
          t,
        ),
      ).toEqual([]);
      expect(ui.paint(t)).toBeNull();
    }
    expect(setTimeSpy).toHaveBeenCalledTimes(0);
    expect(paintSpy).toHaveBeenCalledTimes(0);

    // Exact exit from plateau (90% = 900ms -> 950ms midpoint of fade-out): wakes immediately with 0 lag!
    const wakeFrame = ui.paint(950);
    expect(wakeFrame).not.toBeNull();
    expect(setTimeSpy).toHaveBeenCalledTimes(1);
    expect(setTimeSpy).toHaveBeenLastCalledWith(950);
    const op = Number.parseFloat(ui.getComputedStyle(hud).getPropertyValue('opacity'));
    expect(Math.abs(op - 0.5)).toBeLessThan(0.02);
  });

  it('preserves syncPromotedCanvases + paintIntoKernel same-frame wake handoff without dropping frames', async () => {
    const ui = await create(
      '<style>' +
        'body{margin:0}' +
        '#anim{width:60px;height:20px;background:blue;animation:hold 1000ms linear both}' +
        '@keyframes hold{0%,80%{opacity:1}100%{opacity:0}}' +
        '</style>' +
        '<div id="anim"></div>',
    );
    const dom = realmOf(ui.document);
    const core = dom.core as typeof dom.core & {
      paint_into_kernel?: () => boolean;
    };
    const origPaint = dom.core.paint.bind(dom.core);
    let kernelCalls = 0;
    core.paint_into_kernel = () => {
      kernelCalls++;
      return origPaint().length > 0;
    };

    // Settle initial plateau [0, 800ms)
    expect(ui.paintIntoKernel(0, {}, 1, 1, false)).toBe(true);
    kernelCalls = 0;
    const setTimeSpy = vi.spyOn(dom.core, 'set_time');

    // Plateau tick at 400ms: both syncPromotedCanvases and paintIntoKernel short-circuit with 0 FFI
    ui.syncPromotedCanvases(
      {},
      () => 1,
      () => {},
      400,
    );
    expect(ui.paintIntoKernel(400, {}, 1, 2, false)).toBe(false);
    expect(setTimeSpy).toHaveBeenCalledTimes(0);
    expect(kernelCalls).toBe(0);

    // Wake tick at 900ms: syncPromotedCanvases advances clock once, paintIntoKernel MUST still fire!
    ui.syncPromotedCanvases(
      {},
      () => 1,
      () => {},
      900,
    );
    expect(ui.paintIntoKernel(900, {}, 1, 3, false)).toBe(true);
    expect(setTimeSpy).toHaveBeenCalledTimes(1);
    expect(kernelCalls).toBe(1);
  });

  it('flushes deferred idle clock before the first DOM mutation so CSS transitions start at exact host time', async () => {
    const ui = await create(
      '<style>body{margin:0}#fade{width:40px;height:20px;background:green;opacity:1;transition:opacity 100ms linear}</style><div id="fade"></div>',
    );
    const dom = realmOf(ui.document);
    const fade = required(ui.document.querySelector('#fade')) as HTMLElement;
    expect(ui.paint(0)).not.toBeNull();

    const setTimeSpy = vi.spyOn(dom.core, 'set_time');
    // Idle frames at 100ms, 300ms, 500ms perform zero FFI.
    expect(ui.paint(100)).toBeNull();
    expect(ui.paint(300)).toBeNull();
    expect(ui.paint(500)).toBeNull();
    expect(setTimeSpy).toHaveBeenCalledTimes(0);

    // Mutate style after idle period at t=500ms and synchronously read getComputedStyle:
    // the deferred 500ms clock must sync before the mutation so the 100ms transition starts at 500ms (not 0ms!).
    fade.style.opacity = '0';
    expect(ui.getComputedStyle(fade).getPropertyValue('opacity')).toBe('1');
    expect(ui.paint(500)).toBeNull();

    // At t=550ms (halfway through the 100ms transition), opacity must be 0.5!
    expect(ui.paint(550)).not.toBeNull();
    const mid = Number.parseFloat(ui.getComputedStyle(fade).getPropertyValue('opacity'));
    expect(Math.abs(mid - 0.5)).toBeLessThan(0.02);
  });

  it('keeps inline setProperty, getAttribute("style"), cssText, getComputedStyle and [style*]/has([style]) selectors consistent', async () => {
    const ui = await create(
      '<style>' +
        'body{margin:0}' +
        '.wrap{padding-top:0px}' +
        '.wrap:has([style]){padding-top:12px}' +
        'div[style*="72px"]{background-color:rgb(10, 200, 30)}' +
        '</style>' +
        '<section class="wrap"><div id="item"></div></section>',
    );
    const wrap = required(ui.document.querySelector('.wrap')) as HTMLElement;
    const item = required(ui.document.querySelector('#item')) as HTMLElement;
    ui.paint(0);

    expect(ui.getComputedStyle(wrap).getPropertyValue('padding-top')).toBe('0px');
    item.style.setProperty('width', '72px');
    expect(item.getAttribute('style')).toBe('width: 72px;');
    expect(item.style.cssText).toBe('width: 72px;');
    expect(ui.document.querySelector('[style*="72px"]')).toBe(item);
    expect(wrap.matches(':has([style])')).toBe(true);
    expect(ui.getComputedStyle(item).getPropertyValue('background-color')).toBe('rgb(10, 200, 30)');
    expect(ui.getComputedStyle(wrap).getPropertyValue('padding-top')).toBe('12px');
  });
});
