import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { sha256 as contentSha256 } from '@forgeax/engine-types';
import {
  type LuminanceObservation,
  legendLines,
  renderLuminanceHeatmap,
} from './luminance-heatmap.js';
import { parsePlayViewports } from './play-input-page.js';
import type { BrowserExecutionTarget } from './tools/display-carrier.js';

/** A fixed observation camera for one look, in `dev camera set` form. */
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
  /** Hide the game's DOM UI and the host status strip so the image shows the scene alone. */
  readonly hideUi?: boolean;
  /**
   * `luminance` also writes a pre-tonemap HDR luminance heat map per view,
   * banded in whole stops around the camera bloom threshold. Default `final`.
   */
  readonly view?: LookViewMode;
  /** Pixels of each requested view to sample, in that view's PNG coordinates. */
  readonly samples?: readonly LookSamplePoint[];
}

/** A pixel of one captured view: column from the left, row from the top. */
export interface LookSamplePoint {
  readonly x: number;
  readonly y: number;
}

/** The point with the Renderer's HDR value and frontmost surface under it. */
export type LookSample = LookSamplePoint & Readonly<Record<string, unknown>>;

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
  /** Pixel size of the captured PNG. */
  readonly width: number;
  readonly height: number;
  readonly luminance?: LookLuminance;
  /** One entry per requested sample point, taken through this view's camera. */
  readonly samples?: readonly LookSample[];
}

export interface LookResult {
  readonly views: readonly LookView[];
  /** Reflection probes still without a first capture when the views were taken; absent when none. */
  readonly pendingReflectionProbes?: number;
}

/** Live-owner operations a look needs; the owner keeps the bridge and revision checks. */
export interface LookDriver {
  readonly execution: BrowserExecutionTarget;
  readonly outputDir: string;
  /** Resolves after the realm submits a frame newer than the current one; rejects after timeoutMs. */
  nextFrame(timeoutMs: number): Promise<void>;
  /**
   * Optional batched frame wait: resolves after `count` newer submitted frames
   * in one browser roundtrip, rejecting with a TimeoutError if no frame advances
   * within `perFrameTimeoutMs`. Falls back to sequential `nextFrame` calls.
   */
  waitForFrames?(count: number, perFrameTimeoutMs: number): Promise<void>;
  cameraControl(): Promise<'game' | 'observer'>;
  setCamera(camera: LookCamera): Promise<void>;
  releaseCamera(): Promise<void>;
  /** Reflection probes the Renderer accepted that have no completed capture yet. */
  pendingReflectionProbes?(): Promise<number>;
  /**
   * Extra frames to settle after a viewport/camera cut before capturing (for example,
   * draining the render-worker queue and converging UE 5.8 TSR 16-sample history).
   */
  temporalSettleFrames?(): Promise<number>;
  /** Classify the next presented frame's HDR luminance (`simulation.observation.luminance()`). */
  luminance?(): Promise<LuminanceObservation>;
  /** HDR value and frontmost surface under one pixel of the current view (`simulation.observation.pick()`). */
  sample?(point: LookSamplePoint): Promise<Readonly<Record<string, unknown>>>;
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
const MAX_SAMPLES = 32;
const FRAME_WAIT_MS = 10_000;

function isVector(value: unknown): value is readonly number[] {
  return Array.isArray(value) && value.length >= 3 && value.every((item) => Number.isFinite(item));
}

function validateCameraLensBounds(candidate: Record<string, unknown>): void {
  const fov = candidate.fov as number | undefined;
  if (fov !== undefined && (fov <= 0 || fov >= Math.PI))
    throw new LookRequestError(
      'live-look-invalid-camera',
      'A camera lens.fov must be vertical FOV in radians within (0, Math.PI); convert degrees with deg * Math.PI / 180.',
    );
  for (const field of ['aspect', 'near', 'far'] as const) {
    const value = candidate[field] as number | undefined;
    if (value !== undefined && value <= 0)
      throw new LookRequestError(
        'live-look-invalid-camera',
        `A camera lens.${field} must be a positive number.`,
      );
  }
  if (
    candidate.near !== undefined &&
    candidate.far !== undefined &&
    (candidate.far as number) <= (candidate.near as number)
  )
    throw new LookRequestError(
      'live-look-invalid-camera',
      'A camera lens.far must be greater than lens.near.',
    );
}

function validateCameraLens(lens: unknown): void {
  if (lens === undefined) return;
  if (lens === null || typeof lens !== 'object' || Array.isArray(lens))
    throw new LookRequestError('live-look-invalid-camera', 'A camera lens must be an object.');
  const candidate = lens as Record<string, unknown>;
  if (
    candidate.projection !== undefined &&
    candidate.projection !== 'perspective' &&
    candidate.projection !== 'orthographic'
  )
    throw new LookRequestError(
      'live-look-invalid-camera',
      "A camera lens.projection must be 'perspective' or 'orthographic'.",
    );
  const finiteFields = ['fov', 'aspect', 'near', 'far', 'left', 'right', 'bottom', 'top'] as const;
  for (const field of finiteFields) {
    const value = candidate[field];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value)))
      throw new LookRequestError(
        'live-look-invalid-camera',
        `A camera lens.${field} must be a finite number.`,
      );
  }
  validateCameraLensBounds(candidate);
}

