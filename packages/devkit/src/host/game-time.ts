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
  /** Optional cancellation signal for stopping a queued or in-flight advance. */
  readonly signal?: AbortSignal;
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
   * Serializes with the play clock so overlapping requests execute in arrival order;
   * a running play clock is suspended meanwhile and credited with the stepped time once.
   */
  advance(app: PlayClockApp, request: GameTimeAdvanceRequest): Promise<GameTimeAdvanceResult>;
  /** Starts, steps, stops or reads the page's play clock. */
  clock(
    app: PlayClockApp,
    request: GameClockRequest | undefined,
  ): GameClockStatus | Promise<PlayClockStatus>;
}

interface AppControl {
  queue: Promise<void>;
  pauseHolders: number;
  appPausedByUs: boolean;
}

function abortMessage(signal?: AbortSignal): string {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.message.length > 0) return reason.message;
  if (typeof reason === 'string' && reason.length > 0) return reason;
  return 'aborted';
}

function enqueue<T>(control: AppControl, task: () => Promise<T>): Promise<T> {
  const next = control.queue.then(task, task);
  control.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function acquirePause(app: PlayClockApp, control: AppControl): boolean {
  if (control.pauseHolders > 0) {
    if (!control.appPausedByUs) return false;
    control.pauseHolders += 1;
    return true;
  }
  if (!app.pause().ok) return false;
  control.pauseHolders = 1;
  control.appPausedByUs = true;
  return true;
}

function releasePause(app: PlayClockApp, control: AppControl): void {
  if (control.pauseHolders <= 0) return;
  control.pauseHolders -= 1;
  if (control.pauseHolders === 0 && control.appPausedByUs) {
    control.appPausedByUs = false;
    app.resume();
  }
}

function createLeasedApp(app: PlayClockApp, control: AppControl): PlayClockApp {
  let leased = false;
  return {
    pause() {
      if (leased) return { ok: false };
      if (!acquirePause(app, control)) return { ok: false };
      leased = true;
      return { ok: true };
    },
    resume() {
      if (!leased) return { ok: false };
      leased = false;
      releasePause(app, control);
      return { ok: true };
    },
    stepFrame(deltaSeconds, options) {
      return app.stepFrame(deltaSeconds, options);
    },
  };
}

function waitIdle(environment: PlayClockEnvironment, signal?: AbortSignal): Promise<boolean> {
  if (signal === undefined) {
    return environment.idle().then(() => true);
  }
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve, reject) => {
    const onAbort = () => {
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    environment.idle().then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve(!signal.aborted);
      },
      (cause: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(cause);
      },
    );
  });
}

export function createGameTimeControl(environment: PlayClockEnvironment): GameTimeControl {
  const controls = new WeakMap<PlayClockApp, AppControl>();
  const getControl = (app: PlayClockApp): AppControl => {
    let control = controls.get(app);
    if (control === undefined) {
      control = { queue: Promise.resolve(), pauseHolders: 0, appPausedByUs: false };
      controls.set(app, control);
    }
    return control;
  };
  let playClock: PlayClock | undefined;
  return {
    advance(app, { seconds, stepSeconds, timeoutMs, render = false, signal }) {
      if (signal?.aborted) {
        return Promise.resolve({ ok: false, frames: 0, error: abortMessage(signal) });
      }
      const control = getControl(app);
      const frames = Math.ceil(seconds / stepSeconds - 1e-9);
      const deadline = environment.now() + timeoutMs;
      let started = false;
      let cancelled = false;
      const queued = enqueue(control, async (): Promise<GameTimeAdvanceResult> => {
        if (cancelled || signal?.aborted) {
          return { ok: false, frames: 0, error: abortMessage(signal) };
        }
        started = true;
        const clock = playClock?.status().running === true ? playClock : undefined;
        const releaseClock = clock?.suspend();
        const acquiredPause = acquirePause(app, control);
        let stepped = 0;
        let steppedSeconds = 0;
        try {
          while (stepped < frames) {
            if (signal?.aborted) {
              return { ok: false, frames: stepped, error: abortMessage(signal) };
            }
            const delta = Math.min(stepSeconds, seconds - stepped * stepSeconds);
            const result = app.stepFrame(delta, { render: render || stepped === frames - 1 });
            if (result.ok) {
              stepped += 1;
              steppedSeconds += delta;
              continue;
            }
            if (result.error.detail?.reason !== 'credit' || environment.now() > deadline) {
              return {
                ok: false,
                frames: stepped,
                error: `${result.error.code} ${JSON.stringify(result.error.detail)}`,
              };
            }
            const resumed = await waitIdle(environment, signal);
            if (!resumed) {
              return { ok: false, frames: stepped, error: abortMessage(signal) };
            }
          }
          return { ok: true, frames: stepped };
        } finally {
          if (acquiredPause) releasePause(app, control);
          releaseClock?.(steppedSeconds);
        }
      });
      if (signal === undefined) return queued;
      return new Promise<GameTimeAdvanceResult>((resolve, reject) => {
        const onAbort = () => {
          cancelled = true;
          if (!started) {
            resolve({ ok: false, frames: 0, error: abortMessage(signal) });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        queued.then(
          (result) => {
            signal.removeEventListener('abort', onAbort);
            resolve(result);
          },
          (cause: unknown) => {
            signal.removeEventListener('abort', onAbort);
            reject(cause);
          },
        );
      });
    },
    clock(app, request) {
      if (request?.action === 'start') {
        playClock?.stop();
        const control = getControl(app);
        playClock = createPlayClock(
          createLeasedApp(app, control),
          request.scale,
          request.stepSeconds,
          environment,
        );
        return playClock.status();
      }
      if (request?.action === 'step') {
        const target = playClock;
        if (target === undefined) {
          return {
            running: false,
            error: 'the play clock is not started',
          };
        }
        const control = getControl(app);
        return enqueue(control, () => target.step(request.frames));
      }
      if (request?.action === 'stop') {
        const status = playClock?.stop();
        playClock = undefined;
        return status ?? { running: false };
      }
      return playClock?.status() ?? { running: false };
    },
  };
}
