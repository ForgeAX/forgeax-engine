import type { CaseRunReport } from '../harness/types.ts';
import { tx } from './i18n.ts';

export type LoupeCanvasKind = 'blitz' | 'heatmap' | 'noise';

const GRID_SIZE = 9;
const GRID_HALF = 4;
const CELL_PX = 22;
const CANVAS_PX = GRID_SIZE * CELL_PX;

interface LoupeDom {
  readonly root: HTMLDivElement;
  readonly browserCol: HTMLDivElement;
  readonly browserCanvas: HTMLCanvasElement;
  readonly browserLbl: HTMLSpanElement;
  readonly blitzCanvas: HTMLCanvasElement;
  readonly blitzLbl: HTMLSpanElement;
  readonly diffCol: HTMLDivElement;
  readonly diffCanvas: HTMLCanvasElement;
  readonly diffLbl: HTMLSpanElement;
  readonly coordEl: HTMLSpanElement;
  readonly deltaEl: HTMLSpanElement;
  readonly browserSwatch: HTMLSpanElement;
  readonly browserHex: HTMLSpanElement;
  readonly blitzSwatch: HTMLSpanElement;
  readonly blitzHex: HTMLSpanElement;
  readonly browserRow: HTMLSpanElement;
}

const LOUPE_STORAGE_KEY = 'forgeax.uiBench.pixelLoupe';
let loupeDom: LoupeDom | null = null;
let loupeEnabled = readInitialLoupeEnabled();
const loupeListeners = new Set<(enabled: boolean) => void>();

