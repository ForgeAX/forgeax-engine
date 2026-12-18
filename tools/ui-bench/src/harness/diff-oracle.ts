import type { BlitzUi } from '@forgeax/engine-ui-blitz';
import type {
  FrameTimingStats,
  GeometryDiffItem,
  GeometrySnapshot,
  HitDiffItem,
  PixelDiffStats,
  PixelHotspot,
  PixelSanityReport,
} from './types.ts';

export function analyzePixelSanity(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): PixelSanityReport {
  const totalPixels = Math.max(1, width * height);
  const len = Math.min(rgba.length, totalPixels * 4);
  const stride = Math.max(1, Math.floor(totalPixels / 4096));
  const uniqueColors = new Set<number>();
  let nonTransparentPixels = 0;
  let lumaSum = 0;
  let sampled = 0;

  for (let px = 0; px < totalPixels; px += stride) {
    const i = px * 4;
    if (i + 3 >= len) break;
    const r = rgba[i] ?? 0;
    const g = rgba[i + 1] ?? 0;
    const b = rgba[i + 2] ?? 0;
    const a = rgba[i + 3] ?? 0;
    if (a > 0) nonTransparentPixels += 1;
    lumaSum += r * 0.299 + g * 0.587 + b * 0.114;
    sampled += 1;
    if (uniqueColors.size < 256) {
      const quantized = ((r >> 3) << 15) | ((g >> 3) << 10) | ((b >> 3) << 5) | (a >> 3);
      uniqueColors.add(quantized);
    }
  }

  return {
    nonTransparentPixels,
    uniqueColorSampleCount: uniqueColors.size,
    isBlankOrSolid: nonTransparentPixels === 0 || uniqueColors.size <= 1,
    meanLuma: round2(sampled > 0 ? lumaSum / sampled : 0),
  };
}

function computeTileIndex(
  px: number,
  width: number,
  height: number,
  gridCols: number,
  gridRows: number,
): number {
  const x = px % width;
  const y = Math.floor(px / width);
  return (
    Math.min(gridRows - 1, Math.floor((y * gridRows) / height)) * gridCols +
    Math.min(gridCols - 1, Math.floor((x * gridCols) / width))
  );
}

function measurePixelDelta(
  a: Uint8Array | Uint8ClampedArray,
  b: Uint8Array | Uint8ClampedArray,
  i: number,
): { maxPx: number; meanDelta: number; sqErr: number; ar: number; ag: number; ab: number } {
  const ar = a[i] ?? 0;
  const ag = a[i + 1] ?? 0;
  const ab = a[i + 2] ?? 0;
  const aa = a[i + 3] ?? 0;
  const dr = Math.abs(ar - (b[i] ?? 0));
  const dg = Math.abs(ag - (b[i + 1] ?? 0));
  const db = Math.abs(ab - (b[i + 2] ?? 0));
  const da = Math.abs(aa - (b[i + 3] ?? 0));
  return {
    maxPx: Math.max(dr, dg, db, da),
    meanDelta: (dr + dg + db + da) / 4,
    sqErr: (dr * dr + dg * dg + db * db + da * da) / 4,
    ar,
    ag,
    ab,
  };
}

function writeDiffVisuals(
  heatmap: Uint8ClampedArray | undefined,
  noise: Uint8ClampedArray | undefined,
  offset: number,
  sample: { ar: number; ag: number; ab: number; maxPx: number },
  isDiff: boolean,
): void {
  if (heatmap !== undefined) {
    writeHeatmapPixel(heatmap, offset, sample.ar, sample.ag, sample.ab, sample.maxPx, isDiff);
  }
  if (noise !== undefined) {
    writeNoisePixel(noise, offset, sample.maxPx);
  }
}

