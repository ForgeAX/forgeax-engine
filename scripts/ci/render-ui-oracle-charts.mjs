#!/usr/bin/env node
/**
 * Visual SVG & PNG chart generator for ForgeaX WGPU UI Golden Differential Oracle benchmarks.
 * Supports single-snapshot mode (`--input bench.json`) and A/B phase comparison mode
 * (`--baseline phase0.json --candidate phaseN.json`).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

function esc(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function shortLabel(id) {
  const map = {
    idle_steady_state: 'W1 Idle Plateau',
    camera_sweep_local_hud: 'W2 Camera Sweep',
    high_freq_anim_and_scroll: 'W3 Anim + Scroll',
    lifecycle_scene_switch_memory_stress: 'W4 Lifecycle VRAM',
  };
  return map[id] || id;
}

function fmtMs(us) {
  return (Number(us || 0) / 1000).toFixed(2);
}

function fmtMib(bytes) {
  return (Number(bytes || 0) / (1024 * 1024)).toFixed(2);
}

function maxPositive(values, fallback = 1) {
  let m = 0;
  for (const v of values) {
    if (Number.isFinite(v) && v > m) m = v;
  }
  return m > 0 ? m : fallback;
}

function renderStagePanelSvg(workloads, ox, oy, pw, ph) {
  const stages = [
    { key: 'stylo', label: 'Stylo CSS', color: '#38bdf8' },
    { key: 'layout', label: 'Taffy Layout', color: '#818cf8' },
    { key: 'paintScene', label: 'DisplayList Rec', color: '#f59e0b' },
    { key: 'gpuPass', label: 'WGPU Pass + Blur', color: '#10b981' },
    { key: 'velloReplay', label: 'Vello Encode', color: '#f43f5e' },
  ];
  const totals = workloads.map((w) =>
    stages.reduce((acc, s) => acc + Number(w.stagesUs?.[s.key]?.mean || 0), 0),
  );
  const scaleMax = maxPositive(totals, 1000) * 1.15;
  const barMaxW = pw - 295;
  let out = `<g transform="translate(${ox},${oy})">`;
  out += `<rect width="${pw}" height="${ph}" rx="12" fill="#111827" stroke="#1f2937"/>`;
  out += `<text x="20" y="30" fill="#f8fafc" font-size="15" font-weight="700">1. Per-Stage Mean Timing Breakdown (ms/frame)</text>`;

  let lx = 20;
  for (const s of stages) {
    out += `<rect x="${lx}" y="44" width="11" height="11" rx="2" fill="${s.color}"/>`;
    out += `<text x="${lx + 16}" y="54" fill="#cbd5e1" font-size="11">${esc(s.label)}</text>`;
    lx += s.label.length * 6.2 + 22;
  }

  workloads.forEach((w, idx) => {
    const ry = 92 + idx * 92;
    out += `<text x="20" y="${ry + 16}" fill="#e2e8f0" font-size="12" font-weight="600">${esc(shortLabel(w.id))}</text>`;
    let curX = 155;
    let sumUs = 0;
    for (const s of stages) {
      const val = Number(w.stagesUs?.[s.key]?.mean || 0);
      sumUs += val;
      const bw = Math.max(0, (val / scaleMax) * barMaxW);
      if (bw >= 0.5) {
        out += `<rect x="${curX.toFixed(1)}" y="${ry}" width="${bw.toFixed(1)}" height="24" fill="${s.color}"/>`;
        curX += bw;
      }
    }
    out += `<text x="${(curX + 8).toFixed(1)}" y="${ry + 16}" fill="#94a3b8" font-size="11">${fmtMs(sumUs)} ms (resolve ${Number(w.stagesUs?.resolve?.mean || 0).toFixed(0)} us)</text>`;
  });
  out += `</g>`;
  return out;
}

function renderPercentilePanelSvg(workloads, baselineMap, ox, oy, pw, ph) {
  const metrics = [
    { key: 'p50', label: 'P50', color: '#22c55e' },
    { key: 'p95', label: 'P95', color: '#eab308' },
    { key: 'p99', label: 'P99', color: '#f97316' },
    { key: 'max', label: 'Max', color: '#ef4444' },
  ];
  const allVals = [];
  for (const w of workloads) {
    for (const m of metrics) allVals.push(Number(w.stagesUs?.totalFrame?.[m.key] || 0));
    const b = baselineMap.get(w.id);
    if (b) allVals.push(Number(b.stagesUs?.totalFrame?.p95 || 0));
  }
  const scaleMax = maxPositive(allVals, 1000) * 1.15;
  const chartH = ph - 135;
  const groupW = (pw - 80) / Math.max(1, workloads.length);

  let out = `<g transform="translate(${ox},${oy})">`;
  out += `<rect width="${pw}" height="${ph}" rx="12" fill="#111827" stroke="#1f2937"/>`;
  out += `<text x="20" y="30" fill="#f8fafc" font-size="15" font-weight="700">2. End-to-End Frame Tail Latency (P50 / P95 / P99 / Max)</text>`;

  metrics.forEach((m, i) => {
    const lx = 20 + i * 82;
    out += `<rect x="${lx}" y="44" width="11" height="11" rx="2" fill="${m.color}"/>`;
    out += `<text x="${lx + 16}" y="54" fill="#cbd5e1" font-size="11">${m.label}</text>`;
  });

  const baseY = ph - 38;
  out += `<line x1="44" y1="${baseY}" x2="${pw - 20}" y2="${baseY}" stroke="#334155"/>`;

  workloads.forEach((w, idx) => {
    const gx = 56 + idx * groupW;
    metrics.forEach((m, mi) => {
      const val = Number(w.stagesUs?.totalFrame?.[m.key] || 0);
      const bh = Math.max(2, (val / scaleMax) * chartH);
      const bx = gx + mi * 22;
      const by = baseY - bh;
      out += `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="18" height="${bh.toFixed(1)}" rx="3" fill="${m.color}"/>`;
    });
    const p95Ms = fmtMs(w.stagesUs?.totalFrame?.p95);
    const baseW = baselineMap.get(w.id);
    let deltaTag = `P95 ${p95Ms}ms`;
    if (baseW) {
      const b95 = Number(baseW.stagesUs?.totalFrame?.p95 || 1);
      const c95 = Number(w.stagesUs?.totalFrame?.p95 || 0);
      const pct = (((c95 - b95) / Math.max(1, b95)) * 100).toFixed(1);
      deltaTag = `P95 ${p95Ms}ms (${pct}%)`;
    }
    out += `<text x="${(gx + 42).toFixed(1)}" y="${baseY + 16}" text-anchor="middle" fill="#e2e8f0" font-size="11">${esc(shortLabel(w.id))}</text>`;
    out += `<text x="${(gx + 42).toFixed(1)}" y="${baseY + 30}" text-anchor="middle" fill="#94a3b8" font-size="10">${esc(deltaTag)}</text>`;
  });
  out += `</g>`;
  return out;
}

function renderRasterBlurPanelSvg(workloads, ox, oy, pw, ph) {
  let out = `<g transform="translate(${ox},${oy})">`;
  out += `<rect width="${pw}" height="${ph}" rx="12" fill="#111827" stroke="#1f2937"/>`;
  out += `<text x="20" y="30" fill="#f8fafc" font-size="15" font-weight="700">3. GPU Raster Area % vs 14-Card Blur Scissor Area % &amp; Oracle Parity</text>`;
  out += `<rect x="20" y="44" width="11" height="11" rx="2" fill="#6366f1"/><text x="36" y="54" fill="#cbd5e1" font-size="11">Vello Raster Area %</text>`;
  out += `<rect x="175" y="44" width="11" height="11" rx="2" fill="#06b6d4"/><text x="191" y="54" fill="#cbd5e1" font-size="11">Half-Res Blur Scissor %</text>`;

  const barMaxW = pw - 335;
  workloads.forEach((w, idx) => {
    const ry = 92 + idx * 92;
    const rPct = Math.min(100, Number(w.rasterMetrics?.rasterAreaRatio || 0) * 100);
    const bPct = Math.min(100, Number(w.rasterMetrics?.blurScissorAreaRatio || 0) * 100);
    const rw = Math.max(2, (rPct / 100) * barMaxW);
    const bw = Math.max(2, (bPct / 100) * barMaxW);
    const ok = w.oracleVerification?.passed ? 'PASS' : 'FAIL';
    const badgeColor = w.oracleVerification?.passed ? '#10b981' : '#ef4444';

    out += `<text x="20" y="${ry + 14}" fill="#e2e8f0" font-size="12" font-weight="600">${esc(shortLabel(w.id))}</text>`;
    out += `<rect x="155" y="${ry - 2}" width="${rw.toFixed(1)}" height="12" rx="3" fill="#6366f1"/>`;
    out += `<text x="${(161 + rw).toFixed(1)}" y="${ry + 8}" fill="#a5b4fc" font-size="10">${rPct.toFixed(1)}% (${w.rasterMetrics?.velloGpuRasterRuns || 0} runs)</text>`;
    out += `<rect x="155" y="${ry + 14}" width="${bw.toFixed(1)}" height="12" rx="3" fill="#06b6d4"/>`;
    out += `<text x="${(161 + bw).toFixed(1)}" y="${ry + 24}" fill="#67e8f9" font-size="10">${bPct.toFixed(1)}% blur</text>`;
    out += `<rect x="${pw - 74}" y="${ry + 2}" width="54" height="20" rx="10" fill="${badgeColor}" fill-opacity="0.2" stroke="${badgeColor}"/>`;
    out += `<text x="${pw - 47}" y="${ry + 16}" text-anchor="middle" fill="${badgeColor}" font-size="10" font-weight="700">${ok}</text>`;
  });
  out += `</g>`;
  return out;
}

function renderMemoryPanelSvg(workloads, ox, oy, pw, ph) {
  const vramVals = [];
  for (const w of workloads) {
    const m = w.memoryWatermarksBytes || {};
    vramVals.push(
      Number(m.gpuUiVramStartBytes || 0),
      Number(m.gpuUiVramPeakBytes || 0),
      Number(m.gpuUiVramAfterReclaimBytes || 0),
    );
  }
  const scaleMax = maxPositive(vramVals, 1024 * 1024) * 1.2;
  const barMaxW = pw - 345;

  let out = `<g transform="translate(${ox},${oy})">`;
  out += `<rect width="${pw}" height="${ph}" rx="12" fill="#111827" stroke="#1f2937"/>`;
  out += `<text x="20" y="30" fill="#f8fafc" font-size="15" font-weight="700">4. GPU UI VRAM &amp; Process RSS Watermarks (Start / Peak / Reclaimed)</text>`;
  out += `<rect x="20" y="44" width="11" height="11" rx="2" fill="#64748b"/><text x="36" y="54" fill="#cbd5e1" font-size="11">Start VRAM</text>`;
  out += `<rect x="125" y="44" width="11" height="11" rx="2" fill="#f97316"/><text x="141" y="54" fill="#cbd5e1" font-size="11">Peak VRAM</text>`;
  out += `<rect x="230" y="44" width="11" height="11" rx="2" fill="#22c55e"/><text x="246" y="54" fill="#cbd5e1" font-size="11">Post-Teardown VRAM</text>`;

  workloads.forEach((w, idx) => {
    const ry = 92 + idx * 92;
    const m = w.memoryWatermarksBytes || {};
    const sB = Number(m.gpuUiVramStartBytes || 0);
    const pB = Number(m.gpuUiVramPeakBytes || 0);
    const rB = Number(m.gpuUiVramAfterReclaimBytes || 0);
    const sw = Math.max(2, (sB / scaleMax) * barMaxW);
    const pwBar = Math.max(2, (pB / scaleMax) * barMaxW);
    const rw = Math.max(2, (rB / scaleMax) * barMaxW);

    out += `<text x="20" y="${ry + 18}" fill="#e2e8f0" font-size="12" font-weight="600">${esc(shortLabel(w.id))}</text>`;
    out += `<rect x="155" y="${ry}" width="${sw.toFixed(1)}" height="8" rx="2" fill="#64748b"/>`;
    out += `<rect x="155" y="${ry + 10}" width="${pwBar.toFixed(1)}" height="8" rx="2" fill="#f97316"/>`;
    out += `<rect x="155" y="${ry + 20}" width="${rw.toFixed(1)}" height="8" rx="2" fill="#22c55e"/>`;
    out += `<text x="${(163 + Math.max(sw, pwBar, rw)).toFixed(1)}" y="${ry + 18}" fill="#cbd5e1" font-size="10.5">${fmtMib(pB)} -> ${fmtMib(rB)} MiB VRAM | RSS ${fmtMib(m.rssPeakBytes)} MiB</text>`;
  });
  out += `</g>`;
  return out;
}

export function buildDashboardSvg(candidateData, baselineData = null) {
  const workloads = candidateData.workloads || [];
  const baselineMap = new Map((baselineData?.workloads || []).map((w) => [w.id, w]));
  const width = 1240;
  const height = 1240;
  const subtitle = `${candidateData.gpuAdapter || 'GPU'} (${candidateData.gpuBackend || 'WGPU'}) · ${candidateData.platform}/${candidateData.arch} · branch ${candidateData.gitBranch} @ ${candidateData.gitSha}`;
  const allOraclePass = workloads.every((w) => w.oracleVerification?.passed);

  let svg = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  svg += `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif">`;
  svg += `<rect width="${width}" height="${height}" fill="#0b0f19"/>`;
  svg += `<text x="28" y="40" fill="#f8fafc" font-size="19" font-weight="800">ForgeaX WGPU UI — Golden Differential Oracle &amp; 4-Workload Gate</text>`;
  svg += `<text x="28" y="60" fill="#94a3b8" font-size="13">${esc(subtitle)}</text>`;
  const pillFill = allOraclePass ? '#065f46' : '#7f1d1d';
  const pillStroke = allOraclePass ? '#10b981' : '#ef4444';
  const pillText = allOraclePass
    ? 'GOLDEN ORACLE: 4/4 PASS (0 Interior Diff / 0 OOB)'
    : 'GOLDEN ORACLE: MISMATCH DETECTED';
  svg += `<rect x="${width - 378}" y="20" width="350" height="34" rx="17" fill="${pillFill}" stroke="${pillStroke}"/>`;
  svg += `<text x="${width - 203}" y="42" text-anchor="middle" fill="#ecfdf5" font-size="12" font-weight="700">${pillText}</text>`;

  svg += renderStagePanelSvg(workloads, 24, 92, 584, 540);
  svg += renderPercentilePanelSvg(workloads, baselineMap, 632, 92, 584, 540);
  svg += renderRasterBlurPanelSvg(workloads, 24, 656, 584, 540);
  svg += renderMemoryPanelSvg(workloads, 632, 656, 584, 540);
  svg += `</svg>\n`;
  return svg;
}

function tryConvertSvgToPng(svgPath, pngPath, outDir) {
  if (process.platform === 'darwin') {
    const ql = spawnSync('qlmanage', ['-t', '-s', '1600', '-o', outDir, svgPath], {
      stdio: 'ignore',
    });
    const qlOut = `${svgPath}.png`;
    if (ql.status === 0 && existsSync(qlOut)) {
      renameSync(qlOut, pngPath);
      return true;
    }
    const sips = spawnSync('sips', ['-s', 'format', 'png', svgPath, '--out', pngPath], {
      stdio: 'ignore',
    });
    if (sips.status === 0 && existsSync(pngPath)) return true;
  }
  const rsvg = spawnSync('rsvg-convert', ['-w', '1600', '-o', pngPath, svgPath], {
    stdio: 'ignore',
  });
  return rsvg.status === 0 && existsSync(pngPath);
}

export function generateUiOracleCharts({ inputPath, baselinePath, outDir }) {
  mkdirSync(outDir, { recursive: true });
  const candidateData = JSON.parse(readFileSync(inputPath, 'utf8'));
  const baselineData = baselinePath ? JSON.parse(readFileSync(baselinePath, 'utf8')) : null;
  const workloads = candidateData.workloads || [];
  const baselineMap = new Map((baselineData?.workloads || []).map((w) => [w.id, w]));

  const dashboardSvg = buildDashboardSvg(candidateData, baselineData);
  const dashboardSvgPath = join(outDir, 'ui-oracle-dashboard.svg');
  const dashboardPngPath = join(outDir, 'ui-oracle-dashboard.png');
  writeFileSync(dashboardSvgPath, dashboardSvg, 'utf8');

  const wrapPanel = (inner) =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="632" height="558" viewBox="0 0 632 558" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"><rect width="632" height="558" fill="#0b0f19"/>${inner}</svg>\n`;
  const stageSvgPath = join(outDir, 'stage-breakdown.svg');
  const tailSvgPath = join(outDir, 'tail-latency-p50-p95-p99.svg');
  const memSvgPath = join(outDir, 'memory-vram-watermarks.svg');
  writeFileSync(stageSvgPath, wrapPanel(renderStagePanelSvg(workloads, 24, 24, 584, 510)), 'utf8');
  writeFileSync(
    tailSvgPath,
    wrapPanel(renderPercentilePanelSvg(workloads, baselineMap, 24, 24, 584, 510)),
    'utf8',
  );
  writeFileSync(memSvgPath, wrapPanel(renderMemoryPanelSvg(workloads, 24, 24, 584, 510)), 'utf8');

  const pngRendered = tryConvertSvgToPng(dashboardSvgPath, dashboardPngPath, outDir);
  return {
    dashboardSvgPath,
    dashboardPngPath: pngRendered ? dashboardPngPath : null,
    stageSvgPath,
    tailSvgPath,
    memSvgPath,
  };
}

function parseCliArgs(argv) {
  let inputPath = '/tmp/forgeax-ui-oracle-artifacts/ui-arch-benchmark-baseline.json';
  let baselinePath = null;
  let outDir = '/tmp/forgeax-ui-oracle-artifacts';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '--input' || arg === '--candidate') && argv[i + 1]) inputPath = resolve(argv[++i]);
    else if (arg === '--baseline' && argv[i + 1]) baselinePath = resolve(argv[++i]);
    else if (arg === '--out-dir' && argv[i + 1]) outDir = resolve(argv[++i]);
  }
  return { inputPath, baselinePath, outDir };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const res = generateUiOracleCharts(opts);
  process.stdout.write(
    `[ui-oracle-charts] wrote SVG/PNG charts:\n  SVG: ${res.dashboardSvgPath}\n  PNG: ${res.dashboardPngPath ?? '(SVG only)'}\n`,
  );
}
