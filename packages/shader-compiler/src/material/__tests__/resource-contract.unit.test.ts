import type { BindGroupLayoutDescriptor, MaterialProgram } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { validateMaterialProgramBindings } from '../resource-contract.js';

const depth: BindGroupLayoutDescriptor[] = [
  {
    entries: [{ binding: 1, visibility: 3, texture: { sampleType: 'depth', viewDimension: '2d' } }],
  },
];

it.each([
  'read-only',
  'before-pass',
] as const)('admits a declared depth version: %s', (sceneDepth) => {
  expect(
    validateMaterialProgramBindings(
      { module: 'game::depth', bindings: 'render-material-and-scene-depth', sceneDepth },
      depth,
    ),
  ).toBeUndefined();
  expect(
    validateMaterialProgramBindings(
      {
        module: 'game::standard-depth',
        bindings: 'render-standard-material-and-scene-depth',
        sceneDepth,
      },
      depth,
    ),
  ).toBeUndefined();
});

it.each([
  'read-only',
  'before-pass',
] as const)('admits explicit custom-lit depth: %s', (sceneDepth) => {
  expect(
    validateMaterialProgramBindings(
      {
        module: 'game::lit',
        bindings: 'render-lit-material-and-scene-depth',
        sceneDepth,
      },
      depth,
    ),
  ).toBeUndefined();
});

it.each([
  { module: 'game::depth' },
  { module: 'game::depth', bindings: 'render-material-and-scene-depth' },
  { module: 'game::depth', bindings: 'render-material', sceneDepth: 'before-pass' },
  { module: 'game::depth', bindings: 'render-material-with-scene-depth', sceneDepth: 'read-only' },
] satisfies MaterialProgram[])('rejects an undeclared or mismatched depth interface: %j', (program) => {
  expect(validateMaterialProgramBindings(program, depth)).toMatchObject({
    code: 'shader-compile-failed',
  });
});

it('does not classify an unrelated shadow texture as the scene-depth input', () => {
  const shadow = [
    {
      entries: [
        {
          binding: 6,
          visibility: 2,
          texture: { sampleType: 'depth' as const, viewDimension: '2d-array' as const },
        },
      ],
    },
  ];
  expect(validateMaterialProgramBindings({ module: 'game::surface' }, shadow)).toBeUndefined();
});

it('rejects a View uniform inside a declared depth-only interface', () => {
  expect(
    validateMaterialProgramBindings(
      { module: 'game::depth', bindings: 'group-0-resource', sceneDepth: 'read-only' },
      [{ entries: [{ binding: 0, visibility: 3, buffer: { type: 'uniform' } }] }],
    ),
  ).toMatchObject({ code: 'shader-compile-failed' });
});

it('matches the two fullscreen input declarations against reflected depth usage', async () => {
  const { MATERIAL_POST_PROCESS_COLOR_LAYOUT, MATERIAL_POST_PROCESS_SCENE_LAYOUT } = await import(
    '@forgeax/engine-types'
  );
  const color = { module: 'filters::grade', bindings: 'post-process-color' } as const;
  const depth = {
    module: 'filters::edges',
    bindings: 'post-process',
    sceneDepth: 'before-pass',
  } as const;
  expect(
    validateMaterialProgramBindings(color, [MATERIAL_POST_PROCESS_COLOR_LAYOUT]),
  ).toBeUndefined();
  expect(
    validateMaterialProgramBindings(depth, [MATERIAL_POST_PROCESS_SCENE_LAYOUT]),
  ).toBeUndefined();
  expect(validateMaterialProgramBindings(color, [MATERIAL_POST_PROCESS_SCENE_LAYOUT])?.code).toBe(
    'shader-compile-failed',
  );
  expect(validateMaterialProgramBindings(depth, [MATERIAL_POST_PROCESS_COLOR_LAYOUT])?.code).toBe(
    'shader-compile-failed',
  );
});
