import { describe, expect, it } from 'vitest';
import type { InstancesSnapshot } from '../render-system-extract';
import { instanceMotionChanged } from '../temporal/default-gbuffer-velocity';

const COUNT = 40_000;

/** A column whose rows cannot be read: an unchanged revision must be decided without them. */
function sealedColumn(): Float32Array {
  const column = new Float32Array(COUNT * 16);
  column.some = () => {
    throw new Error('scanned every instance row of an unchanged collection');
  };
  return column;
}

function snapshot(fields: Partial<InstancesSnapshot>): InstancesSnapshot {
  return { transforms: new Float32Array(16), instanceCount: 1, cacheKey: 1, ...fields };
}

describe('depth-velocity writer selection for instance collections', () => {
  it('treats an unchanged collection revision as still without scanning its rows', () => {
    const collectionId = 7 as NonNullable<InstancesSnapshot['collectionId']>;
    const current = snapshot({
      collectionId,
      revision: 3,
      transforms: sealedColumn(),
      instanceCount: COUNT,
    });
    // The submitted baseline of a static collection is the same revision, whether the
    // column arrived by reference or as another view of the same publication.
    expect(instanceMotionChanged(current, current)).toBe(false);
    const submitted = snapshot({
      collectionId,
      revision: 3,
      transforms: sealedColumn(),
      instanceCount: COUNT,
    });
    expect(instanceMotionChanged(current, submitted)).toBe(false);
  });

  it('compares rows when the collection published a new revision', () => {
    const collectionId = 7 as NonNullable<InstancesSnapshot['collectionId']>;
    const before = snapshot({ collectionId, revision: 3 });
    const moved = new Float32Array(16);
    moved[12] = 0.5;
    expect(
      instanceMotionChanged(snapshot({ collectionId, revision: 4, transforms: moved }), before),
    ).toBe(true);
    // A rewrite of the same values is a new revision without motion.
    expect(instanceMotionChanged(snapshot({ collectionId, revision: 4 }), before)).toBe(false);
  });

  it('compares borrowed columns by value and seeds a missing baseline', () => {
    const moved = new Float32Array(16);
    moved[13] = 2;
    expect(instanceMotionChanged(snapshot({ transforms: moved }), snapshot({}))).toBe(true);
    expect(instanceMotionChanged(snapshot({}), snapshot({}))).toBe(false);
    expect(instanceMotionChanged(snapshot({}), undefined)).toBe(true);
    expect(
      instanceMotionChanged(
        snapshot({ generations: Uint32Array.of(2) }),
        snapshot({ generations: Uint32Array.of(1) }),
      ),
    ).toBe(true);
  });
});
