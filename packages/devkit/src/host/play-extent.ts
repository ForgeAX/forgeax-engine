const FORGEAX_FRAME_SUBMITTED_EVENT = 'forgeax:frame-submitted';
const FORGEAX_FRAME_COMPLETED_EVENT = 'forgeax:frame-completed';

export interface WorkspacePlayExtentCanvas {
  readonly width: number;
  readonly height: number;
  readonly forgeaxFrameProgress?: {
    readonly submitted?: {
      readonly worldIdentity?: string;
      readonly displayMapping?: {
        readonly camera?: unknown;
        readonly width: number;
        readonly height: number;
      };
    };
    readonly completed?: {
      readonly worldIdentity?: string;
      readonly presentation?: string;
    };
  };
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export interface WorkspacePlayFirstFrameOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * Wait until the Play canvas has completed at least one frame with
 * `presentation === 'ready'` for the expected World identity so `play.phase`
 * does not transition to `'running'` while the startup cover is still waiting.
 */
export async function waitForWorkspacePlayFirstFrame(
  canvas: WorkspacePlayExtentCanvas,
  worldIdentity: string,
  options: WorkspacePlayFirstFrameOptions = {},
): Promise<boolean> {
  const isReady = (detail?: { readonly worldIdentity?: string; readonly presentation?: string }) =>
    detail !== undefined &&
    detail.worldIdentity === worldIdentity &&
    detail.presentation === 'ready';
  if (isReady(canvas.forgeaxFrameProgress?.completed)) return true;
  if (options.signal?.aborted) return false;
  const timeoutMs = options.timeoutMs ?? 60_000;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      canvas.removeEventListener(FORGEAX_FRAME_COMPLETED_EVENT, onCompleted);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(ready);
    };
    const onCompleted = (event: Event) => {
      const detail = (
        event as CustomEvent<{ readonly worldIdentity?: string; readonly presentation?: string }>
      ).detail;
      if (isReady(detail) || isReady(canvas.forgeaxFrameProgress?.completed)) finish(true);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    canvas.addEventListener(FORGEAX_FRAME_COMPLETED_EVENT, onCompleted);
    options.signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface WorkspacePlayExtentOptions {
  readonly headed?: boolean;
  readonly timeoutMs?: number;
  readonly settleFrames?: number;
  readonly scheduleFrame?: (callback: (time: number) => void) => number;
  readonly cancelFrame?: (id: number) => void;
}

/**
 * Wait briefly on headed Play surfaces so initial iframe CSS layout settles
 * and the renderer submits a display frame whose extent matches the live
 * canvas drawing buffer before `play ready` resolves.
 */
export async function waitForWorkspacePlayExtentFrame(
  canvas: WorkspacePlayExtentCanvas,
  worldIdentity: string,
  syncCanvas: () => void,
  options: WorkspacePlayExtentOptions = {},
): Promise<{ readonly width: number; readonly height: number }> {
  syncCanvas();
  if (options.headed === false) {
    return { width: canvas.width, height: canvas.height };
  }

  const timeoutMs = options.timeoutMs ?? 2_500;
  const settleFrames = Math.max(0, options.settleFrames ?? 2);
  const schedule =
    options.scheduleFrame ??
    (typeof globalThis.requestAnimationFrame === 'function'
      ? (cb: (time: number) => void) => globalThis.requestAnimationFrame(cb)
      : (cb: (time: number) => void) => Number(setTimeout(() => cb(Date.now()), 16)));
  const cancel =
    options.cancelFrame ??
    (typeof globalThis.cancelAnimationFrame === 'function'
      ? (id: number) => globalThis.cancelAnimationFrame(id)
      : (id: number) => clearTimeout(id));

  const isAligned = (): boolean => {
    syncCanvas();
    if (canvas.width <= 0 || canvas.height <= 0) return false;
    const submitted = canvas.forgeaxFrameProgress?.submitted;
    if (submitted === undefined) return false;
    if (submitted.worldIdentity !== worldIdentity) return false;
    const mapping = submitted.displayMapping;
    if (mapping?.camera === undefined) return false;
    return mapping.width === canvas.width && mapping.height === canvas.height;
  };

  return new Promise((resolve) => {
    let done = false;
    let settledLayoutTicks = 0;
    let rafId: number | undefined;

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (rafId !== undefined) cancel(rafId);
      canvas.removeEventListener(FORGEAX_FRAME_SUBMITTED_EVENT, onFrame);
      syncCanvas();
      resolve({ width: canvas.width, height: canvas.height });
    };

    const check = () => {
      if (done) return;
      if (settledLayoutTicks >= settleFrames && isAligned()) {
        finish();
      }
    };

    const onFrame = () => {
      check();
    };

    const onAnimationFrame = () => {
      rafId = undefined;
      if (done) return;
      syncCanvas();
      if (settledLayoutTicks < settleFrames) {
        settledLayoutTicks += 1;
      }
      if (settledLayoutTicks >= settleFrames && isAligned()) {
        finish();
        return;
      }
      rafId = schedule(onAnimationFrame);
    };

    const timer = setTimeout(finish, timeoutMs);
    canvas.addEventListener(FORGEAX_FRAME_SUBMITTED_EVENT, onFrame);
    if (settleFrames === 0 && isAligned()) {
      finish();
      return;
    }
    rafId = schedule(onAnimationFrame);
  });
}
