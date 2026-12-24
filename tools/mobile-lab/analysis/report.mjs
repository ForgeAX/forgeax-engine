import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PHASE1_DEVICE_CATALOG } from '../devices/pool.mjs';
import {
  computeBatchCounts,
  loadBatchState,
  PHASE1_HOSTS,
  primaryBrowserLabelForPlatform,
} from '../runner/batch-runner.mjs';
import { DEFAULT_LAB_ROOT } from '../scenarios/build-game-3d-web.mjs';

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatMs(val) {
  return typeof val === 'number' && Number.isFinite(val) ? `${val.toFixed(2)} ms` : '&mdash;';
}

function hostDisplayLabel(cell) {
  if (cell.host === 'browser') {
    const kind = cell.browserKind === 'safari' || cell.platform === 'ios' ? 'Safari' : 'Chrome';
    return `browser (${kind})`;
  }
  if (cell.host === 'ios-chrome') {
    return 'ios-chrome (Supplementary)';
  }
  return cell.host;
}

function renderTimingColumnRow(label, col) {
  if (!col || col.value === null || col.unavailableReason) {
    const reason = col?.unavailableReason || 'not-sampled';
    return `<tr><td>${escapeHtml(label)}</td><td colspan="5" class="na">null (${escapeHtml(reason)})</td></tr>`;
  }
  const worst = col.worst1sWindow
    ? `${col.worst1sWindow.meanIntervalMs} ms (${col.worst1sWindow.frames}f / ${col.worst1sWindow.durationMs}ms)`
    : '&mdash;';
  return `<tr>
    <td>${escapeHtml(label)}</td>
    <td>${formatMs(col.meanMs)}</td>
    <td>${formatMs(col.p50Ms)}</td>
    <td>${formatMs(col.p95Ms)}</td>
    <td>${formatMs(col.p99Ms)}</td>
    <td>${escapeHtml(worst)}</td>
  </tr>`;
}