function readInitialLoupeEnabled(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(LOUPE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function syncLoupeRootClass(): void {
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('is-loupe-enabled', loupeEnabled);
  }
}

syncLoupeRootClass();

export function isPixelLoupeEnabled(): boolean {
  return loupeEnabled;
}

export function setPixelLoupeEnabled(enabled: boolean): void {
  if (loupeEnabled === enabled) return;
  loupeEnabled = enabled;
  syncLoupeRootClass();
  try {
    localStorage.setItem(LOUPE_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  if (!enabled) hidePixelLoupe();
  for (const listener of loupeListeners) listener(enabled);
}

export function onPixelLoupeChange(listener: (enabled: boolean) => void): () => void {
  loupeListeners.add(listener);
  return () => loupeListeners.delete(listener);
}

function makeGridCol(label: string): {
  readonly col: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  readonly lbl: HTMLSpanElement;
} {
  const col = document.createElement('div');
  col.className = 'st-loupe-col';
  const canvas = document.createElement('canvas');
  canvas.width = CANVAS_PX;
  canvas.height = CANVAS_PX;
  canvas.className = 'st-loupe-grid';
  const lbl = document.createElement('span');
  lbl.className = 'st-loupe-col-lbl';
  lbl.textContent = label;
  col.append(canvas, lbl);
  return { col, canvas, lbl };
}

function ensureLoupeDom(): LoupeDom {
  if (loupeDom !== null) return loupeDom;

  const root = document.createElement('div');
  root.className = 'st-pixel-loupe';
  root.hidden = true;

  const grids = document.createElement('div');
  grids.className = 'st-loupe-grids';
  const br = makeGridCol(tx('Browser', '浏览器'));
  const bl = makeGridCol('ForgeAX');
  const df = makeGridCol(tx('Noise', '噪点图'));
  grids.append(br.col, bl.col, df.col);

  const meta = document.createElement('div');
  meta.className = 'st-loupe-meta';

  const topRow = document.createElement('div');
  topRow.className = 'st-loupe-row';
  const coordEl = document.createElement('span');
  coordEl.className = 'st-loupe-coord';
  const deltaEl = document.createElement('span');
  deltaEl.className = 'st-loupe-delta';
  topRow.append(coordEl, deltaEl);

  const swatchRow = document.createElement('div');
  swatchRow.className = 'st-loupe-swatches';

  const browserRow = document.createElement('span');
  browserRow.className = 'st-loupe-chip';
  const browserSwatch = document.createElement('span');
  browserSwatch.className = 'st-loupe-swatch';
  const browserHex = document.createElement('span');
  browserRow.append(browserSwatch, browserHex);

  const blitzRow = document.createElement('span');
  blitzRow.className = 'st-loupe-chip';
  const blitzSwatch = document.createElement('span');
  blitzSwatch.className = 'st-loupe-swatch';
  const blitzHex = document.createElement('span');
  blitzRow.append(blitzSwatch, blitzHex);

  swatchRow.append(browserRow, blitzRow);
  meta.append(topRow, swatchRow);
  root.append(grids, meta);
  document.body.append(root);

  window.addEventListener('scroll', hidePixelLoupe, true);
  window.addEventListener('wheel', hidePixelLoupe, { capture: true, passive: true });
  window.addEventListener('pointerdown', hidePixelLoupe, true);
  window.addEventListener('blur', hidePixelLoupe);

  loupeDom = {
    root,
    browserCol: br.col,
    browserCanvas: br.canvas,
    browserLbl: br.lbl,
    blitzCanvas: bl.canvas,
    blitzLbl: bl.lbl,
    diffCol: df.col,
    diffCanvas: df.canvas,
    diffLbl: df.lbl,
    coordEl,
    deltaEl,
    browserSwatch,
    browserHex,
    blitzSwatch,
    blitzHex,
    browserRow,
  };
  return loupeDom;
}

function toHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function drawZoomGrid(
  canvas: HTMLCanvasElement,
  pixels: Uint8Array | Uint8ClampedArray,
  imgW: number,
  imgH: number,
  cx: number,
  cy: number,
): void {
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;
  ctx.clearRect(0, 0, CANVAS_PX, CANVAS_PX);

  for (let gy = 0; gy < GRID_SIZE; gy += 1) {
    const sy = cy + gy - GRID_HALF;
    for (let gx = 0; gx < GRID_SIZE; gx += 1) {
      const sx = cx + gx - GRID_HALF;
      const x = gx * CELL_PX;
      const y = gy * CELL_PX;
      ctx.fillStyle = (gx + gy) % 2 === 0 ? '#151922' : '#1f2533';
      ctx.fillRect(x, y, CELL_PX, CELL_PX);
      if (sx >= 0 && sy >= 0 && sx < imgW && sy < imgH) {
        const idx = (sy * imgW + sx) * 4;
        if (idx + 3 < pixels.length) {
          const r = pixels[idx] ?? 0;
          const g = pixels[idx + 1] ?? 0;
          const b = pixels[idx + 2] ?? 0;
          const a = (pixels[idx + 3] ?? 255) / 255;
          ctx.fillStyle = `rgba(${r},${g},${b},${a})`;
          ctx.fillRect(x, y, CELL_PX, CELL_PX);
        }
      }
    }
  }

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 1; i < GRID_SIZE; i += 1) {
    const p = i * CELL_PX + 0.5;
    ctx.moveTo(p, 0);
    ctx.lineTo(p, CANVAS_PX);
    ctx.moveTo(0, p);
    ctx.lineTo(CANVAS_PX, p);
  }
  ctx.stroke();

  const mid = GRID_HALF * CELL_PX;
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 3;
  ctx.strokeRect(mid - 0.5, mid - 0.5, CELL_PX + 1, CELL_PX + 1);
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2;
  ctx.strokeRect(mid + 1, mid + 1, CELL_PX - 2, CELL_PX - 2);
}

function deltaTierClass(maxD: number): string {
  if (maxD === 0) return 'tier-exact';
  if (maxD <= 4) return 'tier-tiny';
  if (maxD <= 24) return 'tier-mild';
  if (maxD <= 80) return 'tier-med';
  return 'tier-high';
}

function positionLoupe(root: HTMLDivElement, clientX: number, clientY: number): void {
  const w = root.offsetWidth || 640;
  const h = root.offsetHeight || 290;
  const gap = 20;
  let left = clientX + gap;
  let top = clientY + gap;
  if (left + w > window.innerWidth - 10) left = clientX - w - gap;
  if (top + h > window.innerHeight - 10) top = clientY - h - gap;
  root.style.left = `${Math.max(8, Math.round(left))}px`;
  root.style.top = `${Math.max(8, Math.round(top))}px`;
}

function resolveDiffBuffer(
  report: CaseRunReport,
  kind: LoupeCanvasKind,
): Uint8ClampedArray | null {
  if (kind === 'noise') return report.pixelDiff?.noiseRgba ?? null;
  if (kind === 'heatmap') return report.pixelDiff?.heatmapRgba ?? null;
  return null;
}

interface LoupeProbe {
  readonly imgW: number;
  readonly imgH: number;
  readonly px: number;
  readonly py: number;
  readonly blitzPixels: Uint8Array;
  readonly browserPixels: Uint8ClampedArray | null;
}

function readRgbaAt(
  pixels: Uint8Array | Uint8ClampedArray,
  idx: number,
): readonly [number, number, number, number] {
  return [pixels[idx] ?? 0, pixels[idx + 1] ?? 0, pixels[idx + 2] ?? 0, pixels[idx + 3] ?? 255];
}

function resolveLoupeProbe(
  canvas: HTMLCanvasElement,
  report: CaseRunReport,
  clientX: number,
  clientY: number,
): LoupeProbe | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || report.blitzPixels === null) return null;
  const imgW = Math.max(1, Math.round(report.width * report.pixelRatio));
  const imgH = Math.max(1, Math.round(report.height * report.pixelRatio));
  const minBytes = imgW * imgH * 4;
  if (report.blitzPixels.length < minBytes) return null;

  const px = Math.max(0, Math.min(imgW - 1, Math.floor(((clientX - rect.left) / rect.width) * imgW)));
  const py = Math.max(0, Math.min(imgH - 1, Math.floor(((clientY - rect.top) / rect.height) * imgH)));
  const rawBrowser = report.browserPixels ?? null;
  const browserPixels = rawBrowser !== null && rawBrowser.length >= minBytes ? rawBrowser : null;
  return { imgW, imgH, px, py, blitzPixels: report.blitzPixels, browserPixels };
}

