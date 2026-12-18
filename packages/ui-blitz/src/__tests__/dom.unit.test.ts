/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { mountUi } from '@forgeax/engine-ui';
import { afterEach, describe, expect, it } from 'vitest';
import { createBlitzUi, UiDomError, type UiWasmHost } from '../index.js';
import { checkableHtml, checkableTrace } from './checkable-fixture.js';
import { required } from './fixture.js';
import { mountViewportAsset } from './mount-viewport-fixture.js';

const bytes = await readFile(new URL('../../pkg/ui_blitz_bg.wasm', import.meta.url));
const host: UiWasmHost = {
  readWasm: async () => bytes,
  instantiate: (imports) => WebAssembly.instantiate(bytes, imports as WebAssembly.Imports),
};
const live: Awaited<ReturnType<typeof createBlitzUi>>[] = [];
async function create(html: string, portableCheck = true) {
  const ui = await createBlitzUi({
    wasm: host,
    html,
    width: 100,
    height: 100,
    portableCheck,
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
describe('persistent real Blitz document', () => {
  it('paints SVG elements created through the document namespace API', async () => {
    const ui = await create('<style>body{margin:0}</style>');
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = ui.document.createElementNS(namespace, 'svg');
    const path = ui.document.createElementNS(namespace, 'path');
    svg.setAttribute('width', '80');
    svg.setAttribute('height', '80');
    svg.setAttribute('viewBox', '0 0 8 8');
    path.setAttribute('d', 'M1 1H3V3H1Z');
    path.setAttribute('fill', '#f00');
    svg.append(path);
    ui.document.body.append(svg);
    expect(svg.namespaceURI).toBe(namespace);
    expect(svg.getAttribute('viewBox')).toBe('0 0 8 8');
    expect(svg.getAttribute('viewbox')).toBeNull();
    const sample = (20 * 100 + 20) * 4;
    expect(ui.paint(0)?.slice(sample, sample + 4)).toEqual(Uint8Array.of(255, 0, 0, 255));
    path.remove();
    expect(ui.paint(1)?.[sample + 3]).toBe(0);
  });
  it('gives mounted percentage-height UI a real viewport and preserves scrolling', async () => {
    const ui = await create('<style>body{margin:0}</style>');
    const actions: string[] = [];
    const mounted = mountUi(mountViewportAsset, {
      root: ui.document.body,
      layer: 1,
      onAction: (name) => actions.push(name),
    });
    if (!mounted.ok) throw mounted.error;
    try {
      const viewport = required(mounted.value.host.shadowRoot?.querySelector('main'));
      const button = required(viewport.querySelector('button'));
      expect(viewport.getBoundingClientRect().height).toBe(100);
      expect(ui.elementFromPoint(20, 15)).toBe(button);
      button.click();
      expect(actions).toEqual(['save']);
      viewport.scrollTop = 60;
      expect(viewport.scrollTop).toBe(60);
      expect(button.getBoundingClientRect().y).toBe(-60);
    } finally {
      mounted.value.dispose();
    }
    expect(ui.document.body.children.length).toBe(0);
  });
  it('rejects browser-authored CSS before mutating the real native document', async () => {
    const ui = await create('<p>Existing UI</p>');
    const root = required(ui.document.body);
    const before = root.innerHTML;
    const result = mountUi(
      {
        guid: 'browser-css',
        sourcePath: 'hud.ui.html',
        html: '<p class="hud">HUD</p>',
        css: '.hud { text-overflow: ellipsis; position: sticky; }',
        browserExtensions: ['css'],
      },
      { root, layer: 1 },
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'invalid-environment',
        detail: {
          diagnostics: [expect.objectContaining({ actual: 'css', sourcePath: 'hud.ui.css' })],
        },
      },
    });
    expect(root.innerHTML).toBe(before);
  });
  it('keeps reset silent on focused editors without suppressing canceled or unrelated edits', async () => {
    const ui = await create('<form id=f></form><input form=f value=Initial><form id=other></form>');
    const form = required(ui.document.querySelector<HTMLFormElement>('#f'));
    const other = required(ui.document.querySelector<HTMLFormElement>('#other'));
    const input = required(ui.document.querySelector('input'));
    const events: string[] = [];
    for (const type of ['input', 'change', 'reset'])
      ui.document.addEventListener(type, () => events.push(type));
    input.value = 'Before focus';
    input.focus();
    ui.input.text('Draft');
    form.reset();
    input.blur();
    expect(input.value).toBe('Initial');
    expect(events).toEqual(['input', 'reset']);
    events.length = 0;
    input.focus();
    ui.input.text('Keep draft');
    form.addEventListener('reset', (event) => event.preventDefault(), { once: true });
    form.reset();
    input.blur();
    expect(input.value).toBe('Keep draft');
    expect(events).toEqual(['input', 'reset', 'change']);
    events.length = 0;
    input.focus();
    ui.input.text('Other draft');
    other.reset();
    input.blur();
    expect(events).toEqual(['input', 'reset', 'change']);
  });
  it('cancels recursive form resets and stops after a reset callback retires the UI', async () => {
    const ui = await create('<form><input value=Initial><button type=reset>Reset</button></form>');
    const form = required(ui.document.querySelector('form'));
    const input = required(ui.document.querySelector('input'));
    input.value = 'Edited';
    let resets = 0;
    form.addEventListener(
      'reset',
      (event) => {
        resets++;
        form.reset();
        event.preventDefault();
      },
      { once: true },
    );
    form.reset();
    expect(resets).toBe(1);
    expect(input.value).toBe('Edited');
    form.addEventListener('reset', () => ui.dispose(), { once: true });
    expect(() => form.reset()).not.toThrow();
  });
  it('blocks submission of an empty required textarea until its current value is filled', async () => {
    const ui = await create(
      '<form><textarea required></textarea><button>Send feedback</button></form>',
    );
    const form = required(ui.document.querySelector('form'));
    const details = required(ui.document.querySelector('textarea'));
    let submissions = 0;
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submissions++;
    });
    form.requestSubmit();
    expect(submissions).toBe(0);
    expect(ui.document.activeElement).toBe(details);
    expect(details.checkValidity()).toBe(false);
    details.value = 'The controls respond.\nThe scene is visible.';
    form.requestSubmit();
    expect(submissions).toBe(1);
  });
  it('retains native checked state and radio scope through script and canceled activation', async () => {
    const ui = await create(checkableHtml);
    const result = checkableTrace(ui.document);
    expect(result.states[0]).toEqual({
      check: [true, true, true],
      radios: [true, false, true, true],
      peer: true,
    });
    expect(result.states.at(-1)).toEqual({
      check: [false, false, false],
      radios: [true, false, true, true],
      peer: true,
    });
    expect(result.unnamed).toEqual([true, true]);
    expect(result.booleanAttribute).toEqual([true, false]);
    expect(result.trace.filter((event) => (event as unknown[])[1] === 'input')).toHaveLength(3);
    const text = ui.document.createElement('input');
    expect(() => {
      text.checked = true;
    }).toThrow(UiDomError);
  });
  it('delivers checkbox changes to a replaceable onchange handler in a shadow root', async () => {
    const ui = await create('<div id="host"></div>');
    const shadow = required(ui.document.querySelector('#host')).attachShadow({ mode: 'open' });
    shadow.innerHTML = '<label><input type="checkbox">Accept</label>';
    const checkbox = required(shadow.querySelector('input'));
    const changes: [string, boolean][] = [];
    checkbox.addEventListener('change', () => changes.push(['before', checkbox.checked]));
    checkbox.onchange = () => changes.push(['replaced', checkbox.checked]);
    checkbox.addEventListener('change', () => changes.push(['after', checkbox.checked]));
    checkbox.onchange = function (event) {
      expect(this).toBe(checkbox);
      expect(event.currentTarget).toBe(checkbox);
      changes.push(['property', checkbox.checked]);
    };

    required(shadow.querySelector('label')).click();
    expect(changes).toEqual([
      ['before', true],
      ['property', true],
      ['after', true],
    ]);

    checkbox.onchange = null;
    checkbox.click();
    expect(changes.slice(3)).toEqual([
      ['before', false],
      ['after', false],
    ]);
  });
  it('rejects unsupported DOM/CSS atomically with positioned diagnostics', async () => {
    const ui = await create('<style>body{margin:0}</style><main><span>kept</span></main>');
    const main = required(ui.document.querySelector('main'));
    main.style.width = '24px';
    const previous = main.innerHTML;
    for (const mutation of [
      () => {
        main.style.width = 'red';
      },
      () => main.style.setProperty('made-up-property', '1'),
      () => {
        main.style.cssText = 'width:12px;backdrop-filter:blur(4px)';
      },
      () => {
        main.innerHTML = '<input type="file">';
      },
      ...['focus-within'].map((pseudo) => () => {
        main.innerHTML = `<style>button:${pseudo}{outline:2px solid blue}</style><button>Go</button>`;
      }),
      () => ui.document.createElement('slot'),
      () => main.setAttribute('onclick', 'run()'),
    ]) {
      let error: unknown;
      try {
        mutation();
      } catch (cause) {
        error = cause;
      }
      expect(error).toBeInstanceOf(UiDomError);
      if (!(error instanceof UiDomError)) throw new Error('Expected UiDomError');
      expect(error.diagnostics[0]?.hint).toBeTruthy();
      expect(error.diagnostics[0]?.sourceRange.end).toBeGreaterThan(
        error.diagnostics[0]?.sourceRange.start ?? 0,
      );
      expect(main.innerHTML).toBe(previous);
      expect(main.style.width).toBe('24px');
    }
    const style = ui.document.createElement('style');
    style.textContent = 'main{width:30px}';
    ui.document.head.append(style);
    expect(() => {
      style.textContent = 'main{width:red}';
    }).toThrow(UiDomError);
    expect(style.textContent).toBe('main{width:30px}');
    expect(() => style.appendChild(ui.document.createTextNode('main{width:red}'))).toThrow(
      UiDomError,
    );
    expect(style.textContent).toBe('main{width:30px}');
    const table = ui.document.createElement('table');
    table.innerHTML = '<tbody><tr><td>Cell</td></tr></tbody>';
    required(table.querySelector('tbody')).innerHTML = '<tr><td>Replacement</td></tr>';
    expect(table.textContent).toBe('Replacement');
    const input = ui.document.createElement('input');
    input.type = 'number';
    expect(() => {
      input.type = 'file';
    }).toThrow(UiDomError);
    expect(input.type).toBe('number');
  });

  it('validates the initial document before creating its native state', async () => {
    await expect(create('<style>main{width:red}</style><main></main>')).rejects.toMatchObject({
      code: 'ui-dom-operation-failed',
      operation: 'createBlitzUi',
      diagnostics: [
        expect.objectContaining({ code: 'css-invalid-value', sourcePath: '<ui-document>' }),
      ],
    });
  });
  it('mounts the ordinary UiAsset and delegates actions without browser globals', async () => {
    const ui = await create('<style>body{margin:0}</style>');
    const actions: string[] = [];
    const result = mountUi(
      {
        guid: 'mounted-ui',
        html: '<button data-ui-action="save">Save</button>',
        css: ':host{display:block}button{pointer-events:auto;width:80px;height:30px}',
      },
      { root: ui.document.body, layer: 1, onAction: (name) => actions.push(name) },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw result.error;
    const { host, signal } = result.value;
    const button = required(required(host.shadowRoot).querySelector('button'));
    expect(button.getBoundingClientRect().width).toBe(80);
    expect(ui.document.querySelector('button')).toBeNull();
    expect(ui.elementFromPoint(10, 10)).toBe(button);
    button.click();
    expect(actions).toEqual(['save']);
    result.value.dispose();
    result.value.dispose();
    expect(signal.aborted).toBe(true);
    expect(host.isConnected).toBe(false);
    button.click();
    expect(actions).toEqual(['save']);
  });
  it('owns open shadow trees, isolates styles and applies dynamic :host state', async () => {
    const ui = await create(
      '<style>body{margin:0}span{display:block;width:90px;height:10px;background:red}</style><section></section><aside></aside><span>outside</span>',
    );
    const host = required(ui.document.querySelector('section'));
    const other = required(ui.document.querySelector('aside'));
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<style>:host{display:block;width:60px}span{display:block;width:20px;height:10px;background:blue}:host(.wide) span{width:40px}</style><span>inside</span>';
    const second = other.attachShadow({ mode: 'open' });
    second.innerHTML =
      '<style>:host{display:block}span{display:block;width:30px;height:10px;background:green}</style><span>other</span>';
    const child = required(shadow.querySelector('span'));
    expect(shadow).toBe(host.shadowRoot);
    expect(shadow.host).toBe(host);
    expect(shadow.parentNode).toBeNull();
    expect(child.parentNode).toBe(shadow);
    expect(child.getRootNode()).toBe(shadow);
    expect(child.getRootNode({ composed: true })).toBe(ui.document);
    expect(child.isConnected).toBe(true);
    expect(ui.document.querySelectorAll('span')).toHaveLength(1);
    expect(child.getBoundingClientRect().width).toBe(20);
    expect(required(second.querySelector('span')).getBoundingClientRect().width).toBe(30);
    expect(required(ui.document.querySelector('span')).getBoundingClientRect().width).toBe(90);
    host.classList.add('wide');
    expect(child.getBoundingClientRect().width).toBe(40);
    host.remove();
    expect(child.isConnected).toBe(false);
    ui.document.body.append(host);
    expect(child.isConnected).toBe(true);
    expect(shadow.querySelector('span')).toBe(child);
  });
  it('reads changed Grid tracks immediately and returns owned pixels only when changed', async () => {
    const ui = await create(
      '<style>body{margin:0;display:grid;grid-template-columns:1fr 1fr;height:100px}section{background:red}aside{background:blue}</style><section></section><aside></aside>',
    );
    const section = required(ui.document.querySelector('section'));
    expect(section.ownerDocument).toBe(ui.document);
    expect(section.getRootNode()).toBe(ui.document);
    const aside = required(ui.document.querySelector('aside'));
    expect(aside.getBoundingClientRect().x).toBe(50);
    const first = required(ui.paint(0));
    expect(Array.from(first.slice(4 * 2525, 4 * 2525 + 4))).toEqual([255, 0, 0, 255]);
    expect(ui.paint(1)).toBeNull();
    ui.document.body.style.gridTemplateColumns = '3fr 1fr';
    expect(aside.getBoundingClientRect().x).toBe(75);
    expect(ui.document.querySelector('section')).toBe(section);
    expect(ui.paint(2)).not.toBeNull();
    expect(Array.from(first.slice(4 * 2525, 4 * 2525 + 4))).toEqual([255, 0, 0, 255]);
    ui.dispose();
    expect(() => section.getBoundingClientRect()).toThrow('UI DOM operation failed');
  });
  it('stops rasterizing a hidden loading animation and restarts it when shown', async () => {
    const ui = await create(
      '<style>body{margin:0}#loading{position:absolute;inset:0}#spinner{position:absolute;left:30px;top:30px;width:30px;height:10px;background:red;animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}</style><canvas></canvas><section id="loading"><div id="spinner"></div></section>',
    );
    const loading = required(ui.document.querySelector<HTMLElement>('#loading'));
    const spinner = required(ui.document.querySelector('#spinner'));
    const first = required(ui.paint(0));
    expect(required(ui.paint(250))).not.toEqual(first);
    loading.style.display = 'none';
    required(ui.paint(300));
    expect(ui.paint(400) === null).toBe(true);
    expect(ui.paint(1400) === null).toBe(true);
    expect(ui.document.querySelector('#spinner')).toBe(spinner);
    loading.style.display = 'block';
    const restarted = required(ui.paint(1500));
    expect(required(ui.paint(1750))).not.toEqual(restarted);
  });
  it('preserves detached references and source attributes across dynamic replacement', async () => {
    const ui = await create('<main><span>retained</span></main>');
    const main = required(ui.document.querySelector('main'));
    const span = required(main.firstElementChild);
    main.innerHTML = '<b>new</b>';
    expect(span.textContent).toBe('retained');
    expect(span.parentNode).toBeNull();
    main.append(span);
    expect(main.textContent).toBe('newretained');
    expect(main.querySelector('span')).toBe(span);
    const input = ui.document.createElement('input');
    input.type = 'number';
    input.value = '3.25';
    input.setAttribute('value', '8');
    main.append(input);
    expect(input.value).toBe('3.25');
    expect(input.getAttribute('value')).toBe('8');
  });
  it('supports required/range/step validity and cancellable default submit', async () => {
    const ui = await create('<form><button>Generate</button></form>');
    const form = required(ui.document.querySelector('form'));
    const button = required(form.querySelector('button'));
    const input = ui.document.createElement('input');
    input.type = 'number';
    input.name = 'radius';
    input.required = true;
    input.min = '0.1';
    input.max = '2';
    input.step = '0.05';
    form.insertBefore(input, button);
    const submitted: number[] = [];
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submitted.push(input.valueAsNumber);
    });
    for (const [value, invalid] of [
      ['', 'valueMissing'],
      ['0.05', 'rangeUnderflow'],
      ['3', 'rangeOverflow'],
      ['0.12', 'stepMismatch'],
    ] as const) {
      input.value = value;
      expect(input.validity[invalid]).toBe(true);
      button.click();
      expect(submitted).toEqual([]);
    }
    input.value = '0.35';
    expect(form.reportValidity()).toBe(true);
    button.click();
    expect(submitted).toEqual([0.35]);
    button.disabled = true;
    button.click();
    expect(submitted).toEqual([0.35]);
    input.value = 'Infinity';
    expect(input.value).toBe('');
    expect(input.valueAsNumber).toBeNaN();
  });
  it('snapshots event paths, runs nested dispatch separately and preserves event identity', async () => {
    const ui = await create('<main><button>Go</button></main>');
    const main = required(ui.document.querySelector('main'));
    const button = required(main.querySelector('button'));
    const event = new Event('work', { bubbles: true, cancelable: true });
    const observed: string[] = [];
    main.addEventListener(
      'work',
      () => {
        observed.push('capture');
        button.remove();
      },
      { capture: true },
    );
    button.addEventListener('nested', () => {
      button.textContent = 'nested';
      observed.push('nested');
    });
    button.addEventListener('work', (current) => {
      expect(current).toBe(event);
      expect(current.composedPath()).toContain(main);
      button.dispatchEvent(new Event('nested'));
      expect(button.textContent).toBe('nested');
      current.preventDefault();
      observed.push('target');
    });
    main.addEventListener('work', () => observed.push('bubble'));
    expect(button.dispatchEvent(event)).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    expect(observed).toEqual(['capture', 'nested', 'target', 'bubble']);
  });
  it('removes abort and once listeners before later and nested dispatch', async () => {
    const ui = await create('<button>Go</button>');
    const button = required(ui.document.querySelector('button'));
    const abort = new AbortController();
    let count = 0;
    button.addEventListener(
      'work',
      () => {
        count++;
        button.dispatchEvent(new Event('work'));
      },
      { once: true },
    );
    button.addEventListener('work', () => count++, { signal: abort.signal });
    abort.abort();
    button.dispatchEvent(new Event('work'));
    expect(count).toBe(1);
  });
});

