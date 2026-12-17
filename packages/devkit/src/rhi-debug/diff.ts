import { encodePng } from '@forgeax/engine-image/png';
import {
  buildFrameModel,
  compareTapes,
  formatTapeDiffTable,
  type PassDiffEntry,
  type RhiDebugError,
  type TapeDiffOptions,
  type TapeDiffResult,
  type TapeDiffSummary,
  type V7Tape,
} from '@forgeax/engine-rhi-debug';
import type { CommandError, CommandResult } from '../types.js';
import { completeCommand, failCommand } from '../types.js';
import type { ArtifactRef, OpenedReplayLease, RhiDebugOperationContext } from './operations.js';

const MAX_HEATMAP_FILES = 8;

export interface RhiDiffInput {
  /** Candidate tape to compare against `compare` (the baseline). */
  readonly artifact: ArtifactRef;
  /** Baseline tape. */
  readonly compare: ArtifactRef;
  /** Optional regular expression filtering pass, pipeline, or target labels. */
  readonly label?: string;
  /** Mean absolute RGB error threshold above which a pass is marked diverged. Default 0.01. */
  readonly maeThreshold?: number;
  /** Maximum number of matched passes to inspect. Default 64. */
  readonly maxPasses?: number;
  /** Optional directory where false-color diff heatmap PNGs are written for diverged passes. */
  readonly heatmapDir?: string;
}

export interface RhiDiffPassEntry extends Omit<PassDiffEntry, 'heatmapRgba8'> {
  readonly heatmapPng?: string;
}

export interface RhiDiffOutput {
  readonly artifact: ArtifactRef;
  readonly baseline: ArtifactRef;
  readonly summary: Omit<TapeDiffSummary, 'firstDivergingPass'> & {
    readonly firstDivergingPass: RhiDiffPassEntry | null;
  };
  readonly passes: readonly RhiDiffPassEntry[];
  readonly table: string;
}

export const RHI_DIFF_OPTION_PROPERTIES = {
  label: { type: 'string' },
  maeThreshold: { type: 'number', minimum: 0 },
  maxPasses: { type: 'integer', minimum: 1 },
  heatmapDir: { type: 'string' },
} as const;

export type OpenedTapeReplayLease = OpenedReplayLease & {
  readonly artifact: ArtifactRef;
  readonly tape: V7Tape;
};

/** operations.ts helpers, injected so this module never imports operations values (no cycle). */
export interface DiffRunDeps {
  readonly validateArtifactRef: (value: unknown) => CommandResult<ArtifactRef>;
  readonly openTapeReplay: (artifact: ArtifactRef) => Promise<CommandResult<OpenedTapeReplayLease>>;
  readonly coreError: (error: RhiDebugError) => CommandError;
}

function validateDiffOptions(
  input: RhiDiffInput,
  context: RhiDebugOperationContext,
): CommandResult<TapeDiffOptions> {
  if (input.label !== undefined) {
    try {
      new RegExp(input.label);
    } catch {
      return failCommand(
        'label-invalid',
        'label to be a valid regular expression',
        'Pass a JavaScript regular expression source such as "GBuffer|Lighting".',
        { label: input.label },
      );
    }
  }
  if (
    input.maeThreshold !== undefined &&
    (!Number.isFinite(input.maeThreshold) || input.maeThreshold < 0)
  ) {
    return failCommand(
      'diff-input-invalid',
      'maeThreshold to be a finite non-negative number',
      'Pass a non-negative MAE threshold such as 0.01.',
      { maeThreshold: input.maeThreshold },
    );
  }
  if (
    input.maxPasses !== undefined &&
    (!Number.isInteger(input.maxPasses) || input.maxPasses < 1)
  ) {
    return failCommand(
      'diff-input-invalid',
      'maxPasses to be a positive integer',
      'Pass a positive integer pass cap such as 64.',
      { maxPasses: input.maxPasses },
    );
  }
  if (input.heatmapDir !== undefined && context.writeFile === undefined) {
    return failCommand(
      'artifact-write-failed',
      'a host that can write heatmap PNG files',
      'Run rhi.diff through the forgeax CLI, or omit heatmapDir.',
    );
  }
  return completeCommand({
    ...(input.label === undefined ? {} : { label: input.label }),
    ...(input.maeThreshold === undefined ? {} : { maeThreshold: input.maeThreshold }),
    ...(input.maxPasses === undefined ? {} : { maxPasses: input.maxPasses }),
    ...(input.heatmapDir === undefined ? {} : { includeHeatmap: true }),
  });
}

