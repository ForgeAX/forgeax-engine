import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserFrameProgress } from '@forgeax/engine-app';
import { parseImage } from '@forgeax/engine-image/parse-image';
import { sha256 } from '@forgeax/engine-types';
import {
  type Browser,
  type BrowserContextOptions,
  type ConsoleMessage,
  chromium,
  type Frame,
  type LaunchOptions,
  type Page,
  type Request,
  type Response,
  type Route,
  type WebSocket,
} from 'playwright';
import type { ViteDevServer } from 'vite';
import {
  type CaptureRendererError,
  captureRenderFailure,
  type LatchedShaderError,
  ShaderErrorLatch,
} from './capture-render-failure.js';
import { stopChildProcess } from './child-process.js';
import {
  chromiumEnvironment,
  launchChromiumBrowser,
  needsChromiumPrivilegeDrop,
  unattendedRootBrowser,
} from './chromium-sandbox.js';
import { pathExists, writeFileAtomic } from './filesystem-path.js';
import { openProjectViteServer, type ProjectViteServerHandle } from './host/project-server.js';
import { observeBrowserStartup, type StartupUiState } from './host/startup-ui.js';
import { createViteConfig, firstPackCatalogUrl, probePackCatalog } from './host.js';
import { type DevKitHostBinding, hostBindingError } from './host-binding.js';
import { publicPageUrl } from './live-bridge-url.js';
import { materializeViteDevPort } from './loopback.js';
import { commandError, readProjectFacts } from './project.js';
import { beforeDeadline } from './startup-budget.js';
import { traceDevStartup } from './startup-timing.js';
import {
  acquireBrowserCarrierPage,
  type BrowserCarrierAcquireOptions,
  type BrowserCarrierAttachment,
  type BrowserCarrierRequest,
  type BrowserCarrierTarget,
  type BrowserExecutionTarget,
} from './tools/display-carrier.js';
import type {
  BrowserCaptureOptions,
  CaptureBackend,
  CaptureBackendObserved,
  CommandError,
  CommandResult,
} from './types.js';

interface VirtualDisplay {
  readonly value?: string;
  close(): Promise<void>;
}

export interface CapturePixelWitness {
  readonly width: number;
  readonly height: number;
  readonly sampledPixels: number;
  readonly lumaMin: number;
  readonly lumaMax: number;
  readonly lumaRange: number;
  readonly varyingPixels: number;
  readonly rendered: boolean;
}

export interface BrowserCaptureRuntimeWitness {
  readonly title: string;
  readonly canvas: { readonly width: number; readonly height: number } | null;
  readonly domUi: {
    readonly rootChildren: number;
    readonly openShadowRoots: number;
    readonly textWitness: string;
  };
  readonly adapter: Readonly<Record<string, unknown>> | null;
  readonly adapterError: string | null;
  readonly engineFrameId: number | null;
  readonly captureReady: string | null;
  readonly fatalError: string | null;
  /** `null` without a renderer error or outside a development host. */
  readonly rendererError: CaptureRendererError | null;
  readonly singleHtml: {
    readonly ready: boolean;
    readonly resourceHits: number;
    readonly resourceMisses: readonly Readonly<Record<string, unknown>>[];
    readonly externalRequests: readonly Readonly<Record<string, unknown>>[];
  } | null;
  readonly userAgent: string;
}

export interface BrowserCaptureRequestWitness {
  readonly url: string;
  readonly resourceType: string;
  readonly status: number | null;
  readonly failed: boolean;
  readonly failure: string | null;
  readonly resourceMiss: boolean;
  /** Opt-in startup diagnostics. Phase offsets are milliseconds; -1 is unobserved. */
  readonly timing?: {
    readonly startTime: number;
    readonly requestStart: number;
    readonly responseStart: number;
    readonly responseEnd: number;
  };
  readonly freshnessMs?: number;
}

export interface BrowserCaptureRequestReport {
  readonly total: number;
  /** Completed HTTP 2xx/3xx requests without failure or resource miss (stripped from entries by default). */
  readonly okRequestCount: number;
  readonly documents: number;
  readonly http: number;
  readonly https: number;
  readonly failed: number;
  readonly resourceMisses: number;
  /** Requests still without a response or failure when the report was written. */
  readonly pending: number;
  /**
   * Failed, missing, HTTP 4xx/5xx and pending requests, plus every http(s)
   * request of a single-HTML target. HTTP 2xx/3xx requests are omitted by default.
   */
  readonly notable: readonly BrowserCaptureRequestWitness[];
  /** Every request, kept only when FORGEAX_WORKSPACE_TIMING=1. */
  readonly entries?: readonly BrowserCaptureRequestWitness[];
}

export interface BrowserCaptureRecord {
  readonly index: number;
  readonly checkpoint: string | null;
  readonly ok: boolean;
  readonly output: string;
  readonly digest: string;
  readonly pixels: CapturePixelWitness;
  readonly runtime: BrowserCaptureRuntimeWitness;
}

export interface BrowserCaptureRunReport {
  readonly schemaVersion: '3.0.0';
  readonly runId: string;
  readonly ok: boolean;
  readonly mode: 'browser-compositor' | 'advanced-cpu-only-development';
  readonly root: string;
  readonly url: string;
  readonly target: BrowserCaptureTarget;
  readonly carrier: 'private-browser' | 'borrowed';
  readonly carrierTarget?: BrowserCarrierTarget;
  readonly carrierFallbackReason?: string;
  readonly launchProfile: BrowserLaunchProfile;
  readonly report: string;
  readonly backendRequested: CaptureBackend;
  readonly backend: CaptureBackendObserved;
  readonly fallbackReason?: string;
  readonly deterministicRequested: boolean;
  readonly viewport: {
    readonly width: number;
    readonly height: number;
    readonly deviceScaleFactor: number;
    readonly colorProfile: 'srgb';
    readonly colorScheme: 'light';
    readonly locale: 'en-US';
    readonly timezone: 'UTC';
  };
  readonly browser: { readonly version: string; readonly executable: string };
  readonly display: string | null;
  readonly lavapipeIcd: string | null;
  readonly captures: readonly BrowserCaptureRecord[];
  readonly requests: BrowserCaptureRequestReport;
  readonly singleHtml: BrowserCaptureRuntimeWitness['singleHtml'];
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  /** First latched WGSL/shader/pipeline compilation error for this session, if any. */
  readonly shaderError?: LatchedShaderError;
  /** Browser input limitations observed during an otherwise usable capture. */
  readonly inputWarnings: readonly string[];
  readonly closedAt?: string;
  readonly boundary: string;
}

export type BrowserCaptureTarget =
  | { readonly kind: 'project' }
  | { readonly kind: 'single-html'; readonly path: string };

export type BrowserLaunchProfile = 'development' | 'release';

export interface BrowserCaptureOpenOptions
  extends Pick<
    BrowserCaptureOptions,
    | 'backend'
    | 'browser'
    | 'width'
    | 'height'
    | 'port'
    | 'requireUi'
    | 'deterministic'
    | 'headless'
    | 'carrier'
    | 'carrierRun'
    | 'carrierGeneration'
  > {
  readonly outputDir?: string;
  readonly report?: string;
  readonly runId?: string;
  readonly target?: BrowserCaptureTarget;
  /** Use an already-running project server owned by the live project child. */
  readonly serverUrl?: string;
  /** Borrow an existing Host for this capture's main-thread project server. */
  readonly host?: DevKitHostBinding;
  /** Release omits unsafe WebGPU/file-access flags; development preserves the legacy lane. */
  readonly launchProfile?: BrowserLaunchProfile;
  /**
   * Blocks every HTTP(S) request of the page context (workers included) to a host other
   * than loopback before navigation, and reports each blocked URL; a WebSocket to such a
   * host cannot be blocked here and is reported when it opens.
   */
  readonly onExternalRequest?: (url: string) => void;
  /** Budget for catalog publication, navigation and first-frame readiness. Default 120000. */
  readonly startupTimeoutMs?: number;
  /** Vite dependency cache for the private project server; default is Vite's own. */
  readonly viteCacheDir?: string;
  /**
   * Stable generated root for the private project server, owned by one session at
   * a time; it keeps the `viteCacheDir` dependency hash valid between sessions.
   * Default: a fresh `.forgeax/generated/serve-*` root.
   */
  readonly generatedRoot?: string;
}

export const MAX_BROWSER_CAPTURE_TIMEOUT_MS = 120_000;

export interface BrowserCaptureCheckpointOptions {
  /** Live observation records failures; validation remains the default. */
  readonly purpose?: 'observe' | 'validate';
  /** Shared budget for frame, checkpoint, compositor and pixel waits. */
  readonly timeoutMs?: number;
  readonly output?: string;
  readonly waitMs?: number;
  readonly requireUi?: boolean;
  /** Require a frame submitted after this frame id before taking the image. */
  readonly afterFrameId?: number;
}

export interface BrowserCaptureSession {
  readonly page: Page;
  /**
   * The exact Engine execution realm. For a borrowed display host carrier this may be
   * a child Frame while `page` remains the stable owner document.
   */
  readonly execution?: BrowserExecutionTarget;
  readonly url: string;
  readonly reportPath: string;
  capture(
    checkpoint?: string,
    options?: BrowserCaptureCheckpointOptions,
  ): Promise<BrowserCaptureRecord>;
  /**
   * Reload the current page in-place inside the same warm BrowserContext so
   * Chromium retains its GPU process, WebGPU adapter, WGSL shader cache, and
   * HTTP module cache while resetting observers, console/page errors, and
   * shader error latches.
   */
  reload?(
    serverUrl: string,
    options?: {
      readonly outputDir?: string;
      readonly startupTimeoutMs?: number;
    },
  ): Promise<void>;
  report(): BrowserCaptureRunReport;
  close(): Promise<void>;
}

export interface BrowserCapture {
  open(options: BrowserCaptureOpenOptions): Promise<BrowserCaptureSession>;
  /** Pre-launch the retained headless browser concurrently with project server startup. */
  warmup?(options: BrowserCaptureOpenOptions): Promise<void>;
  close(): Promise<void>;
}

class BrowserCaptureError extends Error implements CommandError {
  constructor(
    readonly code: string,
    readonly expected: string,
    readonly hint: string,
    readonly detail: Readonly<Record<string, unknown>>,
  ) {
    super(`${code}: ${hint}`);
    this.name = 'BrowserCaptureError';
  }
}

function fail(
  code: string,
  expected: string,
  hint: string,
  detail: Readonly<Record<string, unknown>> = {},
): never {
  throw new BrowserCaptureError(code, expected, hint, detail);
}

async function startVirtualDisplay(width: number, height: number): Promise<VirtualDisplay> {
  if (process.platform !== 'linux' || process.env.DISPLAY !== undefined)
    return {
      ...(process.env.DISPLAY === undefined ? {} : { value: process.env.DISPLAY }),
      async close() {},
    };
  for (let offset = 0; offset < 100; offset += 1) {
    const number = 90 + ((process.pid + offset) % 100);
    const socket = `/tmp/.X11-unix/X${number}`;
    const lock = `/tmp/.X${number}-lock`;
    if ((await pathExists(socket)) || (await pathExists(lock))) continue;
    const display = `:${number}`;
    const child = spawn(
      'Xvfb',
      [display, '-screen', '0', `${width}x${height}x24`, '-nolisten', 'tcp'],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let diagnostic = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      diagnostic += chunk;
    });
    try {
      let poll: ReturnType<typeof setInterval> | undefined;
      try {
        await beforeDeadline(
          new Promise<void>((resolveReady, rejectReady) => {
            poll = setInterval(() => {
              void pathExists(socket).then((exists) => {
                if (exists) resolveReady();
              });
            }, 50);
            child.once('error', (error) =>
              rejectReady(
                new BrowserCaptureError(
                  'browser-capture-display-unavailable',
                  'Xvfb installed for a headed capture when Linux has no DISPLAY',
                  'Use --headless true for unattended capture without X11, or install Xvfb for a virtual headed display. Keep Chromium sandboxing enabled and run as a non-root user.',
                  { executable: 'Xvfb', reason: error.message },
                ),
              ),
            );
            child.once('exit', (code, signal) =>
              rejectReady(
                new Error(`Xvfb exited before ready (${code ?? signal}): ${diagnostic.trim()}`),
              ),
            );
          }),
          5_000,
          () => {
            throw new Error(`Xvfb did not create ${socket}: ${diagnostic.trim()}`);
          },
        );
      } finally {
        clearInterval(poll);
      }
      return { value: display, close: () => stopChildProcess(child) };
    } catch (cause) {
      await stopChildProcess(child);
      throw cause;
    }
  }
  throw new Error('no free X11 display number was available for browser capture');
}

