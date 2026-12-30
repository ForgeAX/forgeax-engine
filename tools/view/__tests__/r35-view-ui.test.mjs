import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';

import {
  clearRendererHealth,
  extractWorkspaceDeviceLost,
  extractWorkspacePlayFailure,
  extractWorkspaceViewportHealth,
  formatPlayFailureAlert,
  getRendererHealth,
  isDeviceLostError,
  isPlayStartupError,
  reportRendererHealth,
} from '../packages/view-workspace-core/src/renderer-health.ts';
import { attachEngineFatalBanner } from '../packages/view-plugin-viewport/src/engine-fatal-banner.ts';
import { mountPlayToolbar } from '../packages/view-plugin-viewport/src/play-toolbar.ts';
import { setLocale as setViewportLocale } from '../packages/view-plugin-viewport/src/i18n/index.ts';
import {
  focusSceneEntityIfTransformable,
  workspaceEntityHasTransform,
} from '../packages/view-plugin-viewport/src/workspace-shell.ts';
import {
  deduplicateDiagnosticMessages,
  extractPreparationDiagnostic,
  isNoTransformFocusError,
  resolveEffectiveHostConnection,
  samePreparationDiagnostic,
  shouldShowWorkspaceProjectChooser,
} from '../packages/viewer/src/shell/host-connection-detail.ts';
import {
  clampPageReorderIndex,
  computePinnedTabOffsets,
  sortPinnedPagesFirst,
} from '../packages/viewer/src/shell/pinned-page-tabs.ts';
import {
  filterHistoryEntries,
  isReadOnlyHistoryOperation,
} from '../packages/view-plugin-history/src/filter.ts';
import { mountOperationHistory } from '../packages/view-plugin-history/src/ui/mount.ts';
import { setLocale as setHistoryLocale } from '../packages/view-plugin-history/src/i18n/index.ts';
import {
  inspectorEntityFromInspection,
  inspectorEntityHasTransform,
  isRuntimeAssetGuid,
  isRuntimeAssetReference,
  isRuntimeCatalogIdentityError,
} from '../packages/view-plugin-inspector/src/inspection.ts';
import { formatParameterErrorMessage, numericFieldBounds } from '../packages/view-plugin-parameters/src/field-partition.ts';
import { isReadOnlyLibraryAssetSource } from '../packages/view-plugin-asset/src/cloud-material.ts';

const root = resolve(import.meta.dirname, '..');

function createMockElement() {
  return {
    children: [],
    style: {},
    dataset: {},
    listeners: {},
    attributes: new Map(),
    className: '',
    textContent: '',
    title: '',
    hidden: false,
    disabled: false,
    isConnected: true,
    ownerDocument: Object.assign(new EventTarget(), {
      visibilityState: 'visible',
      defaultView: {
        ResizeObserver: class {
          observe() {}
          disconnect() {}
        },
        MutationObserver: class {
          observe() {}
          disconnect() {}
        },
        getComputedStyle: () => ({ visibility: 'visible' }),
      },
    }),
    closest() {
      return null;
    },
    getClientRects() {
      return [{}];
    },
    append(...nodes) {
      for (const node of nodes) {
        if (node && typeof node === 'object') node.parentNode = this;
        this.children.push(node);
      }
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    },
    setAttribute(key, value) {
      this.attributes.set(key, String(value));
    },
    removeAttribute(key) {
      this.attributes.delete(key);
    },
    getAttribute(key) {
      return this.attributes.get(key) ?? null;
    },
    addEventListener(name, listener) {
      this.listeners[name] = listener;
    },
    removeEventListener(name, listener) {
      if (this.listeners[name] === listener) delete this.listeners[name];
    },
    dispatchEvent(event) {
      this.listeners[event.type]?.(event);
    },
    click() {
      return this.listeners.click?.({ preventDefault() {}, stopPropagation() {} });
    },
    remove() {},
    get options() {
      return this.children;
    },
    get value() {
      return this.selected ?? this.children[0]?.value ?? '';
    },
    set value(next) {
      this.selected = next;
    },
  };
}

const tick = () => new Promise((done) => setImmediate(done));

