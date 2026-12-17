import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  ToolPreviewCaptureResult,
  ToolPreviewRecipe,
  ToolPreviewResourceRequest,
  ToolPreviewRunResult,
} from '@forgeax/engine-app';
import {
  createResourcePreviewReport,
  type ResourcePreviewReport,
} from '@forgeax/engine-devkit/preview';
import {
  type ArtifactRef,
  createArtifactRef,
  createPreviewArtifactManifest,
  type JsonValue,
  type PreviewArtifactManifestEntry,
  type SnapshotRef,
  type ToolDomainFailure,
} from '@forgeax/engine-tool-runtime';
import { type Browser, chromium, type Frame, type Page, type Response } from 'playwright';
import {
  acquireRequiredBrowserCarrier,
  type BrowserCaptureOpenOptions,
  captureBrowserExecutionSurface,
  executionTargetFor,
  observeBrowserErrors,
  probeBrowserWebGpuAdapter,
  resolveChromiumLaunchOptions,
} from '../browser-capture.js';
import { launchChromiumBrowserServer } from '../chromium-sandbox.js';
import { openProjectViteServer } from '../host/project-server.js';
import { observeBrowserStartup, readStartupObservation } from '../host/startup-ui.js';
import { createViteConfig } from '../host.js';
import { readProjectFacts } from '../project.js';
import type { CaptureBackend, CaptureBackendObserved } from '../types.js';
import { completeCommand, failCommand, rejectCommand } from '../types.js';
import type {
  BrowserCarrierAttachment,
  BrowserCarrierTarget,
  BrowserExecutionTarget,
} from './display-carrier.js';
import {
  artifactDigest,
  decodeArtifactDataUri,
  PNG_DATA_URI,
  previewArtifactRef,
  projectArtifactUri,
  toolRunDirectory,
} from './evidence-image.js';

/** The browser run result plus the host-observed carrier and backend lane. */
export interface PreviewHostResult extends ToolPreviewRunResult {
  readonly actualCarrier: 'headless-private' | 'headed-private' | 'visible-consumer';
  /** Requested and observed browser adapter lane for host-owned captures. */
  readonly backendRequested?: CaptureBackend;
  readonly backendObserved?: CaptureBackendObserved;
  readonly backendFallbackReason?: string;
  /** Exact target identity when the headed page was borrowed from a display host. */
  readonly carrierTarget?: BrowserCarrierTarget;
  /** Explicit reason when the display host declined and private headed fallback ran. */
  readonly carrierFallbackReason?: string;
  /** A completed capture can still carry a truthful capability limitation. */
  readonly capabilityFailure?: ToolDomainFailure;
}

export type BrowserHostResult =
  | { readonly ok: true; readonly value: PreviewHostResult }
  | {
      readonly ok: false;
      readonly error: ToolDomainFailure;
      readonly artifacts?: readonly ArtifactRef[];
    };

/** Serialized by Playwright into the owner realm. */
async function evaluatePreviewPhase(serializedCapture: string | null): Promise<unknown> {
  const host = globalThis as unknown as {
    __forgeaxToolHost: { capture(): Promise<unknown> };
    __forgeaxToolReplayHost: { run(value: ToolPreviewCaptureResult): Promise<unknown> };
  };
  const value =
    serializedCapture === null
      ? await host.__forgeaxToolHost.capture()
      : await host.__forgeaxToolReplayHost.run(
          JSON.parse(serializedCapture) as ToolPreviewCaptureResult,
        );
  return JSON.parse(
    JSON.stringify(value, (_key, nested) =>
      nested instanceof Error
        ? { ...nested, name: nested.name, message: nested.message, stack: nested.stack }
        : nested,
    ),
  );
}

/** Observe the generated Host's readiness within its existing startup budget. */
export async function waitForBrowserToolHost(
  realm: Page | Frame,
  name: '__forgeaxToolHost' | '__forgeaxToolReplayHost',
  timeoutMs = 45_000,
): Promise<void> {
  const observation = await realm.waitForFunction(observeBrowserStartup, name, {
    timeout: timeoutMs,
  });
  const failure = await readStartupObservation(observation);
  if (typeof failure === 'string')
    throw {
      code: 'tool-preview-startup-failed',
      expected: 'the generated Engine Host to start without a terminal failure',
      hint: 'Repair the reported startup cause before retrying this preview.',
      detail: { cause: failure },
    };
}

