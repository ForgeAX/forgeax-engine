import { ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError } from './errors';
import type { FrameModel, WorkEntry } from './frame-model';
import { type FloatImage, type ImageStats, imageStats, readbackImage } from './image';
import { type PassSummary, summarizePasses } from './pass-summary';
import { type ReplaySession, type WorkOutput, workOutputs } from './replay/session';

const DEFAULT_MAE_THRESHOLD = 0.01;
const DEFAULT_MAX_PASSES = 64;
const DEFAULT_HEATMAP_SCALE = 4;

export interface TapeDiffSource {
  readonly model: FrameModel;
  readonly session: Pick<ReplaySession, 'readResourceAtWork'>;
}

export interface TapeDiffOptions {
  /** Regular expression filtering passes by pass, pipeline, or target label. */
  readonly label?: string;
  /** Mean absolute RGB error above which a pass is marked diverged. Default 0.01. */
  readonly maeThreshold?: number;
  /** Maximum number of matched passes to inspect. Default 64. */
  readonly maxPasses?: number;
  /** Emit a false-color RGBA8 heatmap for each compared pass. Default false. */
  readonly includeHeatmap?: boolean;
  /** Multiplier applied to per-pixel absolute error before heatmap mapping. Default 4. */
  readonly heatmapScale?: number;
}

export type PassDiffStatus =
  | 'compared'
  | 'no-work'
  | 'no-readable-output'
  | 'dimension-mismatch'
  | 'readback-failed';

export interface PassDiffMetrics {
  readonly width: number;
  readonly height: number;
  readonly mae: number;
  readonly maxAbsDiff: number;
  readonly p95AbsDiff: number;
  readonly p99AbsDiff: number;
  readonly brightnessRatio: number;
  readonly baselineNonFinite: number;
  readonly candidateNonFinite: number;
}

export interface PassDiffEntry {
  readonly key: string;
  readonly label: string | null;
  readonly occurrence: number;
  readonly kind: PassSummary['kind'];
  readonly baselinePassIndex: number;
  readonly candidatePassIndex: number;
  readonly baselineWorkIndex: number | null;
  readonly candidateWorkIndex: number | null;
  readonly outputName: string | null;
  readonly status: PassDiffStatus;
  readonly diverged: boolean;
  readonly baselineStats?: ImageStats;
  readonly candidateStats?: ImageStats;
  readonly metrics?: PassDiffMetrics;
  readonly baselineExtent?: readonly [number, number];
  readonly candidateExtent?: readonly [number, number];
  readonly error?: string;
  readonly heatmapRgba8?: Uint8ClampedArray;
}

export interface TapeDiffSummary {
  readonly matchedPassCount: number;
  readonly comparedPassCount: number;
  readonly divergedPassCount: number;
  readonly baselineOnlyPasses: readonly string[];
  readonly candidateOnlyPasses: readonly string[];
  readonly firstDivergingPass: PassDiffEntry | null;
  readonly maeThreshold: number;
}

export interface TapeDiffResult {
  readonly summary: TapeDiffSummary;
  readonly passes: readonly PassDiffEntry[];
}

interface KeyedPass {
  readonly key: string;
  readonly occurrence: number;
  readonly pass: PassSummary;
}

interface MatchedPassPair {
  readonly key: string;
  readonly occurrence: number;
  readonly baseline: PassSummary;
  readonly candidate: PassSummary;
}

interface NormalizedOptions {
  readonly pattern: RegExp | undefined;
  readonly maeThreshold: number;
  readonly maxPasses: number;
  readonly includeHeatmap: boolean;
  readonly heatmapScale: number;
}

function normalizeOptions(options: TapeDiffOptions): Result<NormalizedOptions, RhiDebugError> {
  const maeThreshold = options.maeThreshold ?? DEFAULT_MAE_THRESHOLD;
  if (!Number.isFinite(maeThreshold) || maeThreshold < 0) {
    return debugFailure('readback-failed', {
      stage: 'readback',
      cause: 'maeThreshold must be a finite non-negative number',
    });
  }
  const maxPasses = options.maxPasses ?? DEFAULT_MAX_PASSES;
  if (!Number.isInteger(maxPasses) || maxPasses < 1) {
    return debugFailure('readback-failed', {
      stage: 'readback',
      cause: 'maxPasses must be a positive integer',
    });
  }
  const heatmapScale = options.heatmapScale ?? DEFAULT_HEATMAP_SCALE;
  if (!Number.isFinite(heatmapScale) || heatmapScale <= 0) {
    return debugFailure('readback-failed', {
      stage: 'readback',
      cause: 'heatmapScale must be a finite positive number',
    });
  }
  let pattern: RegExp | undefined;
  if (options.label !== undefined) {
    try {
      pattern = new RegExp(options.label);
    } catch {
      return debugFailure('readback-failed', {
        stage: 'readback',
        cause: `label "${options.label}" is not a valid regular expression`,
      });
    }
  }
  return ok({
    pattern,
    maeThreshold,
    maxPasses,
    includeHeatmap: options.includeHeatmap === true,
    heatmapScale,
  });
}

