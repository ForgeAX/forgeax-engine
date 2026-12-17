import { parseHtmlAuthoring } from '@forgeax/engine-ui/authoring';
import { type BlitzUi, createBlitzUi } from '@forgeax/engine-ui-blitz';
import {
  createBenchResourceLoader,
  resolveBenchUrlToDataUrl,
  rewriteBenchHtmlUrlsForBrowser,
} from './assets.ts';
import {
  analyzePixelSanity,
  captureGeometry,
  compareRgba,
  diffGeometry,
  scanHitMatrix,
  summarizeTimings,
} from './diff-oracle.ts';
import { getPreferredRenderMode, rasterizeUiGpuFrame } from './gpu-raster-host.ts';
import type {
  AssertionResult,
  BenchCase,
  BlitzRunEnvironment,
  CaseRunReport,
  GeometryDiffItem,
  GpuTelemetry,
  HitDiffItem,
  PaintProfileSnapshot,
  PixelDiffStats,
  StressContext,
} from './types.ts';

export interface BrowserMirrorHandle {
  readonly iframe: HTMLIFrameElement;
  readonly document: Document;
  readonly dispose: () => void;
}

export async function mountBrowserMirror(
  container: HTMLElement,
  benchCase: BenchCase,
  activeToggles?: ReadonlySet<string>,
  fontFaceCss?: string,
): Promise<BrowserMirrorHandle> {
  const iframe = document.createElement('iframe');
  iframe.style.width = `${benchCase.width}px`;
  iframe.style.height = `${benchCase.height}px`;
  iframe.style.border = '0';
  iframe.style.display = 'block';
  iframe.style.background = '#0b0f17';
  iframe.setAttribute('title', `Browser mirror: ${benchCase.title}`);
  container.replaceChildren(iframe);

  const doc = iframe.contentDocument;
  if (doc === null) {
    throw new Error('Failed to access iframe contentDocument for browser mirror');
  }
  doc.open();
  doc.write(rewriteBenchHtmlUrlsForBrowser(benchCase.html, fontFaceCss));
  doc.close();

  await nextDoubleFrame();

  if (benchCase.setup !== undefined) {
    await benchCase.setup(doc);
  }
  applyTogglesToDocument(doc, benchCase, activeToggles);
  syncDynamicBenchImages(doc);

  if (doc.fonts !== undefined) {
    try {
      await doc.fonts.ready;
    } catch {
      // Proceed if FontLoading API rejects.
    }
  }
  await nextDoubleFrame();

  return {
    iframe,
    document: doc,
    dispose: () => {
      iframe.remove();
    },
  };
}

function nextDoubleFrame(): Promise<void> {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}

export function syncDynamicBenchImages(doc: Document): void {
  for (const img of Array.from(doc.querySelectorAll('img'))) {
    const src = img.getAttribute('src');
    if (src?.startsWith('https://blitz-bench.local/')) {
      const dataUrl = resolveBenchUrlToDataUrl(src);
      if (dataUrl !== null) img.setAttribute('src', dataUrl);
    }
  }
}

export function applyTogglesToDocument(
  doc: Document,
  benchCase: BenchCase,
  activeToggles?: ReadonlySet<string>,
  ui?: BlitzUi,
): void {
  if (benchCase.toggles === undefined) return;
  for (const toggle of benchCase.toggles) {
    const isActive =
      activeToggles !== undefined ? activeToggles.has(toggle.id) : (toggle.defaultOn ?? false);
    if (isActive || activeToggles !== undefined) {
      toggle.apply(doc, isActive, ui);
    }
  }
}

export function collectPortableErrors(html: string): string[] {
  const parsed = parseHtmlAuthoring(html, '<blitz-bench>', {
    portableOnly: true,
    context: 'document',
  });
  return parsed.diagnostics.map((d) => `${d.code} (${d.actual}): ${d.hint}`);
}

