import {
  CULL_FLAG_INCLUDE_SHADOW_ONLY,
  type CullId,
  commitScenePublication,
  KERNEL_CLUSTER_HEADER_WORDS,
  type KernelCullParams,
  type KernelCullSummary,
  runStandardFrameCulls,
  type TextureId,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it, vi } from 'vitest';
import {
  PIPELINED_CULL_RECORD_BYTES,
  packPipelinedCullsBinary,
  serializePipelinedCullsJson,
} from '../desktop/core.js';
import {
  createNativeRenderKernel,
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { err, kernelErr, ok, RejectedSceneDelta } from '../errors.js';
import { KernelTransformSlab, SceneDeltaWriter } from '../index.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import { KernelScenePublication, OP_SET_CLUSTER_DATA } from '../scene-delta.js';

function makeCamera() {
  return {
    viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    position: [0, 1, 3] as const,
  };
}

it('reads the accepted sort key after the receiver grows Wasm memory', () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const writer = new SceneDeltaWriter();
  const storage = () => new Uint8Array(memory.buffer, 64);
  writer.bindExternal(storage(), storage);
  const publication = new KernelScenePublication();
  publication.begin(writer, 0, 0, 37);
  writer.finish();
  memory.grow(1);
  publication.accept(writer);
  expect(publication.hasSortConfigChange(37)).toBe(false);
});

it('keeps shadow invalidation with its rejected delta until acceptance', () => {
  const publication = new KernelScenePublication();
  const writer = new SceneDeltaWriter();
  const reject = kernelErr<number>('kernel-budget-exceeded', 'commit', 'admitted', 'retry');
  const commitSceneDelta = vi
    .fn((_writer: SceneDeltaWriter) => ok(1))
    .mockReturnValueOnce(reject)
    .mockReturnValueOnce(reject);
  const kernel = { commitSceneDelta };
  publication.begin(writer);
  writer.setClusterData(Uint32Array.of(4, 5, 6));
  const bytes = writer.finish().slice();
  expect(commitScenePublication(publication, kernel, writer, true).ok).toBe(false);
  writer.reset(5, 555, 0, 1);
  expect(publication.retry(kernel)?.ok).toBe(false);
  expect(publication.revision).toBe(0);
  expect(publication.shadowRevision).toBe(0);
  expect(publication.retry(kernel)?.ok).toBe(true);
  expect(commitSceneDelta.mock.calls[2]?.[0].finish()).toEqual(bytes);
  expect(publication.retry(kernel)).toBeUndefined();
  expect(publication.shadowRevision).toBe(1);
  publication.begin(writer);
  publication.reject(writer, false);
  expect(publication.retry(kernel)?.ok).toBe(true);
  expect(publication.revision).toBe(2);
  expect(publication.shadowRevision).toBe(1);
  publication.clear();
  expect(publication.shadowRevision).toBe(0);
});

it('issues identical shadow, reflection and main culls while using each target’s own IDs', () => {
  const main = { ...makeCamera(), cullMask: 8 };
  const reflected = { ...makeCamera(), cullMask: 4 };
  const args = [
    true,
    2,
    [main.viewProj, reflected.viewProj],
    [main.position, reflected.position],
    new Uint32Array([1, 2]),
    main,
    [
      {
        width: 8,
        height: 8,
        outputTextureId: 1 as TextureId,
        outputFormat: 'rgba8unorm',
        camera: reflected,
      },
    ],
  ] as const;
  const packed: KernelCullParams[] = [];
  expect(runStandardFrameCulls(packed, true, ...args).unwrap()).toEqual({
    shadowCullIds: [1, 2],
    planarCullIds: [3],
    mainCullId: 4,
  });
  expect(packed.map((p) => [p.layerMask, p.flags])).toEqual([
    [1, CULL_FLAG_INCLUDE_SHADOW_ONLY],
    [2, CULL_FLAG_INCLUDE_SHADOW_ONLY],
    [4, 0],
    [8, 0],
  ]);
  const immediate: KernelCullParams[] = [];
  const target = {
    cull(params: KernelCullParams) {
      const id = immediate.push(params) + 10;
      return ok({ cullId: id as CullId } as KernelCullSummary);
    },
  };
  expect(runStandardFrameCulls(target, true, ...args).unwrap()).toEqual({
    shadowCullIds: [11, 12],
    planarCullIds: [13],
    mainCullId: 14,
  });
  expect(immediate).toEqual(packed);
  const rejected = kernelErr<KernelCullSummary>(
    'kernel-backend-runtime-error',
    'cull',
    'active frame',
    'failed',
  );
  const cull = vi.fn(target.cull).mockReturnValueOnce(rejected);
  expect(runStandardFrameCulls({ cull }, true, ...args)).toBe(rejected);
  expect(cull).toHaveBeenCalledOnce();
  runStandardFrameCulls({ cull }, false, ...args).unwrap();
  expect(cull).toHaveBeenCalledOnce();
});