const GENERIC_PASS_LABELS = new Set(['kernel-compute-pass', 'kernel-raster-pass']);

function passAlignmentName(pass: PassSummary): string {
  const label = pass.label;
  if (label === null || label.length === 0) return '<unnamed>';
  if (!GENERIC_PASS_LABELS.has(label)) return label;
  const pipelineLabel = pass.pipelines.find((p) => p.label !== null && p.label.length > 0)?.label;
  return pipelineLabel ?? label;
}

function keyedPasses(passes: readonly PassSummary[]): readonly KeyedPass[] {
  const occurrences = new Map<string, number>();
  return passes.map((pass) => {
    const baseName = passAlignmentName(pass);
    const occurrence = occurrences.get(baseName) ?? 0;
    occurrences.set(baseName, occurrence + 1);
    return { key: `${baseName}#${occurrence}`, occurrence, pass };
  });
}

function passMatchesPattern(pass: PassSummary, pattern: RegExp): boolean {
  const targets =
    pass.depthTarget === null ? pass.colorTargets : [...pass.colorTargets, pass.depthTarget];
  return [
    pass.label,
    ...pass.pipelines.map(({ label }) => label),
    ...targets.map((target) => target.label),
  ].some((label) => label !== null && pattern.test(label));
}

function alignPasses(
  baselinePasses: readonly PassSummary[],
  candidatePasses: readonly PassSummary[],
  pattern: RegExp | undefined,
): {
  readonly matched: readonly MatchedPassPair[];
  readonly baselineOnlyPasses: readonly string[];
  readonly candidateOnlyPasses: readonly string[];
} {
  const filter = (entries: readonly KeyedPass[]) =>
    pattern === undefined
      ? entries
      : entries.filter(({ pass }) => passMatchesPattern(pass, pattern));
  const baseline = filter(keyedPasses(baselinePasses));
  const candidate = filter(keyedPasses(candidatePasses));
  const candidateByKey = new Map(candidate.map((entry) => [entry.key, entry]));
  const matched: MatchedPassPair[] = [];
  const matchedKeys = new Set<string>();
  const baselineOnlyPasses: string[] = [];
  for (const entry of baseline) {
    const counterpart = candidateByKey.get(entry.key);
    if (counterpart === undefined) {
      baselineOnlyPasses.push(entry.key);
    } else {
      matchedKeys.add(entry.key);
      matched.push({
        key: entry.key,
        occurrence: entry.occurrence,
        baseline: entry.pass,
        candidate: counterpart.pass,
      });
    }
  }
  const candidateOnlyPasses = candidate
    .filter((entry) => !matchedKeys.has(entry.key))
    .map((entry) => entry.key);
  return { matched, baselineOnlyPasses, candidateOnlyPasses };
}

function pickPrimaryOutput(pass: PassSummary, work: WorkEntry): WorkOutput | undefined {
  const outputs = workOutputs(work);
  if (pass.kind === 'render') {
    const color0 = outputs.find((output) => output.name === 'color0');
    if (color0 !== undefined) return color0;
    const color = outputs.find((output) => output.role === 'color');
    if (color !== undefined) return color;
  }
  return outputs.find((output) => output.role === 'storage-texture');
}

function rec709Luma(mean: readonly [number, number, number, number]): number {
  return 0.2126 * mean[0] + 0.7152 * mean[1] + 0.0722 * mean[2];
}

