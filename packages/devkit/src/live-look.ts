import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { sha256 as contentSha256 } from '@forgeax/engine-types';
import {
  type CaptureRendererError,
  RENDERER_ERROR_RECENT_FRAMES,
} from './capture-render-failure.js';
import {
  type LuminanceObservation,
  legendLines,
  renderLuminanceHeatmap,
} from './luminance-heatmap.js';
import { parsePlayViewports } from './play-input-page.js';
import type { BrowserExecutionTarget } from './tools/display-carrier.js';

/** A fixed observation camera for one look, in `dev camera set` form. */
/**
 * Frame facts for one composed game frame (`forgeax dev look`): its size and whether
 * it is one flat colour. Judging the picture is left to opening the PNG.
 */

export interface LookMetrics {
  readonly width: number;
  readonly height: number;
  /** One flat colour: nothing rendered, or a full-screen overlay. */
  readonly flat: boolean;
}

/** A frame whose luma standard deviation (0-255) is below this is one flat colour. */
export const FLAT_FRAME_CONTRAST = 2;

/** Summarize an RGBA8 frame; alpha is ignored because a composed screenshot is opaque. */
export function summarizeLook(rgba: Uint8Array, width: number, height: number): LookMetrics {
  let sum = 0;
  let squares = 0;
  const pixels = width * height;
  for (let offset = 0; offset < pixels * 4; offset += 4) {
    const luma =
      0.2126 * (rgba[offset] ?? 0) +
      0.7152 * (rgba[offset + 1] ?? 0) +
      0.0722 * (rgba[offset + 2] ?? 0);
    sum += luma;
    squares += luma * luma;
  }
  const count = Math.max(1, pixels);
  const mean = sum / count;
  const contrast = Math.sqrt(Math.max(0, squares / count - mean * mean));
  return { width, height, flat: contrast < FLAT_FRAME_CONTRAST };
}

/**
 * Findings that make the frame not the scene: a renderer error, else a flat frame.
 * Nothing is said about how the scene looks.
 */
export function lookFindings(
  metrics: LookMetrics,
  rendererError: { readonly code?: unknown } | null | undefined,
): readonly string[] {
  if (rendererError != null)
    return [
      `renderer error ${String(rendererError.code ?? 'unknown')}: the frame is not the scene; repair it first`,
    ];
  if (metrics.flat)
    return ['flat frame: one colour, so nothing rendered or an overlay covers the canvas'];
  return [];
}

export interface LookCamera {
  readonly name?: string;
  readonly position: readonly number[];
  readonly target: readonly number[];
  readonly up?: readonly number[];
  readonly lens?: Readonly<Record<string, unknown>>;
}

export interface LookViewport {
  readonly width: number;
  readonly height: number;
}

export interface LookRequest {
  /** Omit to look through the game camera. */
  readonly cameras?: readonly LookCamera[];
  /** Omit to keep the page's current viewport. */
  readonly viewports?: readonly LookViewport[];
  /** Hide the game's DOM UI and the host status strip so the image and metrics show the scene alone. */
  readonly hideUi?: boolean;
  /**
   * `luminance` also writes a pre-tonemap HDR luminance heat map per view,
   * banded in whole stops around the camera bloom threshold. Default `final`.
   */
  readonly view?: LookViewMode;
}

export type LookViewMode = 'final' | 'luminance';

/** The heat-map artifacts of one `--view luminance` capture. */
export interface LookLuminance {
  readonly heatmap: string;
  readonly heatmapDigest: string;
  readonly summary: string;
  readonly summaryDigest: string;
  readonly frameId: number;
  readonly width: number;
  readonly height: number;
  readonly bloom: LuminanceObservation['bloom'];
  readonly stats: LuminanceObservation['stats'];
  readonly legend: readonly string[];
}

export interface LookView {
  readonly name: string;
  readonly screenshot: string;
  readonly digest: string;
  readonly metrics: LookMetrics;
  readonly findings: readonly string[];
  readonly luminance?: LookLuminance;
}

export interface LookResult {
  readonly views: readonly LookView[];
  /** The latest renderer error when it is recent enough to explain the frame. */
  readonly rendererError: CaptureRendererError | null;
}

