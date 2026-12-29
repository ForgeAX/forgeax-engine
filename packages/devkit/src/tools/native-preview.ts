import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createToolPreviewRecipe, toolPreviewSubjectDrawn } from '@forgeax/engine-app';
import {
  createPreviewHost,
  type PreviewHostMechanisms,
  type PreviewRenderRuntime,
  previewHostCapability,
  RESOURCE_PREVIEW_DEFAULT_SIZE,
} from '@forgeax/engine-devkit/preview';
import {
  type ArtifactRef,
  createCapabilityResolver,
  createToolRuntime,
  domainFailureError,
  type JsonValue,
  type SnapshotRef,
  type ToolCapability,
  type ToolContribution,
  type ToolRunOptions,
  type ToolTerminal,
} from '@forgeax/engine-tool-runtime';
import { assetInspectCommand, readProjectCatalog } from '../assets.js';
import { readProjectFacts } from '../project.js';
import { beforeDeadline } from '../startup-budget.js';
import type { CaptureBackend } from '../types.js';
import { failToolRun, isRecord } from '../types.js';
import {
  type BrowserHostResult,
  type PreviewHostResult,
  publishPreviewArtifacts,
  type ResourcePreviewReportInput,
  runBrowserResourcePreviewHost,
} from './browser-host.js';
import { previewArtifactRef } from './evidence-image.js';
import { nativePreviewOwner } from './preview-catalog.js';

const DEFAULT_NATIVE_PREVIEW_TIMEOUT_MS = 120_000;

export interface NativePreviewOptions {
  readonly backend?: CaptureBackend;
  readonly headless?: boolean;
  readonly width?: number;
  readonly height?: number;
  /** Copy the validated fresh-replay PNG to this project-relative path. */
  readonly output?: string;
}

interface NativePreviewCatalogRow {
  readonly guid?: unknown;
  readonly lifecycle?: unknown;
  readonly projection?: unknown;
  readonly publication?: unknown;
}

function adapterUnavailable(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  return (
    (isRecord(value) && value.code === 'adapter-unavailable') ||
    Object.values(value).some((nested) => adapterUnavailable(nested, depth + 1))
  );
}

type PreviewCatalogLookup =
  | { readonly ok: true; readonly row: NativePreviewCatalogRow | undefined }
  | { readonly ok: false; readonly code: string; readonly detail: Record<string, unknown> };

async function readPreviewCatalogRow(root: string, guid: string): Promise<PreviewCatalogLookup> {
  const decoded = await readProjectCatalog(root);
  if (!decoded.ok) return { ok: false, code: decoded.error.code, detail: decoded.error.detail };
  const row = decoded.value.find(
    (candidate): candidate is NativePreviewCatalogRow =>
      isRecord(candidate) &&
      typeof candidate.guid === 'string' &&
      candidate.guid.toLowerCase() === guid.toLowerCase(),
  );
  return { ok: true, row };
}

function previewCatalogFailure(
  guid: string,
  row: NativePreviewCatalogRow,
): { readonly code: string; readonly detail: Record<string, unknown> } | undefined {
  const projection = isRecord(row.projection) ? row.projection : undefined;
  const operations =
    projection !== undefined && isRecord(projection.operations) ? projection.operations : undefined;
  const preview =
    operations !== undefined && isRecord(operations.preview) ? operations.preview : undefined;
  if (preview?.enabled === false)
    return {
      code: 'asset-preview-disabled',
      detail: { guid, reason: preview.reason ?? 'catalog disabled preview' },
    };
  const publication = isRecord(row.publication) ? row.publication : undefined;
  const current =
    publication !== undefined && isRecord(publication.current) ? publication.current : undefined;
  if (
    row.lifecycle !== 'current' ||
    typeof current?.packageUrl !== 'string' ||
    current.packageUrl.length === 0
  )
    return {
      code: 'asset-preview-output-unavailable',
      detail: { guid, lifecycle: row.lifecycle ?? null },
    };
  return undefined;
}

