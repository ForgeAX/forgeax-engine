import {
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
} from '@forgeax/engine-render-kernel';
import {
  BackSide,
  BoxGeometry,
  DoubleSide,
  FrontSide,
  Group,
  Mesh,
  MeshStandardMaterial,
  type Side,
} from 'three/src/Three.Core.js';
import { expect, it, vi } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';

// A front-facing surface with an explicit shadowSide needs its own shadow pipeline. DoubleSide
// once fell through to the default shadow pipeline, which culls like the surface, so a sheet
// facing the light cast no shadow.
it.each([
  [FrontSide, 'back'],
  [BackSide, 'front'],
  [DoubleSide, 'none'],
] as const)('registers a shadow pipeline for shadowSide %i with cull mode %s', (side, cullMode) => {
  let nextId = 1;
  const registerCustomShader = vi.fn(
    (_key: string, _wgsl: string, _options: { cullMode?: string }) => ok(undefined),
  );
  const renderer = {
    supportsScene4Bgl: true,
    ensureMesh: vi.fn(),
    getMeshRecord: () => undefined,
    ensureMaterial: vi.fn(() => ok(nextId++ as MaterialId)),
    getMaterialRecord: () => undefined,
    ensureTexture: vi.fn(() => ok(1)),
    ensureSampler: vi.fn(() => ok(1)),
    getSamplerId: () => 1,
    registerCustomShader,
    updateMaterialExtraParams: vi.fn(() => true),
    removeMesh: vi.fn(),
    removeMaterial: vi.fn(),
    removeTexture: vi.fn(),
  } as unknown as KernelStandardSceneRenderer;
  const sink = new ThreeDirectSceneSink(
    {} as never,
    renderer,
    new ThreeDirectAssetCache(renderer),
    undefined,
    { sceneRevision: 0 } as never,
  );
  const group = new Group();
  group.add(
    new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ shadowSide: side as Side })),
  );

  expect(sink.warmSubtreeAssets(group)).toBe(1);

  const shadow = registerCustomShader.mock.calls.filter(([key]) =>
    key.startsWith('three-mat-shadow-cull-'),
  );
  expect(shadow.map(([key, , options]) => [key, options.cullMode])).toEqual([
    [`three-mat-shadow-cull-${cullMode}`, cullMode],
  ]);
});
