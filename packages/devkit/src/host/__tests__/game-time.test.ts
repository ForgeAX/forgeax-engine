import { describe, expect, it } from 'vitest';
import type { PlayClockApp } from '../../play-clock.js';
import { createGameTimeControl } from '../game-time.js';

const STEP = 1 / 60;

function fakeApp(refuse: (call: number) => 'credit' | 'state' | undefined = () => undefined) {
  const log: string[] = [];
  const deltas: number[] = [];
  const rendered: number[] = [];
  let calls = 0;
  let paused = false;
  const app: PlayClockApp = {
    pause() {
      if (paused) return { ok: false };
      paused = true;
      log.push('pause');
      return { ok: true };
    },
    resume() {
      paused = false;
      log.push('resume');
      return { ok: true };
    },
    stepFrame(delta, options) {
      calls += 1;
      const reason = refuse(calls);
      if (reason !== undefined)
        return { ok: false, error: { code: 'app-dispatch-refused', detail: { reason } } };
      deltas.push(delta);
      if (options.render) rendered.push(deltas.length);
      return { ok: true };
    },
  };
  return { app, log, deltas, rendered };
}

function fakeEnvironment() {
  let now = 1000;
  let idles = 0;
  return {
    environment: {
      now: () => now,
      async delay(ms: number) {
        now += ms;
      },
      async idle() {
        idles += 1;
      },
    },
    pass(ms: number) {
      now += ms;
    },
    idles: () => idles,
  };
}