function transportCause(cause: unknown): JsonValue {
  if (cause instanceof Error)
    return {
      name: cause.name,
      message: cause.message,
      ...(cause.stack === undefined ? {} : { stack: cause.stack }),
    };
  if (cause === undefined) return 'undefined';
  try {
    return JSON.parse(JSON.stringify(cause)) as JsonValue;
  } catch {
    return String(cause);
  }
}

export interface ResourcePreviewReportInput {
  readonly snapshot: SnapshotRef;
  readonly subject: ResourcePreviewReport['subject'];
  readonly presentation: ResourcePreviewReport['presentation'];
  readonly oracle: ResourcePreviewReport['oracle'];
}

export interface BrowserHostOptions
  extends Pick<
    BrowserCaptureOpenOptions,
    'backend' | 'headless' | 'carrier' | 'carrierRun' | 'carrierGeneration'
  > {
  readonly publish?: boolean;
}

async function publishPreviewDirectory(
  published: string,
  files: readonly { readonly name: string; readonly bytes: Uint8Array | string }[],
): Promise<void> {
  const parent = dirname(published);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, '.staging-'));
  try {
    const written = await Promise.allSettled(
      files.map(({ name, bytes }) => writeFile(join(staging, name), bytes)),
    );
    const failure = written.find((result) => result.status === 'rejected');
    if (failure !== undefined) throw failure.reason;
    await rename(staging, published);
  } catch (cause) {
    await rm(staging, { recursive: true, force: true });
    throw cause;
  }
}

type CapturedArtifacts = Pick<ToolPreviewCaptureResult, 'tape' | 'capturePng' | 'profile'>;

function capturedArtifacts(capture: CapturedArtifacts, failed = false) {
  return {
    'rhi-tape': {
      name: failed ? 'capture.rhitape' : 'rhi-tape.json',
      bytes: decodeArtifactDataUri(capture.tape.jsonUri),
      kind: 'rhi-tape',
      mediaType: failed ? 'application/octet-stream' : 'application/vnd.forgeax.rhi-tape+json',
    },
    capture: {
      name: 'capture.png',
      bytes: decodeArtifactDataUri(capture.capturePng.uri),
      kind: 'png',
      mediaType: 'image/png',
    },
    'profile-capture': {
      name: 'profile.json',
      bytes: decodeArtifactDataUri(capture.profile.uri),
      kind: 'profile-capture',
      mediaType: failed ? 'application/json' : 'application/vnd.forgeax.profile+json',
    },
  } as const;
}