function failed(
  failure: {
    readonly code: string;
    readonly expected?: string;
    readonly hint?: string;
    readonly detail?: unknown;
  },
  artifacts: readonly ArtifactRef[] = [],
): ToolTerminal<never> {
  return failToolRun(
    domainFailureError(
      failure.code,
      failure.expected,
      failure.hint,
      failure.detail as JsonValue | undefined,
    ),
    artifacts,
  );
}

type NativePreviewOwner = NonNullable<ReturnType<typeof nativePreviewOwner>>;
type NativePreviewKind = NativePreviewOwner['kind'];
type NativePreviewResource = NonNullable<PreviewHostResult['resource']>;

/** One native preview run: its operation, subject and the identity its artifacts carry. */
interface NativePreviewRun {
  readonly operationId: string;
  readonly kind: NativePreviewKind;
  readonly guid: string;
  readonly projectRoot: string;
  readonly runId: string;
  readonly snapshot: SnapshotRef;
  /** Project-resolved copy target for the validated fresh-replay PNG. */
  readonly outputPath: string | undefined;
}

/** A completed browser capture whose resource bootstrap returned AssetRegistry owner facts. */
interface NativePreviewCapture {
  readonly result: PreviewHostResult;
  readonly resource: NativePreviewResource;
  readonly asset: Record<string, unknown>;
  readonly backendFallbackReason: string | undefined;
}

function isPositiveExtent(width: number, height: number): boolean {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0;
}

/**
 * Resolve author/output identity before creating a Browser Host. This keeps
 * an unknown GUID or an unproduced output on the cheap structured failure
 * path instead of paying for a full WebGPU bootstrap first.
 */
async function previewCatalogAdmission(
  projectRoot: string,
  guid: string,
): Promise<ToolTerminal<never> | undefined> {
  const facts = await readProjectFacts(projectRoot);
  if (!facts.ok) return undefined;
  const catalog = await readPreviewCatalogRow(projectRoot, guid);
  if (!catalog.ok)
    return failed({
      code: catalog.code,
      expected: 'the project asset catalog to be readable',
      hint: 'Rebuild the project to regenerate dist/pack-index.json, then retry.',
      detail: catalog.detail,
    });
  if (catalog.row === undefined) return inspectedOutputAdmission(projectRoot, guid);
  const catalogFailure = previewCatalogFailure(guid, catalog.row);
  if (catalogFailure === undefined) return undefined;
  const disabled = catalogFailure.code === 'asset-preview-disabled';
  return failed({
    ...catalogFailure,
    expected: disabled
      ? 'the selected catalog asset to allow preview'
      : 'the selected asset to have a ready published output',
    hint: disabled
      ? 'Use the catalog-supported operation or publish a previewable projection.'
      : 'Run the owning producer, then retry the preview with the same GUID.',
  });
}

/** Without a built catalog row, the asset owner's inspection decides output readiness. */
async function inspectedOutputAdmission(
  projectRoot: string,
  guid: string,
): Promise<ToolTerminal<never> | undefined> {
  const inspected = await assetInspectCommand({ root: projectRoot, subject: guid });
  if (!inspected.ok) return failed(inspected.error);
  const value = inspected.value;
  if (isRecord(value) && 'status' in value && value.status !== 'ready')
    return failed({
      code: 'asset-preview-output-unavailable',
      expected: 'the selected asset to have a ready published output',
      hint: 'Run the owning producer, then retry the preview with the same GUID.',
      detail: { guid, status: value.status as JsonValue },
    });
  return undefined;
}

/** Forward a caller abort into the preview-owned controller; the result unlinks it. */
function linkParentAbort(
  parentSignal: AbortSignal | undefined,
  previewController: AbortController,
): () => void {
  const onParentAbort = (): void => previewController.abort(parentSignal?.reason);
  if (parentSignal?.aborted) previewController.abort(parentSignal.reason);
  else parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  return () => parentSignal?.removeEventListener('abort', onParentAbort);
}

interface PreviewBrowserRun {
  readonly value: BrowserHostResult;
  readonly fallbackReason: string | undefined;
}