/** Live-owner operations a look needs; the owner keeps the bridge and revision checks. */
export interface LookDriver {
  readonly execution: BrowserExecutionTarget;
  readonly outputDir: string;
  /** Resolves after the realm submits a frame newer than the current one; rejects after timeoutMs. */
  nextFrame(timeoutMs: number): Promise<void>;
  cameraControl(): Promise<'game' | 'observer'>;
  setCamera(camera: LookCamera): Promise<void>;
  releaseCamera(): Promise<void>;
  /** Classify the next presented frame's HDR luminance (`simulation.observation.luminance()`). */
  luminance?(): Promise<LuminanceObservation>;
}

export class LookRequestError extends Error {
  constructor(
    readonly code: string,
    readonly hint: string,
  ) {
    super(`${code}: ${hint}`);
    this.name = 'LookRequestError';
  }
}

const MAX_VIEWS = 8;
const FRAME_WAIT_MS = 10_000;

function isVector(value: unknown): value is readonly number[] {
  return Array.isArray(value) && value.length >= 3 && value.every((item) => Number.isFinite(item));
}

function parseCamera(value: unknown): LookCamera {
  const camera = value as Partial<LookCamera> | null;
  if (camera === null || typeof camera !== 'object' || !isVector(camera.position))
    throw new LookRequestError('live-look-invalid-camera', 'Each camera needs position [x,y,z].');
  if (!isVector(camera.target))
    throw new LookRequestError('live-look-invalid-camera', 'Each camera needs target [x,y,z].');
  if (camera.up !== undefined && !isVector(camera.up))
    throw new LookRequestError('live-look-invalid-camera', 'A camera up must be [x,y,z].');
  return camera as LookCamera;
}

function parseList<T>(value: unknown, name: string, parse: (item: unknown) => T): T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0)
    throw new LookRequestError(`live-look-invalid-${name}`, `--${name} expects a non-empty array.`);
  return value.map(parse);
}

/** The `project play` viewport form, `WxH[,WxH...]`. */
function parseViewports(value: unknown): readonly LookViewport[] | undefined {
  if (value === undefined) return undefined;
  const parsed = parsePlayViewports(typeof value === 'string' ? value : '');
  if (!parsed.ok) throw new LookRequestError('live-look-invalid-viewports', parsed.message);
  return parsed.value;
}

/** Validate `dev look` arguments before the live instance is touched. */
export function parseLookRequest(input: Readonly<Record<string, unknown>>): LookRequest {
  const cameras = parseList(input.cameras, 'cameras', parseCamera);
  const viewports = parseViewports(input.viewports);
  if ((cameras?.length ?? 1) * (viewports?.length ?? 1) > MAX_VIEWS)
    throw new LookRequestError(
      'live-look-too-many-views',
      `cameras x viewports is at most ${MAX_VIEWS}; split the look.`,
    );
  if (input.hideUi !== undefined && typeof input.hideUi !== 'boolean')
    throw new LookRequestError('live-look-invalid-hide-ui', '--hide-ui expects true or false.');
  if (input.view !== undefined && input.view !== 'final' && input.view !== 'luminance')
    throw new LookRequestError('live-look-invalid-view', "--view expects 'final' or 'luminance'.");
  return {
    ...(cameras ? { cameras } : {}),
    ...(viewports ? { viewports } : {}),
    ...(input.hideUi === true ? { hideUi: true } : {}),
    ...(input.view === 'luminance' ? { view: 'luminance' as const } : {}),
  };
}

function viewName(
  index: number,
  viewport: LookViewport | undefined,
  camera: LookCamera | undefined,
  cameraIndex: number,
): string {
  const size = viewport === undefined ? 'current' : `${viewport.width}x${viewport.height}`;
  const lens = camera === undefined ? 'game' : (camera.name ?? `camera-${cameraIndex + 1}`);
  const slug = `${size}-${lens}`.replace(/[^A-Za-z0-9._-]+/g, '-');
  return `${String(index).padStart(2, '0')}-${slug}`;
}

function recentRendererError(error: CaptureRendererError | null): CaptureRendererError | null {
  return error !== null && error.framesAgo <= RENDERER_ERROR_RECENT_FRAMES ? error : null;
}

/** Default wait for a starting game to clear its startup overlay (the capture budget starts after it). */
export const LOOK_STARTUP_WAIT_MS = 120_000;

