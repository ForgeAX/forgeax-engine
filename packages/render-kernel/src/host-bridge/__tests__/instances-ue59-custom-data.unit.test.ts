import { describe, expect, it } from 'vitest';
import type { RenderObjectId } from '../../handles.js';
import {
  INSTANCES_FLAG_HAS_COLORS,
  INSTANCES_FLAG_HAS_CUSTOM_DATA,
  INSTANCES_FLAG_HAS_RANDOMS,
  OBJ_FLAG_RECEIVE_SHADOW,
  OP_SET_INSTANCE_PAYLOAD,
  OP_SET_INSTANCES,
  SCENE_DELTA_HEADER_BYTES,
  SceneDeltaWriter,
} from '../../scene-delta.js';
import { KernelBridgeRowState } from '../lod-tracker.js';
import {
  fillUe59InstanceRandoms,
  KernelRowIdAllocator,
  resolveUe59InstanceSeed,
  SpatialInstancePartitioner,
} from '../scene-helpers.js';

function makeTranslationMatrices(positions: readonly [number, number, number][]): Float32Array {
  const out = new Float32Array(positions.length * 16);
  for (let i = 0; i < positions.length; i++) {
    const pos = positions[i] ?? [0, 0, 0];
    const o = i * 16;
    out[o] = 1;
    out[o + 5] = 1;
    out[o + 10] = 1;
    out[o + 15] = 1;
    out[o + 12] = pos[0];
    out[o + 13] = pos[1];
    out[o + 14] = pos[2];
  }
  return out;
}

