import { diffMeshes, type MeshDiff } from '@forgeax/engine-modeling';
import type { JsonValue, ToolContribution } from '@forgeax/engine-tool-runtime';
import {
  CAPTURE_HEAP_ARG,
  CAPTURE_TIMEOUT_ARG,
  type CaptureFailure,
  type CaptureReport,
  type CaptureRequest,
  type CaptureResponse,
} from './protocol';
import {
  CAPTURE_SIDE_PROPS,
  captureSnapshotSide,
  defineModelingCommand,
  environmentOf,
  objSchema,
  type ToolEnvironment,
  toolFail,
} from './report';

/** Version tag of the `model.diff` report. */
export const MODEL_DIFF_REPORT = 'forgeax.model.diff/1';

/** One compared side: the request that selected it and what its build produced. */
export interface DiffSide {
  readonly source: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly session: number;
  readonly checkpoint?: string;
  readonly output?: string;
  readonly build: CaptureReport['build'];
}

/** `model.render` arguments that draw one side inside the shared frame. */
export interface DiffRenderArgs {
  readonly source: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly session: number;
  readonly checkpoint?: string;
  readonly frame: readonly number[];
}

export interface ModelDiffReport {
  readonly schema: typeof MODEL_DIFF_REPORT;
  readonly environment: ToolEnvironment;
  readonly a: DiffSide;
  readonly b: DiffSide;
  readonly diff: MeshDiff;
  /** The V-diff pair: render both with these arguments so they share one camera. */
  readonly render: {
    readonly frame: readonly number[];
    readonly a: DiffRenderArgs;
    readonly b: DiffRenderArgs;
  };
}

const argsSchema = objSchema(['source', 'against'], {
  ...CAPTURE_SIDE_PROPS,
  timeoutMs: CAPTURE_TIMEOUT_ARG,
  heapMb: CAPTURE_HEAP_ARG,
  against: {
    ...objSchema([], CAPTURE_SIDE_PROPS),
    description:
      'Side B as overrides of side A: other values (two parameter sets), another checkpoint, session or .pack.ts revision',
  },
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: 500,
    description: 'Differences listed (default 64); differencesTotal counts all',
  },
});

type Execute = (request: CaptureRequest) => Promise<CaptureResponse>;

/**
 * `model.diff`: capture two states (two parameter sets of a Pack, two checkpoints
 * or two source revisions) and report their structured difference plus the
 * `model.render` arguments of a shared-frame V-diff pair.
 */
export function modelDiffTool(
  request: (
    args: Record<string, unknown>,
  ) => CaptureRequest | { readonly ok: false; readonly error: CaptureFailure },
  capture: Execute,
  relative: <T>(value: T) => T,
): ToolContribution {
  return defineModelingCommand(
    {
      id: 'model.diff',
      title: 'Modeling diff',
      summary:
        'Re-runs a modeling Pack build for two states (--against overrides of values, checkpoint, session or source) and returns the forgeax.model.diff/1 report: count, volume, area and bounds deltas, faces unchanged/moved/added/removed per label and role, tag and material counts, Hausdorff distance, and the shared --frame for a V-diff model.render pair.',
      argsSchema,
      errors: [
        'tool-invalid-args',
        'model-selection-empty',
        'model-work-budget',
        'model-capture-failed',
      ],
    },
    async (args) => {
      const against = (args.against ?? {}) as Record<string, unknown>;
      const { against: _against, limit: _limit, ...sideA } = args;
      const sideB = { ...sideA, ...against };
      const reports: { report: CaptureReport; side: DiffSide; snapshot: Uint8Array }[] = [];
      for (const s of [sideA, sideB]) {
        const cap = await captureSnapshotSide(
          request,
          capture,
          s,
          'the capture returns the target state',
        );
        if (!cap.ok) return toolFail(cap.error);
        const { state, report: capReport } = cap;
        const output = capReport.sessions[state.session]?.output;
        reports.push({
          report: capReport,
          snapshot: state.snapshot,
          side: {
            source: String(s.source),
            values: (s.values ?? {}) as Record<string, unknown>,
            session: state.session,
            ...(state.checkpoint === undefined ? {} : { checkpoint: state.checkpoint }),
            ...(output === undefined ? {} : { output }),
            build: capReport.build,
          },
        });
      }
      const [a, b] = reports as [(typeof reports)[number], (typeof reports)[number]];
      const diff = diffMeshes(a.snapshot, b.snapshot, {
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      });
      if (!diff.ok) {
        return toolFail({
          code: diff.error.code,
          expected: diff.error.expected,
          hint: diff.error.hint,
        });
      }
      const frame = diff.value.bounds.frame;
      const renderArgs = (s: DiffSide): DiffRenderArgs => ({
        source: s.source,
        values: s.values,
        session: s.session,
        ...(s.checkpoint === undefined ? {} : { checkpoint: s.checkpoint }),
        frame,
      });
      const report: ModelDiffReport = {
        schema: MODEL_DIFF_REPORT,
        environment: environmentOf(),
        a: a.side,
        b: b.side,
        diff: diff.value,
        render: { frame, a: renderArgs(a.side), b: renderArgs(b.side) },
      };
      return { ok: true, value: relative(report) as unknown as JsonValue };
    },
  );
}
