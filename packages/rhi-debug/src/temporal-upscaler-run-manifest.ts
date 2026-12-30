// @forgeax/engine-rhi-debug/src/temporal-upscaler-run-manifest.ts
//
// Compact JSON manifest format for persisted multi-frame TemporalUpscaler diagnostic runs,
// pairing per-frame `.rhitape` captures with deterministic trajectory buffers.

import type {
  TemporalUpscalerCapturedFrameEntry,
  TemporalUpscalerMeasuredBlendFrame,
  TemporalUpscalerMeasuredBlendPixel,
  TemporalUpscalerRunBundle,
} from './temporal-upscaler-diagnostics';
import type {
  TemporalUpscalerConvergenceTrigger,
  TemporalUpscalerReportedAntialiasMode,
  TemporalUpscalerTrackedSurfaceSample,
  TemporalUpscalerTrajectoryEvaluationOptions,
  TemporalUpscalerTrajectoryPhase,
} from './temporal-upscaler-motion-metrics';

export interface TemporalUpscalerPersistedFrameManifest {
  readonly submittedFrame: number;
  readonly view?: string;
  readonly deltaSeconds: number;
  readonly phase: TemporalUpscalerTrajectoryPhase;
  readonly antialiasMode: TemporalUpscalerReportedAntialiasMode;
  readonly renderScale: number;
  readonly inputWidth: number;
  readonly inputHeight: number;
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly jitterPixels: readonly [number, number];
  readonly seed: number;
  readonly channels: 3 | 4;
  /** Relative or absolute path to Float32Array output buffer, or inline compact array for tiny runs. */
  readonly outputLinearFile?: string;
  readonly outputLinearInline?: readonly number[];
  readonly referenceLinearFile?: string;
  readonly referenceLinearInline?: readonly number[];
  readonly disoccludedMaskInline?: readonly number[];
  readonly oldForegroundRgbInline?: readonly number[];
  readonly movingRoiMaskInline?: readonly number[];
  readonly thinLineMaskInline?: readonly number[];
  readonly trackedSurfaces?: readonly TemporalUpscalerTrackedSurfaceSample[];
  readonly convergenceTrigger?: TemporalUpscalerConvergenceTrigger;
  readonly tapePath?: string;
  readonly tapeDigest?: string;
  readonly historyStripped?: boolean;
  readonly measuredBlend?: {
    readonly width: number;
    readonly height: number;
    readonly pixels: Readonly<Record<string, TemporalUpscalerMeasuredBlendPixel>>;
  };
}

export interface TemporalUpscalerPersistedRunManifest {
  readonly schemaVersion: 'temporal-upscaler-run/1';
  readonly runId: string;
  readonly backend: string;
  readonly execution: 'compute' | 'raster';
  readonly defaultView?: string;
  readonly evaluationOptions?: TemporalUpscalerTrajectoryEvaluationOptions;
  readonly frames: readonly TemporalUpscalerPersistedFrameManifest[];
}

function serializeMeasuredBlend(
  mb: TemporalUpscalerMeasuredBlendFrame | undefined,
): TemporalUpscalerPersistedFrameManifest['measuredBlend'] | undefined {
  if (!mb) return undefined;
  const pixels: Record<string, TemporalUpscalerMeasuredBlendPixel> = {};
  if (mb.pixels instanceof Map) {
    for (const [k, v] of mb.pixels) pixels[k] = v;
  } else {
    Object.assign(pixels, mb.pixels);
  }
  return { width: mb.width, height: mb.height, pixels };
}

export function serializeTemporalUpscalerRunManifest(
  bundle: TemporalUpscalerRunBundle,
  options: {
    readonly inlineBuffers?: boolean;
    readonly frameFileNames?: (frame: number) => {
      readonly outputFile: string;
      readonly referenceFile: string;
      readonly tapeFile?: string;
    };
  } = {},
): TemporalUpscalerPersistedRunManifest {
  const inline = options.inlineBuffers ?? options.frameFileNames === undefined;
  return {
    schemaVersion: 'temporal-upscaler-run/1',
    runId: bundle.runId,
    backend: bundle.backend,
    execution: bundle.execution,
    ...(bundle.defaultView === undefined ? {} : { defaultView: bundle.defaultView }),
    ...(bundle.evaluationOptions === undefined
      ? {}
      : { evaluationOptions: bundle.evaluationOptions }),
    frames: bundle.frames.map((f) => {
      const files = options.frameFileNames?.(f.submittedFrame);
      const mb = serializeMeasuredBlend(f.measuredBlend);
      return {
        submittedFrame: f.submittedFrame,
        ...(f.view === undefined ? {} : { view: f.view }),
        deltaSeconds: f.deltaSeconds,
        phase: f.phase,
        antialiasMode: f.antialiasMode,
        renderScale: f.renderScale,
        inputWidth: f.inputWidth,
        inputHeight: f.inputHeight,
        outputWidth: f.outputWidth,
        outputHeight: f.outputHeight,
        jitterPixels: f.jitterPixels,
        seed: f.seed,
        channels: f.channels ?? 4,
        ...(inline
          ? {
              outputLinearInline: Array.from(f.outputLinear, (v) => Number(v.toFixed(6))),
              referenceLinearInline: Array.from(f.referenceLinear, (v) => Number(v.toFixed(6))),
            }
          : {
              ...(files?.outputFile ? { outputLinearFile: files.outputFile } : {}),
              ...(files?.referenceFile ? { referenceLinearFile: files.referenceFile } : {}),
            }),
        ...(f.disoccludedMask === undefined
          ? {}
          : { disoccludedMaskInline: [...f.disoccludedMask].map((v) => (v ? 1 : 0)) }),
        ...(f.oldForegroundRgb === undefined
          ? {}
          : {
              oldForegroundRgbInline: Array.from(f.oldForegroundRgb, (v) => Number(v.toFixed(5))),
            }),
        ...(f.movingRoiMask === undefined
          ? {}
          : { movingRoiMaskInline: [...f.movingRoiMask].map((v) => (v ? 1 : 0)) }),
        ...(f.thinLineMask === undefined
          ? {}
          : { thinLineMaskInline: [...f.thinLineMask].map((v) => (v ? 1 : 0)) }),
        ...(f.trackedSurfaces === undefined ? {} : { trackedSurfaces: f.trackedSurfaces }),
        ...(f.convergenceTrigger === undefined ? {} : { convergenceTrigger: f.convergenceTrigger }),
        ...((files?.tapeFile ?? f.tapePath) === undefined
          ? {}
          : { tapePath: files?.tapeFile ?? f.tapePath }),
        ...(f.tapeDigest === undefined ? {} : { tapeDigest: f.tapeDigest }),
        ...(f.historyStripped === undefined ? {} : { historyStripped: f.historyStripped }),
        ...(mb === undefined ? {} : { measuredBlend: mb }),
      };
    }),
  };
}

