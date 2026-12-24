import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { Materials } from '@forgeax/engine-render';
import { type Asset, type AssetHandle, err, type Result } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { createReceivedAssetTable } from '../received-asset-table';
import type { RenderPublication } from '../record';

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

  it('preserves materialPayloadProjections when patching values on a static-switch material', () => {
    const assets = new AssetRegistry();
    const table = createReceivedAssetTable({ assets, targetSource: () => undefined });
    const projection = {
      templateGuid: '019a0000-0000-7000-8000-000000000901',
      specializationKey: 'test-water-spec',
      staticSelection: ['static-switch:waterWaves=true'],
      passes: [],
    };
    const base = Materials.unlit([1, 1, 1, 1]) as unknown as Record<string, unknown>;
    const material = {
      ...base,
      staticSwitches: { waterWaves: true },
      values: { baseColor: [1, 1, 1, 1] },
    } as unknown as Asset;
    table
      .accept(
        packet({
          assets: [
            {
              handle: 42,
              revision: 1,
              value: material,
              materialProjection: projection as never,
            },
          ],
        }),
      )
      .unwrap();
    expect(table.refused()).toEqual([]);
    table
      .accept(
        packet({
          assetPatches: [
            {
              handle: 42,
              base: 1,
              revision: 2,
              fields: { values: { baseColor: [0, 0.5, 1, 1] } },
              removed: [],
              ranges: [],
            },
          ],
        }),
      )
      .unwrap();
    const local = table.handles.get(42);
    expect(local).toBeDefined();
    const updated = assets.read(local as AssetHandle).unwrap() as {
      readonly values?: Record<string, unknown>;
    };
    expect(updated.values?.baseColor).toEqual([0, 0.5, 1, 1]);
    table.dispose();
    assets.dispose();
  });

  it('admits Wave-E runtime-synthesized standard clearcoat materials with null projection, while refusing uncooked custom static switches', () => {
    const assets = new AssetRegistry();
    const table = createReceivedAssetTable({ assets, targetSource: () => undefined });
    const clearcoat = Materials.standard({
      baseColor: [1, 1, 1, 1],
      clearcoat: 1,
      staticSwitches: { clearcoat: true },
    }) as unknown as Asset;
    const uncookedCustom = {
      ...(Materials.unlit([1, 1, 1, 1]) as unknown as Record<string, unknown>),
      staticSwitches: { waterWaves: true },
    } as unknown as Asset;

    table
      .accept(
        packet({
          assets: [
            { handle: 53, revision: 1, value: clearcoat, materialProjection: null },
            { handle: 54, revision: 1, value: uncookedCustom, materialProjection: null },
          ],
        }),
      )
      .unwrap();

    expect(table.handles.get(53)).toBeDefined();
    expect(table.handles.get(54)).toBeUndefined();
    expect(table.refused()).toEqual([
      {
        sourceHandle: 54,
        kind: 'material',
        code: 'material-specialization-not-cooked',
      },
    ]);
    table.dispose();
    assets.dispose();
  });

  it('returns an explicit RenderPublicationError when assets.replace fails during asset patch application', () => {
    const assets = new AssetRegistry();
    const table = createReceivedAssetTable({ assets, targetSource: () => undefined });
    const mat = Materials.standard({ baseColor: [1, 1, 1, 1] }) as unknown as Asset;
    table
      .accept(
        packet({
          assets: [{ handle: 77, revision: 1, value: mat, materialProjection: null }],
        }),
      )
      .unwrap();

    const local = table.handles.get(77) as AssetHandle;
    expect(local).toBeDefined();
    vi.spyOn(assets, 'replace').mockReturnValueOnce(
      err({ message: 'simulated replace validation failure' } as never),
    );

    const patched = table.accept(
      packet({
        assetPatches: [
          {
            handle: 77,
            base: 1,
            revision: 2,
            fields: { values: { baseColor: [0.2, 0.4, 0.8, 1] } },
            removed: [],
            ranges: [],
          },
        ],
      }),
    );
    expect(patched.ok).toBe(false);
    table.dispose();
    assets.dispose();
  });
});