it('runs native pointer, string editing, default submit, label focus and disabled controls', async () => {
  const ui = await create(
    '<style>body{margin:0}section{width:100px}button,input,label{display:block;width:80px;height:20px}</style><section></section>',
  );
  const shadow = required(ui.document.querySelector('section')).attachShadow({ mode: 'open' });
  shadow.innerHTML =
    '<style>label,input,button{display:block;width:80px;height:20px}</style><form><label for="radius">Radius</label><input id="radius" type="number" required min="0.1" max="2" step="0.05"><button>Generate</button></form>';
  const label = required(shadow.querySelector('label'));
  const field = required(shadow.querySelector('input'));
  const button = required(shadow.querySelector('button'));
  const form = required(shadow.querySelector('form'));
  const submissions: number[] = [];
  const edits: string[] = [];
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submissions.push(field.valueAsNumber);
  });
  field.addEventListener('input', () => {
    edits.push(field.value);
  });
  const tap = (node: Element) => {
    const rect = node.getBoundingClientRect();
    ui.input.pointer({ phase: 'down', pointerId: 1, x: rect.x + 5, y: rect.y + 5 });
    ui.input.pointer({ phase: 'up', pointerId: 1, x: rect.x + 5, y: rect.y + 5 });
  };
  tap(label);
  expect(shadow.activeElement).toBe(field);
  expect(ui.input.focusedText()).toMatchObject({ type: 'number', value: '' });
  ui.input.text('1e');
  expect(field.value).toBe('');
  expect(field.validity.badInput).toBe(true);
  ui.input.confirm();
  expect(submissions).toEqual([]);
  ui.input.text('0.35');
  ui.input.confirm();
  expect(submissions).toEqual([0.35]);
  expect(edits).toEqual(['', '0.35']);
  button.disabled = true;
  tap(button);
  expect(submissions).toEqual([0.35]);
  button.disabled = false;
  button.focus();
  ui.input.key({ type: 'keydown', key: 'Enter' });
  ui.input.key({ type: 'keydown', key: ' ' });
  expect(submissions).toEqual([0.35, 0.35]);
  ui.input.key({ type: 'keyup', key: ' ' });
  expect(submissions).toEqual([0.35, 0.35, 0.35]);
  ui.input.cancel();
  expect(ui.input.ownsInput()).toBe(false);
});