function falseColorRgb(value: number): readonly [number, number, number] {
  const clamped = value < 0 ? 0 : value > 1 ? 1 : value;
  if (clamped <= 0.25) {
    const t = clamped / 0.25;
    return [0, Math.round(64 * t), Math.round(255 * t)];
  }
  if (clamped <= 0.5) {
    const t = (clamped - 0.25) / 0.25;
    return [0, Math.round(64 + 156 * t), Math.round(255 - 127 * t)];
  }
  if (clamped <= 0.75) {
    const t = (clamped - 0.5) / 0.25;
    return [Math.round(255 * t), 220, Math.round(128 * (1 - t))];
  }
  const t = (clamped - 0.75) / 0.25;
  return [255, Math.round(220 - 188 * t), 0];
}

function writeHeatmapPixel(
  heatmap: Uint8ClampedArray,
  offset: number,
  finite: boolean,
  scaledError: number,
): void {
  if (!finite) {
    heatmap[offset] = 255;
    heatmap[offset + 1] = 0;
    heatmap[offset + 2] = 255;
    heatmap[offset + 3] = 255;
    return;
  }
  const [r, g, b] = falseColorRgb(scaledError);
  heatmap[offset] = r;
  heatmap[offset + 1] = g;
  heatmap[offset + 2] = b;
  heatmap[offset + 3] = 255;
}

function percentile(sorted: Float32Array, fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(fraction * (sorted.length - 1)));
  return sorted[index] ?? 0;
}

function computePixelDiff(
  baseline: FloatImage,
  candidate: FloatImage,
  baselineStats: ImageStats,
  candidateStats: ImageStats,
  options: Pick<NormalizedOptions, 'maeThreshold' | 'includeHeatmap' | 'heatmapScale'>,
): {
  readonly metrics: PassDiffMetrics;
  readonly diverged: boolean;
  readonly heatmapRgba8?: Uint8ClampedArray;
} {
  const pixelCount = baseline.width * baseline.height;
  const diffs = new Float32Array(pixelCount);
  const heatmap = options.includeHeatmap ? new Uint8ClampedArray(pixelCount * 4) : undefined;
  let finiteCount = 0;
  let sumDiff = 0;
  const bData = baseline.data;
  const cData = candidate.data;

  for (let p = 0; p < pixelCount; p++) {
    const offset = p * 4;
    const br = bData[offset] as number;
    const bg = bData[offset + 1] as number;
    const bb = bData[offset + 2] as number;
    const cr = cData[offset] as number;
    const cg = cData[offset + 1] as number;
    const cb = cData[offset + 2] as number;
    const finite =
      Number.isFinite(br) &&
      Number.isFinite(bg) &&
      Number.isFinite(bb) &&
      Number.isFinite(cr) &&
      Number.isFinite(cg) &&
      Number.isFinite(cb);
    if (!finite) {
      if (heatmap !== undefined) writeHeatmapPixel(heatmap, offset, false, 1);
      continue;
    }
    const pixelDiff = (Math.abs(cr - br) + Math.abs(cg - bg) + Math.abs(cb - bb)) / 3;
    diffs[finiteCount] = pixelDiff;
    finiteCount += 1;
    sumDiff += pixelDiff;
    if (heatmap !== undefined) {
      writeHeatmapPixel(heatmap, offset, true, pixelDiff * options.heatmapScale);
    }
  }

  const sorted = diffs.subarray(0, finiteCount).sort();
  const mae = finiteCount === 0 ? 0 : sumDiff / finiteCount;
  const baselineLuma = rec709Luma(baselineStats.mean);
  const candidateLuma = rec709Luma(candidateStats.mean);
  const metrics: PassDiffMetrics = {
    width: baseline.width,
    height: baseline.height,
    mae,
    maxAbsDiff: finiteCount === 0 ? 0 : (sorted[finiteCount - 1] ?? 0),
    p95AbsDiff: percentile(sorted, 0.95),
    p99AbsDiff: percentile(sorted, 0.99),
    brightnessRatio: candidateLuma / Math.max(baselineLuma, 1e-6),
    baselineNonFinite: baselineStats.nonFinite,
    candidateNonFinite: candidateStats.nonFinite,
  };
  const diverged = mae > options.maeThreshold || candidateStats.nonFinite > baselineStats.nonFinite;
  return {
    metrics,
    diverged,
    ...(heatmap === undefined ? {} : { heatmapRgba8: heatmap }),
  };
}

