import type { MeshAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { buildAssetBridgeMeshInput } from '../scene-helpers.js';
import { KernelSkinPaletteManager } from '../skin-palette-manager.js';
import {
  type KernelMeshAttributeWindowLike,
  packKernelMeshFromAttributeWindows,
} from '../vertex-streams.js';

function geometry(weights: KernelMeshAttributeWindowLike['data'], lastJoint = 0, stride = 4) {
  const position = new Float32Array([0, 0, 0, 1, 0, 0]);
  const skinIndex = new Float32Array([0, 0, 0, 0, 7, 0, 0, lastJoint]);
  const mesh = {
    vertices: position,
    attributes: { position, skinIndex, skinWeight: weights },
  } as unknown as MeshAsset;
  const attrs: Record<string, KernelMeshAttributeWindowLike['data']> = {
    position,
    skinIndex,
    skinWeight: weights,
  };
  const packed = packKernelMeshFromAttributeWindows(
    mesh,
    (k) => {
      const data = attrs[k];
      return (
        data && {
          data,
          count: 2,
          components: k === 'position' ? 3 : 4,
          offset: 0,
          stride: k === 'position' ? 3 : k === 'skinWeight' ? stride : 4,
        }
      );
    },
    () => undefined,
  );
  return buildAssetBridgeMeshInput(1, mesh, packed, false, true).meshInput;
}

it('proves canonical one-hot rows across every joint and packs only the active uniform layout', () => {
  for (const weights of [
    new Float32Array([1, 0, 0, 0, 1, 0, 0, 0]),
    new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0]),
    new Uint16Array([65535, 0, 0, 0, 65535, 0, 0, 0]),
  ]) {
    const mesh = geometry(weights);
    expect(mesh.singleJointMax).toBe(7);
    expect(mesh.vertexStrideFloats).toBe(13);
    expect(mesh.vertices.byteLength).toBe(104);
    expect(mesh.vertices[13]).toBe(1);
    expect(new Uint8Array(mesh.vertices.buffer, 100, 4)).toEqual(new Uint8Array([7, 0, 0, 0]));
  }
});
it('cannot acquire a proof from default filling, normalization or discarded small weights', () => {
  for (const row of [
    [0.8, 0, 0, 0],
    [0, 0, 0, 0],
    [1, 1e-10, 0, 0],
    [0, 1, 0, 0],
    [1, 0, -1, 0],
    [0.8, 0.2, 0, 0],
    [1, 0, 0, NaN],
    [1, 0, 0],
  ]) {
    expect(geometry(new Float32Array([1, 0, 0, 0, ...row])).singleJointMax).toBeUndefined();
  }
  for (const j of [-1, 0.5, Infinity, NaN])
    expect(geometry(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0]), j).singleJointMax).toBeUndefined();
});

function uniformBindingFixture() {
  const manager = new KernelSkinPaletteManager();
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const skeleton = { kind: 'skeleton', jointCount: 1, inverseBindMatrices: identity };
  const reg = {
    snapshot: () => ({
      ok: true,
      value: {
        read: <V>() => ({ ok: true, value: skeleton as unknown as V }),
        dispose: () => {},
      },
    }),
  };
  const uploads: (string | undefined)[] = [];
  function bind(dualQuaternion: boolean, joints: ArrayLike<number> = [7]) {
    manager.beginFrame();
    manager.resolveEntityBinding({
      eNum: 1,
      supportsScene4Bgl: false,
      custom: undefined,
      info: { skeleton: 2, joints, affinePoint: false, dualQuaternion },
      reg,
      readJointWorld: (_, out) => out.set(identity),
      allocateSkinRange: () => {
        throw Error('uniform palette needs no slab');
      },
      bindSlabJoints: () => {},
      clearSlabJoints: () => {},
    });
    manager.flushCpuPalettes(
      (_key, matrices, count, encoding) => {
        expect(count).toBe(1);
        expect(matrices).toEqual(identity);
        uploads.push(encoding);
        return 1;
      },
      () => 0,
    );
  }
  return { manager, bind, uploads, reg };
}

it('keeps palette membership independent of later edits to borrowed joint rows', () => {
  const { manager, bind, reg } = uniformBindingFixture();
  const row = new Uint32Array([7]);
  const reuse = (joints: ArrayLike<number>) =>
    manager.tryReuseEntityBinding(1, false, 2, false, false, joints, reg);
  bind(false, row);
  row[0] = 8;
  expect(reuse(row)).toBeUndefined();
  expect(reuse([7])).toBeDefined();
  bind(false, row);
  expect(reuse([7])).toBeUndefined();
  expect(reuse(row)).toBeDefined();
});

it('distinguishes linear bindings from DQS even when DQS falls back to the same matrices', () => {
  const { bind, uploads } = uniformBindingFixture();
  bind(false);
  bind(false);
  bind(true);
  bind(false);
  expect(uploads).toEqual(['linear', undefined, 'linear']);
});

it('preserves inactive joint indices exactly and never narrows out-of-range or blended inputs', () => {
  const one = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0]);
  const packed = geometry(one, 254);
  expect(new Uint8Array(packed.vertices.buffer, 100, 4)).toEqual(new Uint8Array([7, 0, 0, 254]));
  const wide = geometry(one, 256);
  expect(wide.vertices.byteLength).toBe(160);
  expect(wide.vertices[35]).toBe(256);
  const blended = geometry(new Float32Array([1, 0, 0, 0, 0.75, 0.25, 0, 0]));
  expect(blended.vertices.byteLength).toBe(160);
  expect(blended.vertices[37]).toBe(0.25);
});
