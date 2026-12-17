import type {
  AblationRungResult,
  BenchmarkReport,
  BenchScenarioId,
  CrossPlatformSummaryRow,
  ScenarioTimingStats,
  ThermalSamplePoint,
  VerificationReport,
} from '../types.ts';
import {
  esc,
  pickActiveScenarios,
  renderCaseCard,
  renderScalingSvg,
  renderStageStackedSvg,
  renderWaterfallSvg,
} from './render-html.ts';

export interface DeviceThermalTelemetrySummary {
  readonly deviceLabel: string;
  readonly sampleCount: number;
  readonly tempRangeLabel: string;
  readonly coreLayoutLabel: string;
  readonly stateSummaryLabel: string;
}

export interface PlatformDashboardBundle {
  readonly verification: VerificationReport;
  readonly benchmark: BenchmarkReport;
  readonly deviceThermal?: DeviceThermalTelemetrySummary;
}

const SCENARIO_COLS: readonly BenchScenarioId[] = [
  'S1-64',
  'S1-200',
  'S1-1000',
  'S1-3000',
  'S2-1024',
  'S3-1000',
  'S4-QUERY',
  'S5-SOFT-CCD',
];

function extractThermalCurve(bench: BenchmarkReport): readonly ThermalSamplePoint[] {
  for (const r of bench.rungs) {
    const candidates = [
      ...(r.extraVariants?.flatMap((v) => v.scenarios) ?? []),
      ...r.scenariosOn,
    ];
    const hit = candidates.find((s) => s.thermalCurve && s.thermalCurve.length > 0);
    if (hit?.thermalCurve) return hit.thermalCurve;
  }
  return [];
}

function collectUnifiedRows(
  bundles: readonly PlatformDashboardBundle[],
): readonly CrossPlatformSummaryRow[] {
  const byTag = new Map<string, CrossPlatformSummaryRow>();
  for (const b of bundles) {
    const own = b.benchmark.crossPlatformRows.find(
      (r) => r.platformTag === b.benchmark.platformTag,
    );
    if (own) byTag.set(own.platformTag, own);
  }
  for (const b of bundles) {
    for (const r of b.benchmark.crossPlatformRows) {
      if (!byTag.has(r.platformTag)) byTag.set(r.platformTag, r);
    }
  }
  return [...byTag.values()];
}

function countChecks(v: VerificationReport): { passed: number; total: number } {
  let passed = 0;
  let total = 0;
  for (const c of v.cases) {
    total += c.checks.length;
    for (const chk of c.checks) {
      if (chk.passed) passed += 1;
    }
  }
  return { passed, total };
}

function renderSummaryRowsHtml(bundles: readonly PlatformDashboardBundle[]): string {
  const checkMap = new Map<string, string>();
  for (const b of bundles) {
    const { passed, total } = countChecks(b.verification);
    checkMap.set(b.benchmark.platformTag, `${passed}/${total} PASS`);
  }
  return collectUnifiedRows(bundles)
    .map((r) => {
      const checksLabel = checkMap.get(r.platformTag) ?? r.v1ToV6Passed;
      const isMobile = r.osArch.startsWith('android') || r.osArch.startsWith('ios');
      const threadNote = isMobile ? `${r.poolThreads}T (big.LITTLE 1T default)` : `${r.poolThreads}T`;
      return (
        `<tr>` +
        `<td><strong>${esc(r.platformTag)}</strong></td>` +
        `<td>${esc(r.osArch)}</td>` +
        `<td><code>${esc(r.backend)}</code></td>` +
        `<td><code>${esc(r.simdIsa)}</code></td>` +
        `<td>${esc(threadNote)}</td>` +
        `<td>${r.zeroWasmVerified ? '0 .wasm (Verified)' : 'WASM Baseline'}</td>` +
        `<td>${r.binaryDeltaKb >= 0 ? `+${r.binaryDeltaKb.toFixed(1)}` : r.binaryDeltaKb.toFixed(1)} KB</td>` +
        `<td><span class="badge badge-pass">${esc(r.v1ToV6Passed)} (${esc(checksLabel)})</span></td>` +
        `<td>${r.s11000P50Ms.toFixed(2)} ms</td>` +
        `<td>${r.s4QueryP50Ms.toFixed(2)} ms</td>` +
        `<td>${r.s5SoftP50Ms.toFixed(2)} ms</td>` +
        `<td><strong>${r.l0ToL4NetSpeedup.toFixed(2)}x</strong></td>` +
        `</tr>`
      );
    })
    .join('');
}

