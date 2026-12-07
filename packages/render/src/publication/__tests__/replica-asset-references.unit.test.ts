// The publication closure holds an asset from its first replicated reference to its last.

import type { WorldReplicaDelta } from '@forgeax/engine-ecs/replica';
import { describe, expect, it } from 'vitest';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { ReplicaAssetReferences } from '../replica-asset-references';

const COMPONENTS = [MeshFilter, MeshRenderer];

function delta(
  rows: readonly (readonly [entity: number, mesh: number, materials: readonly number[]])[],
  extra: Partial<WorldReplicaDelta> = {},
): WorldReplicaDelta {
  return {
    baseline: false,
    removed: [],
    sections: [
      {
        component: 0,
        entities: rows.map(([entity]) => entity),
        values: rows.map(([, assetHandle]) => ({ assetHandle })),
        absent: [],
      },
      {
        component: 1,
        entities: rows.map(([entity]) => entity),
        values: rows.map(([, , materials]) => ({ materials })),
        absent: [],
      },
    ],
    ...extra,
  } as unknown as WorldReplicaDelta;
}

describe('ReplicaAssetReferences', () => {
  it('reports first and last references, and restores the accepted state when not accepted', () => {
    const references = new ReplicaAssetReferences(COMPONENTS);
    const first = references.stage(
      delta([
        [1, 10, [20]],
        [2, 10, [20, 21]],
      ]),
    );
    expect([...first.acquired].sort()).toEqual([10, 20, 21]);
    expect(first.released).toEqual([]);
    first.accept();

    // Not accepted: the same edit is reported again by the next read.
    const dropped = references.stage(delta([[2, 11, [20]]]));
    expect(dropped.acquired).toEqual([11]);
    expect(dropped.released).toEqual([21]);
    const again = references.stage(delta([[2, 11, [20]]]));
    expect(again.acquired).toEqual([11]);
    expect(again.released).toEqual([21]);
    again.accept();

    const removed = references.stage(delta([], { removed: [1, 2] }));
    expect(removed.acquired).toEqual([]);
    expect([...removed.released].sort()).toEqual([10, 11, 20]);
  });

  it('counts no references for rows whose assets another owner holds', () => {
    const references = new ReplicaAssetReferences(COMPONENTS);
    const staged = references.stage(
      delta([
        [1, 10, [20]],
        [2, 30, [40]],
      ]),
      (entity) => entity === 2,
    );
    expect([...staged.acquired].sort()).toEqual([10, 20]);
  });
});