describe.skipIf(!isNativeRenderKernelAvailable())(
  'external scene async pipelined frame submission',
  () => {
    it('keeps snapshot and incremental readbacks on the receipt path', async () => {
      const session = createNativeStandardSceneRenderer({ headless: true }).unwrap();
      const { renderer, kernel } = session;
      const submit = vi.spyOn(kernel, 'submitFrame');
      const asyncSubmit = vi.spyOn(kernel, 'submitPipelinedFrameAsync');
      try {
        const view = { width: 12, height: 12, camera: makeCamera(), lights: [] };
        const frame = renderer
          .submitFrameAsync({ ...view, objects: [], readbackTicketId: 51 })
          .unwrap();
        const next = renderer
          .submitIncrementalFrameAsync({ ...view, readbackTicketId: 52 })
          .unwrap();
        expect(next).toBe(frame + 1);
        expect(asyncSubmit).not.toHaveBeenCalled();
        expect(submit).toHaveBeenCalledTimes(2);
        for (const ticket of [51, 52]) {
          expect(
            (await renderer.readbackTicket(ticket)).unwrap().pixels.byteLength,
          ).toBeGreaterThan(0);
        }
      } finally {
        session.dispose();
      }
    });

    it('distinguishes a queued external frame from an immediate receipt on fallback', () => {
      const session = createNativeStandardSceneRenderer({ headless: true }).unwrap();
      const { renderer, kernel } = session;
      const view = {
        width: 12,
        height: 12,
        camera: makeCamera(),
        lights: [],
        hasTransparent: false,
      };
      try {
        const queued = renderer.submitExternalSceneFrameAsync(view).unwrap();
        expect(queued).toMatchObject({ queued: true });
        const done = vi.fn();
        const discard = vi.fn();
        renderer
          .registerFeature({
            name: 'receipt-consumer',
            stage: 'before-present',
            install: () => ok(undefined),
            onFrameSubmitted: done,
            onFrameDiscarded: discard,
          })
          .unwrap();
        const sync = vi.spyOn(kernel, 'submitFrame');
        const immediate = renderer.submitExternalSceneFrameAsync(view).unwrap();
        expect(sync).toHaveBeenCalledOnce();
        expect(immediate).not.toMatchObject({ queued: true });
        expect(done).toHaveBeenCalledOnce();
        sync.mockReturnValueOnce(
          kernelErr('kernel-backend-runtime-error', 'submitFrame', 'ready', 'rejected'),
        );
        expect(renderer.submitExternalSceneFrameAsync(view).ok).toBe(false);
        expect(done).toHaveBeenCalledOnce();
        expect(discard).toHaveBeenCalledOnce();
        sync.mockReturnValueOnce(ok({ ...immediate, status: 'failed' }));
        expect(renderer.submitExternalSceneFrameAsync(view).ok).toBe(false);
        expect(done).toHaveBeenCalledOnce();
        expect(discard).toHaveBeenCalledTimes(2);
      } finally {
        session.dispose();
      }
    });

    it('includes the same view light table in snapshot and incremental packets', () => {
      const session = createNativeStandardSceneRenderer({ headless: true }).unwrap();
      const { renderer, kernel } = session;
      try {
        const submit = vi.spyOn(kernel, 'submitPipelinedFrameAsync');
        const view = { width: 12, height: 12, camera: makeCamera(), lights: [] };
        const light = {
          id: 1,
          kind: 'directional' as const,
          direction: [0, -1, 0] as const,
          color: [1, 1, 1] as const,
          intensity: 2,
        };
        renderer.submitFrameAsync({ ...view, objects: [], lights: [light] }).unwrap();
        const packet = () => {
          const bytes = submit.mock.calls.at(-1)?.[1]?.delta?.finish();
          if (!bytes) throw new Error('Missing scene packet');
          return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
        };
        const checkTable = (count: number) => {
          const words = KERNEL_CLUSTER_HEADER_WORDS + count;
          const command = packet().slice(-2 - words);
          expect(command[0]).toBe(OP_SET_CLUSTER_DATA);
          expect(command[1]).toBe(words);
          expect(command[2 + 10]).toBe(count);
        };
        checkTable(1);
        renderer.submitIncrementalFrameAsync({ ...view, lights: [] }).unwrap();
        checkTable(0);
        renderer.submitIncrementalFrameAsync({ ...view, lights: [] }).unwrap();
        expect(submit.mock.calls.at(-1)?.[1]?.delta).toBeUndefined();
      } finally {
        session.dispose();
      }
    });

    it.each([
      'enqueue',
      'scene',
      'plan',
    ] as const)('joins scene and display without replaying accepted bytes after a %s failure', (failure) => {
      const session = createNativeStandardSceneRenderer({ headless: true }).unwrap();
      const { renderer, kernel } = session;
      const source = renderer.createSceneSource('three-direct').unwrap();
      const commit = kernel.commitSceneDelta.bind(kernel);
      const sync = vi.spyOn(kernel, 'commitSceneDelta');
      const revisions: number[] = [];
      const enqueue = vi.fn((_rec: unknown, _culls: unknown, delta?: SceneDeltaWriter) => {
        if (!delta) throw new Error('missing staged scene');
        const bytes = delta.finish();
        revisions.push(new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true));
        if (failure === 'enqueue')
          return kernelErr('kernel-backend-runtime-error', 'enqueue', 'accepted', 'full');
        return ok({
          finish(wait: boolean) {
            if (!wait) return undefined;
            if (failure === 'scene')
              return err(
                new RejectedSceneDelta({
                  code: 'kernel-delta-malformed',
                  owner: 'commit',
                  expected: 'valid',
                  hint: 'rejected',
                }),
              );
            commit(delta).unwrap();
            return kernelErr('kernel-backend-runtime-error', 'plan', 'valid', 'failed');
          },
        });
      });
      Object.defineProperties(kernel, {
        enqueueFrame: { value: enqueue, configurable: true },
        supportsQueuedSceneDelta: { value: true, configurable: true },
      });
      try {
        // A changed sort key alone still needs to advance the revision.
        source
          .commitSceneDelta(() => {}, {
            sortConfigBits: 1,
            deferCommit: true,
            meta: { hasTransparent: false, shadowCastersChanged: true },
          })
          .unwrap();
        const input = { width: 16, height: 16, camera: makeCamera(), lights: [] };
        const res = renderer.renderCompositeFrame(input, true);
        expect(sync).not.toHaveBeenCalled();
        if (failure === 'enqueue') expect(res.ok).toBe(false);
        else {
          const pending = res.unwrap();
          if (!('finish' in pending)) throw new Error('expected display reply');
          expect(pending.finish(false)).toBeUndefined();
          expect(sync).not.toHaveBeenCalled();
          expect(pending.finish(true)?.ok).toBe(false);
          expect(pending.finish(true)?.ok).toBe(false);
        }
        expect(revisions).toEqual([1]);
        const next = renderer.renderCompositeFrame(input).unwrap();
        expect(next.sceneRevision).toBe(1);
        expect(sync).toHaveBeenCalledTimes(failure === 'plan' ? 0 : 1);
      } finally {
        session.dispose();
      }
    });

    it.each([
      true,
      false,
    ])('settles queued displays on replies and keeps readbacks synchronous (scene4Bgl=%s)', async (scene4Bgl) => {
      const kernel = createNativeRenderKernel().unwrap();
      if (!scene4Bgl) {
        Object.defineProperties(kernel, {
          supportsScene4Bgl: { value: false },
          supportsForwardExtras: { value: false },
          supportsCompute: { value: false },
        });
      }
      const renderer = KernelStandardSceneRenderer.create(kernel, { headless: true }).unwrap();
      const submitted = vi.fn();
      const discarded = vi.fn();
      const poll = vi.fn((wait: boolean) =>
        wait
          ? kernelErr('kernel-backend-runtime-error', 'finishFrame', 'ready', 'plan rejected')
          : undefined,
      );
      const enqueue = vi.fn(() => ok({ finish: poll }));
      Object.defineProperty(kernel, 'enqueueFrame', { value: enqueue, configurable: true });
      try {
        renderer
          .registerFeature({
            name: 'display-receipt-observer',
            stage: 'before-present',
            install: () => ok(undefined),
            onFrameSubmitted: submitted,
            onFrameDiscarded: discarded,
          })
          .unwrap();
        const input = { width: 16, height: 16, camera: makeCamera() };
        const frame = renderer.renderCompositeFrame(input, true).unwrap();
        if (!scene4Bgl) expect(enqueue).toHaveBeenCalledWith(expect.anything(), []);
        if (!('finish' in frame)) throw new Error('Display frame was not queued');
        expect(frame.finish(false)).toBeUndefined();
        expect(discarded).not.toHaveBeenCalled();
        expect(submitted).not.toHaveBeenCalled();
        expect(frame.finish(true)?.ok).toBe(false);
        expect(frame.finish(true)?.ok).toBe(false);
        expect(poll).toHaveBeenCalledTimes(2);
        expect(discarded).toHaveBeenCalledTimes(1);
        expect(submitted).not.toHaveBeenCalled();

        const readback = renderer
          .renderCompositeFrame({ ...input, readbackTicketId: 507 }, true)
          .unwrap();
        expect('finish' in readback).toBe(false);
        expect((await renderer.readbackTicket(507)).unwrap().pixels.byteLength).toBeGreaterThan(0);
        expect(submitted).toHaveBeenCalledTimes(1);
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(renderer.renderCompositeFrame(input).unwrap().frameId).toBeGreaterThan(0);
        expect(submitted).toHaveBeenCalledTimes(2);
        expect(enqueue).toHaveBeenCalledTimes(1);
      } finally {
        renderer.dispose();
        kernel.dispose();
      }
    });

    it('coalesces deferred partition SceneDelta + culls into submitPipelinedFrameAsync without blocking RPCs', () => {
      const session = createNativeStandardSceneRenderer({ headless: true }).unwrap();
      const { renderer, kernel } = session;
      const source = renderer.createSceneSource('three-direct').unwrap();
      try {
        expect(renderer.supportsPipelinedAsync).toBe(true);
        const syncCommitSpy = vi.spyOn(kernel, 'commitSceneDelta');
        const syncBeginSpy = vi.spyOn(kernel, 'beginFrame');
        const syncCullSpy = vi.spyOn(kernel, 'cull');
        const syncSubmitSpy = vi.spyOn(kernel, 'submitFrame');
        const asyncSubmitSpy = vi.spyOn(kernel, 'submitPipelinedFrameAsync');

        const cam = makeCamera();
        const light = {
          id: 1,
          kind: 'directional' as const,
          direction: [0, -1, 0] as const,
          color: [1, 1, 1] as const,
          intensity: 2,
        };
        const staged = source.commitSceneDelta(() => {}, {
          lights: [light],
          deferCommit: true,
          meta: { hasTransparent: false, shadowCastersChanged: true },
        });
        expect(staged.ok).toBe(true);
        expect(syncCommitSpy).toHaveBeenCalledTimes(0);

        const res = renderer.submitExternalSceneFrameAsync({
          width: 16,
          height: 16,
          camera: cam,
          lights: [light],
          hasTransparent: false,
        });
        expect(res.ok).toBe(true);
        expect(syncCommitSpy).toHaveBeenCalledTimes(0);
        expect(syncBeginSpy).toHaveBeenCalledTimes(0);
        expect(syncCullSpy).toHaveBeenCalledTimes(0);
        expect(syncSubmitSpy).toHaveBeenCalledTimes(0);
        expect(asyncSubmitSpy).toHaveBeenCalledTimes(1);
        expect(res.unwrap().status).toBe('ready');
        expect(renderer.stats().sceneRevision).toBe(1);
        expect(renderer.stats().framesSubmitted).toBe(1);
        const delta = asyncSubmitSpy.mock.calls[0]?.[1]?.delta?.finish();
        if (!delta) throw new Error('missing view delta');
        const tail = new Uint32Array(
          delta.buffer,
          delta.byteOffset + delta.byteLength - 19 * 4,
          19,
        );
        expect([...tail.slice(0, 2)]).toEqual([OP_SET_CLUSTER_DATA, 17]);
        expect(tail[2 + 10]).toBe(1);
        expect(tail[2 + 16]).toBe(0);
        renderer
          .submitExternalSceneFrameAsync({
            width: 16,
            height: 16,
            camera: cam,
            lights: [light],
            hasTransparent: false,
          })
          .unwrap();
        expect(asyncSubmitSpy.mock.calls[1]?.[1]?.delta).toBeUndefined();
        expect(syncCommitSpy).not.toHaveBeenCalled();
      } finally {
        session.dispose();
      }
    });

    it('flushes staged partition delta in strict FIFO order before subsequent commits, sync renders, or readback', () => {
      const session = createNativeStandardSceneRenderer({ headless: true }).unwrap();
      const { renderer, kernel } = session;
      const source = renderer.createSceneSource('three-direct').unwrap();
      try {
        const syncCommitSpy = vi.spyOn(kernel, 'commitSceneDelta');
        const syncSubmitSpy = vi.spyOn(kernel, 'submitFrame');
        const asyncSubmitSpy = vi.spyOn(kernel, 'submitPipelinedFrameAsync');

        const cam = makeCamera();
        const light1 = { id: 1, kind: 'point' as const, color: [1, 0, 0] as const, intensity: 1 };
        const light2 = { id: 1, kind: 'point' as const, color: [0, 1, 0] as const, intensity: 2 };
        const light3 = { id: 1, kind: 'point' as const, color: [0, 0, 1] as const, intensity: 3 };

        // Two consecutive deferred commits must flush delta #1 before staging delta #2.
        source.commitSceneDelta(() => {}, { lights: [light1], deferCommit: true }).unwrap();
        expect(syncCommitSpy).toHaveBeenCalledTimes(0);
        source.commitSceneDelta(() => {}, { lights: [light2], deferCommit: true }).unwrap();
        expect(syncCommitSpy).toHaveBeenCalledTimes(1);
        expect(renderer.stats().sceneRevision).toBe(1);

        // Synchronous renderExternalSceneFrame must flush delta #2 before submitting synchronously.
        renderer
          .renderExternalSceneFrame({
            width: 16,
            height: 16,
            camera: cam,
            lights: [light2],
            hasTransparent: false,
          })
          .unwrap();
        expect(syncCommitSpy).toHaveBeenCalledTimes(2);
        expect(syncSubmitSpy).toHaveBeenCalledTimes(1);
        expect(asyncSubmitSpy).toHaveBeenCalledTimes(0);
        expect(renderer.stats().sceneRevision).toBe(2);

        // Explicit readback request on submitExternalSceneFrameAsync must fall back to sync + flush.
        source.commitSceneDelta(() => {}, { lights: [light3], deferCommit: true }).unwrap();
        const rbRes = renderer.submitExternalSceneFrameAsync({
          width: 16,
          height: 16,
          camera: cam,
          lights: [light3],
          hasTransparent: false,
          readbackTicketId: 99,
        });
        expect(rbRes.ok).toBe(true);
        expect(syncCommitSpy).toHaveBeenCalledTimes(3);
        expect(syncSubmitSpy).toHaveBeenCalledTimes(2);
        expect(asyncSubmitSpy).toHaveBeenCalledTimes(0);
        expect(renderer.stats().sceneRevision).toBe(3);
      } finally {
        session.dispose();
      }
    });

    it('recovers staged partition delta via ScenePublication retry when submitPipelinedFrameAsync fails', () => {
      const session = createNativeStandardSceneRenderer({ headless: true }).unwrap();
      const { renderer, kernel } = session;
      const source = renderer.createSceneSource('three-direct').unwrap();
      try {
        const cam = makeCamera();
        const light1 = { id: 1, kind: 'point' as const, color: [1, 1, 1] as const, intensity: 1 };
        const light2 = { id: 1, kind: 'point' as const, color: [1, 1, 1] as const, intensity: 4 };

        source.commitSceneDelta(() => {}, { lights: [light1], deferCommit: true }).unwrap();
        const rejected = kernelErr<number>(
          'kernel-backend-runtime-error',
          'test',
          'async handoff',
          'simulated rejection',
        );
        vi.spyOn(kernel, 'submitPipelinedFrameAsync').mockReturnValueOnce(rejected);
        const failRes = renderer.submitExternalSceneFrameAsync({
          width: 16,
          height: 16,
          camera: cam,
          lights: [light1],
          hasTransparent: false,
        });
        expect(failRes).toBe(rejected);
        expect(renderer.stats().sceneRevision).toBe(0);

        // Next sync/async cycle retries the rejected delta before publishing the new delta.
        source.commitSceneDelta(() => {}, { lights: [light2], deferCommit: true }).unwrap();
        const okRes = renderer.submitExternalSceneFrameAsync({
          width: 16,
          height: 16,
          camera: cam,
          lights: [light2],
          hasTransparent: false,
        });
        expect(okRes.ok).toBe(true);
        expect(renderer.stats().sceneRevision).toBe(2);
      } finally {
        session.dispose();
      }
    });
  },
);

