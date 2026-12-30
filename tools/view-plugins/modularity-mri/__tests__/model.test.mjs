import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MODULARITY_MRI_SCHEMA_VERSION } from '../../../../packages/devkit/src/analyze/types.ts';
import { readFileSync } from 'node:fs';
import {
  buildTopologyIndex,
  buildTreemapRects,
  computeFocusedEdges,
  formatBytes,
  formatCachedTime,
  formatPct,
  localizeDuplicateWarning,
  matchesTopologyFilter,
  normalizeMriError,
  targetToProfileId,
  validateMriReport,
} from '../model.ts';

const locales = JSON.parse(readFileSync(new URL('../locales.json', import.meta.url), 'utf8'));

function sampleReport() {
  return {
    schemaVersion: MODULARITY_MRI_SCHEMA_VERSION,
    generatedAt: '2026-12-28T15:00:00.000Z',
    project: { id: 'demo', name: 'Demo', root: '/tmp/demo' },
    target: 'browser',
    summary: {
      totalFiles: 3,
      totalRawBytes: 1000,
      totalGzipBytes: 400,
      byCategory: {
        js: { files: 1, rawBytes: 600, gzipBytes: 250 },
        wasm: { files: 1, rawBytes: 300, gzipBytes: 100 },
        asset: { files: 1, rawBytes: 100, gzipBytes: 50 },
        shader: { files: 0, rawBytes: 0, gzipBytes: 0 },
        font: { files: 0, rawBytes: 0, gzipBytes: 0 },
        html: { files: 0, rawBytes: 0, gzipBytes: 0 },
        other: { files: 0, rawBytes: 0, gzipBytes: 0 },
      },
      enginePackagesTotal: 4,
      enginePackagesUsed: 3,
      enginePackagesUnused: 1,
      capabilitiesBundled: 1,
      capabilitiesPruned: 1,
      duplicateModuleWarnings: [],
      fallbackPeers: [
        {
          fallbackGroup: 'rhi-backend',
          stem: 'render_wasm_bg.wasm',
          peers: [{ path: 'a.wasm', rawBytes: 300 }],
          reason: 'fallback-peer',
        },
      ],
    },
    files: [
      { path: 'assets/index.js', category: 'js', rawBytes: 600, gzipBytes: 250, isEntry: true },
      { path: 'assets/render.wasm', category: 'wasm', rawBytes: 300, gzipBytes: 100 },
      { path: 'assets/logo.png', category: 'asset', rawBytes: 100, gzipBytes: 50 },
    ],
    wasm: [],
    packages: [
      { name: '@forgeax/engine-ecs', kind: 'engine', used: true, moduleCount: 4, rawBytes: 200, gzipBytesEst: 80, chunks: ['assets/index.js'] },
      { name: '@forgeax/engine-render', kind: 'engine', used: true, moduleCount: 6, rawBytes: 400, gzipBytesEst: 170, chunks: ['assets/index.js'] },
      { name: '@forgeax/engine-extra', kind: 'engine', used: true, moduleCount: 1, rawBytes: 50, gzipBytesEst: 20, chunks: ['assets/index.js'] },
      { name: '@forgeax/engine-unused', kind: 'engine', used: false, moduleCount: 0, rawBytes: 0, gzipBytesEst: 0, chunks: [] },
    ],
    capabilities: [
      { id: 'render.ssao', displayName: 'SSAO', group: 'render', status: 'bundled', fileCount: 1, rawBytes: 120 },
      { id: 'render.hwrt', displayName: 'HWRT', group: 'render', status: 'pruned', fileCount: 0, rawBytes: 0 },
    ],
    architecture: {
      kernelPackages: ['@forgeax/engine-ecs'],
      plugins: [
        {
          id: 'core.scheduler',
          displayName: 'Scheduler',
          packageName: '@forgeax/engine-ecs',
          domain: 'kernel',
          realm: 'world',
          tier: 'kernel',
          sourcePath: 'packages/ecs/src/index.ts',
          capabilities: ['ecs'],
          dependsOn: [],
          status: 'kernel',
          rawBytes: 200,
          chunks: ['assets/index.js'],
        },
        {
          id: 'render.ssao',
          displayName: 'SSAO',
          packageName: '@forgeax/engine-render',
          domain: 'render',
          realm: 'render',
          tier: 'domain',
          sourcePath: 'packages/render/src/ssao.ts',
          capabilities: ['post'],
          dependsOn: ['core.scheduler'],
          fallbackGroup: 'ao',
          status: 'bundled-eager',
          rawBytes: 120,
          chunks: ['assets/index.js'],
        },
        {
          id: 'render.gtao',
          displayName: 'GTAO',
          packageName: '@forgeax/engine-render',
          domain: 'render',
          realm: 'render',
          tier: 'domain',
          sourcePath: 'packages/render/src/gtao.ts',
          capabilities: ['post'],
          dependsOn: ['core.scheduler'],
          fallbackGroup: 'ao',
          status: 'pruned',
          rawBytes: 0,
          chunks: [],
        },
      ],
      coverage: {
        totalPackages: 4,
        sideEffectsFalseCount: 4,
        addonDependencyEdges: 2,
        packagesWithDescriptors: 2,
        totalPlugins: 3,
        bundledEagerCount: 1,
        bundledLazyCount: 0,
        prunedCount: 1,
        unsupportedCount: 0,
        kernelCount: 1,
        kernelBytes: 200,
        pluginBytes: 120,
        byDomain: { kernel: 1, render: 2, simulation: 0, assets: 0, platform: 0, diagnostics: 0 },
      },
      targetMatrix: [],
    },
  };
}