describe('game time control', () => {
  it('advances whole frames with the remainder last, renders the last frame and resumes the App', async () => {
    const { app, log, deltas, rendered } = fakeApp();
    const time = createGameTimeControl(fakeEnvironment().environment);

    const result = await time.advance(app, {
      seconds: 2.5 * STEP,
      stepSeconds: STEP,
      timeoutMs: 1,
    });

    expect(result).toEqual({ ok: true, frames: 3 });
    expect(deltas[0]).toBe(STEP);
    expect(deltas[1]).toBe(STEP);
    expect(deltas[2]).toBeCloseTo(0.5 * STEP, 12);
    expect(rendered).toEqual([3]);
    expect(log).toEqual(['pause', 'resume']);
  });

  it('renders every frame on request', async () => {
    const { app, rendered } = fakeApp();
    const time = createGameTimeControl(fakeEnvironment().environment);

    await time.advance(app, { seconds: 3 * STEP, stepSeconds: STEP, timeoutMs: 1, render: true });

    expect(rendered).toEqual([1, 2, 3]);
  });

  it('retries a step refused for credit once the page is idle', async () => {
    const { app, deltas } = fakeApp((call) => (call === 2 ? 'credit' : undefined));
    const page = fakeEnvironment();
    const time = createGameTimeControl(page.environment);

    const result = await time.advance(app, { seconds: 2 * STEP, stepSeconds: STEP, timeoutMs: 50 });

    expect(result).toEqual({ ok: true, frames: 2 });
    expect(deltas).toHaveLength(2);
    expect(page.idles()).toBe(1);
  });

  it('reports the refusal and the frames stepped, and still resumes the App', async () => {
    const { app, log } = fakeApp((call) => (call === 2 ? 'state' : undefined));
    const time = createGameTimeControl(fakeEnvironment().environment);

    const result = await time.advance(app, { seconds: 3 * STEP, stepSeconds: STEP, timeoutMs: 50 });

    expect(result).toEqual({
      ok: false,
      frames: 1,
      error: 'app-dispatch-refused {"reason":"state"}',
    });
    expect(log).toEqual(['pause', 'resume']);
  });

  it('stops retrying a credit refusal after the timeout', async () => {
    const page = fakeEnvironment();
    const { app } = fakeApp(() => {
      page.pass(30);
      return 'credit';
    });
    const time = createGameTimeControl(page.environment);

    const result = await time.advance(app, { seconds: STEP, stepSeconds: STEP, timeoutMs: 50 });

    expect(result).toEqual({
      ok: false,
      frames: 0,
      error: 'app-dispatch-refused {"reason":"credit"}',
    });
    expect(page.idles()).toBe(1);
  });

  it('reads, steps and stops a page without a clock', async () => {
    const { app } = fakeApp();
    const time = createGameTimeControl(fakeEnvironment().environment);

    expect(time.clock(app, undefined)).toEqual({ running: false });
    expect(time.clock(app, { action: 'status' })).toEqual({ running: false });
    expect(await time.clock(app, { action: 'step', frames: 2 })).toEqual({
      running: false,
      error: 'the play clock is not started',
    });
    expect(time.clock(app, { action: 'stop' })).toEqual({ running: false });
  });

  it('starts one clock at a time, steps it and returns its final status on stop', async () => {
    const { app, log, deltas } = fakeApp();
    const time = createGameTimeControl(fakeEnvironment().environment);

    expect(time.clock(app, { action: 'start', scale: 4, stepSeconds: STEP })).toMatchObject({
      running: true,
      scale: 4,
      frames: 0,
    });
    expect(await time.clock(app, { action: 'step', frames: 3 })).toMatchObject({
      running: true,
      frames: 3,
      checks: 1,
    });
    expect(deltas).toEqual([STEP, STEP, STEP]);

    // A second start stops the first clock, which resumes the App before the new one pauses it.
    expect(time.clock(app, { action: 'start', scale: 2, stepSeconds: STEP })).toMatchObject({
      running: true,
      scale: 2,
      frames: 0,
    });
    expect(log).toEqual(['pause', 'resume', 'pause']);

    expect(time.clock(app, { action: 'stop' })).toMatchObject({ running: false, scale: 2 });
    expect(log).toEqual(['pause', 'resume', 'pause', 'resume']);
    expect(time.clock(app, { action: 'status' })).toEqual({ running: false });
  });

  it('suspends a running clock during an advance and credits it with the stepped time', async () => {
    const { app, log } = fakeApp();
    const time = createGameTimeControl(fakeEnvironment().environment);
    time.clock(app, { action: 'start', scale: 1, stepSeconds: STEP });
    await time.clock(app, { action: 'step', frames: 2 });

    const result = await time.advance(app, { seconds: 3 * STEP, stepSeconds: STEP, timeoutMs: 1 });

    expect(result).toEqual({ ok: true, frames: 3 });
    // The clock keeps the App paused: the advance neither pauses nor resumes it.
    expect(log).toEqual(['pause']);
    const status = time.clock(app, { action: 'status' });
    expect(status).toMatchObject({ running: true, frames: 2 });
    expect((status as { gameSeconds: number }).gameSeconds).toBeCloseTo(5 * STEP, 12);
  });

  it('serializes explicit advance ahead of a later clock step during a credit wait (20, 20, 10 ms)', async () => {
    let blockCredit = true;
    const { app, log, deltas, rendered } = fakeApp(() => (blockCredit ? 'credit' : undefined));
    const idleWaiters: Array<() => void> = [];
    let now = 1000;
    const time = createGameTimeControl({
      now: () => now,
      async delay(ms) {
        now += ms;
      },
      idle() {
        return new Promise<void>((resolve) => {
          idleWaiters.push(resolve);
        });
      },
    });

    time.clock(app, { action: 'start', scale: 4, stepSeconds: 0.01 });
    const advancePromise = time.advance(app, {
      seconds: 0.04,
      stepSeconds: 0.02,
      timeoutMs: 500,
    });
    // Wait a microtask so advance reaches its first credit wait and holds idle().
    await Promise.resolve();
    expect(idleWaiters).toHaveLength(1);

    const stepPromise = time.clock(app, { action: 'step', frames: 1 });
    await Promise.resolve();
    expect(deltas).toEqual([]);

    blockCredit = false;
    idleWaiters.shift()?.();

    const [advanceResult, stepStatus] = await Promise.all([advancePromise, stepPromise]);
    expect(advanceResult).toEqual({ ok: true, frames: 2 });
    expect(deltas).toEqual([0.02, 0.02, 0.01]);
    expect(rendered).toEqual([2, 3]);
    expect(stepStatus).toMatchObject({ running: true, frames: 1 });
    expect((stepStatus as { gameSeconds: number }).gameSeconds).toBeCloseTo(0.05, 12);
    expect(log).toEqual(['pause']);
  });

  it('serializes a clock step ahead of a later explicit advance during a credit wait (10, 20, 20 ms)', async () => {
    let blockCredit = true;
    const { app, log, deltas, rendered } = fakeApp(() => (blockCredit ? 'credit' : undefined));
    const idleWaiters: Array<() => void> = [];
    let now = 1000;
    const time = createGameTimeControl({
      now: () => now,
      async delay(ms) {
        now += ms;
      },
      idle() {
        return new Promise<void>((resolve) => {
          idleWaiters.push(resolve);
        });
      },
    });

    time.clock(app, { action: 'start', scale: 4, stepSeconds: 0.01 });
    const stepPromise = time.clock(app, { action: 'step', frames: 1 });
    await Promise.resolve();
    await Promise.resolve();
    expect(idleWaiters).toHaveLength(1);

    const advancePromise = time.advance(app, {
      seconds: 0.04,
      stepSeconds: 0.02,
      timeoutMs: 500,
    });
    await Promise.resolve();
    expect(deltas).toEqual([]);

    blockCredit = false;
    idleWaiters.shift()?.();

    const [stepStatus, advanceResult] = await Promise.all([stepPromise, advancePromise]);
    expect(stepStatus).toMatchObject({ running: true, frames: 1 });
    expect(advanceResult).toEqual({ ok: true, frames: 2 });
    expect(deltas).toEqual([0.01, 0.02, 0.02]);
    expect(rendered).toEqual([1, 3]);
    const finalStatus = time.clock(app, { action: 'status' });
    expect((finalStatus as { gameSeconds: number }).gameSeconds).toBeCloseTo(0.05, 12);
    expect(log).toEqual(['pause']);
  });

  it('keeps the queue moving after an advance failure and after a clock failure', async () => {
    // 1) Advance fails on its second step; a queued clock step still runs after it.
    {
      const { app, deltas } = fakeApp((call) => (call === 2 ? 'state' : undefined));
      const time = createGameTimeControl(fakeEnvironment().environment);
      time.clock(app, { action: 'start', scale: 4, stepSeconds: 0.01 });

      const advancePromise = time.advance(app, {
        seconds: 0.04,
        stepSeconds: 0.02,
        timeoutMs: 100,
      });
      const stepPromise = time.clock(app, { action: 'step', frames: 1 });

      const [advanceResult, stepStatus] = await Promise.all([advancePromise, stepPromise]);
      expect(advanceResult).toMatchObject({ ok: false, frames: 1 });
      expect(stepStatus).toMatchObject({ running: true, frames: 1 });
      expect(deltas).toEqual([0.02, 0.01]);
      expect((stepStatus as { gameSeconds: number }).gameSeconds).toBeCloseTo(0.03, 12);
    }

    // 2) Clock step fails and stops the clock; a queued advance pauses, steps and resumes once.
    {
      const { app, log, deltas } = fakeApp((call) => (call === 1 ? 'state' : undefined));
      const time = createGameTimeControl(fakeEnvironment().environment);
      time.clock(app, { action: 'start', scale: 4, stepSeconds: 0.01 });

      const stepPromise = time.clock(app, { action: 'step', frames: 1 });
      const advancePromise = time.advance(app, {
        seconds: 0.02,
        stepSeconds: 0.02,
        timeoutMs: 100,
      });

      const [stepStatus, advanceResult] = await Promise.all([stepPromise, advancePromise]);
      expect(stepStatus).toMatchObject({ running: false, frames: 0 });
      expect(advanceResult).toEqual({ ok: true, frames: 1 });
      expect(deltas).toEqual([0.02]);
      expect(log).toEqual(['pause', 'resume', 'pause', 'resume']);
    }
  });

  it('cancels an in-flight or queued advance cleanly without stalling later clock steps', async () => {
    let blockCredit = true;
    const { app, deltas } = fakeApp(() => (blockCredit ? 'credit' : undefined));
    const idleWaiters: Array<() => void> = [];
    let now = 1000;
    const time = createGameTimeControl({
      now: () => now,
      async delay(ms) {
        now += ms;
      },
      idle() {
        return new Promise<void>((resolve) => {
          idleWaiters.push(resolve);
        });
      },
    });

    time.clock(app, { action: 'start', scale: 4, stepSeconds: 0.01 });
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();

    const firstAdvance = time.advance(app, {
      seconds: 0.04,
      stepSeconds: 0.02,
      timeoutMs: 500,
      signal: firstAbort.signal,
    });
    const queuedAdvance = time.advance(app, {
      seconds: 0.02,
      stepSeconds: 0.02,
      timeoutMs: 500,
      signal: secondAbort.signal,
    });
    const clockStep = time.clock(app, { action: 'step', frames: 1 });

    await Promise.resolve();
    expect(idleWaiters).toHaveLength(1);

    // Abort the queued advance before its turn; it resolves immediately with 0 frames.
    secondAbort.abort('cancelled-in-queue');
    expect(await queuedAdvance).toEqual({
      ok: false,
      frames: 0,
      error: 'cancelled-in-queue',
    });

    // Abort the active advance while waiting on credit; then release credit so the clock step runs.
    blockCredit = false;
    firstAbort.abort('cancelled-in-flight');
    const [firstResult, stepStatus] = await Promise.all([firstAdvance, clockStep]);
    expect(firstResult).toEqual({ ok: false, frames: 0, error: 'cancelled-in-flight' });
    expect(stepStatus).toMatchObject({ running: true, frames: 1 });
    expect(deltas).toEqual([0.01]);
    expect((stepStatus as { gameSeconds: number }).gameSeconds).toBeCloseTo(0.01, 12);
  });

  it('handles stop and restart during in-flight waits without double resume', async () => {
    // 1) Stop while advance waits on credit: App stays paused until advance finishes, then resumes once.
    {
      let blockCredit = true;
      const { app, log, deltas } = fakeApp(() => (blockCredit ? 'credit' : undefined));
      const idleWaiters: Array<() => void> = [];
      let now = 1000;
      const time = createGameTimeControl({
        now: () => now,
        async delay(ms) {
          now += ms;
        },
        idle() {
          return new Promise<void>((resolve) => {
            idleWaiters.push(resolve);
          });
        },
      });

      time.clock(app, { action: 'start', scale: 4, stepSeconds: 0.01 });
      const advancePromise = time.advance(app, {
        seconds: 0.02,
        stepSeconds: 0.02,
        timeoutMs: 500,
      });
      await Promise.resolve();
      expect(idleWaiters).toHaveLength(1);

      expect(time.clock(app, { action: 'stop' })).toMatchObject({ running: false });
      expect(time.clock(app, { action: 'stop' })).toEqual({ running: false });
      // Still paused while advance owns the App.
      expect(log).toEqual(['pause']);

      blockCredit = false;
      idleWaiters.shift()?.();
      expect(await advancePromise).toEqual({ ok: true, frames: 1 });
      expect(deltas).toEqual([0.02]);
      expect(log).toEqual(['pause', 'resume']);
    }

    // 2) Restart while advance waits on credit: new clock step serializes behind advance, single resume on stop.
    {
      let blockCredit = true;
      const { app, log, deltas } = fakeApp(() => (blockCredit ? 'credit' : undefined));
      const idleWaiters: Array<() => void> = [];
      let now = 1000;
      const time = createGameTimeControl({
        now: () => now,
        async delay(ms) {
          now += ms;
        },
        idle() {
          return new Promise<void>((resolve) => {
            idleWaiters.push(resolve);
          });
        },
      });

      time.clock(app, { action: 'start', scale: 4, stepSeconds: 0.01 });
      const advancePromise = time.advance(app, {
        seconds: 0.02,
        stepSeconds: 0.02,
        timeoutMs: 500,
      });
      await Promise.resolve();
      expect(idleWaiters).toHaveLength(1);

      expect(time.clock(app, { action: 'start', scale: 2, stepSeconds: 0.015 })).toMatchObject({
        running: true,
        scale: 2,
      });
      const newStepPromise = time.clock(app, { action: 'step', frames: 1 });

      blockCredit = false;
      idleWaiters.shift()?.();
      const [advanceResult, newStepStatus] = await Promise.all([advancePromise, newStepPromise]);
      expect(advanceResult).toEqual({ ok: true, frames: 1 });
      expect(newStepStatus).toMatchObject({ running: true, frames: 1 });
      expect(deltas).toEqual([0.02, 0.015]);
      expect(log).toEqual(['pause']);

      time.clock(app, { action: 'stop' });
      expect(log).toEqual(['pause', 'resume']);
    }

    // 3) Stop while clock step waits on held credit: waiting step exits promptly with one resume.
    {
      const { app, log, deltas } = fakeApp(() => 'credit');
      let now = 1000;
      const time = createGameTimeControl({
        now: () => now,
        async delay(ms) {
          now += ms;
        },
        idle() {
          return new Promise<void>(() => {
            // Never resolves; stop() must wake and cancel the waiting step.
          });
        },
      });

      time.clock(app, { action: 'start', scale: 4, stepSeconds: 0.01 });
      const stepPromise = time.clock(app, { action: 'step', frames: 1 });
      await Promise.resolve();
      await Promise.resolve();

      time.clock(app, { action: 'stop' });
      const stepStatus = await stepPromise;
      expect(stepStatus).toMatchObject({ running: false, frames: 0 });
      expect(deltas).toEqual([]);
      expect(log).toEqual(['pause', 'resume']);
    }
  });

  it('releases ownership after an advance credit timeout so a queued clock step runs', async () => {
    let refuseAdvance = true;
    let now = 1000;
    const { app, deltas } = fakeApp(() => {
      if (refuseAdvance) {
        now += 30;
        return 'credit';
      }
      return undefined;
    });
    const time = createGameTimeControl({
      now: () => now,
      async delay(ms) {
        now += ms;
      },
      async idle() {
        // After the second refusal passes the 50 ms timeout, clear credit for the queued clock step.
        if (now > 1050) refuseAdvance = false;
      },
    });

    time.clock(app, { action: 'start', scale: 4, stepSeconds: 0.01 });
    const advancePromise = time.advance(app, {
      seconds: 0.02,
      stepSeconds: 0.02,
      timeoutMs: 50,
    });
    const stepPromise = time.clock(app, { action: 'step', frames: 1 });

    const [advanceResult, stepStatus] = await Promise.all([advancePromise, stepPromise]);
    expect(advanceResult).toEqual({
      ok: false,
      frames: 0,
      error: 'app-dispatch-refused {"reason":"credit"}',
    });
    expect(stepStatus).toMatchObject({ running: true, frames: 1 });
    expect(deltas).toEqual([0.01]);
    expect((stepStatus as { gameSeconds: number }).gameSeconds).toBeCloseTo(0.01, 12);
  });
});
