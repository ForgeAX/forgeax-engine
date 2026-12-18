/**
 * Browser-visible render progress owned by the App frame loop.
 *
 * The Renderer already emits `frame-submitted` after its sole queue-submit
 * boundary. The canvas snapshot retains the latest submitted and completed
 * facts for late readers; events only notify current subscribers. They cross
 * open shadow roots so the stable page startup cover can observe its canvas.
 */

import { freezeSubmittedEditorAssistanceFrame } from '@forgeax/engine-render/internal/host-data';
import {
  freezeSubmittedDisplayMapping,
  type SubmittedDisplayMapping,
} from '@forgeax/engine-runtime/picking';
import { loadTimelineNow, recordLoadTimeline } from '@forgeax/engine-types';

export const FORGEAX_FRAME_SUBMITTED_EVENT = 'forgeax:frame-submitted';
export const FORGEAX_FRAME_COMPLETED_EVENT = 'forgeax:frame-completed';
/** A synchronous canvas handoff; the callback never crosses Worker or RPC transport. */
export const FORGEAX_FRAME_RETAIN_EVENT = 'forgeax:frame-retain';
export interface BrowserFrameRetentionRequest {
  readonly frameId: number;
  readonly accept: (release: () => void) => void;
}

/** Hold the submitted picture at an input edge until its asynchronous query settles. */
export function retainBrowserFrameSubmitted(
  canvas: HTMLCanvasElement,
  frameId: number,
): (() => void) | undefined {
  let release: (() => void) | undefined;
  canvas.dispatchEvent?.(
    new CustomEvent<BrowserFrameRetentionRequest>(FORGEAX_FRAME_RETAIN_EVENT, {
      detail: {
        frameId,
        accept: (held) => {
          release = held;
        },
      },
    }),
  );
  return release;
}

export type FrameReceiptEvidence = Pick<
  import('@forgeax/engine-render').FrameReceipt,
  'shadowWorkload' | 'configurationRevision' | 'graphGeneration'
> & {
  readonly displayMapping?: SubmittedDisplayMapping;
};

export interface BrowserFrameSubmitted extends FrameReceiptEvidence {
  readonly presentation?: import('@forgeax/engine-render').FramePresentation;
  readonly editorAssistance?: import('@forgeax/engine-render').SubmittedEditorAssistanceFrame;
  readonly frameId: number;
  readonly deviceGeneration: number;
  /**
   * Render Worker cadence: milliseconds between the start of the previous
   * draw and this one on the Render Worker clock. Absent for the first draw
   * of a session and for in-process execution.
   */
  readonly renderDrawIntervalMs?: number;
  /**
   * CPU milliseconds for this frame's draw. The in-process App measures
   * the synchronous Renderer.draw call; the Render Worker measures draw
   * start to queue submission on its own clock.
   */
  readonly renderDrawCpuMs?: number;
  /**
   * Idle time waiting for this draw message: its arrival minus the end of the
   * previous draw turn; 0 when it arrived while that turn was still running.
   */
  readonly renderAwaitMs?: number;
  /** Draw start minus max(arrival, previous turn end): wait behind the serial drain. */
  readonly renderQueuedMs?: number;
  /** Engine Worker `world.update` milliseconds for the published frame. */
  readonly engineUpdateMs?: number;
  /** Engine Worker milliseconds waiting for publication credit before that update (0 = none). */
  readonly engineCreditWaitMs?: number;
  /** Render graphs compiled during this draw turn. */
  readonly renderGraphCompiles?: number;
  /**
   * Largest contributor to this frame's draw interval: `render-cpu` (previous
   * turn), `credit` / `simulation` (Engine credit wait / World update share of
   * the await), `publication` (rest of the await: Host admission, vsync,
   * transport) or `queue` (`renderQueuedMs`). Absent on the first draw.
   */
  readonly renderStallReason?: 'render-cpu' | 'credit' | 'simulation' | 'publication' | 'queue';
  /**
   * Bytes of the publication this frame drew: frame columns and transferred
   * asset buffers (see `renderPublicationBytes`). Absent for in-process execution.
   */
  readonly publicationBytes?: { readonly columns: number; readonly assets: number };
  /** World/session identity owned by the active App execution. */
  readonly worldIdentity?: string;
  /**
   * The in-process App loop forwards the exact receipt. Worker execution
   * transports the serializable mapping POD alongside frame identity because
   * a receipt's completion promise is not transferable; consumers must gate
   * receipt-bound work on the published frame.
   */
  readonly receipt?: import('@forgeax/engine-render').FrameReceipt;
}

export interface BrowserFrameCompleted extends Omit<FrameReceiptEvidence, 'graphGeneration'> {
  readonly frameId: number;
  readonly deviceGeneration: number;
  /** World/session identity owned by the active App execution. */
  readonly worldIdentity?: string;
  readonly presentation: import('@forgeax/engine-render').FramePresentation;
  readonly presentationPendingReason?: import('@forgeax/engine-render').FramePresentationPendingReason;
  /**
   * Render Worker milliseconds from queue submission to completion of this
   * frame (GPU completion plus in-order completion of earlier frames).
   * Absent for in-process execution.
   */
  readonly renderSubmitToCompleteMs?: number;
}

export interface BrowserFrameProgress {
  readonly submitted?: BrowserFrameSubmitted;
  readonly completed?: BrowserFrameCompleted;
}

declare global {
  interface HTMLCanvasElement {
    forgeaxFrameProgress?: BrowserFrameProgress;
  }
}

