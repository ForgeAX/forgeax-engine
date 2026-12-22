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
  });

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

  it('resolves symbols re-exported across multiple export statements from the same module (VolumetricFog & WaterZoneInput)', async () => {
    const fog = await apiInspectCommand({ root: REPO_ROOT, query: 'VolumetricFog' });
    expect(fog.ok).toBe(true);
    if (!fog.ok) return;
    const fogVal = fog.value as { matches: readonly { importPath: string; declaration: string }[] };
    expect(fogVal.matches[0]?.importPath).toBe('@forgeax/engine/render');
    expect(fogVal.matches[0]?.declaration).toContain('extinction');
    expect(fogVal.matches[0]?.declaration).toContain('anisotropy');

    const water = await apiInspectCommand({ root: REPO_ROOT, query: 'WaterZoneInput' });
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
    expect((waterVal.matches[0]?.relatedTypes ?? []).join('\n')).toContain('WaterZoneAsset');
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
      query: 'WATER_SURFACE_PARAMETERS',
      values: true,
    });
    expect(withValues.ok).toBe(true);
    if (withValues.ok) {
      const formatted = formatApiInspectOutput(withValues.value);
      expect(formatted).toContain('Runtime Value (--values)');
      expect(formatted).toContain('absorptionPerM');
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
    }
  }, 30_000);
});
