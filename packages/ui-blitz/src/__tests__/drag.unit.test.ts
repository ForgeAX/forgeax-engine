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
