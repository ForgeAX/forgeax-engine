#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateBatchReports } from './analysis/report.mjs';
import {
  assertAuthorizedTarget,
  DEFAULT_OWNER,
  probeDeviceFacts,
  resolvePhase1DeviceStates,
} from './devices/pool.mjs';
import { DEFAULT_HTTPS_PORT, startMobileLabHttpsServer } from './hosts/https-server.mjs';
import {
  compareBatches,
  computeBatchCounts,
  loadBatchState,
  runOrResumeBatch,
} from './runner/batch-runner.mjs';
import {
  buildGame3dWebBundle,
  DEFAULT_BUNDLE_DIR,
  DEFAULT_LAB_ROOT,
} from './scenarios/build-game-3d-web.mjs';

function parseCliArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (!tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    if (eq > 2) {
      opts[tok.slice(2, eq)] = tok.slice(eq + 1);
    } else {
      const key = tok.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        opts[key] = next;
        i += 1;
      } else {
        opts[key] = true;
      }
    }
  }
  return { command, opts };
}

function splitCsv(val) {
  if (!val || typeof val !== 'string') return null;
  return val
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function printOutput(payload, asJson, humanFormatter) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`${humanFormatter(payload)}\n`);
  }
}

function printHelp() {
  process.stdout.write(`ForgeaX Mobile Lab CLI (Phase 1)

Usage:
  node tools/mobile-lab/cli.mjs devices   [--probe] [--json]
  node tools/mobile-lab/cli.mjs build-web [--force] [--out-dir <dir>] [--json]
  node tools/mobile-lab/cli.mjs serve     [--port <port>] [--json]
  node tools/mobile-lab/cli.mjs run       [--batch-id <id>] [--devices <csv>] [--hosts <csv>] [--perf-repeats <n>] [--json]
  node tools/mobile-lab/cli.mjs resume    --batch-id <id> [--devices <csv>] [--hosts <csv>] [--perf-repeats <n>] [--json]
  node tools/mobile-lab/cli.mjs status    [--batch-id <id>] [--json]
  node tools/mobile-lab/cli.mjs report    [--batch-id <id>] [--json]
  node tools/mobile-lab/cli.mjs compare   --base <batchId> --candidate <batchId> [--json]
`);
}

async function runDevicesCommand({ opts, asJson, owner }) {
  const selected = splitCsv(opts.devices);
  if (selected) {
    for (const dev of selected) assertAuthorizedTarget(dev);
  }
  const selSet = selected ? new Set(selected) : null;
  const states = resolvePhase1DeviceStates().filter(
    (s) => !selSet || selSet.has(s.alias) || selSet.has(s.poolAlias) || selSet.has(s.serial),
  );
  const items = [];
  for (const st of states) {
    let facts = null;
    if (opts.probe && st.serial && st.online && !st.busy) {
      facts = await probeDeviceFacts(st, { owner });
    }
    items.push({ ...st, facts });
  }
  printOutput({ ok: true, devices: items }, asJson, (res) =>
    res.devices
      .map((d) => {
        const model = d.facts?.model ?? d.detectedModel ?? d.expectedModel;
        const suffix = d.facts
          ? ` | ${d.facts.osSummary} | browser=${d.facts.hosts?.browser?.version ?? 'none'}`
          : '';
        return `[${d.availability.toUpperCase().padEnd(13)}] ${d.alias.padEnd(19)} serial=${d.serial ?? 'none'} model=${model}${suffix}`;
      })
      .join('\n'),
  );
}

function runBuildWebCommand({ opts, asJson, bundleDir }) {
  const outDir = typeof opts['out-dir'] === 'string' ? opts['out-dir'] : bundleDir;
  const res = buildGame3dWebBundle({ outDir, force: Boolean(opts.force) });
  printOutput(
    {
      ok: true,
      reused: res.reused,
      manifestPath: res.manifestPath,
      bundleSha256: res.manifest.bundleSha256,
      engineCommit: res.manifest.engineCommit,
      fileCount: res.manifest.fileCount,
      totalBytes: res.manifest.totalBytes,
    },
    asJson,
    (p) =>
      `Built game-3d web bundle (${p.reused ? 'reused' : 'fresh'}): ${p.manifestPath}\n  sha256=${p.bundleSha256}\n  files=${p.fileCount} (${p.totalBytes} bytes)`,
  );
}