/** Auto retries once on the software adapter when the first lane exposed no adapter. */
async function runWithSoftwareFallback(
  runBrowser: (backend: CaptureBackend | undefined) => Promise<BrowserHostResult>,
  signal: AbortSignal,
  backend: CaptureBackend | undefined,
): Promise<PreviewBrowserRun> {
  const first = await runBrowser(backend);
  if (
    first.ok ||
    signal.aborted ||
    (backend ?? 'auto') !== 'auto' ||
    (first.artifacts?.length ?? 0) > 0 ||
    !adapterUnavailable(first.error)
  )
    return { value: first, fallbackReason: undefined };
  const retry = await runBrowser('software');
  return {
    value: retry,
    fallbackReason: retry.ok
      ? 'hardware-first preview failed; software adapter was selected'
      : undefined,
  };
}

function raceDeadline<T>(work: Promise<T>, timeoutMs: number) {
  return beforeDeadline(
    work.then((value) => ({ timedOut: false as const, value })),
    timeoutMs,
    () => ({ timedOut: true as const }),
  );
}

async function timedOutPreview(
  previewController: AbortController,
  browserPromise: Promise<PreviewBrowserRun>,
  guid: string,
  timeoutMs: number,
): Promise<ToolTerminal<never>> {
  previewController.abort(new Error('native preview deadline exceeded'));
  // A timeout ends the caller's wait, but the Browser Host still owns a
  // Vite/Chromium realm. Wait for that owner to observe cancellation and
  // dispose its resources before returning the terminal result; otherwise a
  // one-shot CLI can print JSON and keep its event loop alive behind it.
  const retired = await browserPromise.catch(() => undefined);
  return failed(
    {
      code: 'tool-preview-timeout',
      expected: `the asset preview to complete within ${timeoutMs}ms`,
      hint: 'Inspect the preview bootstrap or producer output; retry only after the owner is ready.',
      detail: { guid, timeoutMs },
    },
    retired && !retired.value.ok ? (retired.value.artifacts ?? []) : [],
  );
}

function admittedCapture(run: PreviewBrowserRun): NativePreviewCapture | undefined {
  const browser = run.value;
  if (!browser.ok) return undefined;
  const resource = browser.value.resource;
  if (resource === undefined || !isRecord(resource.asset)) return undefined;
  return {
    result: browser.value,
    resource,
    asset: resource.asset,
    backendFallbackReason: run.fallbackReason,
  };
}

function browserBootstrapFailure(browser: BrowserHostResult): ToolTerminal<never> {
  const failure = browser.ok
    ? {
        code: 'tool-preview-bootstrap-failed',
        expected: 'the Browser resource bootstrap to return AssetRegistry owner facts',
        hint: 'Inspect resource-bootstrap and retry after the owner publishes the GUID payload.',
        detail: { phase: 'resource-owner' },
      }
    : browser.error;
  return failToolRun(
    {
      code: 'tool-domain-failed',
      expected: failure.expected ?? 'the Browser resource bootstrap to succeed',
      hint: failure.hint ?? 'Inspect the Browser resource bootstrap failure and retry.',
      detail: {
        code: failure.code,
        ...(failure.detail === undefined ? {} : { payload: failure.detail }),
      },
    },
    browser.ok ? [] : (browser.artifacts ?? []),
  );
}

async function copyReplayOutput(
  projectRoot: string,
  published: PreviewHostResult,
  outputPath: string | undefined,
): Promise<void> {
  if (outputPath === undefined) return;
  const replayPath = resolve(projectRoot, published.png.uri);
  const replayBytes = await readFile(replayPath);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, replayBytes);
}

function previewSubject(
  guid: string,
  asset: Record<string, unknown>,
  resource: NativePreviewResource,
): NonNullable<PreviewHostMechanisms['subject']> {
  return {
    guid,
    asset,
    ...(resource.digest === undefined ? {} : { digest: resource.digest }),
    ...(resource.ownerFacts === undefined ? {} : { ownerFacts: resource.ownerFacts }),
  };
}

