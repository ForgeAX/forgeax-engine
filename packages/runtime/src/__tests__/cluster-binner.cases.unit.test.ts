import {
  KERNEL_CLUSTER_HEADER_WORDS,
  KERNEL_DEFAULT_CLUSTER_GRID,
  KernelClusterLightingBuilder,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';

describe('RenderKernel cluster lighting grid contract', () => {
  it('maintains canonical 16x9x24 = 3456 cluster grid dimensions', () => {
    expect(KERNEL_DEFAULT_CLUSTER_GRID.x).toBe(16);
    expect(KERNEL_DEFAULT_CLUSTER_GRID.y).toBe(9);
    expect(KERNEL_DEFAULT_CLUSTER_GRID.z).toBe(24);
    expect(
      KERNEL_DEFAULT_CLUSTER_GRID.x * KERNEL_DEFAULT_CLUSTER_GRID.y * KERNEL_DEFAULT_CLUSTER_GRID.z,
    ).toBe(16 * 9 * 24);
  });

  it('packs finite log-depth slice scale and bias for near/far planes', () => {
    const view = kernelMat4LookAt([0, 0, 5], [0, 0, 0], [0, 1, 0], new Float32Array(16));
    const proj = kernelMat4Perspective(Math.PI / 3, 1280 / 720, 0.1, 100, new Float32Array(16));
    const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
    const builder = new KernelClusterLightingBuilder();
    const stats = builder.build(
      [
        {
          id: 1,
          kind: 'point',
          position: [0, 0, 0],
          color: [1, 1, 1],
          intensity: 5,
          range: 10,
        },
      ],
      {
        view,
        proj,
        viewProj,
        near: 0.1,
        far: 100,
        position: [0, 0, 5],
        clearColor: [0, 0, 0, 1],
        exposure: 1,
        tonemap: 'aces',
      },
      1280,
      720,
      1024,
    );
    expect(stats.active).toBe(true);
    const storageWords = builder.getStorageWords();
    expect(storageWords.length).toBeGreaterThanOrEqual(KERNEL_CLUSTER_HEADER_WORDS);
    const f32 = new Float32Array(
      storageWords.buffer,
      storageWords.byteOffset,
      KERNEL_CLUSTER_HEADER_WORDS,
    );
    expect(Number.isFinite(f32[3] ?? Number.NaN)).toBe(true);
    expect(Number.isFinite(f32[4] ?? Number.NaN)).toBe(true);
    expect(Number.isFinite(f32[5] ?? Number.NaN)).toBe(true);
  });
});