export async function publishPreviewArtifacts(
  projectRoot: string,
  runId: string,
  result: PreviewHostResult,
  reportInput?: ResourcePreviewReportInput,
): Promise<PreviewHostResult> {
  if (result.manifest.identity.runId !== runId)
    throw new Error(
      `preview artifact run identity mismatch: manifest=${result.manifest.identity.runId} requested=${runId}`,
    );
  const published = toolRunDirectory(projectRoot, runId);
  const uri = (fileName: string) => projectArtifactUri(projectRoot, join(published, fileName));
  const parts = {
    ...capturedArtifacts(result),
    'fresh-replay': {
      name: 'fresh-replay.png',
      bytes: decodeArtifactDataUri(result.png.uri),
      mediaType: 'image/png',
    },
  } as const;
  const tapeBlob = decodeArtifactDataUri(result.tape.blobUri);
  const requiredRoles = Object.keys(parts) as (keyof typeof parts)[];
  const nonReportArtifacts = result.manifest.artifacts
    .filter((artifact) => artifact.role !== 'report')
    .map((artifact) => {
      if (!(artifact.role in parts)) return artifact;
      const { name, bytes, mediaType } = parts[artifact.role as keyof typeof parts];
      const digest = artifactDigest(bytes);
      if (artifact.digest !== digest)
        throw new Error(`preview artifact digest mismatch for ${artifact.role}`);
      return {
        ...artifact,
        uri: uri(name),
        digest,
        byteLength: bytes.byteLength,
        mediaType,
      };
    });
  if (requiredRoles.some((role) => !nonReportArtifacts.some((artifact) => artifact.role === role)))
    throw new Error(
      'preview publication is missing capture, fresh-replay, tape, or profile artifact',
    );
  let report: ResourcePreviewReport | undefined;
  let reportBytes: Uint8Array | undefined;
  if (reportInput !== undefined) {
    if (reportInput.snapshot.digest !== result.manifest.identity.snapshotDigest)
      throw new Error('preview report snapshot identity does not match the artifact manifest');
    report = createResourcePreviewReport({
      runId,
      snapshot: reportInput.snapshot,
      subject: reportInput.subject,
      presentation: reportInput.presentation,
      oracle: reportInput.oracle,
      artifacts: nonReportArtifacts,
    });
    reportBytes = new TextEncoder().encode(JSON.stringify(report));
  }
  const reportArtifact: PreviewArtifactManifestEntry | undefined =
    reportBytes === undefined
      ? undefined
      : {
          owner: 'resource-preview',
          kind: 'report',
          role: 'report',
          uri: uri('report.json'),
          digest: artifactDigest(reportBytes),
          byteLength: reportBytes.byteLength,
          mediaType: 'application/vnd.forgeax.resource-preview+json',
          derivedFrom: nonReportArtifacts.map((artifact) => artifact.digest),
        };
  const manifest = createPreviewArtifactManifest({
    ...result.manifest,
    artifacts:
      reportArtifact === undefined ? nonReportArtifacts : [reportArtifact, ...nonReportArtifacts],
  });
  await publishPreviewDirectory(published, [
    ...Object.values(parts),
    { name: 'rhi-tape.bin', bytes: tapeBlob },
    ...(reportBytes === undefined ? [] : [{ name: 'report.json', bytes: reportBytes }]),
    { name: 'manifest.json', bytes: `${JSON.stringify(manifest, null, 2)}\n` },
  ]);
  return {
    ...result,
    tape: {
      ...result.tape,
      jsonUri: uri(parts['rhi-tape'].name),
      blobUri: uri('rhi-tape.bin'),
    },
    profile: { ...result.profile, uri: uri(parts['profile-capture'].name) },
    capturePng: {
      ...result.capturePng,
      uri: uri(parts.capture.name),
    },
    png: { ...result.png, uri: uri(parts['fresh-replay'].name) },
    manifest,
    artifacts: manifest.artifacts.map(previewArtifactRef),
  };
}

/** A failed replay still owns the real capture evidence; it has no successful preview manifest. */
export async function publishFailedPreviewCapture(
  projectRoot: string,
  runId: string,
  capture: ToolPreviewCaptureResult,
): Promise<readonly ArtifactRef[]> {
  const published = toolRunDirectory(projectRoot, `${runId}-${capture.captureId}-failed-capture`);
  const parts = Object.values(capturedArtifacts(capture, true));
  await publishPreviewDirectory(published, parts);
  return parts.map((part) =>
    createArtifactRef({
      kind: part.kind,
      mediaType: part.mediaType,
      digest: artifactDigest(part.bytes),
      sizeBytes: part.bytes.byteLength,
      uri: projectArtifactUri(projectRoot, join(published, part.name)),
    }),
  );
}

function browserFailure(
  phase: string,
  cause: unknown,
  pageErrors: readonly string[] = [],
): Extract<BrowserHostResult, { ok: false }> {
  if (
    cause !== null &&
    typeof cause === 'object' &&
    (cause as { readonly code?: unknown }).code === 'tool-preview-capability-unavailable'
  ) {
    const failure = cause as ToolDomainFailure;
    return rejectCommand({
      ...failure,
      detail: failure.detail as never,
    });
  }
  return failCommand(
    'tool-preview-browser-host-failed',
    'a real Chromium page, project bootstrap, WebGPU device, and bounded preview run',
    'Inspect the Browser Host phase and repair the project or local WebGPU capability.',
    {
      phase,
      cause: transportCause(cause),
      pageErrors,
    },
  );
}