async function readFloatBufferOrInline(
  fileRef: string | undefined,
  inlineValues: readonly number[] | undefined,
  readRelativeBytes: (relPath: string) => Promise<Uint8Array | null>,
): Promise<Float32Array | readonly number[]> {
  if (fileRef !== undefined) {
    const b = await readRelativeBytes(fileRef);
    if (b !== null) {
      return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    }
  }
  return inlineValues ?? [];
}

function hydrateOptionalFrameMasks(
  mf: TemporalUpscalerPersistedFrameManifest,
): Partial<TemporalUpscalerCapturedFrameEntry> {
  return {
    ...(mf.view === undefined ? {} : { view: mf.view }),
    ...(mf.disoccludedMaskInline === undefined
      ? {}
      : { disoccludedMask: Uint8Array.from(mf.disoccludedMaskInline) }),
    ...(mf.oldForegroundRgbInline === undefined
      ? {}
      : { oldForegroundRgb: Float32Array.from(mf.oldForegroundRgbInline) }),
    ...(mf.movingRoiMaskInline === undefined
      ? {}
      : { movingRoiMask: Uint8Array.from(mf.movingRoiMaskInline) }),
    ...(mf.thinLineMaskInline === undefined
      ? {}
      : { thinLineMask: Uint8Array.from(mf.thinLineMaskInline) }),
    ...(mf.trackedSurfaces === undefined ? {} : { trackedSurfaces: mf.trackedSurfaces }),
    ...(mf.convergenceTrigger === undefined ? {} : { convergenceTrigger: mf.convergenceTrigger }),
  };
}

function hydrateOptionalFrameArtifacts(
  mf: TemporalUpscalerPersistedFrameManifest,
  tapeBytes: Uint8Array | undefined,
): Partial<TemporalUpscalerCapturedFrameEntry> {
  return {
    ...(mf.tapePath === undefined ? {} : { tapePath: mf.tapePath }),
    ...(mf.tapeDigest === undefined ? {} : { tapeDigest: mf.tapeDigest }),
    ...(tapeBytes === undefined ? {} : { tapeBytes }),
    ...(mf.historyStripped === undefined ? {} : { historyStripped: mf.historyStripped }),
    ...(mf.measuredBlend === undefined ? {} : { measuredBlend: mf.measuredBlend }),
  };
}

async function hydrateSingleFrameManifest(
  mf: TemporalUpscalerPersistedFrameManifest,
  readRelativeBytes: (relPath: string) => Promise<Uint8Array | null>,
): Promise<TemporalUpscalerCapturedFrameEntry> {
  const outputLinear = await readFloatBufferOrInline(
    mf.outputLinearFile,
    mf.outputLinearInline,
    readRelativeBytes,
  );
  const referenceLinear = await readFloatBufferOrInline(
    mf.referenceLinearFile,
    mf.referenceLinearInline,
    readRelativeBytes,
  );
  const tb = mf.tapePath !== undefined ? await readRelativeBytes(mf.tapePath) : null;
  return {
    submittedFrame: mf.submittedFrame,
    deltaSeconds: mf.deltaSeconds,
    phase: mf.phase,
    antialiasMode: mf.antialiasMode,
    renderScale: mf.renderScale,
    inputWidth: mf.inputWidth,
    inputHeight: mf.inputHeight,
    outputWidth: mf.outputWidth,
    outputHeight: mf.outputHeight,
    jitterPixels: mf.jitterPixels,
    seed: mf.seed,
    channels: mf.channels,
    outputLinear,
    referenceLinear,
    ...hydrateOptionalFrameMasks(mf),
    ...hydrateOptionalFrameArtifacts(mf, tb ?? undefined),
  };
}

export async function hydrateTemporalUpscalerRunManifest(
  manifest: TemporalUpscalerPersistedRunManifest,
  cliRunPath: string,
  readRelativeBytes: (relPath: string) => Promise<Uint8Array | null>,
): Promise<TemporalUpscalerRunBundle> {
  const frames: TemporalUpscalerCapturedFrameEntry[] = [];
  for (const mf of manifest.frames) {
    frames.push(await hydrateSingleFrameManifest(mf, readRelativeBytes));
  }
  return {
    runId: manifest.runId,
    backend: manifest.backend,
    execution: manifest.execution,
    ...(manifest.defaultView === undefined ? {} : { defaultView: manifest.defaultView }),
    cliRunPath,
    ...(manifest.evaluationOptions === undefined
      ? {}
      : { evaluationOptions: manifest.evaluationOptions }),
    frames,
  };
}
