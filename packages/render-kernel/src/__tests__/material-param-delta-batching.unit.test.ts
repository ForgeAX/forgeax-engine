import { describe, expect, it, vi } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../contract.js';
import { kernelErr, ok } from '../errors.js';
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
  OP_REMOVE_OBJECTS,
  OP_SET_TRANSFORMS,
  OP_UPDATE_MATERIAL_PARAMS,
  OP_UPSERT_OBJECTS,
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

  const makeRecorder = () => new FrameRecorder(1, 16);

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

// Exercise the production source, ID allocator, writer and publication queue.
// Only the last receiver rejects. A retry uses a snapshot of the original bytes.
function partitionFixture(pipelined = false) {
  const { kernel, committedDeltas } = makeFakeKernel(pipelined);
  const renderer = KernelStandardSceneRenderer.create(kernel, { headless: true }).unwrap();
  const source = renderer.createSceneSource('rows').unwrap();
  source.ensureMesh({ key: 'mesh', vertices: new Float32Array(36) }).unwrap();
  source.ensureMaterial({ key: 'mat', baseColor: [1, 1, 1, 1] }).unwrap();
  const row = (entityId: number) => ({
    entityId,
    meshKey: 'mesh',
    materialKey: 'mat',
    worldMatrix: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, entityId, 0, 0, 1),
  });
  source.syncIncremental({ upserts: [row(10), row(20)] }).unwrap();
  const a = source.getObjectId(10);
  const b = source.getObjectId(20);
  if (a === undefined || b === undefined) throw new Error('missing admitted rows');
  committedDeltas.length = 0;
  const commit = vi.spyOn(kernel, 'commitSceneDelta');
  const rejection = kernelErr<number>('kernel-budget-exceeded', 'commit', 'admitted', 'retry');
  return { renderer, source, row, a, b, commit, rejection, committedDeltas };
}

function firstOperation(bytes: Uint8Array): number[] {
  const data = new DataView(bytes.buffer, bytes.byteOffset + SCENE_DELTA_HEADER_BYTES);
  return [0, 4, 8].map((offset) => data.getUint32(offset, true));
}

describe('KernelSceneSource retained origin', () => {
  it('keeps static mobility when a property is republished across anchors', () => {
    const { renderer, source, row } = partitionFixture();
    try {
      const objects = source.internalObjects;
      const fixed = { ...row(30), mobility: 'static' as const };
      source.syncIncremental({ preViewTranslation: [-12, 0, 0], upserts: [fixed] }).unwrap();
      expect(objects.staticShadowCasters).toBe(1);
      source
        .syncIncremental({ preViewTranslation: [-20, 0, 0], upserts: [{ ...fixed, layerMask: 1 }] })
        .unwrap();
      expect(objects.staticShadowCasters).toBe(1);
      // The object and anchor both advance four units. The render position
      // stays at ten, but a real move must invalidate the static caster.
      const moved = row(34).worldMatrix;
      source
        .syncIncremental({
          preViewTranslation: [-24, 0, 0],
          upserts: [{ ...fixed, layerMask: 1, worldMatrix: moved }],
        })
        .unwrap();
      expect(objects.staticShadowCasters).toBe(0);
    } finally {
      renderer.dispose();
    }
  });
  it('retains a batched absolute transform and a mirrored render-space edit on later rebases', () => {
    const { renderer, source, row, committedDeltas } = partitionFixture();
    try {
      source.syncIncremental({ preViewTranslation: [-20, 0, 0], upserts: [row(30)] }).unwrap();
      const held = source.internalObjects.rows.get(30);
      if (!held) throw new Error('missing view row');
      const x = () => held.world[held.offset + 12];
      const checkPacket = (expected: number) => {
        const bytes = committedDeltas.at(-1);
        if (!bytes) throw new Error('missing transform packet');
        expect(firstOperation(bytes)).toEqual([OP_SET_TRANSFORMS, 1, held.objectId]);
        // op, count, object ID, then the single column-major world matrix.
        const view = new DataView(bytes.buffer, bytes.byteOffset + SCENE_DELTA_HEADER_BYTES);
        expect(view.getFloat32(12 + 12 * 4, true)).toBe(expected);
      };
      const next = row(32).worldMatrix;
      source
        .syncIncremental({
          preViewTranslation: [-24, 0, 0],
          dirtyTransformEntityIds: [30],
          dirtyTransformMatrices: next,
          dirtyTransformCount: 1,
        })
        .unwrap();
      expect(x()).toBe(8);
      checkPacket(8);
      expect(next[12]).toBe(32);
      source.syncIncremental({ preViewTranslation: [-28, 0, 0] }).unwrap();
      expect(x()).toBe(4);
      checkPacket(4);
      source.mirrorObjectWorld(held.objectId, row(6).worldMatrix);
      source.syncIncremental({ preViewTranslation: [-30, 0, 0] }).unwrap();
      expect(x()).toBe(4);
      checkPacket(4);
      // No origin change this time. A missing ID must not shift the matrix index.
      const batch = Float32Array.of(...row(99).worldMatrix, ...row(35).worldMatrix);
      source
        .syncIncremental({
          preViewTranslation: [-30, 0, 0],
          dirtyTransformEntityIds: [99, 30],
          dirtyTransformMatrices: batch,
          dirtyTransformCount: 2,
        })
        .unwrap();
      checkPacket(5);
      expect(batch[28]).toBe(35);
    } finally {
      renderer.dispose();
    }
  });
});