export async function runBlitzCase(
  benchCase: BenchCase,
  env: BlitzRunEnvironment,
  browserDoc?: Document,
): Promise<CaseRunReport> {
  const pixelRatio = env.pixelRatio ?? 1;
  const physW = Math.max(1, Math.round(benchCase.width * pixelRatio));
  const physH = Math.max(1, Math.round(benchCase.height * pixelRatio));
  const portableErrors = collectPortableErrors(benchCase.html);
  const runtimeErrors: string[] = [];
  const resources = env.resources ?? createBenchResourceLoader();

  let ui: BlitzUi | null = null;
  try {
    ui = await createBlitzUi({
      wasm: env.wasm,
      html: benchCase.html,
      width: physW,
      height: physH,
      pixelRatio,
      font: env.font,
      fontFamily: env.fontFamily ?? 'DejaVu Sans',
      portableCheck: false,
      resources,
      onError: (err) => {
        runtimeErrors.push(formatRuntimeError(err));
      },
    });
    if (env.extraFonts !== undefined) {
      for (const ef of env.extraFonts) {
        ui.addFont(ef.bytes, ef.family);
      }
    }
    return await executeLoadedBlitzCase(
      benchCase,
      env,
      ui,
      portableErrors,
      runtimeErrors,
      browserDoc,
    );
  } catch (err) {
    runtimeErrors.push(formatRuntimeError(err));
    return createFailedReport(benchCase, pixelRatio, portableErrors, runtimeErrors);
  } finally {
    if (ui !== null) {
      try {
        ui.dispose();
      } catch {
        // S24 chaos scenarios may intentionally dispose inside a callback.
      }
    }
  }
}

async function executeLoadedBlitzCase(
  benchCase: BenchCase,
  env: BlitzRunEnvironment,
  ui: BlitzUi,
  portableErrors: readonly string[],
  runtimeErrors: string[],
  browserDoc?: Document,
): Promise<CaseRunReport> {
  const pixelRatio = env.pixelRatio ?? 1;
  const metrics: Record<string, number> = {};

  if (env.safeAreaInsets !== undefined) {
    ui.setSafeAreaInsets(env.safeAreaInsets);
  }
  if (env.reducedMotion !== undefined) {
    ui.setReducedMotion(env.reducedMotion);
  }
  if (benchCase.setup !== undefined) {
    await benchCase.setup(ui.document, ui);
  }
  applyTogglesToDocument(ui.document, benchCase, env.activeToggles, ui);

  const timingState = await runPaintAndStressLoop(benchCase, env, ui, pixelRatio, metrics);
  metrics.dirtyFrames = timingState.dirtyFrames;
  metrics.idleNullFrames = timingState.idleNullFrames;
  if (timingState.gpuRasterMs !== undefined) {
    metrics.gpuRasterMs = Number(timingState.gpuRasterMs.toFixed(2));
  }
  const finalCtx: StressContext = {
    document: ui.document,
    ui,
    width: benchCase.width,
    height: benchCase.height,
    pixelRatio,
    frameIndex: timingState.lastFrameIndex,
    timeMs: timingState.lastTimeMs,
    metrics,
  };

  const assertions = await runVerifySafe(benchCase, finalCtx, runtimeErrors);
  const gpu =
    timingState.gpuTelemetry ??
    captureGpuTelemetry(ui, env.includeGpu ?? true, timingState.lastTimeMs + 16);
  const paintProfile = capturePaintProfileSafe(ui);
  const physW = Math.round(benchCase.width * pixelRatio);
  const physH = Math.round(benchCase.height * pixelRatio);
  const pixelSanity =
    timingState.lastPixels !== null
      ? analyzePixelSanity(timingState.lastPixels, physW, physH)
      : null;
  const blitzParityDiff = await captureSelfParitySafe(
    ui,
    benchCase,
    env,
    timingState.lastPixels,
    physW,
    physH,
    timingState.lastTimeMs + 32,
  );
  const differential = runBrowserDifferential(browserDoc, ui, benchCase.width, benchCase.height);
  const pixelDiff = await captureBrowserPixelDiff(
    browserDoc,
    timingState.lastPixels,
    benchCase.width,
    benchCase.height,
    pixelRatio,
  );

  return {
    caseId: benchCase.id,
    title: benchCase.title,
    category: benchCase.category,
    group: benchCase.group,
    width: benchCase.width,
    height: benchCase.height,
    pixelRatio,
    portableErrors,
    runtimeErrors,
    blitzBackend: timingState.usedWebGpu
      ? 'engine-webgpu-rhi'
      : `engine-cpu-ref (${safeCall(() => ui.paintBackend(), 'disposed')})`,
    compositorActive: safeCall(() => ui.isCompositorActive?.() ?? false, false),
    timing: summarizeTimings(
      timingState.samplesMs,
      timingState.dirtyFrames,
      timingState.idleNullFrames,
    ),
    gpu,
    paintProfile,
    metrics,
    assertions,
    geometryDiffs: differential.geometryDiffs,
    hitDiffs: differential.hitDiffs,
    hitTotalProbes: differential.hitTotalProbes,
    pixelDiff,
    blitzParityDiff,
    pixelSanity,
    blitzPixels: timingState.lastPixels,
  };
}