/**
 * A fresh revision shows its startup overlay until the game's first presentation,
 * which a loaded or software-GPU machine can take minutes to reach. The look is
 * of the game, so wait for the generated host to remove it, on a budget of its
 * own: never capture the loading screen, and say so plainly when it outlasts it.
 */
async function awaitStartupOverlayGone(driver: LookDriver, waitMs: number): Promise<void> {
  const realm = driver.execution.realm;
  try {
    await realm.waitForFunction(
      () => document.querySelector('#forgeax-loading')?.checkVisibility() !== true,
      undefined,
      // Playwright reads 0 as no limit; an exhausted budget must fail at once instead.
      { timeout: Math.max(1, waitMs) },
    );
  } catch (error) {
    // Only an exhausted budget means "still starting"; a closed page or an
    // unsupported predicate must surface as itself so the owner can react.
    if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
    const progress = await Promise.race([
      realm.evaluate(() => {
        const text = (id: string) => document.querySelector(id)?.textContent?.trim() ?? '';
        return [text('#forgeax-loading-status'), text('#forgeax-loading-meta')]
          .filter((part) => part !== '')
          .join(' ');
      }),
      // A page with a stuck main thread must not hold the capture slot past the budget.
      new Promise<string>((done) => setTimeout(() => done(''), 2_000).unref()),
    ]).catch(() => '');
    throw Object.assign(new Error('live-not-ready: the game is still starting'), {
      code: 'live-not-ready',
      hint:
        `The game is still starting after ${Math.round(waitMs / 1000)} s` +
        `${progress === '' ? '' : ` (${progress})`}; look again once it has loaded.`,
      detail: {
        reason: error.message.split('\n')[0],
        // The owner must not repeat a look that already waited the whole startup budget.
        startupWaited: true,
      },
    });
  }
}

async function captureView(
  driver: LookDriver,
  name: string,
  extent: LookViewport,
  deadline: number,
  hideUi: boolean,
  mode: LookViewMode = 'final',
): Promise<{ readonly view: LookView; readonly rendererError: CaptureRendererError | null }> {
  // Two submissions: the first may predate a resize or camera change. A
  // stalled frame loop still yields the image, flagged as possibly stale.
  const fresh = await driver
    .nextFrame(FRAME_WAIT_MS)
    .then(() => driver.nextFrame(FRAME_WAIT_MS))
    .then(
      () => true,
      () => false,
    );
  // Loaded on use, like every browser owner the live daemon reaches.
  const [{ captureBrowserExecutionSurface, runtimeWitness }, { parseImage }] = await Promise.all([
    import('./browser-capture.js'),
    import('@forgeax/engine-image/parse-image'),
  ]);
  const png = await withUiHidden(driver.execution.realm, hideUi, () =>
    captureBrowserExecutionSurface(driver.execution, deadline, extent),
  );
  const runtime = await runtimeWitness(driver.execution.realm, false);
  const decoded = parseImage(png, 'image/png', { mipmap: false });
  if (!decoded.ok) throw decoded.error;
  const metrics = summarizeLook(decoded.value.bytes, decoded.value.width, decoded.value.height);
  const rendererError = recentRendererError(runtime.rendererError);
  const blockers = [
    ...(runtime.fatalError === null ? [] : [`fatal startup page: ${runtime.fatalError}`]),
    ...(fresh ? [] : [`stalled: no new frame within ${FRAME_WAIT_MS} ms; the image may be stale`]),
  ];
  const screenshot = resolve(driver.outputDir, `${name}.png`);
  await writeFile(screenshot, png);
  const luminance = mode === 'luminance' ? await captureLuminance(driver, name) : undefined;
  return {
    view: {
      name,
      screenshot,
      digest: `sha256:${contentSha256(png)}`,
      metrics,
      findings: [...blockers, ...lookFindings(metrics, rendererError)],
      ...(luminance === undefined ? {} : { luminance }),
    },
    rendererError,
  };
}

