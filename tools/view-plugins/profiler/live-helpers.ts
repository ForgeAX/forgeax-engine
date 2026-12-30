import type { ProfileModel } from '@forgeax/engine-profiler';

export const DEFAULT_PROFILE_FRAME_LIMIT = 60;
export const BUDGET_60FPS_MICROS = 16_667;

export const CHART_WIDTH = 1000;
export const CHART_HEIGHT = 224;
export const PAD_LEFT = 68;
export const PAD_RIGHT = 112;
export const PAD_TOP = 18;
export const PAD_BOTTOM = 30;
export const PLOT_WIDTH = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
export const PLOT_HEIGHT = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

/**
 * Compute non-overlapping Y coordinates for right-gutter reference labels
 * (`16.6ms (60fps)` and `P95`) outside the bar plot area.
 */
export function computeRightGutterLabelY(
  budgetY: number,
  p95Y: number | null,
  minGap = 14,
): { readonly budgetLabelY: number; readonly p95LabelY: number | null } {
  const minY = PAD_TOP + 10;
  const maxY = PAD_TOP + PLOT_HEIGHT - 2;
  const clampedBudget = Math.max(minY, Math.min(maxY, budgetY + 3));
  if (p95Y === null) return { budgetLabelY: clampedBudget, p95LabelY: null };
  let clampedP95 = Math.max(minY, Math.min(maxY, p95Y + 3));
  if (Math.abs(clampedP95 - clampedBudget) < minGap) {
    if (clampedP95 <= clampedBudget) {
      clampedP95 = Math.max(minY, clampedBudget - minGap);
    } else {
      clampedP95 = Math.min(maxY, clampedBudget + minGap);
    }
    if (Math.abs(clampedP95 - clampedBudget) < minGap) {
      const shiftedBudget = Math.min(maxY, clampedP95 + minGap);
      return { budgetLabelY: shiftedBudget, p95LabelY: clampedP95 };
    }
  }
  return { budgetLabelY: clampedBudget, p95LabelY: clampedP95 };
}

/** True only when a frame contains phase records from multiple sources (e.g. App + Render). */
export function hasMultipleProfileSources(
  invocations: readonly { readonly source: string }[],
): boolean {
  let first: string | undefined;
  for (const inv of invocations) {
    if (first === undefined) first = inv.source;
    else if (inv.source !== first) return true;
  }
  return false;
}

const BUSY_LIVE_ERROR_CODES = new Set([
  'live-eval-running',
  'capture-busy',
  'run-capture-busy',
]);

export interface NormalizedLiveProfileError {
  readonly code: string;
  readonly hint: string;
  readonly busy: boolean;
  readonly canStartPlay?: boolean;
  readonly startCommand?: string;
}

export interface ProfileChartStats {
  readonly ceiling: number;
  readonly useMs: boolean;
  readonly yTicks: readonly {
    readonly ratio: number;
    readonly value: number;
    readonly y: number;
    readonly label: string;
  }[];
  readonly xTicks: readonly {
    readonly idx: number;
    readonly frameId: number;
    readonly x: number;
  }[];
  readonly p95: number | null;
  readonly p95Y: number | null;
  readonly budget60FpsMicros: number;
  readonly budget60FpsY: number;
  readonly budget60FpsLabel: string;
}

function niceCeilingMicros(maxMicros: number): number {
  const safe = Math.max(10, maxMicros);
  const exp = Math.pow(10, Math.floor(Math.log10(safe)));
  const fraction = safe / exp;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * exp;
}

function formatAxisTick(micros: number, useMs: boolean): string {
  if (micros === 0) return useMs ? '0 ms' : '0 µs';
  if (useMs) {
    const ms = micros / 1_000;
    return `${ms >= 10 ? ms.toFixed(0) : ms >= 1 ? ms.toFixed(1) : ms.toFixed(2)} ms`;
  }
  return `${Math.round(micros)} µs`;
}

