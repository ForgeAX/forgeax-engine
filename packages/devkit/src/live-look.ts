import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { sha256 as contentSha256 } from '@forgeax/engine-types';
import type { BrowserExecutionTarget } from './browser-capture.js';
import { isFilesystemPathWithin } from './filesystem-path.js';
import type { LookRegion, LookRegionData } from './look-regions.js';
import {
  type LuminanceObservation,
  legendLines,
  renderLuminanceHeatmap,
} from './luminance-heatmap.js';
import { parsePlayViewports } from './play-input-page.js';

/** A fixed observation camera for one look, in `dev camera set` form. */
export interface LookCamera {
  readonly name?: string;
  /** Optional relative output filename inside `outputDir` (auto-appends `.png` if omitted). */
  readonly file?: string;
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
   * When true and at most one viewport is captured, emit `${lens}.png` instead of
   * `01-1280x720-${lens}.png` (deduplicating collisions with `-2`).
   */
  readonly flatNames?: boolean;
  /**
   * Explicit extra settle frames after each cut/resize (0..120). When omitted, keeps full
   * `temporalSettleFrames()` on fast/hardware GPUs and caps settle time on severely slow GPUs.
   */
  readonly settleFrames?: number;
  /**
   * `luminance` also writes a pre-tonemap HDR luminance heat map per view,
   * banded in whole stops around the camera bloom threshold. Default `final`.
   */
  readonly view?: LookViewMode;
  /** Pixels of each requested view to sample, in that view's PNG coordinates. */
  readonly samples?: readonly LookSamplePoint[];
  readonly regions?: readonly LookRegion[];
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
  readonly regions?: readonly LookRegionData[];
}

export interface LookResult {
  readonly views: readonly LookView[];
  /** Extra temporal settle frames applied per view. */
  readonly settleFrames?: number;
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
   * draining the render-worker queue and converging TemporalUpscaler 16-sample history).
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
const MAX_SETTLE_FRAMES = 120;
const FRAME_WAIT_MS = 10_000;
const SLOW_FRAME_THRESHOLD_MS = 200;
const SLOW_SETTLE_BUDGET_MS = 3_000;
const MIN_CAPPED_SETTLE_FRAMES = 2;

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

function normalizeLookCameraFile(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (
    typeof raw !== 'string' ||
    raw.trim().length === 0 ||
    raw !== raw.trim() ||
    raw.includes('\0')
  )
    throw new LookRequestError(
      'live-look-invalid-file',
      'A camera file must be a non-empty relative path inside the output directory.',
    );
  if (
    isAbsolute(raw) ||
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    /^[A-Za-z]:/.test(raw) ||
    /[\\/]$/.test(raw)
  )
    throw new LookRequestError(
      'live-look-invalid-file',
      `Camera file "${raw}" must be a relative file path inside the output directory.`,
    );
  const segments = raw.split(/[\\/]/);
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..'))
    throw new LookRequestError(
      'live-look-invalid-file',
      `Camera file "${raw}" must not contain empty, ".", or ".." path segments.`,
    );
  const normalized = segments.join('/');
  return /\.png$/i.test(normalized) ? normalized : `${normalized}.png`;
}

function parseCamera(value: unknown): LookCamera {
  const camera = value as Partial<LookCamera> | null;
  if (camera === null || typeof camera !== 'object' || !isVector(camera.position))
    throw new LookRequestError('live-look-invalid-camera', 'Each camera needs position [x,y,z].');
  if (!isVector(camera.target))
    throw new LookRequestError('live-look-invalid-camera', 'Each camera needs target [x,y,z].');
  if (camera.up !== undefined && !isVector(camera.up))
    throw new LookRequestError('live-look-invalid-camera', 'A camera up must be [x,y,z].');
  const file = normalizeLookCameraFile(camera.file);
  validateCameraLens(camera.lens);
  return file === undefined ? (camera as LookCamera) : { ...(camera as LookCamera), file };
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

function parseRegion(value: unknown): LookRegion {
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    !value.every((v) => Number.isSafeInteger(v) && v >= 0) ||
    value[2] <= value[0] ||
    value[3] <= value[1]
  )
    throw new LookRequestError(
      'live-look-invalid-regions',
      'Each region is a non-empty [x0,y0,x1,y1] rectangle in integer PNG pixels, upper bounds exclusive.',
    );
  return [value[0], value[1], value[2], value[3]];
}

