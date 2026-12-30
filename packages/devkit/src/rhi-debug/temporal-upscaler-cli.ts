// @forgeax/engine-devkit/src/rhi-debug/temporal-upscaler-cli.ts
//
// CLI entry for `forgeax rhi temporalUpscaler`: 4-step headless TemporalUpscaler provenance & same-data visualization.
//   1. Summary (no x/y required): worst regions, first/peak/recovery frame, failure code, replay CLI.
//   2. Pixel & reprojected surface trace (`--x`, `--y`, optional `--frame`, `--patch`, `--track`).
//   3. Final-blend verification (`measured` / `derived` / `missing` provenance).
//   4. Same-data visualization (`--visualize-dir`) emitting technical diagnostic PNGs + HTML/JSON.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { encodePng } from '@forgeax/engine-image/png';
import {
  buildFrameModel,
  decodeTape,
  hydrateTemporalUpscalerRunManifest,
  openReplay,
  renderTemporalUpscalerDiagnosticViews,
  replayTemporalUpscalerDiagnosticGrid,
  summarizeTemporalUpscalerRun,
  type Tape,
  type TemporalUpscalerCapturedFrameEntry,
  type TemporalUpscalerFrameDiagnosticGrid,
  type TemporalUpscalerPersistedRunManifest,
  type TemporalUpscalerPixelTraceOutput,
  type TemporalUpscalerRunBundle,
  type TemporalUpscalerRunSummaryOutput,
  tapeDigest,
  traceTemporalUpscalerPixel,
} from '@forgeax/engine-rhi-debug';
import type { CommandResult } from '../types.js';
import { completeCommand, failCommand } from '../types.js';
import { createCliRhiDebugOperationContext } from './cli-context.js';
import type { OpenedReplayLease } from './operations.js';

export interface RhiTemporalUpscalerCliInput {
  readonly root?: string;
  readonly run?: string;
  readonly artifact?: string;
  readonly view?: string;
  readonly frame?: number;
  readonly x?: number;
  readonly y?: number;
  readonly patch?: number;
  readonly track?: number;
  readonly visualizeDir?: string;
}

export interface RhiTemporalUpscalerVisualizationFiles {
  readonly directory: string;
  readonly htmlPath: string;
  readonly jsonPath: string;
  readonly layerPngs: readonly { readonly layer: string; readonly path: string }[];
}

export type RhiTemporalUpscalerCliOutput =
  | TemporalUpscalerRunSummaryOutput
  | (TemporalUpscalerPixelTraceOutput & {
      readonly visualization?: RhiTemporalUpscalerVisualizationFiles;
    });

async function openTapeReplaySession(
  tapeBytes: Uint8Array,
  tape: Tape,
): Promise<CommandResult<OpenedReplayLease>> {
  const ctx = createCliRhiDebugOperationContext();
  if (ctx.openReplaySession !== undefined) {
    const custom = await ctx.openReplaySession(tapeBytes, tape, 'rhi.read');
    if (custom !== undefined) return custom;
  }
  if (ctx.createReplayBackend === undefined) {
    return failCommand(
      'replay-backend-unavailable',
      'a WebGPU replay backend for TemporalUpscaler diagnostic inspection',
      'Ensure Dawn or native replay runtime is installed.',
    );
  }
  const backendRes = await ctx.createReplayBackend(tape);
  if (!backendRes.ok) return backendRes;
  const sessionRes = await openReplay(tape, backendRes.value);
  if (!sessionRes.ok) {
    backendRes.value.release();
    return failCommand(
      sessionRes.error.code,
      sessionRes.error.expected,
      sessionRes.error.hint,
      sessionRes.error.detail as unknown as Readonly<Record<string, unknown>>,
    );
  }
  return completeCommand({
    session: sessionRes.value,
    byteLength: tapeBytes.byteLength,
    adapterInfo: backendRes.value.adapterInfo,
    timestampQuantization: backendRes.value.timestampQuantization,
    async close() {
      try {
        await sessionRes.value.dispose();
      } finally {
        backendRes.value.release();
      }
    },
  });
}

