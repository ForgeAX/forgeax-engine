import { ok } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { KernelSceneSource, type KernelSceneSourceHost } from '../kernel-frame/scene-source.js';

function fixture(supportsScene4Bgl: boolean) {
  const prewarmSurfacePipeline = vi.fn();
  const resolveObjectBinding = vi.fn((mesh: string, material: string) =>
    mesh === 'a:21' && material === 'a:31'
      ? { meshId: 12, materialId: 13, queue: 4000 }
      : material === 'lines'
        ? { meshId: 12, materialId: 14, queue: 1000, nonSurfaceTopology: true }
        : undefined,
  );
  const source = new KernelSceneSource('a', {
    supportsScene4Bgl,
    assetApi: { prewarmSurfacePipeline },
    resolveObjectBinding,
    ensureMesh: () => ok(12),
    ensureMaterial: () => ok(13),
  } as unknown as KernelSceneSourceHost);
  return { source, prewarmSurfacePipeline, resolveObjectBinding };
}

it('prepares resolved scoped surfaces without creating visible rows or accepting absent slots', () => {
  const { source, prewarmSurfacePipeline, resolveObjectBinding } = fixture(true);
  source.ensureMesh({ key: 21 } as Parameters<KernelSceneSource['ensureMesh']>[0]);
  source.ensureMaterial({ key: 31 } as Parameters<KernelSceneSource['ensureMaterial']>[0]);
  source.prepareSurfacePipelines(21, 0, ['lines', 77, 31]);
  expect(resolveObjectBinding).toHaveBeenCalledTimes(3);
  expect(prewarmSurfacePipeline).toHaveBeenCalledExactlyOnceWith(12, 13, 4000);
  expect(source.internalObjects.rows.size).toBe(0);
});

it('does not request forward storage pipelines on uniform fallback', () => {
  const { source, prewarmSurfacePipeline, resolveObjectBinding } = fixture(false);
  source.prepareSurfacePipelines(21, 31);
  expect(resolveObjectBinding).not.toHaveBeenCalled();
  expect(prewarmSurfacePipeline).not.toHaveBeenCalled();
});
