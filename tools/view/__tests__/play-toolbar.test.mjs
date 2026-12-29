import assert from 'node:assert/strict';
import { it } from 'node:test';
import { getRendererHealth } from '@forgeax/view-workspace-core/renderer-health';
import { mountPlayToolbar } from '../packages/view-plugin-viewport/src/play-toolbar.ts';
import { setLocale } from '../packages/view-plugin-viewport/src/i18n/index.ts';

function fixture({ state = { project: { id: 'project' }, play: null }, call } = {}) {
  setLocale('en');
  const createElement = () => ({
    children: [], style: {}, dataset: {}, listeners: {}, attributes: {},
    append(...children) { this.children.push(...children); },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name] ?? null; },
    addEventListener(name, listener) { this.listeners[name] = listener; },
    remove() {},
    click() { return this.listeners.click(); },
  });
  const element = createElement();
  let signal;
  let publish;
  let released = false;
  const mounted = mountPlayToolbar({
    document: { createElement }, element,
    client: {
      subscribe(listener) { publish = listener; listener(state); return () => { released = true; }; },
      getState: async () => state,
      call: call ?? function(operation, _args, options) {
        assert.equal(operation, 'play.start');
        signal = options?.signal;
        return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
    },
  });
  const toolbar = element.children[0];
  return {
    mounted,
    toolbar,
    element,
    navigationHint: toolbar.children.find(child => child.className === 'fx-viewport-toolbar-hint'),
    update(next) { state = next; publish(next); },
    button: label => toolbar.children.find(child => child.attributes['aria-label'] === label && child.style.display !== 'none'),
    status: toolbar.children.at(-1),
    get signal() { return signal; },
    get released() { return released; },
  };
}

it('places the shared viewport toolbar before the independently sized render surface', () => {
  const view = fixture();
  assert.equal(view.toolbar.className, 'fx-toolbar fx-toolbar--viewport');
  assert.equal(view.toolbar.attributes.role, 'toolbar');
  assert.equal(view.toolbar.attributes['aria-label'], 'Scene execution');
  assert.deepEqual(view.element.children, [view.toolbar, view.mounted.surface]);
  assert.equal(view.toolbar.style.position, undefined);
  view.mounted.dispose();
});

it('shows navigation help only for an admitted scene in the active workspace', () => {
  const view = fixture();
  assert.equal(view.navigationHint.hidden, true, 'a project without an open scene has no scene controls');
  const scene = {
    project: { id: 'project' }, projectPhase: 'running',
    selectedTabId: 'forgeax-user-workspace', targetBinding: 'scene',
    scenePreview: { target: { targetId: 'scene-target', generation: 3 }, asset: { kind: 'scene' } },
  };
  view.update(scene);
  assert.equal(view.navigationHint.hidden, false);
  setLocale('zh');
  assert.match(view.navigationHint.textContent, /WASD\/QE 移动/);
  assert.equal(view.navigationHint.hidden, false, 'locale changes preserve Scene availability');
  setLocale('en');
  assert.match(view.navigationHint.textContent, /WASD\/QE move/);
  for (const unavailable of [
    { projectPhase: 'preparing' },
    { projectPhase: 'starting' },
    { projectPhase: 'failed' },
    { workspaceTargetLost: true },
    { selectedTabId: 'forgeax-cli-display' },
    { scenePreview: null },
    { targetBinding: 'play', play: { phase: 'running', target: { targetId: 'game' } } },
    { play: { phase: 'starting', target: { targetId: 'game' } } },
  ]) {
    view.update({ ...scene, ...unavailable });
    assert.equal(view.navigationHint.hidden, true, JSON.stringify(unavailable));
    view.update(scene);
    assert.equal(view.navigationHint.hidden, false, 'returning to the scene restores help');
  }
  view.update({ ...scene, scenePreview: null, preview: { target: { targetId: 'mesh' }, asset: { kind: 'mesh' } } });
  assert.equal(view.navigationHint.hidden, true, 'a resource preview does not imply Scene controls');
  view.mounted.dispose();
});

it('allows Stop to cancel preparation before Engine has published a Play target', async () => {
  const view = fixture();
  const toggle = view.button('Play');
  assert.equal(view.status.hidden, true);
  assert.match(toggle.innerHTML, /<svg/);
  assert.equal(toggle.title, 'Play');
  assert.equal(view.button('Stop'), undefined);
  const starting = toggle.click();
  assert.equal(view.button('Stop'), toggle);
  assert.match(toggle.innerHTML, /<rect/);
  assert.equal(toggle.disabled, false);
  assert.match(view.status.textContent, /Preparing Play/);
  assert.equal(view.status.hidden, false);
  await view.button('Stop').click();
  await starting;
  assert.equal(view.signal.aborted, true);
  assert.equal(view.button('Play'), toggle);
  assert.match(toggle.innerHTML, /<polygon/);
  assert.equal(toggle.disabled, false);
  assert.equal(view.status.textContent, '');
  assert.equal(view.status.hidden, true);
  view.mounted.dispose();
  assert.equal(view.released, true);
});

it('releases an unfinished preparation request with the owning panel', async () => {
  const view = fixture();
  const starting = view.button('Play').click();
  view.mounted.dispose();
  assert.equal(view.signal?.aborted, true);
  await starting;
  assert.equal(view.released, true);
});

it('updates pending Play labels without changing action IDs or losing cancellation', async () => {
  const view = fixture();
  const toggle = view.button('Play');
  const starting = toggle.click();
  setLocale('zh');
  assert.equal(view.button('停止'), toggle);
  assert.equal(toggle.attributes['data-action'], 'scene.stop');
  assert.equal(view.status.textContent, '正在准备运行…');
  await toggle.click();
  await starting;
  assert.equal(view.signal.aborted, true);
  assert.equal(view.button('运行'), toggle);
  view.mounted.dispose();
  setLocale('en');
  assert.equal(toggle.title, '运行', 'disposed toolbars release their locale subscription');
});