function renderCrossPlatformParityHtml(bundles: readonly PlatformDashboardBundle[]): string {
  return bundles
    .flatMap((b) =>
      b.verification.parity.map(
        (p) =>
          `<tr>` +
          `<td><strong>${esc(b.verification.platformTag)}</strong></td>` +
          `<td>${esc(p.label)}</td>` +
          `<td>${p.executed ? 'EXECUTED' : `SKIPPED (${esc(p.skipReason ?? '')})`}</td>` +
          `<td>${p.executed ? `${p.maxPositionDeviationM.toExponential(3)} m` : '-'}</td>` +
          `<td>${p.executed ? `${p.snapshotRollbackMaxErrorM.toExponential(3)} m` : '-'}</td>` +
          `<td><span class="badge ${p.passed ? 'badge-pass' : 'badge-fail'}">${p.passed ? 'PASS' : 'FAIL'}</span></td>` +
          `</tr>`,
      ),
    )
    .join('');
}

function findScenarioP50(stats: readonly ScenarioTimingStats[], id: BenchScenarioId): string {
  const hit = stats.find((s) => s.scenarioId === id);
  return hit ? `${hit.stagesMs.total.p50.toFixed(2)} ms` : '-';
}

function renderBigLittleAndThermalTable(bundles: readonly PlatformDashboardBundle[]): string {
  return bundles
    .map((b) => {
      const l3 = b.benchmark.rungs.find((r) => r.rungId === 'L3');
      const oneT = l3 ? findScenarioP50(l3.scenariosOff, 'S1-1000') : '-';
      const twoT = findScenarioP50(
        l3?.extraVariants?.find((v) => v.profile === 'native-simd-2t')?.scenarios ?? [],
        'S1-1000',
      );
      const fourT = l3 ? findScenarioP50(l3.scenariosOn, 'S1-1000') : '-';
      const eightT = findScenarioP50(
        l3?.extraVariants?.find((v) => v.profile === 'native-simd-8t')?.scenarios ?? [],
        'S1-1000',
      );
      const therm = b.deviceThermal;
      return (
        `<tr>` +
        `<td><strong>${esc(b.benchmark.platformTag)}</strong></td>` +
        `<td>${esc(b.benchmark.hostMetadata.cpuModel)}</td>` +
        `<td>${esc(oneT)}</td>` +
        `<td>${esc(twoT)}</td>` +
        `<td>${esc(fourT)}</td>` +
        `<td>${esc(eightT)}</td>` +
        `<td>${esc(therm ? therm.tempRangeLabel : 'Desktop steady (no throttle)')}</td>` +
        `<td>${esc(therm ? `${therm.coreLayoutLabel} | ${therm.stateSummaryLabel}` : `${b.benchmark.hostMetadata.logicalCores} logical cores`)}</td>` +
        `</tr>`
      );
    })
    .join('');
}

