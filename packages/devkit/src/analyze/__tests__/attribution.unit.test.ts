import { describe, expect, it } from 'vitest';
import {
  buildModularityMriReport,
  checkModularityBudget,
  FINE_CAPABILITIES,
} from '../attribution.js';
import { MODULARITY_MRI_SCHEMA_VERSION } from '../types.js';
import { countWasmDebugNameBytes, parseWasmSections } from '../wasm-sections.js';

function encodeUleb128(value: number): number[] {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (v !== 0);
  return bytes;
}

function buildSection(id: number, payload: number[]): number[] {
  return [id, ...encodeUleb128(payload.length), ...payload];
}

function buildSyntheticWasm(): Uint8Array {
  const nameBytes = [...new TextEncoder().encode('name')];
  const customPayload = [
    ...encodeUleb128(nameBytes.length),
    ...nameBytes,
    ...new Array(150).fill(1),
  ];
  const typeSection = buildSection(1, [0x01, 0x60, 0x00, 0x00]);
  const codeSection = buildSection(10, new Array(200).fill(0x0b));
  const customSection = buildSection(0, customPayload);
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...typeSection,
    ...codeSection,
    ...customSection,
  ]);
}

describe('wasm section parser', () => {
  it('parses LEB128 sections and custom debug name section sorted descending by size', () => {
    const wasm = buildSyntheticWasm();
    const sections = parseWasmSections(wasm);
    expect(sections.map((section) => section.name)).toEqual(['code', 'custom (name)', 'type']);
    expect(sections[0]?.id).toBe(10);
    expect(sections[0]?.rawBytes).toBe(203);
    expect(sections[1]?.id).toBe(0);
    expect(countWasmDebugNameBytes(sections)).toBe(sections[1]?.rawBytes);
    const totalPct = sections.reduce((sum, section) => sum + section.sharePct, 0);
    expect(totalPct).toBeGreaterThan(90);
    expect(totalPct).toBeLessThanOrEqual(100);
  });

  it('returns an empty list for invalid or truncated WASM bytes', () => {
    expect(parseWasmSections(new Uint8Array([1, 2, 3]))).toEqual([]);
    expect(
      parseWasmSections(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 10, 0x7f])),
    ).toEqual([]);
  });
});

