import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderModularityMriHtml } from '../html-report.js';
import { MODULARITY_MRI_SCHEMA_VERSION, type ModularityMriReport } from '../types.js';

const requireFromHere = createRequire(import.meta.url);

function makeSampleReport(overrides: Partial<ModularityMriReport> = {}): ModularityMriReport {
  return {
    schemaVersion: MODULARITY_MRI_SCHEMA_VERSION,
    generatedAt: '2026-12-26T05:30:00.000Z',
    project: {
      id: 'sample-app',
      name: 'Sample App',
      root: '/workspace/sample-app',
    },
    target: 'browser',
    summary: {
      totalFiles: 3,
      totalRawBytes: 512000,
      totalGzipBytes: 180000,
      byCategory: {
        js: { files: 1, rawBytes: 200000, gzipBytes: 70000 },
        wasm: { files: 1, rawBytes: 300000, gzipBytes: 105000 },
        asset: { files: 0, rawBytes: 0, gzipBytes: 0 },
        shader: { files: 0, rawBytes: 0, gzipBytes: 0 },
        font: { files: 0, rawBytes: 0, gzipBytes: 0 },
        html: { files: 1, rawBytes: 12000, gzipBytes: 5000 },
        other: { files: 0, rawBytes: 0, gzipBytes: 0 },
      },
      enginePackagesTotal: 2,
      enginePackagesUsed: 1,
      enginePackagesUnused: 1,
      capabilitiesBundled: 1,
      capabilitiesPruned: 1,
      duplicateModuleWarnings: ['duplicate-group:physics-runtime (2 chunks)'],
    },
    files: [
      {
        path: 'assets/main.js',
        category: 'js',
        rawBytes: 200000,
        gzipBytes: 70000,
        isEntry: true,
        topModules: [{ id: 'src/main.ts', rawBytes: 12000 }],
      },
      {
        path: 'assets/engine.wasm',
        category: 'wasm',
        rawBytes: 300000,
        gzipBytes: 105000,
      },
      {
        path: 'index.html',
        category: 'html',
        rawBytes: 12000,
        gzipBytes: 5000,
      },
    ],
    wasm: [
      {
        path: 'assets/engine.wasm',
        rawBytes: 300000,
        gzipBytes: 105000,
        debugNameBytes: 42000,
        sections: [
          { id: 10, name: 'code', rawBytes: 240000, sharePct: 80 },
          { id: 0, name: 'custom (name)', rawBytes: 42000, sharePct: 14 },
          { id: 11, name: 'data', rawBytes: 18000, sharePct: 6 },
        ],
      },
    ],
    packages: [
      {
        name: '@forgeax/engine-app',
        kind: 'engine',
        used: true,
        moduleCount: 14,
        rawBytes: 120000,
        gzipBytesEst: 42000,
        chunks: ['assets/main.js'],
        pullChain: {
          target: '@forgeax/engine-app',
          entry: 'index.html',
          hops: ['index.html', 'src/main.ts', '@forgeax/engine-app'],
          dynamic: false,
        },
      },
      {
        name: '@forgeax/engine-audio',
        kind: 'engine',
        used: false,
        moduleCount: 0,
        rawBytes: 0,
        gzipBytesEst: 0,
        chunks: [],
      },
    ],
    capabilities: [
      {
        id: 'ui',
        displayName: 'UI Runtime',
        group: 'ui',
        status: 'bundled',
        fileCount: 3,
        rawBytes: 80000,
        pullChain: {
          target: 'ui',
          entry: 'index.html',
          hops: ['index.html', 'src/main.ts', '@forgeax/engine-ui'],
          dynamic: true,
        },
      },
      {
        id: 'water',
        displayName: 'Water',
        group: 'rendering',
        status: 'pruned',
        fileCount: 0,
        rawBytes: 0,
      },
    ],
    ...overrides,
  };
}

function extractEmbeddedReport(html: string): ModularityMriReport {
  const match = html.match(/<script id="mri-data" type="application\/json">([\s\S]*?)<\/script>/);
  expect(match?.[1]).toBeDefined();
  return JSON.parse(match?.[1] ?? '') as ModularityMriReport;
}