interface PaintLoopResult {
  readonly samplesMs: number[];
  readonly dirtyFrames: number;
  readonly idleNullFrames: number;
  readonly lastPixels: Uint8Array | null;
  readonly lastFrameIndex: number;
  readonly lastTimeMs: number;
  readonly usedWebGpu: boolean;
  readonly gpuRasterMs?: number;
  readonly gpuTelemetry?: GpuTelemetry;
}

async function runPaintAndStressLoop(
  benchCase: BenchCase,
  env: BlitzRunEnvironment,
  ui: BlitzUi,
  pixelRatio: number,
  metrics: Record<string, number>,
): Promise<PaintLoopResult> {
  const samplesMs: number[] = [];
  let dirtyFrames = 0;
  let idleNullFrames = 0;
  let lastPixels: Uint8Array | null = null;
  let usedWebGpu = false;
  let gpuRasterMs: number | undefined;
  let gpuTelemetry: GpuTelemetry | undefined;
  let lastGpuFrame: ReturnType<BlitzUi['paintGpu']> = null;
  let lastCommandBytes = 0;
  let lastImageBytes = 0;

  const desiredMode = env.renderMode ?? getPreferredRenderMode();
  const tryWebGpu =
    desiredMode === 'webgpu' && typeof navigator !== 'undefined' && 'gpu' in navigator;

  const shouldRunStress = env.runStress ?? benchCase.category === 'scenario';
  const totalSteps = shouldRunStress ? (benchCase.stressFrames ?? 0) : 0;

  const finalizeGpuReadback = async (
    frame: NonNullable<ReturnType<BlitzUi['paintGpu']>>,
    prepElapsed: number,
  ): Promise<boolean> => {
    const readback = await rasterizeUiGpuFrame(frame);
    if (readback === null) return false;
    usedWebGpu = true;
    gpuRasterMs = readback.gpuRasterMs;
    lastPixels = readback.rgba;
    samplesMs.push(prepElapsed + readback.gpuRasterMs);
    gpuTelemetry = {
      attempted: true,
      succeeded: true,
      executedOnGpu: true,
      gpuRasterMs: Number(readback.gpuRasterMs.toFixed(2)),
      adapterLabel: readback.adapterLabel,
      passCount: frame.passes.length,
      imageCount: frame.images.length,
      commandBytes: lastCommandBytes,
      imageBytes: lastImageBytes,
    };
    return true;
  };

  const paintOne = async (timeMs: number, capturePixels: boolean): Promise<void> => {
    if (tryWebGpu) {
      const start = performance.now();
      const frame = ui.paintGpu(timeMs);
      const prepElapsed = performance.now() - start;
      if (frame === null) {
        samplesMs.push(prepElapsed);
        idleNullFrames += 1;
        return;
      }
      dirtyFrames += 1;
      lastGpuFrame = frame;
      let commandBytes = 0;
      for (const pass of frame.passes) commandBytes += pass.instances.byteLength;
      let imageBytes = 0;
      for (const img of frame.images) imageBytes += img.data.byteLength;
      lastCommandBytes = commandBytes;
      lastImageBytes = imageBytes;

      if (capturePixels) {
        if (await finalizeGpuReadback(frame, prepElapsed)) return;
      } else {
        samplesMs.push(prepElapsed);
        gpuTelemetry = {
          attempted: true,
          succeeded: true,
          executedOnGpu: usedWebGpu,
          passCount: frame.passes.length,
          imageCount: frame.images.length,
          commandBytes,
          imageBytes,
        };
        return;
      }
    }

    const start = performance.now();
    const bytes = ui.paint(timeMs);
    const elapsed = performance.now() - start;
    samplesMs.push(elapsed);
    if (bytes !== null) {
      dirtyFrames += 1;
      lastPixels = bytes;
    } else {
      idleNullFrames += 1;
    }
  };

  await paintOne(0, totalSteps === 0);

  let lastTimeMs = 0;
  let lastFrameIndex = 0;

  for (let frame = 1; frame <= totalSteps; frame += 1) {
    lastFrameIndex = frame;
    lastTimeMs = frame * 16;
    if (benchCase.step !== undefined) {
      await benchCase.step({
        document: ui.document,
        ui,
        width: benchCase.width,
        height: benchCase.height,
        pixelRatio,
        frameIndex: frame,
        timeMs: lastTimeMs,
        metrics,
      });
    }
    await paintOne(lastTimeMs, frame === totalSteps);
  }

  if (tryWebGpu && lastPixels === null && lastGpuFrame !== null) {
    await finalizeGpuReadback(lastGpuFrame, 0);
  }

  return {
    samplesMs,
    dirtyFrames,
    idleNullFrames,
    lastPixels,
    lastFrameIndex,
    lastTimeMs,
    usedWebGpu,
    ...(gpuRasterMs === undefined ? {} : { gpuRasterMs }),
    ...(gpuTelemetry === undefined ? {} : { gpuTelemetry }),
  };
}