async function closeReplays(opened: readonly OpenedReplayLease[]): Promise<void> {
  const failures: unknown[] = [];
  for (const replay of opened) {
    try {
      await replay.close();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Replay device cleanup failed');
}

function sanitizeFilePart(key: string): string {
  const cleaned = key.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 80) : 'pass';
}

function joinOutputPath(dir: string, fileName: string): string {
  const trimmed = dir.replace(/[/\\]+$/, '');
  return trimmed.length === 0 ? fileName : `${trimmed}/${fileName}`;
}

async function projectPasses(
  diff: TapeDiffResult,
  heatmapDir: string | undefined,
  writeFile: RhiDebugOperationContext['writeFile'],
): Promise<CommandResult<readonly RhiDiffPassEntry[]>> {
  const projected: RhiDiffPassEntry[] = [];
  let writtenHeatmaps = 0;

  for (const entry of diff.passes) {
    const { heatmapRgba8, ...rest } = entry;
    if (
      heatmapDir !== undefined &&
      writeFile !== undefined &&
      entry.diverged &&
      heatmapRgba8 !== undefined &&
      entry.metrics !== undefined &&
      writtenHeatmaps < MAX_HEATMAP_FILES
    ) {
      const fileName = `${String(writtenHeatmaps).padStart(2, '0')}-${sanitizeFilePart(entry.key)}.png`;
      const rgbaBytes = new Uint8Array(
        heatmapRgba8.buffer,
        heatmapRgba8.byteOffset,
        heatmapRgba8.byteLength,
      );
      const pngBytes = encodePng(entry.metrics.width, entry.metrics.height, rgbaBytes);
      const saved = await writeFile(joinOutputPath(heatmapDir, fileName), pngBytes);
      if (!saved.ok) return saved;
      writtenHeatmaps += 1;
      projected.push({ ...rest, heatmapPng: saved.value });
    } else {
      projected.push(rest);
    }
  }

  return completeCommand(projected);
}

/**
 * `rhi.diff`: open candidate (`artifact`) and baseline (`compare`) replay sessions,
 * compare matched passes pixel-by-pixel, optionally write diverged pass heatmaps,
 * and always release both replay leases.
 */
export async function runDiffOperation(
  input: RhiDiffInput,
  context: RhiDebugOperationContext,
  deps: DiffRunDeps,
): Promise<CommandResult<RhiDiffOutput>> {
  const candidateRef = deps.validateArtifactRef(input.artifact);
  if (!candidateRef.ok) return candidateRef;
  const baselineRef = deps.validateArtifactRef(input.compare);
  if (!baselineRef.ok) return baselineRef;
  const options = validateDiffOptions(input, context);
  if (!options.ok) return options;

  const opened: OpenedTapeReplayLease[] = [];
  try {
    const candidateLease = await deps.openTapeReplay(candidateRef.value);
    if (!candidateLease.ok) return candidateLease;
    opened.push(candidateLease.value);

    const baselineLease = await deps.openTapeReplay(baselineRef.value);
    if (!baselineLease.ok) return baselineLease;
    opened.push(baselineLease.value);

    const diff = await compareTapes(
      { model: buildFrameModel(baselineLease.value.tape), session: baselineLease.value.session },
      { model: buildFrameModel(candidateLease.value.tape), session: candidateLease.value.session },
      options.value,
    );
    if (!diff.ok) return { ok: false, error: deps.coreError(diff.error) };

    const projected = await projectPasses(diff.value, input.heatmapDir, context.writeFile);
    if (!projected.ok) return projected;

    const firstKey = diff.value.summary.firstDivergingPass?.key ?? null;
    const firstDivergingPass =
      firstKey === null ? null : (projected.value.find((entry) => entry.key === firstKey) ?? null);

    return completeCommand({
      artifact: candidateLease.value.artifact,
      baseline: baselineLease.value.artifact,
      summary: {
        ...diff.value.summary,
        firstDivergingPass,
      },
      passes: projected.value,
      table: formatTapeDiffTable(diff.value),
    });
  } finally {
    await closeReplays(opened);
  }
}