describe('serializePipelinedCullsJson', () => {
  it('matches JSON.stringify output for empty, single, multi-cull, and non-finite inputs', () => {
    expect(serializePipelinedCullsJson(undefined)).toBe('[]');
    expect(serializePipelinedCullsJson([])).toBe('[]');
    const culls = [
      {
        viewProj: new Float32Array([1, 0, 0, 0, 0, 1.5, 0, 0, 0, 0, -1, -0.2, 10, -20.25, 30, 1]),
        cameraPos: [1.5, 2.25, -3.75] as const,
      },
      {
        viewProj: new Float32Array([
          0.5,
          0,
          0,
          0,
          0,
          0.5,
          0,
          0,
          0,
          0,
          Number.NaN,
          0,
          0,
          0,
          0,
          Number.POSITIVE_INFINITY,
        ]),
        cameraPos: [0, 0, 0] as const,
        layerMask: 0x0f0f,
        flags: 3,
        lodBias: -1.5,
      },
    ];
    const expected = JSON.stringify(
      culls.map((c) => ({
        viewProj: Array.from(c.viewProj),
        cameraPos: c.cameraPos,
        layerMask: c.layerMask ?? 0xffff_ffff,
        flags: c.flags ?? 0,
        lodBias: c.lodBias ?? 0,
      })),
    );
    expect(serializePipelinedCullsJson(culls)).toBe(expected);
  });
});

