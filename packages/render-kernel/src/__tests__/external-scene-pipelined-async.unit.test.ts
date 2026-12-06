import { describe, expect, it, vi } from 'vitest';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
} from '../desktop/index.js';
import { kernelErr } from '../errors.js';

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
