import type { RecorderSession } from '@forgeax/engine-profiler';
import type { RecorderAttachment, Tape } from '@forgeax/engine-rhi-debug';
import {
  type ArtifactRef,
  createPreviewArtifactManifest,
  type PreviewArtifactManifest,
  type SnapshotRef,
  type ToolTiming,
} from '@forgeax/engine-tool-runtime';
import { encodeBase64, err, ok, type Result, sha256Async } from '@forgeax/engine-types';
import { getRhiDebugHostHooks } from '@forgeax/engine-types/internal/domain-hooks';
import { createRandomUuid } from '@forgeax/engine-types/internal/random-uuid';
import { createApp } from '../browser';
import type { App, AppHostAdapter, CreateAppOptions } from '../types';
import {
  createToolPreviewRecipe,
  type ToolPreviewAction,
  type ToolPreviewRecipe,
  type ToolPreviewTrace,
} from './recipe';

export type ToolPreviewResourceKind = 'material' | 'mesh' | 'texture' | 'vfx';

export interface ToolPreviewResourceRequest {
  readonly kind: ToolPreviewResourceKind;
  readonly guid: string;
  readonly size?: number;
}

export interface ToolPreviewResourceFacts
  extends Pick<ToolPreviewResourceRequest, 'kind' | 'guid'> {
  readonly asset: unknown;
  readonly digest?: string;
  readonly ownerFacts?: Readonly<Record<string, string | number | boolean>>;
  readonly observation?: Readonly<Record<string, string | number | boolean | readonly number[]>>;
}

export interface ToolPreviewHostOptions {
  readonly runId?: string;
  readonly recipe: ToolPreviewRecipe;
  readonly snapshot: SnapshotRef;
  readonly canvas?: HTMLCanvasElement;
  readonly root?: Document | HTMLElement;
  readonly app?: Omit<CreateAppOptions, 'rhi'>;
  readonly bundler?: AppHostAdapter;
  readonly resource?: ToolPreviewResourceRequest;
  readonly prepare?: (
    app: App,
  ) => void | ToolPreviewResourceFacts | Promise<void | ToolPreviewResourceFacts>;
  /** Refresh producer-owned resource facts after the bounded real frame run. */
  readonly collectResourceFacts?: (
    app: App,
    current: ToolPreviewResourceFacts | undefined,
  ) => void | ToolPreviewResourceFacts | Promise<void | ToolPreviewResourceFacts>;
  /** Dispose producer-owned preview attachments before the App. */
  readonly onDispose?: (app: App) => void | Promise<void>;
  readonly executeAction?: (action: ToolPreviewAction, app: App) => boolean | Promise<boolean>;
}

export interface ToolPreviewHostError {
  readonly code: 'tool-preview-capability-unavailable' | 'tool-preview-bootstrap-failed';
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly phase: string; readonly cause?: unknown };
}

export interface ToolPreviewHost {
  readonly app: App;
  readonly recipe: ToolPreviewRecipe;
  readonly trace: ToolPreviewTrace;
  capture(): Promise<Result<ToolPreviewCaptureResult, ToolPreviewHostError>>;
  run(): Promise<Result<ToolPreviewRunResult, ToolPreviewHostError>>;
  dispose(): Promise<Result<void, ToolPreviewHostError>>;
}

export interface ToolPreviewCaptureResult {
  readonly recipe: ToolPreviewRecipe;
  readonly snapshot: SnapshotRef;
  readonly trace: ToolPreviewTrace;
  readonly captureId: string;
  readonly actionTrace: readonly ToolPreviewAction[];
  readonly tape: {
    readonly runId: string;
    readonly jsonUri: string;
    readonly blobUri: string;
    readonly byteLength: number;
  };
  readonly profile: { readonly captureId: string; readonly uri: string };
  readonly capturePng: { readonly uri: string; readonly width: number; readonly height: number };
  readonly executeDurationMs: number;
  readonly captureDurationMs: number;
  readonly browserJsHeapBytes?: number;
  readonly appErrors: readonly unknown[];
  readonly resource?: ToolPreviewResourceFacts;
}

export interface ToolPreviewRunResult
  extends Pick<
    ToolPreviewCaptureResult,
    'trace' | 'captureId' | 'actionTrace' | 'tape' | 'profile' | 'capturePng' | 'resource'
  > {
  readonly appErrors?: readonly unknown[];
  readonly drawCalls: number;
  readonly committedDrawIndex: number;
  readonly nonBlackPixels: number;
  readonly png: ToolPreviewCaptureResult['capturePng'];
  readonly manifest: PreviewArtifactManifest;
  readonly artifacts: readonly ArtifactRef[];
  readonly operationTiming: ToolTiming;
}