test('validateMriReport accepts valid forgeax-modularity-mri/1 and rejects malformed payloads', () => {
  const valid = validateMriReport(sampleReport());
  assert.equal(valid.ok, true);

  assert.equal(validateMriReport(null).ok, false);
  assert.equal(validateMriReport({ ...sampleReport(), schemaVersion: 'wrong/0' }).ok, false);
  assert.equal(validateMriReport({ ...sampleReport(), files: 'not-array' }).ok, false);
  assert.equal(validateMriReport({ ...sampleReport(), architecture: undefined }).ok, true);
});

test('buildTreemapRects conserves area, sorts descending, has non-negative dims, and caps at 64', () => {
  const items = Array.from({ length: 80 }, (_, idx) => ({
    id: `item-${idx}`,
    label: `item-${idx}`,
    group: 'js',
    value: idx + 1,
  }));
  const rects = buildTreemapRects(items, 800, 400, 64);
  assert.equal(rects.length, 64);
  assert.equal(rects[0].id, 'item-79');
  let area = 0;
  for (const r of rects) {
    assert.ok(r.width > 0 && r.height > 0);
    assert.ok(r.x >= 0 && r.y >= 0);
    area += r.width * r.height;
  }
  assert.ok(Math.abs(area - 800 * 400) < 1e-6);
  assert.deepEqual(buildTreemapRects([{ id: 'zero', label: 'zero', group: 'js', value: 0 }], 100, 100), []);
});

test('buildTopologyIndex derives tiers, lanes, reverse dependents, fallback peers, and undescribed packages', () => {
  const report = sampleReport();
  const index = buildTopologyIndex(report);
  assert.ok(index);
  assert.deepEqual(index.kernelPlugins.map((p) => p.id), ['core.scheduler']);
  assert.deepEqual(index.domainLanes.map((l) => l.domain), ['render']);
  assert.deepEqual(index.dependents.get('core.scheduler'), ['render.gtao', 'render.ssao']);
  assert.deepEqual(index.byFallbackGroup.get('ao')?.map((p) => p.id), ['render.ssao', 'render.gtao']);
  assert.deepEqual(index.undescribedPackages.map((p) => p.name), ['@forgeax/engine-extra', '@forgeax/engine-unused']);

  const edges = computeFocusedEdges(index, 'render.ssao');
  assert.deepEqual(
    edges.map((e) => `${e.kind}:${e.from}->${e.to}`),
    ['dependsOn:render.ssao->core.scheduler', 'fallback:render.ssao->render.gtao'],
  );

  assert.equal(
    matchesTopologyFilter(index.byPluginId.get('render.ssao'), {
      domain: 'render',
      realm: 'render',
      status: 'bundled-eager',
      tier: 'domain',
      query: 'ssao',
    }),
    true,
  );
  assert.equal(buildTopologyIndex({ ...report, architecture: undefined }), null);
});

test('target mapping, formatting, and error normalization preserve structured details', () => {
  assert.equal(targetToProfileId('browser'), 'browser-webgpu');
  assert.equal(targetToProfileId('wechat'), 'wechat');
  assert.equal(targetToProfileId('native'), 'native-desktop');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatPct(0, 0), '0.0%');
  assert.equal(formatPct(25, 100), '25.0%');

  const busy = normalizeMriError(
    {
      code: 'analyze-busy',
      hint: 'busy',
      detail: { busy: true, command: 'forgeax project analyze --root "/x" --target browser --json' },
    },
    'browser',
    false,
    '/x',
  );
  assert.equal(busy.code, 'analyze-busy');
  assert.equal(busy.busy, true);
  assert.match(busy.command, /^pnpm exec forgeax /);

  const wrappedBusy = normalizeMriError(
    {
      code: 'host-transport-failure',
      hint: 'busy',
      detail: { remoteCode: 'analyze-busy', busy: true },
    },
    'browser',
    false,
    '/x',
  );
  assert.equal(wrappedBusy.code, 'analyze-busy');
  assert.equal(wrappedBusy.busy, true);

  const hostAborted = normalizeMriError(
    { code: 'host-assembly-request-aborted', hint: 'Start a fresh request' },
    'browser',
    false,
    '/x',
  );
  assert.equal(hostAborted.code, 'analyze-aborted');
  assert.equal(hostAborted.aborted, true);
});