async function lavapipeIcd(): Promise<string | undefined> {
  for (const candidate of [
    '/usr/share/vulkan/icd.d/lvp_icd.x86_64.json',
    '/usr/share/vulkan/icd.d/lvp_icd.aarch64.json',
  ]) {
    if (await pathExists(candidate)) return candidate;
  }
  return undefined;
}

function isRecoverablePointerLockDiagnostic(message: string): boolean {
  return (
    message.includes('app-pointer-lock-failed') &&
    message.includes('path: w3c') &&
    /(WrongDocumentError|SecurityError|not allowed|not valid for pointer lock)/i.test(message)
  );
}

/**
 * Where a diagnostic image belongs: `.forgeax/diag/` under the project, keyed
 * by the path it would otherwise have taken (its basename when outside the
 * project). Failure pages, loading frames and provisional witnesses are
 * development diagnostics, not deliverables in `artifacts/`.
 */
export function diagnosticCapturePath(projectRoot: string, path: string): string {
  const diagnostics = resolve(projectRoot, '.forgeax', 'diag');
  if (!relative(diagnostics, path).startsWith('..')) return path;
  const relativePath = relative(projectRoot, path);
  const key =
    relativePath === '' || relativePath.startsWith('..') || isAbsolute(relativePath)
      ? basename(path)
      : relativePath;
  return resolve(diagnostics, key);
}

function failureCaptureOutput(projectRoot: string, output: string): string {
  const diagnostic = diagnosticCapturePath(projectRoot, output);
  return diagnostic === output ? output : diagnostic.replace(/(?:\.png)?$/iu, '.failure.png');
}

/** Write an accepted image to its requested output; a rejected one only to diagnostics. */
async function publishCaptureImage(
  output: string,
  diagnosticOutput: string,
  png: Uint8Array,
  ok: boolean,
): Promise<string> {
  const target = ok ? output : diagnosticOutput;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, png);
  if (ok && diagnosticOutput !== output) await rm(diagnosticOutput, { force: true });
  return target;
}

function checkpointSlug(checkpoint: string | undefined): string {
  return (
    (checkpoint ?? 'capture')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'capture'
  );
}

/** @internal Classify a reported adapter as a software or hardware lane. */
export function classifyCaptureAdapter(
  adapter: Readonly<Record<string, unknown>> | null,
): CaptureBackendObserved {
  if (adapter === null) return 'unknown';
  const witness = Object.values(adapter)
    .map((value) => String(value).toLowerCase())
    .join(' ');
  return ['swiftshader', 'llvmpipe', 'lavapipe', 'software'].some((token) =>
    witness.includes(token),
  )
    ? 'software'
    : 'hardware';
}

/** @internal Shared browser discovery for live capture and resource preview. */
export async function resolveBrowserExecutable(
  requested: string | undefined,
): Promise<string | undefined> {
  if (requested !== undefined && requested.length > 0)
    return (await pathExists(requested)) ? requested : undefined;
  const candidates = [
    process.env.FORGEAX_BROWSER_EXECUTABLE,
    ...[process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
      .filter((root): root is string => root !== undefined && root.length > 0)
      .flatMap((root) => [
        join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(root, 'Google', 'Chrome Beta', 'Application', 'chrome.exe'),
      ]),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
    '/opt/google/chrome-beta/chrome',
    typeof chromium.executablePath === 'function' ? chromium.executablePath() : undefined,
  ].filter((candidate): candidate is string => candidate !== undefined && candidate.length > 0);
  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }
  // Playwright can supply a managed browser when its browser cache is present.
  // Leave executablePath unset so the caller receives Playwright's own diagnostic
  // rather than a misleading single-channel error.
  return undefined;
}

export function browserLaunchArgs(
  backend: CaptureBackend,
  profile: BrowserLaunchProfile,
  nativeWindow: boolean,
): string[] {
  const common = [
    '--force-color-profile=srgb',
    ...(nativeWindow ? [] : ['--force-device-scale-factor=1']),
  ];
  if (profile === 'development') {
    common.unshift(
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      '--disable-gpu-driver-bug-workarounds',
      // Expose supported adapter limits rather than Chrome's privacy tiers.
      '--disable-dawn-features=tiered_adapter_limits',
    );
  }
  if (backend !== 'software') return common;
  // The software lane is a test-host fallback, not the player's browser: Chrome only
  // exposes a SwiftShader adapter behind the unsafe flag, so every profile needs it.
  const unsafe = common.includes('--enable-unsafe-webgpu') ? [] : ['--enable-unsafe-webgpu'];
  if (process.platform === 'win32')
    return [...common, ...unsafe, '--use-webgpu-adapter=swiftshader'];
  return [
    ...common,
    ...unsafe,
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-angle=swiftshader',
    // Cold SwiftShader compilation can exceed Chrome's GPU watchdog. The
    // software test session already owns a bounded startup and capture budget.
    ...(process.platform === 'linux' ? ['--disable-gpu-watchdog'] : []),
  ];
}

/** @internal Shared Chromium launch options for capture, tool preview and thumbnail batch hosts. */
export async function resolveChromiumLaunchOptions(options: {
  readonly backend: CaptureBackend;
  readonly profile?: BrowserLaunchProfile;
  readonly headless: boolean;
  readonly nativeWindow?: boolean;
  readonly requestedBrowser?: string;
  readonly useChannelEnv?: boolean;
  readonly extraArgs?: readonly string[];
  readonly display?: string;
  readonly includeEnv?: boolean;
}): Promise<LaunchOptions> {
  const channel = options.useChannelEnv ? process.env.FORGEAX_CHROME_CHANNEL : undefined;
  const executablePath =
    channel !== undefined ? undefined : await resolveBrowserExecutable(options.requestedBrowser);
  return {
    headless: options.headless,
    ...(channel === undefined ? {} : { channel }),
    ...(executablePath === undefined ? {} : { executablePath }),
    args: [
      ...browserLaunchArgs(
        options.backend,
        options.profile ?? 'development',
        options.nativeWindow ?? false,
      ),
      ...(options.extraArgs ?? []),
    ],
    ...(options.includeEnv === false
      ? {}
      : { env: chromiumEnvironment(options.backend === 'software', options.display) }),
  };
}

/** @internal Shared WebGPU adapter witness for browser preview and capture hosts. */
export async function probeBrowserWebGpuAdapter(realm: Page | Frame): Promise<{
  readonly observed: CaptureBackendObserved;
  readonly adapter: Record<string, unknown> | null;
}> {
  const result = await realm.evaluate(async () => {
    try {
      const gpuAdapter = await navigator.gpu?.requestAdapter();
      if (gpuAdapter === null || gpuAdapter === undefined) return { adapter: null };
      const { vendor, architecture, device, description } = gpuAdapter.info;
      return { adapter: { vendor, architecture, device, description } };
    } catch {
      return { adapter: null };
    }
  });
  const adapter =
    result.adapter !== null && typeof result.adapter === 'object' && !Array.isArray(result.adapter)
      ? result.adapter
      : null;
  return { observed: classifyCaptureAdapter(adapter), adapter };
}

/** @internal Wrap a page or borrowed carrier target uniformly. */
export function executionTargetFor(
  page: Page,
  carrier?: Pick<BrowserCarrierAttachment, 'execution'>,
): BrowserExecutionTarget {
  return carrier?.execution ?? { kind: 'page', ownerPage: page, realm: page };
}

/** @internal Shared Vite project dev server helper for browser capture and preview hosts. */
/** @internal Shared carrier validation + acquisition for capture and browser preview hosts. */
export async function acquireRequiredBrowserCarrier(
  options: Pick<BrowserCaptureOpenOptions, 'carrier' | 'carrierRun' | 'carrierGeneration'>,
  request: Omit<BrowserCarrierRequest, 'run' | 'generation'>,
  hooks: BrowserCarrierAcquireOptions & { readonly onMissingIdentity: () => never },
) {
  if (options.carrier === undefined) return { attachment: undefined, fallbackReason: undefined };
  const { carrierRun: run, carrierGeneration: generation } = options;
  if (run === undefined || generation === undefined) return hooks.onMissingIdentity();
  return acquireBrowserCarrierPage(options.carrier, { ...request, run, generation }, hooks);
}

export function summarizeCapturePixels(
  rgba: Uint8Array,
  width: number,
  height: number,
): CapturePixelWitness {
  const pixelCount = width * height;
  const stride = Math.max(1, Math.floor(pixelCount / 4096));
  const histogram = new Uint32Array(16);
  let lumaMin = 255;
  let lumaMax = 0;
  let sampledPixels = 0;
  for (let pixel = 0; pixel < pixelCount; pixel += stride) {
    const offset = pixel * 4;
    const red = rgba[offset];
    const green = rgba[offset + 1];
    const blue = rgba[offset + 2];
    if (red === undefined || green === undefined || blue === undefined) break;
    const luma = Math.round((54 * red + 183 * green + 19 * blue) / 256);
    lumaMin = Math.min(lumaMin, luma);
    lumaMax = Math.max(lumaMax, luma);
    const bucket = Math.min(15, Math.floor(luma / 16));
    histogram[bucket] = (histogram[bucket] ?? 0) + 1;
    sampledPixels += 1;
  }
  const dominantPixels = histogram.reduce((largest, count) => Math.max(largest, count), 0);
  const varyingPixels = sampledPixels - dominantPixels;
  const lumaRange = lumaMax - lumaMin;
  const requiredVariation = Math.min(sampledPixels, Math.max(8, Math.ceil(sampledPixels * 0.002)));
  return {
    width,
    height,
    sampledPixels,
    lumaMin,
    lumaMax,
    lumaRange,
    varyingPixels,
    rendered: lumaRange >= 8 && varyingPixels >= requiredVariation,
  };
}

function inspectCapturePng(png: Uint8Array): CapturePixelWitness {
  const decoded = parseImage(png, 'image/png', { mipmap: false });
  if (!decoded.ok) throw decoded.error;
  return summarizeCapturePixels(decoded.value.bytes, decoded.value.width, decoded.value.height);
}

/**
 * Capture the exact Engine execution surface. A borrowed frame is captured
 * from its stable outer iframe surface; the frame remains the only realm that
 * Engine navigates and observes, while the owner page contributes only the
 * temporary compositor envelope needed for an exact PNG.
 */
async function captureBrowserExecutionSurfaceRaw(
  execution: BrowserExecutionTarget,
  deadline: number,
): Promise<Uint8Array> {
  if (execution.kind === 'frame') {
    // Capture the exact outer iframe surface. The envelope is installed by
    // `withCaptureEnvelope` so hidden/covered display targets are made
    // capturable without changing focus or navigating the owner document.
    return execution.ownerPage.locator(execution.surfaceSelector).screenshot({
      type: 'png',
      timeout: Math.max(1, deadline - Date.now()),
    });
  }
  return execution.realm.screenshot({
    type: 'png',
    caret: 'hide',
    timeout: Math.max(1, deadline - Date.now()),
  });
}

export async function captureBrowserExecutionSurface(
  execution: BrowserExecutionTarget,
  deadline: number,
  extent: { readonly width: number; readonly height: number },
): Promise<Uint8Array> {
  return withCaptureEnvelope(execution, extent, () =>
    captureBrowserExecutionSurfaceRaw(execution, deadline),
  );
}

