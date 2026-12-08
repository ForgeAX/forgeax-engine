import { describe, expect, it, vi } from 'vitest';
import { createNativeVideoMediaHost } from '../web-host/video-media.js';

describe('createNativeVideoMediaHost', () => {
  it('resolves VFS video URLs, uploads decoded frames to DynamicTexture, and emits standard media events', async () => {
    const events: string[] = [];
    const attrs = new Map<string, string>();
    const el: Record<string, unknown> = {
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      hasAttribute: (k: string) => attrs.has(k),
      dispatchEvent: (ev: { type: string }) => {
        events.push(ev.type);
        return true;
      },
    };

    const createDynamicTexture = vi.fn(() => ({ ok: true as const, value: 42 as never }));
    const uploadDynamicTexture = vi.fn(() => ({ ok: true as const, value: undefined }));
    const destroyDynamicTexture = vi.fn();
    const setCanvasTexture = vi.fn();
    const close = vi.fn();
    let frameIndex = 0;
    const poll = vi.fn((timeMs: number) => {
      if (frameIndex === 0) {
        frameIndex++;
        return { timeMs: 0, width: 16, height: 9, rgba: new Uint8Array(16 * 9 * 4) };
      }
      if (timeMs >= 33 && frameIndex === 1) {
        frameIndex++;
        return { timeMs: 33, width: 16, height: 9, rgba: new Uint8Array(16 * 9 * 4).fill(255) };
      }
      return null;
    });
    const openVideo = vi.fn(() => ({ ok: true as const, value: { poll, close } }));

    const host = createNativeVideoMediaHost({
      kernel: {
        assets: {
          createDynamicTexture,
          uploadDynamicTexture,
          destroyDynamicTexture,
        },
      } as never,
      blitzUi: { setCanvasTexture } as never,
      spi: {
        assetExists: (p: string) => p === 'bundle/assets/intro.mp4',
      },
      origin: 'https://app.local/',
      assetPrefixes: ['', 'bundle', 'assets'],
      openVideo: openVideo as never,
    });

    host.attach(el);
    expect((el.canPlayType as (m: string) => string)('video/mp4')).toBe('maybe');
    el.loop = true;
    el.src = '/assets/intro.mp4';
    await (el.play as () => Promise<void>)();

    expect(openVideo).toHaveBeenCalledWith('bundle/assets/intro.mp4', { loop: true });
    expect(createDynamicTexture).toHaveBeenCalledTimes(1);
    expect(uploadDynamicTexture).toHaveBeenCalledTimes(1);
    expect(el.paused).toBe(false);
    expect(el.readyState).toBe(4);
    expect(el.videoWidth).toBe(16);
    expect(el.videoHeight).toBe(9);
    expect(events).toEqual(['loadedmetadata', 'loadeddata', 'canplay', 'playing']);

    host.tick(performance.now() + 50);
    expect(uploadDynamicTexture).toHaveBeenCalledTimes(2);

    (el.pause as () => void)();
    expect(el.paused).toBe(true);
    expect(events.at(-1)).toBe('pause');

    (el.load as () => void)();
    expect(close).toHaveBeenCalledTimes(1);
    expect(destroyDynamicTexture).toHaveBeenCalledWith(42);
    expect(el.readyState).toBe(0);
    expect(events.at(-1)).toBe('emptied');

    host.dispose();
  });

  it('rejects play() and dispatches error when video asset is missing from VFS', async () => {
    const events: string[] = [];
    const attrs = new Map<string, string>();
    const el: Record<string, unknown> = {
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      hasAttribute: (k: string) => attrs.has(k),
      dispatchEvent: (ev: { type: string }) => {
        events.push(ev.type);
        return true;
      },
    };
    const host = createNativeVideoMediaHost({
      kernel: { assets: {} } as never,
      blitzUi: { setCanvasTexture: vi.fn() } as never,
      spi: { assetExists: () => false },
      origin: 'https://app.local/',
    });
    host.attach(el);
    el.src = '/assets/missing.mp4';
    await expect((el.play as () => Promise<void>)()).rejects.toThrow(/not found/i);
    expect(events).toContain('error');
    expect(el.error).not.toBeNull();
  });

  it('uses zero-copy pollIntoTexture when available and skips ticking while hidden', async () => {
    const attrs = new Map<string, string>();
    const el: Record<string, unknown> = {
      hidden: false,
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      hasAttribute: (k: string) => attrs.has(k),
      dispatchEvent: () => true,
    };
    let docHidden = false;
    const rawHandle = { tag: 'kernel' };
    const uploadDynamicTexture = vi.fn();
    const destroyDynamicTexture = vi.fn();
    const poll = vi.fn();
    const pollIntoTexture = vi.fn(
      (timeMs: number, kernel: unknown, texId: number, rev: number) => ({
        timeMs,
        width: 64,
        height: 36,
        texId: texId || 77,
        rev,
        kernel,
      }),
    );
    const openVideo = vi.fn(() => ({
      ok: true as const,
      value: { poll, pollIntoTexture, close: vi.fn() },
    }));

    const host = createNativeVideoMediaHost({
      kernel: {
        rawNativeHandle: rawHandle,
        assets: { uploadDynamicTexture, destroyDynamicTexture },
      } as never,
      blitzUi: { setCanvasTexture: vi.fn() } as never,
      spi: { assetExists: (p: string) => p === 'bundle/assets/intro.mp4' },
      origin: 'https://app.local/',
      assetPrefixes: ['', 'bundle'],
      openVideo: openVideo as never,
      isDocumentHidden: () => docHidden,
    });

    host.attach(el);
    el.src = '/assets/intro.mp4';
    await (el.play as () => Promise<void>)();
    expect(poll).not.toHaveBeenCalled();
    expect(uploadDynamicTexture).not.toHaveBeenCalled();
    expect(pollIntoTexture).toHaveBeenCalledWith(0, rawHandle, 0, 1);

    // Document hidden suppresses further decoding polls.
    docHidden = true;
    host.tick(performance.now() + 33);
    expect(pollIntoTexture).toHaveBeenCalledTimes(1);

    // Element hidden attribute suppresses further decoding polls.
    docHidden = false;
    el.hidden = true;
    host.tick(performance.now() + 66);
    expect(pollIntoTexture).toHaveBeenCalledTimes(1);

    // Restoring visibility resumes direct texture polling with reused texId=77.
    el.hidden = false;
    host.tick(performance.now() + 100);
    expect(pollIntoTexture).toHaveBeenCalledTimes(2);
    expect(pollIntoTexture).toHaveBeenLastCalledWith(expect.any(Number), rawHandle, 77, 2);

    host.dispose();
    expect(destroyDynamicTexture).toHaveBeenCalledWith(77);
  });
});
