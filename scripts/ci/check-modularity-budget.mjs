#!/usr/bin/env node
// Standalone modularity budget gate backed by `forgeax project analyze --json`.
// Enforces forbidden packages/capabilities, raw/gzip byte ceilings, and zero duplicate warnings.

import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');
const DEFAULT_CLI = resolve(REPO_ROOT, 'packages/devkit/dist/cli.mjs');

function splitList(value) {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parsePositiveInt(flag, value) {
  if (!/^\d+$/.test(value)) throw new Error(`${flag} expects a non-negative integer byte count`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${flag} byte count is not a safe integer`);
  return parsed;
}

function parseArgs(argv) {
  const options = {
    root: process.cwd(),
    target: undefined,
    base: undefined,
    outDir: undefined,
    html: undefined,
    runtime: false,
    forbidPackages: [],
    forbidCapabilities: [],
    forbidFeatures: [],
    requireDualBackend: false,
    maxRawBytes: undefined,
    maxGzipBytes: undefined,
    noDuplicateWarnings: false,
    cli: DEFAULT_CLI,
    help: false,
  };
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (arg === '--root') {
      options.root = resolve(takeValue(i, arg));
      i += 1;
    } else if (arg === '--target') {
      options.target = takeValue(i, arg);
      i += 1;
    } else if (arg === '--base') {
      options.base = takeValue(i, arg);
      i += 1;
    } else if (arg === '--out-dir') {
      options.outDir = takeValue(i, arg);
      i += 1;
    } else if (arg === '--html') {
      options.html = takeValue(i, arg);
      i += 1;
    } else if (arg === '--cli') {
      options.cli = resolve(takeValue(i, arg));
      i += 1;
    } else if (arg === '--runtime') {
      options.runtime = true;
    } else if (arg === '--no-duplicate-warnings') {
      options.noDuplicateWarnings = true;
    } else if (arg === '--forbid-package') {
      options.forbidPackages.push(...splitList(takeValue(i, arg)));
      i += 1;
    } else if (arg === '--require-dual-backend') {
      options.requireDualBackend = true;
    } else if (arg === '--forbid-feature') {
      options.forbidFeatures.push(...splitList(takeValue(i, arg)));
      i += 1;
    } else if (arg === '--forbid-capability') {
      options.forbidCapabilities.push(...splitList(takeValue(i, arg)));
      i += 1;
    } else if (arg === '--max-raw-bytes') {
      options.maxRawBytes = parsePositiveInt(arg, takeValue(i, arg));
      i += 1;
    } else if (arg === '--max-gzip-bytes') {
      options.maxGzipBytes = parsePositiveInt(arg, takeValue(i, arg));
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function evaluateBudget(report, spec) {
  const violations = [];
  if (spec.maxRawBytes !== undefined && report.summary.totalRawBytes > spec.maxRawBytes) {
    violations.push(
      `totalRawBytes ${report.summary.totalRawBytes} exceeds budget ${spec.maxRawBytes}`,
    );
  }
  if (spec.maxGzipBytes !== undefined && report.summary.totalGzipBytes > spec.maxGzipBytes) {
    violations.push(
      `totalGzipBytes ${report.summary.totalGzipBytes} exceeds budget ${spec.maxGzipBytes}`,
    );
  }
  if (spec.noDuplicateWarnings && report.summary.duplicateModuleWarnings.length > 0) {
    for (const warning of report.summary.duplicateModuleWarnings) {
      violations.push(`duplicate module warning: ${warning}`);
    }
  }
  const usedPackages = new Set(
    report.packages.filter((entry) => entry.used).map((entry) => entry.name),
  );
  for (const forbidden of spec.forbidPackages) {
    if (usedPackages.has(forbidden)) {
      violations.push(`forbidden package bundled: ${forbidden}`);
    }
  }
  const bundledCapabilities = new Set(
    report.capabilities.filter((entry) => entry.status === 'bundled').map((entry) => entry.id),
  );
  for (const forbidden of spec.forbidCapabilities) {
    if (bundledCapabilities.has(forbidden)) {
      violations.push(`forbidden capability bundled: ${forbidden}`);
    }
  }
  return { ok: violations.length === 0, violations };
}

function printUsage() {
  process.stdout.write(
    [
      'Usage: node scripts/ci/check-modularity-budget.mjs [options]',
      '  --root <dir>                  Project root to analyze (default: cwd)',
      '  --target <browser|wechat|native>',
      '  --base <url-base>',
      '  --out-dir <dir>',
      '  --html <file>',
      '  --runtime                     Run headless Chromium boot probe',
      '  --forbid-package <a,b>        Fail if package is used (repeatable)',
      '  --forbid-capability <a,b>     Fail if capability is bundled (repeatable)',
      '  --forbid-feature <a,b>        Fail if optional render feature WGSL/pass leaks >0 B into dist/assets/*.js',
      '  --require-dual-backend        Fail if browser WebGPU+WebGL2 render-wasm fallback peers are incomplete',
      '  --max-raw-bytes <n>           Fail if summary.totalRawBytes > n',
      '  --max-gzip-bytes <n>          Fail if summary.totalGzipBytes > n',
      '  --no-duplicate-warnings       Fail on any duplicateModuleWarnings',
      '',
    ].join('\n'),
  );
}

function buildAnalyzeCliArgs(options) {
  const cliArgs = [options.cli, 'project', 'analyze', '--root', options.root, '--json'];
  if (options.target !== undefined) cliArgs.push('--target', options.target);
  if (options.base !== undefined) cliArgs.push('--base', options.base);
  if (options.outDir !== undefined) cliArgs.push('--out-dir', options.outDir);
  if (options.html !== undefined) cliArgs.push('--html', options.html);
  if (options.runtime) cliArgs.push('--runtime');
  return cliArgs;
}

async function evaluateFeatureByteViolations(distDir, target, options) {
  if (
    distDir === undefined ||
    (options.forbidFeatures.length === 0 && !options.requireDualBackend)
  ) {
    return [];
  }
  const analyzeEntry = resolve(REPO_ROOT, 'packages/devkit/dist/analyze/feature-byte-audit.mjs');
  const { auditFeatureBytesInDist } = await import(pathToFileURL(analyzeEntry).href);
  const featureAudit = auditFeatureBytesInDist(distDir, {
    target,
    forbiddenFeatures: options.forbidFeatures,
    ...(options.requireDualBackend ? { requireBrowserDualBackend: true } : {}),
  });
  const violations = [...featureAudit.forbiddenViolations];
  if (!featureAudit.dualBackend.ok && featureAudit.dualBackend.reason) {
    violations.push(featureAudit.dualBackend.reason);
  }
  return violations;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }
  const distDir = options.outDir ? resolve(options.root, options.outDir) : undefined;
  const rawStdout = execFileSync(process.execPath, buildAnalyzeCliArgs(options), {
    cwd: options.root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const payload = JSON.parse(rawStdout);
  if (!payload || payload.ok !== true || !payload.value) {
    const code = payload?.error?.code ?? 'analyze-failed';
    const hint = payload?.error?.hint ?? rawStdout.slice(0, 500);
    throw new Error(`project analyze failed (${code}): ${hint}`);
  }
  const report = payload.value;
  if (report.schemaVersion !== 'forgeax-modularity-mri/1') {
    throw new Error(`unexpected report schemaVersion: ${String(report.schemaVersion)}`);
  }
  const checked = evaluateBudget(report, options);
  const featureViolations = await evaluateFeatureByteViolations(
    distDir,
    options.target ?? report.target,
    options,
  );
  const violations = [...checked.violations, ...featureViolations];
  const summary = {
    ok: violations.length === 0,
    project: report.project.id,
    target: report.target,
    totalFiles: report.summary.totalFiles,
    totalRawBytes: report.summary.totalRawBytes,
    totalGzipBytes: report.summary.totalGzipBytes,
    enginePackagesUsed: report.summary.enginePackagesUsed,
    enginePackagesTotal: report.summary.enginePackagesTotal,
    capabilitiesBundled: report.summary.capabilitiesBundled,
    duplicateModuleWarnings: report.summary.duplicateModuleWarnings.length,
    fallbackPeers: report.summary.fallbackPeers?.length ?? 0,
    violations,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (violations.length > 0) process.exitCode = 1;
}

void main();