describe('Goal 1: WebGPU device-lost, Play startup failure, and offline alert + recovery', () => {
  test('extracts device-lost, play-failed (plugin-startup-failed / mismatch), and clears stale play-failed when Play runs', () => {
    clearRendererHealth();
    assert.equal(
      isDeviceLostError(
        'Metal command buffer failed: Discarded (victim of GPU error/recovery) (00000005:kIOGPUCommandBufferCallbackErrorInnocentVictim)',
      ),
      true,
    );
    assert.equal(isPlayStartupError('plugin-startup-failed: root plugin failed to start'), true);
    assert.equal(
      isPlayStartupError('plugin-publication-mismatch: expected locked program inventory'),
      true,
    );

    const playFailedState = {
      play: {
        phase: 'failed',
        target: { targetId: 'play-99', generation: 2 },
        error: {
          code: 'plugin-publication-mismatch',
          message: 'Unable to start the game due to publication mismatch.',
          hint: 'Restart Play to build a consistent inventory.',
        },
      },
    };
    const extracted = extractWorkspacePlayFailure(playFailedState);
    assert.ok(extracted);
    assert.equal(extracted.kind, 'play-failed');
    assert.equal(extracted.code, 'plugin-publication-mismatch');
    assert.match(extracted.reason, /publication mismatch/i);
    assert.equal(extracted.targetId, 'play-99');

    const viewportAlert = extractWorkspaceViewportHealth(playFailedState, null);
    assert.equal(viewportAlert?.kind, 'play-failed');
    assert.equal(viewportAlert?.code, 'plugin-publication-mismatch');

    const playDeviceLost = extractWorkspaceDeviceLost({
      play: {
        phase: 'failed',
        target: { targetId: 'play-100', generation: 1 },
        error: { code: 'device-lost', reason: 'kIOGPUCommandBufferCallbackErrorInnocentVictim' },
      },
    });
    assert.equal(playDeviceLost?.kind, 'device-lost');
    assert.equal(playDeviceLost?.targetId, 'play-100');

    reportRendererHealth(formatPlayFailureAlert({ code: 'plugin-startup-failed', reason: 'Boom' }));
    assert.equal(getRendererHealth()?.kind, 'play-failed');
    // Stale reported play-failed yields once Play is running again.
    assert.equal(
      extractWorkspaceViewportHealth({ play: { phase: 'running', target: { targetId: 'play-101' } } }),
      null,
    );
    clearRendererHealth();
  });

  test('offline browser immediately transitions connected host status to disconnected', () => {
    const online = resolveEffectiveHostConnection(
      { phase: 'connected' },
      { hadConnected: true, browserOnline: true },
    );
    assert.equal(online.phase, 'connected');

    const offline = resolveEffectiveHostConnection(
      { phase: 'connected' },
      { hadConnected: true, browserOnline: false, offlineDetail: 'Browser network is offline' },
    );
    assert.equal(offline.phase, 'disconnected');
    assert.equal(offline.detail, 'Browser network is offline');
  });

  test('engine fatal banner and play toolbar report fatal Play / GPU errors into renderer health', async () => {
    clearRendererHealth();
    setViewportLocale('en');
    const previousObserver = globalThis.MutationObserver;
    globalThis.MutationObserver = class {
      observe() {}
      disconnect() {}
    };
    const host = createMockElement();
    const fatal = createMockElement();
    fatal.style.display = 'grid';
    fatal.textContent = 'WebGPU device-lost: kIOGPUCommandBufferCallbackErrorInnocentVictim';
    const disposeBanner = attachEngineFatalBanner({
      document: {
        createElement: createMockElement,
        documentElement: {},
        getElementById: () => fatal,
        querySelector: () => null,
      },
      host,
    });
    try {
      assert.equal(getRendererHealth()?.kind, 'device-lost');
    } finally {
      disposeBanner();
      globalThis.MutationObserver = previousObserver;
      clearRendererHealth();
    }

    const element = createMockElement();
    let publish;
    const state = { project: { id: 'p1' }, play: null };
    const toolbar = mountPlayToolbar({
      document: { createElement: createMockElement },
      element,
      client: {
        subscribe(listener) {
          publish = listener;
          listener(state);
          return () => {};
        },
        getState: async () => state,
        async call(operation) {
          if (operation === 'play.start') {
            throw Object.assign(new Error('plugin-startup-failed: unable to start game'), {
              code: 'plugin-startup-failed',
            });
          }
          return {};
        },
      },
    });
    try {
      const playButton = element.children[0].children.find(
        (child) => child.getAttribute('data-action') === 'scene.play',
      );
      await playButton.click();
      assert.equal(getRendererHealth()?.kind, 'play-failed');
      assert.equal(getRendererHealth()?.code, 'plugin-startup-failed');

      publish({ project: { id: 'p1' }, play: { phase: 'running', target: { targetId: 'play-1' } } });
      assert.equal(getRendererHealth(), null);
    } finally {
      toolbar.dispose();
      clearRendererHealth();
    }
  });

  test('viewer recovery overlay and header status wire device-lost, play-failed, and offline surfaces', () => {
    const overlaySrc = readFileSync(
      resolve(root, 'packages/viewer/src/shell/SceneEmptyViewportOverlay.tsx'),
      'utf8',
    );
    assert.match(overlaySrc, /viewport-device-lost-overlay/);
    assert.match(overlaySrc, /viewport-play-failed-overlay/);
    assert.match(overlaySrc, /viewport-offline-overlay/);
    assert.match(overlaySrc, /useBrowserOnlineStatus/);
    assert.match(overlaySrc, /play-failed-retry/);
    assert.match(overlaySrc, /offline-retry/);

    const recoverySrc = readFileSync(
      resolve(root, 'packages/viewer/src/shell/WorkspaceProjectRecovery.tsx'),
      'utf8',
    );
    assert.match(recoverySrc, /extractWorkspaceViewportHealth/);
    assert.match(recoverySrc, /useBrowserOnlineStatus/);
    assert.match(recoverySrc, /fx-view-project-pill--degraded/);
  });

  test('R6-1 P0-02 danger button hover and active rules override generic button hover with WCAG AA contrast', () => {
    const componentsCss = readFileSync(
      resolve(root, 'packages/view-components/src/styles/components.css'),
      'utf8',
    );
    const tokensCss = readFileSync(
      resolve(root, 'packages/view-components/src/styles/tokens.css'),
      'utf8',
    );
    assert.match(componentsCss, /\.fx-button--danger:hover:not\(:disabled\)\s*\{[^}]*--fx-color-action-danger-hover/);
    assert.match(componentsCss, /\.fx-button--danger:active:not\(:disabled\)\s*\{[^}]*--fx-color-action-danger-pressed/);
    assert.match(tokensCss, /--fx-color-action-danger-hover:/);
    assert.match(tokensCss, /--fx-color-action-danger-pressed:/);
    const hoverIndex = componentsCss.indexOf('.fx-button:hover:not(:disabled)');
    const dangerHoverIndex = componentsCss.indexOf('.fx-button--danger:hover:not(:disabled)');
    assert.ok(hoverIndex >= 0 && dangerHoverIndex > hoverIndex, 'danger hover rule must follow generic button hover');

    const lum = (hex) => {
      const rgb = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    };
    const contrast = (a, b) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    const resolveHex = (block, token) => {
      const match = new RegExp(`${token}:\\s*(#[0-9A-Fa-f]{6}|var\\((--[^)]+)\\))`).exec(block);
      assert.ok(match, `missing ${token}`);
      if (match[1].startsWith('#')) return match[1];
      const refMatch = new RegExp(`${match[2]}:\\s*(#[0-9A-Fa-f]{6})`).exec(tokensCss);
      assert.ok(refMatch, `missing ref ${match[2]}`);
      return refMatch[1];
    };
    const lightBlock = /:root,\s*\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/.exec(tokensCss)?.[1] ?? '';
    const darkBlock = /\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/.exec(tokensCss)?.[1] ?? '';
    for (const [label, block] of [['light', lightBlock], ['dark', darkBlock]]) {
      const fg = resolveHex(block, '--fx-color-action-danger-fg');
      for (const state of ['bg', 'hover', 'pressed']) {
        const bg = resolveHex(block, `--fx-color-action-danger-${state}`);
        const ratio = contrast(fg, bg);
        assert.ok(ratio >= 4.5, `${label} danger-${state} contrast ${ratio.toFixed(2)} must be >= 4.5 (${fg} on ${bg})`);
      }
    }
  });

  test('R6-1 P1-03+P2 responsive narrow header tabs, centered cold-start progress, dev version and ready phase label', () => {
    const viewerCss = readFileSync(resolve(root, 'packages/viewer/src/styles.css'), 'utf8');
    assert.match(viewerCss, /@media\s*\(max-width:\s*760px\)/);
    assert.match(viewerCss, /\.fx-view-app\s*>\s*\.fx-page-tab-strip[\s\S]*flex-wrap:\s*wrap/);

    const overlaySrc = readFileSync(
      resolve(root, 'packages/viewer/src/shell/SceneEmptyViewportOverlay.tsx'),
      'utf8',
    );
    assert.match(overlaySrc, /scene-viewport-preparing-overlay/);

    const shellSrc = readFileSync(
      resolve(root, 'packages/viewer/src/shell/ViewerShell.tsx'),
      'utf8',
    );
    assert.match(shellSrc, /engineVersion === '0\.0\.0' \? 'dev' : engineVersion/);

    const zh = JSON.parse(readFileSync(resolve(root, 'packages/viewer/src/i18n/locales/zh.json'), 'utf8'));
    const en = JSON.parse(readFileSync(resolve(root, 'packages/viewer/src/i18n/locales/en.json'), 'utf8'));
    assert.equal(zh.view.projectPhase.ready, '已就绪');
    assert.equal(en.view.projectPhase.ready, 'Ready');
    const recoverySrc = readFileSync(
      resolve(root, 'packages/viewer/src/shell/WorkspaceProjectRecovery.tsx'),
      'utf8',
    );
    assert.match(recoverySrc, /playPhase === 'running' \? 'running' : 'ready'/);
  });
});