async function withCaptureEnvelope<T>(
  execution: BrowserExecutionTarget,
  extent: { readonly width: number; readonly height: number },
  operation: () => Promise<T>,
): Promise<T> {
  if (execution.kind === 'page') return operation();
  const token = `forgeax-capture-${randomUUID()}`;
  await execution.ownerPage.evaluate(
    ({ selector, token, width, height }) => {
      const target = document.querySelector(selector);
      if (!(target instanceof HTMLIFrameElement))
        throw new Error('browser capture surface selector did not resolve to an iframe');
      const keep = new Set<Element>();
      for (let current: Element | null = target; current !== null; current = current.parentElement)
        keep.add(current);
      const records: Array<{ readonly element: HTMLElement; readonly style: string | null }> = [];
      for (const element of document.querySelectorAll<HTMLElement>('*')) {
        if (keep.has(element) || target.contains(element)) continue;
        records.push({ element, style: element.getAttribute('style') });
        element.style.setProperty('visibility', 'hidden', 'important');
        element.style.setProperty('pointer-events', 'none', 'important');
      }
      records.push({ element: target, style: target.getAttribute('style') });
      target.style.setProperty('display', 'block', 'important');
      target.style.setProperty('visibility', 'visible', 'important');
      target.style.setProperty('opacity', '1', 'important');
      target.style.setProperty('z-index', '2147483647', 'important');
      target.style.setProperty('position', 'relative', 'important');
      target.style.setProperty('width', `${width}px`, 'important');
      target.style.setProperty('height', `${height}px`, 'important');
      target.style.setProperty('box-sizing', 'border-box', 'important');
      target.style.setProperty('border', '0', 'important');
      const envelopes =
        (
          globalThis as unknown as {
            __forgeaxCaptureEnvelopes?: Map<
              string,
              Array<{ readonly element: HTMLElement; readonly style: string | null }>
            >;
          }
        ).__forgeaxCaptureEnvelopes ?? new Map();
      envelopes.set(token, records);
      (
        globalThis as unknown as { __forgeaxCaptureEnvelopes?: typeof envelopes }
      ).__forgeaxCaptureEnvelopes = envelopes;
    },
    { selector: execution.surfaceSelector, token, width: extent.width, height: extent.height },
  );
  try {
    return await operation();
  } finally {
    await execution.ownerPage
      .evaluate((captureToken) => {
        const scope = globalThis as unknown as {
          __forgeaxCaptureEnvelopes?: Map<
            string,
            Array<{ readonly element: HTMLElement; readonly style: string | null }>
          >;
        };
        const records = scope.__forgeaxCaptureEnvelopes?.get(captureToken);
        if (records === undefined) return;
        for (const record of records.reverse()) {
          if (record.style === null) record.element.removeAttribute('style');
          else record.element.setAttribute('style', record.style);
        }
        scope.__forgeaxCaptureEnvelopes?.delete(captureToken);
      }, token)
      .catch(() => undefined);
  }
}

async function screenshotCanvasWitness(
  execution: BrowserExecutionTarget,
  deadline: number,
  extent: { readonly width: number; readonly height: number },
): Promise<{ readonly png: Uint8Array; readonly pixels: CapturePixelWitness }> {
  const canvasPng = await withCaptureEnvelope(execution, extent, async () => {
    const bounds = await execution.realm.locator('canvas').first().boundingBox();
    if (bounds === null)
      fail(
        'browser-capture-runtime-failed',
        'a visible Engine canvas',
        'Inspect the browser runtime before capturing canvas pixels.',
      );
    // Sample live canvas pixels without element scrolling or layout-stability waits.
    // boundingBox is relative to the owner viewport, including for iframe canvases.
    const viewport = await execution.ownerPage.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
    }));
    const x = Math.max(0, bounds.x);
    const y = Math.max(0, bounds.y);
    const width = Math.min(viewport.width, bounds.x + bounds.width) - x;
    const height = Math.min(viewport.height, bounds.y + bounds.height) - y;
    if (width <= 0 || height <= 0)
      fail(
        'browser-capture-runtime-failed',
        'Engine canvas pixels inside the browser viewport',
        'Keep the capture canvas visible in its owning document.',
      );
    return execution.ownerPage.screenshot({
      type: 'png',
      clip: { x, y, width, height },
      timeout: Math.max(1, deadline - Date.now()),
      style: '* { visibility: hidden !important; } canvas { visibility: visible !important; }',
    });
  });
  return { png: canvasPng, pixels: inspectCapturePng(canvasPng) };
}

const REQUIRED_UI_GRACE_MS = 10_000;

function rejectCapture(
  record: BrowserCaptureRecord,
  reportPath: string,
  onlyUiMissing = false,
  shaderError: LatchedShaderError | null = null,
): never {
  const renderFailure = captureRenderFailure(record);
  const rendererError = record.runtime.rendererError;
  if (onlyUiMissing)
    fail(
      'browser-capture-ui-missing',
      'a mounted game UI element under #game-ui (--require-ui)',
      'No game UI is mounted. Omit --require-ui for a canvas-only game, or mount the UiAsset.',
      { checkpoint: record.checkpoint, output: record.output, report: reportPath },
    );
  fail(
    'browser-capture-runtime-failed',
    'non-flat canvas pixels, the requested browser backend/checkpoint, and no Engine or browser errors',
    shaderError !== null &&
      (shaderError.severity === 'shader-compile' || renderFailure?.reason !== 'renderer-error')
      ? `Shader/pipeline compilation error: ${shaderError.message}`
      : renderFailure?.reason === 'renderer-error'
        ? renderFailure.hint
        : 'Inspect the run report and repair the first browser runtime failure.',
    {
      checkpoint: record.checkpoint,
      output: record.output,
      report: reportPath,
      ...(renderFailure === undefined ? {} : { reason: renderFailure.reason }),
      ...(rendererError == null ? {} : { rendererError }),
      ...(shaderError === null ? {} : { shaderError }),
    },
  );
}

export async function runtimeWitness(
  realm: Page | Frame,
  probeAdapter = true,
): Promise<BrowserCaptureRuntimeWitness> {
  return realm.evaluate(
    async ({ probeAdapter }) => {
      const canvas = document.querySelector('canvas');
      const progress = canvas?.forgeaxFrameProgress as BrowserFrameProgress | undefined;
      const uiRoot = document.querySelector('#game-ui');
      const shadowHosts = [...(uiRoot?.querySelectorAll('*') ?? [])].filter(
        (element) => element.shadowRoot?.childElementCount !== 0,
      );
      const adapterCacheHolder = globalThis as typeof globalThis & {
        __forgeaxCachedGpuAdapter?: Readonly<Record<string, unknown>>;
      };
      let adapter: Readonly<Record<string, unknown>> | null = probeAdapter
        ? (adapterCacheHolder.__forgeaxCachedGpuAdapter ?? null)
        : null;
      let adapterError: string | null = null;
      if (probeAdapter && adapter === null) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const gpuAdapter = await Promise.race([
            navigator.gpu?.requestAdapter(),
            new Promise<typeof undefined>((resolveTimeout) => {
              timer = setTimeout(() => resolveTimeout(undefined), 5_000);
            }),
          ]);
          if (gpuAdapter === null || gpuAdapter === undefined) {
            adapterError = 'navigator.gpu.requestAdapter() returned null';
          } else {
            const info = gpuAdapter.info;
            adapter = {
              vendor: info.vendor,
              architecture: info.architecture,
              device: info.device,
              description: info.description,
            };
            adapterCacheHolder.__forgeaxCachedGpuAdapter = adapter;
          }
        } catch (cause) {
          adapterError = String(cause);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      const frameId = progress?.submitted?.frameId;
      const inspectStartupFailure = (): string | null => {
        const startup = (
          Reflect.get(globalThis, '__forgeaxStartup') as { inspect?(): StartupUiState } | undefined
        )?.inspect?.();
        if (startup !== undefined) {
          if (startup.phase !== 'failed' || startup.recovery === 'retrying') return null;
          return (startup.diagnostics || startup.message || 'Engine execution failed').slice(
            0,
            16_384,
          );
        }
        const fatal = document.querySelector('#forgeax-fatal');
        return fatal?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
          ? (
              document.querySelector('#forgeax-fatal-details')?.textContent?.trim() ||
              fatal.textContent?.trim() ||
              'Engine execution failed'
            ).slice(0, 16_384)
          : null;
      };
      const fatalError = inspectStartupFailure();
      let rendererError: unknown = null;
      try {
        const inspection = Reflect.get(globalThis, '__forgeaxGameInspection') as
          | { renderer?(): { rendererError?: unknown } }
          | undefined;
        rendererError = inspection?.renderer?.().rendererError ?? null;
      } catch {
        // A failing inspection is not a renderer error; fatal UI reports Engine faults.
      }
      const singleHtmlState = (
        globalThis as typeof globalThis & {
          __forgeaxSingleHtml?: {
            witness?: () => {
              ready: boolean;
              resourceHits: number;
              resourceMisses: readonly Readonly<Record<string, unknown>>[];
              externalRequests: readonly Readonly<Record<string, unknown>>[];
            };
          };
        }
      ).__forgeaxSingleHtml;
      return {
        title: document.title,
        canvas:
          canvas instanceof HTMLCanvasElement
            ? { width: canvas.width, height: canvas.height }
            : null,
        domUi: {
          rootChildren: uiRoot?.childElementCount ?? 0,
          openShadowRoots: shadowHosts.length,
          textWitness: shadowHosts
            .map((host) =>
              [...(host.shadowRoot?.children ?? [])]
                .filter((element) => !['STYLE', 'SCRIPT'].includes(element.tagName))
                .map((element) =>
                  element instanceof HTMLElement ? element.innerText : element.textContent,
                )
                .join(' ')
                .replace(/\s+/g, ' ')
                .trim(),
            )
            .filter((text) => text.length > 0)
            .join(' | ')
            .slice(0, 500),
        },
        adapter,
        adapterError,
        engineFrameId:
          Number.isSafeInteger(frameId) && frameId !== undefined && frameId > 0 ? frameId : null,
        captureReady: document.documentElement.dataset.forgeaxCaptureReady ?? null,
        fatalError,
        rendererError: rendererError as BrowserCaptureRuntimeWitness['rendererError'],
        singleHtml: singleHtmlState?.witness?.() ?? null,
        userAgent: navigator.userAgent,
      };
    },
    { probeAdapter },
  );
}