it('cancels a touch click when dragging an overflow panel and dispatches scroll changes', async () => {
  const ui = await create(
    '<style>body{margin:0}section{width:90px;height:80px;overflow:auto}button{display:block;width:80px;height:40px}div{height:200px}</style><section><button>Generate</button><div></div></section>',
  );
  const section = required(ui.document.querySelector('section'));
  const button = required(ui.document.querySelector('button'));
  let clicks = 0,
    scrolls = 0,
    cancels = 0;
  button.addEventListener('click', () => {
    clicks++;
  });
  button.addEventListener('pointercancel', () => {
    cancels++;
  });
  section.addEventListener('scroll', () => {
    scrolls++;
  });
  ui.input.pointer({ phase: 'down', pointerId: 1, x: 20, y: 30 });
  ui.input.pointer({ phase: 'move', pointerId: 1, x: 20, y: 10 });
  ui.input.pointer({ phase: 'up', pointerId: 1, x: 20, y: 10 });
  expect(section.scrollTop).toBe(20);
  expect([clicks, scrolls, cancels]).toEqual([0, 1, 1]);
  expect(ui.input.wheel({ x: 20, y: 60, deltaX: 0, deltaY: 30 })).toBe(true);
  expect(section.scrollTop).toBe(50);
});

it('routes multi-touch pointer capture and auto-releases on pointerup', async () => {
  const ui = await create(
    '<style>html,body{margin:0;padding:0;width:100px;height:100px}.z{position:fixed;top:0;bottom:0;width:50px;touch-action:none}#left{left:0}#right{right:0}</style>' +
      '<div id="left" class="z"><div id="knob" style="width:20px;height:20px"></div></div>' +
      '<div id="right" class="z"></div>',
  );
  const left = ui.document.getElementById('left') as unknown as {
    addEventListener: Element['addEventListener'];
    setPointerCapture(id: number): void;
    releasePointerCapture(id: number): void;
    hasPointerCapture(id: number): boolean;
  };
  const right = ui.document.getElementById('right') as unknown as {
    addEventListener: Element['addEventListener'];
    setPointerCapture(id: number): void;
    hasPointerCapture(id: number): boolean;
  };
  const log: string[] = [];

  left.addEventListener('pointerdown', (e) => {
    const pe = e as PointerEvent;
    left.setPointerCapture(pe.pointerId);
    log.push(`L:down:${pe.pointerId}:cap=${left.hasPointerCapture(pe.pointerId)}`);
  });
  left.addEventListener('gotpointercapture', (e) => {
    log.push(`L:got:${(e as PointerEvent).pointerId}`);
  });
  left.addEventListener('pointermove', (e) => {
    const pe = e as PointerEvent;
    log.push(`L:move:${pe.pointerId}:${pe.clientX},${pe.clientY}`);
  });
  left.addEventListener('pointerup', (e) => {
    log.push(`L:up:${(e as PointerEvent).pointerId}`);
  });
  left.addEventListener('lostpointercapture', (e) => {
    log.push(`L:lost:${(e as PointerEvent).pointerId}`);
  });
  right.addEventListener('pointerdown', (e) => {
    const pe = e as PointerEvent;
    right.setPointerCapture(pe.pointerId);
    log.push(`R:down:${pe.pointerId}`);
  });
  right.addEventListener('pointermove', (e) => {
    const pe = e as PointerEvent;
    log.push(`R:move:${pe.pointerId}:${pe.clientX},${pe.clientY}`);
  });

  // Finger 1 hits child #knob inside #left; #left captures pointer 1 and receives moves even over #right.
  ui.input.pointer({ phase: 'down', pointerId: 1, x: 10, y: 10, pointerType: 'touch' });
  // Finger 2 touches #right simultaneously (independent multi-touch).
  ui.input.pointer({ phase: 'down', pointerId: 2, x: 75, y: 40, pointerType: 'touch' });
  ui.input.pointer({ phase: 'move', pointerId: 1, x: 80, y: 70, pointerType: 'touch' });
  ui.input.pointer({ phase: 'move', pointerId: 2, x: 60, y: 30, pointerType: 'touch' });
  ui.input.pointer({ phase: 'up', pointerId: 1, x: 80, y: 70, pointerType: 'touch' });
  expect(left.hasPointerCapture(1)).toBe(false);
  expect(right.hasPointerCapture(2)).toBe(true);
  ui.input.pointer({ phase: 'up', pointerId: 2, x: 60, y: 30, pointerType: 'touch' });
  expect(right.hasPointerCapture(2)).toBe(false);

  expect(log).toEqual([
    'L:got:1',
    'L:down:1:cap=true',
    'R:down:2',
    'L:move:1:80,70',
    'R:move:2:60,30',
    'L:up:1',
    'L:lost:1',
  ]);
  expect(() => left.setPointerCapture(999)).toThrow(UiDomError);
});

