import { describe, expect, it, vi } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../contract.js';
import { ok } from '../errors.js';
import type {
  BufferId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import {
  OP_UPDATE_MATERIAL_PARAMS,
  SCENE_DELTA_HEADER_BYTES,
  SceneDeltaWriter,
} from '../scene-delta.js';

function decodeMaterialParamOpIds(deltaBytes: Uint8Array): number[] {
  const dv = new DataView(deltaBytes.buffer, deltaBytes.byteOffset, deltaBytes.byteLength);
  let cursor = SCENE_DELTA_HEADER_BYTES;
  const ids: number[] = [];
  while (cursor + 8 <= deltaBytes.byteLength) {
    const op = dv.getUint32(cursor, true);
    const count = dv.getUint32(cursor + 4, true);
    cursor += 8;
    if (op === OP_UPDATE_MATERIAL_PARAMS) {
      for (let i = 0; i < count; i++) {
        const matId = dv.getUint32(cursor, true);
        const packed = dv.getUint32(cursor + 4, true);
        const byteLen = (packed >>> 16) & 0xffff;
        const aligned = (byteLen + 3) & ~3;
        ids.push(matId);
        cursor += 8 + aligned;
      }
    } else {
      break;
    }
  }
  return ids;
}

function makeFakeKernel(pipelinedAsync: boolean) {
  let nextId = 1;
  const committedDeltas: Uint8Array[] = [];
  const asyncSubmittedDeltas: Uint8Array[] = [];
  const updateMaterialParams = vi.fn(() => ok(undefined));

  const assets = {
    createMesh: () => ok(nextId++ as MeshId),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextId++ as MaterialId),
    updateMaterialParams,
    destroyMaterial: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    updateBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as TextureId),
    updateDynamicTexture: () => ok(undefined),
    destroyDynamicTexture: () => ok(undefined),
    setSkinJoints: () => ok(undefined),
  } as unknown as KernelAssetApi;

  const makeRecorder = () => new FrameRecorder(1, 16, 16);

  const kernel = {
    supportsScene4Bgl: () => true,
    capabilities: { scene4Bgl: true, hdr: true, compute: true, timestamps: false },
    assets,
    beginSceneDelta: () => new SceneDeltaWriter(4096),
    commitSceneDelta: (writer: SceneDeltaWriter) => {
      committedDeltas.push(new Uint8Array(writer.finish()));
      return ok(committedDeltas.length);
    },
    beginFrame: () => ok(makeRecorder()),
    submitFrame: () => ok({ frameId: 1, status: 'ready' as const }),
    cull: () => ok(1),
    ...(pipelinedAsync
      ? {
          preparePipelinedRecorder: () => makeRecorder(),
          submitPipelinedFrameAsync: (
            _rec: unknown,
            opts?: { readonly delta?: SceneDeltaWriter },
          ) => {
            if (opts?.delta !== undefined) {
              asyncSubmittedDeltas.push(new Uint8Array(opts.delta.finish()));
            }
            return ok(asyncSubmittedDeltas.length);
          },
        }
      : {}),
  } as unknown as RenderKernelExecutionTarget;

  return { kernel, updateMaterialParams, committedDeltas, asyncSubmittedDeltas };
}

