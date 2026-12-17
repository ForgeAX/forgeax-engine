#!/usr/bin/env node
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, cpus, platform } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ALL_BENCH_SCENARIOS } from '../src/bench/scenarios-s1-s5.ts';
import { runAblationSuite } from '../src/bench/ablation-runner.ts';
import { runVerificationSuite } from '../src/cases/index.ts';
import { generateOfflineSingleFileHtml } from '../src/html-dashboard/render-html.ts';
import { createDawnCaptureContext } from './dawn-capture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');

// Expose V8 heap sampler without referencing `process` inside runtime `src/**`
globalThis.__forgeaxHeapUsedBytes = () => process.memoryUsage().heapUsed;

function parseCliArgs(argv) {
  let mode = 'smoke';
  let thermal = false;
  let outDir = '';
  let platformTag = '';
  let cooldownMs = 0;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode' && argv[i + 1]) mode = argv[++i];
    else if (a === '--thermal') thermal = true;
    else if (a === '--out-dir' && argv[i + 1]) outDir = argv[++i];
    else if (a === '--platform' && argv[i + 1]) platformTag = argv[++i];
    else if (a === '--cooldown-ms' && argv[i + 1]) cooldownMs = Math.max(0, Number(argv[++i]) || 0);
  }
  return { mode, thermal, outDir, platformTag, cooldownMs };
}

function formatCompactTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function detectPlatformTag(overrideTag, mode) {
  if (overrideTag) return overrideTag;
  const p = platform();
  const base = p === 'darwin' ? 'macos' : p === 'win32' ? 'windows' : p;
  return mode === 'smoke' ? `${base}-smoke` : base;
}

function tryLoadNativeAddon() {
  const target = `${platform()}-${arch()}`;
  const candidates = [
    resolve(repoRoot, 'packages/native-runtime/native', `forgeax-native.${target}.node`),
    resolve(repoRoot, 'packages/native-runtime/dist', `forgeax-native.${target}.node`),
  ];
  const req = createRequire(import.meta.url);
  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    try {
      const addon = req(cand);
      const bytes = statSync(cand).size;
      return { addon, bytes };
    } catch {
      // ignore if addon is from a different ABI or lacks physics symbols
    }
  }
  return null;
}

async function createNodeBackendLoaders() {
  const rapier3dPkgDir = resolve(repoRoot, 'packages/physics-rapier3d/pkg');
  const rapier2dPkgDir = resolve(repoRoot, 'packages/physics-rapier2d/pkg');
  let scalar3dCache = null;
  let simd3dCache = null;
  let wasm2dCache = null;

  const nativeLoaded = tryLoadNativeAddon();
  if (nativeLoaded?.addon && !globalThis.__forgeaxNative) {
    globalThis.__forgeaxNative = nativeLoaded.addon;
  }

  return {
    nativeBytes: nativeLoaded?.bytes ?? 0,
    loaders: {
      osTag: platform(),
      archTag: arch(),
      nativeHost: nativeLoaded?.addon,
      async wasmScalar3D() {
        if (!scalar3dCache) {
          const mod = await import(pathToFileURL(resolve(rapier3dPkgDir, 'rapier.mjs')).href);
          await mod.default.init();
          scalar3dCache = mod.default;
        }
        return scalar3dCache;
      },
      async wasmSimd3D() {
        if (!simd3dCache) {
          const mod = await import(pathToFileURL(resolve(rapier3dPkgDir, 'rapier-simd.mjs')).href);
          await mod.default.init();
          simd3dCache = mod.default;
        }
        return simd3dCache;
      },
      async wasm2D() {
        if (!wasm2dCache) {
          const mod = await import(pathToFileURL(resolve(rapier2dPkgDir, 'rapier.mjs')).href);
          await mod.default.init();
          wasm2dCache = mod.default;
        }
        return wasm2dCache;
      },
    },
  };
}

function resolveOutputDir(cli, tag) {
  if (cli.outDir) return resolve(cli.outDir);
  const worktreeExternal = resolve(repoRoot, '../../../outputs/native-physics-bench');
  const checkoutExternal = resolve(repoRoot, '../outputs/native-physics-bench');
  const baseRoot = existsSync(resolve(repoRoot, '../../../outputs'))
    ? worktreeExternal
    : checkoutExternal;
  return resolve(baseRoot, `${formatCompactTimestamp()}-${tag}`);
}

function logVerificationSummary(verification) {
  for (const c of verification.cases) {
    const passedChecks = c.checks.filter((x) => x.passed).length;
    console.log(
      `  [${c.passed ? 'PASS' : 'FAIL'}] ${c.id} (${c.durationMs.toFixed(0)} ms, checks=${passedChecks}/${c.checks.length}, NaN=${c.nanCount}, tunnel=${c.tunnelingCount})`,
    );
    if (!c.passed) {
      for (const chk of c.checks.filter((x) => !x.passed)) {
        console.error(`    ✗ ${chk.name}: observed=${chk.observed} (expected ${chk.expected})`);
      }
    }
  }
  for (const p of verification.parity) {
    const detail = p.executed
      ? `maxDev=${p.maxPositionDeviationM.toExponential(3)}m, rollback=${p.snapshotRollbackMaxErrorM.toExponential(3)}m`
      : `SKIPPED (${p.skipReason})`;
    console.log(`  [${p.passed ? 'PASS' : 'FAIL'}] ${p.label}: ${detail}`);
  }
}