function skinCapabilityFailure(
  resourceKind: ToolPreviewResourceRequest['kind'],
  errors: readonly unknown[] | undefined,
): ToolDomainFailure | undefined {
  if (resourceKind !== 'material' || !Array.isArray(errors)) return undefined;
  const cause = errors.find(isSkinCapabilityError);
  if (cause === undefined) return undefined;
  return {
    code: 'tool-preview-capability-unavailable',
    expected: 'a skinned material preview mesh with skinIndex, skinWeight, and Skin bindings',
    hint: 'Preview this material through a scene or mesh that supplies the skinning contract.',
    detail: { phase: 'capture-render', cause: transportCause(cause) },
  };
}

function isSkinCapabilityError(error: unknown): boolean {
  return (
    (error !== null &&
      typeof error === 'object' &&
      (error as { readonly code?: unknown }).code === 'material-skin-attr-missing') ||
    (typeof error === 'string' &&
      /\[RenderSystem\.extract \(material-skin-attr-missing\)\]\s*MaterialSkinAttrMissingError:/.test(
        error,
      ))
  );
}

function finalizePreviewHostResult(
  raw: PreviewHostResult,
  hostStartedAtMs: number,
  meta: {
    readonly headless: boolean;
    readonly carrierAttachment: BrowserCarrierAttachment | undefined;
    readonly carrierFallbackReason: string | undefined;
    readonly requestedBackend: CaptureBackend;
    readonly observedBackend: CaptureBackendObserved;
    readonly captureCapabilityFailure: ToolDomainFailure | undefined;
  },
): PreviewHostResult {
  const endedAtMs = performance.now();
  const phases = raw.operationTiming.phases;
  const observedDurationMs =
    phases === undefined
      ? 0
      : Object.values(phases).reduce(
          (total, observation) =>
            total + (observation.status === 'observed' ? observation.durationMs : 0),
          0,
        );
  const durationMs = endedAtMs - hostStartedAtMs;
  return {
    ...raw,
    operationTiming: {
      ...raw.operationTiming,
      startedAtMs: hostStartedAtMs,
      endedAtMs,
      durationMs,
      ...(phases === undefined
        ? { unattributedMs: durationMs }
        : {
            phases: {
              ...phases,
              transport: {
                status: 'observed',
                durationMs: Math.max(0, durationMs - observedDurationMs),
              },
            },
            unattributedMs: 0,
          }),
    },
    actualCarrier: meta.headless
      ? 'headless-private'
      : meta.carrierAttachment === undefined
        ? 'headed-private'
        : 'visible-consumer',
    ...(meta.carrierAttachment === undefined
      ? {}
      : { carrierTarget: meta.carrierAttachment.target }),
    ...(meta.carrierFallbackReason === undefined
      ? {}
      : { carrierFallbackReason: meta.carrierFallbackReason }),
    backendRequested: meta.requestedBackend,
    backendObserved: meta.observedBackend,
    ...(meta.captureCapabilityFailure === undefined
      ? {}
      : { capabilityFailure: meta.captureCapabilityFailure }),
    ...(meta.requestedBackend === 'auto' && meta.observedBackend === 'software'
      ? { backendFallbackReason: 'browser adapter reported a software implementation' }
      : {}),
  };
}

async function failPreviewWithCapture(
  projectRoot: string,
  runId: string,
  phase: string,
  cause: unknown,
  pageErrors: readonly string[],
  completedCapture: ToolPreviewCaptureResult | undefined,
): Promise<Extract<BrowserHostResult, { ok: false }>> {
  const failure = browserFailure(phase, cause, pageErrors);
  if (!completedCapture) return failure;
  try {
    return {
      ...failure,
      artifacts: await publishFailedPreviewCapture(projectRoot, runId, completedCapture),
    };
  } catch (error) {
    return {
      ...failure,
      error: {
        ...failure.error,
        detail: {
          phase,
          cause: transportCause(cause),
          evidencePublicationError: transportCause(error),
        },
      },
    };
  }
}