describe('KernelStandardSceneRenderer material param SceneDelta batching', () => {
  it('coalesces and deduplicates per-frame material param updates into SceneDelta on pipelined async kernels', () => {
    const { kernel, updateMaterialParams, asyncSubmittedDeltas } = makeFakeKernel(true);
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
    }).unwrap();
    const source = renderer.createSceneSource('three-direct').unwrap();

    const matA = renderer
      .ensureMaterial({
        key: 'mat-a',
        baseColor: [1, 1, 1, 1],
        extraParams: new Float32Array([1, 2, 3, 4]),
      })
      .unwrap();
    const matB = renderer
      .ensureMaterial({
        key: 'mat-b',
        baseColor: [0.5, 0.5, 0.5, 1],
        extraParams: new Float32Array([0, 0, 0, 0]),
      })
      .unwrap();
    const matRemoved = renderer
      .ensureMaterial({
        key: 'mat-removed',
        baseColor: [0.2, 0.2, 0.2, 1],
        extraParams: new Float32Array([9, 9, 9, 9]),
      })
      .unwrap();

    // Update matA twice, matB once, and matRemoved before destroying matRemoved.
    expect(renderer.updateMaterialExtraParams('mat-a', new Float32Array([10, 20, 30, 40]))).toBe(
      true,
    );
    expect(renderer.updateMaterialExtraParams('mat-a', new Float32Array([11, 22, 33, 44]))).toBe(
      true,
    );
    expect(renderer.updateMaterialExtraParams('mat-b', new Float32Array([5, 6, 7, 8]))).toBe(true);
    expect(renderer.updateMaterialExtraParams('mat-removed', new Float32Array([1, 1, 1, 1]))).toBe(
      true,
    );
    expect(renderer.removeMaterial('mat-removed')).toBe(true);

    // Zero synchronous C-ABI updateMaterialParams calls on pipelined async native kernels.
    expect(updateMaterialParams).toHaveBeenCalledTimes(0);

    // Deferred partition delta picks up matA (deduplicated) + matB, omitting destroyed matRemoved.
    const staged = source.commitSceneDelta(() => {}, { deferCommit: true }).unwrap();
    expect(staged).toBe(true);

    const frame = renderer.submitExternalSceneFrameAsync({
      width: 16,
      height: 16,
      camera: {
        viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        position: [0, 1, 3],
      },
      lights: [],
      hasTransparent: false,
    });
    expect(frame.ok).toBe(true);
    expect(updateMaterialParams).toHaveBeenCalledTimes(0);
    expect(asyncSubmittedDeltas).toHaveLength(1);
    const updatedIds = decodeMaterialParamOpIds(asyncSubmittedDeltas[0] as Uint8Array);
    expect(updatedIds).toEqual([matA, matB]);
    expect(updatedIds).not.toContain(matRemoved);

    // NaN uniforms must not spuriously dirty on repeated identical updates.
    expect(
      renderer.updateMaterialExtraParams('mat-a', new Float32Array([Number.NaN, 22, 33, 44])),
    ).toBe(true);
    expect(source.commitSceneDelta(() => {}, { deferCommit: true }).unwrap()).toBe(true);
    renderer.flushStagedSceneDelta().unwrap();

    expect(
      renderer.updateMaterialExtraParams('mat-a', new Float32Array([Number.NaN, 22, 33, 44])),
    ).toBe(true);
    expect(source.commitSceneDelta(() => {}, { deferCommit: true }).unwrap()).toBe(false);

    renderer.dispose();
  });

  it('publishes material-only edits through the scene revision when no direct write exists', () => {
    const { kernel, committedDeltas } = makeFakeKernel(false);
    Object.defineProperty(kernel.assets, 'updateMaterialParams', { value: undefined });
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
    }).unwrap();
    const source = renderer.createSceneSource('material-delta').unwrap();
    try {
      const mat = renderer
        .ensureMaterial({
          key: 'only-delta',
          baseColor: [1, 1, 1, 1],
          extraParams: new Float32Array([1, 2, 3, 4]),
        })
        .unwrap();
      const prior = source.sceneRevision;
      expect(renderer.updateMaterialExtraParams('only-delta', Float32Array.of(2, 3, 4, 5))).toBe(
        true,
      );
      expect(renderer.updateMaterialExtraParams('only-delta', Float32Array.of(3, 4, 5, 6))).toBe(
        true,
      );
      source.commitSceneDelta(() => {}).unwrap();
      expect(source.sceneRevision).toBe(prior + 1);
      expect(committedDeltas).toHaveLength(1);
      const bytes = committedDeltas[0];
      if (!bytes) throw new Error('Expected a material delta');
      expect(decodeMaterialParamOpIds(bytes)).toEqual([mat]);
      expect(
        Array.from(new Float32Array(bytes.buffer, bytes.byteOffset + bytes.byteLength - 16, 4)),
      ).toEqual([3, 4, 5, 6]);
    } finally {
      renderer.dispose();
    }
  });

  it('keeps immediate assets.updateMaterialParams on non-pipelined kernels (WebGPU / WasmRenderKernel)', () => {
    const { kernel, updateMaterialParams } = makeFakeKernel(false);
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      hdrFormat: 'rgba16float',
      outputFormat: 'bgra8unorm',
    }).unwrap();

    renderer
      .ensureMaterial({
        key: 'mat-webgpu',
        baseColor: [1, 1, 1, 1],
        extraParams: new Float32Array([1, 2, 3, 4]),
      })
      .unwrap();
    expect(renderer.updateMaterialExtraParams('mat-webgpu', new Float32Array([9, 8, 7, 6]))).toBe(
      true,
    );
    expect(updateMaterialParams).toHaveBeenCalledTimes(1);

    renderer.dispose();
  });
});