describe('packPipelinedCullsBinary & KernelTransformSlab (Phase B)', () => {
  it('packs KernelCullParams into fixed 88-byte little-endian binary records with reusable scratch', () => {
    expect(packPipelinedCullsBinary(undefined).byteLength).toBe(0);
    expect(packPipelinedCullsBinary([]).byteLength).toBe(0);
    const buf = new ArrayBuffer(PIPELINED_CULL_RECORD_BYTES * 2);
    const scratch = {
      f32: new Float32Array(buf),
      u32: new Uint32Array(buf),
      u8: new Uint8Array(buf),
    };
    const culls = [
      {
        viewProj: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
        cameraPos: [1.5, -2.25, 3.75] as const,
      },
      {
        viewProj: new Float32Array([16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]),
        cameraPos: [10, 20, 30] as const,
        layerMask: 0x0f0f_0001,
        flags: 7,
        lodBias: -0.5,
      },
    ];
    const packed = packPipelinedCullsBinary(culls, scratch);
    expect(packed.byteLength).toBe(PIPELINED_CULL_RECORD_BYTES * 2);
    const dv = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
    // Record 0 defaults
    expect(dv.getFloat32(0, true)).toBe(1);
    expect(dv.getFloat32(60, true)).toBe(16);
    expect(dv.getFloat32(64, true)).toBe(1.5);
    expect(dv.getFloat32(68, true)).toBe(-2.25);
    expect(dv.getFloat32(72, true)).toBe(3.75);
    expect(dv.getUint32(76, true)).toBe(0xffff_ffff);
    expect(dv.getUint32(80, true)).toBe(0);
    expect(dv.getFloat32(84, true)).toBe(0);
    // Record 1 explicit fields
    const base1 = PIPELINED_CULL_RECORD_BYTES;
    expect(dv.getFloat32(base1, true)).toBe(16);
    expect(dv.getFloat32(base1 + 64, true)).toBe(10);
    expect(dv.getUint32(base1 + 76, true)).toBe(0x0f0f_0001);
    expect(dv.getUint32(base1 + 80, true)).toBe(7);
    expect(dv.getFloat32(base1 + 84, true)).toBe(-0.5);
  });

  it('allocates chunked non-relocating slab views, detaches on free, and emits bulk OP_SET_TRANSFORMS', () => {
    const slab = new KernelTransformSlab(2);
    const matA = {
      elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1] as ArrayLike<number>,
    };
    const slotA = slab.allocate(101, matA.elements);
    matA.elements = slotA.view;
    const slotB = slab.allocate(102);
    const slotC = slab.allocate(103); // spills to chunk 1 without relocating chunk 0 views!
    expect(slab.chunkCount).toBe(2);
    expect(slab.activeCount).toBe(3);
    expect(slotA.view[12]).toBe(10);
    expect(slotC.chunkIndex).toBe(1);

    // Detach on free: matA gets an independent Float32Array(16) copy; mutating it never corrupts reused slot!
    slab.free(slotA, matA);
    expect(matA.elements).not.toBe(slotA.view);
    expect(matA.elements[12]).toBe(10);
    const slotD = slab.allocate(104);
    expect(slotD.chunkIndex).toBe(0);
    expect(slotD.slotIndex).toBe(0);
    (matA.elements as Float32Array)[12] = 999;
    expect(slotD.view[12]).toBe(0);

    // Bulk writeToDelta emits OP_SET_TRANSFORMS for both active chunks.
    const writer = new SceneDeltaWriter();
    writer.reset(1, 1, 0, 0, 0.016);
    const emitted = slab.writeToDelta(writer);
    expect(emitted).toBe(3);
    const bytes = writer.finish();
    expect(bytes.byteLength).toBeGreaterThan(64);
    expect(slotB.freed).toBe(false);
  });
});