async function ensureCapturePng(
  captureExecution: BrowserExecutionTarget,
  recipe: ToolPreviewRecipe,
  captured: ToolPreviewCaptureResult,
): Promise<ToolPreviewCaptureResult> {
  if (captured.capturePng?.uri?.startsWith(PNG_DATA_URI)) return captured;
  const surface = await captureBrowserExecutionSurface(
    captureExecution,
    Date.now() + 45_000,
    recipe.viewport,
  );
  return {
    ...captured,
    capturePng: {
      width: recipe.viewport.width,
      height: recipe.viewport.height,
      uri: PNG_DATA_URI + Buffer.from(surface).toString('base64'),
    },
  };
}

async function acquireVisiblePreviewCarrier(
  headless: boolean,
  recipe: ToolPreviewRecipe,
  options: BrowserHostOptions,
  captureUrl: string,
  signal: AbortSignal,
): Promise<{
  readonly attachment?: BrowserCarrierAttachment | undefined;
  readonly fallbackReason?: string | undefined;
}> {
  if (headless || recipe.presentation === 'hidden' || options.carrier === undefined) return {};
  return await acquireRequiredBrowserCarrier(
    options,
    {
      headless: false,
      gpu: 'auto',
      width: recipe.viewport.width,
      height: recipe.viewport.height,
      url: captureUrl,
    },
    {
      signal,
      releaseReason: 'tool-preview-attach-failed',
      onMissingIdentity: () => {
        throw new Error(
          'browser host carrier requires carrierRun and carrierGeneration for a visible page',
        );
      },
    },
  );
}

function buildPreviewCaptureUrl(
  port: number,
  recipe: ToolPreviewRecipe,
  snapshot: SnapshotRef,
  runId: string,
  resource: ToolPreviewResourceRequest,
): URL {
  const captureUrl = new URL(`http://127.0.0.1:${port}/`);
  captureUrl.searchParams.set('forgeax-tool-recipe', JSON.stringify(recipe));
  captureUrl.searchParams.set('forgeax-tool-snapshot', JSON.stringify(snapshot));
  captureUrl.searchParams.set('forgeax-tool-run-id', runId);
  captureUrl.searchParams.set('forgeax-resource-preview', JSON.stringify(resource));
  return captureUrl;
}

function validateObservedCaptureBackend(
  requestedBackend: CaptureBackend | 'auto',
  observedCapture: Awaited<ReturnType<typeof probeBrowserWebGpuAdapter>>,
): Extract<BrowserHostResult, { ok: false }> | undefined {
  if (requestedBackend === 'auto' || observedCapture.observed === requestedBackend)
    return undefined;
  return failCommand(
    'tool-preview-backend-unavailable',
    `the explicitly requested ${requestedBackend} browser adapter`,
    'Use backend: auto to allow fallback, or repair the requested browser backend.',
    {
      requested: requestedBackend,
      actual: observedCapture.observed,
      adapter: observedCapture.adapter as JsonValue,
    },
  );
}

function checkCaptureRuntimeErrors(
  resourceKind: ToolPreviewResourceRequest['kind'],
  captured: ToolPreviewCaptureResult,
  pageErrors: readonly string[],
): {
  readonly captureCapabilityFailure: ToolDomainFailure | undefined;
  readonly unexpectedFailure: Extract<BrowserHostResult, { ok: false }> | undefined;
} {
  const captureCapabilityFailure = skinCapabilityFailure(resourceKind, [
    ...(Array.isArray(captured.appErrors) ? captured.appErrors : []),
    ...pageErrors,
  ]);
  const unexpectedPageErrors =
    captureCapabilityFailure === undefined
      ? pageErrors
      : pageErrors.filter((error) => !isSkinCapabilityError(error));
  return {
    captureCapabilityFailure,
    unexpectedFailure:
      unexpectedPageErrors.length > 0
        ? browserFailure('capture-page-runtime', unexpectedPageErrors[0], unexpectedPageErrors)
        : undefined,
  };
}