async function writeRunReport(report: BrowserCaptureRunReport): Promise<void> {
  await mkdir(dirname(report.report), { recursive: true });
  await writeFile(report.report, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

interface MutableRequestWitness extends BrowserCaptureRequestWitness {
  status: number | null;
  failed: boolean;
  failure: string | null;
  resourceMiss: boolean;
  timing?: NonNullable<BrowserCaptureRequestWitness['timing']>;
  freshnessMs?: number;
}

function observeRequestTiming(request: Request, record: MutableRequestWitness): void {
  // Timing observation must not change capture success for a missing target or
  // a carrier that cannot report a completed request.
  try {
    if (typeof request.timing !== 'function') return;
    const { startTime, requestStart, responseStart, responseEnd } = request.timing();
    record.timing = { startTime, requestStart, responseStart, responseEnd };
  } catch {}
}

function installFinishedRequestTiming(
  page: Page,
  records: ReadonlyMap<Request, MutableRequestWitness>,
  cleanups: Array<() => void>,
  enabled: boolean,
): void {
  if (!enabled) return;
  const finished = (request: Request) => {
    const record = records.get(request);
    if (record !== undefined) observeRequestTiming(request, record);
  };
  page.on('requestfinished', finished);
  cleanups.push(() => page.off?.('requestfinished', finished));
}

function requestProtocol(url: string): string | undefined {
  try {
    return new URL(url).protocol;
  } catch {
    return undefined;
  }
}

function requestRecord(
  request: Request,
  target: BrowserCaptureTarget,
  candidateUrl: string,
): MutableRequestWitness {
  const url = request.url();
  const protocol = requestProtocol(url);
  const requestDocument = url.split(/[?#]/, 1)[0];
  const candidateDocument = candidateUrl.split(/[?#]/, 1)[0];
  return {
    url: protocol === undefined ? url : publicPageUrl(url),
    resourceType: request.resourceType(),
    status: null,
    failed: false,
    failure: null,
    resourceMiss:
      target.kind === 'single-html' &&
      protocol === 'file:' &&
      requestDocument !== candidateDocument,
  };
}

function pendingRequest(record: BrowserCaptureRequestWitness): boolean {
  return record.status === null && !record.failed;
}

function notableRequest(
  record: BrowserCaptureRequestWitness,
  target: BrowserCaptureTarget,
): boolean {
  const protocol = requestProtocol(record.url);
  return (
    record.failed ||
    record.resourceMiss ||
    pendingRequest(record) ||
    (record.status !== null && record.status >= 400) ||
    (target.kind === 'single-html' && (protocol === 'http:' || protocol === 'https:'))
  );
}

function summarizeRequests(
  records: readonly MutableRequestWitness[],
  target: BrowserCaptureTarget,
): BrowserCaptureRequestReport {
  return {
    total: records.length,
    okRequestCount: records.filter(
      (record) =>
        !record.failed &&
        !record.resourceMiss &&
        record.status !== null &&
        record.status >= 200 &&
        record.status < 400,
    ).length,
    documents: records.filter((record) => record.resourceType === 'document').length,
    http: records.filter((record) => requestProtocol(record.url) === 'http:').length,
    https: records.filter((record) => requestProtocol(record.url) === 'https:').length,
    failed: records.filter((record) => record.failed).length,
    resourceMisses: records.filter((record) => record.resourceMiss).length,
    pending: records.filter(pendingRequest).length,
    notable: records
      .filter((record) => notableRequest(record, target))
      .map((record) => ({ ...record })),
  };
}

/**
 * Strip HTTP 200 request entries from `run.json` by default so reports stay compact
 * (<5 KB); keep failed/4xx/5xx/pending requests in `notable` and full `entries` only
 * when `FORGEAX_WORKSPACE_TIMING=1` opts into per-request timing traces.
 */
function reportedRequests(
  records: readonly MutableRequestWitness[],
  summary: BrowserCaptureRequestReport,
  traceRequests = false,
): BrowserCaptureRequestReport {
  return traceRequests
    ? { ...summary, entries: records.map((record) => ({ ...record })) }
    : summary;
}

function singleHtmlRuntimeClean(
  target: BrowserCaptureTarget,
  runtime: BrowserCaptureRuntimeWitness | null,
  requests: BrowserCaptureRequestReport,
): boolean {
  if (target.kind !== 'single-html') return true;
  const singleHtml = runtime?.singleHtml;
  return (
    singleHtml?.ready === true &&
    singleHtml.resourceMisses.length === 0 &&
    singleHtml.externalRequests.length === 0 &&
    requests.http === 0 &&
    requests.https === 0 &&
    requests.failed === 0 &&
    requests.resourceMisses === 0
  );
}

async function assertSingleHtmlCandidate(path: string): Promise<void> {
  if (!path.toLowerCase().endsWith('.html'))
    fail(
      'browser-capture-target-invalid',
      'single-html target path to end with .html',
      'Pass the exact forgeax project package --format single-html candidate.',
      { path },
    );
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error('target is not a regular file');
  } catch (cause) {
    fail(
      'browser-capture-target-missing',
      'single-html target path to exist',
      'Package the game first, then pass its candidate HTML path.',
      { path, reason: cause instanceof Error ? cause.message : String(cause) },
    );
  }
}

/** The capture target after host-binding admission; a single-html candidate must be a real file. */
async function admitCaptureTarget(
  options: BrowserCaptureOpenOptions,
): Promise<BrowserCaptureTarget> {
  const requestedTarget = options.target ?? { kind: 'project' as const };
  if (
    options.host !== undefined &&
    (requestedTarget.kind !== 'project' || options.serverUrl !== undefined)
  )
    hostBindingError('host binding cannot modify an external server or a prebuilt HTML target');
  if (requestedTarget.kind !== 'single-html') return { kind: 'project' };
  const path = resolve(requestedTarget.path);
  await assertSingleHtmlCandidate(path);
  return { kind: 'single-html', path };
}

// A Pack-backed project can publish its first catalog asynchronously.
// The page cannot recover from the one-shot 503 that precedes that
// publication, so wait for the owner generation before navigation.
async function waitForCaptureCatalog(
  server: ViteDevServer,
  port: number,
  projectId: string,
  timeoutMs: number,
): Promise<void> {
  if (server.httpServer === undefined) return;
  const serverUrl = server.resolvedUrls?.local?.[0] ?? `http://127.0.0.1:${port}/`;
  const failure = await probePackCatalog(firstPackCatalogUrl(serverUrl, projectId), timeoutMs);
  if (failure !== undefined)
    fail(
      'browser-capture-catalog-not-ready',
      'the project Pack catalog to become ready before the browser page loads',
      'Wait for the project producer to finish, repair its diagnostics, and retry the capture.',
      failure,
    );
}

function assertObservedBackend(
  backend: CaptureBackend,
  observed: CaptureBackendObserved,
  runtime: BrowserCaptureRuntimeWitness,
  launchProfile: BrowserLaunchProfile,
  initialAdapterError: BrowserCaptureRuntimeWitness['adapterError'],
): void {
  if (backend !== 'auto' && observed !== backend)
    fail(
      'browser-capture-backend-unavailable',
      `the explicitly requested ${backend} adapter`,
      'Use backend: auto to allow fallback, or repair the requested browser backend.',
      {
        requested: backend,
        actual: observed,
        adapter: runtime.adapter,
        cause: runtime.adapterError,
      },
    );
  if (backend === 'auto' && observed === 'unknown')
    fail(
      'browser-capture-backend-unavailable',
      'the browser to expose either a hardware or software WebGPU adapter',
      'The browser exposed no usable adapter for the requested launch profile; use development for the software fallback or repair the browser environment.',
      {
        requested: backend,
        actual: observed,
        launchProfile,
        initialAdapterError,
        fallbackAdapterError: runtime.adapterError,
      },
    );
}

interface CaptureLaunch {
  readonly browser: Browser;
  readonly page: Page;
  release(): Promise<void>;
  evict?(): Promise<void>;
}

interface RetainedBrowserPool {
  readonly browsers: Map<string, Promise<Browser>>;
  readonly autoBackend: Map<string, CaptureBackend>;
  closed: boolean;
}

async function launchCaptureChromium(launch: LaunchOptions): Promise<Browser> {
  try {
    return await launchChromiumBrowser(launch);
  } catch (cause) {
    if (!needsChromiumPrivilegeDrop()) throw cause;
    fail(
      'browser-sandbox-root',
      'a Chromium child that can open the debug page',
      'Engine could not start Chromium on this Linux root host. Browser, gameplay, and visual checks are unverified.',
      { effectiveUserId: 0, browserStarted: false, reason: String(cause).slice(0, 2048) },
    );
  }
}

async function retainedBrowser(
  launch: LaunchOptions,
  retained: RetainedBrowserPool,
): Promise<{ readonly key: string; readonly browser: Browser }> {
  const key = JSON.stringify([
    launch.headless,
    launch.args,
    launch.executablePath,
    launch.env?.LIBGL_ALWAYS_SOFTWARE,
    launch.env?.DISPLAY,
  ]);
  const existing = await retained.browsers.get(key)?.catch(() => undefined);
  if (existing?.isConnected()) return { key, browser: existing };
  const launching = launchCaptureChromium(launch);
  retained.browsers.set(key, launching);
  launching.catch(() => {
    if (retained.browsers.get(key) === launching) retained.browsers.delete(key);
  });
  return { key, browser: await launching };
}

async function launchCapturePage(
  launch: LaunchOptions,
  nativeWindow: boolean,
  width: number,
  height: number,
  retained?: RetainedBrowserPool,
): Promise<CaptureLaunch> {
  const contextOptions: BrowserContextOptions = {
    ...(nativeWindow
      ? { viewport: null }
      : { viewport: { width, height }, screen: { width, height }, deviceScaleFactor: 1 }),
    colorScheme: 'light',
    locale: 'en-US',
    timezoneId: 'UTC',
  };
  if (retained !== undefined) {
    const { key, browser } = await retainedBrowser(launch, retained);
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage().catch(async (cause: unknown) => {
      await context.close().catch(() => undefined);
      throw cause;
    });
    return {
      browser,
      page,
      release: () => context.close(),
      evict: async () => {
        await context.close().catch(() => undefined);
        const current = await retained.browsers.get(key)?.catch(() => undefined);
        if (current === browser) retained.browsers.delete(key);
        await browser.close().catch(() => undefined);
      },
    };
  }
  const browser = await launchCaptureChromium(launch);
  try {
    const page = await browser.newPage(contextOptions);
    return { browser, page, release: () => browser.close() };
  } catch (cause) {
    await browser.close().catch(() => undefined);
    throw cause;
  }
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '[::1]', '::1']);

/** A network URL whose host is not this machine's loopback; data, blob and file stay local. */
export function isExternalUrl(url: URL): boolean {
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return false;
  const host = url.hostname.toLowerCase();
  return !(
    LOOPBACK_HOSTS.has(host) ||
    host.endsWith('.localhost') ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

async function blockExternalRequests(
  page: Page,
  report: ((url: string) => void) | undefined,
): Promise<readonly (() => void)[]> {
  if (report === undefined) return [];
  const context = page.context();
  const block = (route: Route) => {
    report(route.request().url());
    route.abort('blockedbyclient').catch(() => undefined);
  };
  const onSocket = (socket: WebSocket) => {
    if (isExternalUrl(new URL(socket.url()))) report(socket.url());
  };
  await context.route(isExternalUrl, block);
  page.on('websocket', onSocket);
  return [
    () => void context.unroute(isExternalUrl, block).catch(() => undefined),
    () => page.off?.('websocket', onSocket),
  ];
}

async function awaitRequiredUi(
  realm: Page | Frame,
  readinessDeadline: number,
  requireUi: boolean,
): Promise<void> {
  if (!requireUi) return;
  await realm
    .waitForFunction(
      () =>
        document.querySelector('#forgeax-fatal')?.checkVisibility() === true ||
        (document.querySelector('#game-ui')?.childElementCount ?? 0) > 0,
      undefined,
      { timeout: Math.max(1, Math.min(REQUIRED_UI_GRACE_MS, readinessDeadline - Date.now())) },
    )
    .catch((error: unknown) => {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
    });
}

/** Attribute diagnostics to the borrowed execution document before the owner records them. */
export function observeBrowserErrors(
  { ownerPage, realm, kind }: BrowserExecutionTarget,
  onConsole: (message: ConsoleMessage) => void,
  onPageError: (error: Error) => void,
  includeWarnings = false,
): () => void {
  const consoleListener = (message: ConsoleMessage) => {
    if (message.type() !== 'error' && (!includeWarnings || message.type() !== 'warning')) return;
    if (kind === 'frame') {
      const location = message.location().url;
      const targetUrl = typeof realm.url === 'function' ? realm.url() : '';
      if (location !== '' && targetUrl !== '' && location !== targetUrl) return;
    }
    onConsole(message);
  };
  ownerPage.on('console', consoleListener);
  if (kind === 'page') ownerPage.on('pageerror', onPageError);
  return () => {
    ownerPage.off?.('console', consoleListener);
    if (kind === 'page') ownerPage.off?.('pageerror', onPageError);
  };
}

interface CaptureObserverState {
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  readonly inputWarnings: string[];
  readonly shaderLatch: ShaderErrorLatch;
  readonly requestRecords: MutableRequestWitness[];
  readonly requestByObject: Map<Request, MutableRequestWitness>;
  readonly traceRequests: boolean;
  readonly cleanups: Array<() => void>;
}

function recordRuntimeShaderErrors(
  latch: ShaderErrorLatch,
  runtime: BrowserCaptureRuntimeWitness | null | undefined,
): void {
  if (runtime == null) return;
  const rendererError = runtime.rendererError;
  if (rendererError != null) {
    if (rendererError.firstError != null) {
      latch.record({
        source: 'renderer',
        code: rendererError.firstError.code,
        message: rendererError.firstError.message,
        frame: rendererError.firstError.frame,
      });
    }
    latch.record({
      source: 'renderer',
      code: rendererError.code,
      message: rendererError.message,
      frame: rendererError.frame,
    });
  }
  if (runtime.fatalError != null) {
    latch.record({
      source: 'fatal',
      message: runtime.fatalError,
    });
  }
}

async function attachCapturePageObservers(
  activeExecution: BrowserExecutionTarget,
  target: BrowserCaptureTarget,
  captureHref: string,
  state: CaptureObserverState,
  onExternalRequest?: (url: string) => void,
): Promise<void> {
  const activePage = activeExecution.ownerPage;
  const targetFrame = activeExecution.kind === 'frame' ? activeExecution.realm : undefined;
  const pushDiag = (text: string, targetList: string[]) => {
    (isRecoverablePointerLockDiagnostic(text) ? state.inputWarnings : targetList).push(text);
  };
  const onRequest = (request: Request) => {
    if (targetFrame !== undefined && request.frame() !== targetFrame) return;
    const record = requestRecord(request, target, captureHref);
    if (state.traceRequests) observeRequestTiming(request, record);
    state.requestRecords.push(record);
    state.requestByObject.set(request, record);
  };
  const onResponse = (response: Response) => {
    if (targetFrame !== undefined && response.frame() !== targetFrame) return;
    const request = response.request();
    const record = state.requestByObject.get(request);
    if (record === undefined) return;
    record.status = response.status();
    if (record.status >= 400) record.resourceMiss = true;
    if (!state.traceRequests) return;
    observeRequestTiming(request, record);
    const value =
      typeof response.headers === 'function' ? response.headers()['server-timing'] : undefined;
    const durations = [...(value ?? '').matchAll(/(?:^|,)\s*forgeax-freshness;dur=([\d.]+)/g)]
      .map((match) => Number(match[1]))
      .filter(Number.isFinite);
    if (durations.length > 0)
      record.freshnessMs = durations.reduce((total, duration) => total + duration, 0);
  };
  const onRequestFailed = (request: Request) => {
    if (targetFrame !== undefined && request.frame() !== targetFrame) return;
    const record = state.requestByObject.get(request);
    if (record === undefined) return;
    record.failed = true;
    record.failure = request.failure()?.errorText ?? 'request failed';
    record.resourceMiss = true;
    if (state.traceRequests) observeRequestTiming(request, record);
  };
  state.cleanups.push(
    ...(await blockExternalRequests(activePage, onExternalRequest)),
    observeBrowserErrors(
      activeExecution,
      (message) => {
        const text = message.text();
        state.shaderLatch.record({ source: 'console', message: text });
        if (message.type() === 'error') pushDiag(text, state.consoleErrors);
      },
      (error) => {
        const text = String(error);
        state.shaderLatch.record({ source: 'pageerror', message: text });
        pushDiag(text, state.pageErrors);
      },
      true,
    ),
  );
  activePage.on('request', onRequest);
  activePage.on('response', onResponse);
  activePage.on('requestfailed', onRequestFailed);
  installFinishedRequestTiming(
    activePage,
    state.requestByObject,
    state.cleanups,
    state.traceRequests,
  );
  state.cleanups.push(
    () => activePage.off?.('request', onRequest),
    () => activePage.off?.('response', onResponse),
    () => activePage.off?.('requestfailed', onRequestFailed),
  );
}

async function navigateAndAwaitReady(
  activeRealm: Page | Frame,
  captureHref: string,
  startupTimeoutMs: number,
  requireUi: boolean,
): Promise<BrowserCaptureRuntimeWitness> {
  await traceDevStartup('browser-navigation', () =>
    activeRealm.goto(captureHref, { waitUntil: 'domcontentloaded', timeout: startupTimeoutMs }),
  );
  const readinessDeadline = Date.now() + startupTimeoutMs;
  while (true) {
    await traceDevStartup('browser-canvas-ready', () =>
      activeRealm.waitForFunction(observeBrowserStartup, 'canvas' as const, {
        timeout: Math.max(1, readinessDeadline - Date.now()),
      }),
    );
    await awaitRequiredUi(activeRealm, readinessDeadline, requireUi);
    try {
      return await traceDevStartup('browser-runtime-witness', () => runtimeWitness(activeRealm));
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.includes('Execution context was destroyed') ||
        Date.now() >= readinessDeadline
      )
        throw error;
    }
  }
}

function createCaptureBudget(
  timeoutMs: number,
  expectedReady: string | undefined,
  reportPath: string,
  diagnosticOutput: string,
  isImageSaved: () => boolean,
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_BROWSER_CAPTURE_TIMEOUT_MS)
    fail(
      'browser-capture-timeout-invalid',
      `timeoutMs within (0, ${MAX_BROWSER_CAPTURE_TIMEOUT_MS}]`,
      'Pass a finite positive capture budget.',
    );
  const deadline = Date.now() + timeoutMs;
  const withinBudget = async <T>(
    condition: string,
    operation: (remaining: number) => Promise<T>,
  ): Promise<T> => {
    const remaining = deadline - Date.now();
    const timeout = () =>
      new BrowserCaptureError(
        'browser-capture-timeout',
        condition,
        `Capture timed out waiting for ${condition}; inspect the run report.`,
        {
          condition,
          checkpoint: expectedReady ?? null,
          timeoutMs,
          report: reportPath,
          ...(isImageSaved() ? { output: diagnosticOutput } : {}),
        },
      );
    if (remaining <= 0) throw timeout();
    try {
      return await beforeDeadline(operation(remaining), remaining, () => {
        throw timeout();
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') throw timeout();
      throw error;
    }
  };
  return { deadline, withinBudget };
}

function evaluateCaptureOutcome(args: {
  readonly observe: boolean;
  readonly pixels: CapturePixelWitness;
  readonly runtime: BrowserCaptureRuntimeWitness;
  readonly backend: CaptureBackend;
  readonly captureBackend: ReturnType<typeof classifyCaptureAdapter>;
  readonly observers: CaptureObserverState;
  readonly target: BrowserCaptureTarget;
  readonly expectedReady: string | undefined;
  readonly requireUi: boolean;
}): { readonly okWithoutUi: boolean; readonly ok: boolean } {
  const { observe, pixels, runtime, backend, captureBackend, observers, target, expectedReady } =
    args;
  const requestSummary = summarizeRequests(observers.requestRecords, target);
  recordRuntimeShaderErrors(observers.shaderLatch, runtime);
  const shaderError = observers.shaderLatch.read();
  const okWithoutUi =
    runtime.canvas !== null &&
    (observe || captureRenderFailure({ pixels, runtime }) === undefined) &&
    (observe || shaderError === null) &&
    (backend === 'auto' || captureBackend === backend) &&
    runtime.engineFrameId !== null &&
    runtime.fatalError === null &&
    (observe || (observers.consoleErrors.length === 0 && observers.pageErrors.length === 0)) &&
    singleHtmlRuntimeClean(target, runtime, requestSummary) &&
    (expectedReady === undefined || runtime.captureReady === expectedReady);
  return { okWithoutUi, ok: okWithoutUi && (!args.requireUi || runtime.domUi.rootChildren > 0) };
}

async function inspectStartupCoverState(activeRealm: Page | Frame) {
  return activeRealm
    .evaluate(() => {
      const startup = (
        globalThis as typeof globalThis & {
          __forgeaxStartup?: { readonly inspect?: () => unknown };
        }
      ).__forgeaxStartup?.inspect?.();
      const canvas = document.querySelector('canvas') as
        | (HTMLCanvasElement & { readonly forgeaxFrameProgress?: unknown })
        | null;
      const cover = document.querySelector('#forgeax-loading') as HTMLElement | null;
      return {
        startup: startup ?? null,
        frameProgress: canvas?.forgeaxFrameProgress ?? null,
        coverDisplay: cover?.style.display ?? null,
        coverFading: cover?.getAttribute('data-fading') ?? null,
      };
    })
    .catch(() => undefined);
}

async function enrichCoverTimeout(
  activeRealm: Page | Frame,
  error: unknown,
  onTimeout?: () => Promise<string | undefined>,
): Promise<never> {
  if (error instanceof BrowserCaptureError && error.code === 'browser-capture-timeout') {
    const savedOutput = await onTimeout?.();
    const coverState = await inspectStartupCoverState(activeRealm);
    if (savedOutput !== undefined || coverState !== undefined) {
      throw new BrowserCaptureError(error.code, error.expected, error.hint, {
        ...error.detail,
        ...(savedOutput === undefined ? {} : { output: savedOutput }),
        ...(coverState === undefined ? {} : { coverState }),
      });
    }
  }
  throw error;
}

async function awaitStartupCoverOrFailure(
  activeRealm: Page | Frame,
  withinBudget: <T>(condition: string, operation: (remaining: number) => Promise<T>) => Promise<T>,
  onTimeout?: () => Promise<string | undefined>,
): Promise<void> {
  try {
    await withinBudget('the startup cover to leave', (remaining) =>
      activeRealm.waitForFunction(
        () => {
          const startup = (
            globalThis as typeof globalThis & {
              __forgeaxStartup?: { readonly inspect?: () => { readonly phase?: string } };
            }
          ).__forgeaxStartup?.inspect?.();
          if (startup?.phase === 'failed') return true;
          const fatal = document.querySelector('#forgeax-fatal');
          if (fatal instanceof HTMLElement && fatal.checkVisibility()) return true;
          const loading = document.querySelector('#forgeax-loading');
          if (!(loading instanceof HTMLElement)) return true;
          return !loading.checkVisibility();
        },
        undefined,
        { timeout: remaining },
      ),
    );
  } catch (error) {
    await enrichCoverTimeout(activeRealm, error, onTimeout);
  }
}

async function awaitStartupCoverHidden(
  activeRealm: Page | Frame,
  withinBudget: <T>(condition: string, operation: (remaining: number) => Promise<T>) => Promise<T>,
): Promise<void> {
  try {
    await withinBudget('the startup cover to leave', (remaining) =>
      activeRealm.locator('#forgeax-loading').waitFor({ state: 'hidden', timeout: remaining }),
    );
  } catch (error) {
    await enrichCoverTimeout(activeRealm, error);
  }
}

function isTerminalCapture(
  pixels: CapturePixelWitness,
  runtime: BrowserCaptureRuntimeWitness,
): boolean {
  return (
    runtime.fatalError !== null ||
    captureRenderFailure({ pixels, runtime })?.reason === 'renderer-error'
  );
}

async function executeCaptureCheckpoint(args: {
  readonly cfg: CaptureSessionConfig;
  readonly surface: BrowserExecutionTarget;
  readonly options: BrowserCaptureOpenOptions;
  readonly report: BrowserCaptureRunReport;
  readonly captures: BrowserCaptureRecord[];
  readonly observers: CaptureObserverState;
  readonly updateReport: () => Promise<void>;
  readonly setLatestRuntime: (runtime: BrowserCaptureRuntimeWitness) => void;
  readonly checkpoint: string | undefined;
  readonly captureOptions: BrowserCaptureCheckpointOptions;
}): Promise<BrowserCaptureRecord> {
  const {
    cfg: { facts, outputDirectory, reportPath, width, height, backend, target },
    surface,
    options,
    report,
    captures,
    observers,
    updateReport,
    setLatestRuntime,
    checkpoint,
    captureOptions,
  } = args;
  const projectRoot = facts.root;
  const activeRealm = surface.realm;
  const index = captures.length + 1;
  const output = resolve(
    projectRoot,
    captureOptions.output ??
      resolve(
        outputDirectory,
        `${String(index).padStart(3, '0')}-${checkpointSlug(checkpoint)}.png`,
      ),
  );
  const diagnosticOutput = failureCaptureOutput(projectRoot, output);
  let imageSaved = false;
  const expectedReady = checkpoint ?? (options.deterministic === true ? 'true' : undefined);
  const observe = captureOptions.purpose === 'observe';
  const { deadline, withinBudget } = createCaptureBudget(
    captureOptions.timeoutMs ?? MAX_BROWSER_CAPTURE_TIMEOUT_MS,
    expectedReady,
    reportPath,
    diagnosticOutput,
    () => imageSaved,
  );
  await withinBudget('a submitted frame', (remaining) =>
    activeRealm.waitForFunction(
      observeBrowserStartup,
      { afterFrameId: captureOptions.afterFrameId ?? 0 },
      { timeout: remaining },
    ),
  );
  if (expectedReady !== undefined)
    await withinBudget('the requested checkpoint', (remaining) =>
      activeRealm.waitForFunction(
        observeBrowserStartup,
        { checkpoint: expectedReady },
        { timeout: remaining },
      ),
    );
  const readFrame = async () => ({
    ...(await withinBudget('a canvas witness', () =>
      screenshotCanvasWitness(surface, deadline, { width, height }),
    )),
    runtime: await withinBudget('runtime diagnostics', () => runtimeWitness(activeRealm, false)),
  });
  const saveDiagnosticPng = async (pngBytes: Uint8Array) => {
    await mkdir(dirname(diagnosticOutput), { recursive: true });
    await writeFile(diagnosticOutput, pngBytes);
    imageSaved = true;
    await updateReport();
  };
  if (!observe) {
    await awaitStartupCoverOrFailure(activeRealm, withinBudget, async () => {
      if (imageSaved) return diagnosticOutput;
      const fallback = await screenshotCanvasWitness(surface, Date.now() + 5_000, {
        width,
        height,
      }).catch(() => undefined);
      if (fallback === undefined) return undefined;
      await saveDiagnosticPng(fallback.png).catch(() => undefined);
      return imageSaved ? diagnosticOutput : undefined;
    });
  }
  let captured = await readFrame();
  await saveDiagnosticPng(captured.png);
  const waitForRendered = async () => {
    while (
      !observe &&
      !captured.pixels.rendered &&
      !isTerminalCapture(captured.pixels, captured.runtime) &&
      Date.now() < deadline
    ) {
      try {
        await withinBudget('non-flat canvas pixels', (remaining) =>
          activeRealm.waitForTimeout(Math.min(500, remaining)),
        );
        captured = await readFrame();
      } catch (error) {
        if (error instanceof BrowserCaptureError && error.code === 'browser-capture-timeout') break;
        throw error;
      }
    }
  };
  await waitForRendered();
  const waitMs = captureOptions.waitMs ?? 0;
  if (waitMs > 0 && !isTerminalCapture(captured.pixels, captured.runtime)) {
    await withinBudget('the requested delay', () => activeRealm.waitForTimeout(waitMs));
    captured = await readFrame();
    await waitForRendered();
  }
  let { png, runtime, pixels } = captured;
  const terminal = isTerminalCapture(pixels, runtime);
  const captureFinal = async () => {
    if (!observe && !terminal) await awaitStartupCoverHidden(activeRealm, withinBudget);
    png = await withinBudget('a compositor screenshot', () =>
      captureBrowserExecutionSurface(surface, deadline, { width, height }),
    );
    if (pixels.rendered) {
      const after = await withinBudget('a canvas witness', () =>
        screenshotCanvasWitness(surface, deadline, { width, height }),
      );
      if (!after.pixels.rendered) pixels = after.pixels;
    }
    runtime = await withinBudget('runtime diagnostics', () => runtimeWitness(activeRealm));
  };
  if (observe || pixels.rendered || terminal) await captureFinal();
  setLatestRuntime(runtime);
  const captureBackend = classifyCaptureAdapter(runtime.adapter);
  if (captureBackend !== 'unknown') Object.assign(report, { backend: captureBackend });
  const { okWithoutUi, ok } = evaluateCaptureOutcome({
    observe,
    pixels,
    runtime,
    backend,
    captureBackend,
    observers,
    target,
    expectedReady,
    requireUi: captureOptions.requireUi ?? options.requireUi ?? false,
  });
  const record: BrowserCaptureRecord = {
    index,
    checkpoint: checkpoint ?? null,
    ok,
    output: await publishCaptureImage(output, diagnosticOutput, png, ok),
    digest: `sha256:${sha256(png)}`,
    pixels,
    runtime,
  };
  captures.push(record);
  await updateReport();
  if (!ok) rejectCapture(record, reportPath, okWithoutUi, observers.shaderLatch.read());
  return record;
}

async function resolveCaptureSessionConfig(root: string, options: BrowserCaptureOpenOptions) {
  const backend: CaptureBackend = options.backend ?? 'auto';
  const launchProfile = options.launchProfile ?? 'development';
  const target = await admitCaptureTarget(options);
  const facts = await readProjectFacts(root);
  if (!facts.ok) fail(facts.error.code, facts.error.expected, facts.error.hint, facts.error.detail);
  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const startupTimeoutMs = options.startupTimeoutMs ?? 120_000;
  const browserPath = await resolveBrowserExecutable(options.browser);
  if (options.browser !== undefined && browserPath === undefined)
    fail(
      'browser-capture-browser-missing',
      `a runnable browser at ${options.browser}`,
      'Install Chrome/Chromium, pass --browser with an executable path, or set FORGEAX_BROWSER_EXECUTABLE.',
      { browser: options.browser },
    );
  const id =
    options.runId ??
    `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const outputDirectory = resolve(
    facts.value.root,
    options.outputDir ?? `artifacts/playthrough/${id}`,
  );
  const reportPath = resolve(
    facts.value.root,
    options.report ?? resolve(outputDirectory, 'run.json'),
  );
  const headless =
    options.headless ??
    (unattendedRootBrowser() ||
      (process.platform !== 'linux' && process.env.DISPLAY === undefined));
  const nativeWindow =
    !headless &&
    launchProfile === 'development' &&
    options.width === undefined &&
    options.height === undefined;
  return {
    backend,
    launchProfile,
    target,
    facts: facts.value,
    width,
    height,
    startupTimeoutMs,
    browserPath,
    id,
    outputDirectory,
    reportPath,
    headless,
    nativeWindow,
    borrowsCarrier: options.carrier !== undefined && options.headless === false,
  };
}

type CaptureSessionConfig = Awaited<ReturnType<typeof resolveCaptureSessionConfig>>;

function createInitialCaptureReport(args: {
  readonly cfg: CaptureSessionConfig;
  readonly publicUrl: string;
  readonly carrierAttachment: BrowserCarrierAttachment | undefined;
  readonly carrierFallbackReason: string | undefined;
  readonly observed: ReturnType<typeof classifyCaptureAdapter>;
  readonly initialAdapterError: string | null;
  readonly deterministic: boolean;
  readonly nativeViewport:
    | { readonly width: number; readonly height: number; readonly deviceScaleFactor: number }
    | undefined;
  readonly browser: Browser | undefined;
  readonly display: VirtualDisplay | undefined;
  readonly icd: string | undefined;
  readonly captures: BrowserCaptureRecord[];
  readonly observers: CaptureObserverState;
  readonly runtime: BrowserCaptureRuntimeWitness;
}): BrowserCaptureRunReport {
  const {
    cfg: { id, facts, target, launchProfile, reportPath, backend, width, height, browserPath },
    publicUrl,
    carrierAttachment,
    carrierFallbackReason,
    observed,
    initialAdapterError,
    deterministic,
    nativeViewport,
    browser,
    display,
    icd,
    captures,
    observers,
    runtime,
  } = args;
  const latchedShaderError = observers.shaderLatch.read();
  return {
    schemaVersion: '3.0.0',
    runId: id,
    ok: false,
    mode: 'browser-compositor',
    root: facts.root,
    url: publicUrl,
    target,
    carrier: carrierAttachment === undefined ? 'private-browser' : 'borrowed',
    ...(carrierAttachment === undefined ? {} : { carrierTarget: carrierAttachment.target }),
    ...(carrierFallbackReason === undefined ? {} : { carrierFallbackReason }),
    launchProfile,
    report: reportPath,
    backendRequested: backend,
    backend: observed,
    ...(backend === 'auto' && observed === 'software'
      ? { fallbackReason: initialAdapterError ?? 'The browser selected a software adapter.' }
      : {}),
    deterministicRequested: deterministic,
    viewport: {
      width: nativeViewport?.width ?? width,
      height: nativeViewport?.height ?? height,
      deviceScaleFactor: nativeViewport?.deviceScaleFactor ?? 1,
      colorProfile: 'srgb',
      colorScheme: 'light',
      locale: 'en-US',
      timezone: 'UTC',
    },
    browser: {
      version: browser?.version() ?? 'borrowed-carrier',
      executable:
        carrierAttachment === undefined ? (browserPath ?? 'borrowed-carrier') : 'borrowed-carrier',
    },
    display: display?.value ?? null,
    lavapipeIcd: icd ?? null,
    captures,
    requests: reportedRequests(
      observers.requestRecords,
      summarizeRequests(observers.requestRecords, target),
      observers.traceRequests,
    ),
    singleHtml: runtime.singleHtml,
    consoleErrors: observers.consoleErrors,
    pageErrors: observers.pageErrors,
    ...(latchedShaderError === null ? {} : { shaderError: latchedShaderError }),
    inputWarnings: observers.inputWarnings,
    boundary:
      'Browser-compositor capture is visual iteration evidence, not physical-GPU performance, HDR-display output, or release acceptance.',
  };
}

function maybeOpenProjectViteServer(
  cfg: CaptureSessionConfig,
  options: BrowserCaptureOpenOptions,
  port: number | undefined,
): Promise<ProjectViteServerHandle | undefined> {
  if (cfg.target.kind !== 'project' || options.serverUrl !== undefined)
    return Promise.resolve(undefined);
  if (port === undefined) throw new Error('project capture did not reserve a port');
  return openProjectViteServer(createViteConfig, cfg.facts, {
    port,
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.generatedRoot === undefined ? {} : { generatedRoot: options.generatedRoot }),
    ...(options.viteCacheDir === undefined ? {} : { viteCacheDir: options.viteCacheDir }),
    afterListen: (server, port) =>
      waitForCaptureCatalog(server, port, cfg.facts.id, cfg.startupTimeoutMs),
  });
}

const GPU_PROBE_CACHE_SCHEMA_VERSION = 1 as const;
const GPU_PROBE_CACHE_RELATIVE_PATH = '.forgeax/cache/gpu-probe.json';

interface GpuProbeCacheDocument {
  readonly schemaVersion: typeof GPU_PROBE_CACHE_SCHEMA_VERSION;
  readonly entries: Record<string, 'hardware' | 'software'>;
}

async function gpuProbeDiskKey(
  headless: boolean,
  launchProfile: BrowserLaunchProfile,
  nativeWindow: boolean,
  browserPath: string | undefined,
): Promise<string> {
  let mtimeMs = 0;
  let size = 0;
  if (browserPath !== undefined) {
    try {
      const info = await stat(browserPath);
      mtimeMs = info.mtimeMs;
      size = info.size;
    } catch {
      // Ignore missing executable stat; key still scopes by path + OS/arch.
    }
  }
  return JSON.stringify([
    process.platform,
    process.arch,
    headless,
    launchProfile,
    nativeWindow,
    browserPath ?? '',
    mtimeMs,
    size,
  ]);
}

async function readDiskGpuProbe(
  projectRoot: string,
  key: string,
): Promise<'hardware' | 'software' | undefined> {
  try {
    const raw = await readFile(resolve(projectRoot, GPU_PROBE_CACHE_RELATIVE_PATH), 'utf8');
    const parsed = JSON.parse(raw) as Partial<GpuProbeCacheDocument> | null;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== GPU_PROBE_CACHE_SCHEMA_VERSION ||
      parsed.entries === null ||
      typeof parsed.entries !== 'object'
    )
      return undefined;
    const value = parsed.entries[key];
    return value === 'hardware' || value === 'software' ? value : undefined;
  } catch {
    return undefined;
  }
}

async function writeDiskGpuProbe(
  projectRoot: string,
  key: string,
  observed: 'hardware' | 'software',
): Promise<void> {
  const path = resolve(projectRoot, GPU_PROBE_CACHE_RELATIVE_PATH);
  try {
    let entries: Record<string, 'hardware' | 'software'> = {};
    try {
      const existing = JSON.parse(await readFile(path, 'utf8')) as Partial<GpuProbeCacheDocument>;
      if (
        existing?.schemaVersion === GPU_PROBE_CACHE_SCHEMA_VERSION &&
        existing.entries !== null &&
        typeof existing.entries === 'object'
      ) {
        entries = { ...existing.entries };
      }
    } catch {
      // Create a fresh probe cache document.
    }
    if (entries[key] === observed) return;
    entries[key] = observed;
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(
      path,
      `${JSON.stringify({ schemaVersion: GPU_PROBE_CACHE_SCHEMA_VERSION, entries }, null, 2)}\n`,
    );
  } catch {
    // Read-only project roots must never fail browser capture.
  }
}

function resetCaptureObservers(observers: CaptureObserverState): void {
  observers.consoleErrors.length =
    observers.pageErrors.length =
    observers.inputWarnings.length =
    observers.requestRecords.length =
      0;
  observers.shaderLatch.reset();
  observers.requestByObject.clear();
}

function resolveCaptureUrl(
  target: BrowserCaptureTarget,
  serverUrl: string | undefined,
  viteUrl: string | undefined,
  port: number | undefined,
  deterministic: boolean,
): URL {
  const captureUrl =
    target.kind === 'single-html'
      ? new URL(pathToFileURL(target.path).href)
      : new URL(serverUrl ?? viteUrl ?? `http://127.0.0.1:${port ?? 0}/`);
  if (deterministic) captureUrl.searchParams.set('forgeaxCapture', '1');
  return captureUrl;
}

async function resolveInitialCaptureBackend(
  cfg: CaptureSessionConfig,
  retained: RetainedBrowserPool | undefined,
): Promise<{
  readonly autoBackendKey: string;
  readonly diskProbeKey: string | undefined;
  readonly initialLaunchBackend: CaptureBackend;
}> {
  const { backend, headless, launchProfile, nativeWindow, browserPath, borrowsCarrier } = cfg;
  const autoBackendKey = JSON.stringify([headless, launchProfile, nativeWindow, browserPath ?? '']);
  const diskProbeKey =
    backend === 'auto' && !borrowsCarrier
      ? await gpuProbeDiskKey(headless, launchProfile, nativeWindow, browserPath)
      : undefined;
  let cachedAutoBackend =
    backend === 'auto' ? retained?.autoBackend.get(autoBackendKey) : undefined;
  if (cachedAutoBackend === undefined && diskProbeKey !== undefined) {
    const diskObserved = await readDiskGpuProbe(cfg.facts.root, diskProbeKey);
    if (diskObserved === 'software') {
      cachedAutoBackend = 'software';
      retained?.autoBackend.set(autoBackendKey, 'software');
    }
  }
  const initialLaunchBackend: CaptureBackend =
    backend === 'software' || cachedAutoBackend === 'software' ? 'software' : 'hardware';
  return { autoBackendKey, diskProbeKey, initialLaunchBackend };
}

function shouldFallbackAutoToSoftware(
  backend: CaptureBackend,
  initialLaunchBackend: CaptureBackend,
  observed: ReturnType<typeof classifyCaptureAdapter>,
  carrierAttachment: BrowserCarrierAttachment | undefined,
): boolean {
  return (
    backend === 'auto' &&
    initialLaunchBackend === 'hardware' &&
    observed !== 'hardware' &&
    carrierAttachment === undefined
  );
}

function maybeRecordAutoGpuProbe(
  projectRoot: string,
  backend: CaptureBackend,
  diskProbeKey: string | undefined,
  carrierAttachment: BrowserCarrierAttachment | undefined,
  observed: ReturnType<typeof classifyCaptureAdapter>,
): void {
  if (
    backend === 'auto' &&
    diskProbeKey !== undefined &&
    carrierAttachment === undefined &&
    (observed === 'hardware' || observed === 'software')
  ) {
    void writeDiskGpuProbe(projectRoot, diskProbeKey, observed);
  }
}

async function readOptionalNativeViewport(
  page: Page,
  nativeWindow: boolean,
): Promise<
  | { readonly width: number; readonly height: number; readonly deviceScaleFactor: number }
  | undefined
> {
  if (!nativeWindow) return undefined;
  return page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    deviceScaleFactor: window.devicePixelRatio,
  }));
}

function createCaptureObserverState(): CaptureObserverState {
  return {
    consoleErrors: [],
    pageErrors: [],
    inputWarnings: [],
    shaderLatch: new ShaderErrorLatch(),
    requestRecords: [],
    requestByObject: new Map(),
    traceRequests: process.env.FORGEAX_WORKSPACE_TIMING === '1',
    cleanups: [],
  };
}

async function openBrowserCaptureSession(
  root: string,
  options: BrowserCaptureOpenOptions,
  retained?: RetainedBrowserPool,
): Promise<BrowserCaptureSession> {
  const cfg = await resolveCaptureSessionConfig(root, options);
  const {
    backend,
    launchProfile,
    target,
    width,
    height,
    startupTimeoutMs,
    browserPath,
    reportPath,
    headless,
    nativeWindow,
    borrowsCarrier,
  } = cfg;
  const port = target.kind === 'project' ? await materializeViteDevPort(options.port) : undefined;
  let viteHandle: ProjectViteServerHandle | undefined;
  let browser: Browser | undefined;
  let releaseBrowser: (() => Promise<void>) | undefined;
  let evictBrowser: (() => Promise<void>) | undefined;
  let page: Page | undefined;
  let carrierAttachment: BrowserCarrierAttachment | undefined;
  let carrierFallbackReason: string | undefined;
  let display: VirtualDisplay | undefined;
  let earlyLaunch: Promise<CaptureLaunch> | undefined;
  const observers = createCaptureObserverState();
  const removePageListeners = () => {
    for (const cleanup of observers.cleanups.splice(0)) cleanup();
  };
  try {
    const ensureDisplay = async () =>
      (display ??= headless ? { async close() {} } : await startVirtualDisplay(width, height));
    if (!borrowsCarrier) await ensureDisplay();
    const launch = async (launchBackend: CaptureBackend) => {
      const activeDisplay = await ensureDisplay();
      return launchCapturePage(
        {
          headless,
          env: chromiumEnvironment(launchBackend === 'software', activeDisplay.value),
          args: browserLaunchArgs(launchBackend, launchProfile, nativeWindow),
          ...(browserPath === undefined ? {} : { executablePath: browserPath }),
        },
        nativeWindow,
        width,
        height,
        retained,
      );
    };
    const { autoBackendKey, diskProbeKey, initialLaunchBackend } =
      await resolveInitialCaptureBackend(cfg, retained);
    if (!borrowsCarrier) {
      earlyLaunch = launch(initialLaunchBackend);
      earlyLaunch.catch(() => undefined);
      if (needsChromiumPrivilegeDrop()) await earlyLaunch;
    }
    viteHandle = await maybeOpenProjectViteServer(cfg, options, port);
    const icd = await lavapipeIcd();
    const captureUrl = resolveCaptureUrl(
      target,
      options.serverUrl,
      viteHandle?.url,
      port,
      options.deterministic === true,
    );
    const openPage = async (
      launchBackend: CaptureBackend,
    ): Promise<BrowserCaptureRuntimeWitness> => {
      if (borrowsCarrier && carrierAttachment === undefined) {
        const acquired = await acquireRequiredBrowserCarrier(
          options,
          {
            headless: false,
            gpu: backend === 'software' ? 'software' : backend === 'hardware' ? 'hardware' : 'auto',
            width,
            height,
            url: captureUrl.href,
          },
          {
            releaseReason: 'engine-attach-failed',
            onMissingIdentity: () =>
              fail(
                'browser-capture-carrier-input-invalid',
                'carrierRun and carrierGeneration for a borrowed headed page',
                'Pass the persistent Engine service/run identity and generation with the carrier adapter.',
              ),
          },
        );
        carrierAttachment = acquired.attachment;
        carrierFallbackReason = acquired.fallbackReason;
        if (carrierAttachment !== undefined) page = carrierAttachment.page;
      }
      if (page === undefined) {
        const launching = earlyLaunch ?? launch(launchBackend);
        earlyLaunch = undefined;
        ({
          browser,
          page,
          release: releaseBrowser,
          evict: evictBrowser,
        } = await traceDevStartup('browser-launch-wait', () => launching));
      }
      if (page === undefined) throw new Error('browser carrier did not provide a page');
      const activeExecution = executionTargetFor(page, carrierAttachment);
      await attachCapturePageObservers(
        activeExecution,
        target,
        captureUrl.href,
        observers,
        options.onExternalRequest,
      );
      return navigateAndAwaitReady(
        activeExecution.realm,
        captureUrl.href,
        startupTimeoutMs,
        options.requireUi === true,
      );
    };

    let runtime = await openPage(initialLaunchBackend);
    let observed = classifyCaptureAdapter(runtime.adapter);
    const initialAdapterError = runtime.adapterError;
    if (shouldFallbackAutoToSoftware(backend, initialLaunchBackend, observed, carrierAttachment)) {
      removePageListeners();
      // Evict the unusable hardware browser instead of keeping two Chromium processes resident,
      // and remember the software fallback so subsequent live reloads skip the hardware probe.
      await (evictBrowser?.() ?? releaseBrowser?.());
      browser = releaseBrowser = evictBrowser = page = undefined;
      retained?.autoBackend.set(autoBackendKey, 'software');
      if (diskProbeKey !== undefined)
        void writeDiskGpuProbe(cfg.facts.root, diskProbeKey, 'software');
      resetCaptureObservers(observers);
      runtime = await openPage('software');
      observed = classifyCaptureAdapter(runtime.adapter);
    } else {
      maybeRecordAutoGpuProbe(cfg.facts.root, backend, diskProbeKey, carrierAttachment, observed);
    }
    assertObservedBackend(backend, observed, runtime, launchProfile, initialAdapterError);
    if (page === undefined || (browser === undefined && carrierAttachment === undefined))
      fail(
        'browser-capture-browser-unavailable',
        'the browser capture session to open',
        'Inspect the browser launch diagnostic and retry with --browser or --headless.',
      );
    const activePage = page;
    let currentPublicUrl = publicPageUrl(captureUrl.href);
    let currentOutputDirectory = cfg.outputDirectory;
    let currentReportPath = reportPath;
    const execution = carrierAttachment?.execution;
    const surface = executionTargetFor(activePage, carrierAttachment);
    const nativeViewport = await readOptionalNativeViewport(activePage, nativeWindow);
    const captures: BrowserCaptureRecord[] = [];
    let latestRuntime: BrowserCaptureRuntimeWitness | null = runtime;
    let closed = false;
    recordRuntimeShaderErrors(observers.shaderLatch, runtime);
    const report = createInitialCaptureReport({
      cfg,
      publicUrl: currentPublicUrl,
      carrierAttachment,
      carrierFallbackReason,
      observed,
      initialAdapterError,
      deterministic: options.deterministic === true,
      nativeViewport,
      browser,
      display,
      icd,
      captures,
      observers,
      runtime,
    });
    await writeRunReport(report);

    const updateReport = async (): Promise<void> => {
      const requests = summarizeRequests(observers.requestRecords, target);
      recordRuntimeShaderErrors(observers.shaderLatch, latestRuntime);
      const shaderError = observers.shaderLatch.read();
      const ok =
        captures.length > 0 &&
        captures.every((capture) => capture.ok) &&
        observers.consoleErrors.length === 0 &&
        observers.pageErrors.length === 0 &&
        shaderError === null &&
        latestRuntime?.fatalError == null &&
        singleHtmlRuntimeClean(target, latestRuntime, requests);
      Object.assign(report, {
        url: currentPublicUrl,
        report: currentReportPath,
        requests: reportedRequests(observers.requestRecords, requests, observers.traceRequests),
        singleHtml: latestRuntime?.singleHtml ?? null,
        shaderError: shaderError ?? undefined,
        ok,
      });
      await writeRunReport(report);
    };
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      removePageListeners();
      await Promise.allSettled([
        releaseBrowser?.(),
        carrierAttachment?.close('engine-capture-close'),
        display?.close(),
        viteHandle?.close(),
      ]);
      Object.assign(report, { closedAt: new Date().toISOString() });
      await updateReport();
    };

    const reload = async (
      nextServerUrl: string,
      reloadOptions: {
        readonly outputDir?: string;
        readonly startupTimeoutMs?: number;
      } = {},
    ): Promise<void> => {
      if (closed || activePage.isClosed())
        fail(
          'browser-capture-session-closed',
          'reload to run inside an open browser session',
          'Open a fresh browser session before reloading.',
          { report: currentReportPath },
        );
      const nextUrl = resolveCaptureUrl(
        target,
        nextServerUrl,
        viteHandle?.url,
        port,
        options.deterministic === true,
      );
      resetCaptureObservers(observers);
      captures.length = 0;
      latestRuntime = null;
      currentPublicUrl = publicPageUrl(nextUrl.href);
      if (reloadOptions.outputDir !== undefined) {
        currentOutputDirectory = resolve(cfg.facts.root, reloadOptions.outputDir);
        currentReportPath = resolve(currentOutputDirectory, 'run.json');
      }
      const nextRuntime = await navigateAndAwaitReady(
        surface.realm,
        nextUrl.href,
        reloadOptions.startupTimeoutMs ?? startupTimeoutMs,
        options.requireUi === true,
      );
      latestRuntime = nextRuntime;
      recordRuntimeShaderErrors(observers.shaderLatch, nextRuntime);
      const nextObserved = classifyCaptureAdapter(nextRuntime.adapter);
      if (nextObserved !== 'unknown') Object.assign(report, { backend: nextObserved });
      await updateReport();
    };

    return {
      page: activePage,
      ...(execution === undefined ? {} : { execution }),
      get url() {
        return currentPublicUrl;
      },
      get reportPath() {
        return currentReportPath;
      },
      async capture(checkpoint, captureOptions = {}) {
        if (closed)
          fail(
            'browser-capture-session-closed',
            'capture to run inside an open browser session',
            'Open one session, complete all checkpoints, then close it.',
            { report: currentReportPath },
          );
        return executeCaptureCheckpoint({
          cfg: {
            ...cfg,
            outputDirectory: currentOutputDirectory,
            reportPath: currentReportPath,
          },
          surface,
          options,
          report,
          captures,
          observers,
          updateReport,
          setLatestRuntime: (next) => {
            latestRuntime = next;
          },
          checkpoint,
          captureOptions,
        });
      },
      reload,
      report: () => {
        const shaderError = observers.shaderLatch.read();
        return shaderError === null ? report : { ...report, shaderError };
      },
      close,
    };
  } catch (cause) {
    removePageListeners();
    await Promise.allSettled([
      earlyLaunch?.then((launched) => launched.release()),
      releaseBrowser?.(),
      carrierAttachment?.close('engine-capture-failed'),
      display?.close(),
      viteHandle?.close(),
    ]);
    throw cause;
  }
}

const WARMUP_GPU_PROBE_URL = 'http://127.0.0.1/__forgeax-gpu-probe__';

async function probeWarmupBrowserAdapter(
  browser: Browser,
): Promise<{ readonly secureContext: boolean; readonly observed: CaptureBackendObserved }> {
  const context = await browser.newContext().catch(() => undefined);
  if (context === undefined) return { secureContext: false, observed: 'unknown' };
  try {
    const page = await context.newPage();
    // about:blank has an opaque origin (isSecureContext === false in Chromium, hiding navigator.gpu).
    // Probe on a routed loopback document first (zero network I/O, guaranteed secure context),
    // falling back to about:blank if routing is unavailable.
    await page
      .route(WARMUP_GPU_PROBE_URL, (route) =>
        route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<!doctype html><title>probe</title>',
        }),
      )
      .catch(() => undefined);
    await page
      .goto(WARMUP_GPU_PROBE_URL, { waitUntil: 'commit', timeout: 3_000 })
      .catch(() => undefined);
    const result = await beforeDeadline(
      page.evaluate(async () => {
        if (!globalThis.isSecureContext) return { secureContext: false, adapter: null };
        try {
          const gpuAdapter = await navigator.gpu?.requestAdapter();
          if (gpuAdapter === null || gpuAdapter === undefined)
            return { secureContext: true, adapter: null };
          const { vendor, architecture, device, description } = gpuAdapter.info;
          return { secureContext: true, adapter: { vendor, architecture, device, description } };
        } catch {
          return { secureContext: true, adapter: null };
        }
      }),
      5_000,
      () => ({ secureContext: false, adapter: null }),
    );
    const adapter =
      result.adapter !== null &&
      typeof result.adapter === 'object' &&
      !Array.isArray(result.adapter)
        ? (result.adapter as Record<string, unknown>)
        : null;
    return {
      secureContext: result.secureContext === true,
      observed: classifyCaptureAdapter(adapter),
    };
  } catch {
    return { secureContext: false, observed: 'unknown' };
  } finally {
    await context.close().catch(() => undefined);
  }
}