function computeTotalWasmBytes() {
  const wasm3dPath = resolve(repoRoot, 'packages/physics-rapier3d/pkg/rapier.wasm');
  const wasm2dPath = resolve(repoRoot, 'packages/physics-rapier2d/pkg/rapier.wasm');
  return (
    (existsSync(wasm3dPath) ? statSync(wasm3dPath).size : 0) +
    (existsSync(wasm2dPath) ? statSync(wasm2dPath).size : 0)
  );
}

function buildDawnCaseScopeFactory(dawn, screenshotsDir) {
  if (!dawn) return {};
  return {
    async createCaseScope() {
      const scope = await dawn.createCaseRenderScope();
      return {
        assets: scope.assets,
        async captureKeyframe(caseId, world) {
          const { pngBytes, litPixelRatio } = await scope.captureWorldPng(world);
          const fileName = `${caseId}.png`;
          writeFileSync(resolve(screenshotsDir, fileName), pngBytes);
          console.log(
            `  [screenshot] ${fileName}: ${(pngBytes.byteLength / 1024).toFixed(1)} KB (lit=${(litPixelRatio * 100).toFixed(1)}%)`,
          );
          return {
            screenshotRelPath: `screenshots/${fileName}`,
            screenshotBase64Png: Buffer.from(pngBytes).toString('base64'),
          };
        },
        dispose: scope.dispose,
      };
    },
  };
}

function buildBenchHostMetadata(nativeBytes) {
  const cpuList = cpus();
  const wasmSizeBytes = computeTotalWasmBytes();
  return {
    os: platform(),
    arch: arch(),
    cpuModel: cpuList[0]?.model ?? 'unknown',
    logicalCores: cpuList.length,
    runtime: `node-${process.version}`,
    binarySizeDeltaKb: nativeBytes > 0 ? Math.round((nativeBytes - wasmSizeBytes) / 1024) : 0,
    wasmFilesInPackage: nativeBytes > 0 ? 0 : 2,
  };
}

async function main() {
  const cli = parseCliArgs(process.argv);
  const tag = detectPlatformTag(cli.platformTag, cli.mode);
  const outputDir = resolveOutputDir(cli, tag);
  const screenshotsDir = resolve(outputDir, 'screenshots');
  mkdirSync(screenshotsDir, { recursive: true });

  console.log(`[native-physics-verify] Mode=${cli.mode} Platform=${tag}`);
  console.log(`[native-physics-verify] Output directory: ${outputDir}`);

  const { loaders, nativeBytes } = await createNodeBackendLoaders();
  const dawn = await createDawnCaptureContext(640, 360);

  console.log('[native-physics-verify] Step 1/3: Running V1-V6 Visual & Automated Verification + Parity...');
  const verification = await runVerificationSuite({
    platformTag: tag,
    loaders,
    ...buildDawnCaseScopeFactory(dawn, screenshotsDir),
  });
  logVerificationSummary(verification);

  const warmupFrames = cli.mode === 'full' ? 60 : 16;
  const sampledFrames = cli.mode === 'full' ? 300 : 48;
  const thermalFrames = cli.thermal ? 1800 : 0;
  console.log(
    `[native-physics-verify] Step 2/3: Running L0-L4 x S1-S5 Ablation Suite (warmup=${warmupFrames}, sampled=${sampledFrames}, thermal=${thermalFrames})...`,
  );

  const benchmark = await runAblationSuite({
    platformTag: tag,
    loaders,
    scenarios: ALL_BENCH_SCENARIOS,
    warmupFrames,
    sampledFrames,
    thermalFrames,
    cooldownMs: cli.cooldownMs,
    hostMetadata: buildBenchHostMetadata(nativeBytes),
  });

  for (const r of benchmark.rungs) {
    console.log(`  [${r.rungId}] ${r.status} | speedup=${r.speedupGeomean.toFixed(2)}x | probe=${r.probeNotes}`);
  }

  console.log('[native-physics-verify] Step 3/3: Writing verification.json, benchmark.json & offline single-file report.html...');
  writeFileSync(resolve(outputDir, 'verification.json'), `${JSON.stringify(verification, null, 2)}\n`, 'utf8');
  writeFileSync(resolve(outputDir, 'benchmark.json'), `${JSON.stringify(benchmark, null, 2)}\n`, 'utf8');
  const html = generateOfflineSingleFileHtml(verification, benchmark);
  writeFileSync(resolve(outputDir, 'report.html'), html, 'utf8');

  console.log(
    `[native-physics-verify] COMPLETE -> ${outputDir}/report.html (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`,
  );
  if (!verification.allCasesPassed) {
    console.error('[native-physics-verify] FAIL: One or more V1-V6 or parity checks failed.');
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('[native-physics-verify] FATAL:', err);
  process.exit(1);
});