function observedCount(
  observation: NonNullable<NativePreviewResource['observation']>,
  key: string,
): number {
  const value = observation[key];
  return typeof value === 'number' ? value : 0;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeRendererErrorEntry(
  entry: unknown,
): { readonly code: string; readonly message: string; readonly frame?: number } | undefined {
  if (isRecord(entry)) {
    const code = nonEmptyString(entry.code) ?? 'renderer-error';
    const detail = isRecord(entry.detail) ? entry.detail : undefined;
    const message =
      nonEmptyString(entry.message) ??
      nonEmptyString(entry.hint) ??
      nonEmptyString(detail?.message) ??
      JSON.stringify(entry);
    const frame = finiteNumber(entry.frame) ?? finiteNumber(detail?.frame);
    return frame === undefined ? { code, message } : { code, message, frame };
  }
  if (entry !== undefined && entry !== null) {
    return { code: 'renderer-error', message: String(entry) };
  }
  return undefined;
}

/** Normalize recorded browser/App renderer errors into structured preview diagnostics. */
function normalizeRendererErrors(rawErrors: readonly unknown[] | undefined): readonly {
  readonly code: string;
  readonly message: string;
  readonly frame?: number;
}[] {
  if (!Array.isArray(rawErrors) || rawErrors.length === 0) return [];
  const out: { readonly code: string; readonly message: string; readonly frame?: number }[] = [];
  for (const entry of rawErrors) {
    const normalized = normalizeRendererErrorEntry(entry);
    if (normalized !== undefined) out.push(normalized);
  }
  return out;
}

/** Renderer facts the native preview executor reads back from the actual browser run. */
function previewRendererFacts(
  kind: NativePreviewKind,
  browser: PreviewHostResult,
  resource: NativePreviewResource,
): PreviewRenderRuntime {
  const observation = resource.observation;
  const rendererErrors = normalizeRendererErrors(browser.appErrors);
  return {
    rendererReady: browser.trace.events.includes('renderer-created'),
    worldReady: browser.trace.events.includes('world-updated'),
    drawCalls: browser.drawCalls,
    nonBlackPixels: browser.nonBlackPixels,
    ...(rendererErrors.length === 0 ? {} : { rendererErrors }),
    ...(observation === undefined ? {} : { observation }),
    ...(kind === 'vfx' && observation !== undefined
      ? {
          vfx: {
            dispatches: observedCount(observation, 'dispatches'),
            indirectDraws: observedCount(observation, 'indirectDraws'),
            subjectOutputs: observedCount(observation, 'subjectOutputs'),
          },
        }
      : {}),
    texture: { drawCalls: browser.drawCalls },
  };
}

/** Host-observed lane facts appended to the domain result. */
function browserLaneResultFields(
  browser: PreviewHostResult,
  backendFallbackReason: string | undefined,
  outputPath: string | undefined,
): Record<string, unknown> {
  const fallbackReason = backendFallbackReason ?? browser.backendFallbackReason;
  return {
    actualCarrier: browser.actualCarrier,
    ...(browser.backendRequested === undefined
      ? {}
      : { backendRequested: browser.backendRequested }),
    ...(browser.backendObserved === undefined ? {} : { backendObserved: browser.backendObserved }),
    ...(fallbackReason === undefined ? {} : { backendFallbackReason: fallbackReason }),
    ...(outputPath === undefined ? {} : { output: outputPath }),
  };
}

function previewDeadlineFailure(timeoutMs: number): ToolTerminal<never> | undefined {
  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= 120_000) return undefined;
  return failed({
    code: 'tool-preview-timeout-invalid',
    expected: 'deadlineMs within (0, 120000]',
    hint: 'Pass a finite positive preview deadline.',
    detail: { timeoutMs },
  });
}

