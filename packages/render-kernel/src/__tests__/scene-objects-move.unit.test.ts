// A transform batch finds each object by its source id whether the id is small enough for
// the positional index or only present in the Map, and never reaches a removed object.

import { describe, expect, it } from 'vitest';
import { KernelSceneObjects } from '../scene-objects';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const LARGE_ID = 0x2000_0000 + 7;

function matrixAt(x: number): Float32Array {
  const m = new Float32Array(IDENTITY);
  m[12] = x;
  return m;
}

function createObjects() {
  const objects = new KernelSceneObjects();
  const add = (entityId: number, x: number) =>
    objects.update(
      { entityId, meshKey: 'mesh', materialKey: 'material', worldMatrix: matrixAt(x) } as never,
      1 as never,
      1 as never,
      { boundsMin: [-1, -1, -1], boundsMax: [1, 1, 1] },
      0,
      0,
      0,
      false,
    );
  const translationOf = (entityId: number) => {
    const row = objects.rows.get(entityId);
    return row === undefined ? undefined : row.world[row.offset + 12];
  };
  return { objects, add, translationOf };
}

function batch(entries: readonly (readonly [number, number])[]) {
  const ids = new Int32Array(entries.length);
  const matrices = new Float32Array(entries.length * 16);
  entries.forEach(([id, x], index) => {
    ids[index] = id;
    matrices.set(matrixAt(x), index * 16);
  });
  return { ids, matrices };
}

describe('KernelSceneObjects.moveBatch', () => {
  it('moves objects with small and large source ids', () => {
    const { objects, add, translationOf } = createObjects();
    add(1, 10);
    add(2, 20);
    add(LARGE_ID, 30);
    objects.begin();
    const { ids, matrices } = batch([
      [2, 21],
      [LARGE_ID, 31],
      [1, 11],
    ]);
    objects.moveBatch(ids, matrices, 3);
    expect(objects.transforms.length).toBe(3);
    expect([translationOf(1), translationOf(2), translationOf(LARGE_ID)]).toEqual([11, 21, 31]);
  });

  it('skips a removed object and finds the object that reuses its id', () => {
    const { objects, add, translationOf } = createObjects();
    add(1, 10);
    add(2, 20);
    objects.begin();
    objects.remove(1);
    let moved = batch([
      [1, 99],
      [2, 22],
    ]);
    objects.moveBatch(moved.ids, moved.matrices, 2);
    expect(objects.transforms.length).toBe(1);
    expect(translationOf(1)).toBeUndefined();
    expect(translationOf(2)).toBe(22);

    add(1, 40);
    objects.begin();
    moved = batch([[1, 41]]);
    objects.moveBatch(moved.ids, moved.matrices, 1);
    expect(translationOf(1)).toBe(41);

    objects.clear();
    objects.begin();
    objects.moveBatch(moved.ids, moved.matrices, 1);
    expect(objects.transforms.length).toBe(0);
  });
});