/** Write the heat map and a plane-free JSON summary beside the final-frame PNG. */
async function captureLuminance(driver: LookDriver, name: string): Promise<LookLuminance> {
  if (driver.luminance === undefined)
    throw new LookRequestError(
      'live-look-luminance-unavailable',
      'This live owner cannot observe HDR luminance; update the engine or omit --view.',
    );
  const observation = await driver.luminance();
  const { encodePng } = await import('@forgeax/engine-image/png');
  const image = renderLuminanceHeatmap(observation);
  const heatmap = resolve(driver.outputDir, `${name}-luminance.png`);
  const summary = resolve(driver.outputDir, `${name}-luminance.json`);
  const { planes: _planes, ...facts } = observation;
  const legend = legendLines(observation);
  const png = encodePng(image.width, image.height, image.rgba);
  const json = `${JSON.stringify({ ...facts, legend }, null, 2)}\n`;
  await writeFile(heatmap, png);
  await writeFile(summary, json);
  const sha256 = (bytes: Uint8Array | string) => `sha256:${contentSha256(bytes)}`;
  return {
    heatmap,
    heatmapDigest: sha256(png),
    summary,
    summaryDigest: sha256(json),
    frameId: observation.frameId,
    width: observation.width,
    height: observation.height,
    bloom: observation.bloom,
    stats: observation.stats,
    legend,
  };
}

/**
 * Everything a scene-only capture hides: the game's DOM UI and the DevKit host's own
 * status strip (versions and frame rate), which otherwise burns into every image.
 */
export const LOOK_HIDDEN_UI_SELECTORS = ['#game-ui', '#forgeax-status'] as const;

async function withUiHidden<T>(
  realm: BrowserExecutionTarget['realm'],
  hide: boolean,
  capture: () => Promise<T>,
): Promise<T> {
  const toggle = (hidden: boolean) =>
    realm.evaluate(
      ({ value, selectors }) => {
        for (const selector of selectors) {
          const root = document.querySelector<HTMLElement>(selector);
          if (root === null) continue;
          if (value) root.style.setProperty('visibility', 'hidden', 'important');
          else root.style.removeProperty('visibility');
        }
      },
      { value: hidden, selectors: [...LOOK_HIDDEN_UI_SELECTORS] },
    );
  if (!hide) return capture();
  await toggle(true);
  try {
    return await capture();
  } finally {
    await toggle(false).catch(() => undefined);
  }
}

async function assertLookAdmissible(driver: LookDriver, request: LookRequest): Promise<void> {
  if (
    request.viewports !== undefined &&
    (driver.execution.kind !== 'page' || driver.execution.ownerPage.viewportSize() === null)
  )
    throw new LookRequestError(
      'live-look-viewport-unavailable',
      'Only a headless dev page (dev start --headless true) can change size; omit --viewports.',
    );
  if (request.cameras !== undefined && (await driver.cameraControl()) === 'observer')
    throw new LookRequestError(
      'live-look-camera-held',
      'An observation camera is held; run dev camera release first or omit --cameras.',
    );
}

/**
 * Capture the current live frame once per viewport x camera, each after fresh
 * submissions, then restore the page size and return control to the game camera.
 */
export async function lookAtLive(
  driver: LookDriver,
  request: LookRequest,
  timeoutMs = 60_000,
  startupWaitMs = LOOK_STARTUP_WAIT_MS,
): Promise<LookResult> {
  await assertLookAdmissible(driver, request);
  await mkdir(driver.outputDir, { recursive: true });
  await awaitStartupOverlayGone(driver, startupWaitMs);
  const deadline = Date.now() + timeoutMs;
  const page = driver.execution.ownerPage;
  // Headed native windows (viewport null) are only captured at their own size.
  const original = page.viewportSize() ?? (await currentViewport(page));
  const views: LookView[] = [];
  let rendererError: CaptureRendererError | null = null;
  try {
    for (const viewport of request.viewports ?? [undefined]) {
      if (viewport !== undefined) await page.setViewportSize(viewport);
      const cameras = request.cameras ?? [undefined];
      for (const [cameraIndex, camera] of cameras.entries()) {
        if (camera !== undefined) await driver.setCamera(camera);
        const name = viewName(views.length + 1, viewport, camera, cameraIndex);
        const extent = viewport ?? original;
        const captured = await captureView(
          driver,
          name,
          extent,
          deadline,
          request.hideUi === true,
          request.view,
        );
        views.push(captured.view);
        rendererError ??= captured.rendererError;
      }
    }
  } finally {
    if (request.cameras !== undefined) await driver.releaseCamera().catch(() => undefined);
    if (request.viewports !== undefined)
      await page.setViewportSize(original).catch(() => undefined);
  }
  return { views, rendererError };
}

async function currentViewport(page: BrowserExecutionTarget['ownerPage']): Promise<LookViewport> {
  return page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
}