function basePassEntry(
  pair: MatchedPassPair,
  baselineWorkIndex: number | null,
  candidateWorkIndex: number | null,
  outputName: string | null,
) {
  return {
    key: pair.key,
    label: pair.baseline.label,
    occurrence: pair.occurrence,
    kind: pair.baseline.kind,
    baselinePassIndex: pair.baseline.passIndex,
    candidatePassIndex: pair.candidate.passIndex,
    baselineWorkIndex,
    candidateWorkIndex,
    outputName,
  } as const;
}

async function readAndDecodeOutput(
  source: TapeDiffSource,
  output: WorkOutput,
  workIndex: number,
  side: 'baseline' | 'candidate',
  signal?: AbortSignal,
): Promise<
  { readonly ok: true; readonly value: FloatImage } | { readonly ok: false; readonly error: string }
> {
  const read = await source.session.readResourceAtWork(
    output.request.resourceId,
    workIndex,
    output.request.subresource,
    signal,
  );
  if (!read.ok) {
    return { ok: false, error: `${side} readback failed (${read.error.code}): ${read.error.hint}` };
  }
  const decoded = readbackImage(read.value);
  if (!decoded.ok) {
    return { ok: false, error: `${side} image decode failed: ${decoded.error.hint}` };
  }
  return { ok: true, value: decoded.value };
}

async function comparePassEntry(
  pair: MatchedPassPair,
  baseline: TapeDiffSource,
  candidate: TapeDiffSource,
  options: NormalizedOptions,
  signal?: AbortSignal,
): Promise<PassDiffEntry> {
  const baselineWorkIndex = pair.baseline.workRange?.[1] ?? null;
  const candidateWorkIndex = pair.candidate.workRange?.[1] ?? null;
  if (baselineWorkIndex === null || candidateWorkIndex === null) {
    return {
      ...basePassEntry(pair, baselineWorkIndex, candidateWorkIndex, null),
      status: 'no-work',
      diverged: false,
    };
  }
  const baselineWork = baseline.model.works[baselineWorkIndex];
  const candidateWork = candidate.model.works[candidateWorkIndex];
  const baselineOutput =
    baselineWork === undefined ? undefined : pickPrimaryOutput(pair.baseline, baselineWork);
  const candidateOutput =
    candidateWork === undefined ? undefined : pickPrimaryOutput(pair.candidate, candidateWork);
  if (baselineOutput === undefined || candidateOutput === undefined) {
    return {
      ...basePassEntry(pair, baselineWorkIndex, candidateWorkIndex, null),
      status: 'no-readable-output',
      diverged: false,
    };
  }

  const outputName =
    baselineOutput.name === candidateOutput.name
      ? baselineOutput.name
      : `${baselineOutput.name} vs ${candidateOutput.name}`;
  const common = basePassEntry(pair, baselineWorkIndex, candidateWorkIndex, outputName);

  const baselineDecoded = await readAndDecodeOutput(
    baseline,
    baselineOutput,
    baselineWorkIndex,
    'baseline',
    signal,
  );
  if (!baselineDecoded.ok) {
    return { ...common, status: 'readback-failed', diverged: false, error: baselineDecoded.error };
  }
  const candidateDecoded = await readAndDecodeOutput(
    candidate,
    candidateOutput,
    candidateWorkIndex,
    'candidate',
    signal,
  );
  if (!candidateDecoded.ok) {
    return { ...common, status: 'readback-failed', diverged: false, error: candidateDecoded.error };
  }

  const baselineImage = baselineDecoded.value;
  const candidateImage = candidateDecoded.value;
  const baselineStats = imageStats(baselineImage);
  const candidateStats = imageStats(candidateImage);

  if (
    baselineImage.width !== candidateImage.width ||
    baselineImage.height !== candidateImage.height
  ) {
    return {
      ...common,
      status: 'dimension-mismatch',
      diverged: true,
      baselineStats,
      candidateStats,
      baselineExtent: [baselineImage.width, baselineImage.height],
      candidateExtent: [candidateImage.width, candidateImage.height],
    };
  }

  const diff = computePixelDiff(
    baselineImage,
    candidateImage,
    baselineStats,
    candidateStats,
    options,
  );
  return {
    ...common,
    status: 'compared',
    diverged: diff.diverged,
    baselineStats,
    candidateStats,
    metrics: diff.metrics,
    ...(diff.heatmapRgba8 === undefined ? {} : { heatmapRgba8: diff.heatmapRgba8 }),
  };
}

/**
 * Compare two tapes pass-by-pass by aligning normalized pass keys and reading back
 * each pass's primary image output at its final work item.
 */