describe('KernelSceneSource retry order', () => {
  it.each([false, true])('keeps removal IDs across two rejections (reuse=%s)', (reuse) => {
    const { renderer, source, a, b, row, commit, rejection, committedDeltas } = partitionFixture();
    try {
      const revision = source.sceneRevision;
      commit.mockReturnValueOnce(rejection).mockReturnValueOnce(rejection);
      expect(source.syncIncremental({ removedEntityIds: [10] }).ok).toBe(false);
      const next = { removedEntityIds: [10, 20], upserts: reuse ? [row(20)] : [] };
      expect(source.syncIncremental(next).ok).toBe(false);
      expect.soft(source.getObjectId(20)).toBe(b);
      expect.soft(source.getEntityIdForObjectId(b)).toBe(20);
      expect(source.sceneRevision).toBe(revision);
      const accepted = source.syncIncremental(next).unwrap();
      expect(committedDeltas.map(firstOperation)).toEqual([
        [OP_REMOVE_OBJECTS, 1, a],
        [OP_REMOVE_OBJECTS, 1, b],
      ]);
      expect(accepted.removed).toBe(1);
      expect(source.sceneRevision).toBe(revision + 2);
      expect(source.getEntityIdForObjectId(b)).toBeUndefined();
      expect(source.ownedObjectCount).toBe(reuse ? 1 : 0);
      if (reuse) {
        expect(source.getObjectId(20)).toBeGreaterThan(b);
        expect(commit.mock.calls.at(-1)?.[0].sceneRowOps).toEqual([
          OP_REMOVE_OBJECTS,
          b,
          OP_UPSERT_OBJECTS,
          source.getObjectId(20),
        ]);
      }
      source.syncIncremental({}).unwrap();
      expect(committedDeltas).toHaveLength(2);
    } finally {
      renderer.dispose();
    }
  });

  it('leaves rows intact if flushing another partition fails before the writer runs', () => {
    const { renderer, source, b, row, commit, rejection, committedDeltas } = partitionFixture(true);
    try {
      const other = renderer.createSceneSource('other').unwrap();
      other
        .commitSceneDelta((w) => w.setClusterData(Uint32Array.of(1)), { deferCommit: true })
        .unwrap();
      expect(commit).not.toHaveBeenCalled();
      commit.mockReturnValueOnce(rejection);
      const change = { removedEntityIds: [20], upserts: [row(30)] };
      expect(source.syncIncremental(change).ok).toBe(false);
      expect(source.getObjectId(20)).toBe(b);
      expect(source.getObjectId(30)).toBeUndefined();
      source.syncIncremental(change).unwrap();
      expect(committedDeltas).toHaveLength(2);
      expect(committedDeltas.map(firstOperation)[1]).toEqual([OP_REMOVE_OBJECTS, 1, b]);
      expect(source.getObjectId(30)).toBe(b + 1);
    } finally {
      renderer.dispose();
    }
  });
});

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