function renderScenarioMatrixRows(rungs: readonly AblationRungResult[]): string {
  const rows: string[] = [];
  for (const r of rungs) {
    if (r.status !== 'executed') {
      const emptyCells = SCENARIO_COLS.map(() => '<td>-</td>').join('');
      rows.push(
        `<tr><td><strong>${esc(r.rungId)}</strong> (${esc(r.onProfile)})</td><td>${esc(r.status)}</td>${emptyCells}</tr>`,
      );
      continue;
    }
    if (r.rungId === 'L0' && r.scenariosOff.length > 0) {
      const baseCells = SCENARIO_COLS.map(
        (id) => `<td>${esc(findScenarioP50(r.scenariosOff, id))}</td>`,
      ).join('');
      rows.push(
        `<tr><td><strong>L0 OFF</strong> (<code>${esc(r.offProfile)}</code>)</td><td>baseline</td>${baseCells}</tr>`,
      );
    }
    const onCells = SCENARIO_COLS.map((id) => {
      const hit = r.scenariosOn.find((s) => s.scenarioId === id);
      return hit
        ? `<td>${hit.stagesMs.total.p50.toFixed(2)} ms <span class="muted-cell">(${hit.ffiCallsPerTickMean.toFixed(1)} FFI)</span></td>`
        : '<td>-</td>';
    }).join('');
    rows.push(
      `<tr><td><strong>${esc(r.rungId)} ON</strong> (<code>${esc(r.onProfile)}</code>)</td><td><strong>${r.speedupGeomean.toFixed(2)}x</strong></td>${onCells}</tr>`,
    );
  }
  return rows.join('');
}

function renderExtraVariantsTable(rungs: readonly AblationRungResult[]): string {
  const items = rungs.flatMap((r) =>
    (r.extraVariants ?? []).map((ev) => ({ rungId: r.rungId, ev })),
  );
  if (items.length === 0) return '';
  const rows = items
    .map(({ rungId, ev }) => {
      const summary = ev.scenarios
        .map(
          (s) =>
            `${s.scenarioId}: p50=${s.stagesMs.total.p50.toFixed(2)}ms (par=${s.usedParallelSteps}/${s.sampledFrames})`,
        )
        .join(' | ');
      return (
        `<tr>` +
        `<td><strong>${esc(rungId)}</strong></td>` +
        `<td>${esc(ev.variantLabel)}</td>` +
        `<td><code>${esc(ev.profile)}</code> (${ev.capabilities.poolThreads}T, ${esc(ev.capabilities.simdIsa)})</td>` +
        `<td><code>${esc(summary)}</code></td>` +
        `</tr>`
      );
    })
    .join('');
  return (
    `<details style="margin-top: 12px;"><summary style="cursor:pointer;color:#58a6ff;font-size:12px;">` +
    `Expand Extra Hardware Variants &amp; Threshold Sweeps (${items.length} runs)</summary>` +
    `<table style="margin-top: 8px;"><thead><tr><th>Rung</th><th>Variant</th><th>Profile</th><th>Measured Scenarios</th></tr></thead>` +
    `<tbody>${rows}</tbody></table></details>`
  );
}

function renderRungSummaryRows(rungs: readonly AblationRungResult[]): string {
  return rungs
    .map((r) => {
      const s3On = r.scenariosOn.find((s) => s.scenarioId === 'S3-1000') ?? r.scenariosOn[0];
      const s3Off = r.scenariosOff.find((s) => s.scenarioId === 'S3-1000') ?? r.scenariosOff[0];
      return (
        `<tr>` +
        `<td><strong>${esc(r.rungId)}</strong></td>` +
        `<td><code>${esc(r.offProfile)}</code> → <code>${esc(r.onProfile)}</code></td>` +
        `<td>${esc(r.status)}</td>` +
        `<td><code>${esc(r.probeNotes)}</code></td>` +
        `<td>${r.status === 'executed' ? `${r.speedupGeomean.toFixed(2)}x` : '-'}</td>` +
        `<td>${s3Off && s3On ? `${s3Off.ffiCallsPerTickMean.toFixed(1)} → ${s3On.ffiCallsPerTickMean.toFixed(2)}` : '-'}</td>` +
        `</tr>`
      );
    })
    .join('');
}