describe('renderModularityMriHtml', () => {
  it('renders valid offline HTML with zero external URLs and round-trips JSON without runtime', () => {
    const report = makeSampleReport();
    const html = renderModularityMriHtml(report);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('</html>');
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/<(?:script|link|img)[^>]+(?:src|href)=/i);

    for (const tab of ['topology', 'overview', 'packages', 'capabilities', 'treemap', 'files']) {
      expect(html).toContain(`data-tab="${tab}"`);
      expect(html).toContain(`id="view-${tab}"`);
    }
    expect(html).toContain('Architecture Topology Unavailable');
    expect(html).toContain('0 B Pruned');
    expect(html).toContain('custom (name)');
    expect(html).toContain('Re-run with forgeax project analyze --runtime');

    expect(extractEmbeddedReport(html)).toEqual(report);

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
    expect(scriptMatch?.[1]).toBeDefined();
    expect(() => new Function(scriptMatch?.[1] ?? '')).not.toThrow();
  });

  it('round-trips runtime telemetry when present', () => {
    const report = makeSampleReport({
      runtime: {
        bootWireRawBytes: 420000,
        bootWireGzipBytes: 150000,
        requestCount: 12,
        consoleErrors: ['minor warning'],
        pageErrors: [],
        pluginTree: { name: 'root', children: [{ name: 'physics' }] },
        renderPasses: ['gbuffer', 'lighting', 'tonemap'],
      },
    });
    const html = renderModularityMriHtml(report);

    expect(html).not.toMatch(/https?:\/\//i);
    expect(extractEmbeddedReport(html)).toEqual(report);
  });

  it('safely escapes closing script tags and line separators in embedded JSON and HTML', () => {
    const payload = '</script><script>alert(1)</script><!--\u2028\u2029';
    const report = makeSampleReport({
      project: {
        id: `proj-${payload}`,
        name: `Name ${payload}`,
        root: `/tmp/${payload}`,
      },
      files: [
        {
          path: `assets/${payload}.js`,
          category: 'js',
          rawBytes: 1234,
          gzipBytes: 567,
          topModules: [{ id: payload, rawBytes: 1234 }],
        },
      ],
      runtime: {
        bootWireRawBytes: 1234,
        bootWireGzipBytes: 567,
        requestCount: 1,
        consoleErrors: [payload],
        pageErrors: [`page ${payload}`],
        pluginTree: { note: payload },
      },
    });

    const html = renderModularityMriHtml(report);
    const dataTag = html.match(
      /<script id="mri-data" type="application\/json">([\s\S]*?)<\/script>/,
    );
    expect(dataTag?.[1]).toBeDefined();
    expect(dataTag?.[1]).not.toContain('</script>');
    expect(dataTag?.[1]).not.toContain('\u2028');
    expect(dataTag?.[1]).not.toContain('\u2029');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(extractEmbeddedReport(html)).toEqual(report);
  });

  it('handles empty reports without invalid script syntax', () => {
    const empty = makeSampleReport({
      summary: {
        totalFiles: 0,
        totalRawBytes: 0,
        totalGzipBytes: 0,
        byCategory: {
          js: { files: 0, rawBytes: 0, gzipBytes: 0 },
          wasm: { files: 0, rawBytes: 0, gzipBytes: 0 },
          asset: { files: 0, rawBytes: 0, gzipBytes: 0 },
          shader: { files: 0, rawBytes: 0, gzipBytes: 0 },
          font: { files: 0, rawBytes: 0, gzipBytes: 0 },
          html: { files: 0, rawBytes: 0, gzipBytes: 0 },
          other: { files: 0, rawBytes: 0, gzipBytes: 0 },
        },
        enginePackagesTotal: 0,
        enginePackagesUsed: 0,
        enginePackagesUnused: 0,
        capabilitiesBundled: 0,
        capabilitiesPruned: 0,
        duplicateModuleWarnings: [],
      },
      files: [],
      wasm: [],
      packages: [],
      capabilities: [],
    });
    const html = renderModularityMriHtml(empty);
    expect(extractEmbeddedReport(html)).toEqual(empty);
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
    expect(scriptMatch?.[1]).toBeDefined();
    expect(() => new Function(scriptMatch?.[1] ?? '')).not.toThrow();
  });

  it('renders architecture topology tab and target matrix strictly offline when architecture is present', () => {
    const report = makeSampleReport({
      architecture: {
        kernelPackages: ['@forgeax/engine-plugin', '@forgeax/engine-types', '@forgeax/engine-math'],
        plugins: [
          {
            id: 'forgeax.render.dynamic-gi',
            displayName: 'DynamicGi Hardware Ray-Traced GI',
            packageName: '@forgeax/engine-render-kernel',
            domain: 'render',
            realm: 'render',
            tier: 'domain',
            sourcePath: 'packages/render-kernel/src/plugins/dynamic-gi.ts',
            capabilities: ['webgpu', 'ray-query'],
            dependsOn: [],
            fallbackGroup: 'gi',
            priority: 100,
            status: 'unsupported',
            rawBytes: 0,
            chunks: [],
            unsupportedCapabilities: ['ray-query'],
          },
          {
            id: 'forgeax.render.ssgi',
            displayName: 'Screen-Space Global Illumination (SSGI)',
            packageName: '@forgeax/engine-render-kernel',
            domain: 'render',
            realm: 'render',
            tier: 'domain',
            sourcePath: 'packages/render-kernel/src/plugins/ssgi.ts',
            capabilities: ['webgpu'],
            dependsOn: [],
            fallbackGroup: 'gi',
            priority: 50,
            status: 'bundled-lazy',
            rawBytes: 24000,
            chunks: ['assets/ssgi.js'],
            pullChain: {
              target: 'forgeax.render.ssgi',
              entry: 'src/main.ts',
              hops: ['src/main.ts', 'packages/render-kernel/src/plugins/ssgi.ts'],
              dynamic: true,
            },
          },
          {
            id: 'forgeax.ecs.world',
            displayName: 'ECS World',
            packageName: '@forgeax/engine-ecs',
            domain: 'kernel',
            realm: 'world',
            tier: 'kernel',
            sourcePath: 'packages/ecs/src/plugin-service.ts',
            capabilities: [],
            dependsOn: [],
            status: 'kernel',
            rawBytes: 18000,
            chunks: ['assets/main.js'],
          },
        ],
        coverage: {
          totalPackages: 49,
          sideEffectsFalseCount: 48,
          addonDependencyEdges: 10,
          packagesWithDescriptors: 1,
          totalPlugins: 2,
          bundledEagerCount: 0,
          bundledLazyCount: 1,
          prunedCount: 0,
          unsupportedCount: 1,
          kernelCount: 0,
          kernelBytes: 12000,
          pluginBytes: 24000,
          byDomain: {
            kernel: 0,
            render: 2,
            simulation: 0,
            assets: 0,
            platform: 0,
            diagnostics: 0,
          },
        },
        targetMatrix: [
          {
            target: 'browser-webgpu',
            label: 'Browser WebGPU',
            capabilities: ['webgpu', 'compute', 'workers', 'webaudio', 'dom'],
            totalPlugins: 2,
            eligibleCount: 1,
            prunedCount: 1,
            notablePruned: ['dynamic-gi'],
            prunedPluginIds: ['forgeax.render.dynamic-gi'],
          },
          {
            target: 'browser-webgl2',
            label: 'Browser WebGL2',
            capabilities: ['webgl2', 'workers', 'webaudio', 'dom'],
            totalPlugins: 2,
            eligibleCount: 0,
            prunedCount: 2,
            notablePruned: ['dynamic-gi', 'ssgi'],
            prunedPluginIds: ['forgeax.render.dynamic-gi', 'forgeax.render.ssgi'],
          },
          {
            target: 'wechat',
            label: 'WeChat',
            capabilities: ['webgpu', 'wechat-minigame'],
            totalPlugins: 2,
            eligibleCount: 1,
            prunedCount: 1,
            notablePruned: ['dynamic-gi'],
            prunedPluginIds: ['forgeax.render.dynamic-gi'],
          },
          {
            target: 'native-desktop',
            label: 'Native Desktop',
            capabilities: ['webgpu', 'compute', 'ray-query', 'native-fs', 'webaudio'],
            totalPlugins: 2,
            eligibleCount: 2,
            prunedCount: 0,
            notablePruned: [],
            prunedPluginIds: [],
          },
          {
            target: 'openxr',
            label: 'OpenXR',
            capabilities: ['webgpu', 'compute', 'ray-query', 'native-fs', 'webaudio', 'xr'],
            totalPlugins: 2,
            eligibleCount: 2,
            prunedCount: 0,
            notablePruned: [],
            prunedPluginIds: [],
          },
        ],
      },
    });
    const html = renderModularityMriHtml(report);
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/<(?:script|link|img)[^>]+(?:src|href)=/i);
    expect(html).toContain('Engine Topology');
    expect(html).toContain('Microkernel Core');
    expect(html).toContain('L0 Kernel-Level Plugins');
    expect(html).toContain('L1 Domain Plugins');
    expect(html).toContain('Target Platform Capability Matrix');
    expect(extractEmbeddedReport(html)).toEqual(report);

    const schemaPath = resolve(
      import.meta.dirname,
      '../../../../../schemas/modularity-mri.schema.json',
    );
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
    const Ajv2020 = requireFromHere('ajv/dist/2020') as new (opts: {
      strict: boolean;
    }) => {
      compile: (s: Record<string, unknown>) => { (d: unknown): boolean; errors?: unknown };
    };
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile(schema);
    expect(validate(report), JSON.stringify(validate.errors)).toBe(true);

    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
    expect(scriptMatch?.[1]).toBeDefined();
    expect(() => new Function(scriptMatch?.[1] ?? '')).not.toThrow();
  });
});