async function loadSingleTapeAsRunBundle(
  absPath: string,
  cliPath: string,
  bytes: Uint8Array,
): Promise<
  CommandResult<{
    readonly bundle: TemporalUpscalerRunBundle;
    readonly singleGrid: TemporalUpscalerFrameDiagnosticGrid;
  }>
> {
  const decoded = decodeTape(bytes);
  if (!decoded.ok) {
    return failCommand(
      'tape-invalid',
      decoded.error.expected,
      decoded.error.hint,
      decoded.error.detail as unknown as Readonly<Record<string, unknown>>,
    );
  }
  const leaseRes = await openTapeReplaySession(bytes, decoded.value);
  if (!leaseRes.ok) return leaseRes;
  try {
    const grid = await replayTemporalUpscalerDiagnosticGrid(decoded.value, leaseRes.value.session);
    const outW = Math.round(grid.params.outputSize[0]);
    const outH = Math.round(grid.params.outputSize[1]);
    const inW = Math.round(grid.params.inputSize[0]);
    const inH = Math.round(grid.params.inputSize[1]);
    const outTex = grid.resolvedOutput ?? grid.colorOutput;
    const outputLinear = outTex?.rgba ?? new Float32Array(outW * outH * 4);
    const model = buildFrameModel(decoded.value);
    const isRaster = model.works.some((w) =>
      w.pipeline.shaders.some((s) => s.entryPoint === 'temporal_upscaler_reconstruct_fragment'),
    );
    const unseededHistory = model.unseededResources.some((u) => {
      const r = model.resources.find((x) => x.resourceId === u.resourceId);
      const lbl = String(
        (r?.descriptor as { desc?: { label?: string } } | undefined)?.desc?.label ?? '',
      );
      return /temporal-upscaler-(?:history|guide|moire)/i.test(lbl);
    });
    const bundle: TemporalUpscalerRunBundle = {
      runId: basename(absPath).replace(/\.rhitape$/i, ''),
      backend: 'rhi-tape-replay',
      execution: isRaster ? 'raster' : 'compute',
      defaultView: 'primary',
      cliRunPath: cliPath,
      frames: [
        {
          submittedFrame: 0,
          view: 'primary',
          deltaSeconds: grid.params.deltaSeconds,
          phase: 'constant-velocity',
          antialiasMode: 'temporal-upscaler',
          renderScale: inW / outW,
          inputWidth: inW,
          inputHeight: inH,
          outputWidth: outW,
          outputHeight: outH,
          jitterPixels: [grid.params.jitterUv[0] * inW, grid.params.jitterUv[1] * inH],
          seed: 0,
          channels: 4,
          outputLinear,
          referenceLinear: outputLinear,
          tapeBytes: bytes,
          tapePath: cliPath,
          tapeDigest: tapeDigest(bytes),
          historyStripped: unseededHistory,
        },
      ],
    };
    return completeCommand({ bundle, singleGrid: grid });
  } catch (error) {
    return failCommand(
      'temporal-upscaler-tape-missing-passes',
      'an RHI tape containing temporal_upscaler_reconstruct passes',
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await leaseRes.value.close();
  }
}

async function writeVisualizationOutput(
  visDir: string,
  grid: TemporalUpscalerFrameDiagnosticGrid,
  entry: TemporalUpscalerCapturedFrameEntry | undefined,
  trace: TemporalUpscalerPixelTraceOutput,
): Promise<RhiTemporalUpscalerVisualizationFiles> {
  await mkdir(visDir, { recursive: true });
  const vis = renderTemporalUpscalerDiagnosticViews(grid, entry, trace);
  const layerPngs: { readonly layer: string; readonly path: string }[] = [];
  for (const layer of vis.layers) {
    const p = resolve(visDir, `${layer.layer}.png`);
    await writeFile(p, encodePng(layer.width, layer.height, layer.rgba8));
    layerPngs.push({ layer: layer.layer, path: p });
  }
  const htmlPath = resolve(visDir, 'index.html');
  const jsonPath = resolve(visDir, 'diagnostic-frame.json');
  await writeFile(htmlPath, vis.html, 'utf8');
  await writeFile(
    jsonPath,
    `${JSON.stringify(
      {
        runId: trace.runId,
        view: trace.view,
        submittedFrame: trace.submittedFrame,
        focusXY: vis.focusXY,
        outputXY: vis.focusXY,
        viewLink: vis.viewLink,
        failureCode: trace.failureCode,
        replayCommand: trace.replayCommand,
        inspectedPixel: vis.inspectedPixel,
        surfaceTrack: trace.surfaceTrack,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  return {
    directory: visDir,
    htmlPath,
    jsonPath,
    layerPngs,
  };
}

async function loadManifestRunBundle(
  absPath: string,
  rawPath: string,
  rawBytes: Uint8Array,
): Promise<CommandResult<TemporalUpscalerRunBundle>> {
  let parsed: TemporalUpscalerPersistedRunManifest;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as TemporalUpscalerPersistedRunManifest;
  } catch (error) {
    return failCommand(
      'temporal-upscaler-manifest-invalid',
      'valid JSON conforming to schemaVersion "temporal-upscaler-run/1"',
      error instanceof Error ? error.message : String(error),
    );
  }
  if (parsed.schemaVersion !== 'temporal-upscaler-run/1' || !Array.isArray(parsed.frames)) {
    return failCommand(
      'temporal-upscaler-manifest-invalid',
      'schemaVersion "temporal-upscaler-run/1" and a frames array',
      'Serialize TemporalUpscaler run bundles via serializeTemporalUpscalerRunManifest.',
    );
  }
  const manifestDir = dirname(absPath);
  const bundle = await hydrateTemporalUpscalerRunManifest(parsed, rawPath, async (rel) => {
    const target = isAbsolute(rel) ? rel : resolve(manifestDir, rel);
    try {
      return new Uint8Array(await readFile(target));
    } catch {
      return null;
    }
  });
  return completeCommand(bundle);
}

async function loadTemporalUpscalerBundleFromDisk(
  absPath: string,
  rawPath: string,
  gridCache: Map<number, TemporalUpscalerFrameDiagnosticGrid>,
): Promise<CommandResult<TemporalUpscalerRunBundle>> {
  let rawBytes: Uint8Array;
  try {
    rawBytes = new Uint8Array(await readFile(absPath));
  } catch (error) {
    return failCommand(
      'artifact-read-failed',
      `readable TemporalUpscaler run or tape at ${absPath}`,
      error instanceof Error ? error.message : String(error),
    );
  }
  const isJson =
    absPath.endsWith('.json') || (rawBytes[0] === 0x7b && !absPath.endsWith('.rhitape'));
  if (isJson) return loadManifestRunBundle(absPath, rawPath, rawBytes);
  const single = await loadSingleTapeAsRunBundle(absPath, rawPath, rawBytes);
  if (!single.ok) return single;
  gridCache.set(0, single.value.singleGrid);
  return completeCommand(single.value.bundle);
}

function resolveTraceTarget(
  input: RhiTemporalUpscalerCliInput,
  summary: TemporalUpscalerRunSummaryOutput,
  bundle: TemporalUpscalerRunBundle,
): { readonly targetFrame: number; readonly targetXY: readonly [number, number] } {
  const firstEntry = bundle.frames[0];
  const fallbackFrame = firstEntry ? firstEntry.submittedFrame : 0;
  const targetFrame =
    input.frame ?? summary.peakFrame ?? summary.firstAnomalyFrame ?? fallbackFrame;
  if (input.x !== undefined && input.y !== undefined) {
    return { targetFrame, targetXY: [input.x, input.y] };
  }
  const peak = summary.worstRegions[0]?.peakPixel;
  if (peak !== undefined) return { targetFrame, targetXY: peak };
  const cx = Math.floor((firstEntry ? firstEntry.outputWidth : 2) / 2);
  const cy = Math.floor((firstEntry ? firstEntry.outputHeight : 2) / 2);
  return { targetFrame, targetXY: [cx, cy] };
}

function createCachedGridOpener(gridCache: Map<number, TemporalUpscalerFrameDiagnosticGrid>) {
  return async (
    frameNum: number,
    entry: TemporalUpscalerCapturedFrameEntry | undefined,
  ): Promise<TemporalUpscalerFrameDiagnosticGrid | null> => {
    const hit = gridCache.get(frameNum);
    if (hit !== undefined) return hit;
    if (!entry?.tapeBytes) return null;
    const dec = decodeTape(entry.tapeBytes);
    if (!dec.ok) return null;
    const lease = await openTapeReplaySession(entry.tapeBytes, dec.value);
    if (!lease.ok) return null;
    try {
      const g = await replayTemporalUpscalerDiagnosticGrid(dec.value, lease.value.session);
      gridCache.set(frameNum, g);
      return g;
    } finally {
      await lease.value.close();
    }
  };
}

export async function runCliTemporalUpscalerCommand(
  projectRoot: string | undefined,
  input: RhiTemporalUpscalerCliInput,
): Promise<CommandResult<RhiTemporalUpscalerCliOutput>> {
  const rawPath = input.run ?? input.artifact;
  if (!rawPath || typeof rawPath !== 'string') {
    return failCommand(
      'temporal-upscaler-input-invalid',
      'a TemporalUpscaler run manifest (.json) or single-frame capture (.rhitape) via --run or --artifact',
      'Pass `forgeax rhi temporalUpscaler --run <temporal-upscaler-run.json|frame.rhitape> --json`.',
    );
  }
  if ((input.x === undefined) !== (input.y === undefined)) {
    return failCommand(
      'temporal-upscaler-input-invalid',
      'both --x and --y output pixel coordinates when tracing a pixel',
      'Omit both --x and --y for Step 1 run summary, or pass both --x <int> --y <int> for pixel trace.',
    );
  }
  const baseDir = projectRoot ?? process.cwd();
  const absPath = isAbsolute(rawPath) ? rawPath : resolve(baseDir, rawPath);
  const gridCache = new Map<number, TemporalUpscalerFrameDiagnosticGrid>();
  const loaded = await loadTemporalUpscalerBundleFromDisk(absPath, rawPath, gridCache);
  if (!loaded.ok) return loaded;
  const bundle = loaded.value;

  const summary = summarizeTemporalUpscalerRun(bundle, input.view);
  if (input.x === undefined && input.y === undefined && input.visualizeDir === undefined) {
    return completeCommand(summary);
  }

  const { targetFrame, targetXY } = resolveTraceTarget(input, summary, bundle);
  try {
    const trace = await traceTemporalUpscalerPixel(bundle, {
      ...(input.view === undefined ? {} : { view: input.view }),
      submittedFrame: targetFrame,
      outputXY: targetXY,
      ...(input.patch === undefined ? {} : { patchRadius: input.patch }),
      ...(input.track === undefined ? {} : { trackFrames: input.track }),
      openGridForFrame: createCachedGridOpener(gridCache),
    });
    if (input.visualizeDir === undefined) return completeCommand(trace);
    const absVis = isAbsolute(input.visualizeDir)
      ? input.visualizeDir
      : resolve(baseDir, input.visualizeDir);
    const frameEntry = bundle.frames.find((f) => f.submittedFrame === targetFrame);
    const grid = gridCache.get(targetFrame);
    if (!grid) {
      return failCommand(
        'temporal-upscaler-capture-missing',
        `an RHI tape capture on frame ${targetFrame} for diagnostic visualization`,
        'Capture frame tape bytes on the target frame before requesting visualization.',
      );
    }
    const visFiles = await writeVisualizationOutput(absVis, grid, frameEntry, trace);
    return completeCommand({ ...trace, visualization: visFiles });
  } catch (error) {
    return failCommand(
      'temporal-upscaler-trace-failed',
      `a replayable TemporalUpscaler frame capture for frame ${targetFrame}`,
      error instanceof Error ? error.message : String(error),
    );
  }
}
