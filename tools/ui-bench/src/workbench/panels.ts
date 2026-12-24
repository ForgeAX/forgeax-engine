import type { CaseRunReport, PixelDiffStats } from '../harness/types.ts';
import { tx } from './i18n.ts';

export type OverlayMode = 'geometry' | 'hit' | 'pixel' | 'noise' | 'parity';

export function paintBlitzCanvas(canvas: HTMLCanvasElement, report: CaseRunReport): void {
  const w = Math.max(1, Math.round(report.width * report.pixelRatio));
  const h = Math.max(1, Math.round(report.height * report.pixelRatio));
  canvas.width = w;
  canvas.height = h;
  canvas.style.width = `${report.width}px`;
  canvas.style.height = `${report.height}px`;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;
  ctx.clearRect(0, 0, w, h);
  if (report.blitzPixels === null || report.blitzPixels.length < w * h * 4) {
    ctx.fillStyle = '#141a24';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#ef4444';
    ctx.font = '13px sans-serif';
    ctx.fillText(
      tx(
        'No pixel frame returned (check Defect Radar / runtimeErrors)',
        '未返回光栅像素帧 (引擎抛出运行时错误，请查看缺陷雷达)',
      ),
      16,
      28,
    );
    return;
  }
  const rgba = new Uint8ClampedArray(report.blitzPixels.subarray(0, w * h * 4));
  ctx.putImageData(new ImageData(rgba, w, h), 0, 0);
}

export function paintDiffOverlay(
  canvas: HTMLCanvasElement,
  report: CaseRunReport,
  mode: OverlayMode,
): void {
  const physW = Math.max(1, Math.round(report.width * report.pixelRatio));
  const physH = Math.max(1, Math.round(report.height * report.pixelRatio));
  const isPixelMode = mode === 'pixel' || mode === 'noise' || mode === 'parity';
  canvas.width = isPixelMode ? physW : report.width;
  canvas.height = isPixelMode ? physH : report.height;
  canvas.style.width = `${report.width}px`;
  canvas.style.height = `${report.height}px`;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;

  ctx.fillStyle = '#090d14';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (mode === 'geometry') {
    drawGeometryOverlay(ctx, report);
    return;
  }
  if (mode === 'hit') {
    drawHitOverlay(ctx, report);
    return;
  }
  if (mode === 'noise') {
    drawNoiseDiffOverlay(ctx, report.pixelDiff, tx('Pixel Noise Diff', '像素差异噪点图'));
    return;
  }
  const stats = mode === 'pixel' ? report.pixelDiff : report.blitzParityDiff;
  const label =
    mode === 'pixel'
      ? tx('Browser vs ForgeAX UI', '浏览器 vs ForgeAX UI')
      : tx('Engine UI Self-Parity', '引擎 UI 自洽重绘');
  drawHeatmapOverlay(ctx, stats, label);
}

function toHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export function inspectPixelAt(
  canvas: HTMLCanvasElement,
  report: CaseRunReport,
  clientX: number,
  clientY: number,
): string {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return tx('Out of bounds', '超出画布范围');
  const px = Math.max(
    0,
    Math.min(canvas.width - 1, Math.floor(((clientX - rect.left) / rect.width) * canvas.width)),
  );
  const py = Math.max(
    0,
    Math.min(canvas.height - 1, Math.floor(((clientY - rect.top) / rect.height) * canvas.height)),
  );
  const w = Math.max(1, Math.round(report.width * report.pixelRatio));
  const idx = (py * w + px) * 4;
  if (report.blitzPixels === null || idx + 3 >= report.blitzPixels.length) {
    return tx(`(${px}, ${py}) · no pixel buffer`, `坐标 (${px}, ${py}) · 无像素缓冲`);
  }
  const r = report.blitzPixels[idx] ?? 0;
  const g = report.blitzPixels[idx + 1] ?? 0;
  const b = report.blitzPixels[idx + 2] ?? 0;
  const a = report.blitzPixels[idx + 3] ?? 0;
  const hex = toHex(r, g, b);
  const br = report.browserPixels;
  if (br !== null && br !== undefined && idx + 3 < br.length) {
    const brR = br[idx] ?? 0;
    const brG = br[idx + 1] ?? 0;
    const brB = br[idx + 2] ?? 0;
    const brA = br[idx + 3] ?? 0;
    const dr = Math.abs(brR - r);
    const dg = Math.abs(brG - g);
    const db = Math.abs(brB - b);
    const da = Math.abs(brA - a);
    const maxD = Math.max(dr, dg, db, da);
    const sim = ((1 - (dr + dg + db + da) / (4 * 255)) * 100).toFixed(1);
    const brHex = toHex(brR, brG, brB);
    return tx(
      `Pixel (${px},${py}) Browser ${brHex} vs ForgeAX ${hex} · Δ${maxD} (${sim}% match)`,
      `单点 (${px},${py}) 浏览器 ${brHex} vs ForgeAX ${hex} · 色差 Δ${maxD} · 单点一致度 ${sim}%`,
    );
  }
  return tx(
    `(${px}, ${py}) · ForgeAX UI RGBA(${r}, ${g}, ${b}, ${a}) ${hex}`,
    `像素坐标 (${px}, ${py}) · ForgeAX UI RGBA(${r}, ${g}, ${b}, ${a}) ${hex}`,
  );
}

