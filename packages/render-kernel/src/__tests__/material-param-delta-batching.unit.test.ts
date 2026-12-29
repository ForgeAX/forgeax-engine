import { describe, expect, it, vi } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import type {
  FrameSubmitReceipt,
  KernelAssetApi,
  RenderKernelExecutionTarget,
} from '../contract.js';
import { kernelErr, ok } from '../errors.js';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import type {
  BufferId,
  MaterialId,
  MeshId,
  RenderObjectId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import { KernelRowIdAllocator, SpatialInstancePartitioner } from '../host-bridge/scene-helpers.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import { csmShadowPlugin } from '../plugins/csm-shadow.js';
import { vsmPlugin } from '../plugins/vsm.js';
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
  return createPartitionFixture(pipelined, { headless: true });
}

function createPartitionFixture(
  pipelined: boolean,
  options: Parameters<typeof KernelStandardSceneRenderer.create>[1],
  withCsm = false,
  withVsm = false,
) {
  const { kernel, committedDeltas } = makeFakeKernel(pipelined);
  const renderer = KernelStandardSceneRenderer.create(kernel, options).unwrap();
  if (withCsm) {
    mountRenderPluginsSync(
      renderer.slots,
      withVsm ? [csmShadowPlugin, vsmPlugin] : [csmShadowPlugin],
    );
  }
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

describe('Standard skin palette uploads', () => {
  it('owns the input and publishes only active joints across shrink, reuse and growth', () => {
    const { kernel } = makeFakeKernel(true);
    const upload = vi.fn((_offset: number, _joints: Float32Array) => ok(undefined));
    const renderer = KernelStandardSceneRenderer.create(
      { ...kernel, assets: { ...kernel.assets, setSkinJoints: upload } },
      { headless: true },
    ).unwrap();
    const original = Float32Array.from({ length: 32 }, (_, i) => i + 1);
    const first = renderer.setSkinPalette('actor', original);
    const snapshot = original.slice();
    original.fill(0);
    expect(upload.mock.lastCall).toEqual([first - 1, snapshot]);

    const larger = Float32Array.from({ length: 48 }, (_, i) => i + 100);
    expect(renderer.setSkinPalette('actor', larger, 1)).toBe(first);
    expect(upload.mock.lastCall).toEqual([first - 1, larger.slice(0, 16)]);
    expect(renderer.setSkinPalette('actor', larger, 0)).toBe(0);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(renderer.setSkinPalette('actor', larger, 2)).toBe(first);
    expect(upload.mock.lastCall).toEqual([first - 1, larger.slice(0, 32)]);
    const grown = renderer.setSkinPalette('actor', larger, 3);
    expect(grown).toBeGreaterThan(first);
    expect(upload.mock.lastCall).toEqual([grown - 1, larger]);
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

function shadowProbe(
  renderer: KernelStandardSceneRenderer,
  id: Float32Array,
  hasSkin = false,
  split = true,
) {
  // Inspect pass planning before encoding the draw stream.
  type Passes = KernelStandardSceneRenderer['passes'];
  const host = renderer as unknown as {
    finishPreparedFrame: KernelStandardSceneRenderer['finishPreparedFrame'];
    discardPreparedFrame: KernelStandardSceneRenderer['discardPreparedFrame'];
    passes: { resolveShadowFrameSetup: Passes['resolveShadowFrameSetup'] };
    objects: KernelStandardSceneRenderer['objects'];
  };
  const { passes, objects } = host;
  const finish = (status: FrameSubmitReceipt['status']) =>
    host.finishPreparedFrame(0, ok({ frameId: 1, status } as FrameSubmitReceipt), 0);
  const frame = (extra?: {
    readonly skipShadowRender?: boolean;
    readonly customShadowDraws?: readonly unknown[];
  }) =>
    passes
      .resolveShadowFrameSetup(
        {
          width: 16,
          height: 16,
          camera: {
            view: id,
            proj: id,
            viewProj: id,
            position: [0, 0, 0],
            near: 0.1,
            far: 200,
            fov: Math.PI / 3,
            aspect: 16 / 9,
          },
          lights: [
            {
              kind: 'directional',
              direction: [0, -1, 0],
              color: [1, 1, 1],
              intensity: 1,
              castShadow: true,
              staticShadowCache: split,
              cascadeCount: 3,
              shadowDistance: 120,
            },
          ],
          ...(extra?.skipShadowRender ? { skipShadowRender: true } : {}),
          ...(extra?.customShadowDraws
            ? { customShadowDraws: extra.customShadowDraws as never }
            : {}),
        },
        hasSkin,
      )
      .unwrap();
  return { frame, finish, objects, host };
}

function applyPartitionShadowEdit(
  action: string,
  renderer: KernelStandardSceneRenderer,
  source: ReturnType<typeof createPartitionFixture>['source'],
  extra: ReturnType<typeof createPartitionFixture>['source'],
  item: ReturnType<ReturnType<typeof createPartitionFixture>['row']> & {
    readonly mobility: 'static';
    readonly castShadow: true;
  },
  row: ReturnType<typeof createPartitionFixture>['row'],
): void {
  if (action === 'skin') {
    renderer.setSkinPalette('p', row(1).worldMatrix, 1);
    return;
  }
  if (action === 'slab') {
    source
      .commitSceneDelta((w) => w.slabSetLocalTrs(Uint32Array.of(1), new Float32Array(12)))
      .unwrap();
    return;
  }
  if (action === 'direct-set-skin-joints') {
    source.commitSceneDelta((w) => w.setSkinJoints(0, row(1).worldMatrix, 1)).unwrap();
    return;
  }
  if (action === 'alpha') {
    extra.syncIncremental({ upserts: [{ ...item, tint: [1, 1, 1, 0] }] }).unwrap();
    return;
  }
  if (action === 'move' || action === 'dynamic') {
    const fixed = action === 'move';
    (fixed ? extra : source)
      .syncIncremental({
        dirtyTransformEntityIds: [fixed ? 42 : 7],
        dirtyTransformMatrices: row(1).worldMatrix,
        dirtyTransformCount: 1,
      })
      .unwrap();
    return;
  }
  if (action !== 'dispose') extra.syncIncremental({ removedEntityIds: [42] }).unwrap();
  if (action === 'dispose' || action === 'remove-dispose') extra.dispose();
}

function settlePartitionShadowAction(
  action: string,
  renderer: KernelStandardSceneRenderer,
  host: ReturnType<typeof shadowProbe>['host'],
  finish: ReturnType<typeof shadowProbe>['finish'],
): boolean {
  if (action === 'discard') host.discardPreparedFrame(0);
  else if (action === 'abort') renderer.abortFrameBatch();
  else if (action === 'pending-batch') {
    finish('pending-pipelines');
    renderer.endFrameBatch().unwrap();
  } else {
    finish(action === 'failed' || action === 'pending-pipelines' ? action : 'ready');
  }
  return ['discard', 'abort', 'failed', 'pending-pipelines', 'pending-batch'].includes(action);
}

describe('Partitioned directional shadow cache', () => {
  it.each([
    'alpha',
    'move',
    'remove',
    'dispose',
    'remove-dispose',
    'dynamic',
    'skin',
    'slab',
    'direct-set-skin-joints',
    'failed',
    'pending-pipelines',
    'discard',
    'abort',
    'pending-batch',
    'ready',
  ])('consumes caster bounds exactly once across partitions without VSM plugin on %s', (action) => {
    const { renderer, source, row } = createPartitionFixture(
      false,
      { headless: true, staticShadowBudgetBytes: 96 * 1024 * 1024 },
      true,
      false,
    );
    try {
      const extra = renderer.createSceneSource('masked').unwrap();
      extra.ensureMesh({ key: 'mesh', vertices: new Float32Array(36) }).unwrap();
      extra.ensureMaterial({ key: 'mat', baseColor: [1, 1, 1, 1], alphaMode: 'mask' }).unwrap();
      const item = { ...row(0), entityId: 42, mobility: 'static' as const, castShadow: true };
      source
        .syncIncremental({
          upserts: [item, { ...row(0), entityId: 7, mobility: 'dynamic', castShadow: true }],
        })
        .unwrap();
      extra.syncIncremental({ upserts: [{ ...item, tint: [1, 1, 1, 1] }] }).unwrap();
      const hasSkin = action === 'skin' || action === 'slab' || action === 'direct-set-skin-joints';
      const id = row(0).worldMatrix;
      if (hasSkin) {
        const skin = renderer.createSceneSource('skin').unwrap();
        const skinSlot = renderer.setSkinPalette('p', id, 1);
        skin.ensureMesh({ key: 'mesh', vertices: new Float32Array(36), skinned: true }).unwrap();
        skin.ensureMaterial({ key: 'mat', baseColor: [1, 1, 1, 1] }).unwrap();
        skin.syncIncremental({ upserts: [{ ...row(0), castShadow: true, skinSlot }] }).unwrap();
      }
      const { frame, finish, objects, host } = shadowProbe(renderer, id, hasSkin);
      expect(frame().shadowStaticDirtySlotMask).toBe(7);
      finish('ready');
      expect(frame().shadowDirtySlotMask).toBe(0);
      finish('ready');
      if (action === 'abort' || action === 'pending-batch') renderer.beginFrameBatch();
      objects.dynamicShadowChanges.recordBox(500, 500, 500, 501, 501, 501);
      applyPartitionShadowEdit(action, renderer, source, extra, item, row);
      const updated = frame();
      expect(updated.shadowStaticDirtySlotMask).toBe(action === 'dynamic' || hasSkin ? 0 : 7);
      expect(updated.shadowDirtySlotMask).toBe(7);
      const replay = settlePartitionShadowAction(action, renderer, host, finish);
      const next = frame();
      expect(next.shadowStaticDirtySlotMask).toBe(replay ? 7 : 0);
      expect(next.shadowDirtySlotMask).toBe(replay ? 7 : 0);
    } finally {
      renderer.dispose();
    }
  });

  it('folds partition bounds identically when VSM plugin is also mounted', () => {
    const { renderer, source, row } = createPartitionFixture(
      false,
      { headless: true, staticShadowBudgetBytes: 96 * 1024 * 1024 },
      true,
      true,
    );
    try {
      const extra = renderer.createSceneSource('extra').unwrap();
      extra.ensureMesh({ key: 'mesh', vertices: new Float32Array(36) }).unwrap();
      extra.ensureMaterial({ key: 'mat', baseColor: [1, 1, 1, 1] }).unwrap();
      source
        .syncIncremental({
          upserts: [
            { ...row(0), entityId: 1, mobility: 'static', castShadow: true },
            { ...row(0), entityId: 7, mobility: 'dynamic', castShadow: true },
          ],
        })
        .unwrap();
      extra
        .syncIncremental({
          upserts: [{ ...row(0), entityId: 42, mobility: 'static', castShadow: true }],
        })
        .unwrap();
      const { frame, finish } = shadowProbe(renderer, row(0).worldMatrix);
      expect(frame().shadowStaticDirtySlotMask).toBe(7);
      finish('ready');
      expect(frame().shadowDirtySlotMask).toBe(0);
      finish('ready');
      extra.dispose();
      expect(frame().shadowStaticDirtySlotMask).toBe(7);
      finish('ready');
      expect(frame().shadowDirtySlotMask).toBe(0);
    } finally {
      renderer.dispose();
    }
  });

  it('invalidates cached shadows when customShadowDraws exits', () => {
    const { renderer, source, row } = createPartitionFixture(
      false,
      { headless: true, staticShadowBudgetBytes: 96 * 1024 * 1024 },
      true,
      false,
    );
    try {
      source
        .syncIncremental({
          upserts: [
            { ...row(0), entityId: 1, mobility: 'static', castShadow: true },
            { ...row(0), entityId: 2, mobility: 'dynamic', castShadow: true },
          ],
        })
        .unwrap();
      const { frame, finish } = shadowProbe(renderer, row(0).worldMatrix);
      // Warm cache
      expect(frame().shadowDirtySlotMask).toBe(7);
      finish('ready');
      expect(frame().shadowDirtySlotMask).toBe(0);
      finish('ready');
      // Custom shadow draws enter -> full rebuild
      const withCustom = frame({ customShadowDraws: [{}] });
      expect(withCustom.shadowDirtySlotMask).toBe(7);
      finish('ready');
      // Custom shadow draws exit -> must rebuild once to clear stale custom shadow pixels
      const afterExit = frame();
      expect(afterExit.shadowDirtySlotMask).toBe(7);
      finish('ready');
      // Subsequent quiet frame -> cache hit
      expect(frame().shadowDirtySlotMask).toBe(0);
    } finally {
      renderer.dispose();
    }
  });

  it.each([
    [1, 0],
    [5, 0],
    [1, 96 * 1024 * 1024],
    [5, 96 * 1024 * 1024],
  ])('retains static and dynamic edits across %i frozen skipShadowRender frames (budget=%i)', (freezeFrames, staticShadowBudgetBytes) => {
    const { renderer, source, row } = createPartitionFixture(
      false,
      { headless: true, staticShadowBudgetBytes },
      true,
      false,
    );
    try {
      source
        .syncIncremental({
          upserts: [
            { ...row(0), entityId: 1, mobility: 'static', castShadow: true },
            { ...row(0), entityId: 3, mobility: 'static', castShadow: true },
            { ...row(5000), entityId: 2, mobility: 'dynamic', castShadow: true },
          ],
        })
        .unwrap();
      const { frame, finish } = shadowProbe(
        renderer,
        row(0).worldMatrix,
        false,
        staticShadowBudgetBytes > 0,
      );
      expect(frame().shadowDirtySlotMask).toBe(7);
      finish('ready');
      expect(frame().shadowDirtySlotMask).toBe(0);
      finish('ready');

      // Mutate static caster 1 near camera on frozen frame 1 (static caster 3 remains static),
      // then keep frozen for N frames.
      source
        .syncIncremental({
          dirtyTransformEntityIds: [1],
          dirtyTransformMatrices: row(0.5).worldMatrix,
          dirtyTransformCount: 1,
        })
        .unwrap();
      for (let i = 0; i < freezeFrames; i++) {
        const frozen = frame({ skipShadowRender: true });
        expect(frozen.renderShadowPass).toBe(false);
        expect(frozen.shadowDirtySlotMask).toBe(0);
        finish('ready');
      }

      // On the unfreeze frame, also move a distant dynamic caster so local bounds are non-empty;
      // the frozen static edit MUST NOT have been lost by premature tracker reset.
      source
        .syncIncremental({
          dirtyTransformEntityIds: [2],
          dirtyTransformMatrices: row(5001).worldMatrix,
          dirtyTransformCount: 1,
        })
        .unwrap();
      const resumed = frame();
      expect(resumed.shadowDirtySlotMask).toBe(7);
      expect(resumed.shadowStaticDirtySlotMask).toBe(staticShadowBudgetBytes > 0 ? 7 : 0);
      finish('ready');
      // Next quiet frame must be clean (trackers were cleared on resume).
      const quiet = frame();
      expect(quiet.shadowDirtySlotMask).toBe(0);
      expect(quiet.shadowStaticDirtySlotMask).toBe(0);
    } finally {
      renderer.dispose();
    }
  });
});

const FAR_INSTANCE_ACTIONS = new Set([
  'exit',
  'outside',
  'without-bounds',
  'unknown-to-known',
  'known-to-unknown',
]);

function applyInstanceBatchShadowAction(
  action: string,
  local: ReturnType<typeof createPartitionFixture>['source'],
  entityId: number,
  objectId: RenderObjectId,
  instance: ReturnType<ReturnType<typeof createPartitionFixture>['row']> & {
    readonly mobility: 'static' | 'dynamic';
    readonly castShadow: boolean;
  },
  row: ReturnType<typeof createPartitionFixture>['row'],
  write: (x: number, raw: boolean) => void,
  raw: boolean,
): void {
  if (action === 'clear') {
    local.commitSceneDelta((w) => w.setInstances({ objectId, instanceCount: 0 })).unwrap();
  } else if (action === 'remove') {
    local.syncIncremental({ removedEntityIds: [entityId] }).unwrap();
  } else if (action === 'demote') {
    local.syncIncremental({ upserts: [{ ...instance, mobility: 'dynamic' }] }).unwrap();
  } else if (action === 'disable' || action === 'enable') {
    local.syncIncremental({ upserts: [{ ...instance, castShadow: action === 'enable' }] }).unwrap();
  } else if (action === 'static-then-move') {
    local
      .syncIncremental({
        dirtyTransformEntityIds: [entityId],
        dirtyTransformMatrices: row(1).worldMatrix,
        dirtyTransformCount: 1,
      })
      .unwrap();
  } else {
    const nextX = FAR_INSTANCE_ACTIONS.has(action) ? 5001 : action === 'within-pad' ? 0.02 : 0.5;
    write(nextX, raw || action === 'known-to-unknown');
  }
}

describe('Instance batch shadow invalidation', () => {
  it.each([
    'direct',
    'single-layer',
    'partition',
    'cross-source',
    'exit',
    'enter',
    'outside',
    'within-pad',
    'off',
    'disable',
    'enable',
    'clear',
    'remove',
    'demote',
    'static',
    'static-then-move',
    'without-bounds',
    'unknown-to-known',
    'known-to-unknown',
  ])('retains the changed extent across a simultaneous distant edit: %s', (action) => {
    const { renderer, source, row } =
      action === 'single-layer'
        ? createPartitionFixture(false, { headless: true, shadowMapSize: 2048 }, true, false)
        : createPartitionFixture(
            false,
            { headless: true, staticShadowBudgetBytes: 96 * 1024 * 1024 },
            true,
            false,
          );
    const ids = new KernelRowIdAllocator();
    try {
      const local =
        action === 'cross-source' ? renderer.createSceneSource('batches').unwrap() : source;
      if (local !== source) {
        local.ensureMesh({ key: 'mesh', vertices: new Float32Array(36) }).unwrap();
        local.ensureMaterial({ key: 'mat', baseColor: [1, 1, 1, 1] }).unwrap();
      }
      const entityId = ids.ensure(115, 0);
      const partitioner = new SpatialInstancePartitioner(ids);
      const instance = {
        ...row(0),
        entityId,
        mobility: (['demote', 'static', 'static-then-move'].includes(action)
          ? 'static'
          : 'dynamic') as 'static' | 'dynamic',
        castShadow: !['off', 'enable'].includes(action),
      };
      source
        .syncIncremental({
          upserts: [
            { ...row(0), entityId: 490, castShadow: true, mobility: 'static' },
            { ...row(5000), entityId: 491, castShadow: true, mobility: 'dynamic' },
          ],
        })
        .unwrap();
      local.syncIncremental({ upserts: [instance] }).unwrap();
      const objectId = local.getObjectId(entityId) as RenderObjectId;
      const write = (x: number, raw: boolean) => {
        const count = raw ? 2 : 64;
        const matrices = new Float32Array(count * 16);
        for (let i = 0; i < count; i++) matrices.set(row(x + i / count).worldMatrix, i * 16);
        if (!raw)
          partitioner.update(
            115,
            matrices,
            action === 'without-bounds' ? undefined : [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
          );
        local
          .commitSceneDelta(
            (w) => {
              if (raw) w.setInstances({ objectId, instanceCount: 2, matrices });
              else partitioner.flushToDelta(local, new Set([115]), new Map([[115, 1]]), w);
            },
            { meta: { hasTransparent: false, shadowCastersChanged: true } },
          )
          .unwrap();
      };
      const raw = action === 'direct' || action === 'single-layer';
      const initialFar = [
        'outside',
        'enter',
        'without-bounds',
        'unknown-to-known',
        'known-to-unknown',
      ].includes(action);
      write(initialFar ? 5000 : 0, raw || action === 'unknown-to-known');
      const { frame, finish } = shadowProbe(
        renderer,
        row(0).worldMatrix,
        false,
        action !== 'single-layer',
      );
      const masks = () => {
        const state = frame();
        finish('ready');
        return [state.shadowStaticDirtySlotMask, state.csmDirtyLayerMask];
      };
      const none = [0, 0],
        dynamic = [0, 7],
        both = action === 'single-layer' ? [0, 7] : [7, 7];
      expect(masks()).toEqual(both);
      expect(masks()).toEqual(none);
      applyInstanceBatchShadowAction(action, local, entityId, objectId, instance, row, write, raw);
      source
        .syncIncremental({
          dirtyTransformEntityIds: [491],
          dirtyTransformMatrices: row(5001).worldMatrix,
          dirtyTransformCount: 1,
        })
        .unwrap();
      const staticChange = ['demote', 'static', 'static-then-move'].includes(action);
      expect(masks()).toEqual(
        staticChange ? both : ['outside', 'off'].includes(action) ? none : dynamic,
      );
      expect(masks()).toEqual(none);
      if (action === 'demote' || action === 'static-then-move') {
        write(0.7, false);
        expect(masks()).toEqual(dynamic);
        expect(masks()).toEqual(none);
      }
    } finally {
      ids.clear();
      renderer.dispose();
    }
  });
});
