import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  apiInspectCommand,
  formatApiInspectOutput,
  parseApiFastPathArgs,
  shouldUseApiFastPath,
} from '../api-inspect.js';
import { runUnifiedCli } from '../unified-cli.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('forgeax api inspector', () => {
  it('lists top-level public facades without internal or three entries by default', async () => {
    const res = await apiInspectCommand({ root: REPO_ROOT });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const value = res.value as {
      facadeCount: number;
      facades: readonly { facade: string; importPath: string }[];
    };
    expect(value.facadeCount).toBeGreaterThan(15);
    const names = value.facades.map((f) => f.facade);
    expect(names).toContain('render');
    expect(names).toContain('water');
    expect(names).toContain('ecs');
    expect(names).not.toContain('three');
    expect(names.some((n) => n.includes('internal'))).toBe(false);
    expect(formatApiInspectOutput(value)).toContain('@forgeax/engine/render');
  });

  it('lists exports for a specific facade and searches across facades', async () => {
    const water = await apiInspectCommand({ root: REPO_ROOT, facade: 'water', limit: 20 });
    expect(water.ok).toBe(true);
    if (!water.ok) return;
    const waterVal = water.value as {
      facade: string;
      totalExports: number;
      symbols: readonly { name: string; kind: string }[];
    };
    expect(waterVal.facade).toBe('water');
    expect(waterVal.totalExports).toBeGreaterThan(5);
    expect(formatApiInspectOutput(waterVal)).toContain('@forgeax/engine/water');

    const search = await apiInspectCommand({ root: REPO_ROOT, search: 'PlanarReflection' });
    expect(search.ok).toBe(true);
    if (!search.ok) return;
    const searchVal = search.value as {
      totalMatches: number;
      matches: readonly { name: string; importPath: string }[];
    };
    expect(searchVal.totalMatches).toBeGreaterThanOrEqual(1);
    expect(searchVal.matches.some((m) => m.name === 'PlanarReflection')).toBe(true);
  }, 30_000);

  it('resolves dotted typeof members (Materials.standard & Materials.volume.cloud) with multi-hop options', async () => {
    const std = await apiInspectCommand({ root: REPO_ROOT, query: 'Materials.standard' });
    expect(std.ok).toBe(true);
    if (!std.ok) return;
    const stdVal = std.value as {
      matchCount: number;
      matches: readonly {
        importPath: string;
        declaration: string;
        relatedTypes?: readonly string[];
      }[];
    };
    expect(stdVal.matchCount).toBe(1);
    const first = stdVal.matches[0];
    expect(first).toBeDefined();
    if (!first) return;
    expect(first.importPath).toBe('@forgeax/engine/render');
    expect(first.declaration).toContain('function standard');
    const relatedBlob = (first.relatedTypes ?? []).join('\n');
    expect(relatedBlob).toContain('StandardOptions');
    expect(relatedBlob).toContain('DefaultStandardOptions');
    expect(relatedBlob).toContain('baseColor');
    expect(relatedBlob).toContain('roughness');
    expect(formatApiInspectOutput(stdVal)).toContain(
      "import { Materials } from '@forgeax/engine/render';",
    );

    const cloud = await apiInspectCommand({ root: REPO_ROOT, query: 'Materials.volume.cloud' });
    expect(cloud.ok).toBe(true);
    if (!cloud.ok) return;
    const cloudVal = cloud.value as { matches: readonly { declaration: string }[] };
    expect(cloudVal.matches[0]?.declaration).toContain('function cloud');
  });

  it('resolves symbols re-exported across multiple export statements from the same module (VolumetricFog & WaterZoneSourceInput)', async () => {
    const fog = await apiInspectCommand({ root: REPO_ROOT, query: 'VolumetricFog' });
    expect(fog.ok).toBe(true);
    if (!fog.ok) return;
    const fogVal = fog.value as { matches: readonly { importPath: string; declaration: string }[] };
    expect(fogVal.matches[0]?.importPath).toBe('@forgeax/engine/render');
    expect(fogVal.matches[0]?.declaration).toContain('extinction');
    expect(fogVal.matches[0]?.declaration).toContain('anisotropy');

    const terrainWgsl = await apiInspectCommand({
      root: REPO_ROOT,
      wgsl: 'TerrainSurfaceInput,TerrainSurface,terrainLayerWeight',
    });
    expect(terrainWgsl.ok).toBe(true);
    if (!terrainWgsl.ok) return;
    const terrainWgslBlob = JSON.stringify(terrainWgsl.value);
    expect(terrainWgslBlob).toContain('forgeax_material::terrain_surface_v1');
    expect(terrainWgslBlob).toContain('worldPos: vec3<f32>');
    expect(terrainWgslBlob).toContain('baseColor: vec3<f32>');
    expect(terrainWgslBlob).toContain('fn terrainLayerWeight');

    const water = await apiInspectCommand({ root: REPO_ROOT, query: 'WaterZoneSourceInput' });
    expect(water.ok).toBe(true);
    if (!water.ok) return;
    const waterVal = water.value as {
      matches: readonly {
        importPath: string;
        declaration: string;
        relatedTypes?: readonly string[];
      }[];
    };
    expect(waterVal.matches[0]?.importPath).toBe('@forgeax/engine/water');
    expect((waterVal.matches[0]?.relatedTypes ?? []).join('\n')).toContain('WaterZoneSource');
  });

  it('returns structured errors with suggestions for unknown symbols, invalid facades, and missing engine', async () => {
    const missingSym = await apiInspectCommand({ root: REPO_ROOT, query: 'PlanarReflectio' });
    expect(missingSym.ok).toBe(false);
    if (!missingSym.ok) {
      expect(missingSym.error.code).toBe('api-symbol-not-found');
      expect(missingSym.error.hint).toContain('PlanarReflection');
    }

    const missingFacade = await apiInspectCommand({ root: REPO_ROOT, facade: 'not-a-facade' });
    expect(missingFacade.ok).toBe(false);
    if (!missingFacade.ok) expect(missingFacade.error.code).toBe('api-facade-not-found');

    const emptyRoot = mkdtempSync(join(tmpdir(), 'forgeax-api-empty-'));
    tempDirs.push(emptyRoot);
    const missingEng = await apiInspectCommand({ root: emptyRoot });
    expect(missingEng.ok).toBe(false);
    if (!missingEng.ok) expect(missingEng.error.code).toBe('api-engine-not-found');
  });

  it('wires positional query through runUnifiedCli', async () => {
    const res = await runUnifiedCli(['api', 'VolumetricFog', '--root', REPO_ROOT]);
    expect(res.ok).toBe(true);
    expect(res.command).toBe('api');
  }, 30_000);

  it('resolves namespace re-exports (mat4 & mat4.lookAt)', async () => {
    const ns = await apiInspectCommand({ root: REPO_ROOT, query: 'mat4', facade: 'math' });
    expect(ns.ok).toBe(true);
    if (ns.ok) {
      const text = formatApiInspectOutput(ns.value);
      expect(text).toContain('export namespace mat4');
      expect(text).toContain('lookAt');
    }

    const nsMember = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'mat4.lookAt',
      facade: 'math',
    });
    expect(nsMember.ok).toBe(true);
    if (nsMember.ok) {
      const text = formatApiInspectOutput(nsMember.value);
      expect(text).toContain('mat4.lookAt');
      expect(text).toContain('function lookAt');
    }
  });

  it('resolves comma-separated batches across facades and runtime --values', async () => {
    const batch = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'PlanarReflection,WaterZoneInput,mat4.lookAt',
    });
    expect(batch.ok).toBe(true);
    if (batch.ok) {
      const val = batch.value as {
        batch: boolean;
        queryCount: number;
        results: readonly unknown[];
      };
      expect(val.batch).toBe(true);
      expect(val.queryCount).toBe(3);
      expect(val.results).toHaveLength(3);
      const formatted = formatApiInspectOutput(val);
      expect(formatted).toContain('PlanarReflection');
      expect(formatted).toContain('WaterZoneInput');
      expect(formatted).toContain('lookAt');
    }

    const withValues = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'WATER_BASE_PARAMETERS',
      values: true,
    });
    expect(withValues.ok).toBe(true);
    if (withValues.ok) {
      const formatted = formatApiInspectOutput(withValues.value);
      expect(formatted).toContain('Runtime Value (--values)');
      expect(formatted).toContain('absorptionDistanceM');
    }
  }, 30_000);

  it('searches interface members and module augmentations across all public subpaths (devkitAppOptions)', async () => {
    const res = await apiInspectCommand({ root: REPO_ROOT, search: 'devkitAppOptions' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const val = res.value as {
      totalMatches: number;
      matches: readonly {
        facade: string;
        importPath: string;
        name: string;
        kind: string;
        owner?: string;
        member?: string;
        moduleSpecifier?: string;
      }[];
    };
    expect(val.totalMatches).toBeGreaterThanOrEqual(2);
    // Exact symbol match ranks first, followed by augmentation/member matches with Owner.member.
    expect(val.matches[0]?.name).toBe('DevKitAppOptions');
    expect(val.matches[0]?.importPath).toBe('@forgeax/engine/devkit/plugin-build');
    const aug = val.matches.find((m) => m.name === 'EngineContextServices.devkitAppOptions');
    expect(aug).toBeDefined();
    expect(aug?.kind).toBe('augmentation-member');
    expect(aug?.importPath).toBe('@forgeax/engine/devkit/plugin-build');
    expect(aug?.moduleSpecifier).toBe('@forgeax/engine-plugin');
    expect(formatApiInspectOutput(val)).toContain('EngineContextServices.devkitAppOptions');

    // Augmentation member can also be queried directly.
    const direct = await apiInspectCommand({ root: REPO_ROOT, query: 'devkitAppOptions' });
    expect(direct.ok).toBe(true);
    if (direct.ok) {
      const text = formatApiInspectOutput(direct.value);
      expect(text).toContain('@forgeax/engine/devkit/plugin-build');
      expect(text).toContain('DevKitAppOptions');
    }
  }, 30_000);

  it('deeply expands Materials.surface option types including StandardOpts and custom surface fields', async () => {
    const res = await apiInspectCommand({ root: REPO_ROOT, query: 'Materials.surface' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const formatted = formatApiInspectOutput(res.value);
    for (const token of [
      'SurfaceMaterialOptions',
      'DefaultStandardOptions',
      'StandardOpts',
      'CustomStandardSurfaceBase',
      'baseColor',
      'roughness',
      'metallic',
      'normalScale',
      'clearcoat',
      'diffuseTransmission',
      'surfaceWgsl',
      'surfaceModule',
    ]) {
      expect(formatted, `Materials.surface output should contain ${token}`).toContain(token);
    }
  }, 30_000);

  it('inspects WGSL contracts via --wgsl and auto-falls back when plain queries name WGSL structs', async () => {
    const direct = await apiInspectCommand({ root: REPO_ROOT, wgsl: 'SurfaceInput' });
    expect(direct.ok).toBe(true);
    if (direct.ok) {
      const text = formatApiInspectOutput(direct.value);
      expect(text).toContain('forgeax_material::surface_v1');
      expect(text).toContain('struct SurfaceInput');
      expect(text).toContain('positionWS');
      expect(text).toContain('frameTime');
    }

    const waterWgsl = await apiInspectCommand({
      root: REPO_ROOT,
      wgsl: 'SingleLayerWaterSurfaceInput',
    });
    expect(waterWgsl.ok).toBe(true);
    if (waterWgsl.ok) {
      const text = formatApiInspectOutput(waterWgsl.value);
      expect(text).toContain('forgeax_material::single_layer_water_surface_v1');
      expect(text).toContain('struct SingleLayerWaterSurfaceInput');
    }

    const listed = await apiInspectCommand({ root: REPO_ROOT, wgsl: 'list' });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const text = formatApiInspectOutput(listed.value);
      expect(text).toContain('forgeax_material::surface_v1');
    }

    // Automatic fallback on plain comma-batched query when no TS symbol matches.
    const autoFallback = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'SurfaceInput,SurfaceData',
    });
    expect(autoFallback.ok).toBe(true);
    if (autoFallback.ok) {
      const text = formatApiInspectOutput(autoFallback.value);
      expect(text).toContain('struct SurfaceInput');
      expect(text).toContain('struct SurfaceData');
    }

    // Unified CLI wires --wgsl cleanly through schema validation.
    const cliWgsl = await runUnifiedCli(['api', '--wgsl', 'SurfaceInput', '--root', REPO_ROOT]);
    expect(cliWgsl.ok).toBe(true);
    expect(cliWgsl.command).toBe('api');

    // --search <pattern> --wgsl and --wgsl --search <pattern> treat --wgsl as WGSL search without parse errors.
    expect(
      parseApiFastPathArgs(['api', '--search', 'SurfaceInput', '--wgsl', '--root', REPO_ROOT]),
    ).toMatchObject({
      options: { search: 'SurfaceInput', wgsl: true, root: REPO_ROOT },
    });
    expect(
      parseApiFastPathArgs(['api', '--wgsl', '--search', 'SurfaceInput', '--root', REPO_ROOT]),
    ).toMatchObject({
      options: { search: 'SurfaceInput', wgsl: true, root: REPO_ROOT },
    });
    expect(parseApiFastPathArgs(['api', '--wgsl', '--root', REPO_ROOT])).toMatchObject({
      options: { wgsl: true, root: REPO_ROOT },
    });
    expect(
      parseApiFastPathArgs([
        'api',
        '--wgsl=false',
        '--search',
        'PlanarReflection',
        '--root',
        REPO_ROOT,
      ]),
    ).toMatchObject({
      options: { search: 'PlanarReflection', wgsl: false, root: REPO_ROOT },
    });

    const searchWgslExact = await apiInspectCommand({
      root: REPO_ROOT,
      search: 'SurfaceInput',
      wgsl: true,
    });
    expect(searchWgslExact.ok).toBe(true);
    if (searchWgslExact.ok) {
      const text = formatApiInspectOutput(searchWgslExact.value);
      expect(text).toContain('forgeax_material::surface_v1');
      expect(text).toContain('struct SurfaceInput');
    }

    const searchWgslPartial = await apiInspectCommand({
      root: REPO_ROOT,
      search: 'Surface',
      wgsl: true,
    });
    expect(searchWgslPartial.ok).toBe(true);
    if (searchWgslPartial.ok) {
      const text = formatApiInspectOutput(searchWgslPartial.value);
      expect(text).toContain('struct SurfaceInput');
      expect(text).toContain('struct SurfaceData');
    }

    const bareWgsl = await apiInspectCommand({ root: REPO_ROOT, wgsl: true });
    expect(bareWgsl.ok).toBe(true);
    if (bareWgsl.ok) {
      expect(formatApiInspectOutput(bareWgsl.value)).toContain('forgeax_material::surface_v1');
    }

    const cliSearchWgsl = await runUnifiedCli([
      'api',
      '--search',
      'SurfaceInput',
      '--wgsl',
      '--root',
      REPO_ROOT,
    ]);
    expect(cliSearchWgsl.ok).toBe(true);
    expect(cliSearchWgsl.command).toBe('api');
    expect(formatApiInspectOutput(cliSearchWgsl.value)).toContain('struct SurfaceInput');

    const cliWgslSearch = await runUnifiedCli([
      'api',
      '--wgsl',
      '--search',
      'SurfaceInput',
      '--root',
      REPO_ROOT,
    ]);
    expect(cliWgslSearch.ok).toBe(true);
    expect(cliWgslSearch.command).toBe('api');
    expect(formatApiInspectOutput(cliWgslSearch.value)).toContain('struct SurfaceInput');
  }, 30_000);

  it('persists and invalidates the disk index cache cleanly and supports the CLI fast path', async () => {
    const projRoot = mkdtempSync(join(tmpdir(), 'forgeax-api-cache-'));
    tempDirs.push(projRoot);
    const engineDir = join(projRoot, 'node_modules/@forgeax/engine');
    mkdirSync(join(engineDir, 'dist/facades'), { recursive: true });
    writeFileSync(
      join(engineDir, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        version: '1.2.3',
        exports: {
          './*': { types: './dist/facades/*.d.ts', import: './dist/facades/*.mjs' },
        },
      }),
    );
    const facadeFile = join(engineDir, 'dist/facades/demo.d.ts');
    writeFileSync(facadeFile, 'export interface AlphaWidget { readonly alphaProp: number; }\n');

    const first = await apiInspectCommand({ root: projRoot, query: 'AlphaWidget' });
    expect(first.ok).toBe(true);
    const cacheFile = join(projRoot, '.forgeax/cache/api-inspect-v1.json');
    expect(existsSync(cacheFile)).toBe(true);
    expect(existsSync(join(projRoot, '.forgeax/.gitignore'))).toBe(true);
    const cachedJson = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
      engineVersion: string;
      facades: Record<string, unknown>;
    };
    expect(cachedJson.engineVersion).toBe('1.2.3');
    expect(cachedJson.facades.demo).toBeDefined();

    // Warm hit resolves member search and symbol query from cache.
    const warmSearch = await apiInspectCommand({ root: projRoot, search: 'alphaProp' });
    expect(warmSearch.ok).toBe(true);
    if (warmSearch.ok) {
      expect(formatApiInspectOutput(warmSearch.value)).toContain('AlphaWidget.alphaProp');
    }

    // Mutate facade .d.ts -> cache must invalidate automatically and never serve stale symbols.
    writeFileSync(facadeFile, 'export interface BetaWidget { readonly betaProp: string; }\n');
    const afterChange = await apiInspectCommand({ root: projRoot, query: 'BetaWidget' });
    expect(afterChange.ok).toBe(true);
    if (afterChange.ok) {
      expect(formatApiInspectOutput(afterChange.value)).toContain('betaProp: string');
    }
    const staleQuery = await apiInspectCommand({ root: projRoot, query: 'AlphaWidget' });
    expect(staleQuery.ok).toBe(false);

    // Fast-path argument parser matches unified-cli behavior.
    expect(shouldUseApiFastPath(['api', 'Materials.standard', '--json'])).toBe(true);
    expect(shouldUseApiFastPath(['api', '--help'])).toBe(false);
    expect(shouldUseApiFastPath(['api', '--input', '{}'])).toBe(false);
    expect(shouldUseApiFastPath(['help', 'api'])).toBe(false);
    expect(
      parseApiFastPathArgs(['api', '--json', '--wgsl', 'SurfaceInput', '--root', projRoot]),
    ).toMatchObject({
      json: true,
      options: { wgsl: 'SurfaceInput', root: projRoot, json: true },
    });
    expect(() => parseApiFastPathArgs(['api', '--unknown-flag'])).toThrow(/unknown command flag/);

    // Verify the compiled CLI fast path when dist/cli.mjs exists.
    const cliDist = resolve(REPO_ROOT, 'packages/devkit/dist/cli.mjs');
    if (existsSync(cliDist)) {
      // Symlink a lightweight consumer root to real engine facades to test CLI end-to-end.
      const consumerRoot = mkdtempSync(join(tmpdir(), 'forgeax-api-cli-'));
      tempDirs.push(consumerRoot);
      mkdirSync(join(consumerRoot, 'node_modules/@forgeax'), { recursive: true });
      symlinkSync(
        resolve(REPO_ROOT, 'packages/engine'),
        join(consumerRoot, 'node_modules/@forgeax/engine'),
        'dir',
      );
      const out = execFileSync(
        process.execPath,
        [cliDist, 'api', '--wgsl', 'SurfaceInput', '--root', consumerRoot, '--json'],
        { encoding: 'utf8' },
      );
      const parsed = JSON.parse(out) as { ok: boolean; command: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.command).toBe('api');

      for (const wgslSearchArgs of [
        ['api', '--search', 'SurfaceInput', '--wgsl', '--root', consumerRoot, '--json'],
        ['api', '--wgsl', '--search', 'SurfaceInput', '--root', consumerRoot, '--json'],
      ]) {
        const searchOut = execFileSync(process.execPath, [cliDist, ...wgslSearchArgs], {
          encoding: 'utf8',
        });
        const searchParsed = JSON.parse(searchOut) as {
          ok: boolean;
          command: string;
          value?: { wgsl?: string; matchCount?: number };
        };
        expect(searchParsed.ok).toBe(true);
        expect(searchParsed.command).toBe('api');
        expect(searchParsed.value?.wgsl).toBe('SurfaceInput');
        expect(searchParsed.value?.matchCount).toBeGreaterThanOrEqual(1);
      }
    }
  }, 30_000);

  it('strips verbose JSDoc comments by default (--docs opts in) and deduplicates shared related types across batches', async () => {
    const compact = await apiInspectCommand({ root: REPO_ROOT, query: 'Materials.standard' });
    const withDocs = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'Materials.standard',
      docs: true,
    });
    expect(compact.ok).toBe(true);
    expect(withDocs.ok).toBe(true);
    if (!compact.ok || !withDocs.ok) return;
    const compactText = formatApiInspectOutput(compact.value);
    const docsText = formatApiInspectOutput(withDocs.value);
    expect(compactText).not.toContain('/**');
    expect(docsText).toContain('/**');
    expect(compactText.length).toBeLessThan(docsText.length * 0.75);

    const batch = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'Materials.standard,Materials.surface',
    });
    expect(batch.ok).toBe(true);
    if (!batch.ok) return;
    const batchText = formatApiInspectOutput(batch.value);
    const occurrences = batchText.match(/\binterface StandardOpts\b/g)?.length ?? 0;
    expect(occurrences).toBeLessThanOrEqual(1);
    expect(parseApiFastPathArgs(['api', 'Materials.standard', '--docs']).options.docs).toBe(true);
  });

  it('formats ECS components as compact flat field blocks with inline defaults and compacts --values output', async () => {
    const res = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'PlanarReflection,PointLight',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const text = formatApiInspectOutput(res.value);
    expect(text).toContain('Component PlanarReflection {');
    expect(text).toContain('distortion: f32 = 5;');
    expect(text).toContain('Component PointLight {');
    expect(text).toContain('range: f32 = Infinity;');
    expect(text).toContain('sourceRadius: f32 = 0;');
    expect(text).toContain('color: array<f32, 3> = [1, 1, 1];');
    expect(text).not.toContain('import("@forgeax/engine-ecs").Component<');

    const withValues = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'PointLight',
      values: true,
    });
    expect(withValues.ok).toBe(true);
    if (!withValues.ok) return;
    const valText = formatApiInspectOutput(withValues.value);
    // Bypass A fix: compact ECS Component declarations already include every field default inline,
    // so --values must not append a redundant 60-line JSON dump.
    expect(valText).toContain('Component PointLight {');
    expect(valText).toContain('range: f32 = Infinity;');
    expect(valText).toContain('color: array<f32, 3> = [1, 1, 1];');
    expect(valText).not.toContain('Runtime Value (--values)');
    expect(JSON.stringify(withValues.value)).not.toContain('"arrayMeta"');
  });

  it('closes 8.8 KB budget bypasses across --values, --expand, and oversized unflagged batches', async () => {
    // Bypass A: ECS Component with --values skips redundant JSON, while plain constant keeps --values.
    const mixedValues = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'PointLight,DirectionalLight,WATER_BASE_PARAMETERS',
      values: true,
    });
    expect(mixedValues.ok).toBe(true);
    if (!mixedValues.ok) return;
    const mixedText = formatApiInspectOutput(mixedValues.value);
    expect(Buffer.byteLength(mixedText, 'utf8')).toBeLessThanOrEqual(8_800);
    expect(mixedText).toContain('Component PointLight {');
    expect(mixedText).toContain('Component DirectionalLight {');
    expect(mixedText).toContain('Runtime Value (--values)');
    expect(mixedText).toContain('absorptionDistanceM');
    // Only one Runtime Value block (for WATER_BASE_PARAMETERS), not for the ECS Components.
    expect(mixedText.match(/Runtime Value \(--values\)/g)?.length ?? 0).toBe(1);

    // Bypass B: batched --expand strictly enforces <= 8,800 bytes and cleanly omits tail symbols.
    const oversizedQueries = [
      'Materials.standard',
      'Materials.surface',
      'StandardOptions',
      'SurfaceMaterialOptions',
      'VolumetricCloudLayer',
      'DirectionalLight',
      'Camera',
      'PlanarReflection',
      'VolumetricFog',
      'PointLight',
      'SpotLight',
      'WaterZoneInput',
      'WaterZoneSourceInput',
      'WaterSurface',
      'WATER_BASE_PARAMETERS',
    ];
    const expandedBatch = await apiInspectCommand({
      root: REPO_ROOT,
      query: oversizedQueries.join(','),
      docs: true,
      expand: true,
    });
    expect(expandedBatch.ok).toBe(true);
    if (!expandedBatch.ok) return;
    const expandedText = formatApiInspectOutput(expandedBatch.value);
    expect(Buffer.byteLength(expandedText, 'utf8')).toBeLessThanOrEqual(8_800);
    expect(expandedText).toContain('to stay <= 8.8 KB:');
    expect(expandedText).toContain('forgeax api <Symbol>');

    // Bypass C: unflagged batch whose compacted primaries still exceed 8.8 KB cleanly omits tail
    // symbols instead of overflowing past the ceiling.
    const hugeSyntheticBatch = {
      batch: true,
      queryCount: 12,
      results: Array.from({ length: 12 }, (_, idx) => {
        const name = `SyntheticBigInterface${idx + 1}`;
        const fields = Array.from(
          { length: 28 },
          (__, f) => `  readonly field${f}_alpha_beta_gamma: number;`,
        ).join('\n');
        return {
          query: name,
          matchCount: 1,
          matches: [
            {
              name,
              kind: 'interface',
              facade: 'render',
              importPath: '@forgeax/engine/render',
              declaration: `export interface ${name} {\n${fields}\n}`,
            },
          ],
        };
      }),
    };
    const syntheticText = formatApiInspectOutput(hugeSyntheticBatch);
    expect(Buffer.byteLength(syntheticText, 'utf8')).toBeLessThanOrEqual(8_800);
    expect(syntheticText).toContain('SyntheticBigInterface1');
    expect(syntheticText).toContain('SyntheticBigInterface12');
    expect(syntheticText).toContain('to stay <= 8.8 KB:');
    expect(syntheticText).toContain('forgeax api <Symbol>');
    expect(syntheticText).not.toContain('export interface SyntheticBigInterface12');
  }, 30_000);

  it('compacts verbose nested Component AST descriptors and enforces <= 8.8 KB batch budget even with --docs', async () => {
    const { formatCompactComponentDeclaration } = await import('../api-inspect/compact.js');
    const verboseNested = [
      '/**',
      ' * Controls directional sun lighting and cascaded shadows.',
      ' *',
      ' * Long multi-paragraph explanation that should collapse to one line under --docs.',
      ' * @example world.spawn(DirectionalLight, { intensity: 3 });',
      ' */',
      'export declare const DirectionalLight: import("@forgeax/engine-ecs").Component<"DirectionalLight", {',
      '  /** World-space direction vector pointing from the sun. */',
      '  readonly direction: {',
      '    readonly type: "vec3";',
      '    readonly default: readonly [0, -1, 0];',
      '  };',
      '  readonly color: {',
      '    readonly type: "vec3";',
      '    readonly default: readonly [1, 1, 1];',
      '  };',
      '  readonly intensity: {',
      '    readonly type: "f32";',
      '    readonly default: 1;',
      '  };',
      '}>;',
    ].join('\n');

    const compactNoDocs = formatCompactComponentDeclaration(verboseNested, undefined, false);
    expect(compactNoDocs).toBe(
      [
        'Component DirectionalLight {',
        '  direction: vec3 = [0, -1, 0];',
        '  color: vec3 = [1, 1, 1];',
        '  intensity: f32 = 1;',
        '}',
      ].join('\n'),
    );

    const compactWithDocs = formatCompactComponentDeclaration(verboseNested, undefined, true);
    expect(compactWithDocs).toContain(
      '/** Controls directional sun lighting and cascaded shadows. */',
    );
    expect(compactWithDocs).toContain(
      '  direction: vec3 = [0, -1, 0]; // World-space direction vector pointing from the sun.',
    );
    expect(compactWithDocs).not.toContain('@example');

    // Batched multi-symbol query with --docs stays strictly under 8,800 chars (formatted) and < 10 KB (JSON)
    // while keeping 100% of every queried symbol.
    const batchSymbols = [
      'Materials.standard',
      'Materials.surface',
      'VolumetricCloudLayer',
      'DirectionalLight',
      'Camera',
      'PlanarReflection',
      'VolumetricFog',
      'PointLight',
      'SpotLight',
    ];
    const batchDocs = await apiInspectCommand({
      root: REPO_ROOT,
      query: batchSymbols.join(','),
      docs: true,
    });
    expect(batchDocs.ok).toBe(true);
    if (!batchDocs.ok) return;
    const formatted = formatApiInspectOutput(batchDocs.value);
    const jsonEnvelope = JSON.stringify({
      ok: true,
      command: 'api',
      value: batchDocs.value,
      artifacts: [],
    });
    expect(formatted.length).toBeLessThanOrEqual(8_800);
    expect(jsonEnvelope.length).toBeLessThan(10_000);
    for (const sym of [
      'Materials.standard',
      'Materials.surface',
      'Component VolumetricCloudLayer',
      'Component DirectionalLight',
      'Component Camera',
      'Component PlanarReflection',
      'Component VolumetricFog',
      'Component PointLight',
      'Component SpotLight',
    ]) {
      expect(formatted, `batch output must preserve ${sym}`).toContain(sym);
    }

    // Heavier --docs batch with large related option interfaces triggers progressive compaction,
    // stays strictly <= 8,800 chars formatted and < 10 KB JSON, preserves every queried symbol,
    // and appends the crisp 1-line omission note.
    const heavyDocs = await apiInspectCommand({
      root: REPO_ROOT,
      query: [
        'Materials.standard',
        'Materials.surface',
        'StandardOptions',
        'SurfaceMaterialOptions',
        'VolumetricCloudLayer',
        'DirectionalLight',
        'Camera',
        'PlanarReflection',
        'SpotLight',
      ].join(','),
      docs: true,
    });
    expect(heavyDocs.ok).toBe(true);
    if (!heavyDocs.ok) return;
    const heavyFormatted = formatApiInspectOutput(heavyDocs.value);
    const heavyJson = JSON.stringify({
      ok: true,
      command: 'api',
      value: heavyDocs.value,
      artifacts: [],
    });
    expect(heavyFormatted.length).toBeLessThanOrEqual(8_800);
    expect(heavyJson.length).toBeLessThan(10_000);
    for (const sym of [
      'Materials.standard',
      'Materials.surface',
      'StandardOptions',
      'SurfaceMaterialOptions',
      'Component VolumetricCloudLayer',
      'Component DirectionalLight',
      'Component Camera',
      'Component PlanarReflection',
      'Component SpotLight',
    ]) {
      expect(heavyFormatted, `heavy batch must preserve ${sym}`).toContain(sym);
    }
    expect(heavyFormatted).toContain(
      'Pass --expand or query one symbol for full JSDoc/related types',
    );
  }, 30_000);

  it('reuses machine-local shared API index cache across separate projects and invalidates on .d.ts edits', async () => {
    const sharedDir = mkdtempSync(join(tmpdir(), 'forgeax-api-shared-cache-'));
    const projA = mkdtempSync(join(tmpdir(), 'forgeax-api-proj-a-'));
    const projB = mkdtempSync(join(tmpdir(), 'forgeax-api-proj-b-'));
    tempDirs.push(sharedDir, projA, projB);

    const fixedMtime = new Date('2026-01-01T00:00:00.000Z');
    const setupFakeEngine = (projRoot: string, dtsContent: string) => {
      const engineDir = join(projRoot, 'node_modules/@forgeax/engine');
      mkdirSync(join(engineDir, 'dist/facades'), { recursive: true });
      const pkgPath = join(engineDir, 'package.json');
      const dtsPath = join(engineDir, 'dist/facades/demo.d.ts');
      writeFileSync(
        pkgPath,
        JSON.stringify({
          name: '@forgeax/engine',
          version: '9.9.9-shared-test',
          exports: {
            './*': { types: './dist/facades/*.d.ts', import: './dist/facades/*.mjs' },
          },
        }),
      );
      writeFileSync(dtsPath, dtsContent);
      utimesSync(dtsPath, fixedMtime, fixedMtime);
      return { pkgPath, dtsPath };
    };

    const { utimesSync } = await import('node:fs');
    const { collectFacades, isDefaultPublicFacade, loadOrBuildApiIndex } = await import(
      '../api-inspect/index-cache.js'
    );

    const a = setupFakeEngine(projA, 'export interface SharedWidget { readonly ok: boolean; }\n');
    const b = setupFakeEngine(projB, 'export interface SharedWidget { readonly ok: boolean; }\n');

    const prevEnv = process.env.FORGEAX_API_CACHE_DIR;
    process.env.FORGEAX_API_CACHE_DIR = sharedDir;
    try {
      const facA = collectFacades(a.pkgPath);
      const defA = facA.facades.filter((f) => isDefaultPublicFacade(f.facade));
      const firstA = await loadOrBuildApiIndex(projA, a.pkgPath, facA.engineVersion, defA);
      expect(firstA.cacheHit).toBe(false);

      // Brand-new project B with identical engine package bytes hits the shared machine cache.
      const facB = collectFacades(b.pkgPath);
      const defB = facB.facades.filter((f) => isDefaultPublicFacade(f.facade));
      const firstB = await loadOrBuildApiIndex(projB, b.pkgPath, facB.engineVersion, defB);
      expect(firstB.cacheHit).toBe(true);
      expect(firstB.index.facades.demo?.typesPath).toBe(b.dtsPath);

      // Editing a facade in project B invalidates both caches cleanly.
      writeFileSync(b.dtsPath, 'export interface UpdatedWidget { readonly v: number; }\n');
      const afterEditB = await loadOrBuildApiIndex(projB, b.pkgPath, facB.engineVersion, defB);
      expect(afterEditB.cacheHit).toBe(false);
      expect(afterEditB.index.facades.demo?.symbols.UpdatedWidget).toBeDefined();
      expect(afterEditB.index.facades.demo?.symbols.SharedWidget).toBeUndefined();
    } finally {
      if (prevEnv === undefined) delete process.env.FORGEAX_API_CACHE_DIR;
      else process.env.FORGEAX_API_CACHE_DIR = prevEnv;
    }
  });

  it('returns api-member-not-found with public suggestions (no class dump) on dotted-member miss and preserves batch queries', async () => {
    const miss = await apiInspectCommand({ root: REPO_ROOT, query: 'World.getMut' });
    expect(miss.ok).toBe(false);
    if (!miss.ok) {
      expect(miss.error.code).toBe('api-member-not-found');
      expect(miss.error.hint).toContain('World.get');
      expect(miss.error.hint).not.toContain('export declare class World');
      const detail = miss.error.detail as {
        readonly owner?: string;
        readonly missingMember?: string;
        readonly suggestions?: readonly string[];
      };
      expect(detail.owner).toBe('World');
      expect(detail.missingMember).toBe('getMut');
      expect(detail.suggestions?.length).toBeGreaterThan(0);
      expect(detail.suggestions?.length).toBeLessThanOrEqual(8);
      expect(detail.suggestions).toContain('World.get');
      // Private members of World must never leak into suggestions.
      expect(detail.suggestions?.some((s) => s.includes('internalget'))).toBe(false);
      expect(detail.suggestions?.some((s) => s.includes('executionState'))).toBe(false);
    }

    // Batch query with a valid member + a missing member succeeds cleanly and keeps the valid member.
    const batch = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'World.set,World.getMut',
    });
    expect(batch.ok).toBe(true);
    if (batch.ok) {
      const text = formatApiInspectOutput(batch.value);
      expect(text).toContain('World.set');
      expect(text).toContain('api-member-not-found');
      expect(text).toContain('World.get');
      expect(text).not.toContain('export declare class World');
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(4_000);
    }
  }, 30_000);

  it('strips private and protected class members by default while preserving public constructors and --expand opt-in', async () => {
    const worldCompact = await apiInspectCommand({ root: REPO_ROOT, query: 'World' });
    expect(worldCompact.ok).toBe(true);
    if (!worldCompact.ok) return;
    const compactText = formatApiInspectOutput(worldCompact.value);
    expect(compactText).toContain('export declare class World');
    expect(compactText).toContain('constructor(options?: WorldOptions);');
    expect(compactText).not.toMatch(/^\s*private\b/m);
    expect(compactText).not.toMatch(/^\s*protected\b/m);
    expect(compactText).not.toContain('private executionState');
    expect(compactText).not.toContain('private readonly graph');

    const worldExpanded = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'World',
      expand: true,
    });
    expect(worldExpanded.ok).toBe(true);
    if (worldExpanded.ok) {
      const expandedText = formatApiInspectOutput(worldExpanded.value);
      expect(expandedText).toContain('private executionState');
      expect(expandedText).toContain('private readonly graph');
    }

    const { stripNonPublicClassMembers } = await import('../api-inspect/compact.js');
    const syntheticClass = [
      'export declare class SampleService {',
      '  private readonly secret: number;',
      '  protected helper(x: number): {',
      '    readonly ok: boolean;',
      '  };',
      '  #hiddenField: string;',
      '  private constructor();',
      '  readonly publicProp: string;',
      '  run(input: string): void;',
      '}',
    ].join('\n');
    const stripped = stripNonPublicClassMembers(syntheticClass);
    expect(stripped).toContain('readonly publicProp: string;');
    expect(stripped).toContain('run(input: string): void;');
    expect(stripped).not.toContain('secret');
    expect(stripped).not.toContain('helper');
    expect(stripped).not.toContain('#hiddenField');
    expect(stripped).not.toContain('private constructor');
  }, 30_000);

  it('emits all overloads for overloaded functions and methods', async () => {
    const srgb = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'srgbToLinear',
      facade: 'types',
    });
    expect(srgb.ok).toBe(true);
    if (!srgb.ok) return;
    const text = formatApiInspectOutput(srgb.value);
    expect(text).toContain('readonly [number, number, number]): [number, number, number]');
    expect(text).toContain(
      'readonly [number, number, number, number]): [number, number, number, number]',
    );
    expect(text).toMatch(
      /export declare function srgbToLinear[^\n]*\balpha: number\): \[number, number, number, number\]/,
    );
    expect(text).toMatch(/export declare function srgbToLinear[^\n]*\bstring\b/);
    expect(text.match(/export declare function srgbToLinear\b/g)?.length).toBe(4);

    // Also verify overloaded class methods in a synthetic facade.
    const projRoot = mkdtempSync(join(tmpdir(), 'forgeax-api-overloads-'));
    tempDirs.push(projRoot);
    const engineDir = join(projRoot, 'node_modules/@forgeax/engine');
    mkdirSync(join(engineDir, 'dist/facades'), { recursive: true });
    writeFileSync(
      join(engineDir, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        version: '2.0.0-overloads',
        exports: {
          './*': { types: './dist/facades/*.d.ts' },
        },
      }),
    );
    writeFileSync(
      join(engineDir, 'dist/facades/overloads.d.ts'),
      [
        'export declare function convert(x: number): number;',
        'export declare function convert(x: string): string;',
        'export declare class Converter {',
        '  private secret: number;',
        '  parse(x: number): number;',
        '  parse(x: string): string;',
        '}',
      ].join('\n'),
    );

    const fnRes = await apiInspectCommand({ root: projRoot, query: 'convert' });
    expect(fnRes.ok).toBe(true);
    if (fnRes.ok) {
      const fnText = formatApiInspectOutput(fnRes.value);
      expect(fnText).toContain('convert(x: number): number');
      expect(fnText).toContain('convert(x: string): string');
    }

    const methodRes = await apiInspectCommand({ root: projRoot, query: 'Converter.parse' });
    expect(methodRes.ok).toBe(true);
    if (methodRes.ok) {
      const methodText = formatApiInspectOutput(methodRes.value);
      expect(methodText).toContain('parse(x: number): number');
      expect(methodText).toContain('parse(x: string): string');
    }

    const privMiss = await apiInspectCommand({ root: projRoot, query: 'Converter.secret' });
    expect(privMiss.ok).toBe(false);
    if (!privMiss.ok) {
      expect(privMiss.error.code).toBe('api-member-not-found');
      expect(privMiss.error.hint).toContain('Converter.parse');
      const detail = privMiss.error.detail as { readonly suggestions?: readonly string[] };
      expect(detail.suggestions).toEqual(['Converter.parse']);
      expect(detail.suggestions).not.toContain('Converter.secret');
    }
  }, 30_000);

  it('executes both positional symbol lookup and --search instead of silently dropping positional symbols', async () => {
    // Exact forensic case: positional batch + --search with 0 hits must still return both symbols.
    const combinedZero = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'mat4.fromTrs,quat.fromEuler',
      search: 'fromRotation',
    });
    expect(combinedZero.ok).toBe(true);
    if (!combinedZero.ok) return;
    const val = combinedZero.value as {
      query: string;
      queryResult: { batch: boolean; queryCount: number; results: readonly unknown[] };
      searchResult: { search: string; totalMatches: number; matches: readonly unknown[] };
    };
    expect(val.query).toBe('mat4.fromTrs,quat.fromEuler');
    expect(val.queryResult.batch).toBe(true);
    expect(val.queryResult.queryCount).toBe(2);
    expect(val.searchResult.search).toBe('fromRotation');
    const text = formatApiInspectOutput(val);
    expect(text).toContain('fromTrs');
    expect(text).toContain('fromEuler');
    expect(text).toContain('Search "fromRotation"');
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(8_800);

    // Combined positional symbol + --search with matches works via both fast-path args and unified CLI.
    const parsedFast = parseApiFastPathArgs([
      'api',
      'mat4.lookAt',
      '--search',
      'PlanarReflection',
      '--root',
      REPO_ROOT,
    ]);
    expect(parsedFast.options.query).toBe('mat4.lookAt');
    expect(parsedFast.options.search).toBe('PlanarReflection');

    const cliCombined = await runUnifiedCli([
      'api',
      'mat4.lookAt',
      '--search',
      'PlanarReflection',
      '--root',
      REPO_ROOT,
    ]);
    expect(cliCombined.ok).toBe(true);
    if (cliCombined.ok) {
      const cliText = formatApiInspectOutput(cliCombined.value);
      expect(cliText).toContain('function lookAt');
      expect(cliText).toContain('Search "PlanarReflection"');
      expect(cliText).toContain('PlanarReflection');
    }

    // Combined single-symbol miss + --search preserves both the structured error/suggestions and search hits.
    const missAndSearch = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'World.getMut',
      search: 'PlanarReflection',
    });
    expect(missAndSearch.ok).toBe(true);
    if (missAndSearch.ok) {
      const missText = formatApiInspectOutput(missAndSearch.value);
      expect(missText).toContain('api-member-not-found');
      expect(missText).toContain('World.get');
      expect(missText).toContain('Search "PlanarReflection"');
      expect(missText).toContain('PlanarReflection');
    }
  }, 30_000);

  it('expands multi-hop batch option fields for Materials.standard,Materials.surface without silently dropping >900-char interfaces', async () => {
    const batch = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'Materials.standard,Materials.surface',
    });
    expect(batch.ok).toBe(true);
    if (!batch.ok) return;
    const text = formatApiInspectOutput(batch.value);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(8_800);
    // Thin alias StandardOptions -> DefaultStandardOptions -> StandardOpts resolves in 1 call.
    expect(text).toContain('StandardOptions');
    expect(text).toContain('DefaultStandardOptions');
    expect(text).toContain('export interface StandardOpts');
    expect(text).toContain('baseColor');
    expect(text).toContain('roughness');
    // SurfaceMaterialOptions (~2.7 KB) is emitted in full instead of silently dropped at 900 chars.
    expect(text).toContain('SurfaceMaterialOptions');
    expect(text).toContain("shadingModel: 'thin-translucent'");
    // StandardOpts (>3,200 chars) emits a clean field-truncated preview instead of silent omission.
    expect(text).toMatch(
      /\/\/ \.\.\. \(\+\d+ more lines?; query StandardOpts for full definition\)/,
    );
  }, 30_000);

  it('synthesizes compact 1-line member signatures for object-literal namespace constants with typeof targets (Materials)', async () => {
    const res = await apiInspectCommand({ root: REPO_ROOT, query: 'Materials' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const text = formatApiInspectOutput(res.value);
    expect(text).toContain('export declare const Materials:');
    expect(text).toContain('standard(options: StandardOptions):');
    expect(text).toContain('surface(o: SurfaceMaterialOptions):');
    expect(text).toContain('decal(o: DecalOptions):');
    expect(text).toContain('unlit(');
    expect(text).toContain('volume: {');
    expect(text).toContain('cloud(');
    // Must synthesize callable signatures instead of opaque `typeof standard` stubs.
    expect(text).not.toContain('readonly standard: typeof standard;');
    expect(text).not.toContain('readonly surface: typeof surface;');

    // Nested object member with typeof targets (Materials.volume) also synthesizes signatures.
    const volumeRes = await apiInspectCommand({ root: REPO_ROOT, query: 'Materials.volume' });
    expect(volumeRes.ok).toBe(true);
    if (volumeRes.ok) {
      const volText = formatApiInspectOutput(volumeRes.value);
      expect(volText).toContain('cloud(');
      expect(volText).toContain('cloudInstance');
      expect(volText).not.toContain('typeof cloud;');
    }
  }, 30_000);

  it('skips opaque core types during transitive relatedTypes expansion while keeping them directly queryable', async () => {
    // Querying Materials.standard must not expand MaterialRootAsset into relatedTypes.
    const std = await apiInspectCommand({ root: REPO_ROOT, query: 'Materials.standard' });
    expect(std.ok).toBe(true);
    if (!std.ok) return;
    const stdText = formatApiInspectOutput(std.value);
    expect(stdText).not.toContain('export interface MaterialRootAsset');

    // Direct queries for opaque core types remain fully queryable.
    for (const coreType of ['World', 'Result', 'AssetHandle', 'MaterialRootAsset']) {
      const direct = await apiInspectCommand({ root: REPO_ROOT, query: coreType });
      expect(direct.ok, `direct query for ${coreType} must succeed`).toBe(true);
      if (direct.ok) {
        const directText = formatApiInspectOutput(direct.value);
        expect(directText).toContain(coreType);
      }
    }

    // Synthetic facade: opaque core types (World, Result, AssetHandle) are skipped in relatedTypes,
    // while custom option types expand cleanly, and secondary types evict before option types in batches.
    const projRoot = mkdtempSync(join(tmpdir(), 'forgeax-api-opaque-'));
    tempDirs.push(projRoot);
    const engineDir = join(projRoot, 'node_modules/@forgeax/engine');
    mkdirSync(join(engineDir, 'dist/facades'), { recursive: true });
    writeFileSync(
      join(engineDir, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        version: '3.0.0-opaque',
        exports: {
          './*': { types: './dist/facades/*.d.ts' },
        },
      }),
    );
    writeFileSync(
      join(engineDir, 'dist/facades/sample.d.ts'),
      [
        'export interface World { readonly tick: number; }',
        'export type Result<T> = { readonly ok: true; readonly value: T };',
        'export interface AssetHandle<T = string> { readonly guid: T; }',
        'export interface CustomWidgetOptions { readonly label: string; readonly handle: AssetHandle; }',
        'export declare function createWidget(world: World, options: CustomWidgetOptions): Result<AssetHandle>;',
      ].join('\n'),
    );

    const fnRes = await apiInspectCommand({ root: projRoot, query: 'createWidget' });
    expect(fnRes.ok).toBe(true);
    if (fnRes.ok) {
      const val = fnRes.value as {
        matches: readonly { relatedTypes?: readonly string[] }[];
      };
      const relatedBlob = (val.matches[0]?.relatedTypes ?? []).join('\n');
      expect(relatedBlob).toContain('export interface CustomWidgetOptions');
      expect(relatedBlob).not.toContain('export interface World');
      expect(relatedBlob).not.toContain('export type Result<T>');
      expect(relatedBlob).not.toContain('export interface AssetHandle');
    }

    // Direct query of opaque types in the same synthetic facade works cleanly.
    const directWorld = await apiInspectCommand({ root: projRoot, query: 'World' });
    expect(directWorld.ok).toBe(true);
    if (directWorld.ok) {
      expect(formatApiInspectOutput(directWorld.value)).toContain('readonly tick: number;');
    }
  }, 30_000);

  it('evicts secondary related types before option types and whitespace-packs option types under batch budget pressure', async () => {
    const projRoot = mkdtempSync(join(tmpdir(), 'forgeax-api-priority-evict-'));
    tempDirs.push(projRoot);
    const engineDir = join(projRoot, 'node_modules/@forgeax/engine');
    mkdirSync(join(engineDir, 'dist/facades'), { recursive: true });
    writeFileSync(
      join(engineDir, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        version: '3.1.0-priority',
        exports: {
          './*': { types: './dist/facades/*.d.ts' },
        },
      }),
    );
    const makeFields = (prefix: string, count: number) =>
      Array.from(
        { length: count },
        (_, i) => `  readonly ${prefix}ConfigurationProperty${i}?: number;`,
      ).join('\n');
    writeFileSync(
      join(engineDir, 'dist/facades/budget.d.ts'),
      [
        `export interface SecondaryAuxA {\n${makeFields('auxA', 60)}\n}`,
        `export interface SecondaryAuxB {\n${makeFields('auxB', 60)}\n}`,
        `export interface PrimaryOptsA {\n  readonly aux?: SecondaryAuxA;\n${makeFields('optA', 55)}\n}`,
        `export interface PrimaryOptsB {\n  readonly aux?: SecondaryAuxB;\n${makeFields('optB', 55)}\n}`,
        `export interface PrimaryOptsC {\n${makeFields('optC', 55)}\n}`,
        `export declare function buildAlpha(opts: PrimaryOptsA): void;`,
        `export declare function buildBeta(opts: PrimaryOptsB): void;`,
        `export declare function buildGamma(opts: PrimaryOptsC): void;`,
      ].join('\n'),
    );

    const res = await apiInspectCommand({
      root: projRoot,
      query: 'buildAlpha,buildBeta,buildGamma',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const text = formatApiInspectOutput(res.value);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(8_800);
    // Primary option interfaces are preserved (whitespace-packed if needed) while large secondary types are evicted first.
    expect(text).toContain('export interface PrimaryOptsA');
    expect(text).toContain('export interface PrimaryOptsB');
    expect(text).toContain('export interface PrimaryOptsC');
    expect(text).not.toContain('export interface SecondaryAuxA');
    expect(text).not.toContain('export interface SecondaryAuxB');
  }, 30_000);

  it('indexes WGSL proc* helpers in --search with module, signature, and import path when --facade is unset', async () => {
    const weave = await apiInspectCommand({ root: REPO_ROOT, search: 'procWeave' });
    expect(weave.ok).toBe(true);
    if (!weave.ok) return;
    const weaveVal = weave.value as {
      totalMatches: number;
      matches: readonly {
        facade: string;
        name: string;
        kind: string;
        importPath: string;
        modulePath?: string;
        signature?: string;
      }[];
    };
    expect(weaveVal.totalMatches).toBeGreaterThanOrEqual(1);
    const first = weaveVal.matches[0];
    expect(first).toMatchObject({
      facade: 'wgsl',
      name: 'procWeave',
      kind: 'wgsl-fn',
      modulePath: 'forgeax_material::procedural_v1',
    });
    expect(first?.importPath).toContain('#import forgeax_material::procedural_v1::{procWeave}');
    expect(first?.signature).toContain('fn procWeave(');
    const weaveText = formatApiInspectOutput(weaveVal);
    expect(weaveText).toContain('forgeax_material::procedural_v1');
    expect(weaveText).toContain('fn procWeave(');

    const fbm = await apiInspectCommand({ root: REPO_ROOT, search: 'procFbm2Tile' });
    expect(fbm.ok).toBe(true);
    if (!fbm.ok) return;
    const fbmVal = fbm.value as {
      totalMatches: number;
      matches: readonly { name: string; modulePath?: string; signature?: string }[];
    };
    expect(fbmVal.totalMatches).toBeGreaterThanOrEqual(1);
    expect(fbmVal.matches[0]).toMatchObject({
      name: 'procFbm2Tile',
      modulePath: 'forgeax_material::procedural_v1',
    });
    expect(fbmVal.matches[0]?.signature).toContain('fn procFbm2Tile(');

    const fbmPrefix = await apiInspectCommand({ root: REPO_ROOT, search: 'procFbm' });
    expect(fbmPrefix.ok).toBe(true);
    if (fbmPrefix.ok) {
      const names = (fbmPrefix.value as { matches: readonly { name: string }[] }).matches.map(
        (m) => m.name,
      );
      expect(names).toContain('procFbm2Tile');
      expect(names).toContain('procFbm3');
    }

    // Explicit --facade scopes search strictly to that TS facade without merging WGSL contracts.
    const scoped = await apiInspectCommand({
      root: REPO_ROOT,
      search: 'procWeave',
      facade: 'render',
    });
    expect(scoped.ok).toBe(true);
    if (scoped.ok) {
      expect((scoped.value as { totalMatches: number }).totalMatches).toBe(0);
    }
  }, 30_000);

  it('resolves unqualified object-const members (bakeStudioEnvironment) and suggests Owner.member on partial misses', async () => {
    const exact = await apiInspectCommand({ root: REPO_ROOT, query: 'bakeStudioEnvironment' });
    expect(exact.ok).toBe(true);
    if (exact.ok) {
      const val = exact.value as {
        matchCount: number;
        matches: readonly {
          name: string;
          member?: string;
          importPath: string;
          declaration: string;
        }[];
      };
      expect(val.matchCount).toBe(1);
      expect(val.matches[0]).toMatchObject({
        name: 'GpuTextures',
        member: 'bakeStudioEnvironment',
        importPath: '@forgeax/engine/render',
      });
      expect(val.matches[0]?.declaration).toContain('GpuTextures.bakeStudioEnvironment');
      expect(formatApiInspectOutput(val)).toContain('GpuStudioEnvironmentOptions');
    }

    const partial = await apiInspectCommand({ root: REPO_ROOT, query: 'bakeStudioEnv' });
    expect(partial.ok).toBe(false);
    if (!partial.ok) {
      expect(partial.error.code).toBe('api-symbol-not-found');
      expect(partial.error.hint).toContain('render:GpuTextures.bakeStudioEnvironment');
      const detail = partial.error.detail as { readonly suggestions?: readonly string[] };
      expect(detail.suggestions).toContain('render:GpuTextures.bakeStudioEnvironment');
    }
  }, 30_000);

  it('supports space-separated multi-symbol queries, compacts single-symbol output, shards disk cache, and tags Result-returning functions', async () => {
    // Space-separated positional symbols join cleanly into a comma-separated batch query.
    expect(
      parseApiFastPathArgs(['api', 'Atmosphere', 'Fog', 'PlanarReflection', '--root', REPO_ROOT]),
    ).toMatchObject({
      options: { query: 'Atmosphere,Fog,PlanarReflection', root: REPO_ROOT },
    });

    // Default single-symbol output for large option surfaces is compacted (~40-50% smaller); --expand restores full text.
    const compactStd = await apiInspectCommand({ root: REPO_ROOT, query: 'Materials.standard' });
    const expandedStd = await apiInspectCommand({
      root: REPO_ROOT,
      query: 'Materials.standard',
      expand: true,
    });
    expect(compactStd.ok).toBe(true);
    expect(expandedStd.ok).toBe(true);
    if (compactStd.ok && expandedStd.ok) {
      const compactText = formatApiInspectOutput(compactStd.value);
      const expandedText = formatApiInspectOutput(expandedStd.value);
      expect(Buffer.byteLength(compactText, 'utf8')).toBeLessThanOrEqual(6_100);
      expect(Buffer.byteLength(compactText, 'utf8')).toBeLessThan(
        Buffer.byteLength(expandedText, 'utf8') * 0.72,
      );
      expect(compactText).toContain('export interface StandardOpts');
      expect(compactText).toContain('baseColor');
      expect(compactText).not.toContain('returns Result');
    }

    // Functions returning Result<T, E> are explicitly tagged so callers do not forget .ok / .unwrap().
    const boxRes = await apiInspectCommand({ root: REPO_ROOT, query: 'createBoxGeometry' });
    expect(boxRes.ok).toBe(true);
    if (boxRes.ok) {
      expect(formatApiInspectOutput(boxRes.value)).toContain(
        '// returns Result — check r.ok or call r.unwrap()',
      );
    }
    const resultType = await apiInspectCommand({ root: REPO_ROOT, query: 'Result' });
    expect(resultType.ok).toBe(true);
    if (resultType.ok) {
      expect(formatApiInspectOutput(resultType.value)).not.toContain('// returns Result');
    }
    const batcherRes = await apiInspectCommand({ root: REPO_ROOT, query: 'GeometryBatcher' });
    expect(batcherRes.ok).toBe(true);
    if (batcherRes.ok) {
      const batcherText = formatApiInspectOutput(batcherRes.value);
      expect(batcherText).toContain('// Result-returning methods (check .ok / .unwrap()):');
      expect(batcherText).toContain('addTransformed');
      expect(batcherText).toContain('build');
    }

    // Sharded disk cache writes hot api-inspect-v1.json without full files array plus sibling .b0.json bucket.
    const projRoot = mkdtempSync(join(tmpdir(), 'forgeax-api-sharded-'));
    tempDirs.push(projRoot);
    const engineDir = join(projRoot, 'node_modules/@forgeax/engine');
    mkdirSync(join(engineDir, 'dist/facades'), { recursive: true });
    writeFileSync(
      join(engineDir, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        version: '4.0.0-sharded',
        exports: { './*': { types: './dist/facades/*.d.ts' } },
      }),
    );
    writeFileSync(
      join(engineDir, 'dist/facades/core.d.ts'),
      'export interface DemoBox { readonly width: number; }\nexport declare function makeBox(): Result<DemoBox, Error>;\n',
    );
    const cold = await apiInspectCommand({ root: projRoot, query: 'makeBox' });
    expect(cold.ok).toBe(true);
    if (cold.ok) {
      expect(formatApiInspectOutput(cold.value)).toContain(
        '// returns Result — check r.ok or call r.unwrap()',
      );
    }
    const hotPath = join(projRoot, '.forgeax/cache/api-inspect-v1.json');
    const bucket0Path = join(projRoot, '.forgeax/cache/api-inspect-v1.b0.json');
    expect(existsSync(hotPath)).toBe(true);
    expect(existsSync(bucket0Path)).toBe(true);
    const hotJson = JSON.parse(readFileSync(hotPath, 'utf8')) as {
      schemaVersion: number;
      files?: unknown;
      fileBucketCount?: number;
      publicMembers?: Record<string, readonly string[]>;
    };
    expect(hotJson.schemaVersion).toBe(6);
    expect(hotJson.files).toBeUndefined();
    expect(hotJson.fileBucketCount).toBeGreaterThanOrEqual(1);
    expect(hotJson.publicMembers).toBeDefined();
  }, 30_000);
});