function drawNoiseDiffOverlay(
  ctx: CanvasRenderingContext2D,
  stats: PixelDiffStats | null,
  label: string,
): void {
  if (stats === null || stats.noiseRgba === undefined) {
    ctx.fillStyle = '#9aa7b8';
    ctx.font = '13px sans-serif';
    ctx.fillText(
      tx(`${label}: noise map unavailable for this run`, `${label}：本次运行未生成像素噪点图`),
      16,
      28,
    );
    return;
  }
  const rgba = new Uint8ClampedArray(stats.noiseRgba);
  ctx.putImageData(new ImageData(rgba, stats.width, stats.height), 0, 0);

  const exactPct = stats.exactMatchPercent ?? Math.max(0, 100 - stats.diffPercent);
  const closePct = stats.closeMatchPercent ?? Math.max(0, 100 - stats.diffPercent);
  const simPct = stats.similarityPercent ?? Math.max(0, 100 - stats.diffPercent);

  const barH = 38;
  const barY = Math.max(4, stats.height - barH - 4);
  ctx.fillStyle = 'rgba(7, 10, 16, 0.90)';
  ctx.fillRect(6, barY, Math.max(120, stats.width - 12), barH);
  ctx.fillStyle = '#eef3f9';
  ctx.font = '11px ui-monospace, Menlo, monospace';
  ctx.fillText(
    tx(
      `Sim: ${simPct}% | Close(Δ≤4): ${closePct}% | Exact(Δ0): ${exactPct}% | Max Δ${stats.maxChannelDelta}`,
      `综合一致度: ${simPct}% | 近似(Δ≤4): ${closePct}% | 零差(Δ0): ${exactPct}% | 最大色差 Δ${stats.maxChannelDelta}`,
    ),
    12,
    barY + 15,
  );

  const legend: ReadonlyArray<readonly [string, string]> = [
    ['#070b12', tx('Δ0 Match', 'Δ0 一致')],
    ['#22d3ee', tx('1-4 Tiny', '1-4 微差')],
    ['#facc15', tx('5-24 Mild', '5-24 轻差')],
    ['#fb923c', tx('25-80 Med', '25-80 中差')],
    ['#f43f5e', tx('>80 High', '>80 重差')],
  ];
  let lx = 12;
  ctx.font = '10px ui-monospace, Menlo, monospace';
  for (const [color, text] of legend) {
    ctx.fillStyle = color;
    ctx.fillRect(lx, barY + 23, 8, 8);
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 0.75;
    ctx.strokeRect(lx, barY + 23, 8, 8);
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(text, lx + 11, barY + 31);
    lx += ctx.measureText(text).width + 20;
    if (lx > stats.width - 60) break;
  }
}

function drawHeatmapOverlay(
  ctx: CanvasRenderingContext2D,
  stats: PixelDiffStats | null,
  label: string,
): void {
  if (stats === null || stats.heatmapRgba === undefined) {
    ctx.fillStyle = '#9aa7b8';
    ctx.font = '13px sans-serif';
    ctx.fillText(
      tx(`${label}: heatmap unavailable for this run`, `${label}：本次运行未生成像素热力图`),
      16,
      28,
    );
    return;
  }
  const rgba = new Uint8ClampedArray(stats.heatmapRgba);
  ctx.putImageData(new ImageData(rgba, stats.width, stats.height), 0, 0);
  ctx.strokeStyle = 'rgba(250, 204, 21, 0.92)';
  ctx.lineWidth = 1.5;
  for (const spot of stats.hotspots) {
    ctx.strokeRect(spot.x, spot.y, spot.width, spot.height);
  }
  ctx.fillStyle = 'rgba(7, 10, 16, 0.86)';
  ctx.fillRect(6, stats.height - 26, Math.min(stats.width - 12, 520), 20);
  ctx.fillStyle = '#eef3f9';
  ctx.font = '11px ui-monospace, Menlo, monospace';
  ctx.fillText(
    tx(
      `${label}: ${stats.diffPercent}% | PSNR ${stats.psnrDb}dB | RMSE ${stats.rmse} | max Δ${stats.maxChannelDelta}`,
      `${label}: 差异 ${stats.diffPercent}% | 信噪比 ${stats.psnrDb}dB | 均方误差 ${stats.rmse} | 最大色差 Δ${stats.maxChannelDelta}`,
    ),
    12,
    stats.height - 12,
  );
}