async function resolveWarmupLaunchPlan(
  cfg: CaptureSessionConfig,
  retained: RetainedBrowserPool,
): Promise<{
  readonly autoBackendKey: string;
  readonly diskKey: string | undefined;
  readonly needsProbe: boolean;
  readonly launchBackend: CaptureBackend;
}> {
  const autoBackendKey = JSON.stringify([
    cfg.headless,
    cfg.launchProfile,
    cfg.nativeWindow,
    cfg.browserPath ?? '',
  ]);
  if (cfg.backend !== 'auto') {
    return {
      autoBackendKey,
      diskKey: undefined,
      needsProbe: false,
      launchBackend: cfg.backend === 'software' ? 'software' : 'hardware',
    };
  }
  let cached = retained.autoBackend.get(autoBackendKey);
  let diskKey: string | undefined;
  if (cached === undefined) {
    diskKey = await gpuProbeDiskKey(
      cfg.headless,
      cfg.launchProfile,
      cfg.nativeWindow,
      cfg.browserPath,
    );
    const diskObserved = await readDiskGpuProbe(cfg.facts.root, diskKey);
    if (diskObserved === 'software' || diskObserved === 'hardware') {
      cached = diskObserved;
      retained.autoBackend.set(autoBackendKey, diskObserved);
    }
  }
  const launchBackend: CaptureBackend = cached === 'software' ? 'software' : 'hardware';
  return {
    autoBackendKey,
    diskKey,
    needsProbe: cached === undefined && launchBackend === 'hardware',
    launchBackend,
  };
}

