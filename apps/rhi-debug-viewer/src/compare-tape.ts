import {
  compareTapes,
  type ReplayComparison,
  type ReplaySession,
  type TapeDiffResult,
} from '@forgeax/engine-rhi-debug';
import { loadTapeFromFile } from './tape-source';
import { openViewerReplay, type ViewerReplay } from './viewer-context';
import { buildViewerModel, type ViewerModel } from './viewer-model';

export interface TapeComparisonSummary {
  readonly baselineName: string;
  readonly visual: TapeDiffResult | null;
  readonly timing: ReplayComparison | null;
  readonly timingError: string | null;
}

export async function compareBaselineFileWithCurrent(input: {
  readonly baselineFile: File;
  readonly currentModel: ViewerModel;
  readonly currentReplay: ViewerReplay;
  readonly openReplay?: typeof openViewerReplay;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly ok: true; readonly value: TapeComparisonSummary }
  | { readonly ok: false; readonly error: string }
> {
  const loaded = await loadTapeFromFile(input.baselineFile);
  if (!loaded.ok) return { ok: false, error: `${loaded.error.code}: ${loaded.error.hint}` };
  const baselineModel = buildViewerModel(loaded.value.tape);
  const open = input.openReplay ?? openViewerReplay;
  const baselineReplay = await open(loaded.value.tape);
  try {
    const baselineSession = baselineReplay.session;
    const currentSession = input.currentReplay.session;
    if (baselineSession === null || currentSession === null) {
      return {
        ok: false,
        error: 'WebGPU replay session is unavailable for baseline tape comparison.',
      };
    }
    const visualResult = await compareTapes(
      { model: baselineModel, session: baselineSession },
      { model: input.currentModel, session: currentSession },
      { maxPasses: 32 },
      input.signal,
    );
    const visual = visualResult.ok ? visualResult.value : null;
    const timingOutcome = await runTimingComparison(baselineSession, currentSession, input.signal);
    if (visual === null && timingOutcome.timing === null) {
      return {
        ok: false,
        error:
          (!visualResult.ok ? `${visualResult.error.code}: ${visualResult.error.hint}` : null) ??
          timingOutcome.timingError ??
          'Tape comparison failed.',
      };
    }
    return {
      ok: true,
      value: {
        baselineName: input.baselineFile.name,
        visual,
        timing: timingOutcome.timing,
        timingError: timingOutcome.timingError,
      },
    };
  } finally {
    await baselineReplay.dispose();
  }
}

async function runTimingComparison(
  baselineSession: ReplaySession,
  currentSession: ReplaySession,
  signal?: AbortSignal,
): Promise<{ readonly timing: ReplayComparison | null; readonly timingError: string | null }> {
  try {
    const compared = await baselineSession.compareWith(
      currentSession,
      { warmup: 1, repeat: 3, isolate: false },
      signal,
    );
    if (compared.ok) return { timing: compared.value, timingError: null };
    return { timing: null, timingError: compared.error.hint || compared.error.code };
  } catch (cause) {
    return { timing: null, timingError: cause instanceof Error ? cause.message : String(cause) };
  }
}