describe('modularity MRI attribution and budget', () => {
  const projectRoot = '/workspace/demo';
  const entryId = `${projectRoot}/src/main.ts`;
  const appId = `${projectRoot}/node_modules/@forgeax/engine-app/dist/browser.mjs`;
  const fogId = `${projectRoot}/node_modules/@forgeax/engine-render/dist/volumetric-fog.mjs`;
  const rapierId = `${projectRoot}/node_modules/@dimforge/rapier3d-compat/rapier-simd.js`;
  const uiParserId = `${projectRoot}/node_modules/parse5/dist/index.js`;

  it('attributes packages, unused engine packages, fine capabilities, BFS pull chains, and duplicate warnings', () => {
    const report = buildModularityMriReport({
      project: { id: 'demo', name: 'Demo', root: projectRoot },
      target: 'browser',
      generatedAt: '2026-12-26T00:00:00.000Z',
      knownEnginePackages: [
        '@forgeax/engine-app',
        '@forgeax/engine-render',
        '@forgeax/engine-audio',
      ],
      files: [
        { path: 'assets/index.js', category: 'js', rawBytes: 250_000, gzipBytes: 100_000 },
        { path: 'assets/worker.js', category: 'js', rawBytes: 150_000, gzipBytes: 60_000 },
        { path: 'assets/rapier-AAAAAAAA.wasm', category: 'wasm', rawBytes: 1000, gzipBytes: 500 },
        { path: 'assets/rapier-BBBBBBBB.wasm', category: 'wasm', rawBytes: 1000, gzipBytes: 500 },
      ],
      wasm: [],
      modules: [
        {
          id: entryId,
          isEntry: true,
          importedIds: [appId],
          dynamicallyImportedIds: [fogId],
        },
        {
          id: appId,
          isEntry: false,
          importedIds: [uiParserId],
          dynamicallyImportedIds: [rapierId],
        },
        { id: fogId, isEntry: false, importedIds: [], dynamicallyImportedIds: [] },
        { id: rapierId, isEntry: false, importedIds: [], dynamicallyImportedIds: [] },
        { id: uiParserId, isEntry: false, importedIds: [], dynamicallyImportedIds: [] },
      ],
      chunks: [
        {
          fileName: 'assets/index.js',
          isEntry: true,
          modules: [
            { id: entryId, renderedLength: 10_000 },
            { id: appId, renderedLength: 20_000 },
            { id: fogId, renderedLength: 30_000 },
            { id: rapierId, renderedLength: 150_000 },
            { id: uiParserId, renderedLength: 40_000 },
          ],
        },
        {
          fileName: 'assets/worker.js',
          isEntry: false,
          modules: [{ id: rapierId, renderedLength: 150_000 }],
        },
      ],
    });

    expect(report.schemaVersion).toBe(MODULARITY_MRI_SCHEMA_VERSION);
    expect(report.summary.enginePackagesTotal).toBe(3);
    expect(report.summary.enginePackagesUsed).toBe(2);
    expect(report.summary.enginePackagesUnused).toBe(1);
    expect(report.summary.capabilitiesBundled).toBeGreaterThanOrEqual(3);
    expect(report.capabilities.length).toBe(FINE_CAPABILITIES.length);
    expect(report.summary.totalRawBytes).toBe(402_000);
    expect(report.summary.totalGzipBytes).toBe(161_000);

    const unusedAudio = report.packages.find((pkg) => pkg.name === '@forgeax/engine-audio');
    expect(unusedAudio?.used).toBe(false);
    expect(unusedAudio?.rawBytes).toBe(0);

    const parse5 = report.packages.find((pkg) => pkg.name === 'parse5');
    expect(parse5?.used).toBe(true);
    expect(parse5?.pullChain?.dynamic).toBe(false);
    expect(parse5?.pullChain?.hops).toEqual([
      'src/main.ts',
      '@forgeax/engine-app/dist/browser.mjs',
      'parse5/dist/index.js',
    ]);

    const fog = report.capabilities.find((cap) => cap.id === 'volumetric-fog');
    expect(fog?.status).toBe('bundled');
    expect(fog?.pullChain?.dynamic).toBe(true);
    const bloom = report.capabilities.find((cap) => cap.id === 'bloom');
    expect(bloom?.status).toBe('pruned');

    expect(report.summary.duplicateModuleWarnings).toHaveLength(2);
    expect(report.summary.duplicateModuleWarnings.some((w) => w.includes('rapier-simd.js'))).toBe(
      true,
    );
    expect(report.summary.duplicateModuleWarnings.some((w) => w.includes('rapier.wasm'))).toBe(
      true,
    );

    const failing = checkModularityBudget(report, {
      maxRawBytes: 100_000,
      maxGzipBytes: 50_000,
      forbidPackages: ['parse5'],
      forbidCapabilities: ['volumetric-fog'],
      noDuplicateWarnings: true,
    });
    expect(failing.ok).toBe(false);
    expect(failing.violations.length).toBe(6);

    const passing = checkModularityBudget(report, {
      maxRawBytes: 500_000,
      maxGzipBytes: 200_000,
      forbidPackages: ['css-tree'],
      forbidCapabilities: ['bloom'],
    });
    expect(passing).toEqual({ ok: true, violations: [] });
  });

  it('classifies distinct WebGPU/WebGL2 render_wasm binaries as fallback-peer while keeping identical duplicates flagged', () => {
    const projectRoot = '/workspace/dual';
    const report = buildModularityMriReport({
      project: { id: 'dual', name: 'Dual', root: projectRoot },
      target: 'browser',
      generatedAt: '2026-12-27T00:00:00.000Z',
      knownEnginePackages: [],
      files: [
        {
          path: 'assets/render_wasm_webgpu_bg-AAAAAAAA.wasm',
          category: 'wasm',
          rawBytes: 980_000,
          gzipBytes: 320_000,
        },
        {
          path: 'assets/render_wasm_webgl2_bg-BBBBBBBB.wasm',
          category: 'wasm',
          rawBytes: 3_340_000,
          gzipBytes: 1_100_000,
        },
        {
          path: 'assets/rapier-CCCCCCCC.wasm',
          category: 'wasm',
          rawBytes: 250_000,
          gzipBytes: 90_000,
        },
        {
          path: 'assets/rapier-DDDDDDDD.wasm',
          category: 'wasm',
          rawBytes: 250_000,
          gzipBytes: 90_000,
        },
      ],
      wasm: [],
      modules: [],
      chunks: [],
    });

    expect(report.summary.fallbackPeers).toEqual([
      {
        fallbackGroup: 'forgeax.kernel.render-wasm',
        stem: 'render_wasm_bg.wasm',
        reason: 'fallback-peer',
        peers: [
          { path: 'assets/render_wasm_webgl2_bg-BBBBBBBB.wasm', rawBytes: 3_340_000 },
          { path: 'assets/render_wasm_webgpu_bg-AAAAAAAA.wasm', rawBytes: 980_000 },
        ],
      },
    ]);
    expect(report.summary.duplicateModuleWarnings).toEqual([
      'Duplicate WASM artifact "rapier.wasm" (250000 B) emitted 2 times: assets/rapier-CCCCCCCC.wasm, assets/rapier-DDDDDDDD.wasm',
    ]);

    const rapierPeersReport = buildModularityMriReport({
      project: { id: 'rapier-peers', name: 'Rapier Peers', root: projectRoot },
      target: 'browser',
      generatedAt: '2026-12-30T00:00:00.000Z',
      knownEnginePackages: [],
      files: [
        {
          path: 'assets/rapier-DW73lfTs.wasm',
          category: 'wasm',
          rawBytes: 3_345_020,
          gzipBytes: 1_274_130,
        },
        {
          path: 'assets/rapier-simd-Ced3oDDA.wasm',
          category: 'wasm',
          rawBytes: 3_301_676,
          gzipBytes: 1_241_652,
        },
      ],
      wasm: [],
      modules: [],
      chunks: [],
    });
    expect(rapierPeersReport.summary.duplicateModuleWarnings).toEqual([]);
    expect(rapierPeersReport.summary.fallbackPeers).toEqual([
      {
        fallbackGroup: 'forgeax.physics.rapier-wasm',
        stem: 'rapier.wasm',
        reason: 'fallback-peer',
        peers: [
          { path: 'assets/rapier-DW73lfTs.wasm', rawBytes: 3_345_020 },
          { path: 'assets/rapier-simd-Ced3oDDA.wasm', rawBytes: 3_301_676 },
        ],
      },
    ]);

    const identicalRenderWasm = buildModularityMriReport({
      project: { id: 'dup', name: 'Dup', root: projectRoot },
      target: 'browser',
      generatedAt: '2026-12-27T00:00:00.000Z',
      knownEnginePackages: [],
      files: [
        {
          path: 'assets/render_wasm_bg-AAAAAAAA.wasm',
          category: 'wasm',
          rawBytes: 1_000_000,
          gzipBytes: 330_000,
        },
        {
          path: 'assets/render_wasm_bg-BBBBBBBB.wasm',
          category: 'wasm',
          rawBytes: 1_000_000,
          gzipBytes: 330_000,
        },
      ],
      wasm: [],
      modules: [],
      chunks: [],
    });
    expect(identicalRenderWasm.summary.fallbackPeers).toBeUndefined();
    expect(identicalRenderWasm.summary.duplicateModuleWarnings).toEqual([
      'Duplicate WASM artifact "render_wasm_bg.wasm" (1000000 B) emitted 2 times: assets/render_wasm_bg-AAAAAAAA.wasm, assets/render_wasm_bg-BBBBBBBB.wasm',
    ]);
  });

  it('attributes .pnpm nested packages by last /node_modules/ segment and sanitizes virtual pull-chain hops', () => {
    const projectRoot = '/workspace/my-game';
    const entryId = `${projectRoot}/assets/game.ts`;
    const virtualId = `\0virtual:forgeax/plugin-export/engine?source=${encodeURIComponent(
      JSON.stringify([entryId, 'engine']),
    )}`;
    const nobleId = `${projectRoot}/node_modules/.pnpm/@noble+hashes@1.7.1/node_modules/@noble/hashes/sha2.js`;
    const lodashId = `${projectRoot}/node_modules/.pnpm/lodash-es@4.17.21/node_modules/lodash-es/merge.js`;

    const report = buildModularityMriReport({
      project: { id: 'pnpm-demo', name: 'PNPM Demo', root: projectRoot },
      target: 'browser',
      generatedAt: '2026-12-29T00:00:00.000Z',
      knownEnginePackages: [],
      files: [{ path: 'assets/index.js', category: 'js', rawBytes: 20_000, gzipBytes: 8_000 }],
      wasm: [],
      modules: [
        { id: virtualId, isEntry: true, importedIds: [entryId], dynamicallyImportedIds: [] },
        {
          id: entryId,
          isEntry: false,
          importedIds: [nobleId, lodashId],
          dynamicallyImportedIds: [],
        },
        { id: nobleId, isEntry: false, importedIds: [], dynamicallyImportedIds: [] },
        { id: lodashId, isEntry: false, importedIds: [], dynamicallyImportedIds: [] },
      ],
      chunks: [
        {
          fileName: 'assets/index.js',
          isEntry: true,
          modules: [
            { id: entryId, renderedLength: 1000 },
            { id: nobleId, renderedLength: 12_000 },
            { id: lodashId, renderedLength: 7_000 },
          ],
        },
      ],
    });

    expect(report.packages.some((pkg) => pkg.name === '.pnpm')).toBe(false);
    const noble = report.packages.find((pkg) => pkg.name === '@noble/hashes');
    expect(noble?.used).toBe(true);
    expect(noble?.rawBytes).toBe(12_000);
    expect(noble?.pullChain?.hops[0]).toBeDefined();
    expect(noble?.pullChain?.hops[0]).not.toContain('virtual:virtual:');
    expect(noble?.pullChain?.hops[0]).not.toContain('/workspace/my-game');
    expect(report.packages.find((pkg) => pkg.name === 'lodash-es')?.rawBytes).toBe(7_000);
  });

  it('tracks modeling capability and treats 0 B empty facade stubs like bloom as pruned', () => {
    const projectRoot = '/workspace/modeling-demo';
    const bloomFacadeId = `${projectRoot}/packages/engine/dist/facades/render-kernel/plugins/bloom.mjs`;
    const modelingJsId = `${projectRoot}/packages/modeling/dist/index.mjs`;
    const projectEntryId = `${projectRoot}/.forgeax/generated/index.html`;

    const withModeling = buildModularityMriReport({
      project: { id: 'modeling-demo', name: 'Modeling Demo', root: projectRoot },
      target: 'browser',
      generatedAt: '2026-12-30T00:00:00.000Z',
      knownEnginePackages: ['@forgeax/engine-modeling'],
      files: [
        { path: 'assets/index.js', category: 'js', rawBytes: 50_000, gzipBytes: 20_000 },
        {
          path: 'assets/modeling_kernel-Bh5Otv8F.wasm',
          category: 'wasm',
          rawBytes: 6_742_939,
          gzipBytes: 2_699_079,
        },
      ],
      wasm: [],
      modules: [
        {
          id: projectEntryId,
          isEntry: true,
          importedIds: [modelingJsId],
          dynamicallyImportedIds: [],
        },
        { id: bloomFacadeId, isEntry: true, importedIds: [], dynamicallyImportedIds: [] },
        { id: modelingJsId, isEntry: false, importedIds: [], dynamicallyImportedIds: [] },
      ],
      chunks: [
        {
          fileName: 'assets/index.js',
          isEntry: true,
          modules: [
            { id: projectEntryId, renderedLength: 1000 },
            { id: bloomFacadeId, renderedLength: 0 },
            { id: modelingJsId, renderedLength: 120_000 },
          ],
        },
      ],
    });

    const bloom = withModeling.capabilities.find((cap) => cap.id === 'bloom');
    expect(bloom).toEqual({
      id: 'bloom',
      displayName: 'Bloom',
      group: 'post-process',
      status: 'pruned',
      fileCount: 0,
      rawBytes: 0,
    });

    const modeling = withModeling.capabilities.find((cap) => cap.id === 'modeling');
    expect(modeling?.status).toBe('bundled');
    expect(modeling?.fileCount).toBe(2);
    expect(modeling?.rawBytes).toBe(6_862_939);
    expect(modeling?.pullChain?.hops).toEqual([
      '.forgeax/generated/index.html',
      'packages/modeling/dist/index.mjs',
    ]);

    const withoutModeling = buildModularityMriReport({
      project: { id: 'plain', name: 'Plain', root: projectRoot },
      target: 'browser',
      generatedAt: '2026-12-30T00:00:00.000Z',
      knownEnginePackages: ['@forgeax/engine-modeling'],
      files: [{ path: 'assets/index.js', category: 'js', rawBytes: 50_000, gzipBytes: 20_000 }],
      wasm: [],
      modules: [],
      chunks: [],
    });
    expect(withoutModeling.capabilities.find((cap) => cap.id === 'modeling')).toMatchObject({
      status: 'pruned',
      fileCount: 0,
      rawBytes: 0,
    });
  });
});