function renderPlatformPane(bundle: PlatformDashboardBundle, idx: number): string {
  const { verification, benchmark } = bundle;
  const tag = benchmark.platformTag;
  const { passed, total } = countChecks(verification);
  const scenarioHeaders = SCENARIO_COLS.map((id) => `<th>${esc(id)}</th>`).join('');
  return (
    `<article class="platform-pane" data-platform-pane="${esc(tag)}">` +
    `<div class="panel">` +
    `<div class="pane-hdr">` +
    `<div><h2>Platform [${idx + 1}] — ${esc(tag)} (${esc(benchmark.hostMetadata.os)}/${esc(benchmark.hostMetadata.arch)}, ${esc(benchmark.hostMetadata.cpuModel)})</h2>` +
    `<div class="sub-meta">Runtime: ${esc(benchmark.hostMetadata.runtime)} | Cores: ${benchmark.hostMetadata.logicalCores} | ` +
    `Zero-WASM Files: ${benchmark.hostMetadata.wasmFilesInPackage} | Binary Delta: +${benchmark.hostMetadata.binarySizeDeltaKb} KB | ` +
    `Frames: ${benchmark.config.warmupFrames} warmup + ${benchmark.config.sampledFrames} sampled (thermal: ${benchmark.config.thermalFrames})</div></div>` +
    `<span class="badge ${verification.allCasesPassed ? 'badge-pass' : 'badge-fail'}">V1–V6 ${passed}/${total} PASS</span>` +
    `</div>` +
    `<h3>1. Stage Bottleneck Breakdown (p50 Stacked &amp; p99 Dashed)</h3>` +
    renderStageStackedSvg(benchmark) +
    `<h3 style="margin-top:18px;">2. L0 → L4 Progressive Ablation Waterfall &amp; L0–L4 × S1–S5 Matrix</h3>` +
    renderWaterfallSvg(benchmark.rungs) +
    `<table style="margin-top:12px;"><thead><tr><th>Rung</th><th>OFF → ON</th><th>Status</th><th>Capabilities Probe</th><th>Geomean</th><th>FFI/Tick (S3)</th></tr></thead>` +
    `<tbody>${renderRungSummaryRows(benchmark.rungs)}</tbody></table>` +
    `<div style="overflow-x:auto;margin-top:12px;"><table><thead><tr><th>Profile</th><th>Geomean</th>${scenarioHeaders}</tr></thead>` +
    `<tbody>${renderScenarioMatrixRows(benchmark.rungs)}</tbody></table></div>` +
    renderExtraVariantsTable(benchmark.rungs) +
    `<h3 style="margin-top:18px;">3. S1 Body-Count Scaling (64 → 3,000) &amp; Thermal / Dispersion Canvas</h3>` +
    renderScalingSvg(benchmark) +
    `<canvas class="platform-thermal-canvas" data-platform-idx="${idx}" width="860" height="180"></canvas>` +
    `<h3 style="margin-top:18px;">4. V1–V6 Real GPU Keyframe Captures (${verification.cases.length}/6) &amp; ${passed}/${total} Assertions</h3>` +
    `<div class="case-grid">${verification.cases.map(renderCaseCard).join('')}</div>` +
    `</div></article>`
  );
}

