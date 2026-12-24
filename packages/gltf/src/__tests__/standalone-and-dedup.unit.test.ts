import type { ImportContext } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { meshIrToMeshAsset, toMaterialAsset } from '../bridge.js';
import { createDracoDecoder } from '../draco-adapter.js';
import { gltfImporter } from '../gltf-importer.js';
import { parseGltf } from '../parse-gltf.js';

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function packBuffer(chunks: readonly ArrayBufferView[]): {
  readonly bin: Uint8Array;
  readonly offsets: readonly { readonly byteOffset: number; readonly byteLength: number }[];
} {
  let cursor = 0;
  const offsets: { byteOffset: number; byteLength: number }[] = [];
  for (const chunk of chunks) {
    cursor = Math.ceil(cursor / 4) * 4;
    offsets.push({ byteOffset: cursor, byteLength: chunk.byteLength });
    cursor += chunk.byteLength;
  }
  const bin = new Uint8Array(cursor);
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i] as ArrayBufferView;
    const { byteOffset } = offsets[i] as { byteOffset: number };
    bin.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength), byteOffset);
  }
  return { bin, offsets };
}

function makeAnimatedNegativeScaleGltf() {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  // Unequal UV axes (u spans [0, 3], v spans [0, 0.5]).
  const uvs = new Float32Array([0, 0, 3, 0, 0, 0.5]);
  const indices = new Uint16Array([0, 1, 2]);
  const times = new Float32Array([0, 1]);
  const translations = new Float32Array([0, 0, 0, 2, 0, 0]);
  const { bin, offsets } = packBuffer([positions, normals, uvs, indices, times, translations]);

  return {
    asset: { version: '2.0' },
    buffers: [
      { uri: `data:application/octet-stream;base64,${toBase64(bin)}`, byteLength: bin.byteLength },
    ],
    bufferViews: offsets.map(({ byteOffset, byteLength }) => ({
      buffer: 0,
      byteOffset,
      byteLength,
    })),
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 3, type: 'VEC2' },
      { bufferView: 3, componentType: 5123, count: 3, type: 'SCALAR' },
      { bufferView: 4, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
      { bufferView: 5, componentType: 5126, count: 2, type: 'VEC3' },
    ],
    meshes: [
      {
        name: 'MirroredQuad',
        primitives: [
          { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 },
        ],
      },
    ],
    materials: [{ name: 'Mat', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.4, 0.2, 1] } }],
    nodes: [{ name: 'MirroredNode', mesh: 0, scale: [-1, 2, 1] }],
    scenes: [{ name: 'Main', nodes: [0] }],
    scene: 0,
    animations: [
      {
        name: 'Slide',
        samplers: [{ input: 4, output: 5, interpolation: 'LINEAR' }],
        channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
      },
    ],
  };
}

