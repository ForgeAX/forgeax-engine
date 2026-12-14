// biome-ignore-all lint/style/noNonNullAssertion: fixture indices are in range by construction; a missing value must fail the test.
import { copyMeshAttribute } from '@forgeax/engine-geometry';
import { skinVertexPosition } from '@forgeax/engine-geometry/skinning';
import type { ImportContext, ImportedAsset, ImportSubAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { importedMesh } from '../../../import/src/__tests__/fixtures/runtime-import';
import { gltfImporter } from '../gltf-importer.js';
import type { GltfDoc } from '../parse-gltf.js';
import { pruneGltfSkinJoints } from '../prune-skin-joints.js';

const JOINTS = 220;
const VERTICES = 256;
const WEIGHTED = Array.from({ length: 50 }, (_, k) => k * 4 + 3);

function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Column-major affine matrix with random rotation-like linear part and translation. */
function randomAffine(next: () => number, out: Float32Array, o: number): void {
  for (let i = 0; i < 12; i++) out[o + i] = next() * 2 - 1;
  out[o + 3] = 0;
  out[o + 7] = 0;
  out[o + 11] = 0;
  out[o + 12] = next() * 4 - 2;
  out[o + 13] = next() * 4 - 2;
  out[o + 14] = next() * 4 - 2;
  out[o + 15] = 1;
}

function multiply(
  a: Float32Array,
  ao: number,
  b: Float32Array,
  bo: number,
  out: Float32Array,
  oo: number,
) {
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let sum = 0;
      for (let k = 0; k < 4; k++)
        sum += (a[ao + k * 4 + r] as number) * (b[bo + c * 4 + k] as number);
      out[oo + c * 4 + r] = sum;
    }
}

/** A 220-joint chain; one mesh weights 50 joints, and its zero-weight lanes name others. */
function characterGltf() {
  const next = random(11);
  const positions = new Float32Array(VERTICES * 3).map(() => next() * 2 - 1);
  const joints = new Uint16Array(VERTICES * 4);
  const weights = new Float32Array(VERTICES * 4);
  for (let v = 0; v < VERTICES; v++) {
    const a = WEIGHTED[Math.floor(next() * 50)]!;
    const b = WEIGHTED[Math.floor(next() * 50)]!;
    const w = 0.2 + 0.6 * next();
    joints.set([a, b, (v * 4) % JOINTS, 1], v * 4);
    weights.set([w, 1 - w, 0, 0], v * 4);
  }
  const ibm = new Float32Array(JOINTS * 16);
  for (let j = 0; j < JOINTS; j++) randomAffine(next, ibm, j * 16);
  const chunks = [positions, joints, weights, ibm];
  const offsets: number[] = [];
  let length = 0;
  for (const chunk of chunks) {
    offsets.push(length);
    length += chunk.byteLength;
  }
  const binary = new Uint8Array(length);
  for (const [i, chunk] of chunks.entries()) binary.set(new Uint8Array(chunk.buffer), offsets[i]!);
  const json = {
    asset: { version: '2.0' },
    buffers: [
      {
        byteLength: length,
        uri: `data:application/octet-stream;base64,${Buffer.from(binary).toString('base64')}`,
      },
    ],
    bufferViews: chunks.map((chunk, i) => ({
      buffer: 0,
      byteOffset: offsets[i],
      byteLength: chunk.byteLength,
    })),
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: VERTICES,
        type: 'VEC3',
        min: [-1, -1, -1],
        max: [1, 1, 1],
      },
      { bufferView: 1, componentType: 5123, count: VERTICES, type: 'VEC4' },
      { bufferView: 2, componentType: 5126, count: VERTICES, type: 'VEC4' },
      { bufferView: 3, componentType: 5126, count: JOINTS, type: 'MAT4' },
    ],
    meshes: [{ primitives: [{ mode: 0, attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] }],
    nodes: [
      { name: 'root', children: [1, 2] },
      { name: 'body', mesh: 0, skin: 0 },
      ...Array.from({ length: JOINTS }, (_, j) => ({
        name: `j${j}`,
        translation: [0, 0.1, 0],
        ...(j + 1 < JOINTS ? { children: [3 + j] } : {}),
      })),
    ],
    scenes: [{ nodes: [0] }],
    scene: 0,
    skins: [{ joints: Array.from({ length: JOINTS }, (_, j) => 2 + j), inverseBindMatrices: 3 }],
  };
  return { json, positions, joints, weights, ibm };
}