export async function compareTapes(
  baseline: TapeDiffSource,
  candidate: TapeDiffSource,
  options: TapeDiffOptions = {},
  signal?: AbortSignal,
): Promise<Result<TapeDiffResult, RhiDebugError>> {
  const normalized = normalizeOptions(options);
  if (!normalized.ok) return normalized;
  const settings = normalized.value;
  const aligned = alignPasses(
    summarizePasses(baseline.model),
    summarizePasses(candidate.model),
    settings.pattern,
  );
  const selected = aligned.matched.slice(0, settings.maxPasses);
  const passes: PassDiffEntry[] = [];

  for (const pair of selected) {
    if (signal?.aborted) {
      return debugFailure('readback-failed', {
        stage: 'readback',
        cause: 'tape diff was aborted',
      });
    }
    passes.push(await comparePassEntry(pair, baseline, candidate, settings, signal));
  }

  const comparedPassCount = passes.filter((entry) => entry.status === 'compared').length;
  const divergedPasses = passes.filter((entry) => entry.diverged);
  return ok({
    summary: {
      matchedPassCount: aligned.matched.length,
      comparedPassCount,
      divergedPassCount: divergedPasses.length,
      baselineOnlyPasses: aligned.baselineOnlyPasses,
      candidateOnlyPasses: aligned.candidateOnlyPasses,
      firstDivergingPass: divergedPasses[0] ?? null,
      maeThreshold: settings.maeThreshold,
    },
    passes,
  });
}

function formatFloat(value: number | undefined, digits = 4): string {
  return value === undefined || !Number.isFinite(value) ? '-' : value.toFixed(digits);
}

function formatTableRows(rows: readonly (readonly string[])[]): string[] {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths?.[column] ?? 0))
      .join('  ')
      .trimEnd(),
  );
}

function formatPassRow(entry: PassDiffEntry): readonly string[] {
  const m = entry.metrics;
  const nonFinite = m === undefined ? '-' : `${m.baselineNonFinite}->${m.candidateNonFinite}`;
  const verdict = entry.diverged ? 'DIVERGED' : entry.status === 'compared' ? 'ok' : entry.status;
  return [
    entry.key,
    entry.kind,
    entry.outputName ?? '-',
    entry.status,
    formatFloat(m?.mae),
    formatFloat(m?.p95AbsDiff),
    formatFloat(m?.p99AbsDiff),
    formatFloat(m?.maxAbsDiff),
    formatFloat(m?.brightnessRatio, 3),
    nonFinite,
    verdict,
  ];
}

/** Render a compact, human-readable CLI table for a `TapeDiffResult`. */
export function formatTapeDiffTable(diff: TapeDiffResult): string {
  const { summary, passes } = diff;
  const lines: string[] = [
    `matched ${summary.matchedPassCount} passes, compared ${summary.comparedPassCount}, diverged ${summary.divergedPassCount} (maeThreshold ${summary.maeThreshold})`,
  ];
  if (summary.firstDivergingPass !== null) {
    const first = summary.firstDivergingPass;
    const detail =
      first.status === 'dimension-mismatch' &&
      first.baselineExtent !== undefined &&
      first.candidateExtent !== undefined
        ? `${first.baselineExtent[0]}x${first.baselineExtent[1]} -> ${first.candidateExtent[0]}x${first.candidateExtent[1]}`
        : `mae=${formatFloat(first.metrics?.mae)}, max=${formatFloat(first.metrics?.maxAbsDiff)}, nonFinite=${first.metrics?.baselineNonFinite ?? 0}->${first.metrics?.candidateNonFinite ?? 0}`;
    lines.push(`first diverging pass: ${first.key} (${first.status}: ${detail})`);
  }
  if (passes.length > 0) {
    lines.push(
      '',
      ...formatTableRows([
        [
          'pass',
          'kind',
          'output',
          'status',
          'mae',
          'p95',
          'p99',
          'max',
          'luma',
          'nonFin',
          'verdict',
        ],
        ...passes.map(formatPassRow),
      ]),
    );
  }
  if (summary.baselineOnlyPasses.length > 0) {
    lines.push('', `only in baseline: ${summary.baselineOnlyPasses.join(', ')}`);
  }
  if (summary.candidateOnlyPasses.length > 0) {
    lines.push(`only in candidate: ${summary.candidateOnlyPasses.join(', ')}`);
  }
  lines.push('');
  return lines.join('\n');
}