test('normalizeMriError surfaces detail.reason / failureDetail.reason / payload.reason instead of generic hint', () => {
  const genericHint = 'Inspect the underlying diagnostic and repair the owning input.';
  const fromDetail = normalizeMriError(
    {
      code: 'project-analyze-failed',
      hint: genericHint,
      detail: { reason: "browserType.launch: Executable doesn't exist at /tmp/headless_shell" },
    },
    'browser',
    true,
    '/x',
  );
  assert.match(fromDetail.hint, /Executable doesn't exist/);

  const fromFailureDetail = normalizeMriError(
    {
      code: 'host-transport-failure',
      detail: {
        failure: {
          code: 'project-analyze-failed',
          hint: genericHint,
          detail: { reason: 'Missing forgeax-native.darwin-arm64.node addon' },
        },
      },
    },
    'native',
    false,
    '/x',
  );
  assert.match(fromFailureDetail.hint, /forgeax-native\.darwin-arm64\.node/);

  const fromPayload = normalizeMriError(
    {
      code: 'host-transport-failure',
      detail: {
        failure: {
          code: 'project-analyze-failed',
          hint: 'Custom actionable hint.',
          detail: { payload: { reason: 'Specific underlying cause' } },
        },
      },
    },
    'browser',
    false,
    '/x',
  );
  assert.match(fromPayload.hint, /Custom actionable hint\./);
  assert.match(fromPayload.hint, /Specific underlying cause/);

  const redundantReason = normalizeMriError(
    {
      code: 'analyze-cache-invalid',
      hint: 'Re-run modularity analysis to overwrite the corrupted cache file.',
      detail: { reason: 'analyze-cache-invalid' },
    },
    'native',
    false,
    '/x',
  );
  assert.equal(
    redundantReason.hint,
    'Re-run modularity analysis to overwrite the corrupted cache file.',
  );
});

test('formatCachedTime respects explicit en and zh locales', () => {
  const iso = '2026-12-29T03:52:00.000Z';
  const en = formatCachedTime(iso, 'en');
  const zh = formatCachedTime(iso, 'zh');
  assert.doesNotMatch(en, /[月日]/);
  assert.match(zh, /月|日/);
});

test('localizeDuplicateWarning formats canonical warnings using locale templates', () => {
  const makeT = (catalog) => (key, vars) =>
    catalog[key].replace(/\{\{(\w+)\}\}/g, (_, name) => String(vars[name] ?? ''));
  const enT = makeT(locales.en);
  const zhT = makeT(locales.zh);

  const heavy =
    'Duplicate heavy module "rapier.mjs" (299849 B max) appears in 2 chunks: assets/a.js, assets/b.js';
  assert.match(localizeDuplicateWarning(heavy, enT), /292\.8 KB max/);
  assert.equal(
    localizeDuplicateWarning(heavy, zhT),
    zhT('dupHeavyModule', {
      label: 'rapier.mjs',
      bytes: '292.8 KB',
      count: 2,
      items: 'assets/a.js, assets/b.js',
    }),
  );

  const wasmSized =
    'Duplicate WASM artifact "render_wasm_bg.wasm" (1000000 B) emitted 2 times: a.wasm, b.wasm';
  assert.equal(
    localizeDuplicateWarning(wasmSized, zhT),
    zhT('dupWasmSized', {
      stem: 'render_wasm_bg.wasm',
      bytes: '976.6 KB',
      count: 2,
      items: 'a.wasm, b.wasm',
    }),
  );

  const wasmPlain = 'Duplicate WASM artifact "custom.wasm" emitted 2 times: a.wasm, b.wasm';
  assert.equal(
    localizeDuplicateWarning(wasmPlain, zhT),
    zhT('dupWasmPlain', {
      stem: 'custom.wasm',
      count: 2,
      items: 'a.wasm, b.wasm',
    }),
  );
  assert.equal(localizeDuplicateWarning('Unrecognized warning', zhT), 'Unrecognized warning');
});
