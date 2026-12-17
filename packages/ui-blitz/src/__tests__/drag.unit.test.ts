import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { createBlitzUi, type UiWasmHost } from '../index.js';
import { required } from './fixture.js';

const bytes = await readFile(new URL('../../pkg/ui_blitz_bg.wasm', import.meta.url));
const wasm: UiWasmHost = {
  readWasm: async () => bytes,
  instantiate: (imports) => WebAssembly.instantiate(bytes, imports as WebAssembly.Imports),
};

it('lets a draggable button exchange text with its drop target without firing a click', async () => {
  const ui = await createBlitzUi({
    wasm,
    html: '<style>body{margin:0}button, canvas {position:absolute;width:40px;height:40px} #target{left:80px}</style><button id="source">Drag</button><canvas id="target"></canvas>',
    width: 160,
    height: 100,
  });
  try {
    const source = required(ui.document.querySelector<HTMLButtonElement>('#source'));
    const target = required(ui.document.querySelector('#target'));
    source.draggable = true;
    expect(source.getAttribute('draggable')).toBe('true');
    const trace: string[] = [];
    source.addEventListener('click', () => trace.push('click'));
    source.addEventListener('dragstart', (event) => {
      event.dataTransfer?.setData('text/plain', 'item');
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      trace.push(event.type);
    });
    source.addEventListener('dragend', (event) => trace.push(event.type));
    target.addEventListener('dragover', (event) => {
      expect(event.dataTransfer?.getData('text/plain')).toBe('');
      event.preventDefault();
      trace.push(event.type);
    });
    target.addEventListener('drop', (event) =>
      trace.push(event.dataTransfer?.getData('text') ?? ''),
    );
    ui.input.pointer({ phase: 'down', pointerId: 1, pointerType: 'mouse', x: 20, y: 20 });
    ui.input.pointer({ phase: 'move', pointerId: 1, pointerType: 'mouse', x: 100, y: 20 });
    ui.input.pointer({ phase: 'up', pointerId: 1, pointerType: 'mouse', x: 100, y: 20 });
    expect(trace).toEqual(['dragstart', 'dragover', 'item', 'dragend']);
  } finally {
    ui.dispose();
  }
});

it('exposes CSSOM offset geometry, supports setDragImage, and moves a drag feedback clone with the pointer', async () => {
  const ui = await createBlitzUi({
    wasm,
    html: '<style>body{margin:0}#box{position:relative;left:10px;top:12px;width:140px;height:80px}#source{position:absolute;left:14px;top:16px;width:44px;height:36px}</style><div id="box"><button id="source" draggable="true">Slot</button></div>',
    width: 240,
    height: 160,
  });
  try {
    const box = required(ui.document.querySelector<HTMLElement>('#box'));
    const source = required(ui.document.querySelector<HTMLButtonElement>('#source'));
    expect(source.offsetParent).toBe(box);
    expect(source.offsetLeft).toBe(14);
    expect(source.offsetTop).toBe(16);
    expect(source.offsetWidth).toBe(44);
    expect(source.offsetHeight).toBe(36);

    let tempGhost: HTMLElement | null = null;
    source.addEventListener('dragstart', (event) => {
      tempGhost = source.cloneNode(true) as HTMLElement;
      tempGhost.removeAttribute('id');
      tempGhost.style.position = 'absolute';
      tempGhost.style.left = `${source.offsetLeft}px`;
      tempGhost.style.top = `${source.offsetTop}px`;
      tempGhost.style.width = `${source.offsetWidth}px`;
      tempGhost.style.height = `${source.offsetHeight}px`;
      box.appendChild(tempGhost);
      event.dataTransfer?.setData('text/plain', 'slot:0');
      event.dataTransfer?.setDragImage(tempGhost, 10, 12);
    });

    ui.input.pointer({ phase: 'down', pointerId: 1, pointerType: 'mouse', x: 34, y: 40 });
    ui.input.pointer({ phase: 'move', pointerId: 1, pointerType: 'mouse', x: 90, y: 72 });
    // Even after the caller removes the temporary ghost element on rAF, the engine feedback follows the cursor.
    tempGhost?.remove();
    const preview = required(ui.document.body.querySelector<HTMLElement>('[aria-hidden="true"]'));
    expect(preview.getBoundingClientRect().left).toBeCloseTo(80, 1);
    expect(preview.getBoundingClientRect().top).toBeCloseTo(60, 1);
    expect(preview.getBoundingClientRect().width).toBeCloseTo(44, 1);
    expect(preview.getBoundingClientRect().height).toBeCloseTo(36, 1);

    ui.input.pointer({ phase: 'move', pointerId: 1, pointerType: 'mouse', x: 130, y: 92 });
    expect(preview.getBoundingClientRect().left).toBeCloseTo(120, 1);
    expect(preview.getBoundingClientRect().top).toBeCloseTo(80, 1);

    ui.input.pointer({ phase: 'up', pointerId: 1, pointerType: 'mouse', x: 130, y: 92 });
    expect(ui.document.body.querySelector('[aria-hidden="true"]')).toBeNull();
  } finally {
    ui.dispose();
  }
});

it('tracks MouseEvent.detail click counts and dispatches dblclick within double-click thresholds', async () => {
  const ui = await createBlitzUi({
    wasm,
    html: '<style>body{margin:0}#plane{position:absolute;left:0;top:0;width:160px;height:100px}</style><div id="plane"></div>',
    width: 160,
    height: 100,
  });
  try {
    const plane = required(ui.document.querySelector<HTMLElement>('#plane'));
    const events: string[] = [];
    plane.addEventListener('click', (e) => events.push(`click:${(e as MouseEvent).detail}`));
    plane.addEventListener('dblclick', (e) =>
      events.push(`dblclick:${(e as MouseEvent).detail}:${(e as MouseEvent).button}`),
    );

    ui.paint(100);
    ui.input.pointer({ phase: 'down', pointerId: 1, pointerType: 'mouse', x: 40, y: 40 });
    ui.input.pointer({ phase: 'up', pointerId: 1, pointerType: 'mouse', x: 40, y: 40 });
    ui.paint(250);
    ui.input.pointer({ phase: 'down', pointerId: 1, pointerType: 'mouse', x: 42, y: 41 });
    ui.input.pointer({ phase: 'up', pointerId: 1, pointerType: 'mouse', x: 42, y: 41 });
    // After >500ms, click count resets to 1 and does not emit dblclick.
    ui.paint(900);
    ui.input.pointer({ phase: 'down', pointerId: 1, pointerType: 'mouse', x: 42, y: 41 });
    ui.input.pointer({ phase: 'up', pointerId: 1, pointerType: 'mouse', x: 42, y: 41 });

    expect(events).toEqual(['click:1', 'click:2', 'dblclick:2:0', 'click:1']);
  } finally {
    ui.dispose();
  }
});
