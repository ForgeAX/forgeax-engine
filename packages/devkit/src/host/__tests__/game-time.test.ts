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
});
