import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LIVE_READY_WAIT_MS, resolveLiveRequestTimeoutMs } from '../live-dev-client.js';
import {
  LOOK_FIRST_FRAME_FLOOR_MS,
  type LookDriver,
  lookAtLive,
  resolveLookStartupWaitMs,
} from '../live-look.js';

vi.mock('../browser-capture.js', () => ({
  captureBrowserExecutionSurface: (
    execution: {
      readonly realm: { screenshot(opts: { readonly timeout: number }): Promise<Uint8Array> };
    },
    deadline: number,
  ) =>
    execution.realm.screenshot({
      timeout: Math.max(1, deadline - Date.now()),
    }),
}));

/** A driver whose page never leaves its startup overlay; nothing past the overlay wait is reachable. */
function startingDriver(
  outputDir: string,
  waits: number[],
  failure: Error = Object.assign(
    new Error('page.waitForFunction: Timeout exceeded.\nCall log: ...'),
    {
      name: 'TimeoutError',
    },
  ),
): LookDriver {
  const realm = {
    waitForFunction: (_fn: unknown, _arg: unknown, options: { timeout: number }) => {
      waits.push(options.timeout);
      return Promise.reject(failure);
    },
    evaluate: () => Promise.resolve('Waiting for the first frame 90% · 143 s'),
  };
  const driver = {
    execution: { kind: 'page', realm, ownerPage: { viewportSize: () => null } },
    outputDir,
    nextFrame: () => Promise.reject(new Error('unreachable')),
    cameraControl: () => Promise.resolve('game'),
    setCamera: () => Promise.resolve(),
    releaseCamera: () => Promise.resolve(),
  };
  return driver as unknown as LookDriver;
}

