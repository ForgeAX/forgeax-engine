import { readFile } from 'node:fs/promises';
import { afterEach, expect, it } from 'vitest';
import { createBlitzUi, UiDomError, type UiWasmHost } from '../index.js';
import { required } from './fixture.js';

const bytes = await readFile(new URL('../../pkg/ui_blitz_bg.wasm', import.meta.url));
const wasm: UiWasmHost = {
  readWasm: async () => bytes,
  instantiate: (imports) => WebAssembly.instantiate(bytes, imports as WebAssembly.Imports),
};
const live: Awaited<ReturnType<typeof createBlitzUi>>[] = [];
afterEach(() => {
  for (const ui of live.splice(0)) ui.dispose();
});

async function create(touchAction?: string) {
  const ui = await createBlitzUi({
    wasm,
    html: `<style>body{margin:0}section{width:100px;height:80px;overflow:auto}div{display:block;width:200px;height:200px;${touchAction ? `touch-action:${touchAction}` : ''}}</style><section><div>Drag</div></section>`,
    width: 180,
    height: 120,
    onError: (cause) => {
      throw cause;
    },
  });
  live.push(ui);
  return ui;
}

function drag(ui: Awaited<ReturnType<typeof createBlitzUi>>) {
  ui.input.pointer({ phase: 'down', pointerId: 1, x: 60, y: 60 });
  ui.input.pointer({ phase: 'move', pointerId: 1, x: 30, y: 30 });
  ui.input.pointer({ phase: 'up', pointerId: 1, x: 30, y: 30 });
}

it('retains default touch scrolling when the author has not restricted panning', async () => {
  const ui = await create();
  const section = required(ui.document.querySelector('section'));
  drag(ui);
  expect([section.scrollLeft, section.scrollTop]).toEqual([30, 30]);
});

it('does not mistake canceled pointer events for a CSS panning restriction', async () => {
  const ui = await create();
  const section = required(ui.document.querySelector('section'));
  const control = required(ui.document.querySelector('div'));
  control.addEventListener('pointerdown', (event) => event.preventDefault());
  control.addEventListener('pointermove', (event) => event.preventDefault());
  drag(ui);
  expect([section.scrollLeft, section.scrollTop]).toEqual([30, 30]);
});

it('keeps touch-action none gestures with the control while wheel scrolling remains available', async () => {
  const ui = await create('none');
  const section = required(ui.document.querySelector('section'));
  const control = required(ui.document.querySelector('div'));
  const trace: string[] = [];
  for (const type of ['pointerdown', 'pointermove', 'pointercancel', 'pointerup'])
    control.addEventListener(type, () => trace.push(type));
  drag(ui);
  expect([section.scrollLeft, section.scrollTop]).toEqual([0, 0]);
  expect(trace).toEqual(['pointerdown', 'pointermove', 'pointerup']);
  expect(ui.input.wheel({ x: 60, y: 60, deltaX: 0, deltaY: 30 })).toBe(true);
  expect(section.scrollTop).toBe(30);
});

it.each([
  ['pan-x', [30, 0]],
  ['pan-y', [0, 30]],
  ['pan-x pan-y', [30, 30]],
  ['manipulation', [30, 30]],
] as const)('applies %s to direct manipulation only', async (value, expected) => {
  const ui = await create(value);
  const section = required(ui.document.querySelector('section'));
  drag(ui);
  expect([section.scrollLeft, section.scrollTop]).toEqual(expected);
});

it.each([
  ['auto', 'none', [30, 30], [0, 0]],
  ['none', 'auto', [0, 0], [30, 30]],
] as const)('freezes %s for the gesture before a pointerdown handler changes it to %s', async (initial, next, first, second) => {
  const ui = await create(initial);
  const section = required(ui.document.querySelector('section'));
  const control = required(ui.document.querySelector<HTMLElement>('div'));
  control.addEventListener('pointerdown', () => {
    control.style.touchAction = next;
  });
  drag(ui);
  expect([section.scrollLeft, section.scrollTop]).toEqual(first);
  section.scrollLeft = section.scrollTop = 0;
  drag(ui);
  expect([section.scrollLeft, section.scrollTop]).toEqual(second);
});

it('applies the shadow host pan policy to a control in its shadow tree', async () => {
  const ui = await create();
  const section = required(ui.document.querySelector<HTMLElement>('section'));
  section.style.touchAction = 'none';
  const shadow = section.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<style>div{width:200px;height:200px}</style><div>Drag</div>';
  drag(ui);
  expect([section.scrollLeft, section.scrollTop]).toEqual([0, 0]);
});

it('keeps two contacts with different pan policies independent', async () => {
  const ui = await create('none');
  const body = required(ui.document.querySelector<HTMLElement>('body'));
  body.style.display = 'flex';
  const first = required(ui.document.querySelector<HTMLElement>('section'));
  first.style.width = '80px';
  first.style.flexShrink = '0';
  const second = first.cloneNode(true) as HTMLElement;
  body.appendChild(second);
  required(second.querySelector<HTMLElement>('div')).style.touchAction = 'auto';
  ui.input.pointer({ phase: 'down', pointerId: 1, x: 40, y: 60 });
  ui.input.pointer({ phase: 'down', pointerId: 2, x: 120, y: 60 });
  ui.input.pointer({ phase: 'move', pointerId: 1, x: 20, y: 30 });
  ui.input.pointer({ phase: 'move', pointerId: 2, x: 100, y: 30 });
  expect([first.scrollLeft, first.scrollTop]).toEqual([0, 0]);
  expect([second.scrollLeft, second.scrollTop]).toEqual([20, 30]);
  ui.input.cancel();
  expect(ui.input.ownsInput()).toBe(false);
});