/** The `project play` viewport form, `WxH[,WxH...]`. */
function parseViewports(value: unknown): readonly LookViewport[] | undefined {
  if (value === undefined) return undefined;
  const parsed = parsePlayViewports(typeof value === 'string' ? value : '');
  if (!parsed.ok) throw new LookRequestError('live-look-invalid-viewports', parsed.message);
  return parsed.value;
}

function assertUniqueCameraFiles(
  cameras: readonly LookCamera[] | undefined,
  viewportCount: number,
): void {
  if (cameras === undefined) return;
  const seenFiles = new Set<string>();
  for (const camera of cameras) {
    if (camera.file === undefined) continue;
    if (viewportCount > 1)
      throw new LookRequestError(
        'live-look-file-collision',
        `Camera file "${camera.file}" cannot be combined with multiple --viewports; omit camera.file or capture one viewport at a time.`,
      );
    const key = camera.file.toLowerCase();
    if (seenFiles.has(key))
      throw new LookRequestError(
        'live-look-file-collision',
        `Duplicate camera file target "${camera.file}"; each view must write a unique filename.`,
      );
    seenFiles.add(key);
  }
}

function parseOptionalBooleanFlag(value: unknown, code: string, flag: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean')
    throw new LookRequestError(code, `${flag} expects true or false.`);
  return value;
}

function parseSettleFramesOption(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_SETTLE_FRAMES
  )
    throw new LookRequestError(
      'live-look-invalid-settle-frames',
      `--settle-frames expects an integer between 0 and ${MAX_SETTLE_FRAMES}.`,
    );
  return value;
}

function parseLookViewMode(value: unknown): LookViewMode | undefined {
  if (value === undefined || value === 'final') return undefined;
  if (value === 'luminance') return 'luminance';
  throw new LookRequestError('live-look-invalid-view', "--view expects 'final' or 'luminance'.");
}

