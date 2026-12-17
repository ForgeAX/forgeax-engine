#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { generateOfflineSingleFileHtml } from '../src/html-dashboard/render-html.ts';
import { generateMergedOfflineSingleFileHtml } from '../src/html-dashboard/render-merged-html.ts';

function parseArgs(argv) {
  let dir = '';
  let out = '';
  let mergeFlag = false;
  const mergeDirs = [];
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir' && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      dir = argv[++i];
    } else if (arg === '--out' && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      out = argv[++i];
    } else if (arg === '--merge') {
      mergeFlag = true;
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        mergeDirs.push(...argv[++i].split(',').filter(Boolean));
      }
    }
  }
  return { dir, out, mergeFlag, mergeDirs };
}

function hasPlatformPair(folder) {
  return (
    existsSync(resolve(folder, 'verification.json')) &&
    existsSync(resolve(folder, 'benchmark.json'))
  );
}

function discoverChildPlatformDirs(parentDir) {
  return readdirSync(parentDir)
    .filter((name) => !name.startsWith('.'))
    .map((name) => resolve(parentDir, name))
    .filter((full) => statSync(full).isDirectory() && hasPlatformPair(full));
}

function platformRank(tag) {
  if (tag.includes('macos')) return 0;
  if (tag.includes('win32')) return 1;
  if (tag.includes('android')) return 2;
  if (tag.includes('ios')) return 3;
  return 4;
}

function readOptionalDeviceThermal(folder) {
  const androidPath = resolve(folder, 'thermal-30s-android.json');
  if (existsSync(androidPath)) {
    const raw = JSON.parse(readFileSync(androidPath, 'utf8'));
    const samples = Array.isArray(raw.samples) ? raw.samples : [];
    const cpuTemps = samples.flatMap((s) =>
      (s.sensors ?? []).filter((x) => x.name === 'CPU').map((x) => Number(x.celsius)),
    );
    const minC = cpuTemps.length > 0 ? Math.min(...cpuTemps).toFixed(1) : '-';
    const maxC = cpuTemps.length > 0 ? Math.max(...cpuTemps).toFixed(1) : '-';
    const cpus = samples[0]?.cpus ?? [];
    const maxMhzList = [...new Set(cpus.map((c) => `${(Number(c.maxMhz) / 1000).toFixed(2)}GHz`))];
    return {
      deviceLabel: String(raw.model ?? 'Android arm64'),
      sampleCount: samples.length,
      tempRangeLabel: `CPU ${minC}°C – ${maxC}°C (${samples.length} samples)`,
      coreLayoutLabel: `${cpus.length} cores (${maxMhzList.join(' / ')})`,
      stateSummaryLabel: String(samples[samples.length - 1]?.thermalStatusSummary ?? 'Status 0'),
    };
  }
  const iosPath = resolve(folder, 'thermal-30s-ios.json');
  if (existsSync(iosPath)) {
    const raw = JSON.parse(readFileSync(iosPath, 'utf8'));
    const samples = Array.isArray(raw.samples) ? raw.samples : [];
    const labels = [...new Set(samples.map((s) => String(s.thermalLabel ?? 'nominal')))];
    const cores = samples[0]?.activeCores ?? 6;
    return {
      deviceLabel: String(raw.model ?? 'iOS arm64'),
      sampleCount: samples.length,
      tempRangeLabel: `NSProcessInfo: ${labels.join(' → ')} (${samples.length} samples)`,
      coreLayoutLabel: `${cores} active cores (2P+4E)`,
      stateSummaryLabel: raw.jitless ? '--jitless Zero-WASM' : 'iOS native',
    };
  }
  return undefined;
}

function loadBundle(folder) {
  const verification = JSON.parse(readFileSync(resolve(folder, 'verification.json'), 'utf8'));
  const benchmark = JSON.parse(readFileSync(resolve(folder, 'benchmark.json'), 'utf8'));
  const deviceThermal = readOptionalDeviceThermal(folder);
  return deviceThermal ? { verification, benchmark, deviceThermal } : { verification, benchmark };
}

function collectTargetDirs(dir, mergeFlag, mergeDirs) {
  const resolved = [];
  if (dir) {
    const base = resolve(dir);
    if (hasPlatformPair(base)) resolved.push(base);
    else if (mergeFlag && mergeDirs.length === 0) resolved.push(...discoverChildPlatformDirs(base));
  }
  for (const extra of mergeDirs) {
    const full = resolve(extra);
    if (!resolved.includes(full) && hasPlatformPair(full)) resolved.push(full);
  }
  return resolved;
}

function resolveOutPath(dir, out, dirs) {
  if (out) return resolve(out);
  if (dir) return resolve(dir, 'report.html');
  return resolve(dirname(dirs[0]), 'report.html');
}

const { dir, out, mergeFlag, mergeDirs } = parseArgs(process.argv);
const dirs = collectTargetDirs(dir, mergeFlag, mergeDirs);
if (dirs.length === 0) {
  console.error(
    'Usage: node scripts/generate-html.mjs --dir <output-dir> [--merge [dir2,dir3]] [--out <report.html>]',
  );
  process.exit(1);
}

const outHtmlPath = resolveOutPath(dir, out, dirs);

if (mergeFlag && dirs.length >= 2) {
  const bundles = dirs
    .map(loadBundle)
    .sort(
      (a, b) =>
        platformRank(a.benchmark.platformTag) - platformRank(b.benchmark.platformTag),
    );
  const html = generateMergedOfflineSingleFileHtml(bundles);
  writeFileSync(outHtmlPath, html, 'utf8');
  console.log(
    `[generate-html] Merged ${bundles.length} platforms (${bundles.map((b) => b.benchmark.platformTag).join(', ')}) -> ${outHtmlPath} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`,
  );
} else {
  const primary = loadBundle(dirs[0]);
  for (const extra of dirs.slice(1)) {
    const extraBench = JSON.parse(readFileSync(resolve(extra, 'benchmark.json'), 'utf8'));
    for (const row of extraBench.crossPlatformRows ?? []) {
      if (!primary.benchmark.crossPlatformRows.some((r) => r.platformTag === row.platformTag)) {
        primary.benchmark.crossPlatformRows.push(row);
      }
    }
  }
  const html = generateOfflineSingleFileHtml(primary.verification, primary.benchmark);
  writeFileSync(outHtmlPath, html, 'utf8');
  console.log(
    `[generate-html] Wrote ${outHtmlPath} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`,
  );
}