describe('standalone glTF conversion, image dedup, and decoder startup recovery', () => {
  it('converts standalone glTF with unequal UV axes, negative scale, and animation clips without registry', async () => {
    const doc = (
      await parseGltf(
        makeAnimatedNegativeScaleGltf(),
        async () => {
          throw new Error('no external files expected');
        },
        'mirrored.gltf',
      )
    ).unwrap();

    const mesh = meshIrToMeshAsset(doc.meshes).unwrap();
    expect(mesh.kind).toBe('mesh');
    expect(Array.from(mesh.attributes.uv as Float32Array)).toEqual([0, 0, 3, 0, 0, 0.5]);
    expect(doc.nodes[0]?.transform.scale).toEqual([-1, 2, 1]);

    const material = toMaterialAsset(doc.materials[0] as NonNullable<(typeof doc.materials)[0]>);
    expect(material.kind).toBe('material');
    expect(material.values?.baseColor).toEqual([0.8, 0.4, 0.2, 1]);

    expect(doc.animationClips).toHaveLength(1);
    expect(doc.animationClips[0]?.duration).toBeCloseTo(1);
    expect(doc.animationClips[0]?.channels[0]?.property).toBe('translation');
    expect(Array.from(doc.animationClips[0]?.channels[0]?.sampler.output ?? [])).toEqual([
      0, 0, 0, 2, 0, 0,
    ]);
  });

  it('rejects missing companion external image instead of silently returning a partial mesh', async () => {
    const json = {
      ...makeAnimatedNegativeScaleGltf(),
      images: [{ uri: 'missing-albedo.png' }],
      textures: [{ source: 0 }],
    };
    const res = await parseGltf(
      json,
      async (uri) => {
        throw new Error(`ENOENT: ${uri}`);
      },
      'missing-image.gltf',
    );
    expect(res.ok).toBe(false);
  });

  it('deduplicates identical image+colorSpace decodes while keeping sRGB and linear interpretations distinct', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const dataUri = `data:image/png;base64,${toBase64(pngBytes)}`;
    const base = makeAnimatedNegativeScaleGltf();
    const docJson = {
      ...base,
      images: [
        { name: 'AlbedoA', uri: dataUri },
        { name: 'AlbedoDup', uri: dataUri },
        { name: 'NormalSameBytes', uri: dataUri },
      ],
      textures: [{ source: 0 }, { source: 1 }, { source: 2 }],
      materials: [
        {
          name: 'MatA',
          pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
          normalTexture: { index: 2 },
        },
        {
          name: 'MatB',
          pbrMetallicRoughness: { baseColorTexture: { index: 1 } },
        },
      ],
    };

    const decodeImage = vi.fn(
      async (_bytes: Uint8Array, _mime: string, settings: Readonly<Record<string, unknown>>) => {
        const colorSpace = settings.colorSpace === 'srgb' ? ('srgb' as const) : ('linear' as const);
        return {
          ok: true as const,
          value: {
            texture: {
              kind: 'texture' as const,
              shape: { viewDimension: '2d' as const, extent: { width: 1, height: 1 } },
              format:
                colorSpace === 'srgb' ? ('rgba8unorm-srgb' as const) : ('rgba8unorm' as const),
              colorSpace,
              data: new Uint8Array([255, 255, 255, 255]),
              mips: { kind: 'none' as const },
            },
            bytes: new Uint8Array([255, 255, 255, 255]),
            mediaType: 'application/x-forgeax-rgba8',
          },
        };
      },
    );

    const ctx: ImportContext = {
      source: 'dedup.gltf',
      readSource: async () => ({
        ok: true,
        value: new TextEncoder().encode(JSON.stringify(docJson)),
      }),
      readSibling: async () => {
        throw new Error('unused');
      },
      decodeImage: decodeImage as ImportContext['decodeImage'],
      importSettings: {},
      subAssets: [
        { guid: '019d0000-0000-7000-8000-000000000201', kind: 'texture', sourceIndex: 0 },
        { guid: '019d0000-0000-7000-8000-000000000202', kind: 'texture', sourceIndex: 1 },
        { guid: '019d0000-0000-7000-8000-000000000203', kind: 'texture', sourceIndex: 2 },
      ],
    };

    const result = await gltfImporter.import(ctx);
    expect(result.ok).toBe(true);
    // 3 texture sub-assets share identical bytes: 2 are sRGB (deduped to 1 decode), 1 is linear (1 decode) => 2 total.
    expect(decodeImage).toHaveBeenCalledTimes(2);
    const textures = result.value.assets.map(
      (a: { payload: { colorSpace: string; format: string } }) => [
        a.payload.colorSpace,
        a.payload.format,
      ],
    );
    expect(textures).toEqual([
      ['srgb', 'rgba8unorm-srgb'],
      ['srgb', 'rgba8unorm-srgb'],
      ['linear', 'rgba8unorm'],
    ]);
  });

  it('recovers Draco decoder after a failed WASM module load without permanently caching rejection', async () => {
    let calls = 0;
    const decoder = createDracoDecoder(async () => {
      calls += 1;
      throw new Error(`load failed #${calls}`);
    });
    await expect(decoder.decode({ source: new Uint8Array([1]), attributes: {} })).rejects.toThrow(
      'load failed #1',
    );
    await expect(decoder.decode({ source: new Uint8Array([1]), attributes: {} })).rejects.toThrow(
      'load failed #2',
    );
    expect(calls).toBe(2);
  });
});
