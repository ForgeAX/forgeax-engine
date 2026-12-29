import type { CanvasInputBoundary } from '@forgeax/engine-input';
import { createRandomUuid } from '@forgeax/engine-types/internal/random-uuid';
import type { EngineWorkspaceCameraResult, EngineWorkspacePreview } from './workspace';

export const WORKSPACE_PLAY_INPUT_PROTOCOL = 'forgeax.view.play-input/1';

export interface WorkspaceCameraEventHandlers {
  readonly onPick?: (input: {
    readonly targetId: string;
    readonly x: number;
    readonly y: number;
  }) => void;
  readonly onFocus?: (input: { readonly targetId: string }) => void;
}

type PointerGesture = 'look' | 'pan' | 'orbit' | 'dolly';

const PITCH_LIMIT = Math.PI / 2 - 0.01;
const MIN_FLY_SPEED = 0.05;
const MAX_FLY_SPEED = 1024;
const WHEEL_COMMIT_DEBOUNCE_MS = 120;
const CLICK_DRAG_THRESHOLD_PX = 4;

function isTextInputTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Same camera transactions and selection intents, with input sampled in the game document. */
export function bindWorkspaceCameraEvents(
  canvas: HTMLCanvasElement,
  input: CanvasInputBoundary,
  target: EngineWorkspacePreview,
  handlers: WorkspaceCameraEventHandlers = {},
) {
  const win = canvas.ownerDocument.defaultView;
  const previousTabIndex = canvas.getAttribute('tabindex');
  if (previousTabIndex === null) canvas.tabIndex = 0;
  let interaction: { interactionId: string; expectedVersion: number } | undefined;
  let gesture: PointerGesture | undefined;
  let activePointerId: number | undefined;
  let clickCandidate: { pointerId: number; x: number; y: number; moved: boolean } | undefined;
  let flySpeed = 4;
  let shiftHeld = false;
  let wheelCommitTimer: ReturnType<typeof setTimeout> | undefined;
  const held = new Set<string>();
  let disposed = false;
  let queue = Promise.resolve();
  const identity = { targetId: target.target.targetId, clientId: 'engine-browser-tools' };

  const postToParent = (payload: Record<string, unknown>) => {
    try {
      if (win?.parent && win.parent !== win) {
        win.parent.postMessage({ protocol: WORKSPACE_PLAY_INPUT_PROTOCOL, ...payload }, '*');
      }
    } catch {
      /* Parent frame may be unavailable in standalone contexts. */
    }
  };

  const clearWheelTimer = () => {
    if (wheelCommitTimer !== undefined) {
      clearTimeout(wheelCommitTimer);
      wheelCommitTimer = undefined;
    }
  };

  const finish = async (abort = false) => {
    clearWheelTimer();
    held.clear();
    const current = interaction;
    interaction = undefined;
    if (!current) return;
    if (abort) await target.abortCameraInteraction?.({ ...identity, ...current });
    else await target.commitCamera?.({ ...identity, ...current, operationId: createRandomUuid() });
  };

  const enqueue = (run: () => unknown | Promise<unknown>) => {
    queue = queue
      .then(async () => {
        if (!disposed) await run();
      })
      .catch(async () => {
        gesture = undefined;
        activePointerId = undefined;
        await finish(true).catch(() => {});
      });
  };

  const ensureInteraction = async () => {
    if (interaction) return;
    const state = (await target.getCamera(identity)) as EngineWorkspaceCameraResult;
    const next = { interactionId: createRandomUuid(), expectedVersion: state.version ?? 0 };
    await target.beginCameraInteraction?.({
      ...identity,
      ...next,
      baseVersion: next.expectedVersion,
    });
    interaction = next;
  };

  const sample = (value: unknown) =>
    enqueue(async () => {
      await ensureInteraction();
      if (interaction)
        await target.updateCameraDraft?.({ ...identity, ...interaction, input: value });
    });

  const emitMoveVelocity = () => {
    const axes = [
      Number(held.has('KeyD')) - Number(held.has('KeyA')),
      Number(held.has('KeyE')) - Number(held.has('KeyQ')),
      Number(held.has('KeyS')) - Number(held.has('KeyW')),
    ];
    const length = Math.hypot(...axes) || 1;
    const speed = flySpeed * (shiftHeld ? 3 : 1);
    sample({ type: 'move', velocity: axes.map((value) => (value * speed) / length) });
  };

  const ownsPoint = (event: MouseEvent) => {
    const bounds = canvas.getBoundingClientRect();
    const width = bounds.width ?? bounds.right - bounds.left;
    const height = bounds.height ?? bounds.bottom - bounds.top;
    return (
      input.owner() === 'preview' &&
      width > 0 &&
      height > 0 &&
      event.clientX >= bounds.left &&
      event.clientX < bounds.right &&
      event.clientY >= bounds.top &&
      event.clientY < bounds.bottom
    );
  };

  const classifyGesture = (event: PointerEvent): PointerGesture | undefined => {
    if (event.button === 2) return event.altKey ? 'dolly' : 'look';
    if (event.button === 1) return 'pan';
    if (event.button === 0 && event.altKey) return 'orbit';
    return undefined;
  };

  const down = (event: PointerEvent) => {
    if (!ownsPoint(event)) return;
    const nextGesture = classifyGesture(event);
    if (nextGesture) {
      // Game UI overlays share this document. Observer camera gestures belong
      // to the canvas area even when the event's DOM target is that overlay.
      event.preventDefault();
      clearWheelTimer();
      clickCandidate = undefined;
      gesture = nextGesture;
      activePointerId = event.pointerId;
      canvas.focus({ preventScroll: true });
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        /* Synthetic pointer events may have no active capture target. */
      }
      enqueue(ensureInteraction);
      return;
    }
    if (event.button === 0 && !event.altKey) {
      canvas.focus({ preventScroll: true });
      clickCandidate = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        moved: false,
      };
    }
  };

  const move = (event: PointerEvent) => {
    if (clickCandidate && event.pointerId === clickCandidate.pointerId && !clickCandidate.moved) {
      if (
        Math.hypot(event.clientX - clickCandidate.x, event.clientY - clickCandidate.y) >
        CLICK_DRAG_THRESHOLD_PX
      ) {
        clickCandidate.moved = true;
      }
    }
    if (!gesture) return;
    if (activePointerId !== undefined && event.pointerId !== activePointerId) return;
    const dx = Number(event.movementX ?? 0);
    const dy = Number(event.movementY ?? 0);
    if (dx === 0 && dy === 0) return;
    if (gesture === 'look') {
      sample({ type: 'look', yaw: -dx * 0.003, pitch: -dy * 0.003, pitchLimit: PITCH_LIMIT });
    } else if (gesture === 'pan') {
      sample({ type: 'pan', x: -dx * 0.002, y: dy * 0.002, distance: 5 });
    } else if (gesture === 'orbit') {
      sample({
        type: 'orbit',
        yaw: -dx * 0.003,
        pitch: -dy * 0.003,
        pitchLimit: PITCH_LIMIT,
        distance: 5,
      });
    } else if (gesture === 'dolly') {
      sample({ type: 'dolly', amount: (dy - dx) * 0.003, distance: 5 });
    }
  };

  const up = (event: PointerEvent) => {
    if (clickCandidate && event.pointerId === clickCandidate.pointerId) {
      const candidate = clickCandidate;
      clickCandidate = undefined;
      if (!candidate.moved && event.button === 0 && !event.altKey && ownsPoint(event)) {
        const bounds = canvas.getBoundingClientRect();
        const width = bounds.width ?? bounds.right - bounds.left;
        const height = bounds.height ?? bounds.bottom - bounds.top;
        const backingW = canvas.width || width;
        const backingH = canvas.height || height;
        const x = ((event.clientX - bounds.left) / width) * backingW;
        const y = ((event.clientY - bounds.top) / height) * backingH;
        if (Number.isFinite(x) && Number.isFinite(y)) {
          const payload = { targetId: target.target.targetId, x, y };
          handlers.onPick?.(payload);
          postToParent({ kind: 'pick', ...payload });
        }
      }
    }
    if (!gesture) return;
    if (activePointerId !== undefined && event.pointerId !== activePointerId) return;
    gesture = undefined;
    activePointerId = undefined;
    if (held.size === 0) enqueue(() => finish());
  };

  const wheel = (event: WheelEvent) => {
    if (!ownsPoint(event)) return;
    event.preventDefault();
    const rawDeltaY =
      Number(event.deltaY ?? 0) * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1);
    if (!Number.isFinite(rawDeltaY) || rawDeltaY === 0) return;
    if (gesture === 'look') {
      flySpeed = clamp(flySpeed * Math.exp(-rawDeltaY * 0.002), MIN_FLY_SPEED, MAX_FLY_SPEED);
      if (held.size > 0) emitMoveVelocity();
      return;
    }
    clearWheelTimer();
    sample({ type: 'dolly', amount: clamp(rawDeltaY * 0.001, -4, 4), distance: 5 });
    if (!gesture && held.size === 0) {
      wheelCommitTimer = setTimeout(() => {
        wheelCommitTimer = undefined;
        if (!gesture && held.size === 0) enqueue(() => finish());
      }, WHEEL_COMMIT_DEBOUNCE_MS);
    }
  };

  const blur = () => {
    gesture = undefined;
    activePointerId = undefined;
    clickCandidate = undefined;
    shiftHeld = false;
    enqueue(() => finish(true));
  };

  const key = (event: KeyboardEvent) => {
    if (input.owner() !== 'preview' || isTextInputTarget(event.target)) return;
    if (event.key === 'Shift') {
      shiftHeld = event.type === 'keydown';
      if (held.size > 0) emitMoveVelocity();
      return;
    }
    if (
      event.type === 'keydown' &&
      !event.repeat &&
      !gesture &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.code === 'KeyF' || String(event.key).toLowerCase() === 'f')
    ) {
      event.preventDefault();
      const payload = { targetId: target.target.targetId };
      handlers.onFocus?.(payload);
      postToParent({ kind: 'focus', ...payload });
      return;
    }
    if (!['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE'].includes(event.code)) return;
    if (event.type === 'keydown') {
      if (event.repeat) return;
      event.preventDefault();
      clearWheelTimer();
      held.add(event.code);
      emitMoveVelocity();
    } else {
      if (!held.delete(event.code)) return;
      event.preventDefault();
      emitMoveVelocity();
      if (!gesture && held.size === 0) enqueue(() => finish());
    }
  };

  const menu = (event: MouseEvent) => {
    if (ownsPoint(event)) event.preventDefault();
  };

  win?.addEventListener('pointerdown', down, { capture: true });
  win?.addEventListener('pointermove', move, { capture: true });
  win?.addEventListener('pointerup', up, { capture: true });
  win?.addEventListener('wheel', wheel, { capture: true, passive: false });
  win?.addEventListener('contextmenu', menu, { capture: true });
  win?.addEventListener('blur', blur);
  win?.addEventListener('keydown', key, { capture: true });
  win?.addEventListener('keyup', key, { capture: true });
  return async () => {
    disposed = true;
    clearWheelTimer();
    win?.removeEventListener('pointerdown', down, { capture: true });
    win?.removeEventListener('pointermove', move, { capture: true });
    win?.removeEventListener('pointerup', up, { capture: true });
    win?.removeEventListener('wheel', wheel, { capture: true });
    win?.removeEventListener('contextmenu', menu, { capture: true });
    win?.removeEventListener('blur', blur);
    win?.removeEventListener('keydown', key, { capture: true });
    win?.removeEventListener('keyup', key, { capture: true });
    if (previousTabIndex === null) canvas.removeAttribute('tabindex');
    else canvas.setAttribute('tabindex', previousTabIndex);
    await queue;
    await finish(true);
  };
}