describe('look waits for a starting game on its own budget', () => {
  it('reports live-not-ready with the startup progress instead of an opaque page timeout', async () => {
    const waits: number[] = [];
    const outputDir = await mkdtemp(join(tmpdir(), 'look-startup-'));
    const outcome = await lookAtLive(startingDriver(outputDir, waits), {}, 60_000, 90_000).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(waits).toEqual([90_000]);
    expect(outcome).toMatchObject({
      code: 'live-not-ready',
      hint: 'The game is still starting after 90 s (Waiting for the first frame 90% · 143 s); look again once it has loaded.',
    });
  });

  it('rethrows a non-timeout failure instead of calling it a startup timeout', async () => {
    const outputDir = await mkdtemp(join(tmpdir(), 'look-startup-'));
    const closed = new Error('page.waitForFunction: Target closed');
    const outcome = await lookAtLive(
      startingDriver(outputDir, [], closed),
      {},
      60_000,
      90_000,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toBe(closed);
  });

  it('guarantees a minimum first-frame wait floor for standard budgets while preserving short explicit timeouts', async () => {
    // 108.4s consumed by reload out of a 120s budget leaves 11.6s -> floor raises wait to 25s.
    expect(resolveLookStartupWaitMs(11_593, LIVE_READY_WAIT_MS)).toBe(LOOK_FIRST_FRAME_FLOOR_MS);
    // Reload finishing right at the 120s deadline (0ms remaining) still gets the 25s first-frame floor.
    expect(resolveLookStartupWaitMs(0, LIVE_READY_WAIT_MS)).toBe(LOOK_FIRST_FRAME_FLOOR_MS);
    // Plenty of remaining budget (> 25s) is preserved without shrinking.
    expect(resolveLookStartupWaitMs(90_000, LIVE_READY_WAIT_MS)).toBe(90_000);
    // Explicit budgets below the 25s floor (e.g. test timeouts or 0) are strictly honored.
    expect(resolveLookStartupWaitMs(500, 500)).toBe(500);
    expect(resolveLookStartupWaitMs(200, 5_000)).toBe(200);
    expect(resolveLookStartupWaitMs(0, 0)).toBe(0);

    // Client socket timeout grants matching headroom for /look when the floor applies.
    expect(resolveLiveRequestTimeoutMs('/look', {})).toBe(
      330_000 + LIVE_READY_WAIT_MS + LOOK_FIRST_FRAME_FLOOR_MS,
    );
    expect(resolveLiveRequestTimeoutMs('/look', { readyTimeoutMs: 500 })).toBe(330_000 + 500);
    expect(resolveLiveRequestTimeoutMs('/look', {}, 15_000)).toBe(15_000);

    // Verify lookAtLive passes the floored timeout directly to waitForFunction.
    const waits: number[] = [];
    const outputDir = await mkdtemp(join(tmpdir(), 'look-startup-floor-'));
    await lookAtLive(
      startingDriver(outputDir, waits),
      {},
      60_000,
      resolveLookStartupWaitMs(11_593, LIVE_READY_WAIT_MS),
    ).catch(() => undefined);
    expect(waits).toEqual([LOOK_FIRST_FRAME_FLOOR_MS]);
  });
});

describe('look fails when the requested view cannot be captured', () => {
  const stalledDriver = (outputDir: string, failure: Error): LookDriver =>
    ({
      execution: {
        kind: 'page',
        realm: { waitForFunction: () => Promise.resolve() },
        ownerPage: { viewportSize: () => ({ width: 320, height: 200 }) },
      },
      outputDir,
      nextFrame: () => Promise.reject(failure),
      cameraControl: () => Promise.resolve('game'),
      setCamera: () => Promise.resolve(),
      releaseCamera: () => Promise.resolve(),
    }) as unknown as LookDriver;
  const outcome = async (failure: Error) =>
    lookAtLive(stalledDriver(await mkdtemp(join(tmpdir(), 'look-stalled-')), failure), {}).then(
      () => undefined,
      (error: unknown) => error,
    );

  it('reports live-look-frame-stalled instead of returning an earlier frame', async () => {
    const timeout = Object.assign(new Error('page.waitForFunction: Timeout exceeded.'), {
      name: 'TimeoutError',
    });
    expect(await outcome(timeout)).toMatchObject({
      code: 'live-look-frame-stalled',
      hint: expect.stringContaining('dev status'),
    });
  });

  it('rethrows a non-timeout frame failure as itself', async () => {
    const closed = new Error('page.waitForFunction: Target closed');
    expect(await outcome(closed)).toBe(closed);
  });
});

describe('look waits for first reflection probe captures', () => {
  const captureReached = new Error('capture reached');
  /** Ends at the first frame wait of the capture itself, after the probe wait has returned. */
  const probeDriver = (outputDir: string, pending: number[], log: string[]): LookDriver =>
    ({
      execution: {
        kind: 'page',
        realm: { waitForFunction: () => Promise.resolve() },
        ownerPage: {
          viewportSize: () => {
            log.push('capture');
            return { width: 320, height: 200 };
          },
        },
      },
      outputDir,
      nextFrame: () => {
        if (log.includes('capture')) return Promise.reject(captureReached);
        log.push('frame');
        return Promise.resolve();
      },
      cameraControl: () => Promise.resolve('game'),
      setCamera: () => Promise.resolve(),
      releaseCamera: () => Promise.resolve(),
      pendingReflectionProbes: () => {
        const value = pending.shift() ?? 0;
        log.push(`pending:${value}`);
        return Promise.resolve(value);
      },
    }) as unknown as LookDriver;
  const run = async (pending: number[], reflectionWaitMs: number) => {
    const log: string[] = [];
    const outputDir = await mkdtemp(join(tmpdir(), 'look-probes-'));
    const outcome = await lookAtLive(
      probeDriver(outputDir, pending, log),
      {},
      60_000,
      90_000,
      reflectionWaitMs,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toBe(captureReached);
    return log;
  };

  it('polls on fresh frames until every accepted probe has a capture', async () => {
    expect(await run([2, 1, 0], 30_000)).toEqual([
      'pending:2',
      'frame',
      'frame',
      'pending:1',
      'frame',
      'frame',
      'pending:0',
      'capture',
    ]);
  });

  it('captures without waiting when no probe is pending', async () => {
    expect(await run([0], 30_000)).toEqual(['pending:0', 'capture']);
  });

  it('captures after its budget instead of holding the look on a probe that never completes', async () => {
    expect(await run([1, 1, 1], 0)).toEqual(['pending:1', 'capture']);
  });
});

describe('look awaits temporalSettleFrames before capturing a view', () => {
  it('waits 2 + temporalSettleFrames fresh frames after camera cut', async () => {
    const settleReached = new Error('settle reached');
    let frames = 0;
    const uiToggles: boolean[] = [];
    const outputDir = await mkdtemp(join(tmpdir(), 'look-settle-'));
    const driver = {
      execution: {
        kind: 'page',
        realm: {
          waitForFunction: () => Promise.resolve(),
          evaluate: (_fn: unknown, arg?: { readonly value?: boolean }) => {
            if (typeof arg?.value === 'boolean') uiToggles.push(arg.value);
            return Promise.resolve();
          },
        },
        ownerPage: { viewportSize: () => ({ width: 320, height: 200 }) },
      },
      outputDir,
      nextFrame: () => {
        frames += 1;
        if (frames === 18) return Promise.reject(settleReached);
        return Promise.resolve();
      },
      cameraControl: () => Promise.resolve('game'),
      setCamera: () => Promise.resolve(),
      releaseCamera: () => Promise.resolve(),
      temporalSettleFrames: () => Promise.resolve(16),
    } as unknown as LookDriver;
    const outcome = await lookAtLive(driver, { hideUi: true }, 60_000, 90_000).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toBe(settleReached);
    expect(frames).toBe(18);
    expect(uiToggles).toEqual([true, false]);
  });

  it('hoists UI hiding and temporalSettleFrames query once across a 4-camera batch', async () => {
    const uiToggles: boolean[] = [];
    let settleQueries = 0;
    const cameraTargets: number[][] = [];
    const screenshotTimeouts: number[] = [];
    // Minimal valid 1x1 PNG header + bytes so pngExtent passes.
    const fakePng = new Uint8Array(24);
    fakePng.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82], 0);
    new DataView(fakePng.buffer).setUint32(16, 1280);
    new DataView(fakePng.buffer).setUint32(20, 720);
    const outputDir = await mkdtemp(join(tmpdir(), 'look-batch-'));
    const driver = {
      execution: {
        kind: 'page',
        realm: {
          waitForFunction: () => Promise.resolve(),
          evaluate: (_fn: unknown, arg?: { readonly value?: boolean }) => {
            if (typeof arg?.value === 'boolean') uiToggles.push(arg.value);
            return Promise.resolve();
          },
          screenshot: (opts: { readonly timeout: number }) => {
            screenshotTimeouts.push(opts.timeout);
            return Promise.resolve(Buffer.from(fakePng));
          },
        },
        ownerPage: {
          viewportSize: () => ({ width: 1280, height: 720 }),
          setViewportSize: () => Promise.resolve(),
        },
      },
      outputDir,
      nextFrame: () => Promise.resolve(),
      cameraControl: () => Promise.resolve('game'),
      setCamera: (pose: { readonly target: number[] }) => {
        cameraTargets.push(pose.target);
        return Promise.resolve();
      },
      releaseCamera: () => Promise.resolve(),
      temporalSettleFrames: () => {
        settleQueries += 1;
        return Promise.resolve(2);
      },
    } as unknown as LookDriver;
    const cameras = [0, 1, 2, 3].map((i) => ({
      name: `shot-${i + 1}`,
      position: [0, 2, 5 + i] as [number, number, number],
      target: [0, 1, -i] as [number, number, number],
    }));
    const result = await lookAtLive(driver, { cameras, hideUi: true }, 60_000, 90_000);
    expect(result.views).toHaveLength(4);
    expect(cameraTargets).toHaveLength(4);
    expect(settleQueries).toBe(1);
    expect(uiToggles).toEqual([true, false]);
    // 4 views x 30s per view = 120s budget (> 60s default single-view cap).
    expect(screenshotTimeouts[0]).toBeGreaterThan(90_000);
  });

  it('uses batched waitForFrames when available and skips redundant setViewportSize when unchanged', async () => {
    const fakePng = new Uint8Array(24);
    fakePng.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82], 0);
    new DataView(fakePng.buffer).setUint32(16, 1280);
    new DataView(fakePng.buffer).setUint32(20, 720);
    const outputDir = await mkdtemp(join(tmpdir(), 'look-batched-frames-'));
    const batchedCounts: number[] = [];
    let nextFrameCalls = 0;
    const resizeCalls: Array<{ width: number; height: number }> = [];
    const driver = {
      execution: {
        kind: 'page',
        realm: {
          waitForFunction: () => Promise.resolve(),
          evaluate: () => Promise.resolve(),
          screenshot: () => Promise.resolve(Buffer.from(fakePng)),
        },
        ownerPage: {
          viewportSize: () => ({ width: 1280, height: 720 }),
          setViewportSize: (size: { width: number; height: number }) => {
            resizeCalls.push(size);
            return Promise.resolve();
          },
        },
      },
      outputDir,
      nextFrame: () => {
        nextFrameCalls += 1;
        return Promise.resolve();
      },
      waitForFrames: (count: number) => {
        batchedCounts.push(count);
        return Promise.resolve();
      },
      cameraControl: () => Promise.resolve('game'),
      setCamera: () => Promise.resolve(),
      releaseCamera: () => Promise.resolve(),
      temporalSettleFrames: () => Promise.resolve(16),
    } as unknown as LookDriver;

    const result = await lookAtLive(
      driver,
      {
        viewports: [{ width: 1280, height: 720 }],
        cameras: [
          { name: 'a', position: [0, 2, 5], target: [0, 1, 0] },
          { name: 'b', position: [3, 2, 5], target: [0, 1, 0] },
        ],
      },
      60_000,
      90_000,
    );
    expect(result.views).toHaveLength(2);
    expect(result.settleFrames).toBe(16);
    // View 1 probes 2 frames to verify fast GPU timing, then waits remaining 16; view 2 waits all 18 in one batch.
    expect(batchedCounts).toEqual([2, 16, 18]);
    expect(nextFrameCalls).toBe(0);
    // Requested viewport matched current 1280x720, so zero redundant resize calls occurred.
    expect(resizeCalls).toEqual([]);
  });

  it('writes camera.file relative paths, supports --flat-names collision suffixes, and honors explicit settleFrames', async () => {
    const fakePng = new Uint8Array(24);
    fakePng.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82], 0);
    new DataView(fakePng.buffer).setUint32(16, 1280);
    new DataView(fakePng.buffer).setUint32(20, 720);
    const outputDir = await mkdtemp(join(tmpdir(), 'look-names-'));
    const batchedCounts: number[] = [];
    let temporalQueries = 0;
    const driver = {
      execution: {
        kind: 'page',
        realm: {
          waitForFunction: () => Promise.resolve(),
          evaluate: () => Promise.resolve(),
          screenshot: () => Promise.resolve(Buffer.from(fakePng)),
        },
        ownerPage: {
          viewportSize: () => ({ width: 1280, height: 720 }),
          setViewportSize: () => Promise.resolve(),
        },
      },
      outputDir,
      nextFrame: () => Promise.resolve(),
      waitForFrames: (count: number) => {
        batchedCounts.push(count);
        return Promise.resolve();
      },
      cameraControl: () => Promise.resolve('game'),
      setCamera: () => Promise.resolve(),
      releaseCamera: () => Promise.resolve(),
      temporalSettleFrames: () => {
        temporalQueries += 1;
        return Promise.resolve(16);
      },
    } as unknown as LookDriver;

    const result = await lookAtLive(
      driver,
      {
        flatNames: true,
        settleFrames: 3,
        cameras: [
          { name: 'hero', position: [0, 2, 5], target: [0, 1, 0] },
          { name: 'hero', position: [2, 2, 5], target: [0, 1, 0] },
          { name: 'nested', file: 'angles/closeup', position: [1, 1, 2], target: [0, 1, 0] },
        ],
      },
      60_000,
      90_000,
    );
    expect(result.settleFrames).toBe(3);
    expect(temporalQueries).toBe(0);
    expect(batchedCounts).toEqual([5, 5, 5]);
    expect(result.views.map((view) => view.screenshot)).toEqual([
      join(outputDir, 'hero.png'),
      join(outputDir, 'hero-2.png'),
      join(outputDir, 'angles', 'closeup.png'),
    ]);
  });

  it('caps settleFrames under 3s on severely slow frames (>= 200ms/frame) while preserving minimum 2 extra frames', async () => {
    const fakePng = new Uint8Array(24);
    fakePng.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82], 0);
    new DataView(fakePng.buffer).setUint32(16, 1280);
    new DataView(fakePng.buffer).setUint32(20, 720);
    const outputDir = await mkdtemp(join(tmpdir(), 'look-slow-settle-'));
    const batchedCounts: number[] = [];
    let perfClock = 1_000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => perfClock);
    try {
      const driver = {
        execution: {
          kind: 'page',
          realm: {
            waitForFunction: () => Promise.resolve(),
            evaluate: () => Promise.resolve(),
            screenshot: () => Promise.resolve(Buffer.from(fakePng)),
          },
          ownerPage: {
            viewportSize: () => ({ width: 1280, height: 720 }),
            setViewportSize: () => Promise.resolve(),
          },
        },
        outputDir,
        nextFrame: () => Promise.resolve(),
        waitForFrames: (count: number) => {
          batchedCounts.push(count);
          // Simulate 500ms per frame (software WebGPU): 2 probe frames take 1000ms.
          perfClock += count * 500;
          return Promise.resolve();
        },
        cameraControl: () => Promise.resolve('game'),
        setCamera: () => Promise.resolve(),
        releaseCamera: () => Promise.resolve(),
        temporalSettleFrames: () => Promise.resolve(16),
      } as unknown as LookDriver;

      const result = await lookAtLive(
        driver,
        {
          cameras: [
            { name: 'a', position: [0, 2, 5], target: [0, 1, 0] },
            { name: 'b', position: [3, 2, 5], target: [0, 1, 0] },
          ],
        },
        60_000,
        90_000,
      );
      // 3000ms / 500ms = 6 settle frames instead of 16.
      expect(result.settleFrames).toBe(6);
      expect(batchedCounts).toEqual([2, 6, 8]);
    } finally {
      perfSpy.mockRestore();
    }
  });
});
