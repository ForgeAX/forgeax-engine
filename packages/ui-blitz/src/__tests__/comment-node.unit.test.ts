/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlitzDocument } from '../dom.js';
import {
  createBlitzUi,
  UiComment,
  type UiElement,
  UiNode,
  UiNodeFilter,
  type UiWasmHost,
} from '../index.js';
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

function summarize(nodes: readonly Node[]): string[] {
  return nodes.map((node) => {
    if (node.nodeType === UiNode.COMMENT_NODE) {
      return `<!--${node.textContent ?? ''}-->`;
    }
    if (node.nodeType === UiNode.TEXT_NODE) {
      return `#text(${node.textContent ?? ''})`;
    }
    return (node as Element).getAttribute('data-id') ?? (node as Element).tagName.toLowerCase();
  });
}

describe('UiComment / document.createComment & virtual anchor invariant', () => {
  it('implements standard W3C Comment properties without invoking Rust mutations', async () => {
    const ui = await create('<div id="host"><span data-id="before"></span></div>');
    const doc = ui.document as unknown as {
      createComment(data?: string): UiComment;
      createElement(tag: string): UiElement;
      createTreeWalker(root: UiNode, whatToShow?: number): { nextNode(): UiNode | null };
      getElementById(id: string): UiElement | null;
    };
    const dom = realmOf(ui.document);
    const insertSpy = vi.spyOn(dom.core, 'insert');
    const removeSpy = vi.spyOn(dom.core, 'remove');
    const createTextSpy = vi.spyOn(dom.core, 'create_text');
    const cloneSpy = vi.spyOn(dom.core, 'clone_node');
    const setTextSpy = vi.spyOn(dom.core, 'set_text_content');

    const hostEl = required(doc.getElementById('host')) as unknown as UiElement;
    const beforeEl = hostEl.firstElementChild as UiElement;

    const comment = doc.createComment('slot:map');
    expect(comment).toBeInstanceOf(UiComment);
    expect(comment).toBeInstanceOf(UiNode);
    expect(comment.coreId).toBe(0n);
    expect(comment.nodeType).toBe(UiNode.COMMENT_NODE);
    expect(comment.nodeType).toBe(8);
    expect(comment.nodeName).toBe('#comment');
    expect(comment.data).toBe('slot:map');
    expect(comment.nodeValue).toBe('slot:map');
    expect(comment.textContent).toBe('slot:map');
    expect(comment.length).toBe(8);
    expect(comment.isConnected).toBe(false);
    expect(comment.parentNode).toBeNull();
    expect(comment.parentElement).toBeNull();

    comment.data = 'updated';
    expect(comment.nodeValue).toBe('updated');
    expect(comment.textContent).toBe('updated');
    comment.nodeValue = 'via-nodeValue';
    expect(comment.data).toBe('via-nodeValue');

    hostEl.insertBefore(comment as unknown as UiNode, beforeEl as unknown as UiNode);
    expect(comment.isConnected).toBe(true);
    expect(comment.parentNode).toBe(hostEl);
    expect(comment.parentElement).toBe(hostEl);
    expect(hostEl.contains(comment as unknown as UiNode)).toBe(true);
    expect(comment.nextSibling).toBe(beforeEl);
    expect(comment.nextElementSibling).toBe(beforeEl);
    expect(comment.previousSibling).toBeNull();
    expect(comment.previousElementSibling).toBeNull();
    expect(beforeEl.previousSibling).toBe(comment);
    expect(beforeEl.previousElementSibling).toBeNull();

    // children excludes comments; childNodes includes comments.
    expect(summarize(hostEl.childNodes as unknown as Node[])).toEqual([
      '<!--via-nodeValue-->',
      'before',
    ]);
    expect(summarize(hostEl.children as unknown as Node[])).toEqual(['before']);

    const walker = doc.createTreeWalker(hostEl as unknown as UiNode, UiNodeFilter.SHOW_COMMENT);
    expect(walker.nextNode()).toBe(comment);
    expect(walker.nextNode()).toBeNull();

    const copy = comment.cloneNode();
    expect(copy).toBeInstanceOf(UiComment);
    expect(copy).not.toBe(comment);
    expect(copy.data).toBe('via-nodeValue');
    expect(copy.parentNode).toBeNull();

    comment.remove();
    expect(comment.isConnected).toBe(false);
    expect(comment.parentNode).toBeNull();
    expect(summarize(hostEl.childNodes as unknown as Node[])).toEqual(['before']);

    expect(insertSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(createTextSpy).not.toHaveBeenCalled();
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(setTextSpy).not.toHaveBeenCalled();
  });

  it('reproduces createAnchorSlot ordering with exact Rust Blitz insert beforeId and zero invalid comment mutations', async () => {
    const ui = await create(
      '<div id="panel"><span data-id="head"></span><span data-id="tail"></span></div>',
    );
    const dom = realmOf(ui.document);
    const panel = required(ui.document.getElementById('panel')) as unknown as UiElement;
    const head = panel.firstElementChild as UiElement;
    const tail = panel.lastElementChild as UiElement;

    const createEl = (id: string) => {
      const el = ui.document.createElement('div') as unknown as UiElement;
      el.setAttribute('data-id', id);
      return el;
    };

    const insertSpy = vi.spyOn(dom.core, 'insert');
    const removeSpy = vi.spyOn(dom.core, 'remove');

    // Create anchor slot between `head` and `tail`.
    const anchor = (
      ui.document as unknown as { createComment(data?: string): UiComment }
    ).createComment('map-slot');
    panel.insertBefore(anchor, tail);
    expect(insertSpy).not.toHaveBeenCalled();
    expect(summarize(panel.childNodes as unknown as Node[])).toEqual([
      'head',
      '<!--map-slot-->',
      'tail',
    ]);

    // Inserting before `anchor` must pass `tail.coreId` (next rendered sibling), never 0n or a comment id.
    const slotItem1 = createEl('slot-1');
    panel.insertBefore(slotItem1, anchor);
    expect(insertSpy).toHaveBeenLastCalledWith(panel.coreId, slotItem1.coreId, tail.coreId);

    const slotItem2 = createEl('slot-2');
    panel.insertBefore(slotItem2, anchor);
    expect(insertSpy).toHaveBeenLastCalledWith(panel.coreId, slotItem2.coreId, tail.coreId);

    const leadingSlotItem = createEl('slot-0');
    panel.insertBefore(leadingSlotItem, slotItem1);
    expect(insertSpy).toHaveBeenLastCalledWith(
      panel.coreId,
      leadingSlotItem.coreId,
      slotItem1.coreId,
    );

    expect(summarize(panel.childNodes as unknown as Node[])).toEqual([
      'head',
      'slot-0',
      'slot-1',
      'slot-2',
      '<!--map-slot-->',
      'tail',
    ]);
    expect(Array.from(dom.core.children(panel.coreId))).toEqual([
      head.coreId,
      leadingSlotItem.coreId,
      slotItem1.coreId,
      slotItem2.coreId,
      tail.coreId,
    ]);

    // Remove anchor and verify JS-only detach + zero Rust remove call.
    const removeCountBefore = removeSpy.mock.calls.length;
    panel.removeChild(anchor);
    expect(removeSpy).toHaveBeenCalledTimes(removeCountBefore);
    expect(summarize(panel.childNodes as unknown as Node[])).toEqual([
      'head',
      'slot-0',
      'slot-1',
      'slot-2',
      'tail',
    ]);

    // Append trailing anchor + second comment before it, then insert Rust node via anchor.before() / anchor.after().
    const cPrefix = (
      ui.document as unknown as { createComment(data?: string): UiComment }
    ).createComment('prefix');
    const tailAnchor = (
      ui.document as unknown as { createComment(data?: string): UiComment }
    ).createComment('end-anchor');
    panel.appendChild(cPrefix);
    panel.appendChild(tailAnchor);

    const insertedBeforeAnchor = createEl('slot-mid');
    tailAnchor.before(insertedBeforeAnchor as unknown as UiNode);
    expect(insertSpy).toHaveBeenLastCalledWith(panel.coreId, insertedBeforeAnchor.coreId, 0n);

    const insertedAfterAnchor = createEl('slot-after');
    tailAnchor.after(insertedAfterAnchor as unknown as UiNode);
    expect(insertSpy).toHaveBeenLastCalledWith(panel.coreId, insertedAfterAnchor.coreId, 0n);

    expect(summarize(panel.childNodes as unknown as Node[])).toEqual([
      'head',
      'slot-0',
      'slot-1',
      'slot-2',
      'tail',
      '<!--prefix-->',
      'slot-mid',
      '<!--end-anchor-->',
      'slot-after',
    ]);
    expect(Array.from(dom.core.children(panel.coreId))).toEqual([
      head.coreId,
      leadingSlotItem.coreId,
      slotItem1.coreId,
      slotItem2.coreId,
      tail.coreId,
      insertedBeforeAnchor.coreId,
      insertedAfterAnchor.coreId,
    ]);

    // Removing Rust node preceded by comment migrates comment to the following Rust sibling;
    // inserting a Rust node before another Rust node preceded by a comment keeps the comment ahead of the new node.
    const cGuard = (
      ui.document as unknown as { createComment(data?: string): UiComment }
    ).createComment('guard');
    panel.insertBefore(cGuard, slotItem1);
    panel.removeChild(slotItem1);
    const slotReplacement = createEl('slot-repl');
    panel.insertBefore(slotReplacement, slotItem2);
    expect(summarize(panel.childNodes as unknown as Node[])).toEqual([
      'head',
      'slot-0',
      '<!--guard-->',
      'slot-repl',
      'slot-2',
      'tail',
      '<!--prefix-->',
      'slot-mid',
      '<!--end-anchor-->',
      'slot-after',
    ]);

    // replaceWith replaces the comment anchor with a real element in the exact position.
    const replacedTailAnchor = createEl('replaced-tail');
    tailAnchor.replaceWith(replacedTailAnchor as unknown as UiNode);
    expect(summarize(panel.childNodes as unknown as Node[])).toEqual([
      'head',
      'slot-0',
      '<!--guard-->',
      'slot-repl',
      'slot-2',
      'tail',
      '<!--prefix-->',
      'slot-mid',
      'replaced-tail',
      'slot-after',
    ]);
  });

  it('handles DocumentFragment insertion, cloneNode(deep), innerHTML, and textContent reset cleanly', async () => {
    const ui = await create('<div id="root"></div>');
    const doc = ui.document as unknown as {
      createComment(data?: string): UiComment;
      createElement(tag: string): UiElement;
      createDocumentFragment(): DocumentFragment & UiNode;
      getElementById(id: string): UiElement | null;
    };
    const root = required(doc.getElementById('root'));

    const tail = doc.createElement('span');
    tail.setAttribute('data-id', 'tail');
    root.appendChild(tail);

    const frag = doc.createDocumentFragment();
    const fragA = doc.createElement('span');
    fragA.setAttribute('data-id', 'frag-a');
    const fragComment = doc.createComment('frag-c');
    const fragB = doc.createElement('span');
    fragB.setAttribute('data-id', 'frag-b');
    frag.appendChild(fragA as unknown as UiNode);
    frag.appendChild(fragComment as unknown as UiNode);
    frag.appendChild(fragB as unknown as UiNode);

    root.insertBefore(frag, tail as unknown as UiNode);
    expect(summarize(root.childNodes as unknown as Node[])).toEqual([
      'frag-a',
      '<!--frag-c-->',
      'frag-b',
      'tail',
    ]);
    expect(fragComment.isConnected).toBe(true);
    expect(root.innerHTML).toBe(
      '<span data-id="frag-a" /><!--frag-c--><span data-id="frag-b" /><span data-id="tail" />',
    );

    const cloned = root.cloneNode(true) as UiElement;
    expect(summarize(cloned.childNodes as unknown as Node[])).toEqual([
      'frag-a',
      '<!--frag-c-->',
      'frag-b',
      'tail',
    ]);
    expect(cloned.childNodes[1]).not.toBe(fragComment);
    expect(cloned.childNodes[1]?.parentNode).toBe(cloned);
    expect(cloned.isConnected).toBe(false);
    expect(cloned.childNodes[1]?.isConnected).toBe(false);

    // Clearing textContent = '' on a container whose textContent is already '' must still clear virtual comments.
    const onlyComment = doc.createElement('div');
    const cOnly = doc.createComment('only');
    onlyComment.appendChild(cOnly as unknown as UiNode);
    root.appendChild(onlyComment as unknown as UiNode);
    expect(onlyComment.textContent).toBe('');
    onlyComment.textContent = '';
    expect(cOnly.parentNode).toBeNull();
    expect(cOnly.isConnected).toBe(false);
    expect(onlyComment.childNodes).toEqual([]);

    // Setting innerHTML wipes existing virtual comments cleanly.
    root.innerHTML = '<p>reset</p>';
    expect(fragComment.parentNode).toBeNull();
    expect(fragComment.isConnected).toBe(false);
    expect(root.innerHTML).toBe('<p>reset</p>');
  });
});