function warmupLaunchOptions(
  cfg: CaptureSessionConfig,
  launchBackend: CaptureBackend,
): LaunchOptions {
  return {
    headless: cfg.headless,
    env: chromiumEnvironment(launchBackend === 'software', undefined),
    args: browserLaunchArgs(launchBackend, cfg.launchProfile, cfg.nativeWindow),
    ...(cfg.browserPath === undefined ? {} : { executablePath: cfg.browserPath }),
  };
}

async function probeWarmupAndFallbackToSoftware(
  cfg: CaptureSessionConfig,
  retained: RetainedBrowserPool,
  launched: { readonly key: string; readonly browser: Browser },
  autoBackendKey: string,
  diskKey: string | undefined,
): Promise<void> {
  const probed = await traceDevStartup('browser-warmup-gpu-probe', () =>
    probeWarmupBrowserAdapter(launched.browser),
  );
  if (retained.closed) {
    await launched.browser.close().catch(() => undefined);
    return;
  }
  if (!probed.secureContext) return;
  if (probed.observed === 'hardware') {
    retained.autoBackend.set(autoBackendKey, 'hardware');
    if (diskKey !== undefined) void writeDiskGpuProbe(cfg.facts.root, diskKey, 'hardware');
    return;
  }
  // No hardware WebGPU adapter available: evict the hardware browser and warm the software
  // browser during pack cooking so session open avoids a second Chromium launch + app reload.
  const current = await retained.browsers.get(launched.key)?.catch(() => undefined);
  if (current === launched.browser) retained.browsers.delete(launched.key);
  await launched.browser.close().catch(() => undefined);
  retained.autoBackend.set(autoBackendKey, 'software');
  if (diskKey !== undefined) void writeDiskGpuProbe(cfg.facts.root, diskKey, 'software');
  if (retained.closed) return;
  const software = await retainedBrowser(warmupLaunchOptions(cfg, 'software'), retained);
  if (retained.closed) await software.browser.close().catch(() => undefined);
}