async function runVerifySafe(
  benchCase: BenchCase,
  ctx: StressContext,
  runtimeErrors: string[],
): Promise<readonly AssertionResult[]> {
  if (benchCase.verify === undefined) return [];
  try {
    return await benchCase.verify(ctx);
  } catch (err) {
    runtimeErrors.push(`verify() threw: ${err instanceof Error ? err.message : String(err)}`);
    return [
      {
        id: `${benchCase.id}-verify-crash`,
        label: 'Scenario verification execution',
        passed: false,
        severity: 'critical',
        detail: err instanceof Error ? err.message : String(err),
      },
    ];
  }
}

function captureGpuTelemetry(ui: BlitzUi, includeGpu: boolean, timeMs: number): GpuTelemetry {
  if (!includeGpu) {
    return {
      attempted: false,
      succeeded: false,
      passCount: 0,
      imageCount: 0,
      commandBytes: 0,
      imageBytes: 0,
    };
  }

  try {
    const frame = ui.paintGpu(timeMs);
    if (frame === null) {
      return {
        attempted: true,
        succeeded: true,
        passCount: 0,
        imageCount: 0,
        commandBytes: 0,
        imageBytes: 0,
      };
    }
    let commandBytes = 0;
    for (const pass of frame.passes) {
      commandBytes += pass.instances.byteLength;
    }
    let imageBytes = 0;
    for (const img of frame.images) {
      imageBytes += img.data.byteLength;
    }
    return {
      attempted: true,
      succeeded: true,
      passCount: frame.passes.length,
      imageCount: frame.images.length,
      commandBytes,
      imageBytes,
    };
  } catch (err) {
    return {
      attempted: true,
      succeeded: false,
      passCount: 0,
      imageCount: 0,
      commandBytes: 0,
      imageBytes: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function capturePaintProfileSafe(ui: BlitzUi): PaintProfileSnapshot | null {
  try {
    return ui.paintProfile?.() ?? null;
  } catch {
    return null;
  }
}

async function captureSelfParitySafe(
  ui: BlitzUi,
  benchCase: BenchCase,
  env: BlitzRunEnvironment,
  basePixels: Uint8Array | null,
  width: number,
  height: number,
  timeMs: number,
): Promise<PixelDiffStats | null> {
  if (!(env.includeSelfParity ?? false) || basePixels === null) return null;
  try {
    if (ui.setCompositorEnabled !== undefined && ui.isCompositorActive?.()) {
      ui.setCompositorEnabled(false);
      const fullScene = ui.paint(timeMs);
      ui.setCompositorEnabled(true);
      if (fullScene !== null) return compareRgba(basePixels, fullScene, width, height, 4, true);
    }
    const cleanUi = await createBlitzUi({
      wasm: env.wasm,
      html: benchCase.html,
      width,
      height,
      pixelRatio: env.pixelRatio ?? 1,
      font: env.font,
      fontFamily: env.fontFamily ?? 'DejaVu Sans',
      portableCheck: false,
      resources: env.resources ?? createBenchResourceLoader(),
      onError: () => {},
    });
    try {
      if (env.extraFonts !== undefined) {
        for (const ef of env.extraFonts) {
          cleanUi.addFont(ef.bytes, ef.family);
        }
      }
      if (benchCase.setup !== undefined) await benchCase.setup(cleanUi.document, cleanUi);
      applyTogglesToDocument(cleanUi.document, benchCase, env.activeToggles, cleanUi);
      const cleanPixels = cleanUi.paint(0);
      if (cleanPixels === null) return null;
      return compareRgba(basePixels, cleanPixels, width, height, 4, true);
    } finally {
      cleanUi.dispose();
    }
  } catch {
    return null;
  }
}

function prepareXhtmlCloneForRaster(browserDoc: Document): HTMLElement | null {
  const root = browserDoc.documentElement;
  if (root === null) return null;
  const clone = root.cloneNode(true) as HTMLElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');

  for (const bad of Array.from(clone.querySelectorAll('script, link, iframe, video, audio'))) {
    bad.remove();
  }

  const srcInputs = Array.from(browserDoc.querySelectorAll('input'));
  const dstInputs = Array.from(clone.querySelectorAll('input'));
  for (let i = 0; i < srcInputs.length && i < dstInputs.length; i += 1) {
    const s = srcInputs[i];
    const d = dstInputs[i];
    if (s !== undefined && d !== undefined) {
      d.setAttribute('value', s.value);
      if (s.checked) d.setAttribute('checked', 'checked');
      else d.removeAttribute('checked');
    }
  }

  const srcHosts = Array.from(browserDoc.querySelectorAll('*'));
  const dstHosts = Array.from(clone.querySelectorAll('*'));
  for (let i = 0; i < srcHosts.length && i < dstHosts.length; i += 1) {
    const sh = srcHosts[i]?.shadowRoot;
    const dh = dstHosts[i];
    if (sh !== null && sh !== undefined && dh !== undefined) {
      dh.innerHTML = sh.innerHTML;
    }
  }

  for (const img of Array.from(clone.querySelectorAll('img'))) {
    const src = img.getAttribute('src') ?? '';
    if (src.startsWith('https://blitz-bench.local/')) {
      const dataUrl = resolveBenchUrlToDataUrl(src);
      if (dataUrl !== null) img.setAttribute('src', dataUrl);
      else img.removeAttribute('src');
    } else if (!src.startsWith('data:')) {
      img.removeAttribute('src');
    }
  }
  return clone;
}

export async function captureBrowserPixelDiff(
  browserDoc: Document | undefined,
  blitzPixels: Uint8Array | null,
  width: number,
  height: number,
  pixelRatio: number,
): Promise<PixelDiffStats | null> {
  if (browserDoc === undefined || blitzPixels === null || typeof XMLSerializer === 'undefined') {
    return null;
  }
  try {
    const physW = Math.round(width * pixelRatio);
    const physH = Math.round(height * pixelRatio);
    const clone = prepareXhtmlCloneForRaster(browserDoc);
    if (clone === null) return null;

    const xmlDoc = document.implementation.createDocument(
      'http://www.w3.org/1999/xhtml',
      'html',
      null,
    );
    const imported = xmlDoc.importNode(clone, true);
    xmlDoc.replaceChild(imported, xmlDoc.documentElement);
    const xhtml = new XMLSerializer().serializeToString(xmlDoc.documentElement);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${physW}" height="${physH}"><foreignObject width="${width}" height="${height}" transform="scale(${pixelRatio})">${xhtml}</foreignObject></svg>`;
    const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('SVG foreignObject rasterization failed'));
      img.src = svgUrl;
    });

    const canvas = document.createElement('canvas');
    canvas.width = physW;
    canvas.height = physH;
    const ctx = canvas.getContext('2d');
    if (ctx === null) return null;
    ctx.drawImage(img, 0, 0, physW, physH);
    const browserRgba = ctx.getImageData(0, 0, physW, physH).data;
    return compareRgba(browserRgba, blitzPixels, physW, physH, 6, true);
  } catch {
    return null;
  }
}