async function publishFailureEvidence(
  run: NativePreviewRun,
  capture: NativePreviewCapture,
): Promise<ToolTerminal<unknown>['artifacts']> {
  try {
    const published = await publishPreviewArtifacts(run.projectRoot, run.runId, capture.result);
    await copyReplayOutput(run.projectRoot, published, run.outputPath);
    return published.artifacts;
  } catch {
    // Preserve the original owner failure when a secondary evidence write
    // fails. A failed publisher must not turn a precise domain diagnostic
    // into an opaque executor-threw result.
    return [];
  }
}

export async function runNativePreviewTool(
  contribution: ToolContribution<unknown, unknown>,
  args: unknown,
  options: ToolRunOptions,
  projectRoot: string,
  previewOptions: NativePreviewOptions = {},
): Promise<ToolTerminal<unknown>> {
  const operationId = contribution.descriptor.id;
  const owner = nativePreviewOwner(operationId);
  if (owner === undefined) throw new Error(`unsupported native preview operation ${operationId}`);
  const { kind, tool: previewTool } = owner;
  const parsed = contribution.descriptor.argsSchema.parse(args);
  if (!parsed.ok)
    return failToolRun(
      {
        code: 'tool-invalid-args',
        expected: 'preview arguments to match the operation argsSchema',
        hint: 'Pass { guid } and an optional power-of-two size from AssetRegistry catalog identity.',
        detail: { message: parsed.error, value: null },
      },
      [],
    );
  const request = parsed.value as { readonly guid: string; readonly size?: number };
  const { guid, size = RESOURCE_PREVIEW_DEFAULT_SIZE } = request;
  const width = previewOptions.width ?? size;
  const height = previewOptions.height ?? size;
  if (!isPositiveExtent(width, height))
    return failed({
      code: 'tool-preview-extent-invalid',
      expected: 'preview width and height to be positive safe integers',
      hint: 'Pass positive --width and --height values.',
      detail: { width, height },
    });
  const admissionFailure = await previewCatalogAdmission(projectRoot, guid);
  if (admissionFailure !== undefined) return admissionFailure;
  const run: NativePreviewRun = {
    operationId,
    kind,
    guid,
    projectRoot,
    runId: `${contribution.descriptor.id}:${crypto.randomUUID()}`,
    snapshot: options.snapshot ?? { revision: 0, digest: `sha256:project:${projectRoot}` },
    outputPath:
      previewOptions.output === undefined ? undefined : resolve(projectRoot, previewOptions.output),
  };
  const timeoutMs = options.deadlineMs ?? DEFAULT_NATIVE_PREVIEW_TIMEOUT_MS;
  const deadlineFailure = previewDeadlineFailure(timeoutMs);
  if (deadlineFailure !== undefined) return deadlineFailure;
  const previewController = new AbortController();
  const unlinkParentAbort = linkParentAbort(options.signal, previewController);
  const recipe = createToolPreviewRecipe({
    presentation: 'hidden',
    viewport: { width, height },
    frames: 32,
  });
  const runBrowser = (backend: CaptureBackend | undefined) =>
    runBrowserResourcePreviewHost(
      projectRoot,
      recipe,
      run.snapshot,
      run.runId,
      previewController.signal,
      { kind, guid, size },
      {
        publish: false,
        ...(backend === undefined ? {} : { backend }),
        ...(previewOptions.headless === undefined ? {} : { headless: previewOptions.headless }),
      },
    );
  const browserPromise = runWithSoftwareFallback(
    runBrowser,
    previewController.signal,
    previewOptions.backend,
  );
  let browserRace: Awaited<ReturnType<typeof raceDeadline<PreviewBrowserRun>>>;
  try {
    browserRace = await raceDeadline(browserPromise, timeoutMs);
  } finally {
    unlinkParentAbort();
  }
  if (browserRace.timedOut)
    return timedOutPreview(previewController, browserPromise, guid, timeoutMs);
  const capture = admittedCapture(browserRace.value);
  if (capture === undefined) return browserBootstrapFailure(browserRace.value.value);
  return executeNativePreview(run, capture, previewTool, args, options);
}

