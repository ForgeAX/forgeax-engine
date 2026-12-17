/**
 * Game time control of a development page: the explicit advance and the lockstep play
 * clock behind `project play`. The generated entry creates one control per page on a
 * development host and exposes it through `__forgeaxGameInspection`.
 */

import {
  createPlayClock,
  type PlayClock,
  type PlayClockApp,
  type PlayClockEnvironment,
  type PlayClockStatus,
} from '../play-clock.js';

export interface GameTimeAdvanceRequest {
  readonly seconds: number;
  readonly stepSeconds: number;
  /** Wall time a step may keep retrying while a frame is still in flight. */
  readonly timeoutMs: number;
  /** Render every stepped frame instead of only the last one. */
  readonly render?: boolean;
}

export interface GameTimeAdvanceResult {
  readonly ok: boolean;
  /** Frames stepped before the result. */
  readonly frames: number;
  readonly error?: string;
}

export type GameClockRequest =
  | { readonly action: 'start'; readonly scale: number; readonly stepSeconds: number }
  | { readonly action: 'step'; readonly frames: number }
  | { readonly action: 'status' | 'stop' };

/** A clock status, or the short form when the page has no clock. */
export type GameClockStatus =
  | PlayClockStatus
  | { readonly running: false; readonly error?: string };

export interface GameTimeControl {
  /**
   * Steps the paused App through `seconds` in frames of `stepSeconds`, then resumes it.
   * A running play clock is suspended meanwhile and credited with the stepped time.
   */
  advance(app: PlayClockApp, request: GameTimeAdvanceRequest): Promise<GameTimeAdvanceResult>;
  /** Starts, steps, stops or reads the page's play clock. */
  clock(
    app: PlayClockApp,
    request: GameClockRequest | undefined,
  ): GameClockStatus | Promise<PlayClockStatus>;
}

export function createGameTimeControl(environment: PlayClockEnvironment): GameTimeControl {
  let playClock: PlayClock | undefined;
  return {
    async advance(app, { seconds, stepSeconds, timeoutMs, render = false }) {
      const frames = Math.ceil(seconds / stepSeconds - 1e-9);
      const deadline = environment.now() + timeoutMs;
      const clock = playClock?.status().running === true ? playClock : undefined;
      const releaseClock = clock?.suspend();
      const paused = app.pause().ok && clock === undefined;
      let stepped = 0;
      let steppedSeconds = 0;
      try {
        while (stepped < frames) {
          const delta = Math.min(stepSeconds, seconds - stepped * stepSeconds);
          const result = app.stepFrame(delta, { render: render || stepped === frames - 1 });
          if (result.ok) {
            stepped += 1;
            steppedSeconds += delta;
            continue;
          }
          if (result.error.detail?.reason !== 'credit' || environment.now() > deadline)
            return {
              ok: false,
              frames: stepped,
              error: `${result.error.code} ${JSON.stringify(result.error.detail)}`,
            };
          await environment.idle();
        }
        return { ok: true, frames: stepped };
      } finally {
        if (paused) app.resume();
        releaseClock?.(steppedSeconds);
      }
    },
    clock(app, request) {
      if (request?.action === 'start') {
        playClock?.stop();
        playClock = createPlayClock(app, request.scale, request.stepSeconds, environment);
        return playClock.status();
      }
      if (request?.action === 'step')
        return (
          playClock?.step(request.frames) ?? {
            running: false,
            error: 'the play clock is not started',
          }
        );
      if (request?.action === 'stop') {
        const status = playClock?.stop();
        playClock = undefined;
        return status ?? { running: false };
      }
      return playClock?.status() ?? { running: false };
    },
  };
}
