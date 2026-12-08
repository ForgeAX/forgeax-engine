import type { World } from '@forgeax/engine-ecs';
import type { CompiledRenderGraph, RenderGraphFrame } from '@forgeax/engine-render-graph';
import type { RendererFrameStage } from '../assembly/renderer-frame-transaction';
import type { FrameDiffuseGi } from '../record/frame-diffuse-gi';
import type { RenderFrameState } from '../record/frame-snapshot';
import type { GpuTimingCapture } from '../record/gpu-timing';
import type { RenderSystemInternals } from '../record/render-context';
import { recordFailureError } from '../render-system-record-attempt';
import { GiSubmissionCommitOrder, RenderGraphSettleOrder } from '../system-order';
import { requireGiSubmissions } from './gi-systems';
import { ViewRecorder, viewAccepted } from './render-views';
import { RenderCleanup, RenderCommit, renderSubmission } from './render-world';
import { addViewEachSystem } from './view-field';
import { requireViewOwner } from './view-settlement';

/** RenderCommit: accepted graph work publishes timing, GI and completion observers. */
export const RENDER_GRAPH_SUBMISSION_COMMIT_SYSTEM = 'render-graph-submission-commit';
/** RenderCleanup: abandoned or rejected graph work releases its timing capture. */
export const RENDER_GRAPH_SUBMISSION_ABORT_SYSTEM = 'render-graph-submission-abort';

/** One graph execution's submission-sensitive products; recording only stages them. */
export interface GraphSubmission {
  readonly frame: number;
  readonly graph?:
    | Pick<CompiledRenderGraph<RenderGraphFrame>, 'commitExecution' | 'discardExecution'>
    | undefined;
  readonly timing: GpuTimingCapture | undefined;
  readonly passTiming: RenderSystemInternals['gpuPassTimingCapture'];
  readonly gi: FrameDiffuseGi | undefined;
  /** Diagnostic observers of accepted work, never owners of history. */
  readonly onAccepted: (() => void) | undefined;
  submitted: boolean;
  rejectedStage: RendererFrameStage | undefined;
  settled: boolean;
}

/** Direct graph harnesses use the same settlement kernel without a view entity. */
export function commitGraphSubmission(
  internals: RenderSystemInternals,
  candidate: GraphSubmission,
): void {
  if (candidate.settled) return;
  candidate.settled = true;
  candidate.graph?.commitExecution();
  candidate.timing?.markSubmitted();
  if (candidate.gi !== undefined) requireGiSubmissions(internals).submitted.push(candidate.gi);
  candidate.onAccepted?.();
}

export function abortGraphSubmission(
  frameState: RenderFrameState,
  candidate: GraphSubmission,
): void {
  if (candidate.settled) return;
  candidate.settled = true;
  candidate.graph?.discardExecution();
  const stage = candidate.rejectedStage ?? 'submit';
  frameState.rejectedStage = stage;
  candidate.passTiming?.abort({ code: stage });
  candidate.timing?.discard();
}

/** Graph promotion precedes these products; every GI history consumer follows them. */
export function registerGraphSubmissionSystems(world: World): void {
  addViewEachSystem(world, RenderCommit, {
    name: RENDER_GRAPH_SUBMISSION_COMMIT_SYSTEM,
    after: [RenderGraphSettleOrder],
    before: [GiSubmissionCommitOrder],
    read: [ViewRecorder],
    each: (w, entity) => {
      const { internals, frameState } = requireViewOwner(w, entity);
      const candidate = frameState.graphSubmission;
      if (
        candidate?.frame !== renderSubmission(w).frame ||
        !candidate.submitted ||
        !viewAccepted(w, entity)
      )
        return;
      try {
        commitGraphSubmission(internals, candidate);
      } catch (cause) {
        internals.errorRegistry.fire(recordFailureError(cause));
      }
    },
  });
  addViewEachSystem(world, RenderCleanup, {
    name: RENDER_GRAPH_SUBMISSION_ABORT_SYSTEM,
    read: [ViewRecorder],
    each: (w, entity) => {
      const { internals, frameState } = requireViewOwner(w, entity);
      const candidate = frameState.graphSubmission;
      frameState.featureGraphReceipt = undefined;
      frameState.graphSubmission = undefined;
      if (candidate === undefined) return;
      try {
        abortGraphSubmission(frameState, candidate);
      } catch (cause) {
        internals.errorRegistry.fire(recordFailureError(cause));
      }
    },
  });
}
