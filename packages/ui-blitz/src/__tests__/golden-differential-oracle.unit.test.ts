/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type BlitzUi, createBlitzUi, type UiWasmHost } from '../index.js';
import { required } from './fixture.js';
import { compareUiRaster } from './gpu-parity-fixture.js';

const bytes = await readFile(new URL('../../pkg/ui_blitz_bg.wasm', import.meta.url));
const font = await readFile(
  new URL(
    '../../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf',
    import.meta.url,
  ),
);
const wasm: UiWasmHost = {
  readWasm: async () => bytes,
  instantiate: (imports) => WebAssembly.instantiate(bytes, imports as WebAssembly.Imports),
};

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanup.splice(0).reverse()) release();
});

async function mountUi(html: string, width = 320, height = 220): Promise<BlitzUi> {
  const errors: unknown[] = [];
  const ui = await createBlitzUi({
    wasm,
    font,
    width,
    height,
    html,
    portableCheck: false,
    onError: (err) => errors.push(err),
  });
  cleanup.push(() => {
    ui.dispose();
    expect(errors).toEqual([]);
  });
  return ui;
}

function assertVisibleDomGeometryAndStyleParity(
  candidate: BlitzUi,
  golden: BlitzUi,
  selectors: readonly string[],
  props: readonly string[],
): void {
  for (const sel of selectors) {
    const cEl = required(candidate.document.querySelector<HTMLElement>(sel));
    const gEl = required(golden.document.querySelector<HTMLElement>(sel));
    const cRect = cEl.getBoundingClientRect();
    const gRect = gEl.getBoundingClientRect();
    expect([cRect.x, cRect.y, cRect.width, cRect.height], `rect(${sel})`).toEqual([
      gRect.x,
      gRect.y,
      gRect.width,
      gRect.height,
    ]);
    const cStyle = candidate.getComputedStyle(cEl);
    const gStyle = golden.getComputedStyle(gEl);
    for (const prop of props) {
      expect(cStyle.getPropertyValue(prop), `computedStyle(${sel}, ${prop})`).toBe(
        gStyle.getPropertyValue(prop),
      );
    }
  }
}