function context(bytes: Uint8Array, subAssets: readonly ImportSubAsset[]): ImportContext {
  return {
    source: 'character.gltf',
    readSource: async () => ({ ok: true, value: bytes }),
    readSibling: async () => {
      throw new Error('no sibling reads expected');
    },
    decodeImage: async () => {
      throw new Error('no images expected');
    },
    subAssets,
    importSettings: {},
  } as ImportContext;
}

describe('glTF skin joint pruning (scope G)', () => {
  it('keeps the 50 weighted joints of 220 and skins every vertex as the unpruned skin', async () => {
    const source = characterGltf();
    const SKELETON = '019e2cc6-0c86-79da-aa76-b0984c86e001';
    const MESH = '019e2cc6-0c86-79da-aa76-b0984c86e002';
    const imported = await gltfImporter.import(
      context(new TextEncoder().encode(JSON.stringify(source.json)), [
        { guid: SKELETON, kind: 'skeleton', sourceIndex: 0 },
        { guid: MESH, kind: 'mesh', sourceIndex: 0 },
      ]),
    );
    if (!imported.ok) throw new Error(JSON.stringify(imported.error));
    const assets: readonly ImportedAsset[] = imported.value.assets;
    const skeleton = assets.find((asset) => asset.guid === SKELETON)?.payload;
    if (skeleton?.kind !== 'skeleton') throw new Error('missing skeleton');
    expect(skeleton.jointCount).toBe(50);
    expect(skeleton.inverseBindMatrices.length).toBe(50 * 16);
    // Kept joints keep their order: each inverse bind row is the original joint's.
    const kept = Array.from({ length: 50 }, (_, k) =>
      Array.from({ length: JOINTS }, (_, j) => j).find((j) =>
        source.ibm
          .subarray(j * 16, j * 16 + 16)
          .every((value, i) => value === skeleton.inverseBindMatrices[k * 16 + i]),
      ),
    ) as number[];
    expect(kept).toEqual(WEIGHTED);

    const mesh = importedMesh(assets.find((asset) => asset.guid === MESH)!);
    const positions = copyMeshAttribute(mesh, 'position')!;
    const joints = copyMeshAttribute(mesh, 'skinIndex')!;
    const weights = copyMeshAttribute(mesh, 'skinWeight')!;
    expect([...positions]).toEqual([...source.positions]);
    expect(Math.max(...joints)).toBeLessThan(50);

    // The same joint world matrices drive both palettes.
    const next = random(23);
    const world = new Float32Array(JOINTS * 16);
    for (let j = 0; j < JOINTS; j++) randomAffine(next, world, j * 16);
    const full = new Float32Array(JOINTS * 16);
    for (let j = 0; j < JOINTS; j++) multiply(world, j * 16, source.ibm, j * 16, full, j * 16);
    const pruned = new Float32Array(50 * 16);
    for (let k = 0; k < 50; k++)
      multiply(world, kept[k]! * 16, skeleton.inverseBindMatrices, k * 16, pruned, k * 16);
    const before = new Float64Array(3);
    const after = new Float64Array(3);
    for (let v = 0; v < VERTICES; v++) {
      expect(skinVertexPosition(before, positions, source.joints, weights, full, v)).toBe(true);
      expect(skinVertexPosition(after, positions, joints, weights, pruned, v)).toBe(true);
      expect([...after]).toEqual([...before]);
    }
  });

  it('leaves a skin whose mesh is also bound to another skin as authored', () => {
    const primitive = {
      positions: new Float32Array(3),
      joints0: new Uint16Array([1, 0, 0, 0]),
      weights0: new Float32Array([1, 0, 0, 0]),
      materialIndex: null,
      meshIndex: 0,
    };
    const skeleton = {
      jointCount: 3,
      inverseBindMatrices: new Float32Array(48),
      jointPaths: ['a', 'b', 'c'],
    };
    const node = (skinIndex: number) => ({
      transform: {} as never,
      meshIndex: 0,
      skinIndex,
      children: [],
      camera: null,
    });
    const doc = {
      meshes: [primitive],
      nodes: [node(0), node(1)],
      skeletons: [skeleton, skeleton],
    } as unknown as GltfDoc;
    expect(pruneGltfSkinJoints(doc)).toBe(doc);
    const alone = { ...doc, nodes: [node(0)] } as unknown as GltfDoc;
    const result = pruneGltfSkinJoints(alone);
    expect(result.skeletons[0]?.jointPaths).toEqual(['b']);
    expect(result.skeletons[1]).toBe(skeleton);
    expect([...(result.meshes[0]?.joints0 ?? [])]).toEqual([0, 0, 0, 0]);
  });
});