describe('UE 5.9 PerInstanceCustomData, PerInstanceRandom, and Instances.colors', () => {
  it('generates deterministic UE 5.9 FRandomStream fractions in [0, 1)', () => {
    const a = new Float32Array(16);
    const b = new Float32Array(16);
    fillUe59InstanceRandoms(a, 16, 1337, 1);
    fillUe59InstanceRandoms(b, 16, 1337, 999);
    expect([...a]).toEqual([...b]);
    for (const v of a) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
    // Seed 0 derives a stable non-zero seed from entity identity.
    expect(resolveUe59InstanceSeed(0, 42)).toBeGreaterThan(0);
    expect(resolveUe59InstanceSeed(0, 42)).not.toBe(resolveUe59InstanceSeed(0, 43));
  });

  it('scatters colors, unbounded customData, and randoms consistently across spatial chunks', () => {
    const n = 48;
    const positions: [number, number, number][] = [];
    const colors = new Float32Array(n * 3);
    const numCustom = 10;
    const customData = new Float32Array(n * numCustom);
    for (let i = 0; i < n; i++) {
      // Spread widely across X and Z so SpatialInstancePartitioner splits into multiple chunks.
      positions.push([(i % 8) * 20 - 70, 0, Math.floor(i / 8) * 20 - 50]);
      colors[i * 3] = i / n;
      colors[i * 3 + 1] = 0.25;
      colors[i * 3 + 2] = 1 - i / n;
      for (let k = 0; k < numCustom; k++) {
        customData[i * numCustom + k] = i * 100 + k;
      }
    }
    const transforms = makeTranslationMatrices(positions);
    const expectedRandoms = new Float32Array(n);
    fillUe59InstanceRandoms(expectedRandoms, n, 2026, 7);

    const rowIds = new KernelRowIdAllocator();
    const partitioner = new SpatialInstancePartitioner(rowIds);
    const plan = partitioner.update(7, transforms, [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5], {
      colors,
      numCustomDataFloats: numCustom,
      customData,
      randomSeed: 2026,
    });

    expect(plan.chunkCount).toBeGreaterThan(1);
    expect(plan.numCustomDataFloats).toBe(numCustom);

    // Every original instance must appear in exactly one chunk with matching color, customData, and randomId.
    const seen = new Set<number>();
    for (let c = 0; c < plan.chunkCount; c++) {
      const ch = plan.chunks[c];
      expect(ch).toBeDefined();
      if (!ch) continue;
      expect(ch.colors?.length).toBe(ch.count * 3);
      expect(ch.customData?.length).toBe(ch.count * numCustom);
      expect(ch.randoms?.length).toBe(ch.count);
      const chColors = ch.colors;
      const chCustom = ch.customData;
      const chRandoms = ch.randoms;
      if (!chColors || !chCustom || !chRandoms) continue;
      for (let j = 0; j < ch.count; j++) {
        const origIdx = Math.round((chCustom[j * numCustom] ?? -1) / 100);
        expect(origIdx).toBeGreaterThanOrEqual(0);
        expect(origIdx).toBeLessThan(n);
        expect(seen.has(origIdx)).toBe(false);
        seen.add(origIdx);
        const origPos = positions[origIdx] ?? [0, 0, 0];
        expect(ch.matrices[j * 16 + 12]).toBeCloseTo(origPos[0], 5);
        expect(ch.matrices[j * 16 + 14]).toBeCloseTo(origPos[2], 5);
        expect(chColors[j * 3]).toBeCloseTo(origIdx / n, 5);
        expect(chCustom[j * numCustom + 9]).toBe(origIdx * 100 + 9);
        expect(chRandoms[j]).toBe(expectedRandoms[origIdx]);
      }
    }
    expect(seen.size).toBe(n);

    // Verify OP_SET_INSTANCES wire encoding carries HAS_COLORS | HAS_CUSTOM_DATA | HAS_RANDOMS.
    for (let c = 0; c < plan.chunkCount; c++) rowIds.ensure(7, 0, c);
    const writer = new SceneDeltaWriter(8192);
    partitioner.flushToDelta(
      {
        getObjectId: (rid) => rid + 100,
        getObjectByObjectId: (oid) => ({
          objectId: oid as RenderObjectId,
          meshId: 1 as never,
          submeshStart: 0,
          submeshCount: 1,
          materialId: 1 as never,
          layerMask: 1,
          objFlags: OBJ_FLAG_RECEIVE_SHADOW,
          skinSlot: 0,
          queue: 2000,
          entityOrder: 0,
          localBoundsMin: [-0.5, -0.5, -0.5],
          localBoundsMax: [0.5, 0.5, 0.5],
        }),
      },
      new Set([7]),
      new Map([[7, 1]]),
      writer,
    );
    const bytes = writer.finish();
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let cursor = SCENE_DELTA_HEADER_BYTES;
    let foundInstOps = 0;
    while (cursor < bytes.byteLength) {
      const word0 = dv.getUint32(cursor, true);
      const op = word0 & 0xffff;
      const flags = word0 >>> 16;
      const lenOrCount = dv.getUint32(cursor + 4, true);
      cursor += 8;
      if (op === OP_SET_INSTANCES) {
        foundInstOps++;
        expect(flags & INSTANCES_FLAG_HAS_COLORS).not.toBe(0);
        expect(flags & INSTANCES_FLAG_HAS_CUSTOM_DATA).not.toBe(0);
        expect(flags & INSTANCES_FLAG_HAS_RANDOMS).not.toBe(0);
        cursor += (lenOrCount + 3) & ~3;
      } else {
        // OP_UPSERT_OBJECTS (56 bytes per record)
        cursor += lenOrCount * 56;
      }
    }
    expect(foundInstOps).toBe(plan.chunkCount);
  });

  it('emits per-instance tint and OP_SET_INSTANCE_PAYLOAD on CPU-expanded instances (N <= 32)', () => {
    const transforms = makeTranslationMatrices([
      [0, 0, 0],
      [2, 0, 0],
      [4, 0, 0],
      [6, 0, 0],
    ]);
    const colors = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 0]);
    const customData = new Float32Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const rows = new KernelBridgeRowState();
    const upserts: Parameters<KernelBridgeRowState['emitEntity']>[0]['upserts'] = [];
    const removed: number[] = [];
    const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    rows.emitEntity({
      eNum: 11,
      meshKey: 1,
      matKeys: [1],
      worldMatrix: identity,
      instanceTransforms: transforms,
      instanceColors: colors,
      instanceNumCustomDataFloats: 2,
      instanceCustomData: customData,
      instanceRandomSeed: 77,
      hasInstancesComponent: true,
      supportsScene4Bgl: true,
      hasLodChain: false,
      getMeshLocalAabb: () => undefined,
      skin: { skinSlot: 0, useEntityWorld: false, skinKey: undefined, skinMatrices: undefined },
      castShadow: true,
      receiveShadow: true,
      frustumCulled: true,
      renderLayers: 1,
      lightingChannels: undefined,
      tint: undefined,
      layerValue: 0,
      mirrored: false,
      upserts,
      removed,
      onReleaseRow: () => {},
    });

    expect(upserts).toHaveLength(4);
    expect(upserts[0]?.tint).toEqual([1, 0, 0, 1]);
    expect(upserts[1]?.tint).toEqual([0, 1, 0, 1]);
    expect(upserts[2]?.tint).toEqual([0, 0, 1, 1]);
    expect(upserts[3]?.tint).toEqual([1, 1, 0, 1]);
    expect(rows.hasPendingInstances).toBe(true);

    const writer = new SceneDeltaWriter(1024);
    rows.flushInstances(
      {
        getObjectId: (rid) => rid + 500,
        getObjectByObjectId: () => undefined,
      },
      writer,
    );
    const bytes = writer.finish();
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const word0 = dv.getUint32(SCENE_DELTA_HEADER_BYTES, true);
    expect(word0 & 0xffff).toBe(OP_SET_INSTANCE_PAYLOAD);
    const entryCount = dv.getUint32(SCENE_DELTA_HEADER_BYTES + 8, true);
    expect(entryCount).toBe(4);
    // First entry: [objectId, randomId, customCount=2, 10, 20]
    const expectedRandoms = new Float32Array(4);
    fillUe59InstanceRandoms(expectedRandoms, 4, 77, 11);
    expect(dv.getFloat32(SCENE_DELTA_HEADER_BYTES + 16, true)).toBeCloseTo(
      expectedRandoms[0] ?? 0,
      6,
    );
    expect(dv.getUint32(SCENE_DELTA_HEADER_BYTES + 20, true)).toBe(2);
    expect(dv.getFloat32(SCENE_DELTA_HEADER_BYTES + 24, true)).toBe(10);
    expect(dv.getFloat32(SCENE_DELTA_HEADER_BYTES + 28, true)).toBe(20);
  });
});
