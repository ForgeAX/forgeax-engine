/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlitzDocument } from '../dom.js';
import { UiDomError, UiEvent } from '../dom.js';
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
    width: 320,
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

describe('UiEvent, nested shadow retargeting, UiDomRect, textContent and pointer guards', () => {
  it('preserves UiEvent default-parameter reflection, own enumerable path, iterator composedPath, null init error, and event reuse', () => {
    expect(UiEvent.length).toBe(1);
    const ev1 = new UiEvent('tick');
    const ev2 = new UiEvent('tick');
    expect(ev1.bubbles).toBe(false);
    expect(ev1.cancelable).toBe(false);
    expect(ev1.composed).toBe(false);
    expect(ev1.timeStamp).toBe(0);
    expect(Object.hasOwn(ev1, 'path')).toBe(true);
    expect(Object.keys(ev1)).toContain('path');
    expect(Object.keys(ev1)).not.toContain('pathSlot');
    const spread = { ...ev1 } as Record<string, unknown>;
    expect(spread.path).toEqual([]);
    expect('pathSlot' in spread).toBe(false);
    const desc = Object.getOwnPropertyDescriptor(ev1, 'path');
    expect(desc?.enumerable).toBe(true);
    expect(desc?.writable).toBe(true);
    expect(ev1.composedPath()).toEqual([]);
    const p1 = ev1.path;
    const p2 = ev2.path;
    expect(p1).toEqual([]);
    expect(p1).not.toBe(p2);
    p1.push(ev1 as unknown as never);
    expect(ev2.path).toEqual([]);

    // composedPath() retains spread/iterator protocol on event.path.
    const customMarker = { id: 'marker' } as unknown as never;
    const customPath = Object.assign([] as unknown[], {
      *[Symbol.iterator]() {
        yield customMarker;
      },
    });
    ev1.path = customPath as unknown as typeof ev1.path;
    expect(ev1.composedPath()).toEqual([customMarker]);

    // Passing null throws TypeError matching the original init = {} default.
    expect(() => new UiEvent('tick', null as unknown as EventInit)).toThrow(TypeError);
  });

  it('retargets correctly across zero, one, and two nested open shadow roots', async () => {
    const { ui, errors } = await create('<div id="outer"><div id="plain"></div></div>');
    const doc = ui.document;
    const outer = required(doc.getElementById('outer'));
    const plain = required(doc.getElementById('plain'));

    // Zero shadow boundary (non-bubbling fires only at target).
    const zeroLog: string[] = [];
    outer.addEventListener('z', () => zeroLog.push('outer-bub'));
    plain.addEventListener('z', (e) => zeroLog.push(`plain:${e.eventPhase}:${e.target === plain}`));
    plain.dispatchEvent(new UiEvent('z') as unknown as Event);
    expect(zeroLog).toEqual(['plain:2:true']);

    // Two nested shadow roots (exercises backfillTwoTargets fallback).
    const s1 = outer.attachShadow({ mode: 'open' });
    const inner = doc.createElement('div');
    s1.appendChild(inner);
    const s2 = inner.attachShadow({ mode: 'open' });
    const leaf = doc.createElement('span');
    s2.appendChild(leaf);

    const log: string[] = [];
    doc.addEventListener(
      'deep',
      (e) => log.push(`doc-cap:${e.eventPhase}:${e.target === outer}`),
      true,
    );
    outer.addEventListener(
      'deep',
      (e) => log.push(`outer-cap:${e.eventPhase}:${e.target === outer}`),
      true,
    );
    s1.addEventListener(
      'deep',
      (e) => log.push(`s1-cap:${e.eventPhase}:${e.target === inner}`),
      true,
    );
    inner.addEventListener(
      'deep',
      (e) => log.push(`inner-cap:${e.eventPhase}:${e.target === inner}`),
      true,
    );
    s2.addEventListener(
      'deep',
      (e) => log.push(`s2-cap:${e.eventPhase}:${e.target === leaf}`),
      true,
    );
    leaf.addEventListener(
      'deep',
      (e) => log.push(`leaf:${e.eventPhase}:${e.target === leaf}`),
      false,
    );
    s2.addEventListener(
      'deep',
      (e) => log.push(`s2-bub:${e.eventPhase}:${e.target === leaf}`),
      false,
    );
    inner.addEventListener(
      'deep',
      (e) => log.push(`inner-bub:${e.eventPhase}:${e.target === inner}`),
      false,
    );
    s1.addEventListener(
      'deep',
      (e) => log.push(`s1-bub:${e.eventPhase}:${e.target === inner}`),
      false,
    );
    outer.addEventListener(
      'deep',
      (e) => log.push(`outer-bub:${e.eventPhase}:${e.target === outer}`),
      false,
    );
    doc.addEventListener(
      'deep',
      (e) => log.push(`doc-bub:${e.eventPhase}:${e.target === outer}`),
      false,
    );

    const ev = new UiEvent('deep', { bubbles: true, composed: true });
    leaf.dispatchEvent(ev as unknown as Event);
    expect(log).toEqual([
      'doc-cap:1:true',
      'outer-cap:2:true',
      's1-cap:1:true',
      'inner-cap:2:true',
      's2-cap:1:true',
      'leaf:2:true',
      's2-bub:3:true',
      'inner-bub:2:true',
      's1-bub:3:true',
      'outer-bub:2:true',
      'doc-bub:3:true',
    ]);
    expect(ev.target).toBe(outer);
    expect(ev.composedPath()).toEqual([]);

    // Non-bubbling composed event still invokes at-target listeners on inner and outer hosts.
    log.length = 0;
    const reusable = new UiEvent('deep', { bubbles: false, composed: true });
    leaf.dispatchEvent(reusable as unknown as Event);
    expect(log).toEqual([
      'doc-cap:1:true',
      'outer-cap:2:true',
      's1-cap:1:true',
      'inner-cap:2:true',
      's2-cap:1:true',
      'leaf:2:true',
      'inner-bub:2:true',
      'outer-bub:2:true',
    ]);
    const pathAfterFirst = reusable.path;
    // Re-dispatching the same UiEvent instance must produce consistent phases and a fresh empty path.
    log.length = 0;
    leaf.dispatchEvent(reusable as unknown as Event);
    expect(log).toEqual([
      'doc-cap:1:true',
      'outer-cap:2:true',
      's1-cap:1:true',
      'inner-cap:2:true',
      's2-cap:1:true',
      'leaf:2:true',
      'inner-bub:2:true',
      'outer-bub:2:true',
    ]);
    expect(reusable.target).toBe(outer);
    expect(reusable.currentTarget).toBeNull();
    expect(reusable.eventPhase).toBe(0);
    expect(reusable.path).toEqual([]);
    expect(reusable.path).not.toBe(pathAfterFirst);
    expect(errors).toEqual([]);
  });

  it('returns an independent plain writable DOMRect snapshot with frozen initial edges', async () => {
    const { ui } = await create(
      '<div id="box" style="position:absolute;left:12px;top:18px;width:40px;height:25px;"></div>',
    );
    const box = required(ui.document.getElementById('box')) as HTMLElement;
    const r1 = box.getBoundingClientRect();
    expect(r1.left).toBe(12);
    expect(r1.top).toBe(18);
    expect(r1.right).toBe(52);
    expect(r1.bottom).toBe(43);
    expect(r1.toJSON()).toEqual({ x: 12, y: 18, width: 40, height: 25 });
    expect(Object.keys(r1).sort()).toEqual([
      'bottom',
      'height',
      'left',
      'right',
      'toJSON',
      'top',
      'width',
      'x',
      'y',
    ]);
    const spread = { ...r1 };
    expect(spread).toMatchObject({
      x: 12,
      y: 18,
      width: 40,
      height: 25,
      top: 18,
      left: 12,
      right: 52,
      bottom: 43,
    });
    expect(typeof spread.toJSON).toBe('function');
    // Plain snapshot fields stay frozen at the initial measurement when x/width are mutated.
    (r1 as { x: number }).x = 100;
    (r1 as { width: number }).width = 10;
    expect(r1.left).toBe(12);
    expect(r1.top).toBe(18);
    expect(r1.right).toBe(52);
    expect(r1.bottom).toBe(43);
    (r1 as { left: number }).left = 999;
    expect(r1.left).toBe(999);
    const r2 = box.getBoundingClientRect();
    expect(r2.toJSON()).toEqual({ x: 12, y: 18, width: 40, height: 25 });
    expect(r2.left).toBe(12);
    expect(r2.right).toBe(52);
  });

  it('validates pointer coordinates, avoids spurious pointercancel, and preserves textContent portable checks and dispose error', async () => {
    const { ui, errors } = await create(
      '<style id="s">.ok { color: red; }</style>' +
        '<div id="box" style="position:absolute;left:0px;top:0px;width:120px;height:120px;touch-action:pan-y;">' +
        '<span id="hud">0</span></div>',
    );
    const doc = ui.document;
    const dom = realmOf(doc);
    const box = required(doc.getElementById('box'));
    const hud = required(doc.getElementById('hud'));
    const styleEl = required(doc.getElementById('s'));
    const styleText = required(styleEl.firstChild);

    expect(() => ui.input.pointer({ phase: 'down', pointerId: 1, x: Number.NaN, y: 10 })).toThrow(
      TypeError,
    );
    expect(() =>
      ui.input.pointer({ phase: 'down', pointerId: 1, x: 10, y: Number.POSITIVE_INFINITY }),
    ).toThrow(TypeError);
    expect(() => ui.input.pointer({ phase: 'down', pointerId: 1.5, x: 10, y: 10 })).toThrow(
      TypeError,
    );

    ui.paint(0);
    const cancels: number[] = [];
    box.addEventListener('pointercancel', (e) => cancels.push((e as PointerEvent).pointerId));
    ui.input.pointer({ phase: 'down', pointerId: 7, x: 20, y: 20, pointerType: 'touch' });
    // Moving past slop on a non-scrollable container must not emit pointercancel.
    ui.input.pointer({ phase: 'move', pointerId: 7, x: 20, y: 50, pointerType: 'touch' });
    expect(cancels).toEqual([]);
    ui.input.pointer({ phase: 'up', pointerId: 7, x: 20, y: 50, pointerType: 'touch' });

    // Leaf textContent updates populate cachedParentId once and reuse parent lookup without extra core.parent calls.
    expect(box.textContent).toBe('0');
    const parentSpy = vi.spyOn(dom.core, 'parent');
    hud.textContent = '1';
    expect(parentSpy).toHaveBeenCalledTimes(1);
    hud.textContent = '2';
    expect(box.textContent).toBe('2');
    expect(parentSpy).toHaveBeenCalledTimes(1);

    // Editing a text node child of <style> still enforces portable CSS checks.
    expect(() => {
      styleText.textContent = '.bad { position: sticky; }';
    }).toThrow(UiDomError);

    // Disposal still throws UiDomError from unrolled writeCoreTextContent.
    ui.dispose();
    expect(() => {
      hud.textContent = 'after-dispose';
    }).toThrow(UiDomError);
    expect(errors).toEqual([]);
  });
});
