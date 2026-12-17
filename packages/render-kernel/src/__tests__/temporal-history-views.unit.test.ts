import { describe, expect, it } from 'vitest';
import type { KernelOwnedAssetApi } from '../contract.js';
import { ok } from '../errors.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import type { TextureId } from '../handles.js';

function createFakeAssets(): {
  readonly assets: KernelOwnedAssetApi;
  readonly created: number[];
  readonly destroyed: number[];
} {
  let nextId = 1;
  const created: number[] = [];
  const destroyed: number[] = [];
  const assets = {
    createTexture: () => {
      const id = nextId++;
      created.push(id);
      return ok(id as TextureId);
    },
    destroyTexture: (id: TextureId) => {
      destroyed.push(id as number);
      return ok(undefined);
    },
  } as unknown as KernelOwnedAssetApi;
  return { assets, created, destroyed };
}

describe('TemporalHistoryPool per-view XR isolation', () => {
  it('isolates ping-pong textures between xr.eye.0 and xr.eye.1 without cross-contamination', () => {
    const { assets } = createFakeAssets();
    const pool = new TemporalHistoryPool(assets);
    const desc = { width: 1024, height: 1024, format: 'rgba16float' as const };

    const leftF0 = pool.acquire('gtao.history', desc, 'xr.eye.0').unwrap();
    const rightF0 = pool.acquire('gtao.history', desc, 'xr.eye.1').unwrap();

    expect(leftF0.historyValid).toBe(false);
    expect(rightF0.historyValid).toBe(false);
    expect(leftF0.read).not.toBe(rightF0.read);
    expect(leftF0.write).not.toBe(rightF0.write);
    expect(leftF0.read).not.toBe(rightF0.write);
    expect(pool.slotCount).toBe(2);

    pool.advanceFrame();

    const leftF1 = pool.acquire('gtao.history', desc, 'xr.eye.0').unwrap();
    const rightF1 = pool.acquire('gtao.history', desc, 'xr.eye.1').unwrap();
    expect(leftF1.historyValid).toBe(true);
    expect(rightF1.historyValid).toBe(true);
    expect(leftF1.read).toBe(leftF0.write);
    expect(rightF1.read).toBe(rightF0.write);
    expect(leftF1.read).not.toBe(rightF1.read);
  });

  it('invalidates a single view or all views cleanly on XR teleport / recenter', () => {
    const { assets, destroyed } = createFakeAssets();
    const pool = new TemporalHistoryPool(assets);
    const desc = { width: 512, height: 512, format: 'rgba16float' as const };

    pool.acquire('taa.history', desc, 'xr.eye.0').unwrap();
    pool.acquire('taa.history', desc, 'xr.eye.1').unwrap();
    pool.advanceFrame();

    pool.invalidateView('xr.eye.0');
    expect(pool.peek('taa.history', 'xr.eye.0')?.historyValid).toBe(false);
    expect(pool.peek('taa.history', 'xr.eye.1')?.historyValid).toBe(true);

    pool.invalidateAll();
    expect(pool.peek('taa.history', 'xr.eye.1')?.historyValid).toBe(false);

    pool.releaseView('xr.eye.0');
    expect(pool.slotCount).toBe(1);
    expect(destroyed.length).toBe(2);
    expect(pool.peek('taa.history', 'xr.eye.0')).toBeUndefined();
    expect(pool.peek('taa.history', 'xr.eye.1')).toBeDefined();
  });

  it('keeps default main view backwards-compatible with unscoped keys', () => {
    const { assets } = createFakeAssets();
    const pool = new TemporalHistoryPool(assets);
    const desc = { width: 256, height: 256, format: 'rgba8unorm' as const };

    const slot = pool.acquire('ssr.history', desc).unwrap();
    expect(slot.key).toBe('ssr.history');
    expect(pool.peek('ssr.history')?.read).toBe(slot.read);
  });
});