function drawGeometryOverlay(ctx: CanvasRenderingContext2D, report: CaseRunReport): void {
  if (report.geometryDiffs.length === 0) {
    ctx.fillStyle = '#22c55e';
    ctx.font = '13px sans-serif';
    ctx.fillText(
      tx(
        '0 geometry discrepancies (>2px) vs Browser DOM',
        '与浏览器原生 DOM 相比：0 处几何包围盒偏差 (>2px)',
      ),
      16,
      28,
    );
    return;
  }
  for (const diff of report.geometryDiffs) {
    ctx.strokeStyle = 'rgba(59, 130, 246, 0.92)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(diff.browser.x, diff.browser.y, diff.browser.width, diff.browser.height);
    ctx.strokeStyle = 'rgba(239, 68, 68, 0.92)';
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(diff.blitz.x, diff.blitz.y, diff.blitz.width, diff.blitz.height);
    ctx.setLineDash([]);
  }
  ctx.fillStyle = '#eef3f9';
  ctx.font = '11px ui-monospace, Menlo, monospace';
  ctx.fillText(
    tx(
      `Blue=Browser | Red dashed=ForgeAX UI (${report.geometryDiffs.length} diffs)`,
      `蓝实线=浏览器 | 红虚线=ForgeAX UI (共 ${report.geometryDiffs.length} 处几何偏差)`,
    ),
    10,
    report.height - 10,
  );
}