function renderFrameIntervalSvg(cellsForChart) {
  const withPerf = cellsForChart.filter(
    (c) => c.metricsSummary?.steadyPerfSummary?.meanIntervalMs != null,
  );
  if (withPerf.length === 0) {
    return '<p class="muted">No steady-state performance samples recorded in this batch yet.</p>';
  }
  const width = 780;
  const rowH = 58;
  const topPad = 40;
  const bottomPad = 32;
  const leftPad = 210;
  const chartW = width - leftPad - 40;
  const maxVal = Math.max(
    50,
    ...withPerf.map((c) => c.metricsSummary.steadyPerfSummary.p99IntervalMs || 40),
  );
  const scaleX = (ms) => leftPad + Math.min(1, ms / maxVal) * chartW;
  const height = topPad + withPerf.length * rowH + bottomPad;

  const x60 = scaleX(16.67);
  const x30 = scaleX(33.33);

  const bars = withPerf
    .map((cell, idx) => {
      const y = topPad + idx * rowH;
      const perf = cell.metricsSummary.steadyPerfSummary;
      const wMean = Math.max(2, scaleX(perf.meanIntervalMs) - leftPad);
      const wP95 = Math.max(2, scaleX(perf.p95IntervalMs) - leftPad);
      const wP99 = Math.max(2, scaleX(perf.p99IntervalMs) - leftPad);
      return `<g transform="translate(0,${y})">
        <text x="${leftPad - 12}" y="18" text-anchor="end" fill="#e2e8f0" font-size="12" font-weight="600">${escapeHtml(cell.deviceAlias)} &middot; ${escapeHtml(hostDisplayLabel(cell))}</text>
        <text x="${leftPad - 12}" y="34" text-anchor="end" fill="#94a3b8" font-size="10">${escapeHtml(cell.metricsSummary.actualBackend || '')} (${perf.repeats}x)</text>
        <rect x="${leftPad}" y="6" width="${wP99.toFixed(1)}" height="10" rx="3" fill="#f59e0b" opacity="0.35" />
        <rect x="${leftPad}" y="10" width="${wP95.toFixed(1)}" height="10" rx="3" fill="#38bdf8" opacity="0.65" />
        <rect x="${leftPad}" y="14" width="${wMean.toFixed(1)}" height="10" rx="3" fill="#22c55e" />
        <text x="${leftPad + wP99 + 8}" y="22" fill="#cbd5e1" font-size="11">mean ${perf.meanIntervalMs}ms &middot; p95 ${perf.p95IntervalMs}ms &middot; p99 ${perf.p99IntervalMs}ms</text>
      </g>`;
    })
    .join('\n');

  return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Completed frame interval distribution">
    <rect x="0" y="0" width="${width}" height="${height}" rx="8" fill="#0f172a" />
    <line x1="${x60.toFixed(1)}" y1="${topPad - 14}" x2="${x60.toFixed(1)}" y2="${height - bottomPad}" stroke="#22c55e" stroke-dasharray="4 3" stroke-width="1.2" />
    <text x="${x60.toFixed(1)}" y="${topPad - 18}" text-anchor="middle" fill="#4ade80" font-size="10">16.67ms (60 FPS)</text>
    <line x1="${x30.toFixed(1)}" y1="${topPad - 14}" x2="${x30.toFixed(1)}" y2="${height - bottomPad}" stroke="#f59e0b" stroke-dasharray="4 3" stroke-width="1.2" />
    <text x="${x30.toFixed(1)}" y="${topPad - 18}" text-anchor="middle" fill="#fbbf24" font-size="10">33.33ms (30 FPS)</text>
    ${bars}
  </svg>`;
}

function renderCellCheckpointTable(checkpoints) {
  if (!checkpoints || checkpoints.length === 0) return '';
  const rows = checkpoints
    .map((cp) => {
      const shot = cp.screenshot;
      const shotLink = shot?.path
        ? `<a href="file://${encodeURI(shot.path)}" target="_blank">${escapeHtml(shot.path.split('/').pop())}</a> (${shot.analysis?.width || '?'}x${shot.analysis?.height || '?'}, buckets=${shot.analysis?.distinctColorBuckets12Bit ?? '?'})`
        : '&mdash;';
      return `<tr>
                  <td><code>${escapeHtml(cp.id)}</code></td>
                  <td><span class="pill pill-${escapeHtml(cp.status)}">${escapeHtml(cp.status)}</span></td>
                  <td><code>${escapeHtml(JSON.stringify(cp.metrics ?? cp.reason ?? {}))}</code></td>
                  <td>${shotLink}</td>
                </tr>`;
    })
    .join('');
  return `<table class="sub-table">
          <thead><tr><th>Checkpoint</th><th>Status</th><th>Key Evidence &amp; State Deltas</th><th>Screenshot</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>`;
}

function renderCellTimingTable(cols) {
  if (!cols) return '';
  return `<table class="sub-table">
        <thead><tr><th>Timing Column (Separated)</th><th>Mean</th><th>P50</th><th>P95</th><th>P99</th><th>Worst 1s Window</th></tr></thead>
        <tbody>
          ${renderTimingColumnRow('Completed Scene Frame Interval', cols.completedFrameInterval)}
          ${renderTimingColumnRow('CPU - Engine Worker Update', cols.engineWorkerCpuMs)}
          ${renderTimingColumnRow('CPU - Render Draw Submit', cols.renderDrawCpuMs)}
          ${renderTimingColumnRow('GPU - Queue Submit-to-Complete', cols.gpuSubmitToCompleteMs)}
          ${renderTimingColumnRow('OS Screen Present Timestamp', cols.screenPresentTimestampMs)}
          ${renderTimingColumnRow('JS - requestAnimationFrame Callback', cols.jsRafCallbackIntervalMs)}
        </tbody>
      </table>`;
}

function renderCellMetricsGrid(m) {
  if (!m) return '';
  return `<div class="kv-grid">
            <div><span>Backend</span><strong>${escapeHtml(m.actualBackend || 'n/a')} (req: ${escapeHtml(m.requestedBackend || 'auto')})</strong></div>
            <div><span>Fallback Reason</span><strong>${escapeHtml(m.fallbackReason || 'none')}</strong></div>
            <div><span>Execution Threads</span><strong>${escapeHtml(m.executionMode)} (${m.workerCount} workers)</strong></div>
            <div><span>Quality Profile</span><strong>${escapeHtml(m.effectiveQuality)}</strong></div>
            <div><span>Canvas Draw Size</span><strong>${escapeHtml(m.canvasDrawingSize || 'n/a')} (DPR ${m.devicePixelRatio ?? '?'})</strong></div>
            <div><span>Cold 1st Frame / 60f</span><strong>${formatMs(m.startup?.coldFirstSceneFrameMs)} / ${formatMs(m.startup?.coldFrame60Ms)}</strong></div>
            <div><span>Restart 1st Frame / 60f</span><strong>${formatMs(m.startup?.restartFirstSceneFrameMs)} / ${formatMs(m.startup?.restartFrame60Ms)}</strong></div>
            <div><span>Completed Frames</span><strong>cold ${m.completedReadyFramesCold} &middot; restart ${m.completedReadyFramesRestart ?? '-'}</strong></div>
          </div>`;
}

function renderCellEvidenceFooter(evidencePaths) {
  if (!evidencePaths) return '';
  const logFile = evidencePaths.logcatPath || evidencePaths.driverLogPath || null;
  const logLabel = evidencePaths.driverLogPath ? 'driver.log' : 'adb-logcat-tail.txt';
  const logPart = logFile
    ? ` &middot; Log: <a href="file://${encodeURI(logFile)}" target="_blank">${escapeHtml(logLabel)}</a>`
    : '';
  return `<p class="muted small">Evidence dir: <code>${escapeHtml(evidencePaths.cellDir)}</code>${logPart}</p>`;
}

function renderCellCard(c) {
  const m = c.metricsSummary;
  const modelText = c.deviceFacts?.model || c.expectedModel || '';
  const osText = c.deviceFacts?.osSummary || c.platform;
  const pkgName = c.hostInfo?.packageName || 'n/a';
  const pkgVer = c.hostInfo?.version || 'n/a';
  return `<article class="card" id="cell-${escapeHtml(c.deviceAlias)}-${escapeHtml(c.host)}" data-status="${escapeHtml(c.status)}" data-host="${escapeHtml(c.host)}" data-device="${escapeHtml(c.deviceAlias)}">
    <header class="card-hdr">
      <div>
        <h3>${escapeHtml(c.deviceAlias)} / ${escapeHtml(hostDisplayLabel(c))}</h3>
        <p class="muted">${escapeHtml(modelText)} &middot; ${escapeHtml(osText)} &middot; Package: <code>${escapeHtml(pkgName)}</code> (${escapeHtml(pkgVer)}) &middot; Run: <code>${escapeHtml(c.runId || 'none')}</code> (attempts: ${c.attemptCount})</p>
      </div>
      <span class="pill pill-${escapeHtml(c.status)}">${escapeHtml(c.status.toUpperCase())}</span>
    </header>
    <p class="reason">${escapeHtml(c.statusReason)}</p>
    ${renderCellMetricsGrid(m)}
    ${renderCellCheckpointTable(c.checkpoints)}
    ${renderCellTimingTable(m?.steadyPerfSummary?.columns)}
    ${renderCellEvidenceFooter(c.evidencePaths)}
  </article>`;
}

export function buildMatrixReportModel({ batch, cells, supplementaryCells = [] }) {
  const counts = computeBatchCounts(cells);
  const cellLookup = new Map(cells.map((c) => [`${c.deviceAlias}:${c.host}`, c]));

  const deviceSummaries = PHASE1_DEVICE_CATALOG.map((slot) => {
    const slotCells = PHASE1_HOSTS.map((h) => cellLookup.get(`${slot.alias}:${h}`)).filter(Boolean);
    const facts = slotCells.find((c) => c.deviceFacts)?.deviceFacts ?? null;
    return {
      alias: slot.alias,
      chipFamily: slot.chipFamily,
      platform: slot.platform,
      primaryBrowser: primaryBrowserLabelForPlatform(slot.platform),
      expectedModel: slot.expectedModel,
      detectedModel: facts?.model ?? null,
      osSummary: facts?.osSummary ?? null,
      screen: facts?.screen ?? null,
      hostsDetected: facts?.hosts ?? null,
      cellsConcluded: slotCells.filter((c) => ['pass', 'fail', 'blocked'].includes(c.status))
        .length,
      cellsPassed: slotCells.filter((c) => c.status === 'pass').length,
    };
  });

  const orderedCells = [];
  for (const slot of PHASE1_DEVICE_CATALOG) {
    for (const host of PHASE1_HOSTS) {
      const cell = cellLookup.get(`${slot.alias}:${host}`);
      if (cell) orderedCells.push(cell);
    }
  }

  return {
    schemaVersion: 'forgeax-mobile-lab-phase1-report/v2',
    generatedAt: new Date().toISOString(),
    batchId: batch.batchId,
    resumedCount: batch.resumedCount ?? 0,
    build: batch.build,
    browserPolicy: batch.browserPolicy ?? {
      androidPrimary: 'com.android.chrome',
      iosPrimary: 'com.apple.mobilesafari',
      iosSupplementary: 'com.google.chrome.ios (recorded separately, non-blocking)',
    },
    counts,
    devices: deviceSummaries,
    cells: orderedCells,
    supplementaryCells,
  };
}

export function renderHtmlReport(model) {
  const cellLookup = new Map(model.cells.map((c) => [`${c.deviceAlias}:${c.host}`, c]));
  const matrixRows = PHASE1_DEVICE_CATALOG.map((slot) => {
    const devInfo = model.devices.find((d) => d.alias === slot.alias);
    const cols = PHASE1_HOSTS.map((host) => {
      const c = cellLookup.get(`${slot.alias}:${host}`);
      const st = c?.status ?? 'pending';
      const hostPrefix =
        host === 'browser' ? `${primaryBrowserLabelForPlatform(slot.platform)} - ` : '';
      const backend = c?.metricsSummary?.actualBackend
        ? ` - ${c.metricsSummary.actualBackend}`
        : '';
      const p95 = c?.metricsSummary?.steadyPerfSummary?.p95IntervalMs
        ? `<div class="cell-sub">p95 ${c.metricsSummary.steadyPerfSummary.p95IntervalMs} ms</div>`
        : `<div class="cell-sub">${escapeHtml((c?.statusReason || '').slice(0, 60))}</div>`;
      return `<td class="matrix-td" data-status="${escapeHtml(st)}" data-host="${escapeHtml(host)}" data-device="${escapeHtml(slot.alias)}">
        <a href="#cell-${escapeHtml(slot.alias)}-${escapeHtml(host)}" class="badge badge-${escapeHtml(st)}">
          <strong>${escapeHtml(hostPrefix)}${escapeHtml(st.toUpperCase())}${escapeHtml(backend)}</strong>
          ${p95}
        </a>
      </td>`;
    }).join('');
    return `<tr data-device-row="${escapeHtml(slot.alias)}">
      <td>
        <div class="dev-name">${escapeHtml(slot.alias)}</div>
        <div class="dev-meta">${escapeHtml(devInfo?.detectedModel || slot.expectedModel)} &middot; ${escapeHtml(devInfo?.osSummary || 'Not connected')}</div>
      </td>
      ${cols}
    </tr>`;
  }).join('\n');

  const detailCards = model.cells.map(renderCellCard).join('\n');
  const supplementarySection =
    model.supplementaryCells && model.supplementaryCells.length > 0
      ? `<h2>Supplementary Host Verification (iOS Chrome &mdash; Separate from 12-Cell Primary Acceptance)</h2>
         <p class="muted">Recorded separately per Phase-1 policy: iOS Chrome (<code>com.google.chrome.ios</code>) never substitutes for iOS Safari and never blocks primary Phase-1 acceptance.</p>
         <div id="supplementary-cards">${model.supplementaryCells.map(renderCellCard).join('\n')}</div>`
      : '';

  const chartCells = [
    ...model.cells.filter((c) => c.status === 'pass'),
    ...(model.supplementaryCells ?? []).filter((c) => c.status === 'pass'),
  ];
  const svgChart = renderFrameIntervalSvg(chartCells);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ForgeaX Mobile Lab Phase-1 Matrix &middot; ${escapeHtml(model.batchId)}</title>
  <style>
    :root { color-scheme: dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #090d16; color: #e2e8f0; }
    body { max-width: 1240px; margin: 0 auto; padding: 24px 20px 64px; line-height: 1.45; }
    h1, h2, h3 { margin: 0 0 8px; }
    .muted { color: #94a3b8; margin: 4px 0; }
    .small { font-size: 12px; }
    .kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 18px 0 24px; }
    .kpi { background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 12px 14px; }
    .kpi span { display: block; font-size: 12px; color: #94a3b8; }
    .kpi strong { font-size: 24px; font-variant-numeric: tabular-nums; }
    .filters { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 16px 0; padding: 10px 12px; background: #111827; border-radius: 8px; border: 1px solid #1f2937; }
    select { background: #0f172a; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 6px 10px; }
    table { width: 100%; border-collapse: collapse; margin: 12px 0 20px; }
    th, td { border: 1px solid #1e293b; padding: 10px; text-align: left; vertical-align: top; }
    th { background: #111827; color: #cbd5e1; font-size: 13px; }
    .dev-name { font-weight: 700; color: #f8fafc; }
    .dev-meta { font-size: 12px; color: #94a3b8; margin-top: 2px; }
    .badge { display: block; text-decoration: none; padding: 8px 10px; border-radius: 8px; color: inherit; border: 1px solid transparent; }
    .badge-pass, .pill-pass { background: rgba(34, 197, 94, 0.16); border-color: rgba(34, 197, 94, 0.45); color: #86efac; }
    .badge-fail, .pill-fail { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.45); color: #fca5a5; }
    .badge-blocked, .pill-blocked { background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.45); color: #fcd34d; }
    .badge-pending, .badge-interrupted, .pill-pending, .pill-interrupted { background: rgba(148, 163, 184, 0.12); border-color: rgba(148, 163, 184, 0.3); color: #cbd5e1; }
    .cell-sub { font-size: 11px; opacity: 0.88; margin-top: 3px; }
    .pill { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 700; border: 1px solid transparent; }
    .card { background: #111827; border: 1px solid #1f2937; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
    .card-hdr { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
    .kv-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; margin: 12px 0; }
    .kv-grid div { background: #0f172a; padding: 8px 10px; border-radius: 6px; border: 1px solid #1e293b; }
    .kv-grid span { display: block; font-size: 11px; color: #94a3b8; }
    .kv-grid strong { font-size: 13px; }
    .sub-table th, .sub-table td { font-size: 12px; padding: 7px 8px; }
    .na { color: #94a3b8; font-style: italic; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; word-break: break-all; }
    a { color: #38bdf8; }
  </style>
</head>
<body>
  <h1>ForgeaX Mobile Real-Device Lab &middot; Phase-1 Matrix</h1>
  <p class="muted">Batch <code>${escapeHtml(model.batchId)}</code> &middot; Engine commit <code>${escapeHtml(model.build.engineCommit.slice(0, 12))}</code> &middot; Web bundle SHA-256 <code>${escapeHtml(model.build.bundleSha256.slice(0, 16))}...</code> &middot; Generated ${escapeHtml(model.generatedAt)}</p>

  <section class="kpi-row">
    <div class="kpi"><span>Primary Matrix Cells</span><strong>${model.counts.totalCells}</strong></div>
    <div class="kpi"><span>Concluded (Pass+Fail+Blocked)</span><strong>${model.counts.concludedCells}</strong></div>
    <div class="kpi"><span>Truly Passed (Full 5-CP Flow)</span><strong style="color:#4ade80">${model.counts.passedCells}</strong></div>
    <div class="kpi"><span>Failed</span><strong style="color:#f87171">${model.counts.failedCells}</strong></div>
    <div class="kpi"><span>Blocked (Missing Host/Env)</span><strong style="color:#fbbf24">${model.counts.blockedCells}</strong></div>
    <div class="kpi"><span>Pending / Queued</span><strong>${model.counts.pendingCells}</strong></div>
  </section>

  <h2>12-Cell Primary Device x Host Matrix (iOS Primary: Safari &middot; Android Primary: Chrome)</h2>
  <table>
    <thead>
      <tr><th>Device Alias &amp; Probed Identity</th><th>Primary Browser (Safari / Chrome)</th><th>In-App WebView (Tauri 2)</th><th>Pure Native App</th></tr>
    </thead>
    <tbody>
      ${matrixRows}
    </tbody>
  </table>

  <h2>Steady-State Completed Frame Interval Distribution</h2>
  ${svgChart}

  ${supplementarySection}

  <h2>Primary Matrix Per-Cell Evidence &amp; Telemetry Drill-Down</h2>
  <div class="filters">
    <label>Status:
      <select id="f-status">
        <option value="all">All</option>
        <option value="pass">Pass</option>
        <option value="fail">Fail</option>
        <option value="blocked">Blocked</option>
        <option value="pending">Pending</option>
      </select>
    </label>
    <label>Host:
      <select id="f-host">
        <option value="all">All</option>
        <option value="browser">Primary Browser (Safari / Chrome)</option>
        <option value="webview">WebView</option>
        <option value="native">Native</option>
      </select>
    </label>
    <label>Device:
      <select id="f-device">
        <option value="all">All</option>
        ${PHASE1_DEVICE_CATALOG.map((d) => `<option value="${escapeHtml(d.alias)}">${escapeHtml(d.alias)}</option>`).join('')}
      </select>
    </label>
  </div>
  <div id="cards">
    ${detailCards}
  </div>
  <script>
    const applyFilter = () => {
      const st = document.getElementById('f-status').value;
      const ho = document.getElementById('f-host').value;
      const dv = document.getElementById('f-device').value;
      for (const el of document.querySelectorAll('#cards .card')) {
        const matchSt = st === 'all' || el.dataset.status === st || (st === 'pending' && el.dataset.status === 'interrupted');
        const matchHo = ho === 'all' || el.dataset.host === ho;
        const matchDv = dv === 'all' || el.dataset.device === dv;
        el.style.display = matchSt && matchHo && matchDv ? '' : 'none';
      }
    };
    for (const id of ['f-status', 'f-host', 'f-device']) {
      document.getElementById(id).addEventListener('change', applyFilter);
    }
  </script>
</body>
</html>`;
}