it('supports HTMLDialogElement show, showModal, close, returnValue, oncancel, and onclose', async () => {
  const ui = await create(
    '<main><dialog id="d"><p>Hello</p></dialog><div id="other"></div></main>',
    false,
  );
  const dialog = required(ui.document.querySelector('#d')) as HTMLDialogElement;
  const other = required(ui.document.querySelector('#other')) as unknown as HTMLDialogElement;
  const events: string[] = [];

  expect(dialog.open).toBe(false);
  expect(dialog.returnValue).toBe('');
  expect(dialog.getBoundingClientRect().height).toBe(0);

  dialog.oncancel = () => {
    events.push('cancel');
  };
  dialog.onclose = () => {
    events.push(`close:${dialog.returnValue}`);
  };

  dialog.showModal();
  expect(dialog.open).toBe(true);
  expect(dialog.hasAttribute('open')).toBe(true);
  expect(dialog.getBoundingClientRect().height).toBeGreaterThan(0);

  dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  dialog.close('confirm');
  expect(dialog.open).toBe(false);
  expect(dialog.hasAttribute('open')).toBe(false);
  expect(dialog.returnValue).toBe('confirm');
  expect(events).toEqual(['cancel', 'close:confirm']);

  // Calling close() on an already closed dialog is a no-op and does not fire another close event.
  dialog.close('ignored');
  expect(dialog.returnValue).toBe('confirm');
  expect(events).toEqual(['cancel', 'close:confirm']);

  dialog.show();
  expect(dialog.open).toBe(true);
  dialog.close();
  expect(dialog.open).toBe(false);
  expect(dialog.returnValue).toBe('confirm');

  const detached = ui.document.createElement('dialog') as HTMLDialogElement;
  expect(() => detached.showModal()).toThrow(UiDomError);
  expect(() => other.show()).toThrow(UiDomError);
  expect(() => other.showModal()).toThrow(UiDomError);
  expect(() => other.close()).toThrow(UiDomError);
});

