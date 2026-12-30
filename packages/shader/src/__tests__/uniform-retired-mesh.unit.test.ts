import { expect, it } from 'vitest';
import type { MeshId } from '../kernel-frame/kernel-primitives.js';
import { KernelSceneSource, type KernelSceneSourceHost } from '../kernel-frame/scene-source.js';
import type {
  KernelStandardRenderObjectInput,
  KernelUniformFallbackDraw,
} from '../kernel-frame/types.js';

function scene() {
  const source = new KernelSceneSource('test', {
    supportsScene4Bgl: false,
    collectFallbackDrawForObject(_obj: KernelStandardRenderObjectInput, mesh: number) {
      return {
        meshId: mesh,
        transparent: mesh === 3,
        worldMatrix: new Float32Array(16),
      } as unknown as KernelUniformFallbackDraw;
    },
    bumpShadowCastersRevision() {},
  } as unknown as KernelSceneSourceHost);
  const row = (entityId: number, meshKey: number) =>
    ({ entityId, meshKey, materialKey: 20 }) as KernelStandardRenderObjectInput;
  source.syncIncremental({ upserts: [row(1, 3), row(2, 3), row(3, 5)] });
  return { source, row, ids: () => source.fallbackDraws.map((d) => d.meshId) };
}

it('drops every submesh of a retired fallback mesh before a frame without entity deltas', () => {
  const { source, ids } = scene();
  expect(ids()).toEqual([3, 3, 5]);
  expect(source.hasTransparent).toBe(true);
  source.retireFallbackMesh(3 as MeshId);
  expect(ids()).toEqual([5]);
  expect(source.hasTransparent).toBe(false);
  source.syncIncremental({});
  expect(ids()).toEqual([5]);
});

it('retains replacement upserts and removes stale rows even when an allocation is reused', () => {
  const { source, row, ids } = scene();
  source.retireFallbackMesh(3 as MeshId);
  source.retireFallbackMesh(5 as MeshId);
  source.syncIncremental({ upserts: [row(2, 3), row(4, 7)] });
  expect(ids()).toEqual([3, 7]);
  source.syncIncremental({ removedEntityIds: [2] });
  expect(ids()).toEqual([7]);
});