export async function runBrowserResourcePreviewHost(
  projectRoot: string,
  recipe: ToolPreviewRecipe,
  snapshot: SnapshotRef,
  runId: string,
  signal: AbortSignal,
  resource: ToolPreviewResourceRequest,
  options: BrowserHostOptions = {},
): Promise<BrowserHostResult> {
  const facts = await readProjectFacts(projectRoot);
  if (!facts.ok)
    return { ok: false, error: { ...facts.error, detail: facts.error.detail as never } };
  const viteHandle = await openProjectViteServer(createViteConfig, facts.value, {
    bootstrapRoot: 'resource-bootstrap',
    tempCachePrefix: '.browser-host-vite-',
    silent: true,
    forceOptimizeDeps: true,
    signal,
    abortLabel: 'Browser Host',
    listen: false,
  });
  const { server } = viteHandle;
  const hostStartedAtMs = performance.now();
  let phase = 'server-listen';
  let retirePrivateBrowser: (() => Promise<unknown>) | undefined;
  let carrierAttachment: BrowserCarrierAttachment | undefined;
  let carrierFallbackReason: string | undefined;
  let pageErrors: string[] = [];
  let completedCapture: ToolPreviewCaptureResult | undefined;
  let removePageListeners: () => void = () => {};
  const requestedBackend = options.backend ?? 'auto';
  const launchBackend: CaptureBackend = requestedBackend === 'software' ? 'software' : 'hardware';
  const headless = options.headless ?? recipe.presentation === 'hidden';
  const launchBrowser = async (
    headlessMode: boolean,
    backend: CaptureBackend,
  ): Promise<Browser> => {
    const owner = await launchChromiumBrowserServer(
      await resolveChromiumLaunchOptions({
        backend,
        headless: headlessMode,
        useChannelEnv: true,
        extraArgs: ['--autoplay-policy=no-user-gesture-required'],
      }),
    );
    let browser: Browser | undefined;
    retirePrivateBrowser = () => Promise.allSettled([browser?.close(), owner.kill()]);
    try {
      if (signal.aborted) throw new Error('Browser Host aborted during browser launch');
      const connected = await chromium.connect(owner.wsEndpoint());
      if (signal.aborted) {
        await connected.close().catch(() => undefined);
        throw new Error('Browser Host aborted during browser connection');
      }
      browser = connected;
      return connected;
    } catch (cause) {
      await closeBrowserProcess();
      throw cause;
    }
  };
  const observePage = (execution: BrowserExecutionTarget): void => {
    removePageListeners();
    const { ownerPage } = execution;
    const targetFrame = execution.kind === 'frame' ? execution.realm : undefined;
    const detachErrors = observeBrowserErrors(
      execution,
      (message) => pageErrors.push(`${message.type()}: ${message.text()}`),
      (error) => pageErrors.push(error.message),
      true,
    );
    const onResponse = (response: Response) => {
      if (targetFrame !== undefined && response.frame() !== targetFrame) return;
      if (response.status() >= 400) pageErrors.push(`HTTP ${response.status()}: ${response.url()}`);
    };
    ownerPage.on('response', onResponse);
    removePageListeners = () => {
      detachErrors();
      ownerPage.off?.('response', onResponse);
      removePageListeners = () => {};
    };
  };
  const openToolPage = async (
    mode: 'capture' | 'replay',
    url: URL,
    backend: CaptureBackend,
    borrowed?: BrowserCarrierAttachment,
  ): Promise<BrowserExecutionTarget> => {
    if (signal.aborted) throw new Error(`Browser Host aborted before ${mode} launch`);
    let execution = borrowed?.execution;
    if (execution === undefined) {
      phase = `${mode}-browser-launch`;
      const browser = await launchBrowser(mode === 'replay' || headless, backend);
      phase = `${mode}-page-bootstrap`;
      execution = executionTargetFor(
        await browser.newPage({ viewport: recipe.viewport, deviceScaleFactor: 1 }),
      );
    }
    observePage(execution);
    await execution.realm.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await waitForBrowserToolHost(
      execution.realm,
      mode === 'capture' ? '__forgeaxToolHost' : '__forgeaxToolReplayHost',
    );
    return execution;
  };
  let browserRetirement: Promise<unknown> = Promise.resolve();
  const closeBrowserProcess = (releaseCarrier = false): Promise<unknown> => {
    const retire = retirePrivateBrowser;
    const carrier = releaseCarrier ? carrierAttachment : undefined;
    retirePrivateBrowser = undefined;
    if (releaseCarrier) carrierAttachment = undefined;
    removePageListeners();
    browserRetirement = Promise.allSettled([
      browserRetirement,
      Promise.resolve().then(retire),
      Promise.resolve().then(() => carrier?.close('tool-preview-close')),
    ]);
    return browserRetirement;
  };
  const abort = (): void => {
    void closeBrowserProcess(true);
    void server.close();
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) throw new Error('Browser Host aborted before launch');
    await server.listen();
    const address = server.httpServer?.address();
    if (address === null || address === undefined || typeof address === 'string')
      throw new Error('Vite Browser Host did not expose a loopback TCP address');

    phase = 'server-transform';
    if ((await server.transformRequest('/main.ts')) === null)
      throw new Error('Vite Browser Host entry transform returned no module');

    const captureUrl = buildPreviewCaptureUrl(address.port, recipe, snapshot, runId, resource);
    phase = 'capture-carrier-select';
    const acquired = await acquireVisiblePreviewCarrier(
      headless,
      recipe,
      options,
      captureUrl.href,
      signal,
    );
    carrierAttachment = acquired.attachment;
    carrierFallbackReason = acquired.fallbackReason;
    const captureExecution = await openToolPage(
      'capture',
      captureUrl,
      launchBackend,
      carrierAttachment,
    );
    const captureRealm = captureExecution.realm;
    phase = 'capture-run';
    const captured = (await captureRealm.evaluate(evaluatePreviewPhase, null)) as
      | { readonly ok: true; readonly result: ToolPreviewCaptureResult }
      | { readonly ok: false; readonly error: ToolDomainFailure };
    if (!captured.ok) return browserFailure('capture-run', captured.error, pageErrors);
    completedCapture = captured.result;
    const { captureCapabilityFailure, unexpectedFailure } = checkCaptureRuntimeErrors(
      resource.kind,
      captured.result,
      pageErrors,
    );
    if (unexpectedFailure) return unexpectedFailure;
    const observedCapture = await probeBrowserWebGpuAdapter(captureRealm);
    const backendMismatch = validateObservedCaptureBackend(requestedBackend, observedCapture);
    if (backendMismatch) return backendMismatch;
    const capturedResult = await ensureCapturePng(captureExecution, recipe, captured.result);
    completedCapture = capturedResult;

    await closeBrowserProcess();
    pageErrors = [];

    const replayBackend: CaptureBackend =
      observedCapture.observed === 'software' ? 'software' : launchBackend;
    const replayUrl = new URL(`http://127.0.0.1:${address.port}/`);
    replayUrl.searchParams.set('forgeax-tool-replay', '1');
    const replayExecution = await openToolPage('replay', replayUrl, replayBackend);
    phase = 'replay-run';
    const result = (await replayExecution.realm.evaluate(
      evaluatePreviewPhase,
      JSON.stringify(capturedResult),
    )) as
      | { readonly ok: true; readonly result: PreviewHostResult }
      | { readonly ok: false; readonly error: ToolDomainFailure };
    if (!result.ok)
      return failPreviewWithCapture(
        projectRoot,
        runId,
        phase,
        result.error,
        pageErrors,
        completedCapture,
      );
    if (pageErrors.length > 0)
      return browserFailure('replay-page-runtime', pageErrors[0], pageErrors);

    const value = finalizePreviewHostResult(result.result, hostStartedAtMs, {
      headless,
      carrierAttachment,
      carrierFallbackReason,
      requestedBackend,
      observedBackend: observedCapture.observed,
      captureCapabilityFailure,
    });
    phase = 'artifact-publish';
    return completeCommand(
      options.publish === false ? value : await publishPreviewArtifacts(projectRoot, runId, value),
    );
  } catch (cause) {
    return await failPreviewWithCapture(
      projectRoot,
      runId,
      phase,
      cause,
      pageErrors,
      completedCapture,
    );
  } finally {
    signal.removeEventListener('abort', abort);
    await closeBrowserProcess(true);
    await viteHandle.close();
  }
}