export function compareRgba(
  a: Uint8Array | Uint8ClampedArray,
  b: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  channelThreshold = 4,
  buildHeatmap = false,
): PixelDiffStats {
  const totalPixels = Math.max(1, width * height);
  const len = Math.min(a.length, b.length, totalPixels * 4);
  const heatmap = buildHeatmap ? new Uint8ClampedArray(totalPixels * 4) : undefined;
  const noise = buildHeatmap ? new Uint8ClampedArray(totalPixels * 4) : undefined;
  const gridCols = 8;
  const gridRows = 8;
  const tileDiffs = new Uint32Array(gridCols * gridRows);
  const tileCounts = new Uint32Array(gridCols * gridRows);
  const tileMax = new Uint16Array(gridCols * gridRows);

  let diffPixels = 0;
  let exactPixels = 0;
  let closePixels = 0;
  let maxChannelDelta = 0;
  let sumDelta = 0;
  let sqErrSum = 0;

  for (let px = 0; px < totalPixels; px += 1) {
    const i = px * 4;
    if (i + 3 >= len) break;
    const sample = measurePixelDelta(a, b, i);
    maxChannelDelta = Math.max(maxChannelDelta, sample.maxPx);
    exactPixels += sample.maxPx === 0 ? 1 : 0;
    closePixels += sample.maxPx <= 4 ? 1 : 0;
    sumDelta += sample.meanDelta;
    sqErrSum += sample.sqErr;

    const tileIdx = computeTileIndex(px, width, height, gridCols, gridRows);
    tileCounts[tileIdx] = (tileCounts[tileIdx] ?? 0) + 1;
    tileMax[tileIdx] = Math.max(tileMax[tileIdx] ?? 0, sample.maxPx);

    const isDiff = sample.maxPx > channelThreshold;
    if (isDiff) {
      diffPixels += 1;
      tileDiffs[tileIdx] = (tileDiffs[tileIdx] ?? 0) + 1;
    }
    writeDiffVisuals(heatmap, noise, i, sample, isDiff);
  }

  const meanAbsDelta = sumDelta / totalPixels;
  const mse = sqErrSum / totalPixels;
  const rmse = Math.sqrt(mse);
  const psnrDb = mse <= 1e-6 ? 99.99 : round2(20 * Math.log10(255 / rmse));
  const hotspots = buildHotspots(tileDiffs, tileCounts, tileMax, width, height, gridCols, gridRows);

  return {
    width,
    height,
    totalPixels,
    diffPixels,
    diffPercent: Number(((diffPixels / totalPixels) * 100).toFixed(3)),
    exactMatchPercent: Number(((exactPixels / totalPixels) * 100).toFixed(2)),
    closeMatchPercent: Number(((closePixels / totalPixels) * 100).toFixed(2)),
    similarityPercent: Number((Math.max(0, 1 - meanAbsDelta / 255) * 100).toFixed(2)),
    maxChannelDelta,
    meanAbsDelta: Number(meanAbsDelta.toFixed(3)),
    rmse: round2(rmse),
    psnrDb,
    hotspots,
    ...(heatmap !== undefined ? { heatmapRgba: heatmap } : {}),
    ...(noise !== undefined ? { noiseRgba: noise } : {}),
  };
}

function buildHotspots(
  tileDiffs: Uint32Array,
  tileCounts: Uint32Array,
  tileMax: Uint16Array,
  width: number,
  height: number,
  cols: number,
  rows: number,
): PixelHotspot[] {
  const tileW = Math.max(1, Math.ceil(width / cols));
  const tileH = Math.max(1, Math.ceil(height / rows));
  const hotspots: PixelHotspot[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const idx = r * cols + c;
      const count = tileCounts[idx] ?? 0;
      const diffs = tileDiffs[idx] ?? 0;
      if (count === 0 || diffs === 0) continue;
      hotspots.push({
        x: c * tileW,
        y: r * tileH,
        width: Math.min(tileW, width - c * tileW),
        height: Math.min(tileH, height - r * tileH),
        diffPercent: round2((diffs / count) * 100),
        maxDelta: tileMax[idx] ?? 0,
      });
    }
  }
  hotspots.sort((lhs, rhs) => rhs.diffPercent - lhs.diffPercent);
  return hotspots.slice(0, 5);
}

function writeHeatmapPixel(
  out: Uint8ClampedArray,
  offset: number,
  r: number,
  g: number,
  b: number,
  maxDelta: number,
  isDiff: boolean,
): void {
  if (!isDiff) {
    const lum = Math.round((r * 0.299 + g * 0.587 + b * 0.114) * 0.35);
    out[offset] = lum;
    out[offset + 1] = lum;
    out[offset + 2] = lum + 12;
    out[offset + 3] = 255;
    return;
  }
  const intensity = Math.min(255, 110 + maxDelta * 2);
  out[offset] = intensity;
  out[offset + 1] = maxDelta > 64 ? 48 : 196;
  out[offset + 2] = maxDelta > 64 ? 96 : 64;
  out[offset + 3] = 255;
}

function writeNoisePixel(out: Uint8ClampedArray, offset: number, maxDelta: number): void {
  if (maxDelta === 0) {
    out[offset] = 7;
    out[offset + 1] = 11;
    out[offset + 2] = 18;
    out[offset + 3] = 255;
    return;
  }
  if (maxDelta <= 4) {
    out[offset] = 34;
    out[offset + 1] = 211;
    out[offset + 2] = 238;
    out[offset + 3] = 255;
    return;
  }
  if (maxDelta <= 24) {
    out[offset] = 250;
    out[offset + 1] = 204;
    out[offset + 2] = 21;
    out[offset + 3] = 255;
    return;
  }
  if (maxDelta <= 80) {
    out[offset] = 251;
    out[offset + 1] = 146;
    out[offset + 2] = 60;
    out[offset + 3] = 255;
    return;
  }
  out[offset] = 244;
  out[offset + 1] = 63;
  out[offset + 2] = 94;
  out[offset + 3] = 255;
}

