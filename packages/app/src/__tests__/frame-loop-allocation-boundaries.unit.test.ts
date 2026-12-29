import { World } from '@forgeax/engine-ecs';
import { createRenderReadLease } from '@forgeax/engine-ecs/projection';
import { createProfiler } from '@forgeax/engine-profiler';
import type { FrameReceipt, Renderer } from '@forgeax/engine-render';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { createFrameLoop } from '../internal/frame-loop';
import { testPlatform } from './platform-fixture';

function makeReceipt(
  frameId: number,
  completed: PromiseLike<{ ok: true } | { ok: false; error: unknown }>,
): FrameReceipt {
  return {
    frameId,
    deviceGeneration: 0,
    presentation: 'ready',
    completed,
  } as unknown as FrameReceipt;
}

describe('frame-loop allocation-reduction boundaries', () => {
  it('closes every profiler phase on early exits and settles receipts without leaking credit', async () => {
    const profiler = createProfiler();
    const session = profiler.startCapture({ frameLimit: 8, eventLimit: 128 });
    expect(session.ok).toBe(true);
    if (!session.ok) return;

    const world = new World();
    const lease = createRenderReadLease(world);
    const errors: unknown[] = [];
    let admissionMode: 'scene' | 'throw' = 'scene';
    let fid = 0;

    const loop = createFrameLoop({
      world,
      profiler,
      onError: (e) => errors.push(e),
      sceneAdmission: () => {
        if (admissionMode === 'throw') throw new Error('admission boom');
        return 'scene';
      },
      renderer: {
        state: () => 'alive',
        currentDeviceGeneration: () => 0,
        attach: () => ok(lease),
        draw: () => ok(makeReceipt(++fid, Promise.resolve({ ok: true }))),
        subscribe: () => () => {},
        dispose: () => {},
      } as unknown as Renderer,
      platform: testPlatform({ now: () => fid * 16 }),
    });

    loop.start().unwrap();
    loop.pause().unwrap();

    // Update-only step breaks out of frame-total yet closes endPhase/endFrame cleanly.
    expect(loop.stepFrame(1 / 60, false).ok).toBe(true);
    // Throwing sceneAdmission breaks out of frame-total and reports error without wedging profiler.
    admissionMode = 'throw';
    expect(loop.stepFrame(1 / 60, true).ok).toBe(false);
    expect(errors).toHaveLength(1);
    // Normal scene frame succeeds and settles its receipt.
    admissionMode = 'scene';
    expect(loop.stepFrame(1 / 60, true).ok).toBe(true);
    await loop.drainFrameReceipts();

    const finished = session.value.finish();
    expect(finished.ok).toBe(true);
    expect(loop.inspect()).toMatchObject({ submitted: 1, completed: 1, inFlight: 0 });
    loop.stop().unwrap();
  });

  it('handles invalid completion thenable, rejected completion, and throwing then without hanging', async () => {
    const world = new World();
    const lease = createRenderReadLease(world);
    const errors: string[] = [];
    const makeResponses = [
      () => ({ frameId: 1, deviceGeneration: 0, presentation: 'ready', completed: null }),
      () => makeReceipt(2, Promise.reject(new Error('gpu reject'))),
      () => ({
        frameId: 3,
        deviceGeneration: 0,
        presentation: 'ready',
        completed: {
          // biome-ignore lint/suspicious/noThenProperty: intentionally exercises a throwing thenable
          then() {
            throw new Error('sync then throw');
          },
        },
      }),
    ];
    let idx = 0;
    const onCompleted = vi.fn();

    const loop = createFrameLoop({
      world,
      onCompleted,
      onError: (e) => errors.push(String((e.detail as { cause?: unknown })?.cause ?? e.code)),
      renderer: {
        state: () => 'alive',
        currentDeviceGeneration: () => 0,
        attach: () => ok(lease),
        draw: () => ok((makeResponses[idx++] as () => unknown)() as FrameReceipt),
        subscribe: () => () => {},
        dispose: () => {},
      } as unknown as Renderer,
      platform: testPlatform({ now: () => idx * 16 }),
    });

    loop.start().unwrap();
    loop.pause().unwrap();

    // Invalid FrameReceipt is rejected before trackReceipt (does not consume credit).
    expect(loop.stepFrame(1 / 60, true).ok).toBe(false);
    // Rejected completion Promise settles asynchronously (stepFrame returns ok);
    // synchronous throwing then() reports via fireError and settles credit immediately.
    expect(loop.stepFrame(1 / 60, true).ok).toBe(true);
    expect(loop.stepFrame(1 / 60, true).ok).toBe(false);
    await loop.drainFrameReceipts();

    expect(onCompleted).not.toHaveBeenCalled();
    expect(errors).toHaveLength(3);
    expect(loop.inspect()).toMatchObject({ submitted: 2, completed: 2, inFlight: 0 });
    loop.stop().unwrap();
  });
});
