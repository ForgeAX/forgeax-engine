import { describe, expect, it, vi } from 'vitest';
import type { KernelAssetApi } from '../contract.js';
import { ok } from '../errors.js';
import type { BufferId, ShaderProgramId } from '../handles.js';
import {
  computeMorphLocalAabb,
  createMorphGeometryKernelFeature,
  MORPH_CHANNEL_NORMAL,
  MORPH_CHANNEL_POSITION,
  MORPH_CHANNEL_TANGENT,
  type MorphGeometrySourceDesc,
} from '../pipeline/features/morph-geometry-feature.js';

function createMockAssets() {
  let nextBufferId = 1;
  let nextShaderId = 100;
  const createdBuffers = new Map<
    number,
    { size: number; usage: number; label?: string; lastData: Uint8Array }
  >();
  const writes: { id: number; offset: number; data: Uint8Array }[] = [];
  const destroyedBuffers: number[] = [];
  const destroyedShaders: number[] = [];

  const assets = {
    createBuffer: vi.fn(
      (desc: { size: number; usage: number; label?: string }, initial?: Uint8Array) => {
        const id = nextBufferId++ as BufferId;
        createdBuffers.set(id, {
          size: desc.size,
          usage: desc.usage,
          label: desc.label,
          lastData: initial ? new Uint8Array(initial) : new Uint8Array(desc.size),
        });
        return ok(id);
      },
    ),
    writeBuffer: vi.fn((id: BufferId, offset: number, data: ArrayBufferView | ArrayBuffer) => {
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const copy = new Uint8Array(bytes);
      writes.push({ id, offset, data: copy });
      const rec = createdBuffers.get(id);
      if (rec !== undefined) {
        rec.lastData.set(copy, offset);
      }
      return ok(undefined);
    }),
    destroyBuffer: vi.fn((id: BufferId) => {
      destroyedBuffers.push(id);
      createdBuffers.delete(id);
    }),
    registerShaderProgram: vi.fn(() => ok(nextShaderId++ as ShaderProgramId)),
    destroyShaderProgram: vi.fn((id: ShaderProgramId) => {
      destroyedShaders.push(id);
    }),
  } as unknown as KernelAssetApi;

  return { assets, createdBuffers, writes, destroyedBuffers, destroyedShaders };
}

function makeTestSource(includeNormalAndTangent = false): MorphGeometrySourceDesc {
  const vertexCount = 4;
  const strideWords = 12;
  const baseVertices = new Float32Array(vertexCount * strideWords);
  for (let v = 0; v < vertexCount; v++) {
    const off = v * strideWords;
    // position
    baseVertices[off] = v;
    baseVertices[off + 1] = 0;
    baseVertices[off + 2] = 0;
    // normal
    baseVertices[off + 3] = 0;
    baseVertices[off + 4] = 1;
    baseVertices[off + 5] = 0;
    // uv
    baseVertices[off + 6] = 0.25;
    baseVertices[off + 7] = 0.75;
    // tangent (w = -1 handedness)
    baseVertices[off + 8] = 1;
    baseVertices[off + 9] = 0;
    baseVertices[off + 10] = 0;
    baseVertices[off + 11] = -1;
  }
  const posDelta0 = new Float32Array(vertexCount * 3);
  const posDelta1 = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v++) {
    posDelta0[v * 3] = 0.5;
    posDelta1[v * 3 + 1] = -1.0;
  }
  if (!includeNormalAndTangent) {
    return {
      vertexCount,
      strideWords,
      baseVertices,
      baseAabb: [0, 0, 0, 3, 0, 0],
      channels: [{ key: 'position', bit: MORPH_CHANNEL_POSITION, offset: 0, components: 3 }],
      targets: [{ position: posDelta0 }, { position: posDelta1 }],
    };
  }
  const normDelta = new Float32Array(vertexCount * 3);
  const tanDelta3 = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v++) {
    normDelta[v * 3] = 0.4;
    tanDelta3[v * 3 + 1] = 0.6;
  }
  return {
    vertexCount,
    strideWords,
    baseVertices,
    baseAabb: [0, 0, 0, 3, 0, 0],
    channels: [
      { key: 'position', bit: MORPH_CHANNEL_POSITION, offset: 0, components: 3 },
      { key: 'normal', bit: MORPH_CHANNEL_NORMAL, offset: 3, components: 3 },
      { key: 'tangent', bit: MORPH_CHANNEL_TANGENT, offset: 8, components: 4 },
    ],
    targets: [{ normal: normDelta, tangent: tanDelta3 }],
  };
}