export function generateBatchReports({
  batchId = null,
  labRoot = DEFAULT_LAB_ROOT,
  jsonOutPath = null,
  htmlOutPath = null,
} = {}) {
  let resolvedBatchId = batchId;
  if (!resolvedBatchId) {
    const latestPath = join(labRoot, 'runs/latest.json');
    if (!existsSync(latestPath)) {
      throw new Error(`No latest batch found at ${latestPath}; specify --batch-id`);
    }
    resolvedBatchId = JSON.parse(readFileSync(latestPath, 'utf8')).batchId;
  }
  const batchDir = join(labRoot, 'runs', resolvedBatchId);
  const loaded = loadBatchState(batchDir);
  const model = buildMatrixReportModel(loaded);

  const reportsDir = join(labRoot, 'reports');
  mkdirSync(reportsDir, { recursive: true });
  const finalJsonPath = jsonOutPath || join(reportsDir, 'phase1-matrix.json');
  const finalHtmlPath = htmlOutPath || join(reportsDir, 'phase1-matrix.html');

  writeFileSync(finalJsonPath, `${JSON.stringify(model, null, 2)}\n`, 'utf8');
  writeFileSync(finalHtmlPath, renderHtmlReport(model), 'utf8');

  return {
    batchId: resolvedBatchId,
    jsonPath: finalJsonPath,
    htmlPath: finalHtmlPath,
    counts: model.counts,
    model,
  };
}
