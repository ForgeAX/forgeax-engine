import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

import {
  extractMaterialPreviewFailure,
  normalizeMaterialPreviewError,
} from '../packages/view-plugin-material/src/preview-failure.ts';
import {
  inspectorEntityFromInspection,
  inspectorEntityHasTransform,
} from '../packages/view-plugin-inspector/src/inspection.ts';
import { resolveStandaloneHtml } from '../packages/view-plugin-html/src/resolver.ts';
import { createProjectSession } from '../packages/view-workspace-core/src/project-session.ts';
import { workspaceAssetFreshnessKey } from '../packages/view-workspace-core/src/resource-open.ts';
import {
  extractPreparationDiagnostic,
  isNoTransformFocusError,
} from '../packages/viewer/src/shell/host-connection-detail.ts';
import { createHostReconnectProber } from '../packages/viewer/src/shell/host-reconnect-prober.ts';
import {
  clearRendererHealth,
  getRendererHealth,
  isDeviceLostError,
  reportRendererHealth,
  subscribeRendererHealth,
} from '../packages/view-workspace-core/src/renderer-health.ts';

const root = resolve(import.meta.dirname, '..');

test('Item 1: Shell CSS strictly locks html, body, #root, and outer app containers to 100dvh + overflow clip', () => {
  const css = readFileSync(resolve(root, 'packages/viewer/src/styles.css'), 'utf8');
  assert.match(css, /html,\s*body\s*\{[^}]*height:\s*100dvh/s);
  assert.match(css, /html,\s*body\s*\{[^}]*overscroll-behavior:\s*none/s);
  assert.match(css, /#root[^{]*\{[^}]*height:\s*100dvh/s);
  assert.match(css, /\.fx-view-root\.fx-ui\s*\{[^}]*height:\s*100dvh/s);
  assert.match(css, /\.fx-view-app\s*\{[^}]*overflow:\s*clip/s);
  assert.match(css, /\.fx-view-main-col\s*\{[^}]*overflow:\s*clip/s);
  assert.match(css, /\.fx-view-workspace-row\s*\{[^}]*overflow:\s*clip/s);
  assert.match(css, /\.fx-view-workbench\s*\{[^}]*overflow:\s*clip/s);
});

test('Item 1: Inspector detects missing Transform and classifies live-focus-invalid-entity cleanly', () => {
  const sky = inspectorEntityFromInspection({
    entityId: 'sky-1',
    name: 'Sky',
    targetId: 'scene-1',
    components: [
      { name: 'Entity', values: {} },
      { name: 'Atmosphere', values: {} },
    ],
  });
  const mesh = inspectorEntityFromInspection({
    entityId: 'mesh-1',
    name: 'Fountain',
    targetId: 'scene-1',
    components: [
      { name: 'Entity', values: {} },
      { name: 'Transform', values: { pos: [0, 0, 0] } },
      { name: 'MeshFilter', values: {} },
    ],
  });
  assert.equal(inspectorEntityHasTransform(sky), false);
  assert.equal(inspectorEntityHasTransform(mesh), true);
  assert.equal(
    isNoTransformFocusError(
      'entity.focus',
      'live-focus-invalid-entity',
      'live-focus-invalid-entity: target has no Transform',
    ),
    true,
  );
  assert.equal(
    isNoTransformFocusError('entity.focus', 'rpc-timeout', 'Request timed out'),
    false,
  );
});

test('Item 2: Preview failure extraction catches render-backend-error, shader-module-not-found, and device-lost', () => {
  const backendErr = extractMaterialPreviewFailure(
    {},
    {
      target: { targetId: 'mat-1' },
      assetBinding: {
        assetGuid: 'mat-guid',
        meta: {
          rendererErrors: [
            {
              code: 'render-backend-error',
              message: 'shader-module-not-found: custom_broken.wgsl failed to compile',
            },
          ],
        },
      },
    },
    { guid: 'mat-guid' },
  );
  assert.equal(backendErr?.code, 'render-backend-error');
  assert.match(backendErr?.hint ?? '', /shader-module-not-found/);

  const shaderNotFound = normalizeMaterialPreviewError({
    code: 'shader-module-not-found',
    detail: { reason: 'Shader module missing for preview pipeline' },
  });
  assert.equal(shaderNotFound?.code, 'shader-module-not-found');
  assert.equal(shaderNotFound?.compile, true);

  const meshPanelSrc = readFileSync(
    resolve(root, 'packages/view-plugin-mesh/src/ui/MeshPreviewPanel.tsx'),
    'utf8',
  );
  assert.match(meshPanelSrc, /mesh-preview-error/);
  assert.match(meshPanelSrc, /forgeax:render-error/);
});

test('Item 3: Structured pack syntax diagnostics are extracted and stale session error auto-clears on recovery', async () => {
  const diagnostic = extractPreparationDiagnostic({
    project: { id: 'p1', root: '/Users/you/demo-game', name: 'Demo' },
    projectStatus: {
      phase: 'running',
      sessionId: 's1',
      generation: 1,
      preparation: {
        stage: 'failed',
        generation: 2,
        startedAt: 1000,
        updatedAt: 1200,
        activeCount: 0,
        active: [],
        recent: [],
        error: {
          code: 'pack-source-syntax-error',
          message: 'Pack syntax error',
          hint: 'Fix the TypeScript syntax error and save.',
          filePath: '/Users/you/demo-game/packs/clouds.pack.ts',
          line: 14,
          column: 9,
          diagnosticMessage: "Expected ';' but found 'const'",
        },
      },
    },
  });
  assert.ok(diagnostic);
  assert.equal(diagnostic.code, 'pack-source-syntax-error');
  assert.equal(diagnostic.location, 'packs/clouds.pack.ts:14:9');
  assert.equal(diagnostic.diagnosticMessage, "Expected ';' but found 'const'");
  assert.equal(diagnostic.isPackSource, true);

  const listeners = new Set();
  let snapshot = {
    revision: 1,
    projectDocumentPresentation: 'presenter',
    project: { id: 'p1', root: '/game', name: 'Game' },
    projectTarget: { targetId: 't1', url: 'http://localhost:9000/?forgeaxWorkspaceTarget=t1' },
    projectPhase: 'running',
    projectStatus: {
      phase: 'running',
      sessionId: 's1',
      generation: 1,
      preparation: { stage: 'failed', startedAt: 1, updatedAt: 2, activeCount: 0, active: [], recent: [] },
    },
  };
  const api = {
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getState: async () => snapshot,
    set(next) {
      snapshot = { projectDocumentPresentation: 'presenter', ...next };
      for (const fn of listeners) fn(snapshot);
    },
    reopenProject: async () => {
      throw new Error('Temporary pack failure');
    },
  };
  const win = {
    location: { href: 'http://localhost:8000/' },
    sessionStorage: { getItem: () => null, setItem() {} },
    history: { replaceState() {} },
    performance: { getEntriesByType: () => [{ type: 'navigate' }] },
  };
  const session = createProjectSession(api, { role: 'shell', window: win });
  await session.ready;
  await session.reconnect();
  assert.ok(session.getSnapshot().error, 'Error should be set after failed reconnect');

  // File fixed and preparation recovers to ready -> stale error clears automatically.
  api.set({
    revision: 2,
    project: { id: 'p1', root: '/game', name: 'Game' },
    projectTarget: { targetId: 't1', url: 'http://localhost:9000/?forgeaxWorkspaceTarget=t1' },
    projectPhase: 'running',
    projectStatus: {
      phase: 'running',
      sessionId: 's1',
      generation: 1,
      preparation: { stage: 'ready', generation: 3, startedAt: 1, updatedAt: 5, activeCount: 0, active: [], recent: [] },
    },
  });
  assert.equal(session.getSnapshot().error, null);
  session.dispose();
});

test('Item 3: workspaceAssetFreshnessKey advances on hot-reload asset revision / digest / preparation generation', () => {
  const base = {
    catalogEpoch: 1,
    projectStatus: {
      phase: 'running',
      sessionId: 's1',
      generation: 1,
      preparation: { stage: 'ready', generation: 1, startedAt: 1, updatedAt: 1, activeCount: 0, active: [], recent: [] },
    },
    assets: [
      { guid: 'cloud-1', kind: 'cloud-material', revision: 'rev-1', publicationId: 'pub-1', ddc: { desiredKey: 'key-1' } },
    ],
  };
  const updated = {
    ...base,
    projectStatus: {
      ...base.projectStatus,
      preparation: { ...base.projectStatus.preparation, generation: 2 },
    },
    assets: [
      { guid: 'cloud-1', kind: 'cloud-material', revision: 'rev-2', publicationId: 'pub-2', ddc: { desiredKey: 'key-2' } },
    ],
  };
  const key1 = workspaceAssetFreshnessKey(base, 'cloud-1');
  const key2 = workspaceAssetFreshnessKey(updated, 'cloud-1');
  assert.notEqual(key1, key2);
});

test('Item 4: Renderer health detects WebGPU device-lost and clears cleanly on recovery', () => {
  clearRendererHealth();
  assert.equal(isDeviceLostError('WebGPU device-lost: kIOGPUCommandBufferCallbackErrorInnocentVictim'), true);
  assert.equal(isDeviceLostError('normal network timeout'), false);

  const seen = [];
  const unsubscribe = subscribeRendererHealth(() => seen.push(getRendererHealth()));
  reportRendererHealth({
    kind: 'device-lost',
    code: 'device-lost',
    reason: 'GPU device lost during Play',
    targetId: 'play-1',
  });
  assert.equal(getRendererHealth()?.kind, 'device-lost');
  assert.equal(seen.length, 1);

  clearRendererHealth();
  assert.equal(getRendererHealth(), null);
  unsubscribe();
});

test('Item 4: Host reconnect prober backs off 1s->2s->4s, pauses when hidden, and triggers reconnect when reachable', async () => {
  const scheduled = [];
  const probes = [];
  let hidden = false;
  let visibilityListener;
  let reachable = false;
  let reconnected = 0;

  const prober = createHostReconnectProber({
    delays: [1000, 2000, 4000],
    probe: async () => {
      probes.push(Date.now());
      return reachable;
    },
    onReachable: () => {
      reconnected += 1;
    },
    isHidden: () => hidden,
    subscribeVisibility: (fn) => {
      visibilityListener = fn;
      return () => {
        visibilityListener = undefined;
      };
    },
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimeout: (entry) => {
      if (entry) entry.cleared = true;
    },
  });

  assert.equal(scheduled.at(-1)?.ms, 1000);
  await scheduled.at(-1).fn();
  assert.equal(probes.length, 1);
  assert.equal(reconnected, 0);
  assert.equal(scheduled.at(-1)?.ms, 2000);

  await scheduled.at(-1).fn();
  assert.equal(scheduled.at(-1)?.ms, 4000);

  await scheduled.at(-1).fn();
  assert.equal(scheduled.at(-1)?.ms, 4000, 'Delay must stay capped at 4000ms');

  // Pausing while hidden cancels pending timer and does not schedule until visible.
  hidden = true;
  visibilityListener?.();
  assert.equal(scheduled.at(-1)?.cleared, true);

  reachable = true;
  hidden = false;
  visibilityListener?.();
  // Returning to visible probes cleanly and triggers reconnect when reachable.
  await scheduled.at(-1).fn();
  assert.equal(reconnected, 1);
  prober.dispose();
});

test('Item 5: HTML preview enforces mutually exclusive sandbox isolation (DPR>1 scriptless same-origin + CSP script-src none vs DPR=1/scripted opaque allow-scripts)', async () => {
  const originalDomParser = globalThis.DOMParser;
  const resolverSrc = readFileSync(resolve(root, 'packages/view-plugin-html/src/resolver.ts'), 'utf8');
  const mountSrc = readFileSync(resolve(root, 'packages/view-plugin-html/src/ui/mount.tsx'), 'utf8');
  assert.match(resolverSrc, /hasExecutableHtmlScripts/);
  assert.match(resolverSrc, /hasScripts \? CSP_WITH_SCRIPTS : CSP_NO_SCRIPTS/);
  assert.match(mountSrc, /useSameOriginForRetina = !hasScripts && typeof window !== 'undefined' && window\.devicePixelRatio > 1/);
  assert.match(mountSrc, /useSameOriginForRetina \? 'allow-same-origin' : 'allow-scripts'/);
  assert.doesNotMatch(mountSrc, /allow-scripts[^'"`]*allow-same-origin|allow-same-origin[^'"`]*allow-scripts/);
  assert.equal(typeof resolveStandaloneHtml, 'function');
  assert.equal(originalDomParser, globalThis.DOMParser);
});

test('Item 7: AssetReferenceField wires click on thumbnail, Inspector widens badge/color mode, CB Details switch syncs expanded state', () => {
  const assetRefSrc = readFileSync(resolve(root, 'packages/view-components/src/AssetReferenceField.tsx'), 'utf8');
  assert.match(assetRefSrc, /className="asset-ref-thumb"[\s\S]*?onClick=/);

  const inspCss = readFileSync(resolve(root, 'packages/view-plugin-inspector/src/ui/entity-inspector.css'), 'utf8');
  assert.doesNotMatch(inspCss, /\.insp-entity-body \.badge\s*\{[^}]*max-width:\s*96px/);

  const formCss = readFileSync(resolve(root, 'packages/view-components/src/styles/inspector-form.css'), 'utf8');
  assert.doesNotMatch(formCss, /\.fx-inspector-form__color-mode\s*\{[^}]*width:\s*80px/);

  const cbSrc = readFileSync(resolve(root, 'packages/view-plugin-content-browser/src/ui/ContentBrowserPanel.tsx'), 'utf8');
  assert.match(cbSrc, /checked=\{detailPanelOpen && detailPanelExpanded\}/);

  const playToolbarSrc = readFileSync(resolve(root, 'packages/view-plugin-viewport/src/play-toolbar.ts'), 'utf8');
  assert.doesNotMatch(playToolbarSrc, /fx-viewport-navigation-hint/);
  assert.match(playToolbarSrc, /viewport-output-caveats/);
});
