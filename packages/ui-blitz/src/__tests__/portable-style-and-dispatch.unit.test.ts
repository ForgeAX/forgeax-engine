/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { parseCssAuthoring } from '@forgeax/engine-ui/authoring';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlitzDocument } from '../dom.js';
import { UiDomError, UiEvent } from '../dom.js';
import { needsLowerCase } from '../dom-style-classlist.js';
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

async function create(html: string, portableCheck = true) {
  const errors: unknown[] = [];
  const ui = await createBlitzUi({
    wasm: host,
    html,
    width: 640,
    height: 480,
    portableCheck,
    onError: (cause) => errors.push(cause),
  });
  cleanups.push(() => ui.dispose());
  return { ui, errors };
}

function realmOf(doc: Document): BlitzDocument {
  return (doc as unknown as { realm: BlitzDocument }).realm;
}

describe('shared portable CSS checker, important flag clearing, rect and dispatch', () => {
  it('matches full parseCssAuthoring diagnostics, categories, and URL references across valid and invalid declarations', () => {
    const valid = [
      'opacity: 0.75',
      'left: 42.5%',
      'top: -10px',
      'width: 120px',
      'color: #fff',
      'background-color: rgba(10, 20, 30, 0.5)',
      'transform: translate(12px, -4.5px)',
      'transform: translate(-50%, -50%) scale(1.25) rotate(-15deg)',
      'transform: translate3d(1px, 2px, 0) scale3d(1.5, 0.5, 1)',
      'display: flex',
      'touch-action: pan-x pan-y',
    ];
    for (const decl of valid) {
      const result = parseCssAuthoring(decl, '<test>', {
        portableOnly: true,
        context: 'declaration',
      });
      expect(result.category, decl).toBe('native');
      expect(result.diagnostics, decl).toEqual([]);
    }

    const invalid: ReadonlyArray<readonly [string, string]> = [
      ['width: red', 'css-invalid-value'],
      ['width: -10px', 'css-invalid-value'],
      ['transform: translate(10px', 'css-syntax-error'],
      ['transform: rotateY(40deg)', 'unsupported-css-value'],
      ['transform: translate3d(1px, 2px, 5px)', 'unsupported-css-value'],
      ['transform-origin: 1px 2px 3px', 'unsupported-css-value'],
      ['display: contents', 'unsupported-css-value'],
      ['position: sticky', 'unsupported-css-value'],
      ['touch-action: pinch-zoom', 'unsupported-css-value'],
      ['opacity: 0.5; color: red', 'css-syntax-error'],
      ['opacity: 0.5 !banana', 'css-invalid-priority'],
      ['--bad: {unclosed', 'css-syntax-error'],
      ['width: var(width)', 'css-invalid-value'],
    ];
    for (const [decl, expectedCode] of invalid) {
      const result = parseCssAuthoring(decl, '<test>', {
        portableOnly: true,
        context: 'declaration',
      });
      const hit = result.diagnostics.find((d) => d.code === expectedCode);
      expect(hit, decl).toBeDefined();
      expect(hit?.sourceRange.line, decl).toBe(1);
    }

    // URL references and browserExtensions category remain exact.
    const urlDecl = parseCssAuthoring('background-image: url("icon.png")', '<test>', {
      portableOnly: true,
      context: 'declaration',
    });
    expect(urlDecl.references).toEqual([expect.objectContaining({ value: 'icon.png' })]);

    const extDecl = parseCssAuthoring('opacity: 0.5', '<test>', {
      portableOnly: true,
      context: 'declaration',
      browserExtensions: ['css'],
    });
    expect(extDecl.category).toBe('runtime-bound');

    // Non-ASCII strings always take full toLowerCase() folding parity.
    expect(needsLowerCase('inert')).toBe(false);
    expect(needsLowerCase('data-ui-part')).toBe(false);
    expect(needsLowerCase('Style')).toBe(true);
    expect(needsLowerCase('\u0130')).toBe(true);
    expect(needsLowerCase('data-\u00E9')).toBe(true);
  });

  it('clears mayHaveImportantStyle only when style has no "!", preserves commented !important, and runs toString() once', async () => {
    const { ui } = await create(
      '<div id="plain" style="opacity: 0.5;"></div>' +
        '<div id="imp" style="color: rgb(255, 0, 0) !important; opacity: 0.5;"></div>' +
        '<div id="commented" style="color: rgb(255, 0, 0) !important /* note */;"></div>',
    );
    const dom = realmOf(ui.document);
    const plain = required(ui.document.getElementById('plain')) as HTMLElement;
    const imp = required(ui.document.getElementById('imp')) as HTMLElement;
    const commented = required(ui.document.getElementById('commented')) as HTMLElement;
    const attrSpy = vi.spyOn(dom.core, 'attribute');

    plain.style.opacity = '0.6';
    const afterFirstPlain = attrSpy.mock.calls.length;
    expect(afterFirstPlain).toBeGreaterThanOrEqual(1);
    plain.style.opacity = '0.7';
    plain.style.opacity = '0.8';
    expect(attrSpy).toHaveBeenCalledTimes(afterFirstPlain);
    expect(plain.style.opacity).toBe('0.8');

    // Invalid normal write preserves !important on #imp; valid normal write overrides it.
    expect(() => {
      imp.style.color = 'not-a-color';
    }).toThrow(UiDomError);
    expect(imp.style.color).toBe('rgb(255, 0, 0)');
    expect(imp.style.getPropertyPriority('color')).toBe('important');
    imp.style.color = 'rgb(0, 128, 255)';
    expect(imp.style.color).toBe('rgb(0, 128, 255)');
    expect(imp.style.getPropertyPriority('color')).toBe('');

    // Trailing comment after !important must never falsely disarm mayHaveImportantStyle.
    expect((commented as unknown as { mayHaveImportantStyle: boolean }).mayHaveImportantStyle).toBe(
      true,
    );
    commented.style.opacity = '0.4';
    expect((commented as unknown as { mayHaveImportantStyle: boolean }).mayHaveImportantStyle).toBe(
      true,
    );

    // Side-effectful toString() on priority/name/value runs strictly once.
    let priorityCalls = 0;
    const priorityObj = {
      toString() {
        priorityCalls++;
        return 'IMPORTANT';
      },
    };
    imp.style.setProperty('opacity', '0.2', priorityObj as unknown as string);
    expect(priorityCalls).toBe(1);
    expect(imp.style.getPropertyPriority('opacity')).toBe('important');
    imp.style.opacity = '0.9';
    expect(imp.style.opacity).toBe('0.9');
    expect(imp.style.getPropertyPriority('opacity')).toBe('');

    let attrNameCalls = 0;
    const attrNameObj = {
      toString() {
        attrNameCalls++;
        return 'data-Side';
      },
    };
    plain.setAttribute(attrNameObj as unknown as string, 'ok');
    expect(attrNameCalls).toBe(1);
    expect(plain.getAttribute('data-side')).toBe('ok');

    // setAttribute with !important re-arms protection cleanly.
    plain.setAttribute('style', 'opacity: 0.3 !important;');
    expect(plain.style.getPropertyPriority('opacity')).toBe('important');
    plain.style.opacity = '0.4';
    expect(plain.style.opacity).toBe('0.4');
    expect(plain.style.getPropertyPriority('opacity')).toBe('');
  });

  it('preserves getBoundingClientRect isolation, toJSON output, and live transform updates', async () => {
    const { ui } = await create(
      '<div id="box" style="position:absolute;left:10px;top:20px;width:30px;height:40px;"></div>',
    );
    const box = required(ui.document.getElementById('box')) as HTMLElement;
    const r1 = box.getBoundingClientRect();
    expect(r1.toJSON()).toEqual({ x: 10, y: 20, width: 30, height: 40 });
    expect(r1.right).toBe(40);
    expect(r1.bottom).toBe(60);
    (r1 as { x: number }).x = 999;
    expect(box.getBoundingClientRect().x).toBe(10);
    box.style.transform = 'translate(5px, 6px)';
    const r3 = box.getBoundingClientRect();
    expect(r3.x).toBe(15);
    expect(r3.y).toBe(26);
    expect(r3.toJSON()).toEqual({ x: 15, y: 26, width: 30, height: 40 });
  });

  it('preserves nested shadow dispatch, retargeting, held event.path, once isolation, reparent root nulling, inert cancellation, multi-touch and disposal', async () => {
    const { ui, errors } = await create(
      '<div id="outer"><div id="host"></div><div id="sibling"></div></div>',
    );
    const doc = ui.document;
    const outer = required(doc.getElementById('outer'));
    const hostEl = required(doc.getElementById('host'));
    const sibling = required(doc.getElementById('sibling'));
    const shadow = hostEl.attachShadow({ mode: 'open' });
    const inner = doc.createElement('div');
    const leaf = doc.createElement('div');
    inner.appendChild(leaf);
    shadow.appendChild(inner);

    const log: string[] = [];
    let heldPath: unknown[] | undefined;
    outer.addEventListener(
      'ping',
      (e) => {
        heldPath = (e as unknown as { path: unknown[] }).path;
        log.push(`outer-cap:${e.eventPhase}:${e.target === hostEl}:${e.currentTarget === outer}`);
      },
      true,
    );
    hostEl.addEventListener(
      'ping',
      (e) => log.push(`host-cap:${e.eventPhase}:${e.target === hostEl}`),
      true,
    );
    shadow.addEventListener(
      'ping',
      (e) => log.push(`shadow-cap:${e.eventPhase}:${e.target === leaf}`),
      true,
    );
    leaf.addEventListener(
      'ping',
      (e) => log.push(`leaf-at:${e.eventPhase}:${e.target === leaf}`),
      false,
    );
    shadow.addEventListener(
      'ping',
      (e) => log.push(`shadow-bub:${e.eventPhase}:${e.target === leaf}`),
      false,
    );
    hostEl.addEventListener(
      'ping',
      (e) => log.push(`host-bub:${e.eventPhase}:${e.target === hostEl}`),
      false,
    );
    outer.addEventListener(
      'ping',
      (e) =>
        log.push(`outer-bub:${e.eventPhase}:${e.target === hostEl}:${e.currentTarget === outer}`),
      false,
    );

    const ev = new UiEvent('ping', { bubbles: true, cancelable: true, composed: true });
    leaf.dispatchEvent(ev as unknown as Event);
    expect(log).toEqual([
      'outer-cap:1:true:true',
      'host-cap:2:true',
      'shadow-cap:1:true',
      'leaf-at:2:true',
      'shadow-bub:3:true',
      'host-bub:2:true',
      'outer-bub:3:true:true',
    ]);
    expect(ev.target).toBe(hostEl);
    expect(ev.composedPath()).toEqual([]);
    expect(heldPath?.length).toBeGreaterThan(0);

    const innerOnly = new UiEvent('ping', { bubbles: true, cancelable: true, composed: false });
    log.length = 0;
    leaf.dispatchEvent(innerOnly as unknown as Event);
    expect(log).toEqual(['shadow-cap:1:true', 'leaf-at:2:true', 'shadow-bub:3:true']);
    expect(innerOnly.target).toBeNull();
    expect(innerOnly.path).not.toBe(ev.path);
    innerOnly.path.splice(0);
    expect(ev.composedPath()).toEqual([]);

    let onceCount = 0;
    let lateCount = 0;
    sibling.addEventListener(
      'single',
      () => {
        onceCount++;
        sibling.addEventListener('single', () => {
          lateCount++;
        });
      },
      { once: true },
    );
    sibling.dispatchEvent(new UiEvent('single') as unknown as Event);
    expect(onceCount).toBe(1);
    expect(lateCount).toBe(0);
    sibling.dispatchEvent(new UiEvent('single') as unknown as Event);
    expect(lateCount).toBe(1);

    let outerRelated: unknown;
    outer.addEventListener('rel', (e) => {
      outerRelated = (e as unknown as { relatedTarget?: unknown }).relatedTarget;
    });
    sibling.dispatchEvent(
      new UiEvent('rel', {
        bubbles: true,
        composed: true,
        relatedTarget: leaf as unknown as never,
      }) as unknown as Event,
    );
    expect(outerRelated).toBe(hostEl);

    const mover = doc.createElement('div');
    outer.appendChild(mover);
    const moveEv = new UiEvent('mv', { bubbles: true, composed: true });
    mover.addEventListener('mv', () => {
      shadow.appendChild(mover);
    });
    mover.dispatchEvent(moveEv as unknown as Event);
    expect(moveEv.target).toBeNull();

    const pad1 = doc.createElement('div');
    const pad2 = doc.createElement('div');
    pad1.style.cssText =
      'position:absolute;left:0px;top:0px;width:100px;height:100px;touch-action:none;';
    pad2.style.cssText =
      'position:absolute;left:200px;top:0px;width:100px;height:100px;touch-action:none;';
    doc.body.appendChild(pad1);
    doc.body.appendChild(pad2);
    ui.paint(0);
    const moves1: unknown[] = [];
    const moves2: unknown[] = [];
    pad1.addEventListener('pointermove', (e) => {
      const pe = e as unknown as PointerEvent;
      moves1.push([pe.pointerId, pe.clientX, pe.clientY, pe.isPrimary, pe.buttons, pe.pressure]);
    });
    pad2.addEventListener('pointermove', (e) => {
      const pe = e as unknown as PointerEvent;
      moves2.push([pe.pointerId, pe.clientX, pe.clientY, pe.isPrimary, pe.buttons, pe.pressure]);
    });
    expect(
      ui.input.pointer({ phase: 'down', pointerId: 10, x: 50, y: 50, pointerType: 'touch' }),
    ).toBe(true);
    expect(
      ui.input.pointer({ phase: 'down', pointerId: 20, x: 250, y: 50, pointerType: 'touch' }),
    ).toBe(true);
    ui.input.pointer({
      phase: 'move',
      pointerId: 10,
      x: 60,
      y: 55,
      pointerType: 'touch',
      pressure: 0.7,
    });
    ui.input.pointer({
      phase: 'move',
      pointerId: 20,
      x: 260,
      y: 65,
      pointerType: 'touch',
      pressure: 0.3,
    });
    expect(moves1).toEqual([[10, 60, 55, true, 1, 0.7]]);
    expect(moves2).toEqual([[20, 260, 65, false, 1, 0.3]]);

    pad1.inert = true;
    ui.input.pointer({ phase: 'move', pointerId: 10, x: 70, y: 55, pointerType: 'touch' });
    ui.input.pointer({ phase: 'move', pointerId: 20, x: 270, y: 65, pointerType: 'touch' });
    expect(moves1).toHaveLength(1);
    expect(moves2).toHaveLength(2);

    let afterDisposeRan = false;
    pad2.addEventListener('kill', () => ui.dispose());
    pad2.addEventListener('kill', () => {
      afterDisposeRan = true;
    });
    pad2.dispatchEvent(new UiEvent('kill', { bubbles: true }) as unknown as Event);
    expect(afterDisposeRan).toBe(false);
    expect(errors).toEqual([]);

    // Inlined read guards on hot DOM accessors still surface UiDomError after disposal.
    const domAfter = realmOf(doc);
    domAfter.bumpLayoutMutationEpoch();
    expect(() => domAfter.activeModal()).toThrow(UiDomError);
    expect(() => domAfter.wrap(999999n)).toThrow(UiDomError);
    expect(() => pad2.getAttribute('data-uncached-after-dispose')).toThrow(UiDomError);
    expect(() => pad2.parentNode).toThrow(UiDomError);
  });
});
