import { expect, it } from 'vitest';
import type { RenderObjectId } from '../kernel-primitives.js';
import {
  INSTANCES_FLAG_HAS_COLORS,
  SCENE_DELTA_HEADER_BYTES,
  SceneDeltaWriter,
} from '../scene-delta.js';

it('appends mesh bounds after all transforms and colors without changing legacy batches', () => {
  const writer = new SceneDeltaWriter(64);
  const base = {
    objectId: 1 as RenderObjectId,
    instanceCount: 33,
    matrices: new Float32Array(33 * 16).fill(2),
    colors: new Float32Array(33 * 3).fill(3),
    flags: INSTANCES_FLAG_HAS_COLORS,
  };
  const legacy = writer.reset(1, 1, 0, 1).setInstances(base).finish().slice();
  const memberBounds = [-2, -3, -5, 1, 2, 3];
  const data = writer
    .reset(1, 1, 0, 1)
    .setInstances({ ...base, memberBounds })
    .finish();
  const header = SCENE_DELTA_HEADER_BYTES;
  expect(data.length).toBe(legacy.length + 24);
  expect(new DataView(data.buffer, data.byteOffset).getUint32(header + 4, true)).toBe(
    16 + 33 * 76 + 24,
  );
  expect(data.subarray(header + 8, legacy.length)).toEqual(legacy.subarray(header + 8));
  expect([...new Float32Array(data.buffer, data.byteOffset + legacy.length, 6)]).toEqual(
    memberBounds,
  );
  const clear = writer
    .reset(1, 2, 1, 0)
    .setInstances({ ...base, instanceCount: 0, memberBounds })
    .finish();
  expect(clear.length).toBe(header + 24);
});
