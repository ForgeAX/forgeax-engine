import { describe, expect, it, vi } from 'vitest';
import {
  buildLegacyVertexColorCompanionMesh,
  type KernelMeshAttributeWindowLike,
  packKernelMeshFromAttributeWindows,
} from '../vertex-streams.js';

describe('Static split streams', () => {
  it('clamps a partial final record to its view and leaves missing words zero', () => {
    const storage = Float32Array.from({ length: 26 }, (_, i) => i);
    for (let length = 12; length < 24; length++) {
      const vertices = new Float32Array(storage.buffer, 4, length);
      const offsets: Record<string, number> = { position: 0, normal: 3, uv: 6, tangent: 8 };
      const packed = packKernelMeshFromAttributeWindows(
        { kind: 'mesh', vertices, attributes: {}, submeshes: [], materialSlots: [] },
        (key) => {
          const offset = offsets[key];
          if (offset === undefined) return undefined;
          const components = key === 'tangent' ? 4 : key === 'uv' ? 2 : 3;
          return { data: vertices, offset, components, stride: 12, count: 2 };
        },
        () => undefined,
      );
      const order = [
        1, 2, 3, 13, 14, 15, 4, 5, 6, 9, 10, 11, 12, 16, 17, 18, 21, 22, 23, 24, 7, 8, 19, 20,
      ];
      expect(packed.splitVertexData).toEqual(
        Float32Array.from(order, (v) => (v <= length ? v : 0)),
      );
    }
  });

  it.each([
    'uv',
    'uv1',
  ] as const)('splits %s without per-vertex views or changing the attribute bits', (channel) => {
    const a = [0x80000000, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    const b = [13, 14, 15, 16, 17, 0xff800000, 19, 20, 21, 22, 23, 24];
    // The canonical UV path copies raw bits, even for signaling NaNs.
    if (channel === 'uv') {
      a[0] = 0x7f800001;
      b[10] = 0xffc01234;
    }
    const storage = Uint32Array.of(0xdeadbeef, ...a, ...b, 0xdeadbeef);
    const before = storage.slice();
    const vertices = new Float32Array(storage.buffer, 4, 24);
    const colors = Float32Array.of(1, 0.5, 0, 0.25, 0.25, 1, 0, 0.75);
    const uv1 = Float32Array.of(-1, 10, 11, -1, 12, 13, -1);
    const uv3 = Float32Array.of(14, 15, 16, 17);
    const windows: Record<string, KernelMeshAttributeWindowLike> = {
      position: { data: vertices, count: 2, offset: 0, stride: 12, components: 3 },
      normal: { data: vertices, count: 2, offset: 3, stride: 12, components: 3 },
      uv: { data: vertices, count: 2, offset: 6, stride: 12, components: 2 },
      tangent: { data: vertices, count: 2, offset: 8, stride: 12, components: 4 },
      color: { data: colors, count: 2, offset: 0, stride: 4, components: 4 },
      uv1: { data: uv1, count: 2, offset: 1, stride: 3, components: 2 },
      uv3: { data: uv3, count: 2, offset: 0, stride: 2, components: 2 },
    };
    let packed: ReturnType<typeof packKernelMeshFromAttributeWindows>;
    const views = vi.spyOn(Float32Array.prototype, 'subarray');
    try {
      packed = packKernelMeshFromAttributeWindows(
        { kind: 'mesh', vertices, attributes: {}, submeshes: [], materialSlots: [] },
        (key) => windows[key],
        () => undefined,
        channel,
      );
      expect(views.mock.calls.length).toBe(0);
    } finally {
      views.mockRestore();
    }
    const split = packed.splitVertexData;
    if (!split) throw new Error('Missing split data');
    const uv =
      channel === 'uv'
        ? [...a.slice(6, 8), ...b.slice(6, 8)]
        : new Uint32Array(Float32Array.of(10, 11, 12, 13).buffer);
    expect(new Uint32Array(split.buffer, split.byteOffset, split.length)).toEqual(
      Uint32Array.of(
        ...a.slice(0, 3),
        ...b.slice(0, 3),
        ...a.slice(3, 6),
        ...a.slice(8),
        ...b.slice(3, 6),
        ...b.slice(8),
        ...uv,
        ...new Uint32Array(colors.buffer),
        ...new Uint32Array(Float32Array.of(10, 11, 14, 15, 12, 13, 16, 17).buffer),
      ),
    );
    expect(packed.vertexStreams?.map((s) => [s.offset, s.size, s.arrayStride])).toEqual([
      [0, 24, 12],
      [24, 56, 28],
      [80, 16, 8],
      [96, 32, 16],
      [128, 32, 16],
    ]);
    expect(packed.vertices.slice(8, 12)).toEqual(Float32Array.of(1, 0.5, 0, 3.25));
    expect(storage).toEqual(before);
  });
});

describe('Vertex-color companion streams', () => {
  it('preserves the exact source bits and appends strided UVs from their own window', () => {
    // Two position / normal / UV / tangent records with NaN payloads, infinities and signed zero.
    const a = [0x7f800001, 0x80000000, 0, 4, 5, 0x7fc01234, 7, 8, 9, 10, 11, 12];
    const b = [13, 14, 15, 16, 0xff800000, 18, 19, 0x7f800000, 21, 22, 23, 0xffc00023];
    const storage = Uint32Array.of(0xdeadbeef, ...a, ...b, 0xdeadbeef);
    const before = storage.slice();
    const vertices = new Float32Array(storage.buffer, 4, 24);
    const indices = Uint16Array.of(0, 1, 0);
    const data = Float32Array.of(-1, 1, 2, -1, -1, 3, 4, -1);
    const mesh = buildLegacyVertexColorCompanionMesh(
      'color',
      { key: 'base', vertices, indices },
      (key) =>
        key === 'uv1' ? { data, count: 2, stride: 4, offset: 1, components: 2 } : undefined,
    );
    const packed = mesh.splitVertexData;
    if (!packed) throw new Error('Missing split stream');
    expect(new Uint32Array(packed.buffer, packed.byteOffset, 24)).toEqual(
      Uint32Array.of(
        ...a.slice(0, 3),
        ...b.slice(0, 3),
        ...a.slice(3, 6),
        ...a.slice(8),
        ...b.slice(3, 6),
        ...b.slice(8),
        ...a.slice(6, 8),
        ...b.slice(6, 8),
      ),
    );
    expect(packed.slice(24)).toEqual(Float32Array.of(1, 2, 3, 4));
    expect(mesh.vertexStreams?.map((s) => [s.offset, s.size, s.arrayStride])).toEqual([
      [0, 24, 12],
      [24, 56, 28],
      [80, 16, 8],
      [96, 16, 8],
    ]);
    expect(storage).toEqual(before);
    expect(mesh.indices).toBe(indices);
  });

  it('packs bulk vertices without creating source subarrays per vertex', () => {
    const vertices = new Float32Array(128 * 12);
    const views = vi.spyOn(vertices, 'subarray');
    try {
      const mesh = buildLegacyVertexColorCompanionMesh('color', { key: 'base', vertices });
      expect(mesh.splitVertexData?.byteLength).toBe(vertices.byteLength);
      expect(views.mock.calls.length).toBe(0);
    } finally {
      views.mockRestore();
    }
  });
});