function layoutCanvas(canvas: HTMLCanvasElement, recipe: ToolPreviewRecipe): void {
  canvas.width = recipe.viewport.width;
  canvas.height = recipe.viewport.height;
  Object.assign(canvas.style, {
    position: 'fixed',
    inset: '0',
    width: `${recipe.viewport.width}px`,
    height: `${recipe.viewport.height}px`,
    opacity: '1',
    visibility: 'visible',
    pointerEvents: 'auto',
  });
}

function appendCanvas(canvas: HTMLCanvasElement, root: Document | HTMLElement | undefined): void {
  if (canvas.isConnected) return;
  const parent =
    typeof Document !== 'undefined' && root instanceof Document
      ? root.body
      : (root ?? (typeof document === 'undefined' ? undefined : document.body));
  parent?.appendChild(canvas);
}

const removeOwnedCanvas = (canvas: HTMLCanvasElement, owned: boolean): void => {
  if (owned && canvas.isConnected) canvas.remove();
};
const bytesToDataUri = (bytes: Uint8Array, mediaType: string): string =>
  `data:${mediaType};base64,${encodeBase64(bytes)}`;
const sha256 = async (bytes: Uint8Array): Promise<string> => `sha256:${await sha256Async(bytes)}`;
const dataUriBytes = (uri: string): Uint8Array =>
  Uint8Array.from(atob(uri.slice(uri.indexOf(',') + 1)), (char) => char.charCodeAt(0));
const RENDER_DRAW_KINDS = new Set(['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect']);
const isRenderDraw = (kind: string): boolean => RENDER_DRAW_KINDS.has(kind);
const countDrawCalls = (tape: Tape): number => {
  const indexFn = getRhiDebugHostHooks()?.buildTapeIndex;
  if (indexFn === undefined) return 0;
  return (indexFn(tape) as { works: readonly { kind: string }[] }).works.filter((work) =>
    isRenderDraw(work.kind),
  ).length;
};
const lastRenderDrawIndex = (tape: Tape): number => {
  const indexFn = getRhiDebugHostHooks()?.buildTapeIndex;
  if (indexFn === undefined) return -1;
  return (indexFn(tape) as { works: readonly { kind: string; workIndex: number }[] }).works.reduce(
    (last, work) => (isRenderDraw(work.kind) ? work.workIndex : last),
    -1,
  );
};

function resourceSubjectDigest(resource: ToolPreviewResourceFacts | undefined): string | undefined {
  if (resource === undefined) return undefined;
  const asset =
    typeof resource.asset === 'object' && resource.asset !== null
      ? (resource.asset as Record<string, unknown>)
      : undefined;
  const candidates = [
    resource.observation?.subjectDigest,
    resource.digest,
    asset?.digest,
    asset?.programFingerprint,
  ];
  return candidates.find((value): value is string => typeof value === 'string' && value.length > 0);
}

const TOOL_PREVIEW_SUBJECT_DRAW_MINIMUMS: Readonly<Record<ToolPreviewResourceKind, number>> = {
  material: 2,
  mesh: 0,
  texture: 0,
  vfx: 2,
};

/**
 * Apply the shared preview draw policy to tape and native evidence. Mesh and
 * texture previews accept one render draw; material previews retain the
 * two-draw canonical-only guard.
 */
export function toolPreviewSubjectDrawn(kind: ToolPreviewResourceKind, drawCalls: number): boolean {
  return drawCalls > TOOL_PREVIEW_SUBJECT_DRAW_MINIMUMS[kind];
}

function resourceSubjectDrawn(resource: ToolPreviewResourceFacts, drawCalls: number): boolean {
  if (resource.kind !== 'vfx') return toolPreviewSubjectDrawn(resource.kind, drawCalls);
  return resource.observation !== undefined;
}

function isPreviewCapabilityUnavailable(cause: unknown): cause is {
  readonly code: 'tool-preview-capability-unavailable';
  readonly expected?: string;
  readonly hint?: string;
  readonly detail?: unknown;
} {
  return (
    cause !== null &&
    typeof cause === 'object' &&
    (cause as { readonly code?: unknown }).code === 'tool-preview-capability-unavailable'
  );
}

const TOOL_PREVIEW_FRAME_CREDIT_TIMEOUT_MS = 30_000;

/**
 * Deterministic preview stepping shares the App frame authority with rAF.
 * Renderer receipts are asynchronous, so a paused sequence must yield and
 * retry when the authority reports exhausted frame credit.
 */
