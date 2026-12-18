import { describe, expect, it, vi } from 'vitest';
import {
  type BrowserFrameCompleted,
  FORGEAX_FRAME_COMPLETED_EVENT,
  publishBrowserFrameCompleted,
  readBrowserFrameCompleted,
  resetBrowserFrameProgress,
  subscribeBrowserFrameCompleted,
} from '../browser-frame-signal';

function makeFakeCanvas(): HTMLCanvasElement {
  const target = new EventTarget();
  return {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  } as unknown as HTMLCanvasElement;
}

describe('subscribeBrowserFrameCompleted & readBrowserFrameCompleted', () => {
  it('delivers immutable completed frame events and cleans up on unsubscribe', () => {
    const canvas = makeFakeCanvas();
    const listener = vi.fn<(event: BrowserFrameCompleted) => void>();
    const unsubscribe = subscribeBrowserFrameCompleted(canvas, listener);

    const frame1: BrowserFrameCompleted = {
      frameId: 1,
      deviceGeneration: 1,
      presentation: 'ready',
      worldIdentity: 'world-1',
    };
    publishBrowserFrameCompleted(canvas, frame1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({ frameId: 1, presentation: 'ready' }),
    );
    expect(readBrowserFrameCompleted(canvas)).toEqual(expect.objectContaining({ frameId: 1 }));

    unsubscribe();
    publishBrowserFrameCompleted(canvas, { ...frame1, frameId: 2 });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(readBrowserFrameCompleted(canvas)?.frameId).toBe(2);

    resetBrowserFrameProgress(canvas);
    expect(readBrowserFrameCompleted(canvas)).toBeUndefined();
    expect(FORGEAX_FRAME_COMPLETED_EVENT).toBe('forgeax:frame-completed');
  });
});