it('paints and hits a shadow dialog above positioned siblings while it is modal', async () => {
  const ui = await create('<main></main>', false);
  const shadow = required(ui.document.querySelector('main')).attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      #under { position: absolute; inset: 0; width: 100%; height: 100%;
        z-index: 2147483647; background: red; border: 0; }
      dialog { width: 40px; height: 30px; padding: 0; border: 0; background: white; }
      dialog::backdrop { background: rgb(0 0 0 / 50%); }
    </style>
    <button id="under"></button>
    <dialog><button id="cancel"></button></dialog>
  `;
  const under = required(shadow.querySelector<HTMLButtonElement>('#under'));
  const dialog = required(shadow.querySelector<HTMLDialogElement>('dialog'));
  const cancel = required(shadow.querySelector<HTMLButtonElement>('#cancel'));
  under.focus();
  dialog.showModal();
  expect(dialog.matches(':modal')).toBe(true);
  const rect = cancel.getBoundingClientRect();
  expect(ui.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)).toBe(cancel);
  expect(ui.elementFromPoint(2, 2)).not.toBe(under);
  const pixels = required(ui.paint(0));
  const offset = (50 * 100 + 50) * 4;
  expect(pixels.slice(offset, offset + 4)).toEqual(Uint8Array.of(255, 255, 255, 255));
  expect(pixels[0]).toBeLessThan(255);
  expect(shadow.activeElement).toBe(cancel);
  dialog.close();
  expect(shadow.activeElement).toBe(under);
  expect(ui.elementFromPoint(2, 2)).toBe(under);
  dialog.showModal();
  dialog.remove();
  expect(ui.elementFromPoint(2, 2)).toBe(under);
});

it('supports ShadowRoot.getElementById, DocumentFragment.getElementById, document.fonts, and HTMLTableElement.tBodies', async () => {
  const ui = await create(
    '<div id="dup">light</div><div id="host"></div><table id="tbl"><tfoot><tr id="f1"><td>foot</td></tr></tfoot><thead><tr id="h1"><th>head</th></tr></thead><tbody id="b1"><tr id="r1"><td>a</td><td>b</td></tr></tbody><tbody id="b2"><tr id="r2"><td>c</td></tr></tbody></table><textarea id="ta" rows="5"></textarea>',
    false,
  );

  // 1. ShadowRoot.getElementById & DocumentFragment.getElementById
  const hostEl = required(ui.document.getElementById('host'));
  const shadow = hostEl.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<span id="dup">shadow</span><b id="only-shadow">ok</b>';
  expect(shadow.getElementById('dup')?.textContent).toBe('shadow');
  expect(shadow.getElementById('only-shadow')?.textContent).toBe('ok');
  expect(shadow.getElementById('host')).toBeNull();
  expect(ui.document.getElementById('dup')?.textContent).toBe('light');
  expect(ui.document.getElementById('only-shadow')).toBeNull();

  const frag = ui.document.createDocumentFragment();
  const fragChild = ui.document.createElement('span');
  fragChild.id = 'in-frag';
  frag.append(fragChild);
  expect(frag.getElementById('in-frag')).toBe(fragChild);
  expect(frag.getElementById('missing')).toBeNull();

  // 2. document.fonts (FontFaceSet EventTarget + ready + addFont loadingdone)
  const fonts = ui.document.fonts;
  expect(fonts).toBeDefined();
  expect(fonts.status).toBe('loaded');
  expect(await fonts.ready).toBe(fonts);
  expect(fonts.check('16px sans-serif')).toBe(true);
  expect(await fonts.load('16px sans-serif')).toEqual([]);
  let doneEvents = 0;
  const onDone = () => {
    doneEvents += 1;
  };
  fonts.addEventListener('loadingdone', onDone);
  ui.addFont(new Uint8Array());
  expect(doneEvents).toBe(1);
  fonts.removeEventListener('loadingdone', onDone);
  ui.addFont(new Uint8Array());
  expect(doneEvents).toBe(1);

  // 3. HTMLTableElement.tBodies / tHead / tFoot / rows / cells + textarea.rows
  const table = required(ui.document.getElementById('tbl')) as HTMLTableElement;
  expect(table.tBodies.length).toBe(2);
  expect(table.tBodies[0]?.id).toBe('b1');
  expect(table.tBodies[1]?.id).toBe('b2');
  expect(table.tHead?.querySelector('tr')?.id).toBe('h1');
  expect(table.tFoot?.querySelector('tr')?.id).toBe('f1');
  expect(Array.from(table.rows).map((r) => r.id)).toEqual(['h1', 'r1', 'r2', 'f1']);
  expect(Array.from(required(table.tBodies[0]).rows).map((r) => r.id)).toEqual(['r1']);
  expect(table.rows[1]?.cells.length).toBe(2);
  const ta = required(ui.document.getElementById('ta')) as HTMLTextAreaElement;
  expect(ta.rows).toBe(5);
});

it('supports standard HTML IDL event handler properties including onsubmit, oninput, keyboard, focus, pointer, mouse, and wheel', async () => {
  const ui = await create(
    '<form id="f"><input id="nick" value="Runner01" /><button id="go" type="submit">Continue</button></form>',
  );
  const form = required(ui.document.getElementById('f')) as HTMLFormElement;
  const input = required(ui.document.getElementById('nick')) as HTMLInputElement;
  const button = required(ui.document.getElementById('go')) as HTMLButtonElement;

  const log: string[] = [];
  expect(form.onsubmit).toBeNull();
  form.onsubmit = (e) => {
    e.preventDefault();
    log.push(`submit:${input.value}`);
  };
  input.oninput = () => {
    log.push(`input:${input.value}`);
  };
  input.onkeydown = (e) => {
    log.push(`keydown:${(e as KeyboardEvent).code}`);
  };
  input.onkeyup = (e) => {
    log.push(`keyup:${(e as KeyboardEvent).code}`);
  };
  input.onkeypress = (e) => {
    log.push(`keypress:${(e as KeyboardEvent).code}`);
  };
  input.onfocus = () => {
    log.push('focus');
  };
  input.onblur = () => {
    log.push('blur');
  };
  button.onpointerdown = () => {
    log.push('pointerdown');
  };
  button.onpointermove = () => {
    log.push('pointermove');
  };
  button.onpointerup = () => {
    log.push('pointerup');
  };
  button.onpointercancel = () => {
    log.push('pointercancel');
  };
  button.onmousedown = () => {
    log.push('mousedown');
  };
  button.onmouseup = () => {
    log.push('mouseup');
  };
  button.onmousemove = () => {
    log.push('mousemove');
  };
  button.onwheel = () => {
    log.push('wheel');
    return false;
  };

  // Click submit button -> triggers form.onsubmit
  button.click();
  // Text input via Blitz input -> triggers input.oninput
  input.focus();
  ui.input.text('UbpaTest');
  input.blur();
  // Direct event dispatches for keyboard, pointer, mouse, and wheel
  input.dispatchEvent(Object.assign(new Event('keydown'), { code: 'Enter' }));
  input.dispatchEvent(Object.assign(new Event('keypress'), { code: 'Enter' }));
  input.dispatchEvent(Object.assign(new Event('keyup'), { code: 'Enter' }));
  button.dispatchEvent(new Event('pointerdown'));
  button.dispatchEvent(new Event('pointermove'));
  button.dispatchEvent(new Event('pointerup'));
  button.dispatchEvent(new Event('pointercancel'));
  button.dispatchEvent(new Event('mousedown'));
  button.dispatchEvent(new Event('mousemove'));
  button.dispatchEvent(new Event('mouseup'));
  const wheelEvent = new Event('wheel', { cancelable: true });
  button.dispatchEvent(wheelEvent);
  expect(wheelEvent.defaultPrevented).toBe(true);

  expect(log).toEqual([
    'submit:Runner01',
    'focus',
    'input:UbpaTest',
    'blur',
    'keydown:Enter',
    'keypress:Enter',
    'keyup:Enter',
    'pointerdown',
    'pointermove',
    'pointerup',
    'pointercancel',
    'mousedown',
    'mousemove',
    'mouseup',
    'wheel',
  ]);

  // Replacement and null removal work cleanly
  form.onsubmit = () => {
    log.push('submit:replaced');
  };
  button.click();
  form.onsubmit = null;
  expect(form.onsubmit).toBeNull();
  button.click();
  expect(log.slice(-2)).toEqual(['wheel', 'submit:replaced']);
});

it('invalidates cached select.options on detached option removal and optgroup mutations', async () => {
  const ui = await create('<div></div>');
  const select = ui.document.createElement('select');
  const alpha = ui.document.createElement('option');
  alpha.value = 'a';
  alpha.textContent = 'Alpha';
  const beta = ui.document.createElement('option');
  beta.value = 'b';
  beta.textContent = 'Beta';
  const group = ui.document.createElement('optgroup');
  const gamma = ui.document.createElement('option');
  gamma.value = 'c';
  gamma.textContent = 'Gamma';
  group.append(gamma);
  select.append(alpha, beta, group);

  expect(Array.from(select.options, (opt) => opt.value)).toEqual(['a', 'b', 'c']);
  beta.remove();
  expect(Array.from(select.options, (opt) => opt.value)).toEqual(['a', 'c']);
  gamma.remove();
  expect(Array.from(select.options, (opt) => opt.value)).toEqual(['a']);
});

it('retires activeElement and input ownership immediately when ancestor becomes hidden or display:none', async () => {
  const ui = await create(
    '<style>.collapsed{display:none}</style><section id="panel"><button id="close" type="button">Close</button><input id="field"></section>',
  );
  const panel = required(ui.document.querySelector<HTMLElement>('#panel'));
  const close = required(ui.document.querySelector<HTMLButtonElement>('#close'));
  const field = required(ui.document.querySelector<HTMLInputElement>('#field'));

  close.focus();
  expect(ui.document.activeElement).toBe(close);
  expect(ui.input.ownsInput()).toBe(true);
  panel.hidden = true;
  expect(ui.document.activeElement).toBe(ui.document.body);
  expect(ui.input.ownsInput()).toBe(false);

  panel.hidden = false;
  field.focus();
  expect(ui.document.activeElement).toBe(field);
  expect(ui.input.ownsInput()).toBe(true);
  panel.style.display = 'none';
  expect(ui.document.activeElement).toBe(ui.document.body);
  expect(ui.input.ownsInput()).toBe(false);

  panel.style.removeProperty('display');
  close.focus();
  expect(ui.document.activeElement).toBe(close);
  panel.classList.add('collapsed');
  expect(ui.document.activeElement).toBe(ui.document.body);
  expect(ui.input.ownsInput()).toBe(false);
});

it('supports W3C DOM Level 2 *AttributeNS methods including SVG xlink:href', async () => {
  const ui = await create('<div id="s"></div>');
  const host = required(ui.document.querySelector('#s'));
  const svg = ui.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const img = ui.document.createElementNS('http://www.w3.org/2000/svg', 'image');
  svg.appendChild(img);
  host.appendChild(svg);
  img.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', 'data:image/png;base64,AA==');
  expect(img.hasAttributeNS('http://www.w3.org/1999/xlink', 'href')).toBe(true);
  expect(img.getAttributeNS('http://www.w3.org/1999/xlink', 'href')).toBe(
    'data:image/png;base64,AA==',
  );
  expect(img.getAttribute('xlink:href')).toBe('data:image/png;base64,AA==');
  expect(img.getAttribute('href')).toBe('data:image/png;base64,AA==');
  img.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
  expect(img.getAttribute('href')).toBeNull();
  expect(img.getAttribute('xlink:href')).toBeNull();
  expect(img.hasAttributeNS('http://www.w3.org/1999/xlink', 'href')).toBe(false);
});

it('retargets document.elementFromPoint and shadowRoot.elementFromPoint per WHATWG DOM §4.2.5', async () => {
  const ui = await create(
    '<style>html,body{margin:0;padding:0;width:100px;height:100px}#outer,#peer,#light{display:block;width:100px;height:30px}</style>' +
      '<div id="outer"></div><div id="peer"></div><div id="light"></div>',
  );
  const outerHost = required(ui.document.getElementById('outer'));
  const peerHost = required(ui.document.getElementById('peer'));
  const lightEl = required(ui.document.getElementById('light'));

  const outerShadow = outerHost.attachShadow({ mode: 'open' });
  outerShadow.innerHTML =
    '<style>#inner-host,#outer-leaf{display:inline-block;width:40px;height:30px;vertical-align:top}</style>' +
    '<div id="inner-host"></div><div id="outer-leaf"></div>';
  const innerHost = required(outerShadow.getElementById('inner-host'));
  const outerLeaf = required(outerShadow.getElementById('outer-leaf'));

  const innerShadow = innerHost.attachShadow({ mode: 'open' });
  innerShadow.innerHTML =
    '<style>#deep{display:block;width:40px;height:30px}</style><div id="deep"></div>';
  const deepEl = required(innerShadow.getElementById('deep'));

  const peerShadow = peerHost.attachShadow({ mode: 'open' });
  peerShadow.innerHTML =
    '<style>#peer-leaf{display:block;width:100px;height:30px}</style><div id="peer-leaf"></div>';
  const peerLeaf = required(peerShadow.getElementById('peer-leaf'));

  // Point (10, 10) hits #deep inside innerShadow -> innerHost -> outerShadow -> outerHost.
  expect(ui.elementFromPoint(10, 10)).toBe(deepEl);
  expect(ui.document.elementFromPoint(10, 10)).toBe(outerHost);
  expect(outerShadow.elementFromPoint(10, 10)).toBe(innerHost);
  expect(innerShadow.elementFromPoint(10, 10)).toBe(deepEl);
  expect(peerShadow.elementFromPoint(10, 10)).toBe(outerHost);

  // Point (60, 10) hits #outer-leaf inside outerShadow.
  expect(ui.document.elementFromPoint(60, 10)).toBe(outerHost);
  expect(outerShadow.elementFromPoint(60, 10)).toBe(outerLeaf);
  expect(innerShadow.elementFromPoint(60, 10)).toBe(outerLeaf);

  // Point (10, 45) hits #peer-leaf inside sibling peerShadow.
  expect(ui.document.elementFromPoint(10, 45)).toBe(peerHost);
  expect(outerShadow.elementFromPoint(10, 45)).toBe(peerHost);
  expect(peerShadow.elementFromPoint(10, 45)).toBe(peerLeaf);

  // Point (10, 75) hits light DOM #light.
  expect(ui.document.elementFromPoint(10, 75)).toBe(lightEl);
  expect(outerShadow.elementFromPoint(10, 75)).toBe(lightEl);
  expect(innerShadow.elementFromPoint(10, 75)).toBe(lightEl);
});