it('rejects unimplemented directional and zoom policies instead of silently admitting them', async () => {
  const ui = await create();
  const control = required(ui.document.querySelector<HTMLElement>('div'));
  for (const value of ['pan-left', 'pan-right', 'pan-up', 'pan-down', 'pinch-zoom'])
    expect(() => {
      control.style.touchAction = value;
    }).toThrow(UiDomError);
});

it('lets a canvas receive wheel and release capture during the pointerup callback', async () => {
  const ui = await createBlitzUi({
    wasm,
    html: '<style>body{margin:0}canvas{width:80px;height:80px}</style><canvas></canvas>',
    width: 180,
    height: 120,
    onError: (error) => {
      throw error;
    },
  });
  live.push(ui);
  const canvas = required(ui.document.querySelector('canvas'));
  const trace: (number | string)[] = [];
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    trace.push(event.deltaY);
  });
  canvas.addEventListener('pointerdown', (event) => canvas.setPointerCapture(event.pointerId));
  canvas.addEventListener('pointerup', (event) => canvas.releasePointerCapture(event.pointerId));
  canvas.addEventListener('lostpointercapture', () => trace.push('lostpointercapture'));
  expect(ui.input.wheel({ x: 20, y: 20, deltaX: 0, deltaY: 30 })).toBe(true);
  ui.input.pointer({ phase: 'down', pointerId: 1, pointerType: 'mouse', x: 20, y: 20 });
  ui.input.pointer({ phase: 'up', pointerId: 1, pointerType: 'mouse', x: 95, y: 20 });
  expect(trace).toEqual([30, 'lostpointercapture']);
});

it('clicks buttons on touch taps with realistic fingertip drift and rejects long swipes', async () => {
  const ui = await createBlitzUi({
    wasm,
    html: '<style>body{margin:0}#btn{display:block;width:160px;height:60px;touch-action:none}#lbl{display:inline-block;width:60px;height:30px}</style><button id="btn"><span id="lbl">Tap</span></button>',
    width: 240,
    height: 120,
    onError: (error) => {
      throw error;
    },
  });
  live.push(ui);
  const button = required(ui.document.getElementById('btn'));
  let clicks = 0;
  let dblclicks = 0;
  button.addEventListener('click', () => {
    clicks++;
  });
  button.addEventListener('dblclick', () => {
    dblclicks++;
  });

  // 10 CSS px fingertip drift starting on child span and releasing on button padding.
  ui.input.pointer({ phase: 'down', pointerId: 1, pointerType: 'touch', x: 55, y: 15 });
  ui.input.pointer({ phase: 'move', pointerId: 1, pointerType: 'touch', x: 65, y: 18 });
  ui.input.pointer({ phase: 'up', pointerId: 1, pointerType: 'touch', x: 65, y: 18 });
  expect(clicks).toBe(1);

  // Second tap 20 CSS px away within double-tap window fires dblclick on touch.
  ui.paint(120);
  ui.input.pointer({ phase: 'down', pointerId: 2, pointerType: 'touch', x: 85, y: 18 });
  ui.input.pointer({ phase: 'up', pointerId: 2, pointerType: 'touch', x: 85, y: 18 });
  expect(clicks).toBe(2);
  expect(dblclicks).toBe(1);

  // Long swipe across touch-action: none target (> 20 CSS px) does not fire a spurious click.
  ui.paint(800);
  ui.input.pointer({ phase: 'down', pointerId: 3, pointerType: 'touch', x: 10, y: 20 });
  ui.input.pointer({ phase: 'move', pointerId: 3, pointerType: 'touch', x: 110, y: 20 });
  ui.input.pointer({ phase: 'up', pointerId: 3, pointerType: 'touch', x: 110, y: 20 });
  expect(clicks).toBe(2);
});

it('limits compatibility mouse/click events to the primary touch and preserves active state across multi-touch', async () => {
  const ui = await createBlitzUi({
    wasm,
    html: '<style>body{margin:0;display:flex}button{width:80px;height:60px;touch-action:none}</style><button id="a">A</button><button id="b">B</button>',
    width: 200,
    height: 100,
    onError: (error) => {
      throw error;
    },
  });
  live.push(ui);
  const a = required(ui.document.getElementById('a'));
  const b = required(ui.document.getElementById('b'));
  const eventsB: string[] = [];
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    b.addEventListener(type, (ev) => {
      eventsB.push(`${type}:${(ev as PointerEvent).isPrimary ?? 'na'}`);
    });
  }

  // Primary finger holds button A while secondary finger taps button B.
  ui.input.pointer({ phase: 'down', pointerId: 1, pointerType: 'touch', x: 40, y: 30 });
  ui.input.pointer({ phase: 'down', pointerId: 2, pointerType: 'touch', x: 120, y: 30 });
  ui.input.pointer({ phase: 'up', pointerId: 2, pointerType: 'touch', x: 120, y: 30 });
  expect(eventsB).toEqual(['pointerdown:false', 'pointerup:false']);
  expect(a.matches(':active')).toBe(true);

  let clicksA = 0;
  a.addEventListener('click', () => {
    clicksA++;
  });
  ui.input.pointer({ phase: 'up', pointerId: 1, pointerType: 'touch', x: 42, y: 30 });
  expect(clicksA).toBe(1);
  expect(a.matches(':active')).toBe(false);
});