function drawHitOverlay(ctx: CanvasRenderingContext2D, report: CaseRunReport): void {
  if (report.hitDiffs.length === 0) {
    ctx.fillStyle = '#22c55e';
    ctx.font = '13px sans-serif';
    ctx.fillText(
      tx(
        `All ${report.hitTotalProbes} hit-test probes matched Browser DOM`,
        `全部 ${report.hitTotalProbes} 个点击命中探针与浏览器原生 DOM 100% 一致`,
      ),
      16,
      28,
    );
    return;
  }
  for (const miss of report.hitDiffs) {
    ctx.fillStyle = 'rgba(239, 68, 68, 0.88)';
    ctx.beginPath();
    ctx.arc(miss.x, miss.y, 4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = '#eef3f9';
  ctx.font = '11px ui-monospace, Menlo, monospace';
  ctx.fillText(
    tx(
      `${report.hitDiffs.length}/${report.hitTotalProbes} hit-test mismatches`,
      `共 ${report.hitDiffs.length}/${report.hitTotalProbes} 个坐标点命中节点不一致`,
    ),
    10,
    report.height - 10,
  );
}

export function paintFrameSparkline(canvas: HTMLCanvasElement, samples: readonly number[]): void {
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.fillStyle = '#141a24';
  ctx.fillRect(0, 0, w, h);

  const maxMs = Math.max(20, ...samples);
  const budgetY = h - (16.67 / maxMs) * (h - 18) - 6;
  ctx.strokeStyle = 'rgba(239, 68, 68, 0.65)';
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(0, budgetY);
  ctx.lineTo(w, budgetY);
  ctx.stroke();
  ctx.setLineDash([]);

  if (samples.length === 0) return;
  const barW = Math.max(3, Math.floor((w - 8) / Math.max(1, samples.length)) - 1);
  for (let i = 0; i < samples.length; i += 1) {
    const val = samples[i] ?? 0;
    const barH = Math.max(2, (val / maxMs) * (h - 18));
    ctx.fillStyle = val > 16.67 ? '#ef4444' : '#22c55e';
    ctx.fillRect(4 + i * (barW + 1), h - barH - 4, barW, barH);
  }
  ctx.fillStyle = '#9aa7b8';
  ctx.font = '10px ui-monospace, Menlo, monospace';
  ctx.fillText(
    tx(
      `60fps budget (16.67ms) · max ${maxMs.toFixed(1)}ms`,
      `60fps 帧预算线 (16.67ms) · 峰值 ${maxMs.toFixed(1)}ms`,
    ),
    6,
    13,
  );
}

export function renderMetricsGrid(container: HTMLElement, report: CaseRunReport): void {
  const pixelVal =
    report.pixelDiff !== null
      ? `${report.pixelDiff.diffPercent}% (${report.pixelDiff.psnrDb}dB)`
      : '—';
  const parityVal =
    report.blitzParityDiff !== null
      ? `${report.blitzParityDiff.diffPercent}% (${report.blitzParityDiff.psnrDb}dB)`
      : '—';
  const sanityVal =
    report.pixelSanity !== null
      ? tx(
          `${report.pixelSanity.uniqueColorSampleCount} clr · ${report.pixelSanity.isBlankOrSolid ? 'BLANK' : 'OK'}`,
          `${report.pixelSanity.uniqueColorSampleCount} 色 · ${report.pixelSanity.isBlankOrSolid ? '空白异常' : '正常'}`,
        )
      : '—';
  const profileVal =
    report.paintProfile !== null
      ? `${Math.round(report.paintProfile.resolveUs)}/${Math.round(report.paintProfile.paintSceneUs)}µs`
      : '—';

  const items: ReadonlyArray<readonly [string, string]> = [
    [tx('P50 / P95 ms', 'P50 / P95 帧耗时'), `${report.timing.p50Ms} / ${report.timing.p95Ms}`],
    [tx('Max Frame ms', '单帧峰值耗时'), `${report.timing.maxMs} ms`],
    [
      tx('Dirty / Idle', '重绘帧 / 空闲跳过'),
      `${report.timing.dirtyFrames} / ${report.timing.idleNullFrames}`,
    ],
    [
      tx('GPU Passes', 'GPU 渲染通道'),
      report.gpu.succeeded
        ? tx(
            `${report.gpu.passCount} (${report.gpu.imageCount} img)`,
            `${report.gpu.passCount} 通道 (${report.gpu.imageCount} 纹理)`,
          )
        : tx('Err', '异常'),
    ],
    [tx('Geom Diffs', '几何盒偏差数'), String(report.geometryDiffs.length)],
    [tx('Hit Mismatch', '点击命中偏差'), `${report.hitDiffs.length}/${report.hitTotalProbes}`],
    [tx('Pixel Diff', '双端像素差异'), pixelVal],
    [tx('Self-Parity', '自洽重绘漂移'), parityVal],
    [tx('Pixel Sanity', '画面色彩健康度'), sanityVal],
    [tx('Resolve/Paint', '样式计算/绘制'), profileVal],
  ];
  container.replaceChildren(
    ...items.map(([label, value]) => {
      const card = document.createElement('div');
      card.className = 'wb-metric';
      const l = document.createElement('div');
      l.className = 'wb-metric-label';
      l.textContent = label;
      const v = document.createElement('div');
      v.className = 'wb-metric-val';
      v.textContent = value;
      card.append(l, v);
      return card;
    }),
  );
}

export function renderHotspotsList(container: HTMLElement, report: CaseRunReport): void {
  const spots = report.pixelDiff?.hotspots ?? report.blitzParityDiff?.hotspots ?? [];
  if (spots.length === 0) {
    container.textContent = tx(
      'No pixel mismatch hotspots detected.',
      '未检测到显著像素差异热点区块。',
    );
    return;
  }
  container.replaceChildren(
    ...spots.map((s, idx) => {
      const item = document.createElement('div');
      item.className = `wb-card-item ${s.diffPercent > 25 ? 'high' : 'medium'}`;
      item.textContent = tx(
        `#${idx + 1} Tile (${s.x}, ${s.y}) ${s.width}×${s.height}px`,
        `#${idx + 1} 热点区块 (${s.x}, ${s.y}) ${s.width}×${s.height}px`,
      );
      const sub = document.createElement('div');
      sub.className = 'wb-card-sub';
      sub.textContent = tx(
        `${s.diffPercent}% mismatched · max channel Δ${s.maxDelta}`,
        `区块内差异率 ${s.diffPercent}% · 最大通道色差 Δ${s.maxDelta}`,
      );
      item.append(sub);
      return item;
    }),
  );
}
