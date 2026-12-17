// Every component the render package defines is either replicated to a split Render Worker or
// named here with the reason it stays in its own World. A new component fails this test until
// its author chooses, so a feature cannot silently work locally and vanish in split mode.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RENDER_WORLD_COMPONENTS } from '../render-world-components';

const NOT_REPLICATED: Readonly<Record<string, string>> = {
  SceneInstance: 'instantiation state owned by the simulation World',
  GpuMeshVertexSource: 'binds a process-local GPU buffer',
  RenderFeatureEnvironment: 'binds a process-local feature texture',
  RenderTargetEnvironment: 'binds a process-local render target',
  RenderLight: 'derived by the frontend',
  RenderPointShadow: 'derived by the frontend',
  ShadowView: 'derived by the frontend',
  ViewCascadeFit: 'derived by the frontend',
  ViewCascadeHistory: 'derived by the frontend',
};

function definedComponents(directory: string, found: Set<string>): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      definedComponents(path, found);
    } else if (entry.name.endsWith('.ts')) {
      for (const match of readFileSync(path, 'utf8').matchAll(
        /defineComponent\(\s*'([A-Za-z0-9]+)'/g,
      )) {
        found.add(match[1] as string);
      }
    }
  }
}

describe('render World component set', () => {
  it('replicates or explicitly excludes every component the render package defines', () => {
    const defined = new Set<string>();
    definedComponents(join(import.meta.dirname, '..', '..'), defined);
    expect(defined.size).toBeGreaterThan(40);
    const replicated = new Set(RENDER_WORLD_COMPONENTS.map((component) => component.name));
    const undecided = [...defined].filter(
      (name) => !replicated.has(name) && NOT_REPLICATED[name] === undefined,
    );
    expect(undecided).toEqual([]);
    const both = Object.keys(NOT_REPLICATED).filter((name) => replicated.has(name));
    expect(both).toEqual([]);
    expect(replicated.size).toBe(RENDER_WORLD_COMPONENTS.length);
  });
});