export async function stepToolPreviewFrame(
  app: App,
  deltaSeconds: number,
): Promise<ReturnType<App['stepFrame']>> {
  const startedAtMs = performance.now();
  for (;;) {
    const stepped = app.stepFrame(deltaSeconds);
    if (stepped.ok) return stepped;
    if (stepped.error.code !== 'app-frame-step-invalid' || stepped.error.detail.reason !== 'credit')
      return stepped;
    if (performance.now() - startedAtMs >= TOOL_PREVIEW_FRAME_CREDIT_TIMEOUT_MS) return stepped;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function previewErr(
  code: ToolPreviewHostError['code'],
  phase: string,
  expected: string,
  hint: string,
  cause?: unknown,
): Result<never, ToolPreviewHostError> {
  return err({ code, expected, hint, detail: cause === undefined ? { phase } : { phase, cause } });
}

const bootstrapFail = (phase: string, expected: string, hint: string, cause?: unknown) =>
  previewErr('tool-preview-bootstrap-failed', phase, expected, hint, cause);

const capabilityFail = (phase: string, expected: string, hint: string, cause?: unknown) =>
  previewErr('tool-preview-capability-unavailable', phase, expected, hint, cause);

function readUsedJsHeapBytes(): number | undefined {
  const memory = (
    performance as Performance & { readonly memory?: { readonly usedJSHeapSize?: number } }
  ).memory?.usedJSHeapSize;
  return typeof memory === 'number' && Number.isFinite(memory) && memory >= 0
    ? Math.round(memory)
    : undefined;
}

function countNonBlackPixels(ctx: CanvasRenderingContext2D, width: number, height: number): number {
  const pixels = ctx.getImageData(0, 0, width, height).data;
  let count = 0;
  for (let i = 0; i < pixels.length; i += 4)
    if ((pixels[i] ?? 0) + (pixels[i + 1] ?? 0) + (pixels[i + 2] ?? 0) > 0) count += 1;
  return count;
}

function resolveReplayHooks() {
  const rhiHooks = getRhiDebugHostHooks();
  if (rhiHooks?.requestReplayBackend === undefined || rhiHooks.openReplay === undefined) {
    return capabilityFail(
      'replay-runtime',
      'installed RHI Debug replay hooks (rhiDebugPlugin)',
      'call installRhiDebugHostHooks() or install rhiDebugPlugin() before running tool preview replay',
    );
  }
  return ok(
    rhiHooks as Required<Pick<typeof rhiHooks, 'requestReplayBackend' | 'openReplay'>> &
      typeof rhiHooks,
  );
}

function decodeReplayRgbaPixels(
  decodeRgba:
    | ((
        bytes: Uint8Array,
        format: string,
        width: number,
        height: number,
      ) => Uint8ClampedArray | Uint8Array | undefined)
    | undefined,
  bytes: Uint8Array,
  format: string | undefined,
  width: number,
  height: number,
): Uint8ClampedArray<ArrayBuffer> | undefined {
  const rgba =
    format === undefined || decodeRgba === undefined
      ? undefined
      : decodeRgba(bytes, format, width, height);
  if (!rgba || width <= 0 || height <= 0) return undefined;
  return rgba instanceof Uint8ClampedArray && rgba.buffer instanceof ArrayBuffer
    ? (rgba as Uint8ClampedArray<ArrayBuffer>)
    : new Uint8ClampedArray(rgba);
}

function startOptionalProfileSession(
  profiler: NonNullable<ToolPreviewHostOptions['app']>['profiler'],
  frames: number,
) {
  if (profiler === undefined) return ok(undefined);
  return profiler.startCapture({ frameLimit: frames, eventLimit: 1024 });
}

function finishOptionalProfile(
  session: RecorderSession | undefined,
  runId: string,
): Result<{ readonly captureId: string; readonly bytes: Uint8Array }, ToolPreviewHostError> {
  if (session === undefined) return ok({ captureId: runId, bytes: new Uint8Array() });
  const finished = session.finish();
  if (!finished.ok) {
    return bootstrapFail(
      'profiler-finish',
      'the bounded App profiler to finish with ProfileCapture',
      finished.error.hint,
      finished.error,
    );
  }
  return ok({
    captureId: finished.value.captureId,
    bytes: new TextEncoder().encode(JSON.stringify(finished.value)),
  });
}

async function replayAndEncodeFrame(
  parsed: { readonly value: Tape },
  drawCalls: number,
  appErrors: readonly unknown[],
): Promise<
  Result<
    { committedDrawIndex: number; outputCanvas: HTMLCanvasElement; nonBlackPixels: number },
    ToolPreviewHostError
  >
> {
  const gpu = (globalThis.navigator as { readonly gpu?: GPU } | undefined)?.gpu;
  if (gpu === undefined)
    return capabilityFail(
      'replay-runtime',
      'a fresh browser WebGPU runtime for offline replay',
      'Run replay in an isolated browser process; do not reuse the capture device.',
    );
  const resolvedHooks = resolveReplayHooks();
  if (!resolvedHooks.ok) return resolvedHooks;
  const rhiHooks = resolvedHooks.value;
  // The device is requested with the features and limits the tape recorded.
  const backend = (await rhiHooks.requestReplayBackend(parsed.value, gpu)) as Result<
    { dispose(): void },
    unknown
  >;
  if (!backend.ok)
    return capabilityFail(
      'replay-device',
      'a fresh WebGPU device for offline replay',
      'the capture device cannot be reused as a substitute for fresh-device replay',
      backend.error,
    );
  const replayResult = (await rhiHooks.openReplay(parsed.value, backend.value)) as Result<
    {
      inspectWork(
        index: number,
        fields: readonly string[],
      ): Promise<
        Result<
          {
            attachment?: {
              width?: number;
              height?: number;
              format?: string;
              bytes: Uint8Array;
            };
          },
          { hint: string }
        >
      >;
      dispose(): void;
    },
    { hint: string }
  >;
  if (!replayResult.ok) backend.value.dispose();
  if (!replayResult.ok)
    return bootstrapFail(
      'replay-create',
      'the self-contained tape to replay on a fresh WebGPU device',
      replayResult.error.hint,
      replayResult.error,
    );
  const replay = replayResult.value;
  let committedDrawIndex: number;
  let outputCanvas: HTMLCanvasElement;
  let outputContext: CanvasRenderingContext2D;
  try {
    if (drawCalls === 0)
      return bootstrapFail(
        'replay-draws',
        'the preview recipe to submit at least one render draw',
        'seed a visible mesh and camera before capturing the preview frame',
        { appErrors },
      );
    committedDrawIndex = lastRenderDrawIndex(parsed.value);
    if (committedDrawIndex < 0)
      return bootstrapFail(
        'replay-draws',
        'the preview tape to contain a render draw after compute work',
        'seed a visible render output after simulation dispatches before capturing the preview frame',
        { appErrors },
      );
    const committed = await replay.inspectWork(committedDrawIndex, ['pixels']);
    if (!committed.ok || committed.value.attachment === undefined)
      return bootstrapFail(
        'replay-inspect',
        'the fresh replay session to expose a color attachment for the final render work',
        committed.ok
          ? 'the tape contains no readable color attachment for PNG evidence'
          : committed.error.hint,
        committed.ok ? undefined : committed.error,
      );
    const { width = 0, height = 0, format, bytes } = committed.value.attachment;
    const pixels = decodeReplayRgbaPixels(rhiHooks.decodeToRgba8, bytes, format, width, height);
    if (!pixels)
      return bootstrapFail(
        'png-readback',
        'the replayed color attachment to have a supported display format',
        'move PNG encoding to the producer-owned preview shell for unsupported formats',
        { format, width, height },
      );
    outputCanvas = document.createElement('canvas');
    outputCanvas.width = width;
    outputCanvas.height = height;
    const ctx = outputCanvas.getContext('2d');
    if (ctx === null)
      return bootstrapFail(
        'png-encode',
        'the browser to provide a 2D canvas context for replay PNG encoding',
        'enable the browser canvas 2D context before running the preview host',
      );
    outputContext = ctx;
    outputContext.putImageData(new ImageData(pixels, width, height), 0, 0);
  } finally {
    await replay.dispose();
    backend.value.dispose();
  }
  const nonBlackPixels = countNonBlackPixels(
    outputContext,
    outputCanvas.width,
    outputCanvas.height,
  );
  if (nonBlackPixels === 0)
    return bootstrapFail(
      'png-non-black',
      'the replayed PNG to contain non-black pixels',
      'inspect the RHI tape and renderer draw submission before accepting the preview',
    );
  return ok({ committedDrawIndex, outputCanvas, nonBlackPixels });
}

export async function replayToolPreviewCapture(
  capture: ToolPreviewCaptureResult,
): Promise<Result<ToolPreviewRunResult, ToolPreviewHostError>> {
  const analyzeStartedAtMs = performance.now();
  const tapeBytes = dataUriBytes(capture.tape.jsonUri);
  const decodeFn = getRhiDebugHostHooks()?.decodeTape;
  if (decodeFn === undefined)
    return capabilityFail(
      'replay-runtime',
      'installed RHI Debug decodeTape hook (rhiDebugPlugin)',
      'call installRhiDebugHostHooks() or install rhiDebugPlugin() before running tool preview replay',
    );
  const parsed = decodeFn(tapeBytes) as Result<Tape, { hint: string }>;
  if (!parsed.ok)
    return bootstrapFail(
      'tape-parse',
      'the finalized tape to deserialize for fresh-device replay',
      parsed.error.hint,
      parsed.error,
    );
  const drawCalls = countDrawCalls(parsed.value);
  const resource =
    capture.resource !== undefined &&
    capture.resource.kind !== 'texture' &&
    capture.resource.observation === undefined &&
    capture.resource.ownerFacts !== undefined &&
    resourceSubjectDrawn(capture.resource, drawCalls)
      ? { ...capture.resource, observation: capture.resource.ownerFacts }
      : capture.resource;
  const subjectDigest = resourceSubjectDigest(resource);
  if (resource !== undefined && subjectDigest === undefined)
    return bootstrapFail(
      'resource-identity',
      'the resource owner to publish a subject identity before evidence publication',
      'repair AssetRegistry owner facts or post-frame observation; recipe and trace are not subject identity',
      {
        kind: resource.kind,
        drawCalls,
        ownerFactsPublished: resource.ownerFacts !== undefined,
        observationPublished: resource.observation !== undefined,
      },
    );
  const replayed = await replayAndEncodeFrame(parsed, drawCalls, capture.appErrors);
  if (!replayed.ok) return replayed;
  const { committedDrawIndex, outputCanvas, nonBlackPixels } = replayed.value;
  const analyzeDurationMs = performance.now() - analyzeStartedAtMs;
  const finalizeStartedAtMs = performance.now();
  const pngUri = outputCanvas.toDataURL('image/png');
  const pngBytes = dataUriBytes(pngUri);
  if (
    !capture.capturePng.uri.startsWith('data:image/png') ||
    capture.capturePng.width <= 0 ||
    capture.capturePng.height <= 0
  )
    return bootstrapFail(
      'capture-png',
      'the capture browser to provide a PNG before fresh replay',
      'capture the rendered canvas before closing the capture carrier; do not reuse the replay PNG',
    );
  const capturePngBytes = dataUriBytes(capture.capturePng.uri);
  if (capturePngBytes.byteLength === 0)
    return bootstrapFail(
      'capture-png',
      'the capture PNG to contain encoded bytes',
      'repair the capture carrier readback before publishing evidence',
    );
  const profileBytes = dataUriBytes(capture.profile.uri);
  const [tapeDigest, capturePngDigest, pngDigest, profileDigest, presentationDigest] =
    await Promise.all([
      sha256(tapeBytes),
      sha256(capturePngBytes),
      sha256(pngBytes),
      sha256(profileBytes),
      sha256(new TextEncoder().encode(capture.trace.presentation)),
    ]);
  const manifest = createPreviewArtifactManifest({
    schemaVersion: '2.0.0',
    identity: {
      runId: capture.tape.runId,
      snapshotDigest: capture.snapshot.digest,
      subjectDigest: subjectDigest ?? capture.snapshot.digest,
      presentationDigest,
      frameId: 0,
      captureId: capture.captureId,
    },
    artifacts: [
      {
        owner: 'rhi-debug',
        kind: 'rhi-tape',
        role: 'rhi-tape',
        uri: capture.tape.jsonUri,
        digest: tapeDigest,
        byteLength: tapeBytes.byteLength,
        mediaType: 'application/json',
        derivedFrom: [],
      },
      {
        owner: 'visual',
        kind: 'png',
        role: 'capture',
        uri: capture.capturePng.uri,
        digest: capturePngDigest,
        byteLength: capturePngBytes.byteLength,
        mediaType: 'image/png',
        derivedFrom: [tapeDigest],
      },
      {
        owner: 'rhi-debug-replay',
        kind: 'png',
        role: 'fresh-replay',
        uri: pngUri,
        digest: pngDigest,
        byteLength: pngBytes.byteLength,
        mediaType: 'image/png',
        derivedFrom: [tapeDigest, capturePngDigest],
      },
      {
        owner: 'profiler',
        kind: 'profile-capture',
        role: 'profile-capture',
        uri: capture.profile.uri,
        digest: profileDigest,
        byteLength: profileBytes.byteLength,
        mediaType: 'application/json',
        derivedFrom: [],
      },
    ],
  });
  const finalizeDurationMs = performance.now() - finalizeStartedAtMs;
  const durationMs =
    capture.executeDurationMs + capture.captureDurationMs + analyzeDurationMs + finalizeDurationMs;
  const heapNow = readUsedJsHeapBytes();
  const browserJsHeapBytes =
    heapNow !== undefined
      ? Math.max(heapNow, capture.browserJsHeapBytes ?? 0)
      : capture.browserJsHeapBytes;
  const na = { status: 'not-applicable' } as const;
  return ok({
    trace: capture.trace,
    captureId: capture.captureId,
    drawCalls,
    committedDrawIndex,
    nonBlackPixels,
    actionTrace: capture.actionTrace,
    tape: capture.tape,
    profile: capture.profile,
    capturePng: capture.capturePng,
    appErrors: capture.appErrors,
    png: { uri: pngUri, width: outputCanvas.width, height: outputCanvas.height },
    manifest,
    artifacts: manifest.artifacts.flatMap((a) =>
      a.kind === 'rhi-tape' || a.kind === 'png' || a.kind === 'profile-capture'
        ? [{ kind: a.kind, digest: a.digest, uri: a.uri, sizeBytes: a.byteLength }]
        : [],
    ),
    operationTiming: {
      startedAtMs: 0,
      endedAtMs: durationMs,
      durationMs,
      phases: {
        lookup: na,
        lease: na,
        transport: na,
        execute: {
          status: 'observed',
          durationMs: capture.executeDurationMs,
          workUnits: capture.recipe.frames,
        },
        capture: { status: 'observed', durationMs: capture.captureDurationMs },
        finalize: { status: 'observed', durationMs: finalizeDurationMs },
        analyze: { status: 'observed', durationMs: analyzeDurationMs },
      },
      unattributedMs: 0,
      resources: {
        'node-rss': na,
        'browser-js-heap':
          browserJsHeapBytes === undefined
            ? { status: 'unavailable', reason: 'performance.memory is not exposed' }
            : {
                status: 'observed',
                bytes: browserJsHeapBytes,
                source: 'maximum performance.memory.usedJSHeapSize across capture and replay',
              },
        'artifact-bytes': {
          status: 'observed',
          bytes:
            tapeBytes.byteLength +
            capturePngBytes.byteLength +
            pngBytes.byteLength +
            profileBytes.byteLength,
          source: 'browser-produced artifact payloads',
        },
        'gpu-memory': {
          status: 'unavailable',
          reason: 'WebGPU does not expose portable allocation totals',
        },
      },
    },
    ...(resource === undefined ? {} : { resource }),
  });
}

/** The preview canvas, laid out and connected: the caller's, or one created in the root. */
function acquirePreviewCanvas(
  options: ToolPreviewHostOptions,
  recipe: ReturnType<typeof createToolPreviewRecipe>,
): Result<{ canvas: HTMLCanvasElement; ownsCanvas: boolean }, ToolPreviewHostError> {
  const doc = options.root ?? (typeof document === 'undefined' ? undefined : document);
  if (options.canvas === undefined && doc === undefined)
    return capabilityFail(
      'canvas',
      'a DOM document or caller-owned HTMLCanvasElement',
      'run the browser host or provide an attached canvas; headless does not mean RHI-null',
    );
  const canvas =
    options.canvas ??
    (typeof Document !== 'undefined' && doc instanceof Document
      ? doc.createElement('canvas')
      : undefined);
  if (canvas === undefined)
    return capabilityFail(
      'canvas',
      'root document can create an HTMLCanvasElement',
      'provide a document root or an existing canvas',
    );
  layoutCanvas(canvas, recipe);
  appendCanvas(canvas, options.root);
  if (!canvas.isConnected)
    return bootstrapFail(
      'canvas',
      'preview canvas is connected before App creation',
      'attach the canvas to the document or pass a connected caller-owned canvas',
    );
  return ok({ canvas, ownsCanvas: options.canvas === undefined });
}

export async function createToolPreviewHost(
  options: ToolPreviewHostOptions,
): Promise<Result<ToolPreviewHost, ToolPreviewHostError>> {
  const recipe = createToolPreviewRecipe(options.recipe);
  const runId = options.runId ?? `preview-${createRandomUuid()}`;
  const acquired = acquirePreviewCanvas(options, recipe);
  if (!acquired.ok) return acquired;
  const { canvas, ownsCanvas } = acquired.value;

  // The App's kernel creates the WebGPU device; the recorder attaches to it there. App owns
  // the attachment and releases it with the renderer.
  let recorder: RecorderAttachment | undefined;
  const profiler = options.app?.profiler;
  const appResult = await createApp(
    canvas,
    { ...(options.app ?? {}), ...(profiler === undefined ? {} : { profiler }) },
    {
      ...(options.bundler ?? {}),
      attachGpuDeviceRecorder: async (device, surface): Promise<RecorderAttachment> => {
        const customAttach = options.bundler?.attachGpuDeviceRecorder;
        if (customAttach !== undefined) {
          const attached = await customAttach(device, surface);
          recorder = attached;
          return attached;
        }
        const hookAttach = getRhiDebugHostHooks()?.attachGpuDeviceRecorder;
        if (hookAttach !== undefined) {
          const attached = (await hookAttach(
            device,
            surface === undefined ? {} : { surface },
          )) as Result<RecorderAttachment, { readonly hint: string }>;
          if (!attached.ok) throw new Error(attached.error.hint);
          recorder = attached.value;
          return attached.value;
        }
        throw new Error(
          'RHI Debug recorder is unavailable; pass bundler.attachGpuDeviceRecorder or install rhiDebugPlugin().',
        );
      },
    },
  );
  if (!appResult.ok) {
    removeOwnedCanvas(canvas, ownsCanvas);
    return bootstrapFail(
      'renderer',
      'createApp constructs a real WebGPU Renderer',
      'inspect the structured App/RHI error; the preview must not fall back to RHI-null',
      appResult.error,
    );
  }
  const app = appResult.value;
  if (recorder === undefined) {
    await app.dispose();
    removeOwnedCanvas(canvas, ownsCanvas);
    return capabilityFail(
      'rhi-debug',
      'a real WebGPU adapter and device',
      'install or enable WebGPU; do not replace this route with RHI-null',
    );
  }
  const attachment: RecorderAttachment = recorder;
  const appErrors: unknown[] = [];
  const unsubscribeAppErrors = app.onError((error) => appErrors.push(error));
  const rollbackStartup = async () => {
    unsubscribeAppErrors();
    await app.dispose();
    removeOwnedCanvas(canvas, ownsCanvas);
  };
  let resourceFacts: ToolPreviewResourceFacts | undefined;
  try {
    const prepared = await options.prepare?.(app);
    if (prepared !== undefined) resourceFacts = prepared;
  } catch (cause) {
    await rollbackStartup();
    const isResource = options.resource !== undefined;
    const phase = isResource ? 'resource-bootstrap' : 'project-bootstrap';
    if (isPreviewCapabilityUnavailable(cause))
      return capabilityFail(
        phase,
        cause.expected ?? 'the preview resource capability',
        cause.hint ?? 'Use a supported preview representation or inspect the producer limitation.',
        cause.detail ?? cause,
      );
    return bootstrapFail(
      phase,
      isResource
        ? 'the resource preview bootstrap to prepare the preview World'
        : 'the project bootstrap to prepare the preview World',
      isResource
        ? 'Repair the resource owner, cooked payload, or preview environment before retrying the same recipe.'
        : 'Repair the project Entry, assets, or scene before retrying the same recipe.',
      cause,
    );
  }
  const attached = app.renderer.attach(app.world);
  if (!attached.ok) {
    await rollbackStartup();
    return bootstrapFail(
      'world-attach',
      'the preview World to attach to the real Renderer before stepping',
      attached.error.hint,
      attached.error,
    );
  }
  const profileSession = startOptionalProfileSession(profiler, recipe.frames);
  if (!profileSession.ok) {
    await rollbackStartup();
    return bootstrapFail(
      'profiler',
      'the App profiler to start a bounded capture',
      profileSession.error.hint,
      profileSession.error,
    );
  }
  const trace: ToolPreviewTrace = {
    events: ['canvas-created', 'rhi-debug-armed', 'renderer-created'],
    presentation: recipe.presentation,
  };
  let disposed = false;
  const capturePreview = async (): Promise<
    Result<ToolPreviewCaptureResult, ToolPreviewHostError>
  > => {
    if (disposed)
      return bootstrapFail(
        'capture',
        'preview host remains alive until capture completes',
        'create a new preview host after dispose',
      );
    const started = app.start();
    if (!started.ok)
      return bootstrapFail('start', started.error.expected, started.error.hint, started.error);
    const paused = app.pause();
    if (!paused.ok)
      return bootstrapFail('pause', paused.error.expected, paused.error.hint, paused.error);
    const executeStartedAtMs = performance.now();
    const actionTrace: ToolPreviewAction[] = [];
    let encodedCapture: ReturnType<RecorderAttachment['captureFrame']> | undefined;
    for (let frame = 0; frame < recipe.frames; frame += 1) {
      for (const action of recipe.actions.filter((candidate) => candidate.frame === frame)) {
        let accepted = false;
        try {
          accepted = (await options.executeAction?.(action, app)) === true;
        } catch (cause) {
          return bootstrapFail(
            'action',
            `project action '${action.name}' to execute at frame ${frame}`,
            'Repair the project-owned preview action handler and rerun the same recipe.',
            cause,
          );
        }
        if (!accepted)
          return bootstrapFail(
            'action',
            `project action '${action.name}' to have a registered handler`,
            'Register the action in the project plugin or remove it from the recipe.',
            { frame, name: action.name },
          );
        actionTrace.push(action);
      }
      if (frame === recipe.frames - 1) {
        encodedCapture = attachment.captureFrame();
        const snapshot = await attachment.frameBoundary();
        if (!snapshot.ok)
          return bootstrapFail(
            'rhi-snapshot',
            'RHI-debug snapshots live resources before the captured frame',
            snapshot.error.hint,
            snapshot.error,
          );
      }
      const stepped = await stepToolPreviewFrame(app, recipe.deltaSeconds);
      if (!stepped.ok)
        return bootstrapFail('frame', stepped.error.expected, stepped.error.hint, stepped.error);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    const finalized = await attachment.frameBoundary();
    if (!finalized.ok)
      return bootstrapFail(
        'rhi-finalize',
        'RHI-debug finalizes the captured frame',
        finalized.error.hint,
        finalized.error,
      );
    if (options.collectResourceFacts !== undefined) {
      try {
        const collected = await options.collectResourceFacts(app, resourceFacts);
        if (collected !== undefined) resourceFacts = collected;
      } catch (cause) {
        return bootstrapFail(
          'resource-observation',
          'the resource owner to publish post-frame preview facts',
          'Repair the producer-owned preview observation and retry the same recipe.',
          cause,
        );
      }
    }
    const executeDurationMs = performance.now() - executeStartedAtMs;
    const finalTrace: ToolPreviewTrace = {
      ...trace,
      events: [...trace.events, 'world-updated', 'draw-submitted', 'validation-complete'],
    };
    const captureStartedAtMs = performance.now();
    const profileResult = finishOptionalProfile(profileSession.value, runId);
    if (!profileResult.ok) return profileResult;
    if (encodedCapture === undefined)
      return bootstrapFail(
        'rhi-capture',
        'a positive-frame recipe to arm one captured frame',
        'validate the recipe before running the preview host',
      );
    const tape = await encodedCapture;
    if (!tape.ok)
      return bootstrapFail(
        'rhi-finalize',
        'RHI-debug produces a self-contained tape',
        tape.error.hint,
        tape.error,
      );
    const captureDurationMs = performance.now() - captureStartedAtMs;
    const tapeBytes = tape.value.bytes;
    const profileBytes = profileResult.value.bytes;
    const browserJsHeapBytes = readUsedJsHeapBytes();
    return ok({
      recipe,
      snapshot: options.snapshot,
      trace: finalTrace,
      captureId: profileResult.value.captureId,
      actionTrace,
      tape: {
        runId,
        jsonUri: bytesToDataUri(tapeBytes, 'application/octet-stream'),
        blobUri: bytesToDataUri(new Uint8Array(), 'application/octet-stream'),
        byteLength: tapeBytes.byteLength,
      },
      profile: {
        captureId: profileResult.value.captureId,
        uri: bytesToDataUri(profileBytes, 'application/json'),
      },
      capturePng: {
        uri: canvas.toDataURL('image/png'),
        width: canvas.width,
        height: canvas.height,
      },
      executeDurationMs,
      captureDurationMs,
      ...(browserJsHeapBytes === undefined ? {} : { browserJsHeapBytes }),
      appErrors,
      ...(resourceFacts === undefined ? {} : { resource: resourceFacts }),
    });
  };
  return ok({
    app,
    recipe,
    trace,
    capture: capturePreview,
    async run() {
      const capture = await capturePreview();
      return capture.ok ? replayToolPreviewCapture(capture.value) : capture;
    },
    async dispose() {
      if (disposed) return ok(undefined);
      disposed = true;
      // renderer instrumentation owns frame boundaries directly
      unsubscribeAppErrors();
      let disposeError: unknown;
      try {
        await options.onDispose?.(app);
      } catch (cause) {
        disposeError = cause;
      }
      const result = await app.dispose();
      removeOwnedCanvas(canvas, ownsCanvas);
      if (disposeError !== undefined)
        return bootstrapFail(
          'producer-dispose',
          'producer-owned preview attachments to dispose before the App',
          'Repair the preview owner lifecycle and retry the same operation.',
          disposeError,
        );
      return result.ok
        ? ok(undefined)
        : bootstrapFail('dispose', 'preview app disposes cleanly', result.error.hint, result.error);
    },
  });
}
