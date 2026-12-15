import { openReplay, type ReplaySession, type V7Tape } from '@forgeax/engine-rhi-debug';
import { err, ok } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openViewerReplay } from '../viewer-context';

vi.mock('@forgeax/engine-rhi-debug', () => ({
  openReplay: vi.fn(),
  replayDeviceRequest: vi.fn(() => ({})),
  createRhiDebugError: vi.fn(),
  usesAccelerationStructures: vi.fn(() => false),
  encodeTape: vi.fn(() => ({ ok: false })),
  RHITAPE_MIME: 'application/x-forgeax-rhitape',
}));

const tape: V7Tape = {
  header: { formatVersion: 7, rhiCaps: {}, eventCount: 0, blobCount: 0 },
  bootstrap: [],
  events: [],
  blobs: [],
};

function prepare() {
  const destroy = vi.fn();
  const device = { destroy } as unknown as GPUDevice;
  vi.stubGlobal('navigator', {
    gpu: {
      requestAdapter: vi.fn(async () => ({
        features: new Set(),
        limits: {},
        requestDevice: vi.fn(async () => device),
      })),
    },
  });
  return { device, destroy };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('viewer-owned replay backend lifecycle', () => {
  it('releases the fresh device only after resources drain and only once', async () => {
    const { destroy } = prepare();
    let drained!: () => void;
    const drain = new Promise<void>((resolve) => {
      drained = resolve;
    });
    const session = { dispose: vi.fn(() => drain) } as unknown as ReplaySession;
    vi.mocked(openReplay).mockResolvedValue(ok(session));
    const replay = await openViewerReplay(tape);
    const first = replay.dispose();
    const second = replay.dispose();
    expect(destroy).not.toHaveBeenCalled();
    drained();
    await Promise.all([first, second]);
    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('releases a device rejected by replay admission', async () => {
    const { destroy } = prepare();
    vi.mocked(openReplay).mockResolvedValue(
      err({
        code: 'readback-failed',
        expected: 'valid tape',
        hint: 'recapture',
        detail: { stage: 'readback', cause: 'invalid tape' },
      }),
    );
    const replay = await openViewerReplay(tape);
    expect(replay.session).toBeNull();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('releases a device even when resource disposal rejects', async () => {
    const { destroy } = prepare();
    const failure = new Error('resource disposal failed');
    vi.mocked(openReplay).mockResolvedValue(
      ok({ dispose: vi.fn().mockRejectedValue(failure) } as unknown as ReplaySession),
    );
    const replay = await openViewerReplay(tape);
    await expect(replay.dispose()).rejects.toBe(failure);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('releases a device when replay admission throws without replacing its cause', async () => {
    const { destroy } = prepare();
    const failure = new Error('backend admission failed');
    vi.mocked(openReplay).mockRejectedValue(failure);
    await expect(openViewerReplay(tape)).rejects.toBe(failure);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