export function computeProfileChartStats(model: ProfileModel | null): ProfileChartStats | null {
  if (!model || model.frames.length === 0) return null;
  const rawMax = model.frames.reduce((acc, frame) => Math.max(acc, frame.durationMicros), 1);
  // Keep the 16.6ms (60fps) frame budget reference line on-scale for millisecond captures.
  const scaledMax = rawMax >= 1_000 ? Math.max(rawMax, BUDGET_60FPS_MICROS) : rawMax;
  const ceiling = niceCeilingMicros(scaledMax);
  const useMs = ceiling >= 1_000;
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
    ratio,
    value: ceiling * ratio,
    y: PAD_TOP + PLOT_HEIGHT * (1 - ratio),
    label: formatAxisTick(ceiling * ratio, useMs),
  }));
  const frameCount = model.frames.length;
  const xTickIndices =
    frameCount <= 1
      ? [0]
      : Array.from(
          new Set([
            0,
            Math.floor((frameCount - 1) * 0.25),
            Math.floor((frameCount - 1) * 0.5),
            Math.floor((frameCount - 1) * 0.75),
            frameCount - 1,
          ]),
        );
  const xTicks = xTickIndices.map((idx) => ({
    idx,
    frameId: model.frames[idx]?.frameId ?? idx + 1,
    x: PAD_LEFT + ((idx + 0.5) / frameCount) * PLOT_WIDTH,
  }));
  const p95 = model.summary.p95DurationMicros;
  const p95Y = p95 === null ? null : PAD_TOP + PLOT_HEIGHT * (1 - Math.min(1, p95 / ceiling));
  const budget60FpsY =
    PAD_TOP + PLOT_HEIGHT * (1 - Math.min(1, BUDGET_60FPS_MICROS / ceiling));
  return {
    ceiling,
    useMs,
    yTicks,
    xTicks,
    p95,
    p95Y,
    budget60FpsMicros: BUDGET_60FPS_MICROS,
    budget60FpsY,
    budget60FpsLabel: '16.6ms (60fps)',
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function firstString(values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function ensurePnpmExecPrefix(command: string): string {
  const trimmed = command.trim();
  return trimmed.startsWith('forgeax ') ? `pnpm exec ${trimmed}` : trimmed;
}

function formatBusyProfileHint(activeOperation: string | undefined, rawHint: string): string {
  if (activeOperation === 'rhi-capture') {
    return 'Live RHI frame capture is currently running; wait for it to finish and retry.';
  }
  if (activeOperation === 'profile-capture') {
    return 'A live CPU profile capture is already running; wait for it to finish and retry.';
  }
  if (/profile capture is already running/i.test(rawHint)) {
    return 'Another live diagnostic capture is already running; wait for it to finish and retry.';
  }
  return rawHint;
}

export function normalizeLiveProfileError(error: unknown): NormalizedLiveProfileError {
  const rec = asRecord(error);
  if (!rec) return { code: 'profile-capture-unavailable', hint: String(error), busy: false };
  const detail = asRecord(rec.detail);
  const failure = asRecord(detail?.failure);
  const failureDetail = asRecord(failure?.detail);
  const failurePayload = asRecord(failureDetail?.payload);
  const code =
    firstString([failureDetail?.code, failure?.code, rec.code]) ?? 'profile-capture-unavailable';
  const rawHint =
    firstString([failure?.hint, rec.hint, rec.message]) ?? 'Live CPU profile capture failed.';
  const activeOperation = firstString([
    failurePayload?.activeOperation,
    failureDetail?.activeOperation,
    detail?.activeOperation,
    rec.activeOperation,
  ]);
  const busy =
    BUSY_LIVE_ERROR_CODES.has(code) ||
    rec.busy === true ||
    detail?.busy === true ||
    failureDetail?.busy === true ||
    failurePayload?.busy === true;
  if (busy) {
    return {
      code,
      hint: formatBusyProfileHint(activeOperation, rawHint),
      busy: true,
    };
  }
  const rawStartCommand = firstString([
    failurePayload?.startCommand,
    failureDetail?.startCommand,
    detail?.startCommand,
  ]);
  const startCommand = rawStartCommand ? ensurePnpmExecPrefix(rawStartCommand) : undefined;
  const canStartPlay =
    rec.canStartPlay === true ||
    detail?.canStartPlay === true ||
    failureDetail?.canStartPlay === true ||
    failurePayload?.canStartPlay === true;
  return {
    code,
    hint: rawHint,
    busy: false,
    ...(canStartPlay ? { canStartPlay: true } : {}),
    ...(startCommand === undefined ? {} : { startCommand }),
  };
}
