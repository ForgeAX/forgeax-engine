import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { Asset, AssetHandle, Result } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Materials } from '../../index';
import type { RenderPublication } from '../contract';
import { createReceivedAssetTable } from '../received-asset-table';

interface SourceReads {
  resolveSourceHandle(sourceHandle: number): AssetHandle | undefined;
  resolveSourceAsset(sourceHandle: number, revision?: number): Result<Asset, unknown>;
}

function packet(rows: Partial<RenderPublication>): RenderPublication {
  return {
    programs: [],
    retiredAssets: [],
    assets: [],
    assetPatches: [],
    ...rows,
  } as unknown as RenderPublication;
}

describe('received asset table', () => {
  it('answers a source handle and revision with the published version, not this side’s asset of that number', () => {
    const assets = new AssetRegistry();
    // This registry numbers its own handles: the publisher's handle for the effect is taken here.
    const own = assets.create(Materials.unlit([1, 0, 0, 1]) as never).unwrap() as number;
    const table = createReceivedAssetTable({ assets, targetSource: () => undefined });
    const reads = assets as unknown as SourceReads;
    const effect = { kind: 'particle-effect', schemaVersion: 3 } as unknown as Asset;

    table.accept(packet({ assetVersions: [{ handle: own, revision: 6, value: effect }] })).unwrap();
    expect(reads.resolveSourceAsset(own, 6).unwrap()).toBe(effect);

    // A later frame can stop naming the version; the handle alone then means what this side holds.
    table.accept(packet({ retiredAssetVersions: [{ handle: own, revision: 6 }] })).unwrap();
    expect(table.version(own, 6)).toBeUndefined();
    table.dispose();
    assets.dispose();
  });

  it('answers through the receiver’s own handle lookup when it registers assets on first use', () => {
    const assets = new AssetRegistry();
    const held = assets.create(Materials.unlit([0, 1, 0, 1]) as never).unwrap();
    const asked: number[] = [];
    const table = createReceivedAssetTable({
      assets,
      targetSource: () => undefined,
      localHandle: (sourceHandle) => {
        asked.push(sourceHandle);
        return sourceHandle === 900 ? held : undefined;
      },
    });
    const reads = assets as unknown as SourceReads;
    expect(reads.resolveSourceHandle(900)).toBe(held);
    expect(reads.resolveSourceAsset(900).unwrap()).toEqual(assets.read(held).unwrap());
    expect(asked).toEqual([900, 900]);
    table.dispose();
    assets.dispose();
  });
});
