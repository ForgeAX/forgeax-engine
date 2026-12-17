/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlitzDocument } from '../dom.js';
import { UiDomError } from '../dom.js';
import { createBlitzUi, type UiWasmHost } from '../index.js';
import { required } from './fixture.js';

const bytes = await readFile(new URL('../../pkg/ui_blitz_bg.wasm', import.meta.url));
const host: UiWasmHost = {
  readWasm: async () => bytes,
  instantiate: (imports) => WebAssembly.instantiate(bytes, imports as WebAssembly.Imports),
};
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

async function create(html: string, portableCheck = false) {
  const ui = await createBlitzUi({
    wasm: host,
    html,
    width: 640,
    height: 480,
    portableCheck,
    onError: (cause) => {
      throw cause;
    },
  });
  cleanups.push(() => ui.dispose());
  return ui;
}

function realmOf(doc: Document): BlitzDocument {
  return (doc as unknown as { realm: BlitzDocument }).realm;
}

describe('Phase 2 (L1-B): transform layout-epoch decoupling, de-Proxy style, classList cache & focus retirement', () => {
  it('decouples transform/translate/rotate/scale from layoutMutationEpoch and ResizeObserver while keeping getBoundingClientRect and scrollWidth/scrollHeight exact', async () => {
    const ui = await create(`
      <style>
        html, body { margin: 0; padding: 0; }
        #scroller {
          position: absolute;
          left: 0;
          top: 0;
          width: 100px;
          height: 80px;
          overflow: auto;
        }
        #box {
          width: 60px;
          height: 40px;
          transform-origin: 0 0;
        }
        #child {
          width: 20px;
          height: 10px;
        }
      </style>
      <div id="scroller">
        <div id="box"><div id="child"></div></div>
      </div>
    `);
    const dom = realmOf(ui.document);
    const scroller = required(ui.document.getElementById('scroller')) as HTMLElement;
    const box = required(ui.document.getElementById('box')) as HTMLElement;
    const child = required(ui.document.getElementById('child')) as HTMLElement;

    let resizeCallbackCount = 0;
    const ro = new ui.ResizeObserver(() => {
      resizeCallbackCount++;
    });
    ro.observe(box);
    ro.observe(scroller);

    // Initial paint delivers initial ResizeObserver measurement once.
    ui.paint(16);
    expect(resizeCallbackCount).toBe(1);

    const lvSpy = vi.spyOn(dom.core, 'layout_version');
    const resizeBoxSpy = vi.spyOn(dom.core, 'resize_box_metrics');

    // Warm geometry & scroll caches before mutating transform.
    const initialRect = box.getBoundingClientRect();
    expect([initialRect.x, initialRect.y, initialRect.width, initialRect.height]).toEqual([
      0, 0, 60, 40,
    ]);
    expect(scroller.scrollWidth).toBe(100);
    expect(scroller.scrollHeight).toBe(80);

    const startLayoutEpoch = dom.layoutMutationEpoch;

    // High-frequency transform mutations must NOT advance layoutMutationEpoch or trigger ResizeObserver.
    for (let i = 1; i <= 50; i++) {
      box.style.transform = `translate(${i * 3}px, ${i * 2}px)`;
      ui.paint(16 + i * 16);
    }
    box.style.translate = '10px 5px';
    box.style.scale = '2 2';
    box.style.rotate = '0deg';
    ui.paint(1000);

    expect(dom.layoutMutationEpoch).toBe(startLayoutEpoch);
    expect(resizeCallbackCount).toBe(1);
    expect(lvSpy).toHaveBeenCalledTimes(0);
    expect(resizeBoxSpy).toHaveBeenCalledTimes(0);

    // getBoundingClientRect() on both transformed box and its descendant reflects latest transform immediately.
    box.style.translate = '';
    box.style.scale = '';
    box.style.rotate = '';
    box.style.transform = 'translate(150px, 120px) scale(2)';
    const transformedRect = box.getBoundingClientRect();
    expect(transformedRect.x).toBeCloseTo(150, 3);
    expect(transformedRect.y).toBeCloseTo(120, 3);
    expect(transformedRect.width).toBeCloseTo(120, 3);
    expect(transformedRect.height).toBeCloseTo(80, 3);

    const childRect = child.getBoundingClientRect();
    expect(childRect.x).toBeCloseTo(150, 3);
    expect(childRect.y).toBeCloseTo(120, 3);
    expect(childRect.width).toBeCloseTo(40, 3);
    expect(childRect.height).toBeCloseTo(20, 3);

    // Scrollable parent's scrollWidth / scrollHeight reflects post-transform overflow per CSSOM View spec.
    expect(scroller.scrollWidth).toBe(270);
    expect(scroller.scrollHeight).toBe(200);

    // Resetting transform restores original scrollable overflow without triggering ResizeObserver.
    box.style.transform = 'none';
    expect(scroller.scrollWidth).toBe(100);
    expect(scroller.scrollHeight).toBe(80);
    ui.paint(1032);
    expect(resizeCallbackCount).toBe(1);
    expect(dom.layoutMutationEpoch).toBe(startLayoutEpoch);
    ro.disconnect();
  });

  it('replaces ES6 Proxy on element.style with prototype named accessors while preserving full CSSStyleDeclaration semantics', async () => {
    const ui = await create(`
      <style>
        #card { color: rgb(10, 20, 30); --theme-gap: 4px; }
      </style>
      <div id="card"></div>
    `);
    const card = required(ui.document.getElementById('card')) as HTMLElement;
    const style = card.style;
    expect(card.style).toBe(style);

    // Prototype must define direct named getter/setter descriptors for hot CSS properties (no Proxy trap).
    const proto = Object.getPrototypeOf(style);
    const transformDesc = Object.getOwnPropertyDescriptor(proto, 'transform');
    const bgColorDesc = Object.getOwnPropertyDescriptor(proto, 'backgroundColor');
    expect(typeof transformDesc?.get).toBe('function');
    expect(typeof transformDesc?.set).toBe('function');
    expect(typeof bgColorDesc?.get).toBe('function');
    expect(typeof bgColorDesc?.set).toBe('function');

    // CamelCase <-> hyphenated bidirectional sync.
    style.backgroundColor = 'rgb(255, 0, 128)';
    expect(style.backgroundColor).toBe('rgb(255, 0, 128)');
    expect((style as unknown as Record<string, string>)['background-color']).toBe(
      'rgb(255, 0, 128)',
    );
    expect(style.getPropertyValue('background-color')).toBe('rgb(255, 0, 128)');

    (style as unknown as Record<string, string>)['border-top-width'] = '6px';
    expect(style.borderTopWidth).toBe('6px');
    expect(style.getPropertyValue('border-top-width')).toBe('6px');

    // cssFloat <-> float sync.
    style.cssFloat = 'right';
    expect(style.cssFloat).toBe('right');
    expect(style.getPropertyValue('float')).toBe('right');

    // CSS custom properties (--custom-prop), including case sensitivity.
    style.setProperty('--custom-prop', '42px');
    style.setProperty('--CustomProp', '10px');
    style.setProperty('--customprop', '20px');
    expect(style.getPropertyValue('--custom-prop')).toBe('42px');
    expect(style.getPropertyValue('--CustomProp')).toBe('10px');
    expect(style.getPropertyValue('--customprop')).toBe('20px');
    expect(style.removeProperty('--CustomProp')).toBe('10px');
    expect(style.getPropertyValue('--CustomProp')).toBe('');
    expect(style.getPropertyValue('--customprop')).toBe('20px');

    // !important set, priority query, and normal-priority override.
    style.setProperty('color', 'rgb(200, 10, 10)', 'important');
    expect(style.getPropertyPriority('color')).toBe('important');
    expect(style.color).toBe('rgb(200, 10, 10)');
    // Invalid value must not erase existing !important declaration.
    style.color = 'not-a-valid-color';
    expect(style.color).toBe('rgb(200, 10, 10)');
    expect(style.getPropertyPriority('color')).toBe('important');
    // Valid normal-priority assignment must override existing !important declaration per CSSOM.
    style.color = 'rgb(0, 128, 255)';
    expect(style.color).toBe('rgb(0, 128, 255)');
    expect(style.getPropertyPriority('color')).toBe('');

    // Shorthand <-> longhand interleaving must not falsely hit stale styleCache.
    style.margin = '10px';
    style.marginTop = '24px';
    expect(style.marginTop).toBe('24px');
    style.margin = '10px';
    expect(style.marginTop).toBe('10px');

    // Partial longhand cleared by shorthand removeProperty.
    style.cssText = '';
    style.paddingLeft = '12px';
    expect(style.removeProperty('padding')).toBe('');
    expect(style.paddingLeft).toBe('');

    // cssText batch overwrite + removeProperty old value + Object.keys / for..of / item / length.
    style.cssText = 'width: 80px; opacity: 0.5; --hud-scale: 2;';
    expect(style.width).toBe('80px');
    expect(style.opacity).toBe('0.5');
    expect(style.backgroundColor).toBe('');
    expect(style.getPropertyValue('--hud-scale')).toBe('2');

    expect(Object.keys(style)).toEqual([]);
    const iterProps = [...style];
    expect(iterProps).toEqual(['width', 'opacity', '--hud-scale']);
    expect(style.length).toBe(3);
    expect(style.item(0)).toBe('width');
    expect(style.item(1)).toBe('opacity');
    expect(style.item(2)).toBe('--hud-scale');
    expect(style.item(3)).toBe('');
    expect(style[0]).toBe('width');

    expect(style.removeProperty('opacity')).toBe('0.5');
    expect(style.removeProperty('opacity')).toBe('');
    expect([...style]).toEqual(['width', '--hud-scale']);
  });

  it('caches classList tokens without repeated regex/Set allocations and skips no-op core writes', async () => {
    const ui = await create('<div id="hud" class="  alpha   beta  alpha "></div>');
    const dom = realmOf(ui.document);
    const hud = required(ui.document.getElementById('hud')) as HTMLElement;
    const setAttrSpy = vi.spyOn(dom.core, 'set_attribute');

    expect(hud.classList.length).toBe(2);
    expect([...hud.classList]).toEqual(['alpha', 'beta']);
    expect(hud.classList.item(0)).toBe('alpha');
    expect(hud.classList.item(1)).toBe('beta');
    expect(hud.classList.item(2)).toBeNull();
    expect(hud.classList[0]).toBe('alpha');
    expect(hud.classList.contains('alpha')).toBe(true);
    expect(hud.classList.contains('missing')).toBe(false);
    expect(hud.classList.contains('')).toBe(false);

    // No-op add / remove / toggle must execute 0 core set_attribute calls.
    hud.classList.add('alpha', 'beta');
    hud.classList.remove('gamma');
    expect(hud.classList.toggle('alpha', true)).toBe(true);
    expect(hud.classList.toggle('gamma', false)).toBe(false);
    expect(setAttrSpy).toHaveBeenCalledTimes(0);

    // Actual mutations update attribute, selector caches, and token list consistently.
    hud.classList.add('gamma', 'beta');
    expect(hud.className).toBe('alpha beta gamma');
    expect(setAttrSpy).toHaveBeenCalledTimes(1);

    expect(hud.classList.toggle('beta')).toBe(false);
    expect(hud.className).toBe('alpha gamma');
    expect(hud.classList.replace('gamma', 'delta')).toBe(true);
    expect(hud.className).toBe('alpha delta');
    expect(hud.classList.replace('nonexistent', 'omega')).toBe(false);

    // External setAttribute / removeAttribute stays synchronized with classList cache.
    hud.setAttribute('class', 'one two');
    expect([...hud.classList]).toEqual(['one', 'two']);
    hud.removeAttribute('class');
    expect(hud.classList.length).toBe(0);

    expect(() => hud.classList.add('')).toThrow(UiDomError);
    expect(() => hud.classList.add('bad token')).toThrow(UiDomError);
  });

  it('retires focus synchronously across all focus-loss paths and avoids focus FFI flushes on unrelated HUD mutations', async () => {
    const ui = await create(`
      <style>
        .css-hidden { display: none; }
      </style>
      <div id="hud"><span id="fps">60</span></div>
      <div id="stage"></div>
    `);
    const dom = realmOf(ui.document);
    const stage = required(ui.document.getElementById('stage')) as HTMLElement;
    const fps = required(ui.document.getElementById('fps')) as HTMLElement;

    const cases: Array<{
      name: string;
      mutate: (wrap: HTMLElement, field: HTMLInputElement) => void;
    }> = [
      { name: 'self display:none', mutate: (_w, f) => (f.style.display = 'none') },
      { name: 'self visibility:hidden', mutate: (_w, f) => (f.style.visibility = 'hidden') },
      { name: 'self hidden=true', mutate: (_w, f) => (f.hidden = true) },
      { name: 'self disabled=true', mutate: (_w, f) => (f.disabled = true) },
      { name: 'self inert=true', mutate: (_w, f) => (f.inert = true) },
      { name: 'self remove()', mutate: (_w, f) => f.remove() },
      { name: 'ancestor display:none', mutate: (w) => (w.style.display = 'none') },
      { name: 'ancestor visibility:hidden', mutate: (w) => (w.style.visibility = 'hidden') },
      { name: 'ancestor hidden=true', mutate: (w) => (w.hidden = true) },
      { name: 'ancestor inert=true', mutate: (w) => (w.inert = true) },
      { name: 'ancestor class display:none', mutate: (w) => w.classList.add('css-hidden') },
      { name: 'ancestor remove()', mutate: (w) => w.remove() },
    ];

    for (const { name, mutate } of cases) {
      stage.innerHTML = '<div id="wrap"><input id="field" value="abc"></div>';
      const wrap = required(ui.document.getElementById('wrap')) as HTMLElement;
      const field = required(ui.document.getElementById('field')) as HTMLInputElement;
      field.focus();
      expect(ui.document.activeElement, `${name} before`).toBe(field);

      const events: string[] = [];
      field.addEventListener('blur', () => events.push('blur'));
      field.addEventListener('focusout', () => events.push('focusout'));

      mutate(wrap, field);

      expect(ui.document.activeElement, `${name} activeElement`).toBe(ui.document.body);
      expect(events, `${name} events`).toEqual(['blur', 'focusout']);
    }

    // Unrelated HUD mutations while an input IS focused must NOT query core.focused or core.can_focus.
    stage.innerHTML = '<div id="wrap"><input id="field" value="abc"></div>';
    const field = required(ui.document.getElementById('field')) as HTMLInputElement;
    field.focus();

    const focusedSpy = vi.spyOn(dom.core, 'focused');
    const canFocusSpy = vi.spyOn(dom.core, 'can_focus');
    focusedSpy.mockClear();
    canFocusSpy.mockClear();

    fps.textContent = '59';
    fps.style.transform = 'translateX(12px)';
    fps.style.display = 'none';
    fps.style.display = 'inline';
    fps.classList.toggle('active');
    fps.setAttribute('data-tick', '1');

    expect(ui.document.activeElement).toBe(field);
    expect(focusedSpy).toHaveBeenCalledTimes(0);
    expect(canFocusSpy).toHaveBeenCalledTimes(0);
  });
});