function renderLoupeGrids(
  dom: LoupeDom,
  probe: LoupeProbe,
  report: CaseRunReport,
  kind: LoupeCanvasKind,
): void {
  dom.browserLbl.textContent = tx('Browser', '浏览器');
  dom.blitzLbl.textContent = 'ForgeAX';

  const hasBrowser = probe.browserPixels !== null;
  dom.browserCol.hidden = !hasBrowser;
  dom.browserRow.hidden = !hasBrowser;
  if (probe.browserPixels !== null) {
    drawZoomGrid(dom.browserCanvas, probe.browserPixels, probe.imgW, probe.imgH, probe.px, probe.py);
  }

  drawZoomGrid(dom.blitzCanvas, probe.blitzPixels, probe.imgW, probe.imgH, probe.px, probe.py);

  const diffBuf = resolveDiffBuffer(report, kind);
  const showDiff = diffBuf !== null && diffBuf.length >= probe.imgW * probe.imgH * 4;
  dom.diffCol.hidden = !showDiff;
  if (showDiff && diffBuf !== null) {
    dom.diffLbl.textContent = kind === 'noise' ? tx('Noise', '噪点图') : tx('Heatmap', '热力图');
    drawZoomGrid(dom.diffCanvas, diffBuf, probe.imgW, probe.imgH, probe.px, probe.py);
  }
}

function renderLoupeReadout(dom: LoupeDom, probe: LoupeProbe): void {
  const idx = (probe.py * probe.imgW + probe.px) * 4;
  const [r, g, b, a] = readRgbaAt(probe.blitzPixels, idx);
  dom.blitzSwatch.style.background = `rgba(${r},${g},${b},${a / 255})`;
  dom.blitzHex.textContent = `ForgeAX ${toHex(r, g, b)}`;
  dom.coordEl.textContent = `(${probe.px}, ${probe.py})`;

  if (probe.browserPixels === null) {
    dom.deltaEl.className = 'st-loupe-delta';
    dom.deltaEl.textContent = `RGBA(${r},${g},${b},${a})`;
    return;
  }

  const [brR, brG, brB, brA] = readRgbaAt(probe.browserPixels, idx);
  const dr = Math.abs(brR - r);
  const dg = Math.abs(brG - g);
  const db = Math.abs(brB - b);
  const da = Math.abs(brA - a);
  const maxD = Math.max(dr, dg, db, da);
  const sim = ((1 - (dr + dg + db + da) / (4 * 255)) * 100).toFixed(1);
  dom.browserSwatch.style.background = `rgba(${brR},${brG},${brB},${brA / 255})`;
  dom.browserHex.textContent = `${tx('Browser', '浏览器')} ${toHex(brR, brG, brB)}`;
  dom.deltaEl.className = `st-loupe-delta ${deltaTierClass(maxD)}`;
  dom.deltaEl.textContent = tx(`Δ${maxD} · ${sim}%`, `色差 Δ${maxD} · ${sim}%`);
}

export function showPixelLoupe(
  canvas: HTMLCanvasElement,
  report: CaseRunReport,
  clientX: number,
  clientY: number,
  kind: LoupeCanvasKind,
  options?: { readonly force?: boolean },
): void {
  if (!loupeEnabled && options?.force !== true) {
    hidePixelLoupe();
    return;
  }
  const probe = resolveLoupeProbe(canvas, report, clientX, clientY);
  if (probe === null) {
    hidePixelLoupe();
    return;
  }
  const dom = ensureLoupeDom();
  renderLoupeGrids(dom, probe, report, kind);
  renderLoupeReadout(dom, probe);
  dom.root.hidden = false;
  positionLoupe(dom.root, clientX, clientY);
}

export function hidePixelLoupe(): void {
  if (loupeDom !== null) {
    loupeDom.root.hidden = true;
  }
}
