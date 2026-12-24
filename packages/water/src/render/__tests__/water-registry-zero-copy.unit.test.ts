import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import type { AssetHandle, MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { readWaterRegistryAsset, type WaterRegistryLike } from '../water-surface-sync';

describe('readWaterRegistryAsset zero-copy fast path', () => {
  it('borrows stored assets directly from a runtime AssetRegistry without cloning snapshots', () => {
    const registry = new AssetRegistry();
    try {
      const handle = registry.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const records = runtimeAssets(registry, 'direct-snapshot');
      expect(records).toBeDefined();
      if (records === undefined) throw new Error('expected direct-snapshot records');
      const resolveSpy = vi.spyOn(records, 'resolveStoredAsset');
      const snapshotSpy = vi.spyOn(records, 'snapshot');

      const first = readWaterRegistryAsset<MeshAsset>(
        registry as unknown as WaterRegistryLike,
        handle,
      );
      const second = readWaterRegistryAsset<MeshAsset>(
        registry as unknown as WaterRegistryLike,
        handle,
      );
      expect(first?.kind).toBe('mesh');
      // Borrowed direct reads return the exact stored asset reference without cloning.
      expect(first).toBe(second);
      expect(resolveSpy).toHaveBeenCalledTimes(2);
      expect(snapshotSpy).not.toHaveBeenCalled();
    } finally {
      registry.dispose();
    }
  });

  it('falls back to snapshot() for custom mock registries without runtime records', () => {
    const dispose = vi.fn();
    const snapshot = vi.fn(() => ({
      ok: true as const,
      value: {
        read: <T>() => ({ ok: true as const, value: { kind: 'water-zone', id: 'mock' } as T }),
        dispose,
      },
    }));
    const mockRegistry: WaterRegistryLike = { snapshot };
    const asset = readWaterRegistryAsset<{ kind: string; id: string }>(
      mockRegistry,
      1 as AssetHandle,
    );
    expect(asset).toEqual({ kind: 'water-zone', id: 'mock' });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
