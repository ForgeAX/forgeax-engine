import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { inspectorFormGroupsFromInspection } from '../packages/view-components/src/inspector-form-model.ts';
import { assetFactsInspection, cloudMaterialDetails } from '../packages/view-plugin-asset/src/cloud-material.ts';
import { splitReadableCardName } from '../packages/view-plugin-content-browser/src/ui/format.ts';
import { actualZoomPan, createHtmlUiViewState } from '../packages/view-plugin-html/src/state.ts';
import { compactInspectorDisplay, formatInspectorBitmask, isBitmaskFieldKey } from '../packages/view-plugin-inspector/src/inspection.ts';
import { extractMaterialPreviewFailure } from '../packages/view-plugin-material/src/preview-failure.ts';
import { isReadOnlyLibrarySourcePath, numericFieldBounds } from '../packages/view-plugin-parameters/src/field-partition.ts';
import { isBrowsableSceneAsset } from '../packages/view-plugin-scene-tree/src/hierarchy.ts';
import {
  formatPreparationSourcePath,
  isSuppressedOfflineTransportError,
  isWorkspaceProjectFailed,
  normalizeOfflineHostConnection,
  sanitizeHostConnectionDetail,
} from '../packages/viewer/src/shell/host-connection-detail.ts';
import { reconcileDockPanels } from '../packages/viewer/src/shell/panel-reconciler.ts';

function createFakeDockApi() {
  const panels = new Map();
  const group = { api: { location: { type: 'grid' }, height: 600 }, panels: [] };
  const api = {
    groups: [group],
    get panels() { return [...panels.values()]; },
    getPanel(id) { return panels.get(id); },
    addPanel(options) {
      let currentParams = options.params ?? {};
      const panel = {
        id: options.id,
        title: options.title,
        group,
        api: {
          setTitle(next) { panel.title = next; },
          getParameters() { return currentParams; },
          updateParameters(next) { currentParams = next; },
          close() {
            panels.delete(options.id);
            const idx = group.panels.indexOf(panel);
            if (idx >= 0) group.panels.splice(idx, 1);
          },
        },
      };
      panels.set(options.id, panel);
      group.panels.push(panel);
      return panel;
    },
  };
  return api;
}

