/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlitzDocument } from '../dom.js';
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

async function create(html: string) {
  const ui = await createBlitzUi({
    wasm: host,
    html,
    width: 640,
    height: 480,
    portableCheck: false,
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

describe('BlitzDocument DOM query & metadata caching', () => {
  it('caches querySelector, querySelectorAll, getElementById, matches, parentNode, and documentElement across steady reads and leaf text updates', async () => {
    const ui = await create(
      '<main id="app"><section class="hud"><span id="fps" class="metric">60</span><span id="ammo" class="metric">30</span></section></main>',
    );
    const dom = realmOf(ui.document);
    const querySpy = vi.spyOn(dom.core, 'query');
    const matchesSpy = vi.spyOn(dom.core, 'matches');
    const parentSpy = vi.spyOn(dom.core, 'parent');
    const docElSpy = vi.spyOn(dom.core, 'document_element');

    // First queries populate epoch caches.
    const fps = required(ui.document.getElementById('fps'));
    const ammo = required(ui.document.getElementById('ammo'));
    expect(ui.document.getElementById('fps')).toBe(fps);
    expect(ui.document.getElementById('missing')).toBeNull();
    expect(querySpy).toHaveBeenCalledTimes(1);

    const metrics1 = ui.document.querySelectorAll('.metric');
    const metrics2 = ui.document.querySelectorAll('.metric');
    expect(metrics1).toHaveLength(2);
    expect(metrics2).toHaveLength(2);
    // Returned array must be a defensive copy so caller mutation cannot corrupt the cache.
    (metrics1 as unknown as Element[]).pop();
    expect(ui.document.querySelectorAll('.metric')).toHaveLength(2);
    expect(ui.document.querySelector('.metric')).toBe(fps);
    expect(querySpy).toHaveBeenCalledTimes(2);

    // matches, parentNode, and documentElement hit cache (or pure-JS fast-path) without repeated core calls.
    expect(fps.matches('.metric')).toBe(true);
    expect(fps.matches('.metric')).toBe(true);
    expect(matchesSpy.mock.calls.length).toBeLessThanOrEqual(1);
    const matchesAfterFirst = matchesSpy.mock.calls.length;

    const p1 = fps.parentNode;
    const p2 = fps.parentNode;
    expect(p1).toBe(p2);
    expect(parentSpy).toHaveBeenCalledTimes(1);

    const root1 = ui.document.documentElement;
    const root2 = ui.document.documentElement;
    expect(root1).toBe(root2);
    expect(docElSpy).toHaveBeenCalledTimes(1);

    // Steady HUD leaf textContent updates keep query/matches/parent caches valid after learning leaf state.
    fps.textContent = '59';
    fps.textContent = '58';
    fps.textContent = '57';
    expect(ui.document.querySelector('.metric')).toBe(fps);
    expect(ui.document.getElementById('ammo')).toBe(ammo);
    expect(fps.matches('.metric')).toBe(true);
    expect(fps.parentNode).toBe(p1);
    expect(querySpy).toHaveBeenCalledTimes(2);
    expect(matchesSpy).toHaveBeenCalledTimes(matchesAfterFirst);
    expect(parentSpy).toHaveBeenCalledTimes(1);

    // Paint-only style mutations do not invalidate query cache or layoutMutationEpoch.
    const layoutBefore = dom.layoutMutationEpoch;
    (fps as HTMLElement).style.color = '#ff0000';
    (fps as HTMLElement).style.opacity = '0.5';
    expect(dom.layoutMutationEpoch).toBe(layoutBefore);
    expect(ui.document.querySelector('.metric')).toBe(fps);
    expect(querySpy).toHaveBeenCalledTimes(2);

    // Layout-affecting style mutations still advance layoutMutationEpoch, without invalidating non-[style] selector caches.
    (fps as HTMLElement).style.width = '120px';
    expect(dom.layoutMutationEpoch).toBeGreaterThan(layoutBefore);
    expect(ui.document.querySelector('.metric')).toBe(fps);
    expect(querySpy).toHaveBeenCalledTimes(2);
  });

  it('invalidates selector, id, and parent caches on attribute and tree mutations and bypasses dynamic pseudo/[style] selectors', async () => {
    const ui = await create('<div id="box"><span id="item" class="a">hi</span></div>');
    const item = required(ui.document.getElementById('item'));
    const box = required(ui.document.getElementById('box'));

    expect(ui.document.querySelector('.a')).toBe(item);
    expect(item.matches('.a')).toBe(true);

    // Attribute mutation invalidates selector/matches/id caches.
    item.setAttribute('class', 'b');
    expect(ui.document.querySelector('.a')).toBeNull();
    expect(ui.document.querySelector('.b')).toBe(item);
    expect(item.matches('.a')).toBe(false);
    expect(item.matches('.b')).toBe(true);

    item.setAttribute('id', 'renamed');
    expect(ui.document.getElementById('item')).toBeNull();
    expect(ui.document.getElementById('renamed')).toBe(item);

    // Dynamic [style] and :empty selectors bypass cache and reflect live changes.
    (item as HTMLElement).style.color = 'red';
    expect(ui.document.querySelector('[style]')).toBe(item);
    expect(item.matches(':empty')).toBe(false);
    item.textContent = '';
    expect(item.matches(':empty')).toBe(true);

    // Tree mutation (remove / appendChild / non-leaf textContent replace) invalidates parent & query caches.
    expect(item.parentNode).toBe(box);
    item.remove();
    expect(item.parentNode).toBeNull();
    expect(ui.document.querySelector('.b')).toBeNull();

    box.appendChild(item);
    expect(item.parentNode).toBe(box);
    expect(ui.document.querySelector('.b')).toBe(item);

    // Setting textContent on a container holding element children must invalidate query cache.
    box.textContent = 'plain';
    expect(ui.document.querySelector('.b')).toBeNull();
    expect(item.parentNode).toBeNull();
  });

  it('avoids node_type and tag_name core roundtrips for JS-created elements, text nodes, and fragments', async () => {
    const ui = await create('<div id="host"></div>');
    const dom = realmOf(ui.document);
    const nodeTypeSpy = vi.spyOn(dom.core, 'node_type');
    const tagNameSpy = vi.spyOn(dom.core, 'tag_name');
    const nsSpy = vi.spyOn(dom.core, 'namespace_uri');

    const el = ui.document.createElement('div');
    const txt = ui.document.createTextNode('hello');
    const frag = ui.document.createDocumentFragment();

    expect(el.nodeType).toBe(1);
    expect(el.localName).toBe('div');
    expect(el.tagName).toBe('DIV');
    expect(el.namespaceURI).toBe('http://www.w3.org/1999/xhtml');
    expect(txt.nodeType).toBe(3);
    expect(frag.nodeType).toBe(11);

    expect(nodeTypeSpy).toHaveBeenCalledTimes(0);
    expect(tagNameSpy).toHaveBeenCalledTimes(0);
    expect(nsSpy).toHaveBeenCalledTimes(0);
  });

  it('skips ResizeObserver layout_version core queries when layoutMutationEpoch is unchanged', async () => {
    const ui = await create('<div id="box" style="width:100px;height:50px"></div>');
    const dom = realmOf(ui.document);
    const box = required(ui.document.getElementById('box'));
    const lvSpy = vi.spyOn(dom.core, 'layout_version');

    const observer = new ui.ResizeObserver(() => {});
    observer.observe(box);

    // First paint flushes initial unmeasured target once.
    ui.paint(16);
    const callsAfterFirst = lvSpy.mock.calls.length;
    expect(callsAfterFirst).toBe(1);

    // Subsequent steady paints with no layout mutation skip layout_version completely.
    ui.paint(32);
    ui.paint(48);
    (box as HTMLElement).style.opacity = '0.8';
    ui.paint(64);
    expect(lvSpy).toHaveBeenCalledTimes(callsAfterFirst);

    // A geometry style mutation advances layoutMutationEpoch and checks layout_version again.
    (box as HTMLElement).style.width = '140px';
    ui.paint(80);
    expect(lvSpy).toHaveBeenCalledTimes(callsAfterFirst + 1);
    observer.disconnect();
  });
});