function parseCamera(value: unknown): LookCamera {
  const camera = value as Partial<LookCamera> | null;
  if (camera === null || typeof camera !== 'object' || !isVector(camera.position))
    throw new LookRequestError('live-look-invalid-camera', 'Each camera needs position [x,y,z].');
  if (!isVector(camera.target))
    throw new LookRequestError('live-look-invalid-camera', 'Each camera needs target [x,y,z].');
  if (camera.up !== undefined && !isVector(camera.up))
    throw new LookRequestError('live-look-invalid-camera', 'A camera up must be [x,y,z].');
  validateCameraLens(camera.lens);
  return camera as LookCamera;
}

function parseList<T>(value: unknown, name: string, parse: (item: unknown) => T): T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0)
    throw new LookRequestError(`live-look-invalid-${name}`, `--${name} expects a non-empty array.`);
  return value.map(parse);
}

function parseSample(value: unknown): LookSamplePoint {
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    !value.every((item) => Number.isInteger(item) && item >= 0)
  )
    throw new LookRequestError(
      'live-look-invalid-samples',
      'Each sample is [x, y]: a pixel column and row of the view PNG.',
    );
  return { x: value[0], y: value[1] };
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
  const samples = parseList(input.samples, 'samples', parseSample);
  if ((samples?.length ?? 0) > MAX_SAMPLES)
    throw new LookRequestError(
      'live-look-too-many-samples',
      `A look samples at most ${MAX_SAMPLES} pixels per view; split the look.`,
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
    ...(samples ? { samples } : {}),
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

/** Default wait for a starting game to clear its startup overlay (the capture budget starts after it). */
export const LOOK_STARTUP_WAIT_MS = 120_000;

/**
 * Minimum first-frame / startup-overlay wait granted once a live reload has
 * reached `ready`, so a slow reload near the end of the caller's readiness
 * budget does not starve first-frame presentation.
 */
export const LOOK_FIRST_FRAME_FLOOR_MS = 25_000;

/**
 * Compute the startup-overlay / first-frame wait budget for `dev look`.
 * When the caller's overall readiness budget is at least `LOOK_FIRST_FRAME_FLOOR_MS`,
 * guarantee at least `LOOK_FIRST_FRAME_FLOOR_MS` once the runtime is admitted;
 * shorter explicit budgets (such as test timeouts or `0`) remain strictly respected.
 */
export function resolveLookStartupWaitMs(remainingMs: number, overallBudgetMs: number): number {
  const remaining = Math.max(0, remainingMs);
  return overallBudgetMs >= LOOK_FIRST_FRAME_FLOOR_MS
    ? Math.max(remaining, LOOK_FIRST_FRAME_FLOOR_MS)
    : remaining;
}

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

/**
 * At least two submissions: the first may predate a resize or camera change.
 * When `extraFrames > 0` (e.g. draining the render-worker queue and converging
 * temporal AA such as UE 5.8 TSR's 16-sample history), wait for those additional
 * submitted frames before capturing.
 */
async function awaitFreshFrames(driver: LookDriver, extraFrames = 0): Promise<void> {
  const total = 2 + Math.max(0, Math.trunc(extraFrames));
  try {
    if (driver.waitForFrames !== undefined) {
      await driver.waitForFrames(total, FRAME_WAIT_MS);
    } else {
      for (let i = 0; i < total; i++) await driver.nextFrame(FRAME_WAIT_MS);
    }
  } catch (error) {
    // A closed page or a lost bridge must surface as itself.
    if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
    throw Object.assign(new Error('live-look-frame-stalled: no new frame was submitted'), {
      code: 'live-look-frame-stalled',
      hint: `The game submitted no new frame within ${FRAME_WAIT_MS} ms, so the requested view was not captured; read dev status for the runtime state.`,
    });
  }
}

export const LOOK_REFLECTION_WAIT_MS = 30_000;

/**
 * A reflection probe spreads its first capture over frames, and until it completes
 * glossy surfaces reflect the skylight alone. Give those captures a budget of their
 * own. A probe the Renderer cannot complete would hold every look, so an exhausted
 * budget returns the number still missing instead of failing.
 */
async function awaitReflectionProbes(driver: LookDriver, waitMs: number): Promise<number> {
  if (driver.pendingReflectionProbes === undefined) return 0;
  const deadline = Date.now() + waitMs;
  let pending = await driver.pendingReflectionProbes();
  while (pending > 0 && Date.now() < deadline) {
    await awaitFreshFrames(driver);
    pending = await driver.pendingReflectionProbes();
  }
  return pending;
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;

/** Pixel size from the PNG header: the capture is in device pixels, not the CSS viewport. */
export function pngExtent(png: Uint8Array): LookViewport {
  if (
    png.byteLength < 24 ||
    PNG_SIGNATURE.some((byte, index) => png[index] !== byte) ||
    String.fromCharCode(...png.subarray(12, 16)) !== 'IHDR'
  )
    throw new Error('live-look-invalid-capture: the browser returned no PNG');
  const header = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: header.getUint32(16), height: header.getUint32(20) };
}

async function captureView(
  driver: LookDriver,
  name: string,
  extent: LookViewport,
  deadline: number,
  settleFrames: number,
  mode: LookViewMode = 'final',
  points: readonly LookSamplePoint[] = [],
): Promise<LookView> {
  await awaitFreshFrames(driver, settleFrames);
  // Loaded on use, like every browser owner the live daemon reaches.
  const { captureBrowserExecutionSurface } = await import('./browser-capture.js');
  const png = await captureBrowserExecutionSurface(driver.execution, deadline, extent);
  const size = pngExtent(png);
  const screenshot = resolve(driver.outputDir, `${name}.png`);
  await writeFile(screenshot, png);
  const luminance = mode === 'luminance' ? await captureLuminance(driver, name) : undefined;
  const samples = await sampleView(driver, size, points);
  return {
    name,
    screenshot,
    digest: `sha256:${contentSha256(png)}`,
    width: size.width,
    height: size.height,
    ...(luminance === undefined ? {} : { luminance }),
    ...(samples.length === 0 ? {} : { samples }),
  };
}

/** Sample while the view's camera and size are still held, so each value belongs to this PNG. */
async function sampleView(
  driver: LookDriver,
  size: LookViewport,
  points: readonly LookSamplePoint[],
): Promise<LookSample[]> {
  if (points.length === 0) return [];
  if (driver.sample === undefined)
    throw new LookRequestError(
      'live-look-samples-unavailable',
      'This live owner cannot sample pixels; update the engine or omit --samples.',
    );
  const outside = points.find((point) => point.x >= size.width || point.y >= size.height);
  if (outside !== undefined)
    throw new LookRequestError(
      'live-look-sample-outside-view',
      `Sample [${outside.x}, ${outside.y}] is outside the ${size.width}x${size.height} view.`,
    );
  const samples: LookSample[] = [];
  for (const point of points) samples.push({ ...(await driver.sample(point)), ...point });
  return samples;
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

function sameViewport(a: LookViewport, b: LookViewport): boolean {
  return a.width === b.width && a.height === b.height;
}

const LOOK_PER_VIEW_TIMEOUT_MS = 30_000;

/**
 * Capture the current live frame once per viewport x camera, each after fresh
 * submissions, then restore the page size and return control to the game camera.
 */
export async function lookAtLive(
  driver: LookDriver,
  request: LookRequest,
  timeoutMs = 60_000,
  startupWaitMs = LOOK_STARTUP_WAIT_MS,
  reflectionWaitMs = LOOK_REFLECTION_WAIT_MS,
): Promise<LookResult> {
  await assertLookAdmissible(driver, request);
  await mkdir(driver.outputDir, { recursive: true });
  await awaitStartupOverlayGone(driver, startupWaitMs);
  const pendingReflectionProbes = await awaitReflectionProbes(driver, reflectionWaitMs);
  const viewports = request.viewports ?? [undefined];
  const cameras = request.cameras ?? [undefined];
  const totalViews = viewports.length * cameras.length;
  // Multi-camera batches on a persistent server should not starve under a single-view budget.
  const deadline = Date.now() + Math.max(timeoutMs, totalViews * LOOK_PER_VIEW_TIMEOUT_MS);
  const page = driver.execution.ownerPage;
  // Headed native windows (viewport null) are only captured at their own size.
  const original = page.viewportSize() ?? (await currentViewport(page));
  let activeViewport = original;
  const settleFrames =
    driver.temporalSettleFrames === undefined ? 0 : await driver.temporalSettleFrames();
  const views: LookView[] = [];
  try {
    await withUiHidden(driver.execution.realm, request.hideUi === true, async () => {
      for (const viewport of viewports) {
        if (viewport !== undefined && !sameViewport(viewport, activeViewport)) {
          await page.setViewportSize(viewport);
          activeViewport = viewport;
        }
        for (const [cameraIndex, camera] of cameras.entries()) {
          if (camera !== undefined) await driver.setCamera(camera);
          const name = viewName(views.length + 1, viewport, camera, cameraIndex);
          const extent = viewport ?? original;
          views.push(
            await captureView(
              driver,
              name,
              extent,
              deadline,
              settleFrames,
              request.view,
              request.samples,
            ),
          );
        }
      }
    });
  } finally {
    if (request.cameras !== undefined) await driver.releaseCamera().catch(() => undefined);
    if (request.viewports !== undefined && !sameViewport(activeViewport, original))
      await page.setViewportSize(original).catch(() => undefined);
  }
  return { views, ...(pendingReflectionProbes === 0 ? {} : { pendingReflectionProbes }) };
}

async function currentViewport(page: BrowserExecutionTarget['ownerPage']): Promise<LookViewport> {
  return page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
}
