import type { RenderFeatureWorkPlan } from '@forgeax/engine-render';
import { expect, it } from 'vitest';
import {
  projectVfxEntryPointLayouts,
  registerVfxEntryPointBindings,
} from '../feature/entry-point-layouts';

type Resource = RenderFeatureWorkPlan['resources'][number];
type Pass = RenderFeatureWorkPlan['passes'][number];
it('preserves mixed stage order, binding overrides and temporal tags while projecting actual entry reads', () => {
  const program = {
    wgsl: 'source is unchanged',
    entryPoints: ['allocate', 'update'],
    bindings: [
      {
        label: '@group(0)',
        entries: Array.from({ length: 9 }, (_, binding) => ({
          binding,
          visibility: 4,
          buffer: { type: 'storage' as const },
        })),
      },
    ],
  };
  registerVfxEntryPointBindings(program, [
    {
      name: 'allocate',
      stage: 'compute',
      bindings: [0, 1, 8].map((binding) => ({ group: 0, binding })),
    },
    {
      name: 'update',
      stage: 'compute',
      bindings: [1, 2].map((binding) => ({ group: 0, binding })),
    },
  ]);
  const resources: Resource[] = [
    { kind: 'compute-program', name: 'program', program },
    {
      kind: 'compute-bindings',
      name: 'bindings',
      program: 'program',
      entries: Array.from({ length: 9 }, (_, binding) => ({ binding, resource: `data${binding}` })),
    },
    {
      kind: 'compute-bindings',
      name: 'second',
      program: 'program',
      entries: Array.from({ length: 9 }, (_, binding) => ({
        binding,
        resource: `second${binding}`,
      })),
    },
  ];
  const temporal = { timeline: 'ocean', epoch: 2, tick: 7, phase: 'consumer' as const };
  const passes: Pass[] = [
    {
      kind: 'compute',
      name: 'tick',
      program: 'program',
      bindings: 'bindings',
      temporal,
      dispatches: [
        { kind: 'direct', entryPoint: 'allocate', workgroups: [1] },
        { kind: 'direct', entryPoint: 'update', workgroups: [2] },
        { kind: 'direct', entryPoint: 'update', workgroups: [3], bindings: 'second' },
        { kind: 'direct', entryPoint: 'allocate', workgroups: [4] },
      ],
    },
  ];
  projectVfxEntryPointLayouts([{ resources, passes }]);
  const programs = resources.filter((row) => row.kind === 'compute-program');
  expect(programs).toHaveLength(2);
  expect(
    programs.map((row) => row.program.bindings?.[0]?.entries.map((entry) => entry.binding)),
  ).toEqual([
    [0, 1, 8],
    [1, 2],
  ]);
  expect(programs.every((row) => row.program.wgsl === 'source is unchanged')).toBe(true);
  expect(
    passes.map((pass) =>
      pass.kind === 'compute'
        ? pass.dispatches.map((d) => (d.kind === 'direct' ? d.workgroups : []))
        : [],
    ),
  ).toEqual([[[1]], [[2], [3]], [[4]]]);
  expect(passes.every((pass) => pass.temporal === temporal)).toBe(true);
  const actual = resources.filter((row) => row.kind === 'compute-bindings');
  expect(actual.every((row) => row.entries.length <= 3)).toBe(true);
  expect(
    actual.some(
      (row) =>
        row.entries.every((entry) => entry.resource.startsWith('second')) &&
        row.entries.length === 2,
    ),
  ).toBe(true);
  expect(
    resources.some(
      (row) => row.name === 'program' || row.name === 'bindings' || row.name === 'second',
    ),
  ).toBe(false);
});
it('keeps legacy programs without exact entry reflection on the existing union contract', () => {
  const resources: Resource[] = [
    {
      kind: 'compute-program',
      name: 'legacy',
      program: {
        wgsl: 'original',
        entryPoints: ['main'],
        bindings: [{ label: '@group(0)', entries: [] }],
      },
    },
  ];
  const original = resources[0];
  const passes: Pass[] = [];
  projectVfxEntryPointLayouts([{ resources, passes }]);
  expect(resources[0]).toBe(original);
});
