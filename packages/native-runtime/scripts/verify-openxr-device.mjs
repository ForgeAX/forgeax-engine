#!/usr/bin/env node
/**
 * Automated Tier 2 (Emulator) & Tier 3 (Retail Headset) OpenXR verification runner.
 *
 * Usage:
 *   node packages/native-runtime/scripts/verify-openxr-device.mjs \
 *     --device <adb-serial> | --auto-emulator \
 *     [--apk <signed.apk> | --build --flavor openxr-pico|openxr-generic] \
 *     [--tier tier2|tier3|auto] [--duration 15] [--min-frames 15] \
 *     [--scene smoke|kernel] [--out-dir /tmp/forgeax-xr-verify] [--keep-running]
 *
 * Strictly requires an explicit --device serial or --auto-emulator so unrelated
 * attached USB phones are never touched. Writes JSON + HTML reports outside git.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_PACKAGE = 'com.forgeax.xrlab.tier2';
const DEFAULT_ACTIVITY = 'com.forgeax.nativehost.ForgeaxXrSmokeActivity';

function printHelp() {
  console.log(
    [
      'Usage: node verify-openxr-device.mjs (--device <serial> | --auto-emulator)',
      '  [--apk <path> | --build --flavor openxr-pico|openxr-generic]',
      '  [--tier auto|tier2|tier3] [--duration <sec>] [--min-frames <n>]',
      '  [--scene smoke|kernel] [--package <pkg>] [--out-dir <dir>] [--keep-running]',
    ].join('\n'),
  );
}

function applyBooleanFlag(opts, flag) {
  if (flag === '--auto-emulator') opts.autoEmulator = true;
  else if (flag === '--build') opts.build = true;
  else if (flag === '--passthrough') opts.passthrough = true;
  else if (flag === '--keep-running') opts.keepRunning = true;
  else if (flag === '-h' || flag === '--help') {
    printHelp();
    process.exit(0);
  } else {
    return false;
  }
  return true;
}

function applyValueFlag(opts, flag, value) {
  if (flag === '--device') opts.device = value;
  else if (flag === '--apk') opts.apk = resolve(value);
  else if (flag === '--flavor') opts.flavor = value;
  else if (flag === '--tier') opts.tier = value;
  else if (flag === '--duration') opts.durationSec = Number(value);
  else if (flag === '--min-frames') opts.minFrames = Number(value);
  else if (flag === '--scene') opts.scene = value;
  else if (flag === '--package') opts.packageId = value;
  else if (flag === '--out-dir') opts.outDir = resolve(value);
  else return false;
  return true;
}

function parseArgs(argv) {
  const opts = {
    device: null,
    autoEmulator: false,
    apk: null,
    build: false,
    flavor: 'openxr-pico',
    tier: 'auto',
    durationSec: null,
    minFrames: null,
    scene: null,
    passthrough: false,
    packageId: DEFAULT_PACKAGE,
    outDir: join(tmpdir(), `forgeax-xr-verify-${Date.now()}`),
    keepRunning: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (applyBooleanFlag(opts, flag)) continue;
    const next = argv[i + 1];
    if (next && applyValueFlag(opts, flag, next)) {
      i += 1;
    }
  }
  return opts;
}

function execText(cmd, args, allowFailure = false) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  } catch (err) {
    if (allowFailure) return String(err?.stdout ?? '');
    throw err;
  }
}

function listAdbDevices() {
  const raw = execText('adb', ['devices', '-l']);
  const devices = [];
  for (const line of raw.split('\n').slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || state !== 'device') continue;
    const kv = {};
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(':');
      if (idx > 0) kv[token.slice(0, idx)] = token.slice(idx + 1);
    }
    devices.push({ serial, state, ...kv });
  }
  return devices;
}

function resolveTargetDevice(opts) {
  const devices = listAdbDevices();
  if (opts.device) {
    const found = devices.find((d) => d.serial === opts.device);
    if (!found) {
      throw new Error(
        `Requested ADB device '${opts.device}' not online. Connected: ${devices.map((d) => d.serial).join(', ') || 'none'}`,
      );
    }
    return found;
  }
  if (opts.autoEmulator) {
    const emus = devices.filter((d) => d.serial.startsWith('emulator-'));
    if (emus.length !== 1) {
      throw new Error(
        `--auto-emulator requires exactly 1 online emulator-* device; found ${emus.length} (${emus.map((d) => d.serial).join(', ') || 'none'}).`,
      );
    }
    return emus[0];
  }
  throw new Error(
    'Refusing to guess ADB target. Pass explicit --device <serial> or --auto-emulator so unrelated phones are never touched.',
  );
}

function getDeviceProps(serial) {
  const prop = (name) => execText('adb', ['-s', serial, 'shell', 'getprop', name], true).trim();
  return {
    serial,
    model: prop('ro.product.model'),
    device: prop('ro.product.device'),
    manufacturer: prop('ro.product.manufacturer'),
    androidVersion: prop('ro.build.version.release'),
    abi: prop('ro.product.cpu.abi'),
    hardware: prop('ro.hardware'),
  };
}

function resolveTier(opts, props) {
  if (opts.tier === 'tier2' || opts.tier === 'tier3') return opts.tier;
  const isEmu =
    props.serial.startsWith('emulator-') ||
    props.device.toLowerCase().includes('emulator') ||
    props.hardware.toLowerCase().includes('ranchu');
  return isEmu ? 'tier2' : 'tier3';
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function parseTelemetryLogs(logText) {
  let initEvent = null;
  let exitEvent = null;
  const frames = [];
  const errors = [];
  for (const line of logText.split('\n')) {
    const markerIdx = line.indexOf('FORGEAX_XR_TELEMETRY ');
    if (markerIdx >= 0) {
      const jsonStr = line.slice(markerIdx + 'FORGEAX_XR_TELEMETRY '.length).trim();
      try {
        const parsed = JSON.parse(jsonStr);
        if (parsed.event === 'init') initEvent = parsed;
        else if (parsed.event === 'frame') frames.push(parsed);
        else if (parsed.event === 'exit') exitEvent = parsed;
      } catch {
        errors.push(`Malformed telemetry JSON: ${jsonStr}`);
      }
      continue;
    }
    if (
      line.includes('RUST_PANIC') ||
      line.includes('BOOTSTRAP_FAILED') ||
      line.includes('SESSION_CREATE_FAILED') ||
      line.includes('FATAL EXCEPTION') ||
      line.includes('Fatal signal') ||
      line.includes('end_frame error') ||
      line.includes('begin_frame error')
    ) {
      errors.push(line.trim());
    }
  }
  return { initEvent, exitEvent, frames, errors };
}

function positiveMetricSeries(frames, field) {
  return frames.map((f) => Number(f[field] || 0)).filter((v) => v > 0);
}

function buildRunSummary(parsed, tier) {
  const { frames, errors } = parsed;
  const intervals = positiveMetricSeries(frames, 'frameIntervalUs');
  const cpuRecs = positiveMetricSeries(frames, 'cpuRecordUs');
  const waits = positiveMetricSeries(frames, 'waitUs');
  const endFrames = positiveMetricSeries(frames, 'endFrameUs');
  const lastFrame = frames.at(-1) ?? null;
  const medianDtUs = median(intervals);
  const effectiveFps = medianDtUs > 0 ? 1_000_000 / medianDtUs : 0;
  return {
    tier,
    samples: frames.length,
    maxFrame: Number(lastFrame?.frame || 0),
    effectiveFps: Number(effectiveFps.toFixed(2)),
    medianFrameIntervalMs: Number((medianDtUs / 1000).toFixed(2)),
    p95FrameIntervalMs: Number((percentile(intervals, 95) / 1000).toFixed(2)),
    medianCpuRecordUs: Math.round(median(cpuRecs)),
    medianWaitUs: Math.round(median(waits)),
    medianEndFrameUs: Math.round(median(endFrames)),
    quadRerasters: Number(lastFrame?.quadRerasters || 0),
    quadSkips: Number(lastFrame?.quadSkips || 0),
    endRcNonZero: frames.filter((f) => Number(f.endRc || 0) < 0).length,
    missedPeriods: Number(lastFrame?.missedPeriods || 0),
    ipdMm: Number(lastFrame?.ipdMm || 0),
    handsSeen: frames.some((f) => Boolean(f.handLeft || f.handRight)),
    controllersSeen: frames.some((f) => Boolean(f.ctrlLeft || f.ctrlRight)),
    errorCount: errors.length,
  };
}

function evaluateInitGates(initEvent, frames) {
  const mvMsaaOk = Boolean(
    initEvent?.multiview &&
      (initEvent.scene === 'kernel' || !initEvent.multisampleArray || Number(initEvent.msaaSamples) >= 4),
  );
  const gates = [
    {
      name: 'openxrInitialized',
      pass: Boolean(initEvent?.openxr && initEvent.eyeWidth > 0 && initEvent.eyeHeight > 0),
      detail: initEvent
        ? `OpenXR ${initEvent.openxr}, ${initEvent.eyeWidth}x${initEvent.eyeHeight}`
        : 'missing init event',
    },
    {
      name: 'multiviewAndMsaa',
      pass: mvMsaaOk,
      detail: initEvent
        ? `scene=${initEvent.scene || 'smoke'}, mv=${initEvent.multiview}, msaa=${initEvent.msaaSamples}x, msArray=${initEvent.multisampleArray}`
        : 'no init',
    },
    {
      name: 'aaudioHrtfStarted',
      pass: Boolean(initEvent?.aaudioHrtf && Number(initEvent.audioSampleRateHz) >= 44100),
      detail: initEvent ? `aaudio=${initEvent.aaudioHrtf}, sr=${initEvent.audioSampleRateHz}Hz` : 'no init',
    },
  ];
  if (initEvent?.scene === 'kernel' && initEvent?.depthLayerActive) {
    const submitted = frames.some((f) => f.depthSubmitted === true);
    gates.push({ name: 'depthLayerSubmitted', pass: submitted, detail: `depthSubmitted=${submitted}` });
  }
  return gates;
}

function evaluateRetailGates(initEvent, summary) {
  const targetHz = Number(initEvent?.refreshRateHz || 90) || 90;
  const minFps = Number((targetHz * 0.94).toFixed(1));
  return [
    {
      name: 'retailFramePacing',
      pass: summary.effectiveFps >= minFps,
      detail: `${summary.effectiveFps} FPS (target >= ${minFps} FPS @ ${targetHz}Hz)`,
    },
    {
      name: 'retailCpuRecordBudget',
      pass: summary.medianCpuRecordUs > 0 && summary.medianCpuRecordUs < 6000,
      detail: `medianCpuRecord=${summary.medianCpuRecordUs}us (< 6000us)`,
    },
  ];
}

function summarizeRun(parsed, tier, minFrames) {
  const { initEvent, frames, errors } = parsed;
  const summary = buildRunSummary(parsed, tier);
  const gates = [
    { name: 'zeroCrashesAndErrors', pass: errors.length === 0, detail: `errors=${errors.length}` },
    ...evaluateInitGates(initEvent, frames),
    {
      name: 'framesRendered',
      pass: summary.maxFrame >= minFrames,
      detail: `maxFrame=${summary.maxFrame} (min=${minFrames})`,
    },
    {
      name: 'zeroEndFrameFailures',
      pass: summary.endRcNonZero === 0 && frames.length > 0,
      detail: `endRcNonZero=${summary.endRcNonZero}`,
    },
    {
      name: 'staticQuadZeroReraster',
      pass: Boolean(initEvent?.quadLayer && summary.quadRerasters === 1 && summary.quadSkips > 0),
      detail: `rerasters=${summary.quadRerasters}, skips=${summary.quadSkips}`,
    },
  ];
  if (tier === 'tier3') {
    gates.push(...evaluateRetailGates(initEvent, summary));
  }
  return {
    passed: gates.every((g) => g.pass),
    summary,
    gates,
  };
}

function escapeHtml(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderHtmlReport(report, screenshotPath) {
  const badge = report.passed ? '#10b981' : '#ef4444';
  const statusText = report.passed ? 'PASS' : 'FAIL';
  const rows = report.gates
    .map(
      (g) =>
        `<tr><td>${escapeHtml(g.name)}</td><td style="color:${g.pass ? '#34d399' : '#f87171'};font-weight:700">${g.pass ? 'PASS' : 'FAIL'}</td><td>${escapeHtml(g.detail)}</td></tr>`,
    )
    .join('\n');
  let imgTag = '';
  if (screenshotPath && existsSync(screenshotPath)) {
    const b64 = readFileSync(screenshotPath).toString('base64');
    imgTag = `<h2>Device Capture</h2><img src="data:image/png;base64,${b64}" style="max-width:100%;border-radius:8px;border:1px solid #334155" />`;
  }
  const init = report.init || {};
  const s = report.summary;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>ForgeAX OpenXR Verification (${escapeHtml(report.tier)})</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#0b1120;color:#e2e8f0;margin:0;padding:24px;line-height:1.5}
.wrap{max-width:980px;margin:0 auto}
.hdr{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #1e293b;padding-bottom:16px}
.pill{background:${badge};color:#03150e;font-weight:800;padding:6px 14px;border-radius:999px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:18px 0}
.card{background:#111c33;border:1px solid #1e293b;border-radius:10px;padding:12px}
.k{font-size:12px;color:#94a3b8;text-transform:uppercase}.v{font-size:20px;font-weight:700;margin-top:4px}
table{width:100%;border-collapse:collapse;background:#111c33;border-radius:10px;overflow:hidden}
th,td{padding:10px 12px;border-bottom:1px solid #1e293b;text-align:left;font-size:14px}
th{background:#172542;color:#94a3b8}
pre{background:#090f1d;border:1px solid #1e293b;border-radius:8px;padding:12px;overflow:auto;font-size:12px}
</style></head><body><div class="wrap">
<div class="hdr"><div><h1 style="margin:0">ForgeAX OpenXR Device Verification</h1>
<div style="color:#94a3b8">${escapeHtml(report.device.serial)} · ${escapeHtml(report.device.model)} (${escapeHtml(report.device.device)}) · ${escapeHtml(report.tier)}</div></div>
<div class="pill">${statusText}</div></div>
<div class="grid">
<div class="card"><div class="k">OpenXR / Adapter</div><div class="v">${escapeHtml(init.openxr || 'n/a')} · ${escapeHtml(init.adapter || 'n/a')}</div></div>
<div class="card"><div class="k">Eye Buffer</div><div class="v">${escapeHtml(init.eyeWidth || 0)}×${escapeHtml(init.eyeHeight || 0)} · MSAA ${escapeHtml(init.msaaSamples || 0)}x</div></div>
<div class="card"><div class="k">Frames / FPS</div><div class="v">${s.maxFrame} f · ${s.effectiveFps} FPS</div></div>
<div class="card"><div class="k">CPU Record / EndFrame</div><div class="v">${s.medianCpuRecordUs} µs / ${s.medianEndFrameUs} µs</div></div>
<div class="card"><div class="k">Quad HUD</div><div class="v">r=${s.quadRerasters} · skips=${s.quadSkips}</div></div>
<div class="card"><div class="k">AAudio HRTF</div><div class="v">${init.aaudioHrtf ? `${init.audioSampleRateHz} Hz` : 'OFF'}</div></div>
</div>
<h2>Acceptance Gates</h2>
<table><thead><tr><th>Gate</th><th>Status</th><th>Evidence</th></tr></thead><tbody>${rows}</tbody></table>
${imgTag}
<h2>Errors (${report.errors.length})</h2>
<pre>${escapeHtml(report.errors.join('\n') || '(none)')}</pre>
</div></body></html>`;
}

function captureScreenshot(serial, outPath) {
  try {
    const png = execFileSync('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], {
      maxBuffer: 32 * 1024 * 1024,
    });
    if (png.length > 100 && png[0] === 0x89 && png[1] === 0x50) {
      writeFileSync(outPath, png);
      return outPath;
    }
  } catch {
    // Non-fatal on headless/compositor-only targets
  }
  return null;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const target = resolveTargetDevice(opts);
  const props = getDeviceProps(target.serial);
  const tier = resolveTier(opts, props);
  const durationSec = opts.durationSec ?? (tier === 'tier2' ? 12 : 25);
  const minFrames = opts.minFrames ?? (tier === 'tier2' ? 15 : 120);
  mkdirSync(opts.outDir, { recursive: true });

  let apkPath = opts.apk;
  if (opts.build) {
    apkPath = join(opts.outDir, `forgeax-xr-${opts.flavor}.apk`);
    const builder = join(__dirname, 'build-openxr-android-apk.mjs');
    execFileSync(
      'node',
      [builder, '--flavor', opts.flavor, '--out', apkPath, '--package', opts.packageId],
      { stdio: 'inherit' },
    );
  }

  console.log(`[xr-verify] Target: ${props.serial} (${props.model} / ${props.device}) -> ${tier}`);
  execText('adb', ['-s', props.serial, 'shell', 'am', 'force-stop', opts.packageId], true);
  if (apkPath) {
    console.log(`[xr-verify] Installing ${apkPath}`);
    execFileSync('adb', ['-s', props.serial, 'install', '-r', apkPath], { stdio: 'inherit' });
  }

  execText('adb', ['-s', props.serial, 'logcat', '-c'], true);
  const startArgs = [
    '-s',
    props.serial,
    'shell',
    'am',
    'start',
    '-S',
    '-W',
    '-n',
    `${opts.packageId}/${DEFAULT_ACTIVITY}`,
  ];
  const effectiveScene = opts.passthrough
    ? `${opts.scene || 'smoke'}-mr`
    : opts.scene;
  if (effectiveScene) {
    startArgs.push('--es', 'forgeax_scene', effectiveScene);
  }
  console.log(`[xr-verify] Launching ${opts.packageId}/${DEFAULT_ACTIVITY} for ${durationSec}s soak...`);
  execFileSync('adb', startArgs, { stdio: 'inherit' });

  sleepMs(durationSec * 1000);
  const screenshotPath = captureScreenshot(props.serial, join(opts.outDir, 'capture.png'));
  const rawLogs = execText(
    'adb',
    ['-s', props.serial, 'logcat', '-d', '-s', 'ForgeaxXR:V', 'AndroidRuntime:E', 'DEBUG:F'],
    true,
  );
  if (!opts.keepRunning) {
    execText('adb', ['-s', props.serial, 'shell', 'am', 'force-stop', opts.packageId], true);
  }

  const parsed = parseTelemetryLogs(rawLogs);
  const evaluated = summarizeRun(parsed, tier, minFrames);
  const report = {
    timestamp: new Date().toISOString(),
    tier,
    passed: evaluated.passed,
    device: props,
    apk: apkPath,
    durationSec,
    minFrames,
    init: parsed.initEvent,
    exit: parsed.exitEvent,
    summary: evaluated.summary,
    gates: evaluated.gates,
    frames: parsed.frames,
    errors: parsed.errors,
  };

  const jsonPath = join(opts.outDir, 'report.json');
  const htmlPath = join(opts.outDir, 'report.html');
  const logPath = join(opts.outDir, 'logcat.txt');
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(htmlPath, renderHtmlReport(report, screenshotPath), 'utf8');
  writeFileSync(logPath, rawLogs, 'utf8');

  console.log(`\n[xr-verify] Result: ${report.passed ? 'PASS' : 'FAIL'} (${tier})`);
  for (const g of report.gates) {
    console.log(`  [${g.pass ? 'PASS' : 'FAIL'}] ${g.name}: ${g.detail}`);
  }
  console.log(`[xr-verify] JSON: ${jsonPath}`);
  console.log(`[xr-verify] HTML: ${htmlPath}`);
  process.exit(report.passed ? 0 : 1);
}

main();
