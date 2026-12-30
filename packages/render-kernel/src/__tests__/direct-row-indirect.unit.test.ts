import { DirectRowIndirectDrawPool } from '@forgeax/engine-shader/kernel-frame';
import { expect, it } from 'vitest';
import type { KernelAssetApi } from '../contract.js';
import { ok } from '../errors.js';
import type { KernelGraphRasterEncoder } from '../graph/types.js';
import type { BufferId, MaterialId, MeshId, ShaderProgramId } from '../handles.js';
import { OBJ_FLAG_VISIBLE } from '../scene-delta.js';

it('keeps all visible scene rows when first shader registration grows WASM memory', () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const rows = new Uint32Array(memory.buffer, 0, 3);
  rows.set([11, 12, 13]);
  const uploaded: number[] = [];
  const offsets: number[] = [];
  const pool = new DirectRowIndirectDrawPool({
    registerShaderProgram() {
      memory.grow(1);
      return ok(2 as ShaderProgramId);
    },
    createBuffer: () => ok(1 as BufferId),
    writeBuffer(_id: BufferId, _offset: number, bytes: Uint8Array) {
      uploaded.push(...new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));
      return ok(undefined);
    },
  } as unknown as KernelAssetApi);
  const pass = {
    setBindGroup() {},
    setShaderPipeline() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    drawIndexedIndirect(_buffer: BufferId, offset: number) {
      offsets.push(offset);
    },
  } as unknown as KernelGraphRasterEncoder;
  const meshId = 1 as MeshId;
  const materialId = 1 as MaterialId;
  const shaderProgramId = 1 as ShaderProgramId;
  const bounds = [0, 0, 0] as const;
  const world = new Float32Array(16);
  pool.recordShaderDesc(shaderProgramId, { code: 's_instance_rows[inst]', layoutFamilyId: 1 });
  pool.beginView();
  const encoded = pool.encodeDraws(
    pass,
    {
      queueMin: 0,
      queueMax: 2449,
      layerMask: 1,
      viewUniformOffset: 0,
      viewUniformLength: 0,
      extraBindings: 0,
      passAttachmentId: 1,
      viewProj: world,
    },
    rows,
    (objectId) => ({
      meshId,
      materialId,
      submeshStart: 0,
      queue: 2000,
      layerMask: 1,
      objFlags: objectId === 12 ? 0 : OBJ_FLAG_VISIBLE,
      world,
      offset: 0,
      localBoundsMin: bounds,
      localBoundsMax: bounds,
      skinned: false,
    }),
    new Map([
      [
        meshId,
        {
          meshId,
          indexCount: 36,
          vertexCount: 24,
          skinned: false,
          isUint32Index: false,
          submeshes: [],
          boundsMin: bounds,
          boundsMax: bounds,
        },
      ],
    ]),
    new Map([[materialId, { shaderProgramId, renderStateBits: 0 }]]),
  );
  expect(rows.byteLength).toBe(0);
  expect(encoded).toBe(true);
  expect(offsets).toEqual([0, 20]);
  expect(uploaded).toEqual([36, 1, 0, 0, 0, 36, 1, 0, 0, 2]);
});
