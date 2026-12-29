import { describe, expect, it, vi } from 'vitest';
import {
  buildLegacyVertexColorCompanionMesh,
  type KernelMeshAttributeWindowLike,
  packKernelMeshFromAttributeWindows,
  packLegacyVcSplitDirect,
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

  it('matches legacy two-pass legacyvc output bit-for-bit across canonical-16, static-streams, sRGB u8/u8clamped/u16, extra UVs, and missing channels', () => {
    const compareExact = (
      mesh: Parameters<typeof packKernelMeshFromAttributeWindows>[0],
      getWin: (k: string) => KernelMeshAttributeWindowLike | undefined,
    ) => {
      const legacyPacked = packKernelMeshFromAttributeWindows(
        mesh,
        getWin,
        () => undefined,
        'uv',
        false,
        false,
      );
      const legacyCompanion = buildLegacyVertexColorCompanionMesh(
        'legacyvc:test',
        { key: 'test', vertices: legacyPacked.vertices },
        getWin,
      );
      const direct = packLegacyVcSplitDirect(mesh, getWin);
      expect(direct).toBeDefined();
      if (!direct || !legacyCompanion.splitVertexData) throw new Error('missing split payload');
      const a = new Uint8Array(
        direct.splitVertexData.buffer,
        direct.splitVertexData.byteOffset,
        direct.splitVertexData.byteLength,
      );
      const b = new Uint8Array(
        legacyCompanion.splitVertexData.buffer,
        legacyCompanion.splitVertexData.byteOffset,
        legacyCompanion.splitVertexData.byteLength,
      );
      expect(Buffer.compare(a, b)).toBe(0);
      expect(direct.vertexStreams).toEqual(legacyCompanion.vertexStreams);
    };

    // 1. Canonical-16 interleaved Float32Array (including out-of-range alpha, -0, extra UV1/UV2).
    const n1 = 64;
    const canon16 = new Float32Array(n1 * 16);
    const uv1 = new Float32Array(n1 * 2);
    const uv2 = new Float32Array(n1 * 2);
    for (let i = 0; i < n1; i++) {
      const o = i * 16;
      canon16[o] = i * 0.5 - 10;
      canon16[o + 1] = i === 0 ? -0 : Math.sin(i);
      canon16[o + 2] = Math.cos(i);
      canon16[o + 3] = 0;
      canon16[o + 4] = 1;
      canon16[o + 5] = 0;
      canon16[o + 6] = i / n1;
      canon16[o + 7] = 1 - i / n1;
      canon16[o + 8] = 999;
      canon16[o + 9] = -777;
      canon16[o + 10] = 0.125;
      canon16[o + 11] = -1;
      canon16[o + 12] = (i % 10) / 9;
      canon16[o + 13] = ((i * 3) % 10) / 9;
      canon16[o + 14] = ((i * 7) % 10) / 9;
      canon16[o + 15] = i % 5 === 0 ? -0.25 : i % 5 === 1 ? 1.5 : (i % 5) * 0.25;
      uv1[i * 2] = i * 0.125;
      uv1[i * 2 + 1] = -i * 0.25;
      uv2[i * 2] = 0.5;
      uv2[i * 2 + 1] = 0.75;
    }
    const canonWins: Record<string, KernelMeshAttributeWindowLike> = {
      position: { data: canon16, offset: 0, stride: 16, components: 3, count: n1 },
      normal: { data: canon16, offset: 3, stride: 16, components: 3, count: n1 },
      uv: { data: canon16, offset: 6, stride: 16, components: 2, count: n1 },
      tangent: { data: canon16, offset: 8, stride: 16, components: 4, count: n1 },
      color: { data: canon16, offset: 12, stride: 16, components: 4, count: n1 },
      uv1: { data: uv1, offset: 0, stride: 2, components: 2, count: n1 },
      uv2: { data: uv2, offset: 0, stride: 2, components: 2, count: n1 },
    };
    compareExact(
      { kind: 'mesh', vertices: canon16, attributes: {}, submeshes: [], materialSlots: [] },
      (k) => canonWins[k],
    );

    // 2. Tight static-streams + sRGB Uint8Array color across all 256 byte values.
    const n2 = 256;
    const pos = new Float32Array(n2 * 3);
    const norm = new Float32Array(n2 * 3);
    const uv = new Float32Array(n2 * 2);
    const u8Color = new Uint8Array(n2 * 4);
    for (let i = 0; i < n2; i++) {
      pos[i * 3] = i;
      pos[i * 3 + 1] = -i * 0.5;
      pos[i * 3 + 2] = 2;
      norm[i * 3 + 1] = 1;
      uv[i * 2] = i / 255;
      uv[i * 2 + 1] = 1 - i / 255;
      u8Color[i * 4] = i;
      u8Color[i * 4 + 1] = 255 - i;
      u8Color[i * 4 + 2] = (i * 13) & 255;
      u8Color[i * 4 + 3] = i;
    }
    const streamWins: Record<string, KernelMeshAttributeWindowLike> = {
      position: { data: pos, offset: 0, stride: 3, components: 3, count: n2 },
      normal: { data: norm, offset: 0, stride: 3, components: 3, count: n2 },
      uv: { data: uv, offset: 0, stride: 2, components: 2, count: n2 },
      color: { data: u8Color, offset: 0, stride: 4, components: 4, count: n2 },
    };
    compareExact(
      {
        kind: 'mesh',
        attributeStorage: 'static-streams',
        vertices: new Float32Array(0),
        attributes: {},
        submeshes: [],
        materialSlots: [],
      } as unknown as Parameters<typeof packKernelMeshFromAttributeWindows>[0],
      (k) => streamWins[k],
    );

    // 3. Uint16Array 3-component color and Uint8ClampedArray 4-component color with missing normal/uv.
    const u16Color = Uint16Array.of(0, 32768, 65535, 16384, 49152, 1000);
    const minimalWins: Record<string, KernelMeshAttributeWindowLike> = {
      position: {
        data: Float32Array.of(1, 2, 3, 4, 5, 6),
        offset: 0,
        stride: 3,
        components: 3,
        count: 2,
      },
      color: { data: u16Color, offset: 0, stride: 3, components: 3, count: 2 },
    };
    compareExact(
      {
        kind: 'mesh',
        vertices: new Float32Array(0),
        attributes: {},
        submeshes: [],
        materialSlots: [],
      },
      (k) => minimalWins[k],
    );

    const u8ClampedColor = new Uint8ClampedArray([0, 64, 128, 255, 255, 192, 32, 128]);
    const clampedWins: Record<string, KernelMeshAttributeWindowLike> = {
      position: minimalWins.position as KernelMeshAttributeWindowLike,
      color: { data: u8ClampedColor, offset: 0, stride: 4, components: 4, count: 2 },
    };
    compareExact(
      {
        kind: 'mesh',
        vertices: new Float32Array(0),
        attributes: {},
        submeshes: [],
        materialSlots: [],
      },
      (k) => clampedWins[k],
    );
  });

  it('guards tangentFrame meshes, rejects indexed strips and truncated windows, and falls back to white when color is missing', () => {
    const n = 4;
    const canon16 = new Float32Array(n * 16);
    for (let i = 0; i < n; i++) {
      const o = i * 16;
      canon16[o] = i;
      canon16[o + 1] = i + 1;
      canon16[o + 2] = i + 2;
      canon16[o + 3] = 0;
      canon16[o + 4] = 0;
      canon16[o + 5] = 1;
      canon16[o + 6] = 0.25 * i;
      canon16[o + 7] = 0.5;
      canon16[o + 12] = 0.2;
      canon16[o + 13] = 0.4;
      canon16[o + 14] = 0.6;
      canon16[o + 15] = 0.8;
    }
    const baseWins: Record<string, KernelMeshAttributeWindowLike> = {
      position: { data: canon16, offset: 0, stride: 16, components: 3, count: n },
      normal: { data: canon16, offset: 3, stride: 16, components: 3, count: n },
      uv: { data: canon16, offset: 6, stride: 16, components: 2, count: n },
      color: { data: canon16, offset: 12, stride: 16, components: 4, count: n },
    };
    const baseMesh = {
      kind: 'mesh' as const,
      vertices: canon16,
      attributes: {},
      submeshes: [],
      materialSlots: [],
    };

    // 1. Explicit tangentFrame guard: NEVER overwrite tangentFrame normals with (0,1,0).
    const tfData = new Uint32Array(n).fill(0x12345678);
    expect(
      packLegacyVcSplitDirect(
        {
          ...baseMesh,
          attributes: { tangentFrame: { offset: 0, stride: 4, components: 1 } } as never,
        },
        (k) => (k === 'normal' ? undefined : baseWins[k]),
      ),
    ).toBeUndefined();
    expect(
      packLegacyVcSplitDirect(baseMesh, (k) =>
        k === 'normal'
          ? undefined
          : k === 'tangentFrame'
            ? { data: tfData, offset: 0, stride: 1, components: 1, count: n }
            : baseWins[k],
      ),
    ).toBeUndefined();

    // 2. Indexed strip topologies fall back cleanly to legacy strip deindexing.
    for (const topology of ['triangle-strip', 'line-strip'] as const) {
      expect(
        packLegacyVcSplitDirect(
          {
            ...baseMesh,
            indices: Uint16Array.of(0, 1, 2, 3),
            submeshes: [
              { indexOffset: 0, indexCount: 4, vertexCount: 4, materialSlot: 0, topology },
            ],
          },
          (k) => baseWins[k],
        ),
      ).toBeUndefined();
    }

    // 3. Truncated normal, UV, or color windows are rejected on BOTH canonical-16 and general paths.
    for (const key of ['normal', 'uv', 'color'] as const) {
      const orig = baseWins[key] as KernelMeshAttributeWindowLike;
      expect(
        packLegacyVcSplitDirect(baseMesh, (k) =>
          k === key ? { ...orig, count: n - 1 } : baseWins[k],
        ),
      ).toBeUndefined();
      // General path with backing buffer large enough to hide truncation if count were ignored.
      const big = new Float32Array(n * 8);
      expect(
        packLegacyVcSplitDirect({ ...baseMesh, vertices: new Float32Array(0) }, (k) =>
          k === key
            ? {
                data: big,
                offset: 0,
                stride: orig.components,
                components: orig.components,
                count: n - 1,
              }
            : baseWins[k],
        ),
      ).toBeUndefined();
    }

    // 4. Short backing array shorter than offset + (n - 1) * stride + minComponents is rejected.
    expect(
      packLegacyVcSplitDirect({ ...baseMesh, vertices: new Float32Array(0) }, (k) =>
        k === 'normal'
          ? { data: new Float32Array((n - 1) * 3), offset: 0, stride: 3, components: 3, count: n }
          : baseWins[k],
      ),
    ).toBeUndefined();

    // 5. Missing color window (or empty count=0) falls back to UE 5.9 GNullColorVertexBuffer white (1,1,1,4.0).
    for (const missingColor of [
      undefined,
      { data: new Float32Array(0), offset: 0, stride: 4, components: 4, count: 0 },
    ] as const) {
      const direct = packLegacyVcSplitDirect(baseMesh, (k) =>
        k === 'color' ? missingColor : baseWins[k],
      );
      expect(direct).toBeDefined();
      if (!direct) throw new Error('expected white fallback payload');
      expect(direct.vertexCount).toBe(n);
      const ntBase = n * 3;
      for (let v = 0; v < n; v++) {
        const nt = ntBase + v * 7;
        // Real normal (0, 0, 1) preserved, encoded color defaults to opaque white (1, 1, 1, 3 + 1).
        expect(direct.splitVertexData.slice(nt, nt + 7)).toEqual(
          Float32Array.of(0, 0, 1, 1, 1, 1, 4),
        );
      }
    }
  });
});