export function describeElementTarget(el: Element | null): string {
  if (el === null) return 'null';
  const part = el.getAttribute('data-ui-part');
  const id = el.getAttribute('id');
  const tag = el.tagName.toLowerCase();
  if (id !== null && id.length > 0) return `${tag}#${id}`;
  if (part !== null && part.length > 0) return `${tag}[data-ui-part=${part}]`;
  return tag;
}

export function captureGeometry(doc: Document): GeometrySnapshot[] {
  const nodes = doc.querySelectorAll('[id], [data-ui-part]');
  const results: GeometrySnapshot[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (el === undefined) continue;
    const key = describeElementTarget(el);
    if (seen.has(key)) continue;
    seen.add(key);
    let rect: DOMRect;
    let clientWidth: number;
    let clientHeight: number;
    let scrollWidth: number;
    let scrollHeight: number;
    try {
      rect = el.getBoundingClientRect();
      clientWidth = el.clientWidth;
      clientHeight = el.clientHeight;
      scrollWidth = el.scrollWidth;
      scrollHeight = el.scrollHeight;
    } catch {
      // Non-rendered/non-layout elements (e.g. <defs>, <template>, <datalist>) may not expose a layout box.
      continue;
    }
    results.push({
      key,
      tag: el.tagName.toLowerCase(),
      x: round2(rect.left),
      y: round2(rect.top),
      width: round2(rect.width),
      height: round2(rect.height),
      clientWidth,
      clientHeight,
      scrollWidth,
      scrollHeight,
    });
  }
  return results;
}

export function diffGeometry(
  browser: readonly GeometrySnapshot[],
  blitz: readonly GeometrySnapshot[],
  tolerancePx = 1.5,
): GeometryDiffItem[] {
  const blitzByKey = new Map<string, GeometrySnapshot>();
  for (const item of blitz) blitzByKey.set(item.key, item);
  const diffs: GeometryDiffItem[] = [];

  for (const br of browser) {
    const bl = blitzByKey.get(br.key);
    if (bl === undefined) continue;
    const dx = round2(bl.x - br.x);
    const dy = round2(bl.y - br.y);
    const dw = round2(bl.width - br.width);
    const dh = round2(bl.height - br.height);
    const dScrollW = bl.scrollWidth - br.scrollWidth;
    const dScrollH = bl.scrollHeight - br.scrollHeight;
    const maxDelta = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dw), Math.abs(dh));
    if (maxDelta > tolerancePx) {
      diffs.push({
        key: br.key,
        tag: br.tag,
        dx,
        dy,
        dw,
        dh,
        dScrollW,
        dScrollH,
        maxDelta: round2(maxDelta),
        browser: br,
        blitz: bl,
      });
    }
  }
  diffs.sort((lhs, rhs) => rhs.maxDelta - lhs.maxDelta);
  return diffs;
}

export function scanHitMatrix(
  browserDoc: Document,
  blitzUi: BlitzUi,
  width: number,
  height: number,
  stepPx = 24,
): { totalProbes: number; diffs: HitDiffItem[] } {
  const step = Math.max(8, stepPx);
  const diffs: HitDiffItem[] = [];
  let totalProbes = 0;

  for (let y = Math.floor(step / 2); y < height; y += step) {
    for (let x = Math.floor(step / 2); x < width; x += step) {
      totalProbes += 1;
      const brTarget = describeElementTarget(browserDoc.elementFromPoint(x, y));
      const blTarget = describeElementTarget(blitzUi.document.elementFromPoint(x, y));
      if (brTarget !== blTarget) {
        diffs.push({ x, y, browserTarget: brTarget, blitzTarget: blTarget });
      }
    }
  }
  return { totalProbes, diffs };
}

export function summarizeTimings(
  samplesMs: readonly number[],
  dirtyFrames: number,
  idleNullFrames: number,
): FrameTimingStats {
  if (samplesMs.length === 0) {
    return {
      samplesMs: [],
      minMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      meanMs: 0,
      dirtyFrames,
      idleNullFrames,
    };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  let sum = 0;
  for (const s of sorted) sum += s;
  return {
    samplesMs,
    minMs: round2(sorted[0] ?? 0),
    p50Ms: round2(percentile(sorted, 0.5)),
    p95Ms: round2(percentile(sorted, 0.95)),
    p99Ms: round2(percentile(sorted, 0.99)),
    maxMs: round2(sorted[sorted.length - 1] ?? 0),
    meanMs: round2(sum / sorted.length),
    dirtyFrames,
    idleNullFrames,
  };
}

function percentile(sorted: readonly number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * ratio)));
  return sorted[idx] ?? 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