async function runServeCommand({ opts, asJson, labRoot, bundleDir }) {
  const port = opts.port ? Number.parseInt(String(opts.port), 10) : DEFAULT_HTTPS_PORT;
  const srv = await startMobileLabHttpsServer({ labRoot, bundleDir, port, writeContract: true });
  printOutput(
    {
      ok: true,
      port: srv.port,
      contractPath: srv.contractPath,
      localhostUrl: srv.contract.https.localhostUrl,
      lanUrls: srv.contract.https.lanUrls,
      bundleSha256: srv.contract.bundleSha256,
      serverCertSha256Fingerprint: srv.contract.tls.serverCertSha256Fingerprint,
    },
    asJson,
    (p) =>
      `HTTPS server listening on ${p.localhostUrl} (LAN: ${p.lanUrls.join(', ')})\nContract: ${p.contractPath}`,
  );
  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

async function runBatchCommand({ command, opts, asJson, labRoot, bundleDir, owner }) {
  const selectedDevices = splitCsv(opts.devices);
  if (selectedDevices) {
    for (const dev of selectedDevices) assertAuthorizedTarget(dev);
  }
  const selectedHosts = splitCsv(opts.hosts) ?? ['browser'];
  const perfRepeats =
    opts['perf-repeats'] !== undefined ? Number.parseInt(String(opts['perf-repeats']), 10) : 3;
  const batchId = typeof opts['batch-id'] === 'string' ? opts['batch-id'] : null;
  if (command === 'resume' && !batchId)
    throw new Error("Command 'resume' requires --batch-id <id>.");

  const res = await runOrResumeBatch({
    mode: command,
    batchId,
    labRoot,
    bundleDir,
    selectedDevices,
    selectedHosts,
    perfRepeats,
    owner,
  });
  const rep = generateBatchReports({ batchId: res.batch.batchId, labRoot });
  printOutput(
    {
      ok: true,
      mode: command,
      batchId: res.batch.batchId,
      batchDir: res.batchDir,
      counts: res.batch.counts,
      reportJsonPath: rep.jsonPath,
      reportHtmlPath: rep.htmlPath,
    },
    asJson,
    (p) =>
      `Batch ${p.batchId} (${p.mode}): concluded=${p.counts.concludedCells}/${p.counts.totalCells} passed=${p.counts.passedCells} failed=${p.counts.failedCells} blocked=${p.counts.blockedCells} pending=${p.counts.pendingCells}\nJSON: ${p.reportJsonPath}\nHTML: ${p.reportHtmlPath}`,
  );
}

function resolveBatchIdOrLatest(opts, labRoot) {
  if (typeof opts['batch-id'] === 'string') return opts['batch-id'];
  const latestPath = join(labRoot, 'runs/latest.json');
  if (!existsSync(latestPath)) throw new Error('No batch recorded yet.');
  return JSON.parse(readFileSync(latestPath, 'utf8')).batchId;
}

function runStatusCommand({ opts, asJson, labRoot }) {
  const batchId = resolveBatchIdOrLatest(opts, labRoot);
  const batchDir = join(labRoot, 'runs', batchId);
  const loaded = loadBatchState(batchDir);
  const counts = computeBatchCounts(loaded.cells);
  printOutput(
    {
      ok: true,
      batchId,
      batchDir,
      build: loaded.batch.build,
      counts,
      cells: loaded.cells.map((c) => ({
        cellId: c.cellId,
        status: c.status,
        statusReason: c.statusReason,
        actualBackend: c.metricsSummary?.actualBackend ?? null,
        runId: c.runId,
      })),
    },
    asJson,
    (p) =>
      `Batch ${p.batchId}: concluded=${p.counts.concludedCells}/${p.counts.totalCells} (pass=${p.counts.passedCells}, fail=${p.counts.failedCells}, blocked=${p.counts.blockedCells}, pending=${p.counts.pendingCells})\n` +
      p.cells
        .map(
          (c) => `  ${c.cellId.padEnd(28)} ${c.status.toUpperCase().padEnd(9)} ${c.statusReason}`,
        )
        .join('\n'),
  );
}

function runReportCommand({ opts, asJson, labRoot }) {
  const batchId = typeof opts['batch-id'] === 'string' ? opts['batch-id'] : null;
  const rep = generateBatchReports({ batchId, labRoot });
  printOutput(
    {
      ok: true,
      batchId: rep.batchId,
      counts: rep.counts,
      jsonPath: rep.jsonPath,
      htmlPath: rep.htmlPath,
    },
    asJson,
    (p) =>
      `Generated Phase-1 Matrix Reports for ${p.batchId}:\n  JSON: ${p.jsonPath}\n  HTML: ${p.htmlPath}`,
  );
}

function runCompareCommand({ opts, asJson, labRoot }) {
  if (!opts.base || !opts.candidate) {
    throw new Error("Command 'compare' requires --base <batchId> and --candidate <batchId>.");
  }
  const diff = compareBatches(
    join(labRoot, 'runs', String(opts.base)),
    join(labRoot, 'runs', String(opts.candidate)),
  );
  printOutput(
    { ok: true, ...diff },
    asJson,
    (p) =>
      `Compare ${p.baseBatchId} -> ${p.candidateBatchId}\n` +
      p.cells
        .map(
          (c) =>
            `  ${c.cellId.padEnd(28)} ${c.baseStatus} -> ${c.candidateStatus} | dMean=${c.meanIntervalDeltaMs ?? 'n/a'}ms dP95=${c.p95IntervalDeltaMs ?? 'n/a'}ms`,
        )
        .join('\n'),
  );
}

async function main() {
  const { command, opts } = parseCliArgs(process.argv.slice(2));
  if (command === 'help' || opts.help || opts.h) {
    printHelp();
    return;
  }
  const ctx = {
    command,
    opts,
    asJson: Boolean(opts.json),
    labRoot: typeof opts['lab-root'] === 'string' ? opts['lab-root'] : DEFAULT_LAB_ROOT,
    bundleDir: typeof opts['bundle-dir'] === 'string' ? opts['bundle-dir'] : DEFAULT_BUNDLE_DIR,
    owner: typeof opts.owner === 'string' ? opts.owner : DEFAULT_OWNER,
  };
  if (command === 'devices') return runDevicesCommand(ctx);
  if (command === 'build-web') return runBuildWebCommand(ctx);
  if (command === 'serve') return runServeCommand(ctx);
  if (command === 'run' || command === 'resume') return runBatchCommand(ctx);
  if (command === 'status') return runStatusCommand(ctx);
  if (command === 'report') return runReportCommand(ctx);
  if (command === 'compare') return runCompareCommand(ctx);
  throw new Error(`Unknown command '${command}'. Run with --help for usage.`);
}

main().catch((err) => {
  process.stderr.write(`mobile-lab error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