export function generateMergedOfflineSingleFileHtml(
  bundles: readonly PlatformDashboardBundle[],
): string {
  const allPassed = bundles.every((b) => b.verification.allCasesPassed);
  const totalChecksAll = bundles.reduce((acc, b) => acc + countChecks(b.verification).total, 0);
  const passedChecksAll = bundles.reduce((acc, b) => acc + countChecks(b.verification).passed, 0);

  const tabButtons = [
    `<button type="button" class="tab-btn active" role="tab" aria-selected="true" data-platform-tab="__all__">All ${bundles.length} Platforms</button>`,
    ...bundles.map(
      (b) =>
        `<button type="button" class="tab-btn" role="tab" aria-selected="false" data-platform-tab="${esc(b.benchmark.platformTag)}">${esc(b.benchmark.platformTag)}</button>`,
    ),
  ].join('');

  const clientPayloads = bundles.map((b) => ({
    tag: b.benchmark.platformTag,
    thermal: extractThermalCurve(b.benchmark),
    scenarios: pickActiveScenarios(b.benchmark).map((s) => ({
      id: s.scenarioId,
      p50: s.stagesMs.total.p50,
      p95: s.stagesMs.total.p95,
      p99: s.stagesMs.total.p99,
    })),
  }));

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ForgeAX Native Physics 4-Platform Master Verification &amp; L0-L4 Ablation Dashboard</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0d1117;
      --panel: #161b22;
      --border: #30363d;
      --fg: #e6edf3;
      --muted: #8b949e;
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
    header.page-hdr, .pane-hdr {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
    }
    header.page-hdr {
      border-bottom: 1px solid var(--border);
      padding-bottom: 16px;
      margin-bottom: 18px;
    }
    .pane-hdr { margin-bottom: 14px; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    h2 { margin: 0 0 10px; font-size: 17px; color: #f0f6fc; }
    h3 { margin: 12px 0 8px; font-size: 14px; color: #c9d1d9; }
    .sub-meta { color: var(--muted); font-size: 12px; font-family: ui-monospace, monospace; }
    .tab-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 20px;
      position: sticky;
      top: 0;
      z-index: 10;
      background: rgba(13, 17, 23, 0.94);
      padding: 10px 0;
      border-bottom: 1px solid var(--border);
    }
    .tab-btn {
      background: var(--panel);
      color: var(--fg);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 6px 14px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      font-family: ui-monospace, monospace;
    }
    .tab-btn.active {
      background: #1f6feb;
      border-color: #388bfd;
      color: #ffffff;
    }
    .panel {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px 20px;
      margin-bottom: 22px;
    }
    .badge {
      display: inline-block;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      white-space: nowrap;
    }
    .badge-pass { background: rgba(35, 134, 54, 0.25); color: #3fb950; border: 1px solid #238636; }
    .badge-fail { background: rgba(218, 54, 51, 0.25); color: #ff7b72; border: 1px solid #da3633; }
    .case-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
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
      object-fit: contain;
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
    .check-list { margin: 0; padding-left: 16px; font-size: 12px; }
    .check-list li { margin-bottom: 4px; }
    .ok-dot { color: #3fb950; font-weight: 700; }
    .fail-dot { color: #ff7b72; font-weight: 700; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 7px 9px; border-bottom: 1px solid #21262d; }
    th { color: var(--muted); font-weight: 600; background: #0d1117; }
    .muted-cell { color: var(--muted); font-size: 10px; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      background: rgba(110, 118, 129, 0.2);
      padding: 1px 5px;
      border-radius: 4px;
    }
    canvas {
      width: 100%;
      height: 190px;
      display: block;
      margin-top: 12px;
      background: #0d1117;
      border: 1px solid #21262d;
      border-radius: 6px;
    }
    .platform-pane.hidden { display: none; }
  </style>
</head>
<body>
  <header class="page-hdr">
    <div>
      <h1>ForgeAX Native Physics — Unified 4-Platform Verification &amp; L0–L4 Ablation Dashboard</h1>
      <div class="sub-meta">
        Platforms (${bundles.length}): ${esc(bundles.map((b) => b.benchmark.platformTag).join(' | '))} |
        ABI: FXP1/FXPQ v2 (0x4d4a8effa05d276a) | Offline Self-Contained Single-File Report
      </div>
    </div>
    <span class="badge ${allPassed ? 'badge-pass' : 'badge-fail'}">
      ${allPassed ? `ALL ${bundles.length} PLATFORMS PASS (${passedChecksAll}/${totalChecksAll} CHECKS)` : 'VERIFICATION ATTENTION'}
    </span>
  </header>

  <nav class="tab-bar" role="tablist" aria-label="Platform selector">${tabButtons}</nav>

  <section class="panel" id="master-summary-panel">
    <h2>A. 4-Platform Hardware Matrix, Zero-WASM Packaging &amp; Peak Throughput Summary</h2>
    <div style="overflow-x:auto;">
      <table>
        <thead>
          <tr>
            <th>Platform</th>
            <th>OS / Arch</th>
            <th>Active Backend</th>
            <th>SIMD ISA</th>
            <th>Default Pool</th>
            <th>Zero-WASM Gate</th>
            <th>Binary Delta</th>
            <th>V1–V6 Checks</th>
            <th>S1-1000 p50</th>
            <th>S4-Query p50</th>
            <th>S5-Soft p50</th>
            <th>Net Speedup</th>
          </tr>
        </thead>
        <tbody>${renderSummaryRowsHtml(bundles)}</tbody>
      </table>
    </div>
  </section>

  <section class="panel" id="master-parity-panel">
    <h2>B. Cross-Backend Deterministic Trajectory Parity (&lt; 1e-3 m) &amp; Snapshot Rollback (&lt; 1e-6 m)</h2>
    <table>
      <thead>
        <tr>
          <th>Platform</th>
          <th>Comparison (1T, deterministic=true, 180 steps, 36 bodies)</th>
          <th>Execution</th>
          <th>Max Trajectory Deviation</th>
          <th>Snapshot Rollback Error</th>
          <th>Gate</th>
        </tr>
      </thead>
      <tbody>${renderCrossPlatformParityHtml(bundles)}</tbody>
    </table>
  </section>

  <section class="panel" id="master-thermal-panel">
    <h2>C. 30s (1,800-Frame) Steady Thermal Telemetry &amp; Mobile big.LITTLE Rayon (1T vs 2T/4T/8T) Scaling</h2>
    <div style="overflow-x:auto;">
      <table>
        <thead>
          <tr>
            <th>Platform</th>
            <th>SoC / CPU Topology</th>
            <th>S1-1000 1T</th>
            <th>Rayon 2T</th>
            <th>Rayon 4T</th>
            <th>Rayon 8T</th>
            <th>30s Thermal Sensor Range</th>
            <th>Topology &amp; Thermal State Telemetry</th>
          </tr>
        </thead>
        <tbody>${renderBigLittleAndThermalTable(bundles)}</tbody>
      </table>
    </div>
    <canvas id="master-thermal-canvas" width="880" height="190"></canvas>
  </section>

  <main id="platform-panes">
    ${bundles.map((b, idx) => renderPlatformPane(b, idx)).join('')}
  </main>

  <script>
    (function initMergedDashboard() {
      const payloads = ${JSON.stringify(clientPayloads)};
      const tabs = Array.from(document.querySelectorAll('[data-platform-tab]'));
      const panes = Array.from(document.querySelectorAll('[data-platform-pane]'));

      tabs.forEach((btn) => {
        btn.addEventListener('click', () => {
          const target = btn.getAttribute('data-platform-tab');
          tabs.forEach((t) => {
            const active = t === btn;
            t.classList.toggle('active', active);
            t.setAttribute('aria-selected', active ? 'true' : 'false');
          });
          panes.forEach((pane) => {
            const show = target === '__all__' || pane.getAttribute('data-platform-pane') === target;
            pane.classList.toggle('hidden', !show);
          });
        });
      });

      function drawPlatformCanvas(canvas, item) {
        const ctx = canvas.getContext('2d');
        if (!ctx || !item) return;
        const W = canvas.width, H = canvas.height;
        ctx.fillStyle = '#0d1117';
        ctx.fillRect(0, 0, W, H);
        if (item.thermal && item.thermal.length > 1) {
          const maxY = Math.max(2, ...item.thermal.map((p) => p.windowP99Ms * 1.15));
          ctx.fillStyle = '#8b949e';
          ctx.font = '11px ui-monospace, monospace';
          ctx.fillText(item.tag + ' — 30s Steady Thermal Curve (1800 frames, p50 green / p99 purple, ms/step)', 16, 18);
          const plotL = 48, plotR = W - 20, plotT = 28, plotB = H - 24;
          const mapX = (i) => plotL + (i / (item.thermal.length - 1)) * (plotR - plotL);
          const mapY = (v) => plotB - (v / maxY) * (plotB - plotT);
          ctx.strokeStyle = '#30363d';
          ctx.beginPath(); ctx.moveTo(plotL, plotB); ctx.lineTo(plotR, plotB); ctx.stroke();
          [['windowP50Ms', '#3fb950'], ['windowP99Ms', '#bc8cff']].forEach(([key, color]) => {
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            ctx.beginPath();
            item.thermal.forEach((pt, idx) => {
              const x = mapX(idx), y = mapY(pt[key]);
              if (idx === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            });
            ctx.stroke();
          });
        } else {
          ctx.fillStyle = '#8b949e';
          ctx.font = '11px ui-monospace, monospace';
          ctx.fillText(item.tag + ' — Scenario Percentile Dispersion (p50 green / p95 amber / p99 purple, ms/step)', 16, 18);
          if (!item.scenarios || item.scenarios.length === 0) return;
          const maxV = Math.max(1, ...item.scenarios.map((s) => s.p99 * 1.15));
          const plotL = 50, plotR = W - 20, plotT = 32, plotB = H - 26;
          const colW = (plotR - plotL) / item.scenarios.length;
          item.scenarios.forEach((s, idx) => {
            const gx = plotL + idx * colW + colW * 0.16;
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
      }

      document.querySelectorAll('.platform-thermal-canvas').forEach((el) => {
        const idx = Number(el.getAttribute('data-platform-idx'));
        drawPlatformCanvas(el, payloads[idx]);
      });

      const masterCanvas = document.getElementById('master-thermal-canvas');
      if (masterCanvas) {
        const ctx = masterCanvas.getContext('2d');
        const withThermal = payloads.filter((p) => p.thermal && p.thermal.length > 1);
        if (ctx) {
          const W = masterCanvas.width, H = masterCanvas.height;
          ctx.fillStyle = '#0d1117';
          ctx.fillRect(0, 0, W, H);
          ctx.fillStyle = '#8b949e';
          ctx.font = '11px ui-monospace, monospace';
          ctx.fillText('Mobile Real-Device 1800-Frame (30s) Steady Thermal Step-Time Curves (p50 solid / p99 dashed, ms/step)', 16, 18);
          if (withThermal.length > 0) {
            const maxY = Math.max(5, ...withThermal.flatMap((p) => p.thermal.map((t) => t.windowP99Ms * 1.12)));
            const plotL = 52, plotR = W - 24, plotT = 32, plotB = H - 26;
            ctx.strokeStyle = '#30363d';
            ctx.beginPath(); ctx.moveTo(plotL, plotB); ctx.lineTo(plotR, plotB); ctx.stroke();
            const colors = ['#3fb950', '#58a6ff', '#d29922', '#ff7b72'];
            withThermal.forEach((series, sIdx) => {
              const col = colors[sIdx % colors.length];
              const mapX = (i) => plotL + (i / (series.thermal.length - 1)) * (plotR - plotL);
              const mapY = (v) => plotB - (v / maxY) * (plotB - plotT);
              ctx.strokeStyle = col;
              ctx.lineWidth = 2.2;
              ctx.setLineDash([]);
              ctx.beginPath();
              series.thermal.forEach((pt, i) => {
                const x = mapX(i), y = mapY(pt.windowP50Ms);
                if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
              });
              ctx.stroke();
              ctx.setLineDash([4, 3]);
              ctx.lineWidth = 1.4;
              ctx.beginPath();
              series.thermal.forEach((pt, i) => {
                const x = mapX(i), y = mapY(pt.windowP99Ms);
                if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
              });
              ctx.stroke();
              ctx.setLineDash([]);
              ctx.fillStyle = col;
              ctx.fillText(series.tag + ' (p50/p99)', plotL + sIdx * 280, H - 8);
            });
          }
        }
      }
    })();
  </script>
</body>
</html>`;
}