describe('S4 View UI smoothness regressions', () => {
  it('switches HTML preview desktop preset to landscape and computes top-aligned 100% pan', () => {
    const store = createHtmlUiViewState();
    assert.equal(store.getSnapshot().device, 'phone');
    assert.equal(store.getSnapshot().orientation, 'portrait');

    store.selectDevice('desktop');
    const desktop = store.getSnapshot();
    assert.equal(desktop.device, 'desktop');
    assert.equal(desktop.orientation, 'landscape');
    assert.equal(desktop.width, 1440);
    assert.equal(desktop.height, 900);

    // Tall portrait phone in shorter stage aligns top edge inside visible frame (+24px margin)
    const phonePan = actualZoomPan({ width: 900, height: 700 }, { width: 434, height: 940 });
    assert.equal(phonePan.x, 0);
    assert.equal(phonePan.y, 144);
    assert.equal(700 / 2 - 940 / 2 + phonePan.y, 24);

    // Fits comfortably -> centered
    const fitsPan = actualZoomPan({ width: 1400, height: 1100 }, { width: 434, height: 940 });
    assert.deepEqual(fitsPan, { x: 0, y: 0 });
  });

  it('keeps closed Dockview panels closed during reconcile and restores them cleanly on reopen or reset', () => {
    const api = createFakeDockApi();
    const claims = [
      { id: 'viewport', home: { kind: 'page', pageType: 'scene' }, layout: { dock: 'fill', order: 0 }, closable: false },
      { id: 'scene-tree', home: { kind: 'page', pageType: 'scene' }, layout: { dock: 'left', order: 1 } },
      { id: 'inspector', home: { kind: 'page', pageType: 'scene' }, layout: { dock: 'right', order: 2 } },
    ];
    const closed = new Set();
    reconcileDockPanels(api, claims, { closedPanelIds: closed, availableWidth: 1200, availableHeight: 800 });
    assert.deepEqual(api.panels.map((p) => p.id), ['viewport', 'scene-tree', 'inspector']);

    // Closing inspector stays closed across subsequent reconciles
    closed.add('inspector');
    reconcileDockPanels(api, claims, { closedPanelIds: closed, availableWidth: 1100, availableHeight: 800 });
    assert.deepEqual(api.panels.map((p) => p.id), ['viewport', 'scene-tree']);

    // Reopening inspector immediately restores it
    closed.delete('inspector');
    reconcileDockPanels(api, claims, { closedPanelIds: closed, availableWidth: 1100, availableHeight: 800 });
    assert.deepEqual(api.panels.map((p) => p.id), ['viewport', 'scene-tree', 'inspector']);

    // Reset layout cleanly recreates all panels
    reconcileDockPanels(api, claims, { closedPanelIds: closed, forceReset: true, availableWidth: 1100, availableHeight: 800 });
    assert.deepEqual(api.panels.map((p) => p.id), ['viewport', 'scene-tree', 'inspector']);
  });

  it('flags failed project status, normalizes offline host status, suppresses duplicate transport errors, and abbreviates pnpm paths', () => {
    assert.equal(isWorkspaceProjectFailed({ projectStatus: { phase: 'failed' } }), true);
    assert.equal(isWorkspaceProjectFailed({ projectPhase: 'failed' }), true);
    assert.equal(isWorkspaceProjectFailed({ projectStatus: { phase: 'running', preparation: { stage: 'failed' } } }), true);
    assert.equal(isWorkspaceProjectFailed({ projectStatus: { phase: 'running' } }), false);

    assert.equal(normalizeOfflineHostConnection({ phase: 'unconfigured', detail: 'fetch failed' }, false).phase, 'disconnected');
    assert.equal(normalizeOfflineHostConnection({ phase: 'unconfigured', detail: 'No config' }, true).phase, 'disconnected');
    assert.equal(normalizeOfflineHostConnection({ phase: 'unconfigured', detail: 'No config' }, false).phase, 'unconfigured');

    assert.equal(sanitizeHostConnectionDetail('fetch failed'), undefined);
    assert.equal(sanitizeHostConnectionDetail('Backend offline'), undefined);
    assert.equal(sanitizeHostConnectionDetail('Custom diagnostic message'), 'Custom diagnostic message');

    assert.equal(isSuppressedOfflineTransportError('host-transport-failure', 'WebSocket closed'), true);
    assert.equal(isSuppressedOfflineTransportError('asset-open-failed', 'Missing file'), false);

    assert.equal(
      formatPreparationSourcePath('/repo/node_modules/.pnpm/@forgeax+engine@0.8.0_abc/node_modules/@forgeax/engine/content/water/impulse-noise.pack.ts'),
      '@forgeax/engine/content/water/impulse-noise.pack.ts',
    );
    assert.equal(
      formatPreparationSourcePath('assets/world/square.pack.ts'),
      'assets/world/square.pack.ts',
    );
  });

  it('blocks pack authoring open on read-only library sources, parses slider bounds, and deduplicates Kind rows', () => {
    assert.equal(isReadOnlyLibrarySourcePath('@forgeax/engine/content/water/impulse-noise.pack.ts'), true);
    assert.equal(isReadOnlyLibrarySourcePath('node_modules/@forgeax/engine/content/foo.pack.ts'), true);
    assert.equal(isReadOnlyLibrarySourcePath('custom-lib/foo.pack.ts', { assetLibraries: ['custom-lib'] }), true);
    assert.equal(isReadOnlyLibrarySourcePath('assets/world/main.pack.ts', { assetLibraries: ['@forgeax/engine/content'] }), false);

    const bounds = numericFieldBounds({ name: 'roughness', path: ['roughness'], type: 'f32', default: 0.5, range: [0, 1], unit: 'm' });
    assert.deepEqual(bounds, { min: 0, max: 1, step: 0.01, unit: 'm' });
    assert.equal(numericFieldBounds({ name: 'tag', path: ['tag'], type: 'string', default: 'a' }), null);

    const rawCloudInspection = {
      guid: 'cloud-guid-1',
      asset: { guid: 'cloud-guid-1', kind: 'cloud-material', name: 'Cumulus' },
      meta: { kind: 'cloud-material', model: 'program', parameters: [] },
    };
    const groups = inspectorFormGroupsFromInspection(
      assetFactsInspection(rawCloudInspection, cloudMaterialDetails(rawCloudInspection)),
      { identityTitle: '资产事实', locale: 'zh' },
    );
    const identity = groups.find((group) => group.key === 'identity');
    assert.ok(identity);
    const kindFields = identity.fields.filter((field) => field.key === 'kind' || field.key === 'meta.kind');
    assert.equal(kindFields.length, 1);
    assert.equal(kindFields[0].label, '类型');
    assert.ok(identity.fields.some((field) => field.key === 'meta.model'));
  });

  it('extracts material shader compilation failures so preview hides blank fallback', () => {
    const fromBinding = extractMaterialPreviewFailure(
      null,
      {
        target: { targetId: 'mat-1' },
        assetBinding: {
          meta: {
            shaderError: { code: 'wgsl-compile-failed', hint: 'unknown identifier foo at line 12' },
          },
        },
      },
      { guid: 'mat-guid' },
    );
    assert.ok(fromBinding);
    assert.equal(fromBinding.compile, true);
    assert.equal(fromBinding.code, 'wgsl-compile-failed');
    assert.match(fromBinding.hint ?? '', /line 12/);

    const fromDiagnostics = extractMaterialPreviewFailure(
      null,
      {
        target: { targetId: 'mat-2' },
        assetBinding: {
          diagnostics: [{ severity: 'error', code: 'shader-syntax', message: 'unexpected token }' }],
        },
      },
      { guid: 'mat-guid' },
    );
    assert.equal(fromDiagnostics?.compile, true);
    assert.equal(fromDiagnostics?.code, 'shader-syntax');

    const healthy = extractMaterialPreviewFailure(
      null,
      { target: { targetId: 'mat-3' }, assetBinding: { meta: { status: 'ready' } } },
      { guid: 'mat-guid' },
    );
    assert.equal(healthy, undefined);
  });

  it('segments Content Browser card names cleanly, formats 32-bit Inspector bitmasks, and guards unbrowsable Scene Tree assets', () => {
    assert.deepEqual(splitReadableCardName('plugin/scene'), ['plugin/', 'scene']);
    assert.deepEqual(splitReadableCardName('hud.ui.html'), ['hud.', 'ui.', 'html']);

    assert.equal(isBitmaskFieldKey('lightingChannels'), true);
    assert.equal(isBitmaskFieldKey('intensity'), false);
    assert.equal(formatInspectorBitmask(0xFFFFFFFF), '0xFFFFFFFF (all 32)');
    assert.equal(formatInspectorBitmask(0), '0x00000000 (none)');
    assert.equal(formatInspectorBitmask(5), '0x00000005 (bits 0, 2)');

    const formatted = compactInspectorDisplay({
      key: 'lightingChannels',
      label: 'Lighting Channels',
      kind: 'number',
      value: 4294967295,
      rawValue: 4294967295,
    });
    assert.equal(formatted.kind, 'text');
    assert.equal(formatted.value, '0xFFFFFFFF (all 32)');

    const regularNumber = compactInspectorDisplay({
      key: 'intensity',
      label: 'Intensity',
      kind: 'number',
      value: 3.14159265,
      rawValue: 3.14159265,
    });
    assert.equal(regularNumber.kind, 'number');
    assert.equal(regularNumber.value, 3.14159);

    assert.equal(isBrowsableSceneAsset(undefined), false);
    assert.equal(isBrowsableSceneAsset({ guid: 'g1', lifecycle: 'missing', sourcePath: 'a.pack.ts' }), false);
    assert.equal(isBrowsableSceneAsset({ guid: 'g1', lifecycle: 'ready' }), false);
    assert.equal(isBrowsableSceneAsset({ guid: 'g1', lifecycle: 'ready', sourcePath: 'assets/a.pack.ts' }), true);
  });
});