function runBrowserDifferential(
  browserDoc: Document | undefined,
  ui: BlitzUi,
  width: number,
  height: number,
): {
  geometryDiffs: readonly GeometryDiffItem[];
  hitDiffs: readonly HitDiffItem[];
  hitTotalProbes: number;
} {
  if (browserDoc === undefined) {
    return { geometryDiffs: [], hitDiffs: [], hitTotalProbes: 0 };
  }
  let geometryDiffs: readonly GeometryDiffItem[] = [];
  try {
    const browserGeom = captureGeometry(browserDoc);
    const blitzGeom = captureGeometry(ui.document);
    geometryDiffs = diffGeometry(browserGeom, blitzGeom, 2);
  } catch {
    geometryDiffs = [];
  }
  try {
    const hitScan = scanHitMatrix(browserDoc, ui, width, height, 24);
    return {
      geometryDiffs,
      hitDiffs: hitScan.diffs,
      hitTotalProbes: hitScan.totalProbes,
    };
  } catch {
    return { geometryDiffs, hitDiffs: [], hitTotalProbes: 0 };
  }
}

function formatRuntimeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause === undefined) return err.message;
  const causeText = cause instanceof Error ? cause.message : String(cause);
  return `${err.message} (cause: ${causeText})`;
}

function safeCall<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function createFailedReport(
  benchCase: BenchCase,
  pixelRatio: number,
  portableErrors: readonly string[],
  runtimeErrors: readonly string[],
): CaseRunReport {
  return {
    caseId: benchCase.id,
    title: benchCase.title,
    category: benchCase.category,
    group: benchCase.group,
    width: benchCase.width,
    height: benchCase.height,
    pixelRatio,
    portableErrors,
    runtimeErrors,
    blitzBackend: 'error',
    compositorActive: false,
    timing: summarizeTimings([], 0, 0),
    gpu: {
      attempted: false,
      succeeded: false,
      passCount: 0,
      imageCount: 0,
      commandBytes: 0,
      imageBytes: 0,
    },
    paintProfile: null,
    metrics: {},
    assertions: [],
    geometryDiffs: [],
    hitDiffs: [],
    hitTotalProbes: 0,
    pixelDiff: null,
    blitzParityDiff: null,
    pixelSanity: null,
    blitzPixels: null,
  };
}
