import { describe, expect, it, vi } from 'vitest';
import {
  PIPELINED_CULL_RECORD_BYTES,
  packPipelinedCullsBinary,
  serializePipelinedCullsJson,
} from '../desktop/core.js';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { kernelErr } from '../errors.js';
import { KernelTransformSlab, SceneDeltaWriter } from '../index.js';

function makeCamera() {
  return {
    viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    position: [0, 1, 3] as const,
  };
}

describe.skipIf(!isNativeRenderKernelAvailable())(
  'external scene async pipelined frame submission',
  () => {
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