describe('Golden Differential Oracle — JS DOM, CSSOM, Focus & Clean-Slate WASM Parity', () => {
  it('reconciles focus across element & ancestor invalidation paths (display:none, disabled, inert, remove)', async () => {
    const html = `
      <style>body{margin:0}div{padding:4px}input{display:block;width:120px;height:24px}</style>
      <div id="wrap-a"><input id="in-display" /></div>
      <div id="wrap-c"><input id="in-disabled" /></div>
      <div id="wrap-d"><input id="in-inert" /></div>
      <div id="wrap-e"><input id="in-anc-inert" /></div>
      <div id="wrap-f"><input id="in-remove" /></div>
      <div id="wrap-g"><input id="in-anc-hide" /></div>
      <div id="wrap-h"><input id="in-anc-remove" /></div>
    `;
    const ui = await mountUi(html, 280, 280);
    const cases: { id: string; expectJsBlurDispatch: boolean; invalidate: () => void }[] = [
      {
        id: '#in-display',
        expectJsBlurDispatch: false,
        invalidate: () => {
          required(ui.document.querySelector<HTMLElement>('#in-display')).style.display = 'none';
        },
      },
      {
        id: '#in-disabled',
        expectJsBlurDispatch: false,
        invalidate: () => {
          required(ui.document.querySelector<HTMLInputElement>('#in-disabled')).disabled = true;
        },
      },
      {
        id: '#in-inert',
        expectJsBlurDispatch: true,
        invalidate: () => {
          required(ui.document.querySelector<HTMLElement>('#in-inert')).inert = true;
        },
      },
      {
        id: '#in-anc-inert',
        expectJsBlurDispatch: true,
        invalidate: () => {
          required(ui.document.querySelector<HTMLElement>('#wrap-e')).inert = true;
        },
      },
      {
        id: '#in-remove',
        expectJsBlurDispatch: false,
        invalidate: () => {
          required(ui.document.querySelector<HTMLElement>('#in-remove')).remove();
        },
      },
      {
        id: '#in-anc-hide',
        expectJsBlurDispatch: false,
        invalidate: () => {
          required(ui.document.querySelector<HTMLElement>('#wrap-g')).style.display = 'none';
        },
      },
      {
        id: '#in-anc-remove',
        expectJsBlurDispatch: false,
        invalidate: () => {
          required(ui.document.querySelector<HTMLElement>('#wrap-h')).remove();
        },
      },
    ];

    for (const [idx, entry] of cases.entries()) {
      const target = required(ui.document.querySelector<HTMLInputElement>(entry.id));
      let blurCount = 0;
      let focusOutCount = 0;
      target.addEventListener('blur', () => {
        blurCount += 1;
      });
      target.addEventListener('focusout', () => {
        focusOutCount += 1;
      });
      target.focus();
      expect(ui.document.activeElement, `active before ${entry.id}`).toBe(target);

      entry.invalidate();
      ui.paint((idx + 1) * 16);

      expect(ui.document.activeElement, `cleared after ${entry.id}`).not.toBe(target);
      if (entry.expectJsBlurDispatch) {
        expect(blurCount, `blur event for ${entry.id}`).toBe(1);
        expect(focusOutCount, `focusout event for ${entry.id}`).toBe(1);
      }
    }
  });

  it('preserves CSSStyleDeclaration semantics (camelCase/kebab, --var, float, !important, shorthand, A->B->A)', async () => {
    const html = `
      <style>
        :root { --hud-accent: rgb(14, 165, 233); }
        body { margin: 0; }
        #box { width: 120px; height: 48px; background-color: var(--hud-accent); margin: 10px; }
        .override { background-color: rgb(22, 163, 74) !important; }
      </style>
      <div id="box" style="margin-left: 18px; opacity: 0.9;">HUD</div>
    `;
    const ui = await mountUi(html, 260, 140);
    const box = required(ui.document.querySelector<HTMLElement>('#box'));
    const computedBg = () => ui.getComputedStyle(box).getPropertyValue('background-color');

    // Initial attribute & camelCase / kebab-case equivalence
    expect(box.style.marginLeft).toBe('18px');
    expect(box.style.getPropertyValue('margin-left')).toBe('18px');
    expect(computedBg()).toBe('rgb(14, 165, 233)');

    // Custom property + float + shorthand/longhand interleaving
    box.style.setProperty('--hud-accent', 'rgb(249, 115, 22)');
    box.style.setProperty('float', 'left');
    box.style.margin = '6px 12px';
    box.style.marginTop = '20px';
    expect(box.style.getPropertyValue('float')).toBe('left');
    expect(box.style.marginTop).toBe('20px');
    expect(box.style.marginLeft).toBe('12px');
    expect(computedBg()).toBe('rgb(249, 115, 22)');

    // !important precedence + removeProperty old-value return
    box.classList.add('override');
    expect(computedBg()).toBe('rgb(22, 163, 74)');
    box.style.setProperty('background-color', 'rgb(239, 68, 68)', 'important');
    expect(box.getAttribute('style')).toContain('!important');
    expect(computedBg()).toBe('rgb(239, 68, 68)');

    const removed = box.style.removeProperty('background-color');
    expect(removed).toContain('239');
    expect(computedBg()).toBe('rgb(22, 163, 74)');

    // Prototype-backed CSSStyleDeclaration contract, item(i) & iterator enumeration, and A -> B -> A roundtrip
    expect(Object.keys(box.style)).toEqual([]);
    expect(typeof box.style.setProperty).toBe('function');
    expect(typeof box.style.getPropertyValue).toBe('function');
    expect(typeof box.style.removeProperty).toBe('function');
    const declaredProps = Array.from({ length: box.style.length }, (_, i) => box.style.item(i));
    expect(declaredProps).toEqual(expect.arrayContaining(['float', 'margin', '--hud-accent']));
    const activeProps = Array.from(box.style as unknown as Iterable<string>);
    expect(activeProps).toEqual(
      expect.arrayContaining(['margin', 'opacity', '--hud-accent', 'float']),
    );
    box.classList.remove('override');
    box.style.cssText = 'margin-left: 18px; opacity: 0.9;';
    expect(box.getAttribute('style')).toContain('margin-left: 18px');
    expect(ui.getComputedStyle(box).getPropertyValue('margin-left')).toBe('18px');
  });

  it('keeps ResizeObserver stable across CSS transform mutations while updating getBoundingClientRect', async () => {
    const html = `
      <style>
        body { margin: 0; }
        #host { width: 200px; height: 100px; overflow: auto; position: relative; }
        #needle { width: 60px; height: 20px; background: #38bdf8; }
      </style>
      <div id="host"><div id="needle">N</div></div>
    `;
    const ui = await mountUi(html, 240, 140);
    const needle = required(ui.document.querySelector<HTMLElement>('#needle'));
    const sizes: [number, number][] = [];
    const ro = new ui.ResizeObserver((entries) => {
      for (const e of entries) {
        sizes.push([e.contentRect.width, e.contentRect.height]);
      }
    });
    ro.observe(needle);
    ui.paint(0);
    expect(sizes).toEqual([[60, 20]]);

    // Pure transform mutations do not alter the element's own border-box/content-box size
    needle.style.transform = 'translate(40px, 24px)';
    ui.paint(16);
    const translatedRect = needle.getBoundingClientRect();
    expect(translatedRect.x).toBeCloseTo(40, 2);
    expect(translatedRect.y).toBeCloseTo(24, 2);
    expect(translatedRect.width).toBeCloseTo(60, 2);
    expect(translatedRect.height).toBeCloseTo(20, 2);
    expect(sizes).toEqual([[60, 20]]);

    // Real width change MUST fire ResizeObserver
    needle.style.width = '92px';
    ui.paint(32);
    expect(sizes).toEqual([
      [60, 20],
      [92, 20],
    ]);
  });

  it('matches clean-slate Golden WASM instances pixel-for-pixel across multi-frame DOM mutation sequences', async () => {
    const initialHtml = `<!DOCTYPE html>
      <html>
      <head>
        <style>
          body { margin: 0; background: #0f172a; font-family: "DejaVu Sans", sans-serif; color: #f8fafc; }
          #panel { width: 240px; padding: 10px; background: #1e293b; border: 2px solid #475569; }
          #panel:has(.alert) { border-color: #ef4444; background: #3b1824; }
          .tag[style*="color"] { background: #0f766e; }
          .lead.on + .next { background: #2563eb; transform: translateX(10px); }
          .lead.on ~ .tail { background: #9333ea; }
          #badge { height: 16px; background: #16a34a; }
          #badge:empty { height: 6px; background: #dc2626; }
          .row { height: 18px; margin-top: 3px; background: #334155; }
          .row[data-active="1"] { background: #0284c7; }
        </style>
      </head>
      <body>
        <div id="panel">
          <div id="t0" class="tag" style="height:18px;">HUD</div>
          <div id="lead" class="lead" style="height:16px;">L</div>
          <div id="next" class="next" style="height:16px;">N</div>
          <div id="tail" class="tail" style="height:16px;">T</div>
          <div id="badge"></div>
          <div id="rows">
            <div id="r1" class="row" data-active="1">A</div>
            <div id="r2" class="row">B</div>
            <div id="r3" class="row">C</div>
          </div>
        </div>
      </body>
      </html>
    `;
    const candidate = await mountUi(initialHtml, 280, 210);

    const steps: ((ui: BlitzUi) => void)[] = [
      () => {},
      (ui) => {
        const t0 = required(ui.document.querySelector<HTMLElement>('#t0'));
        t0.style.color = 'rgb(250, 204, 21)';
        t0.classList.add('alert');
      },
      (ui) => {
        required(ui.document.querySelector<HTMLElement>('#lead')).classList.add('on');
        required(ui.document.querySelector<HTMLElement>('#badge')).textContent = 'LIVE';
      },
      (ui) => {
        required(ui.document.querySelector<HTMLElement>('#r1')).dataset.active = '0';
        required(ui.document.querySelector<HTMLElement>('#r2')).dataset.active = '1';
      },
      (ui) => {
        required(ui.document.querySelector<HTMLElement>('#t0')).classList.remove('alert');
        required(ui.document.querySelector<HTMLElement>('#badge')).textContent = '';
      },
    ];

    const checkProps = ['display', 'background-color', 'border-top-color', 'transform', 'height'];
    const aliveSelectors = [
      '#panel',
      '#t0',
      '#lead',
      '#next',
      '#tail',
      '#badge',
      '#r1',
      '#r2',
      '#r3',
    ];
    for (const [frame, mutate] of steps.entries()) {
      mutate(candidate);
      const candPixels = required(candidate.paint(frame * 16));

      const golden = await mountUi(initialHtml, 280, 210);
      for (let i = 0; i <= frame; i++) {
        required(steps[i])(golden);
      }
      const goldPixels = required(golden.paint(frame * 16));

      assertVisibleDomGeometryAndStyleParity(candidate, golden, aliveSelectors, checkProps);

      const diff = compareUiRaster(candPixels, goldPixels);
      expect(diff.maxError, `frame ${frame} pixel maxError`).toBe(0);
    }
  });
});
