import type { FrameSubmitReceipt, PendingFrameSubmission } from '@forgeax/engine-render-kernel';
import { kernelErr } from '@forgeax/engine-render-kernel';
import { ok } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { trackDisplaySubmission } from '../kernel-compat-helpers';

describe('native display frame completion', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('joins the outstanding frame before a successor and never consumes two replies', async () => {
    vi.useFakeTimers();
    const finish = vi.fn<PendingFrameSubmission['finish']>((wait) =>
      wait ? ok({ frameId: 42 } as FrameSubmitReceipt) : undefined,
    );
    const ticket = trackDisplaySubmission({ finish });
    const observed = vi.fn();
    void ticket.completed.then(observed);
    await vi.advanceTimersByTimeAsync(9);
    expect(observed).not.toHaveBeenCalled();
    expect(ticket.drain()?.ok).toBe(true);
    expect(ticket.drain()?.ok).toBe(true);
    expect((await ticket.completed).ok).toBe(true);
    expect(finish.mock.calls).toEqual([[false], [true]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delivers a failed last frame while paused without requiring another draw', async () => {
    vi.useFakeTimers();
    const finish = vi
      .fn<PendingFrameSubmission['finish']>()
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(
        kernelErr(
          'kernel-backend-runtime-error',
          'finishFrame',
          'ready',
          'device execution failed',
        ),
      );
    const onFailure = vi.fn();
    const ticket = trackDisplaySubmission({ finish }, onFailure);
    await vi.advanceTimersByTimeAsync(20);
    const result = await ticket.completed;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toContain('device execution failed');
    expect(ticket.drain()).toBe(result);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(finish.mock.calls).toEqual([[false], [false]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('turns a closed channel into a failed receipt', async () => {
    vi.useFakeTimers();
    const ticket = trackDisplaySubmission({
      finish() {
        throw new Error('channel closed');
      },
    });
    expect(ticket.drain()?.ok).toBe(false);
    expect((await ticket.completed).ok).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
