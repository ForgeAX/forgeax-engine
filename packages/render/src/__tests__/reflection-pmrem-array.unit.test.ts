import {
  type FrameRecorder,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  ok,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it, vi } from 'vitest';
import { MAX_REFLECTION_PMREM_ARRAY_SLOTS, ReflectionPmremArray } from '../reflection/pmrem-array';

describe('ReflectionPmremArray (16-probe CubeUV GPU PMREM array)', () => {
  function createMockKernelAssets() {
    let nextId = 500;
    const created: {
      readonly id: number;
      readonly width: number;
      readonly height: number;
      readonly arrayLayerCount?: number | undefined;
      readonly format: number;
      readonly usage: number;
      readonly label?: string | undefined;
    }[] = [];
    const destroyed: number[] = [];
    const assets = {
      createTexture(desc: {
        readonly width: number;
        readonly height: number;
        readonly arrayLayerCount?: number | undefined;
        readonly format: number;
        readonly usage: number;
        readonly label?: string | undefined;
      }) {
        const id = nextId++ as TextureId;
        created.push({ id, ...desc });
        return ok(id);
      },
      destroyTexture(id: TextureId) {
        destroyed.push(id);
      },
    } as unknown as KernelAssetApi & KernelOwnedAssetApi;
    return { assets, created, destroyed };
  }

  it('allocates a 16-slot rgba16float CubeUV array with distinct ping-pong previousLevels and slot leasing', () => {
    expect(MAX_REFLECTION_PMREM_ARRAY_SLOTS).toBe(16);
    const { assets, created, destroyed } = createMockKernelAssets();
    const arr = new ReflectionPmremArray(assets, { cubeSize: 64 });
    expect(arr.ready).toBe(true);
    expect(arr.extent).toEqual({ width: 336, height: 256 });
    expect(arr.format).toBe('rgba16float');
    expect(arr.capacity).toBe(16);
    expect(created).toHaveLength(2);
    expect(created[0]).toMatchObject({ width: 336, height: 256, arrayLayerCount: 16 });
    expect(created[1]).toMatchObject({ width: 336, height: 256, arrayLayerCount: 1 });
    expect(arr.getTextureId()).toBeDefined();
    expect(arr.getPreviousLevelsTextureId()).toBeDefined();
    expect(arr.getPreviousLevelsTextureId()).not.toBe(arr.getTextureId());

    const acquired: number[] = [];
    for (let i = 0; i < 16; i++) {
      const slot = arr.acquireSlot(`probe-${i}`);
      expect(slot?.layer).toBe(i);
      expect(slot?.previousLevelsTextureId).not.toBe(slot?.arrayTextureId);
      acquired.push(slot?.layer ?? -1);
    }
    expect(acquired).toHaveLength(16);
    expect(arr.acquireSlot('probe-overflow')).toBeUndefined();

    // Release and reuse slot 3, then copy a completed CubeUV atlas into that layer.
    expect(arr.releaseSlot('probe-3')).toBe(true);
    const reused = arr.acquireSlot('probe-replacement');
    expect(reused?.layer).toBe(3);

    const copyTexture = vi.fn();
    const rec = { copyTexture } as unknown as FrameRecorder;
    expect(reused !== undefined && arr.copyAtlasToSlot(rec, 999 as TextureId, reused, 0)).toBe(
      true,
    );
    expect(copyTexture).toHaveBeenCalledWith(999, arr.getTextureId(), 336, 256, 1, 0, 0, 0, 3);

    arr.dispose();
    expect(arr.ready).toBe(false);
    expect(destroyed).toHaveLength(2);
  });

  it('computes 3 * max(cubeSize, 112) x 4 * cubeSize for larger cube sizes (128 -> 384x512)', () => {
    const { assets } = createMockKernelAssets();
    const arr = new ReflectionPmremArray(assets, { cubeSize: 128, capacity: 4 });
    expect(arr.inspect()).toMatchObject({
      cubeSize: 128,
      width: 384,
      height: 512,
      capacity: 4,
      format: 'rgba16float',
    });
    arr.dispose();
  });
});