/**
 * Load timeline milestones per canvas and World: the first submitted frame
 * starts the span, the first completed frame and the first presented (`ready`)
 * frame end one each. A rebuilt World records its own milestones.
 */
interface FrameMilestones {
  world: string;
  firstSubmitted?: number;
  completed: boolean;
  presented: boolean;
}
const frameMilestones = new WeakMap<HTMLCanvasElement, FrameMilestones>();

function milestonesFor(canvas: HTMLCanvasElement, world: string | undefined): FrameMilestones {
  const key = world ?? '';
  let current = frameMilestones.get(canvas);
  if (current === undefined || current.world !== key) {
    current = { world: key, completed: false, presented: false };
    frameMilestones.set(canvas, current);
  }
  return current;
}

function recordFrameMilestone(canvas: HTMLCanvasElement, event: BrowserFrameCompleted): void {
  const milestones = milestonesFor(canvas, event.worldIdentity);
  const presented = event.presentation === 'ready';
  if (milestones.completed && (milestones.presented || !presented)) return;
  const end = loadTimelineNow();
  const start = milestones.firstSubmitted ?? end;
  const detail = { frameId: event.frameId, world: milestones.world };
  if (!milestones.completed) {
    milestones.completed = true;
    recordLoadTimeline('frame', 'first-completed-frame', start, end, undefined, detail);
  }
  if (presented && !milestones.presented) {
    milestones.presented = true;
    recordLoadTimeline('frame', 'first-presented-frame', start, end, undefined, detail);
  }
}

export function readBrowserFrameSubmitted(
  canvas: HTMLCanvasElement,
): BrowserFrameSubmitted | undefined {
  return canvas.forgeaxFrameProgress?.submitted;
}

export function readBrowserFrameCompleted(
  canvas: HTMLCanvasElement,
): BrowserFrameCompleted | undefined {
  return canvas.forgeaxFrameProgress?.completed;
}

export function resetBrowserFrameProgress(canvas: HTMLCanvasElement): void {
  delete canvas.forgeaxFrameProgress;
}

export function publishBrowserFrameSubmitted(
  canvas: HTMLCanvasElement,
  event: BrowserFrameSubmitted,
): void {
  const published = Object.freeze({
    ...event,
    ...(event.editorAssistance === undefined
      ? {}
      : { editorAssistance: freezeSubmittedEditorAssistanceFrame(event.editorAssistance) }),
    ...(event.configurationRevision === undefined
      ? {}
      : { configurationRevision: event.configurationRevision }),
    ...(event.presentation === undefined ? {} : { presentation: event.presentation }),
    ...(event.graphGeneration === undefined ? {} : { graphGeneration: event.graphGeneration }),
    ...(event.displayMapping === undefined
      ? {}
      : { displayMapping: freezeSubmittedDisplayMapping(event.displayMapping) }),
  });
  canvas.forgeaxFrameProgress = Object.freeze({
    ...canvas.forgeaxFrameProgress,
    submitted: published,
  });
  const milestones = milestonesFor(canvas, event.worldIdentity);
  milestones.firstSubmitted ??= loadTimelineNow();
  // Dawn-node smoke canvases expose only the drawing-buffer surface; browser
  // event dispatch is optional there, while the internal snapshot remains.
  if (typeof CustomEvent === 'function' && typeof canvas.dispatchEvent === 'function')
    canvas.dispatchEvent(
      new CustomEvent(FORGEAX_FRAME_SUBMITTED_EVENT, {
        detail: published,
        composed: true,
      }),
    );
}

/** Subscribe to immutable submitted-frame facts on a browser canvas. */
export function subscribeBrowserFrameSubmitted(
  canvas: HTMLCanvasElement,
  listener: (event: BrowserFrameSubmitted) => void,
): () => void {
  if (typeof canvas.addEventListener !== 'function') return () => undefined;
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<BrowserFrameSubmitted>).detail;
    if (detail === undefined) return;
    listener(detail);
  };
  canvas.addEventListener(FORGEAX_FRAME_SUBMITTED_EVENT, handler);
  return () => canvas.removeEventListener(FORGEAX_FRAME_SUBMITTED_EVENT, handler);
}

/** Publish only after the matching FrameReceipt completed successfully. */
export function publishBrowserFrameCompleted(
  canvas: HTMLCanvasElement,
  event: BrowserFrameCompleted,
): void {
  const published = Object.freeze({ ...event });
  canvas.forgeaxFrameProgress = Object.freeze({
    ...canvas.forgeaxFrameProgress,
    completed: published,
  });
  recordFrameMilestone(canvas, event);
  if (typeof CustomEvent === 'function' && typeof canvas.dispatchEvent === 'function')
    canvas.dispatchEvent(
      new CustomEvent(FORGEAX_FRAME_COMPLETED_EVENT, {
        detail: published,
        composed: true,
      }),
    );
}

/** Subscribe to immutable completed-frame facts on a browser canvas (check `event.presentation === 'ready'` for presented Render FPS). */
export function subscribeBrowserFrameCompleted(
  canvas: HTMLCanvasElement,
  listener: (event: BrowserFrameCompleted) => void,
): () => void {
  if (typeof canvas.addEventListener !== 'function') return () => undefined;
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<BrowserFrameCompleted>).detail;
    if (detail === undefined) return;
    listener(detail);
  };
  canvas.addEventListener(FORGEAX_FRAME_COMPLETED_EVENT, handler);
  return () => canvas.removeEventListener(FORGEAX_FRAME_COMPLETED_EVENT, handler);
}