/** Validate `dev look` arguments before the live instance is touched. */
export function parseLookRequest(input: Readonly<Record<string, unknown>>): LookRequest {
  const cameras = parseList(input.cameras, 'cameras', parseCamera);
  const viewports = parseViewports(input.viewports);
  const viewportCount = viewports?.length ?? 1;
  if ((cameras?.length ?? 1) * viewportCount > MAX_VIEWS)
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
  const hideUi = parseOptionalBooleanFlag(input.hideUi, 'live-look-invalid-hide-ui', '--hide-ui');
  const flatNames = parseOptionalBooleanFlag(
    input.flatNames,
    'live-look-invalid-flat-names',
    '--flat-names',
  );
  const settleFrames = parseSettleFramesOption(input.settleFrames);
  const view = parseLookViewMode(input.view);
  assertUniqueCameraFiles(cameras, viewportCount);
  const regions = parseList(input.regions, 'regions', parseRegion);
  if (regions && regions.length > 32)
    throw new LookRequestError('live-look-too-many-regions', 'At most 32 rectangles per view.');
  return {
    ...(cameras ? { cameras } : {}),
    ...(viewports ? { viewports } : {}),
    ...(hideUi ? { hideUi: true } : {}),
    ...(flatNames ? { flatNames: true } : {}),
    ...(settleFrames === undefined ? {} : { settleFrames }),
    ...(view === undefined ? {} : { view }),
    ...(samples ? { samples } : {}),
    ...(regions ? { regions } : {}),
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

interface ResolvedViewOutput {
  readonly name: string;
  readonly screenshot: string;
  readonly luminanceBase: string;
}

function resolveViewOutput(
  outputDir: string,
  index: number,
  viewport: LookViewport | undefined,
  viewportCount: number,
  camera: LookCamera | undefined,
  cameraIndex: number,
  flatNames: boolean,
  usedFiles: Set<string>,
): ResolvedViewOutput {
  if (camera?.file !== undefined) {
    const relativeFile = normalizeLookCameraFile(camera.file);
    if (relativeFile === undefined)
      throw new LookRequestError(
        'live-look-invalid-file',
        'A camera file must be a non-empty relative path inside the output directory.',
      );
    const screenshot = resolve(outputDir, relativeFile);
    if (!isFilesystemPathWithin(outputDir, screenshot) || screenshot === resolve(outputDir))
      throw new LookRequestError(
        'live-look-invalid-file',
        `Camera file "${camera.file}" resolves outside the output directory.`,
      );
    const stem = relativeFile.replace(/\.png$/i, '');
    return {
      name: camera.name ?? stem,
      screenshot,
      luminanceBase: resolve(outputDir, stem),
    };
  }
  if (flatNames && viewportCount <= 1) {
    const lens = camera === undefined ? 'game' : (camera.name ?? `camera-${cameraIndex + 1}`);
    const base = lens.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || `view-${index}`;
    let stem = base;
    let suffix = 2;
    while (usedFiles.has(`${stem}.png`.toLowerCase())) {
      stem = `${base}-${suffix}`;
      suffix += 1;
    }
    usedFiles.add(`${stem}.png`.toLowerCase());
    return {
      name: stem,
      screenshot: resolve(outputDir, `${stem}.png`),
      luminanceBase: resolve(outputDir, stem),
    };
  }
  const name = viewName(index, viewport, camera, cameraIndex);
  usedFiles.add(`${name}.png`.toLowerCase());
  return {
    name,
    screenshot: resolve(outputDir, `${name}.png`),
    luminanceBase: resolve(outputDir, name),
  };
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

async function awaitExactFrames(driver: LookDriver, count: number): Promise<void> {
  const total = Math.max(1, Math.trunc(count));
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

/**
 * At least two submissions: the first may predate a resize or camera change.
 * When `extraFrames > 0` (e.g. draining the render-worker queue and converging
 * temporal AA such as TemporalUpscaler's 16-sample history), wait for those additional
 * submitted frames before capturing.
 */
async function awaitFreshFrames(driver: LookDriver, extraFrames = 0): Promise<void> {
  await awaitExactFrames(driver, 2 + Math.max(0, Math.trunc(extraFrames)));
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
  output: ResolvedViewOutput,
  extent: LookViewport,
  deadline: number,
  mode: LookViewMode = 'final',
  points: readonly LookSamplePoint[] = [],
  requestedRegions?: readonly LookRegion[],
): Promise<LookView> {
  // Loaded on use, like every browser owner the live daemon reaches.
  const { captureBrowserExecutionSurface } = await import('./browser-capture.js');
  const png = await captureBrowserExecutionSurface(driver.execution, deadline, extent);
  const size = pngExtent(png);
  if (requestedRegions?.some(([, , x1, y1]) => x1 > size.width || y1 > size.height))
    throw new LookRequestError(
      'live-look-region-outside-view',
      `Region outside ${size.width}x${size.height} PNG for ${output.name}.`,
    );
  const regions = requestedRegions
    ? (await import('./look-regions.js')).measurePngRegions(png, requestedRegions)
    : undefined;
  await mkdir(dirname(output.screenshot), { recursive: true });
  await writeFile(output.screenshot, png);
  const luminance =
    mode === 'luminance' ? await captureLuminance(driver, output.luminanceBase) : undefined;
  const samples = await sampleView(driver, size, points);
  return {
    name: output.name,
    screenshot: output.screenshot,
    digest: `sha256:${contentSha256(png)}`,
    width: size.width,
    height: size.height,
    ...(luminance === undefined ? {} : { luminance }),
    ...(samples.length === 0 ? {} : { samples }),
    ...(regions === undefined ? {} : { regions }),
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
async function captureLuminance(driver: LookDriver, luminanceBase: string): Promise<LookLuminance> {
  if (driver.luminance === undefined)
    throw new LookRequestError(
      'live-look-luminance-unavailable',
      'This live owner cannot observe HDR luminance; update the engine or omit --view.',
    );
  const observation = await driver.luminance();
  const { encodePng } = await import('@forgeax/engine-image/png');
  const image = renderLuminanceHeatmap(observation);
  const heatmap = `${luminanceBase}-luminance.png`;
  const summary = `${luminanceBase}-luminance.json`;
  const { planes: _planes, ...facts } = observation;
  const legend = legendLines(observation);
  const png = encodePng(image.width, image.height, image.rgba);
  const json = `${JSON.stringify({ ...facts, legend }, null, 2)}\n`;
  await mkdir(dirname(heatmap), { recursive: true });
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
  const explicitSettleFrames = request.settleFrames;
  const baseSettleFrames =
    explicitSettleFrames !== undefined
      ? explicitSettleFrames
      : driver.temporalSettleFrames === undefined
        ? 0
        : await driver.temporalSettleFrames();
  let resolvedSettleFrames: number | undefined =
    explicitSettleFrames !== undefined || baseSettleFrames <= MIN_CAPPED_SETTLE_FRAMES
      ? baseSettleFrames
      : undefined;
  const usedFiles = new Set<string>();
  for (const camera of cameras) {
    if (camera?.file === undefined) continue;
    const normalized = normalizeLookCameraFile(camera.file);
    if (normalized === undefined) continue;
    if (viewports.length > 1)
      throw new LookRequestError(
        'live-look-file-collision',
        `Camera file "${camera.file}" cannot be combined with multiple --viewports; omit camera.file or capture one viewport at a time.`,
      );
    const key = normalized.toLowerCase();
    if (usedFiles.has(key))
      throw new LookRequestError(
        'live-look-file-collision',
        `Duplicate camera file target "${camera.file}"; each view must write a unique filename.`,
      );
    usedFiles.add(key);
  }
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
          const output = resolveViewOutput(
            driver.outputDir,
            views.length + 1,
            viewport,
            viewports.length,
            camera,
            cameraIndex,
            request.flatNames === true,
            usedFiles,
          );
          if (resolvedSettleFrames === undefined) {
            const probeStart = performance.now();
            await awaitExactFrames(driver, 2);
            const perFrameMs = (performance.now() - probeStart) / 2;
            resolvedSettleFrames =
              perFrameMs >= SLOW_FRAME_THRESHOLD_MS
                ? Math.max(
                    MIN_CAPPED_SETTLE_FRAMES,
                    Math.min(baseSettleFrames, Math.floor(SLOW_SETTLE_BUDGET_MS / perFrameMs)),
                  )
                : baseSettleFrames;
            if (resolvedSettleFrames > 0) await awaitExactFrames(driver, resolvedSettleFrames);
          } else {
            await awaitFreshFrames(driver, resolvedSettleFrames);
          }
          const extent = viewport ?? original;
          views.push(
            await captureView(
              driver,
              output,
              extent,
              deadline,
              request.view,
              request.samples,
              request.regions,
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
  return {
    views,
    settleFrames: resolvedSettleFrames ?? baseSettleFrames,
    ...(pendingReflectionProbes === 0 ? {} : { pendingReflectionProbes }),
  };
}

async function currentViewport(page: BrowserExecutionTarget['ownerPage']): Promise<LookViewport> {
  return page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
}