async function warmupRetainedBrowser(
  root: string,
  options: BrowserCaptureOpenOptions,
  retained: RetainedBrowserPool,
): Promise<void> {
  if (retained.closed || options.carrier !== undefined || needsChromiumPrivilegeDrop()) return;
  const cfg = await resolveCaptureSessionConfig(root, options);
  if (retained.closed || cfg.borrowsCarrier || !cfg.headless) return;
  const plan = await resolveWarmupLaunchPlan(cfg, retained);
  const launched = await retainedBrowser(warmupLaunchOptions(cfg, plan.launchBackend), retained);
  if (retained.closed) {
    await launched.browser.close().catch(() => undefined);
    return;
  }
  if (plan.needsProbe)
    await probeWarmupAndFallbackToSoftware(
      cfg,
      retained,
      launched,
      plan.autoBackendKey,
      plan.diskKey,
    );
}

/**
 * `retainBrowser` keeps each launched browser for the owner's next session (a
 * live reload opens a fresh page in the warm browser); `close` releases it.
 */
export function createBrowserCapture(
  root: string,
  options: { readonly retainBrowser?: boolean } = {},
): BrowserCapture {
  const sessions = new Set<BrowserCaptureSession>();
  const retained: RetainedBrowserPool | undefined = options.retainBrowser
    ? { browsers: new Map(), autoBackend: new Map(), closed: false }
    : undefined;
  return {
    async open(openOptions) {
      const session = await openBrowserCaptureSession(root, openOptions, retained);
      sessions.add(session);
      return session;
    },
    async warmup(openOptions) {
      if (retained === undefined) return;
      await warmupRetainedBrowser(root, openOptions, retained).catch(() => undefined);
    },
    async close() {
      if (retained !== undefined) retained.closed = true;
      await Promise.allSettled([...sessions].map((session) => session.close()));
      sessions.clear();
      const browsers = [...(retained?.browsers.values() ?? [])];
      retained?.browsers.clear();
      retained?.autoBackend.clear();
      await Promise.allSettled(browsers.map((launching) => launching.then((b) => b.close())));
    },
  };
}

