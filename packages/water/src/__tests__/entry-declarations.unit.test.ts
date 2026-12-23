import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { WATER_MESH_INSTANCE_STRIDE_BYTES, WATER_TILE_INSTANCE_FLAGS } from '../water-mesh.js';

const packageRoot = resolve(import.meta.dirname, '../..');

function projectSources(): ReadonlyMap<string, readonly string[]> {
  const projects = new Map<string, readonly string[]>();
  for (const name of readdirSync(packageRoot).filter((file) =>
    /^tsconfig(\.\w+)?\.json$/.test(file),
  )) {
    const path = resolve(packageRoot, name);
    const config = ts.readConfigFile(path, ts.sys.readFile);
    if (config.error) {
      throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
    }
    const parsed = ts.parseJsonConfigFileContent(
      config.config,
      ts.sys,
      packageRoot,
      undefined,
      path,
    );
    projects.set(
      name,
      parsed.fileNames.map((file) => resolve(file)),
    );
  }
  return projects;
}

describe('water entry declarations and barrels', () => {
  it('compiles every typed export in exactly one declaration project', () => {
    const manifest = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
      exports: Record<string, { types?: string }>;
    };
    const projects = projectSources();
    const owners = Object.entries(manifest.exports)
      .filter(([, entry]) => entry.types !== undefined)
      .map(([subpath, entry]) => {
        const source = resolve(
          packageRoot,
          (entry.types as string).replace('./dist/', 'src/').replace(/\.d\.ts$/, '.ts'),
        );
        const names = [...projects]
          .filter(([, files]) => files.includes(source))
          .map(([name]) => name);
        return [subpath, names] as const;
      });
    expect(owners.length).toBeGreaterThan(0);
    for (const [subpath, names] of owners) {
      expect({ subpath, names }).toEqual({ subpath, names: [expect.any(String)] });
    }
  });

  it('excludes retired bureaucracy and legacy dual-track exports from barrels', () => {
    const indexSrc = readFileSync(resolve(packageRoot, 'src/index.ts'), 'utf8');
    const renderSrc = readFileSync(resolve(packageRoot, 'src/render.ts'), 'utf8');
    const internalSrc = readFileSync(resolve(packageRoot, 'src/internal.ts'), 'utf8');
    const appSrc = readFileSync(resolve(packageRoot, 'src/app.ts'), 'utf8');
    for (const dead of [
      'capability-report',
      'resource-budget',
      'advanced-simulation',
      'ocean-patch',
      'query-residual',
      'async-buoyancy',
      'foam-input',
      'surface-source',
    ]) {
      expect(indexSrc).not.toContain(dead);
    }
    expect(renderSrc).not.toContain('water-info-feature');
    expect(renderSrc).not.toContain('water-info-publication-work');
    expect(internalSrc).not.toContain('system-internal');
    expect(internalSrc).not.toContain('asset-payload');
    expect(appSrc).toContain('sourceFeatures: (): RenderFeature<unknown>[] => []');
  });

  it('retains WaterMesh instance ABI schema constants', () => {
    expect(WATER_MESH_INSTANCE_STRIDE_BYTES).toBe(32);
    expect(WATER_TILE_INSTANCE_FLAGS).toEqual({
      SHOULD_MORPH: 1 << 8,
      CAN_MORPH_TWICE: 1 << 9,
      FAR_MESH: 1 << 10,
    });
  });
});
