import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const engineRoot = resolve(import.meta.dirname, '..', '..');

function packageArtifacts(name: string): string[] {
  const dist = resolve(engineRoot, 'packages', name, 'dist');
  return ['index.mjs', 'index.d.ts', 'index.d.ts.map'].map((file) => resolve(dist, file));
}

describe('engine declaration graph', () => {
  it('includes Water in the cold declaration graph', () => {
    const config = JSON.parse(readFileSync(resolve(engineRoot, 'tsconfig.json'), 'utf8')) as {
      references?: Array<{ path?: string }>;
    };
    expect(config.references?.map((reference) => reference.path)).toContain('./packages/water');
  });

  it.each(['import', 'render'])('builds Water before cold %s declarations', (name) => {
    const directory = resolve(engineRoot, 'packages', name);
    const manifest = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'));
    const config = JSON.parse(readFileSync(resolve(directory, 'tsconfig.json'), 'utf8')) as {
      references?: Array<{ path: string }>;
    };
    const waterDep =
      manifest.dependencies?.['@forgeax/engine-water'] ??
      manifest.devDependencies?.['@forgeax/engine-water'];
    expect(waterDep).toBe('workspace:*');
    expect(config.references?.map((reference) => resolve(directory, reference.path))).toContain(
      resolve(engineRoot, 'packages/water'),
    );
  });

  it.each([
    'assets-runtime',
    'runtime',
  ])('keeps core %s free of Water dependencies and project references', (name) => {
    const directory = resolve(engineRoot, 'packages', name);
    const manifest = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'));
    const config = JSON.parse(readFileSync(resolve(directory, 'tsconfig.json'), 'utf8')) as {
      references?: Array<{ path: string }>;
    };
    expect(manifest.dependencies?.['@forgeax/engine-water']).toBeUndefined();
    expect(
      config.references?.map((reference) => resolve(directory, reference.path)) ?? [],
    ).not.toContain(resolve(engineRoot, 'packages/water'));
  });

  it.each(['animation'])('builds the physical test backend before cold %s declarations', (name) => {
    const directory = resolve(engineRoot, 'packages', name);
    const manifest = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'));
    const config = JSON.parse(readFileSync(resolve(directory, 'tsconfig.json'), 'utf8')) as {
      references?: Array<{ path: string }>;
    };
    expect(manifest.devDependencies['@forgeax/engine-physics-rapier3d']).toBe('workspace:*');
    expect(config.references?.map((reference) => resolve(directory, reference.path))).toContain(
      resolve(engineRoot, 'packages/physics-rapier3d'),
    );
  });

  it.each([
    'ecs',
    'runtime',
    'types',
  ])('emits paired runtime and declaration artifacts for %s', (name) => {
    for (const artifact of packageArtifacts(name)) {
      expect(existsSync(artifact), `missing declaration artifact: ${artifact}`).toBe(true);
    }
  });
});