it('uses the same button to stop the exact running target and returns to Play', async () => {
  const state = { project: { id: 'project' }, play: { phase: 'running', target: { targetId: 'play-target', generation: 7 } }, targetBinding: 'play' };
  let stop;
  const view = fixture({ state, call(operation, args) {
    assert.equal(operation, 'play.stop');
    assert.deepEqual(args, { targetId: 'play-target', targetGeneration: 7 });
    return new Promise(resolve => { stop = () => { state.play = null; state.targetBinding = 'scene'; resolve(); }; });
  } });
  const toggle = view.button('Stop');
  assert.equal(view.button('Play'), undefined);
  const stopping = toggle.click();
  assert.equal(toggle.disabled, true);
  stop();
  await stopping;
  assert.equal(view.button('Play'), toggle);
  assert.equal(toggle.attributes['data-action'], 'scene.play');
  assert.equal(toggle.disabled, false);
  view.mounted.dispose();
});

it('shows only the actions available for the current Play view', () => {
  const state = {
    project: { id: 'project' },
    scenePreview: { target: { targetId: 'scene-target' } },
    play: { phase: 'running', target: { targetId: 'play-target', generation: 7 } },
    targetBinding: 'play',
    preview: { camera: { control: 'player' } },
  };
  const view = fixture({ state });
  assert.equal(view.button('Play'), undefined);
  assert.ok(view.button('Stop'));
  assert.ok(view.button('Eject'));
  assert.equal(view.button('Possess'), undefined);
  assert.ok(view.button('Scene'));
  assert.equal(view.button('Game'), undefined);
  view.mounted.dispose();
});

it('routes Play failures to the single renderer health overlay without crowding the toolbar', async () => {
  const view = fixture({ call() { throw new Error('Project assets could not be prepared'); } });
  await view.button('Play').click();
  assert.equal(view.status.hidden, true);
  assert.equal(view.status.textContent, '');
  assert.equal(getRendererHealth()?.kind, 'play-failed');
  assert.equal(getRendererHealth()?.reason, 'Project assets could not be prepared');
  assert.equal(view.button('Play').disabled, false);
  view.mounted.dispose();
  assert.equal(getRendererHealth(), null);
});

it('switches viewport output mode for both Edit scene and Play targets and surfaces caveats', async () => {
  setLocale('en');
  const calls = [];
  const createElement = () => ({
    children: [], style: {}, dataset: {}, listeners: {}, attributes: {}, value: '',
    append(...children) { this.children.push(...children); },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name] ?? null; },
    addEventListener(name, listener) { this.listeners[name] = listener; },
    remove() {},
  });
  const body = createElement();
  let state = {
    project: { id: 'project' },
    scenePreview: { target: { targetId: 'scene-target', generation: 2 } },
    play: null,
    targetBinding: 'scene',
  };
  let publish;
  const element = createElement();
  const mounted = mountPlayToolbar({
    document: { createElement, body },
    element,
    client: {
      subscribe(listener) { publish = listener; listener(state); return () => {}; },
      getState: async () => state,
      async getViewportOutput(args) {
        calls.push({ op: 'get', targetId: args.targetId, targetGeneration: args.targetGeneration });
        return { enabled: true, requestedMode: 'lit', effectiveMode: 'lit', activePath: 'native', caveats: [] };
      },
      async call(op, args) {
        calls.push({ op, ...args });
        return {
          enabled: true,
          requestedMode: args.mode,
          effectiveMode: args.mode,
          activePath: 'gbuffer-visualizer',
          caveats: ['msaa-suspended-for-gbuffer'],
        };
      },
    },
  });
  await Promise.resolve();
  const outputBtn = element.children[0].children.find(child => child.attributes['data-action'] === 'viewport.output');
  assert.ok(outputBtn, 'viewport output toolbar button is mounted');
  assert.equal(outputBtn.style.display, '');
  assert.equal(outputBtn.attributes['data-mode'], 'lit');
  assert.deepEqual(calls[0], { op: 'get', targetId: 'scene-target', targetGeneration: 2 });

  // Open menu and switch Edit scene to base-color
  outputBtn.listeners.click();
  const menu = body.children[0].children[0];
  const baseColorItem = menu.children.find(child => child.attributes['data-output-mode'] === 'base-color');
  assert.ok(baseColorItem, 'base-color menu item exists');
  baseColorItem.listeners.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls[1], { op: 'viewport.output.set', targetId: 'scene-target', targetGeneration: 2, mode: 'base-color' });
  assert.equal(outputBtn.attributes['data-mode'], 'base-color');
  assert.match(outputBtn.title, /msaa-suspended-for-gbuffer/);

  // Switch to Play target and change mode to overview
  state = {
    project: { id: 'project' },
    scenePreview: { target: { targetId: 'scene-target', generation: 2 } },
    play: { phase: 'running', target: { targetId: 'play-target', generation: 9 } },
    targetBinding: 'play',
  };
  publish(state);
  await Promise.resolve();
  assert.deepEqual(calls[2], { op: 'get', targetId: 'play-target', targetGeneration: 9 });
  outputBtn.listeners.click();
  const overviewItem = menu.children.find(child => child.attributes['data-output-mode'] === 'overview');
  overviewItem.listeners.click();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls[3], { op: 'viewport.output.set', targetId: 'play-target', targetGeneration: 9, mode: 'overview' });
  assert.equal(outputBtn.attributes['data-mode'], 'overview');
  mounted.dispose();
});