describe('MorphGeometryKernelFeature', () => {
  it('shares one GPU source buffer across entities and only uploads weights when changed', () => {
    const { assets } = createMockAssets();
    const handle = createMorphGeometryKernelFeature(assets, { supportsCompute: true }).unwrap();
    const source = makeTestSource();

    const r1 = handle.resolveEntity(1, 'mesh:1:0', () => source, [1, 0.5], 2);
    const r2 = handle.resolveEntity(2, 'mesh:1:0', () => source, [0.25, 1], 2);
    expect(r1?.dirty).toBe(true);
    expect(r1?.usedCompute).toBe(true);
    expect(r2?.dirty).toBe(true);
    expect(r2?.usedCompute).toBe(true);
    expect(r1?.outputBuffer).not.toBe(r2?.outputBuffer);
    expect(handle.stats).toMatchObject({
      sourceUploads: 1,
      outputsCreated: 2,
      weightUploads: 2,
      cpuDeformations: 0,
    });
    expect(handle.sourceCount).toBe(1);
    expect(handle.activeCount).toBe(2);
    expect(handle.pendingCount).toBe(2);

    // Unchanged weights do zero uploads and zero pending work.
    const r1Same = handle.resolveEntity(1, 'mesh:1:0', () => source, [1, 0.5], 2);
    expect(r1Same?.dirty).toBe(false);
    expect(handle.stats.weightUploads).toBe(2);

    // Weight update uploads only the compact weight row without recreating source or output.
    const r1Changed = handle.resolveEntity(1, 'mesh:1:0', () => source, [0, 0.75], 2);
    expect(r1Changed?.dirty).toBe(true);
    expect(r1Changed?.outputBuffer).toBe(r1?.outputBuffer);
    expect(handle.stats).toMatchObject({
      sourceUploads: 1,
      outputsCreated: 2,
      weightUploads: 3,
    });
    handle.dispose();
  });

  it('deforms on CPU without STORAGE usage when compute is unavailable and preserves tangent.w & UVs', () => {
    const { assets, createdBuffers } = createMockAssets();
    const handle = createMorphGeometryKernelFeature(assets, { supportsCompute: false }).unwrap();
    const source = makeTestSource(true);

    const r = handle.resolveEntity(1, 'mesh:2:0', () => source, [0.5], 1);
    expect(r?.dirty).toBe(true);
    expect(r?.usedCompute).toBe(false);
    expect(handle.stats).toMatchObject({
      sourceUploads: 0,
      outputsCreated: 1,
      cpuDeformations: 1,
    });

    const outRecord = createdBuffers.get(r?.outputBuffer as number);
    if (outRecord === undefined) throw new Error('missing CPU morph output buffer record');
    // STORAGE bit (0x80) must NOT be requested on non-compute backends (WebGL2).
    expect((outRecord.usage ?? 0) & 0x80).toBe(0);
    const floats = new Float32Array(
      outRecord.lastData.buffer,
      outRecord.lastData.byteOffset,
      outRecord.lastData.byteLength / 4,
    );
    for (let v = 0; v < 4; v++) {
      const off = v * 12;
      expect(floats[off]).toBe(v); // untouched position
      expect(floats[off + 3]).toBeCloseTo(0.2, 6); // normal.x + 0.5 * 0.4
      expect(floats[off + 4]).toBeCloseTo(1.0, 6); // normal.y
      expect(floats[off + 6]).toBeCloseTo(0.25, 6); // uv.u preserved
      expect(floats[off + 7]).toBeCloseTo(0.75, 6); // uv.v preserved
      expect(floats[off + 9]).toBeCloseTo(0.3, 6); // tangent.y + 0.5 * 0.6
      expect(floats[off + 11]).toBe(-1); // tangent.w handedness preserved!
    }
    handle.dispose();
  });

  it('retires unseen entities after idle epochs, supports trim(), and recreates on mesh revision change', () => {
    const { assets, destroyedBuffers } = createMockAssets();
    const handle = createMorphGeometryKernelFeature(assets, { supportsCompute: true }).unwrap();
    const source = makeTestSource();

    const first = handle.resolveEntity(1, 'mesh:1:0', () => source, [1, 0], 2);
    handle.resolveEntity(2, 'mesh:1:0', () => source, [1, 0], 2);
    expect(handle.activeCount).toBe(2);

    // Keep entity 1 alive while entity 2 goes unseen for 10 epochs.
    for (let i = 0; i < 10; i++) {
      handle.resolveEntity(1, 'mesh:1:0', () => source, [1, 0], 2);
      handle.advanceEpoch();
    }
    expect(handle.activeCount).toBe(1);
    expect(handle.sourceCount).toBe(1);
    // Entity 2's output + params buffers were destroyed; shared source stays alive for entity 1.
    expect(destroyedBuffers.length).toBe(2);

    // Changing mesh revision replaces entity 1 and releases old source.
    const next = handle.resolveEntity(1, 'mesh:1:1', () => source, [1, 0], 2);
    expect(next?.outputBuffer).not.toBe(first?.outputBuffer);
    expect(handle.stats.sourceUploads).toBe(2);

    // Advancing epoch without touching entity 1 and calling trim() reclaims it immediately.
    handle.advanceEpoch();
    handle.trim();
    expect(handle.activeCount).toBe(0);
    expect(handle.sourceCount).toBe(0);
    handle.dispose();
  });
});

describe('computeMorphLocalAabb', () => {
  it('encloses every weighted target delta, including negative weights, with outward f32 rounding', () => {
    const targets = [
      { position: new Float32Array([0.5, 0, 0, -0.25, 0, 0]) },
      { position: new Float32Array([0, 2, 0, 0, -1, 0]) },
    ];
    const bounds = computeMorphLocalAabb([-1, -1, -1, 1, 1, 1], targets, [1, -0.5]);
    expect(bounds[0]).toBeLessThanOrEqual(-1.25);
    expect(bounds[3]).toBeGreaterThanOrEqual(1.5);
    expect(bounds[1]).toBeLessThanOrEqual(-2);
    expect(bounds[4]).toBeGreaterThanOrEqual(1.5);
    expect(bounds[2]).toBe(-1);
    expect(bounds[5]).toBe(1);
    expect(bounds[0]).toBeCloseTo(-1.25, 6);
    expect(bounds[4]).toBeCloseTo(1.5, 6);
  });
});