/** Run the selected native preview executor over the captured resource and publish its report. */
async function executeNativePreview(
  run: NativePreviewRun,
  capture: NativePreviewCapture,
  previewTool: NativePreviewOwner['tool'],
  args: unknown,
  options: ToolRunOptions,
): Promise<ToolTerminal<unknown>> {
  const browser = capture.result;
  if (browser.capabilityFailure !== undefined)
    return failed(browser.capabilityFailure, await publishFailureEvidence(run, capture));
  // A capability-limited subject may still produce a complete capture. Keep
  // that capture so the caller can inspect the evidence while returning the
  // original owner failure. There is no successful domain report for this
  // branch, so publication intentionally contains only capture artifacts.
  if (!toolPreviewSubjectDrawn(run.kind, browser.drawCalls))
    return failed(
      {
        code: 'tool-preview-subject-not-rendered',
        expected:
          'the captured resource frame to contain a subject draw in addition to canonical presentation passes',
        hint: 'Inspect material readiness and the RHI tape before retrying the same GUID preview.',
        detail: { kind: run.kind, drawCalls: browser.drawCalls },
      },
      await publishFailureEvidence(run, capture),
    );
  const host = createPreviewHost({
    runId: `${run.operationId}:native`,
    snapshot: run.snapshot,
    projectRoot: run.projectRoot,
    backend: 'webgpu',
    signal: options.signal ?? new AbortController().signal,
    subject: previewSubject(run.guid, capture.asset, capture.resource),
    renderer: previewRendererFacts(run.kind, browser, capture.resource),
    artifacts: browser.artifacts,
  });
  const terminal = await createToolRuntime([previewTool]).run(previewTool, args, {
    ...options,
    snapshot: run.snapshot,
    capabilityResolver: createCapabilityResolver(<T>(capability: ToolCapability<T>) =>
      capability.id === previewHostCapability.id ? (host as unknown as T) : undefined,
    ),
  }).terminal;
  if (terminal.outcome !== 'succeeded') {
    const evidence = await publishFailureEvidence(run, capture);
    return {
      ...terminal,
      artifacts: evidence.length === 0 ? terminal.artifacts : evidence,
    };
  }
  return publishSucceededPreview(run, capture, terminal);
}

/** Publish the domain report with every capture artifact atomically, then attach host lane facts. */
async function publishSucceededPreview(
  run: NativePreviewRun,
  capture: NativePreviewCapture,
  terminal: Extract<ToolTerminal<unknown>, { readonly outcome: 'succeeded' }>,
): Promise<ToolTerminal<unknown>> {
  const domainResult = terminal.result as {
    readonly subject: ResourcePreviewReportInput['subject'];
    readonly presentation: ResourcePreviewReportInput['presentation'];
    readonly oracle: ResourcePreviewReportInput['oracle'];
  };
  let published: Awaited<ReturnType<typeof publishPreviewArtifacts>>;
  try {
    published = await publishPreviewArtifacts(run.projectRoot, run.runId, capture.result, {
      snapshot: run.snapshot,
      subject: domainResult.subject,
      presentation: domainResult.presentation,
      oracle: domainResult.oracle,
    });
  } catch (cause) {
    return failToolRun(
      {
        code: 'tool-domain-failed',
        expected: 'the preview report and all capture artifacts to publish atomically',
        hint: 'Inspect the artifact manifest identity or digest failure and retry the same ToolRun.',
        detail: {
          code: 'tool-artifact-manifest-invalid',
          payload: cause instanceof Error ? cause.message : String(cause),
        },
      },
      [],
    );
  }
  const report = published.manifest.artifacts.find((artifact) => artifact.role === 'report');
  if (report === undefined)
    throw new Error('resource preview publisher returned no report artifact');
  await copyReplayOutput(run.projectRoot, published, run.outputPath);
  return {
    ...terminal,
    result: {
      ...(terminal.result as Record<string, unknown>),
      ...browserLaneResultFields(capture.result, capture.backendFallbackReason, run.outputPath),
      report: previewArtifactRef(report),
      artifacts: published.artifacts,
    },
    artifacts: published.artifacts,
  };
}
