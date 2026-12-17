import type {
  AblationRungResult,
  BenchmarkReport,
  CaseResult,
  ScenarioTimingStats,
  VerificationReport,
} from '../types.ts';

export function esc(raw: string | number | boolean): string {
  return String(raw)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const STAGE_COLORS: readonly {
  readonly key: keyof Omit<ScenarioTimingStats['stagesMs'], 'total'>;
  readonly label: string;
  readonly color: string;
}[] = [
  { key: 'sync', label: 'Sync', color: '#58a6ff' },
  { key: 'broad', label: 'BroadPhase', color: '#3fb950' },
  { key: 'narrow', label: 'NarrowPhase', color: '#d29922' },
  { key: 'solver', label: 'Solver', color: '#f85149' },
  { key: 'ccd', label: 'CCD', color: '#bc8cff' },
  { key: 'writeback', label: 'Writeback', color: '#39c5cf' },
  { key: 'ecsOther', label: 'ECS/Scene', color: '#8b949e' },
  { key: 'query', label: 'Query/KCC', color: '#ff7b72' },
];

export function pickActiveScenarios(bench: BenchmarkReport): readonly ScenarioTimingStats[] {
  const executed = bench.rungs.filter((r) => r.status === 'executed');
  const latest = executed[executed.length - 1];
  if (!latest) return [];
  return latest.scenariosOn.length > 0 ? latest.scenariosOn : latest.scenariosOff;
}

export function renderStageStackedSvg(bench: BenchmarkReport): string {
  const scenarios = pickActiveScenarios(bench);
  if (scenarios.length === 0) {
    return '<div class="empty-note">No executed benchmark scenarios recorded.</div>';
  }
  const width = 880;
  const rowH = 38;
  const topPad = 42;
  const leftPad = 128;
  const rightPad = 140;
  const chartW = width - leftPad - rightPad;
  const height = topPad + scenarios.length * rowH + 28;

  let maxRowSum = 0.1;
  for (const s of scenarios) {
    let sum = 0;
    for (const st of STAGE_COLORS) sum += s.stagesMs[st.key]?.p50 ?? 0;
    const candidate = Math.max(sum, s.stagesMs.total.p99);
    if (candidate > maxRowSum) maxRowSum = candidate;
  }

  const legend = STAGE_COLORS.map(
    (st, idx) =>
      `<g transform="translate(${leftPad + idx * 92}, 16)">` +
      `<rect width="11" height="11" rx="2" fill="${st.color}" />` +
      `<text x="16" y="10" fill="#c9d1d9" font-size="11">${esc(st.label)}</text>` +
      `</g>`,
  ).join('');

  const rows = scenarios
    .map((sc, rowIdx) => {
      const y = topPad + rowIdx * rowH;
      let cursorX = leftPad;
      const rects = STAGE_COLORS.map((st) => {
        const val = sc.stagesMs[st.key]?.p50 ?? 0;
        const w = Math.max(0, (val / maxRowSum) * chartW);
        const rx = cursorX;
        cursorX += w;
        if (w < 0.4) return '';
        return `<rect x="${rx.toFixed(1)}" y="${y + 6}" width="${w.toFixed(1)}" height="18" fill="${st.color}"><title>${esc(sc.scenarioId)} ${st.label}: ${val.toFixed(3)} ms</title></rect>`;
      }).join('');

      const p99X = leftPad + Math.min(chartW, (sc.stagesMs.total.p99 / maxRowSum) * chartW);
      return (
        `<g>` +
        `<text x="${leftPad - 10}" y="${y + 19}" text-anchor="end" fill="#e6edf3" font-size="12" font-family="ui-monospace, monospace">${esc(sc.scenarioId)}</text>` +
        `<rect x="${leftPad}" y="${y + 6}" width="${chartW}" height="18" rx="3" fill="#21262d" />` +
        rects +
        `<line x1="${p99X.toFixed(1)}" y1="${y + 3}" x2="${p99X.toFixed(1)}" y2="${y + 27}" stroke="#f0f6fc" stroke-width="1.5" stroke-dasharray="2,2"><title>p99 = ${sc.stagesMs.total.p99.toFixed(3)} ms</title></line>` +
        `<text x="${leftPad + chartW + 8}" y="${y + 19}" fill="#8b949e" font-size="11" font-family="ui-monospace, monospace">p50 ${sc.stagesMs.total.p50.toFixed(2)} / p99 ${sc.stagesMs.total.p99.toFixed(2)} ms</text>` +
        `</g>`
      );
    })
    .join('');

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Stage bottleneck breakdown">${legend}${rows}</svg>`;
}

export function renderWaterfallSvg(rungs: readonly AblationRungResult[]): string {
  const width = 880;
  const height = 270;
  const leftPad = 68;
  const bottomPad = 56;
  const topPad = 28;
  const plotW = width - leftPad - 32;
  const plotH = height - topPad - bottomPad;

  const entries: {
    readonly label: string;
    readonly p50Ms: number;
    readonly speedupLabel: string;
    readonly executed: boolean;
  }[] = [];

  const firstExec = rungs.find((r) => r.status === 'executed');
  if (firstExec && firstExec.scenariosOff.length > 0) {
    const meanOff =
      firstExec.scenariosOff.reduce((a, s) => a + s.stagesMs.total.p50, 0) /
      firstExec.scenariosOff.length;
    entries.push({
      label: `${firstExec.rungId} OFF (${firstExec.offProfile})`,
      p50Ms: meanOff,
      speedupLabel: '1.00x baseline',
      executed: true,
    });
  }

  for (const r of rungs) {
    if (r.status === 'executed' && r.scenariosOn.length > 0) {
      const meanOn =
        r.scenariosOn.reduce((a, s) => a + s.stagesMs.total.p50, 0) / r.scenariosOn.length;
      entries.push({
        label: `${r.rungId} ON (${r.onProfile})`,
        p50Ms: meanOn,
        speedupLabel: `${r.speedupGeomean.toFixed(2)}x`,
        executed: true,
      });
    } else {
      entries.push({
        label: `${r.rungId} (${r.onProfile})`,
        p50Ms: 0,
        speedupLabel: r.status === 'skipped-jitless-no-wasm' ? 'jitless skip' : 'await C-ABI',
        executed: false,
      });
    }
  }

  const maxMs = Math.max(0.5, ...entries.map((e) => e.p50Ms * 1.18));
  const colW = plotW / Math.max(1, entries.length);

  const bars = entries
    .map((e, i) => {
      const cx = leftPad + i * colW + colW * 0.14;
      const bw = colW * 0.72;
      if (!e.executed) {
        return (
          `<g>` +
          `<rect x="${cx.toFixed(1)}" y="${topPad + plotH - 26}" width="${bw.toFixed(1)}" height="26" rx="4" fill="none" stroke="#484f58" stroke-dasharray="4,3" />` +
          `<text x="${(cx + bw * 0.5).toFixed(1)}" y="${topPad + plotH - 9}" text-anchor="middle" fill="#8b949e" font-size="10">${esc(e.speedupLabel)}</text>` +
          `<text x="${(cx + bw * 0.5).toFixed(1)}" y="${topPad + plotH + 18}" text-anchor="middle" fill="#8b949e" font-size="10">${esc(e.label)}</text>` +
          `</g>`
        );
      }
      const bh = Math.max(4, (e.p50Ms / maxMs) * plotH);
      const by = topPad + plotH - bh;
      const color = i === 0 ? '#6e7681' : '#2ea043';
      return (
        `<g>` +
        `<rect x="${cx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="4" fill="${color}" />` +
        `<text x="${(cx + bw * 0.5).toFixed(1)}" y="${(by - 6).toFixed(1)}" text-anchor="middle" fill="#e6edf3" font-size="11" font-family="ui-monospace, monospace">${e.p50Ms.toFixed(2)} ms (${esc(e.speedupLabel)})</text>` +
        `<text x="${(cx + bw * 0.5).toFixed(1)}" y="${topPad + plotH + 18}" text-anchor="middle" fill="#c9d1d9" font-size="10">${esc(e.label)}</text>` +
        `</g>`
      );
    })
    .join('');

  return (
    `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="L0 to L4 optimization waterfall">` +
    `<line x1="${leftPad}" y1="${topPad + plotH}" x2="${width - 24}" y2="${topPad + plotH}" stroke="#30363d" />` +
    `<text x="12" y="${topPad + 12}" fill="#8b949e" font-size="11">Mean Step p50 (ms)</text>` +
    bars +
    `</svg>`
  );
}

export function renderScalingSvg(bench: BenchmarkReport): string {
  const s1Ids = ['S1-64', 'S1-200', 'S1-1000', 'S1-3000'] as const;
  const series: { label: string; color: string; points: { bodies: number; ms: number }[] }[] = [];
  const palette = ['#f85149', '#58a6ff', '#3fb950', '#bc8cff', '#d29922'];
  let colorIdx = 0;

  for (const r of bench.rungs) {
    if (r.status !== 'executed') continue;
    if (series.length === 0 && r.scenariosOff.length > 0) {
      const pts = s1Ids
        .map((id) => {
          const found = r.scenariosOff.find((s) => s.scenarioId === id);
          return found ? { bodies: found.bodyCountPeak, ms: found.stagesMs.total.p50 } : null;
        })
        .filter((x): x is { bodies: number; ms: number } => x !== null);
      if (pts.length > 0) {
        series.push({ label: r.offProfile, color: palette[colorIdx++ % palette.length]!, points: pts });
      }
    }
    const onPts = s1Ids
      .map((id) => {
        const found = r.scenariosOn.find((s) => s.scenarioId === id);
        return found ? { bodies: found.bodyCountPeak, ms: found.stagesMs.total.p50 } : null;
      })
      .filter((x): x is { bodies: number; ms: number } => x !== null);
    if (onPts.length > 0) {
      series.push({ label: r.onProfile, color: palette[colorIdx++ % palette.length]!, points: onPts });
    }
  }

  if (series.length === 0) {
    return '<div class="empty-note">No S1 body-scaling points available.</div>';
  }

  const width = 880;
  const height = 260;
  const left = 64;
  const right = 32;
  const top = 32;
  const bottom = 42;
  const pw = width - left - right;
  const ph = height - top - bottom;

  const maxBodies = Math.max(120, ...series.flatMap((s) => s.points.map((p) => p.bodies)));
  const maxMs = Math.max(1.0, ...series.flatMap((s) => s.points.map((p) => p.ms * 1.15)));
  const mapX = (b: number) => left + (Math.log10(Math.max(32, b)) - Math.log10(32)) / (Math.log10(maxBodies) - Math.log10(32)) * pw;
  const mapY = (ms: number) => top + ph - (ms / maxMs) * ph;

  const thresholdX = mapX(96);
  const budgetY = mapY(16.67);

  const lines = series
    .map((s, idx) => {
      const poly = s.points.map((p) => `${mapX(p.bodies).toFixed(1)},${mapY(p.ms).toFixed(1)}`).join(' ');
      const dots = s.points
        .map(
          (p) =>
            `<circle cx="${mapX(p.bodies).toFixed(1)}" cy="${mapY(p.ms).toFixed(1)}" r="4" fill="${s.color}"><title>${esc(s.label)} @ ${p.bodies} bodies: ${p.ms.toFixed(3)} ms</title></circle>`,
        )
        .join('');
      const leg =
        `<g transform="translate(${left + idx * 155}, 14)">` +
        `<line x1="0" y1="6" x2="16" y2="6" stroke="${s.color}" stroke-width="2.5" />` +
        `<text x="22" y="10" fill="#c9d1d9" font-size="11">${esc(s.label)}</text>` +
        `</g>`;
      return `<polyline fill="none" stroke="${s.color}" stroke-width="2.2" points="${poly}" />${dots}${leg}`;
    })
    .join('');

  return (
    `<svg viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Body count scaling and Rayon threshold">` +
    `<line x1="${left}" y1="${top + ph}" x2="${width - right}" y2="${top + ph}" stroke="#30363d" />` +
    `<line x1="${left}" y1="${top}" x2="${left}" y2="${top + ph}" stroke="#30363d" />` +
    `<line x1="${thresholdX.toFixed(1)}" y1="${top}" x2="${thresholdX.toFixed(1)}" y2="${top + ph}" stroke="#d29922" stroke-dasharray="4,4" />` +
    `<text x="${(thresholdX + 6).toFixed(1)}" y="${top + 14}" fill="#d29922" font-size="10">parallelBodyThreshold (96)</text>` +
    (budgetY >= top
      ? `<line x1="${left}" y1="${budgetY.toFixed(1)}" x2="${width - right}" y2="${budgetY.toFixed(1)}" stroke="#f85149" stroke-dasharray="3,3" /><text x="${width - right - 95}" y="${(budgetY - 5).toFixed(1)}" fill="#f85149" font-size="10">16.67ms 60Hz budget</text>`
      : '') +
    (['64', '200', '1000', '3000'] as const)
      .filter((v) => Number(v) <= maxBodies * 1.05)
      .map(
        (v) =>
          `<text x="${mapX(Number(v)).toFixed(1)}" y="${top + ph + 18}" text-anchor="middle" fill="#8b949e" font-size="11">${v} bodies</text>`,
      )
      .join('') +
    lines +
    `</svg>`
  );
}

export function renderCaseCard(c: CaseResult): string {
  const badgeClass = c.passed ? 'badge-pass' : 'badge-fail';
  const imgTag = c.screenshotBase64Png
    ? `<img src="data:image/png;base64,${c.screenshotBase64Png}" alt="${esc(c.id)} keyframe" class="case-img" />`
    : c.screenshotRelPath
      ? `<img src="${esc(c.screenshotRelPath)}" alt="${esc(c.id)} keyframe" class="case-img" />`
      : `<div class="case-img-placeholder">Headless simulation verified (${c.debugLineFloatCount} debug line floats)</div>`;

  const checkItems = c.checks
    .map(
      (chk) =>
        `<li><span class="${chk.passed ? 'ok-dot' : 'fail-dot'}">${chk.passed ? 'PASS' : 'FAIL'}</span> <strong>${esc(chk.name)}</strong>: <code>${esc(chk.observed)}</code></li>`,
    )
    .join('');

  return (
    `<article class="case-card">` +
    `<header class="case-hdr"><div><strong>${esc(c.id)}</strong> — ${esc(c.title)}</div><span class="badge ${badgeClass}">${c.passed ? 'PASS' : 'FAIL'}</span></header>` +
    imgTag +
    `<div class="case-meta">Frames: ${c.totalFrames} (Keyframe @ #${c.keyframeTick}) | NaN: ${c.nanCount} | Tunneling: ${c.tunnelingCount} | DebugLines: ${c.debugLineFloatCount} floats</div>` +
    `<ul class="check-list">${checkItems}</ul>` +
    `</article>`
  );
}

export function generateOfflineSingleFileHtml(
  verification: VerificationReport,
  benchmark: BenchmarkReport,
): string {
  const thermalPoints =
    benchmark.rungs
      .flatMap((r) => [...(r.extraVariants?.flatMap((v) => v.scenarios) ?? []), ...r.scenariosOn])
      .find((s) => s.thermalCurve && s.thermalCurve.length > 0)?.thermalCurve ?? [];

  const parityRows = verification.parity
    .map(
      (p) =>
        `<tr>` +
        `<td>${esc(p.label)}</td>` +
        `<td>${p.executed ? 'EXECUTED' : `SKIPPED (${esc(p.skipReason ?? '')})`}</td>` +
        `<td>${p.executed ? `${p.maxPositionDeviationM.toExponential(3)} m` : '-'}</td>` +
        `<td>${p.executed ? `${p.snapshotRollbackMaxErrorM.toExponential(3)} m` : '-'}</td>` +
        `<td><span class="badge ${p.passed ? 'badge-pass' : 'badge-fail'}">${p.passed ? 'PASS' : 'FAIL'}</span></td>` +
        `</tr>`,
    )
    .join('');

  const platformRows = benchmark.crossPlatformRows
    .map(
      (r) =>
        `<tr>` +
        `<td><strong>${esc(r.platformTag)}</strong></td>` +
        `<td>${esc(r.osArch)}</td>` +
        `<td><code>${esc(r.backend)}</code></td>` +
        `<td><code>${esc(r.simdIsa)}</code></td>` +
        `<td>${r.poolThreads}T</td>` +
        `<td>${r.zeroWasmVerified ? '0 .wasm (Verified)' : 'WASM Baseline'}</td>` +
        `<td>${r.binaryDeltaKb >= 0 ? `+${r.binaryDeltaKb}` : r.binaryDeltaKb} KB</td>` +
        `<td>${esc(r.v1ToV6Passed)}</td>` +
        `<td>${r.s11000P50Ms.toFixed(2)} ms</td>` +
        `<td>${r.s4QueryP50Ms.toFixed(2)} ms</td>` +
        `<td>${r.s5SoftP50Ms.toFixed(2)} ms</td>` +
        `<td><strong>${r.l0ToL4NetSpeedup.toFixed(2)}x</strong></td>` +
        `</tr>`,
    )
    .join('');

  const rungDetailRows = benchmark.rungs
    .map((r) => {
      const s3On = r.scenariosOn.find((s) => s.scenarioId === 'S3-1000') ?? r.scenariosOn[0];
      const s3Off = r.scenariosOff.find((s) => s.scenarioId === 'S3-1000') ?? r.scenariosOff[0];
      return (
        `<tr>` +
        `<td><strong>${esc(r.rungId)}</strong></td>` +
        `<td>${esc(r.offProfile)} → ${esc(r.onProfile)}</td>` +
        `<td>${esc(r.status)}</td>` +
        `<td><code>${esc(r.probeNotes)}</code></td>` +
        `<td>${r.status === 'executed' ? `${r.speedupGeomean.toFixed(2)}x` : '-'}</td>` +
        `<td>${s3Off && s3On ? `${s3Off.ffiCallsPerTickMean.toFixed(0)} → ${s3On.ffiCallsPerTickMean.toFixed(0)}` : '-'}</td>` +
        `<td>${s3On ? `${s3On.heapDeltaKb.toFixed(1)} KB (GC:${s3On.gcPauseEventsEstimate})` : '-'}</td>` +
        `</tr>`
      );
    })
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ForgeAX Native Physics Verification &amp; L0-L4 Ablation Report (${esc(benchmark.platformTag)})</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0d1117;
      --panel: #161b22;
      --border: #30363d;
      --fg: #e6edf3;
      --muted: #8b949e;
      --pass: #238636;
      --fail: #da3633;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 32px 48px;
      background: var(--bg);
      color: var(--fg);
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
      line-height: 1.5;
    }
    header.page-hdr {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      border-bottom: 1px solid var(--border);
      padding-bottom: 16px;
      margin-bottom: 24px;
    }
    h1 { margin: 0 0 6px; font-size: 22px; }
    h2 { margin: 0 0 12px; font-size: 16px; color: #f0f6fc; }
    .sub-meta { color: var(--muted); font-size: 13px; font-family: ui-monospace, monospace; }
    .panel {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px 20px;
      margin-bottom: 22px;
    }
    .badge {
      display: inline-block;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
    }
    .badge-pass { background: rgba(35, 134, 54, 0.25); color: #3fb950; border: 1px solid #238636; }
    .badge-fail { background: rgba(218, 54, 51, 0.25); color: #ff7b72; border: 1px solid #da3633; }
    .case-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
      gap: 16px;
    }
    .case-card {
      background: #0d1117;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
    }
    .case-hdr {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      margin-bottom: 10px;
    }
    .case-img {
      width: 100%;
      aspect-ratio: 16 / 9;
      object-fit: cover;
      border-radius: 6px;
      border: 1px solid #21262d;
      background: #010409;
    }
    .case-img-placeholder {
      width: 100%;
      aspect-ratio: 16 / 9;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 6px;
      background: #010409;
      color: var(--muted);
      font-size: 12px;
      border: 1px dashed var(--border);
    }
    .case-meta {
      font-size: 11px;
      color: var(--muted);
      margin: 8px 0;
      font-family: ui-monospace, monospace;
    }
    .check-list {
      margin: 0;
      padding-left: 16px;
      font-size: 12px;
    }
    .check-list li { margin-bottom: 4px; }
    .ok-dot { color: #3fb950; font-weight: 700; }
    .fail-dot { color: #ff7b72; font-weight: 700; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }
    th, td {
      text-align: left;
      padding: 8px 10px;
      border-bottom: 1px solid #21262d;
    }
    th { color: var(--muted); font-weight: 600; background: #0d1117; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      background: rgba(110, 118, 129, 0.2);
      padding: 1px 5px;
      border-radius: 4px;
    }
    canvas#thermal-canvas {
      width: 100%;
      height: 180px;
      display: block;
      margin-top: 12px;
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 6px;
    }
  </style>
</head>
<body>
  <header class="page-hdr">
    <div>
      <h1>ForgeAX Native Physics Verification &amp; Progressive Ablation Dashboard</h1>
      <div class="sub-meta">
        Platform: ${esc(benchmark.platformTag)} (${esc(benchmark.hostMetadata.os)}/${esc(benchmark.hostMetadata.arch)}, ${esc(benchmark.hostMetadata.cpuModel)}) |
        Seed: ${esc(benchmark.config.seedHex)} | dt: ${(benchmark.config.dtSeconds * 1000).toFixed(2)} ms |
        Solver Iters: ${benchmark.config.solverIterations} |
        Frames: ${benchmark.config.warmupFrames} warmup + ${benchmark.config.sampledFrames} sampled |
        Generated: ${esc(benchmark.generatedAtIso)}
      </div>
    </div>
    <span class="badge ${verification.allCasesPassed ? 'badge-pass' : 'badge-fail'}">
      ${verification.allCasesPassed ? 'V1-V6 & PARITY ALL PASS' : 'VERIFICATION ATTENTION'}
    </span>
  </header>

  <section class="panel">
    <h2>1. Stage Bottleneck Breakdown (Sync / Broad / Narrow / Solver / CCD / Writeback / Query — p50 Stacked &amp; p99 Dashed Marker)</h2>
    ${renderStageStackedSvg(benchmark)}
  </section>

  <section class="panel">
    <h2>2. L0 → L4 Progressive Optimization Waterfall &amp; Capabilities Probe Audit</h2>
    ${renderWaterfallSvg(benchmark.rungs)}
    <table style="margin-top: 12px;">
      <thead>
        <tr>
          <th>Rung</th>
          <th>Comparison (OFF → ON)</th>
          <th>Status</th>
          <th>Active Capabilities Probe</th>
          <th>Geomean Speedup</th>
          <th>FFI Calls/Tick (S3)</th>
          <th>V8 Heap Delta</th>
        </tr>
      </thead>
      <tbody>${rungDetailRows}</tbody>
    </table>
  </section>

  <section class="panel">
    <h2>3. S1 Body-Count Scaling (64 → 3,000), Rayon Threshold Inflection &amp; Steady Thermal Timeline</h2>
    ${renderScalingSvg(benchmark)}
    <canvas id="thermal-canvas" width="860" height="180"></canvas>
  </section>

  <section class="panel">
    <h2>4. V1–V6 Real Rendered Keyframe Captures, Assertions &amp; Cross-Platform Summary</h2>
    <table style="margin-bottom: 18px;">
      <thead>
        <tr>
          <th>Platform</th>
          <th>OS / Arch</th>
          <th>Active Backend</th>
          <th>SIMD ISA</th>
          <th>Threads</th>
          <th>Zero-WASM Gate</th>
          <th>Binary Delta</th>
          <th>V1–V6</th>
          <th>S1-1000 p50</th>
          <th>S4-Query p50</th>
          <th>S5-Soft p50</th>
          <th>Net Speedup</th>
        </tr>
      </thead>
      <tbody>${platformRows}</tbody>
    </table>

    <table style="margin-bottom: 18px;">
      <thead>
        <tr>
          <th>Cross-Backend Deterministic Parity Check (1T, deterministic=true)</th>
          <th>Execution</th>
          <th>Max Trajectory Deviation (&lt; 1e-3 m)</th>
          <th>Snapshot Rollback Error (&lt; 1e-6 m)</th>
          <th>Gate</th>
        </tr>
      </thead>
      <tbody>${parityRows}</tbody>
    </table>

    <div class="case-grid">
      ${verification.cases.map(renderCaseCard).join('')}
    </div>
  </section>

  <script>
    (function drawThermalCanvas() {
      const canvas = document.getElementById('thermal-canvas');
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const thermal = ${JSON.stringify(thermalPoints)};
      const scenarios = ${JSON.stringify(
        pickActiveScenarios(benchmark).map((s) => ({
          id: s.scenarioId,
          p50: s.stagesMs.total.p50,
          p95: s.stagesMs.total.p95,
          p99: s.stagesMs.total.p99,
        })),
      )};
      const W = canvas.width;
      const H = canvas.height;
      ctx.fillStyle = '#0d1117';
      ctx.fillRect(0, 0, W, H);

      if (thermal.length > 1) {
        const maxY = Math.max(2, ...thermal.map((p) => p.windowP99Ms * 1.15));
        ctx.fillStyle = '#8b949e';
        ctx.font = '11px ui-monospace, monospace';
        ctx.fillText('30s Steady Thermal Curve (p50 green / p99 purple, ms/step vs elapsed seconds)', 16, 18);
        const plotL = 48, plotR = W - 20, plotT = 28, plotB = H - 24;
        const mapX = (i) => plotL + (i / (thermal.length - 1)) * (plotR - plotL);
        const mapY = (v) => plotB - (v / maxY) * (plotB - plotT);
        ctx.strokeStyle = '#30363d';
        ctx.beginPath(); ctx.moveTo(plotL, plotB); ctx.lineTo(plotR, plotB); ctx.stroke();
        for (const [key, color] of [['windowP50Ms', '#3fb950'], ['windowP99Ms', '#bc8cff']]) {
          ctx.strokeStyle = color;
          ctx.lineWidth = 2;
          ctx.beginPath();
          thermal.forEach((pt, idx) => {
            const x = mapX(idx), y = mapY(pt[key]);
            if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          });
          ctx.stroke();
        }
      } else {
        ctx.fillStyle = '#8b949e';
        ctx.font = '11px ui-monospace, monospace';
        ctx.fillText('Canvas Percentile Dispersion View (p50 green / p95 amber / p99 purple across S1-S5; pass --thermal for 1800-frame 30s curve)', 16, 18);
        if (scenarios.length === 0) return;
        const maxV = Math.max(1, ...scenarios.map((s) => s.p99 * 1.15));
        const plotL = 50, plotR = W - 20, plotT = 32, plotB = H - 26;
        const colW = (plotR - plotL) / scenarios.length;
        scenarios.forEach((s, idx) => {
          const gx = plotL + idx * colW + colW * 0.18;
          const bw = colW * 0.2;
          [['p50', '#3fb950', 0], ['p95', '#d29922', 1], ['p99', '#bc8cff', 2]].forEach(([k, col, off]) => {
            const bh = Math.max(2, (s[k] / maxV) * (plotB - plotT));
            ctx.fillStyle = col;
            ctx.fillRect(gx + off * (bw + 2), plotB - bh, bw, bh);
          });
          ctx.fillStyle = '#c9d1d9';
          ctx.fillText(s.id, gx, plotB + 15);
        });
      }
    })();
  </script>
</body>
</html>`;
}