describe('Goal 2: Shortcut F reuses hasTransform guard and suppresses no-Transform focus failures', () => {
  test('workspaceEntityHasTransform matches inspectorEntityHasTransform and skips entity.focus RPC when Transform is absent', async () => {
    const skyComponents = [{ name: 'Entity' }, { name: 'Atmosphere' }];
    const meshComponents = [{ name: 'Entity' }, { name: 'Transform' }, { name: 'MeshFilter' }];

    assert.equal(workspaceEntityHasTransform({ components: skyComponents }), false);
    assert.equal(workspaceEntityHasTransform({ components: meshComponents }), true);
    assert.equal(
      inspectorEntityHasTransform(
        inspectorEntityFromInspection({ entityId: 'sky', components: skyComponents }),
      ),
      false,
    );
    assert.equal(
      inspectorEntityHasTransform(
        inspectorEntityFromInspection({ entityId: 'mesh', components: meshComponents }),
      ),
      true,
    );

    const calls = [];
    const api = {
      async call(operation, args, options) {
        calls.push({ operation, args, options });
        if (operation === 'entity.inspect') {
          if (args.entityId === 'entity-0-dirlight') {
            return { entityId: args.entityId, components: [{ name: 'Entity' }, { name: 'DirectionalLight' }] };
          }
          return { entityId: args.entityId, components: [{ name: 'Entity' }, { name: 'Transform' }] };
        }
        return { ok: true };
      },
    };

    const focusedDirLight = await focusSceneEntityIfTransformable({
      api,
      entityId: 'entity-0-dirlight',
      projectId: 'p1',
      targetId: 'scene-1',
      targetGeneration: 1,
    });
    assert.equal(focusedDirLight, false);
    assert.deepEqual(
      calls.map((c) => c.operation),
      ['entity.inspect'],
      'must not dispatch entity.focus for Transform-less entity',
    );

    calls.length = 0;
    const focusedMesh = await focusSceneEntityIfTransformable({
      api,
      entityId: 'entity-5-mesh',
      projectId: 'p1',
      targetId: 'scene-1',
      targetGeneration: 1,
    });
    assert.equal(focusedMesh, true);
    assert.deepEqual(
      calls.map((c) => c.operation),
      ['entity.inspect', 'entity.focus'],
    );
  });

  test('detects wrapped no-Transform focus errors in hint/details and suppresses red toast', () => {
    assert.equal(
      isNoTransformFocusError(
        'entity.focus',
        'view-workspace-browser-failure',
        'the browser workspace operation entity.focus to complete',
        undefined,
        '{"detail":{"message":"live-focus-invalid-entity: target has no Transform"}}',
      ),
      true,
    );
    const errorHostSrc = readFileSync(
      resolve(root, 'packages/viewer/src/shell/WorkspaceCommandErrorHost.tsx'),
      'utf8',
    );
    assert.match(errorHostSrc, /isNoTransformFocusError\([\s\S]*formatted\.detailsText/);
    const inputSrc = readFileSync(
      resolve(root, 'packages/view-plugin-viewport/src/input.ts'),
      'utf8',
    );
    assert.match(inputSrc, /focusSceneEntityIfTransformable/);
  });
});

describe('Goal 3: Initial hydration suppresses Open project / No known projects modal flicker', () => {
  test('shouldShowWorkspaceProjectChooser stays closed until first backend snapshot confirms unbound workspace', () => {
    // Connecting or connected-but-not-yet-hydrated must NEVER flash the modal.
    assert.equal(
      shouldShowWorkspaceProjectChooser({
        opened: false,
        requiresProject: true,
        connectionPhase: 'connecting',
        hydrated: false,
        bound: false,
        restoring: false,
        hasLauncher: false,
      }),
      false,
    );
    assert.equal(
      shouldShowWorkspaceProjectChooser({
        opened: false,
        requiresProject: true,
        connectionPhase: 'connected',
        hydrated: false,
        bound: false,
        restoring: false,
        hasLauncher: false,
      }),
      false,
    );
    // Hydrated with an already-open project stays closed.
    assert.equal(
      shouldShowWorkspaceProjectChooser({
        opened: false,
        requiresProject: true,
        connectionPhase: 'connected',
        hydrated: true,
        bound: true,
        restoring: false,
        hasLauncher: false,
      }),
      false,
    );
    // Hydrated and confirmed unbound opens the project chooser cleanly.
    assert.equal(
      shouldShowWorkspaceProjectChooser({
        opened: false,
        requiresProject: true,
        connectionPhase: 'connected',
        hydrated: true,
        bound: false,
        restoring: false,
        hasLauncher: false,
      }),
      true,
    );
    // Explicit user open always works.
    assert.equal(
      shouldShowWorkspaceProjectChooser({
        opened: true,
        requiresProject: true,
        connectionPhase: 'connected',
        hydrated: true,
        bound: true,
        restoring: false,
        hasLauncher: false,
      }),
      true,
    );
    // Restoring session never flashes the empty chooser.
    assert.equal(
      shouldShowWorkspaceProjectChooser({
        opened: false,
        requiresProject: true,
        connectionPhase: 'connected',
        hydrated: true,
        bound: false,
        restoring: true,
        hasLauncher: false,
      }),
      false,
    );
  });
});

describe('Goal 4: Pinned page tabs stay locked at the left edge across overflow', () => {
  test('sorts pinned tabs first, clamps drag reorder boundaries, and computes cumulative sticky offsets', () => {
    const pages = [
      { id: 'asset-1', closable: true },
      { id: 'page-scene', closable: false },
      { id: 'asset-2', closable: true },
      { id: 'page-display', closable: false },
    ];
    const sorted = sortPinnedPagesFirst(pages);
    assert.deepEqual(
      sorted.map((p) => p.id),
      ['page-scene', 'page-display', 'asset-1', 'asset-2'],
    );
    // Regular tabs cannot be dragged ahead of pinned tabs.
    assert.equal(clampPageReorderIndex(sorted, 'asset-2', 0), 2);
    // Pinned tabs cannot be dragged past the pinned zone.
    assert.equal(clampPageReorderIndex(sorted, 'page-scene', 3), 1);

    const layout = computePinnedTabOffsets([86, 112], 2);
    assert.deepEqual(layout.offsets, [0, 88]);
    assert.equal(layout.totalWidth, 200);

    const viewerCss = readFileSync(resolve(root, 'packages/viewer/src/styles.css'), 'utf8');
    const stripCss = readFileSync(resolve(root, 'packages/view-components/src/styles/page-tab-strip.css'), 'utf8');
    const shellSrc = readFileSync(resolve(root, 'packages/viewer/src/shell/ViewerShell.tsx'), 'utf8');
    assert.doesNotMatch(viewerCss, /\.fx-page-tab\.is-pinned\s*\{[^}]*position:\s*sticky/s);
    assert.match(stripCss, /\.fx-page-tab-strip__pinned\s*\{/);
    assert.match(stripCss, /\.fx-page-tab-strip__list\s*\{[^}]*overflow-x:\s*auto/s);
    assert.match(shellSrc, /data-testid="page-tabs-pinned"/);
    assert.match(shellSrc, /data-testid="page-tabs-scrollable"/);
  });
});

describe('Goal 5: Operation History read-only query filter toggle', () => {
  test('classifies read-only polling queries while preserving writes, failures, and artifacts', () => {
    for (const op of [
      'view.workspace.tabs.get',
      'tabs.get',
      'view.workspace.presentation.get',
      'presentation.get',
      'engine.run.status',
      'view.display.status',
      'assets.list',
      'entity.inspect',
      'scene.tree.get',
      'camera.get',
    ]) {
      assert.equal(isReadOnlyHistoryOperation(op), true, `${op} should be read-only`);
    }
    for (const op of [
      'play.start',
      'view.workspace.play.start',
      'preview.capture',
      'asset.open',
      'asset.source.rebuild',
      'scene.pick',
      'asset.preview',
    ]) {
      assert.equal(isReadOnlyHistoryOperation(op), false, `${op} should not be read-only`);
    }

    const items = [
      { id: '1', operation: 'view.workspace.tabs.get', state: 'succeeded', artifactCount: 0 },
      { id: '2', operation: 'view.workspace.presentation.get', state: 'succeeded', artifactCount: 0 },
      { id: '3', operation: 'engine.run.status', state: 'failed', artifactCount: 0 },
      { id: '4', operation: 'view.workspace.preview.capture', state: 'succeeded', artifactCount: 1 },
      { id: '5', operation: 'engine.run.status', state: 'succeeded', artifactCount: 1 },
    ];
    assert.equal(filterHistoryEntries(items, { hideReadOnly: false }).length, 5);
    assert.deepEqual(
      filterHistoryEntries(items, { hideReadOnly: true }).map((i) => i.id),
      ['3', '4', '5'],
    );
  });

  test('mountOperationHistory exposes toggle after older button and filters polling cleanly', async () => {
    setHistoryLocale('en');
    const surface = createMockElement();
    const records = [
      {
        id: 'poll-1',
        operation: 'view.workspace.tabs.get',
        startedAt: '2026-12-27T01:00:00Z',
        completedAt: '2026-12-27T01:00:01Z',
        state: 'succeeded',
        artifactCount: 0,
      },
      {
        id: 'write-1',
        operation: 'view.workspace.play.start',
        startedAt: '2026-12-27T01:00:02Z',
        completedAt: '2026-12-27T01:00:03Z',
        state: 'succeeded',
        artifactCount: 0,
      },
    ];
    const dispose = mountOperationHistory({
      document: { createElement: createMockElement },
      surface,
      client: {
        subscribe(listener) {
          listener({ revision: 1, project: { id: 'p1', root: '/p1', name: 'Demo' } });
          return () => {};
        },
        async call(operation, args) {
          if (operation === 'history.list') return { items: records };
          if (operation === 'history.get') return records.find((r) => r.id === args.id);
          throw new Error(`Unexpected ${operation}`);
        },
      },
    });
    try {
      await tick();
      await tick();
      const [toolbar, , columns] = surface.children;
      const [list] = columns.children;
      assert.equal(toolbar.children[3].textContent, 'Older records');
      const toggle = toolbar.children[4];
      assert.equal(toggle.getAttribute('data-testid'), 'history-filter-readonly');
      assert.equal(toggle.getAttribute('aria-pressed'), 'false');
      assert.equal(list.children.length, 2);

      toggle.click();
      await tick();
      assert.equal(toggle.getAttribute('aria-pressed'), 'true');
      assert.equal(list.children.length, 1);
      assert.equal(list.children[0].children[0].textContent, 'view.workspace.play.start');
      assert.match(toggle.textContent, /1 hidden/);

      toggle.click();
      await tick();
      assert.equal(toggle.getAttribute('aria-pressed'), 'false');
      assert.equal(list.children.length, 2);
    } finally {
      dispose();
    }
  });
});

describe('Goal 6: Runtime asset handling, numeric sliders, syntax error dedup, and cloud read-only banner', () => {
  test('runtime material and mesh references resolve cleanly without false-positive missing or catalog identity errors', () => {
    assert.equal(isRuntimeAssetGuid('runtime:material:58'), true);
    assert.equal(isRuntimeAssetGuid('019fb7ce-3400-7000-8000-000000000004'), false);
    assert.equal(isRuntimeAssetReference({ guid: 'runtime:mesh:94', kind: 'mesh' }), true);
    assert.equal(isRuntimeAssetReference({ bindingSource: 'runtime', kind: 'material' }), true);
    assert.equal(
      isRuntimeCatalogIdentityError(new Error('asset-reference-catalog-identity-unavailable')),
      true,
    );

    const entity = inspectorEntityFromInspection(
      {
        entityId: 'play:0',
        entity: 0,
        targetId: 'play-1',
        components: [
          { name: 'Entity', values: {} },
          { name: 'Transform', values: { pos: [0, 0, 0] } },
          { name: 'MeshFilter', values: { assetHandle: 94 } },
          { name: 'MeshRenderer', values: { materials: [58] } },
        ],
        assetReferences: {
          references: [
            {
              key: 'MeshFilter.assetHandle',
              component: 'MeshFilter',
              field: 'assetHandle',
              origin: 'component',
              status: 'resolved',
              guid: 'runtime:mesh:94',
              kind: 'mesh',
            },
            {
              key: 'MeshRenderer.materials[0]',
              component: 'MeshRenderer',
              field: 'materials',
              index: 0,
              origin: 'component',
              status: 'resolved',
              guid: 'runtime:material:58',
              kind: 'material',
            },
          ],
        },
      },
      // Static catalog does NOT contain runtime entries
      [],
    );
    assert.ok(entity);
    assert.equal(entity.meshReference.status, 'resolved');
    assert.equal(entity.meshReference.asset?.guid, 'runtime:mesh:94');
    assert.equal(entity.meshReference.asset?.name, 'Runtime mesh #94');
    assert.equal(entity.materialOverrides?.[0]?.status, 'resolved');
    assert.equal(entity.materialOverrides?.[0]?.asset?.guid, 'runtime:material:58');
    assert.equal(entity.materialOverrides?.[0]?.asset?.name, 'Runtime material #58');

    const inspectorPanelSrc = readFileSync(
      resolve(root, 'packages/view-plugin-inspector/src/ui/InspectorPanel.tsx'),
      'utf8',
    );
    assert.match(inspectorPanelSrc, /isRuntimeAssetGuid/);
    assert.match(inspectorPanelSrc, /isRuntimeCatalogIdentityError/);
  });

  test('numericFieldBounds parses minimum/maximum/multipleOf for f32/i32/number and ParametersPanel labels Save/Reset', () => {
    assert.deepEqual(
      numericFieldBounds({
        name: 'roughness',
        path: ['roughness'],
        type: 'f32',
        default: 0.25,
        minimum: 0,
        maximum: 1,
      }),
      { min: 0, max: 1, step: 0.01 },
    );
    assert.deepEqual(
      numericFieldBounds({
        name: 'segments',
        path: ['segments'],
        type: 'i32',
        default: 16,
        minimum: 4,
        maximum: 64,
      }),
      { min: 4, max: 64, step: 1 },
    );
    assert.deepEqual(
      numericFieldBounds({
        name: 'density',
        path: ['density'],
        type: 'number',
        default: 0.5,
        minimum: 0,
        maximum: 2,
        multipleOf: 0.05,
        unit: 'kg/m3',
      }),
      { min: 0, max: 2, step: 0.05, unit: 'kg/m3' },
    );
    assert.equal(
      numericFieldBounds({ name: 'label', path: ['label'], type: 'string', default: 'hi', minimum: 0, maximum: 10 }),
      null,
    );

    const paramsSrc = readFileSync(
      resolve(root, 'packages/view-plugin-parameters/src/ui/ParametersPanel.tsx'),
      'utf8',
    );
    assert.match(paramsSrc, /data-testid="parameters-save"/);
    assert.match(paramsSrc, /data-testid="parameters-reset"/);
  });

  test('deduplicates repeated syntax diagnostics and adds top read-only lock banner for engine library cloud materials', () => {
    const deduped = deduplicateDiagnosticMessages([
      'Property assignment expected.',
      'assets/clouds/cumulus.pack.ts:8:31: Property assignment expected.',
      'Property assignment expected.',
      'Fix the TypeScript syntax error and save.',
    ]);
    assert.deepEqual(deduped, [
      'Property assignment expected.',
      'Fix the TypeScript syntax error and save.',
    ]);

    const prepA = extractPreparationDiagnostic({
      project: { id: 'p1', root: '/repo/game', name: 'Game' },
      projectStatus: {
        phase: 'running',
        sessionId: 's1',
        generation: 1,
        preparation: {
          stage: 'failed',
          startedAt: 1,
          updatedAt: 2,
          activeCount: 0,
          active: [],
          recent: [],
          error: {
            code: 'pack-source-syntax-error',
            filePath: '/repo/game/assets/clouds/cumulus.pack.ts',
            line: 8,
            column: 31,
            diagnosticMessage: 'Property assignment expected.',
          },
        },
      },
    });
    const prepB = extractPreparationDiagnostic({
      project: { id: 'p1', root: '/repo/game', name: 'Game' },
      projectStatus: {
        phase: 'running',
        sessionId: 's1',
        generation: 1,
        preparation: {
          stage: 'failed',
          startedAt: 1,
          updatedAt: 2,
          activeCount: 0,
          active: [],
          recent: [],
          error: {
            code: 'pack-source-syntax-error',
            filePath: 'assets/clouds/cumulus.pack.ts',
            line: 8,
            column: 31,
            message: 'Property assignment expected.',
          },
        },
      },
    });
    assert.equal(samePreparationDiagnostic(prepA, prepB), true);

    assert.equal(
      isReadOnlyLibraryAssetSource('@forgeax/engine/content/clouds/simple.pack.ts'),
      true,
    );
    assert.equal(
      isReadOnlyLibraryAssetSource('node_modules/@forgeax/engine/content/clouds/simple.pack.ts'),
      true,
    );
    assert.equal(
      isReadOnlyLibraryAssetSource('assets/clouds/cumulus.pack.ts', {
        assetLibraries: ['@forgeax/engine/content'],
      }),
      false,
    );

    const assetPanelSrc = readFileSync(
      resolve(root, 'packages/view-plugin-asset/src/ui/AssetPropertiesPanel.tsx'),
      'utf8',
    );
    assert.match(assetPanelSrc, /data-testid="asset-readonly-library-banner"/);
    assert.match(assetPanelSrc, /isReadOnlyLibraryAssetSource/);
  });

  test('R7-2 unwraps Pack Generate error causes, keeps error hints wrappable, and clears stale asset.open notices', () => {
    const formatted = formatParameterErrorMessage({
      code: 'runtime-pack-invalid',
      expected: 'a valid RuntimePackContent candidate',
      hint: 'inspect the failed candidate and repair its producer inputs before retrying',
      detail: {
        cause: {
          file: 'assets/solid-housing.pack.ts',
          line: 14,
          column: 5,
          message: 'missing reference source 82b5fe54-072a-5f9e-921d-d38b8b4bb9a5',
        },
      },
    });
    assert.match(formatted, /runtime-pack-invalid/);
    assert.match(formatted, /assets\/solid-housing\.pack\.ts:14:5/);
    assert.match(formatted, /missing reference source 82b5fe54-072a-5f9e-921d-d38b8b4bb9a5/);
    assert.match(formatted, /a valid RuntimePackContent candidate/);

    const componentsCss = readFileSync(
      resolve(root, 'packages/view-components/src/styles/components.css'),
      'utf8',
    );
    assert.match(componentsCss, /\.fx-error-notice__hint\s*\{[^}]*overflow-wrap:\s*anywhere[^}]*min-width:\s*0/);

    const errorHostSrc = readFileSync(
      resolve(root, 'packages/viewer/src/shell/WorkspaceCommandErrorHost.tsx'),
      'utf8',
    );
    assert.match(errorHostSrc, /assetOpenNoticeIds/);
    assert.match(errorHostSrc, /openRequestPhase === 'failed'/);
  });
});
