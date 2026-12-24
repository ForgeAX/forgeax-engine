import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { apiInspectCommand, formatApiInspectOutput } from '../api-inspect.js';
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
});