export async function browserCaptureCommand(
  options: BrowserCaptureOptions,
): Promise<CommandResult<BrowserCaptureRunReport>> {
  const root = options.root ?? process.cwd();
  const output = resolve(root, options.output ?? 'artifacts/capture/game-ui.png');
  const browser = createBrowserCapture(root);
  let captureSession: BrowserCaptureSession | undefined;
  const artifacts = () =>
    (captureSession?.report().captures ?? []).map((record) => ({
      kind: 'png' as const,
      uri: record.output,
      mediaType: 'image/png',
      digest: record.digest,
    }));
  try {
    const session = await browser.open({
      backend: options.backend ?? 'auto',
      ...(options.browser === undefined ? {} : { browser: options.browser }),
      width: options.width ?? 1280,
      height: options.height ?? 720,
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(options.headless === undefined ? {} : { headless: options.headless }),
      ...(options.carrier === undefined ? {} : { carrier: options.carrier }),
      ...(options.carrierRun === undefined ? {} : { carrierRun: options.carrierRun }),
      ...(options.carrierGeneration === undefined
        ? {}
        : { carrierGeneration: options.carrierGeneration }),
      requireUi: options.requireUi === true,
      deterministic: options.deterministic === true,
      outputDir: dirname(output),
      report: output.toLowerCase().endsWith('.png')
        ? `${output.slice(0, -4)}.json`
        : `${output}.json`,
    });
    captureSession = session;
    await session.capture(options.deterministic === true ? 'true' : undefined, {
      output,
      waitMs: options.waitMs ?? 4000,
      requireUi: options.requireUi === true,
    });
    await session.close();
    return { ok: true, value: session.report(), artifacts: artifacts() };
  } catch (cause) {
    const error: CommandError =
      cause instanceof BrowserCaptureError
        ? { code: cause.code, expected: cause.expected, hint: cause.hint, detail: cause.detail }
        : commandError(cause, 'browser-capture-failed');
    return { ok: false, error, artifacts: artifacts() };
  } finally {
    await browser.close();
  }
}
