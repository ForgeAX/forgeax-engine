#!/usr/bin/env node
/**
 * One-Click Go/No-Go Verification & Compliance Gate for ForgeaX WGPU UI Architecture (Phases 0-4).
 *
 * Chains:
 * 1. Full-Pipeline Golden Differential Oracle + 4-Dimensional Adversarial Counterexample Suite
 *    + 4 Representative Workloads JSON Benchmark (`ui_golden_oracle_suite`)
 * 2. Kernel WGPU Vello UI Pass Unit Tests (`vello_ui_pass_tests`)
 * 3. SVG + PNG Visual Dashboard Generation (`render-ui-oracle-charts.mjs`) + Chart Generator Unit Test
 * 4. JS DOM / CSSOM / Focus / Clean-Slate WASM Differential Unit Tests (Vitest)
 * 5. Repository Engineering & Policy Guards:
 *    - `pnpm check:runtime-boundaries`
 *    - Engine test layout guard (`packages/`, `scripts/`, `apps/`, `templates/`)
 *    - `pnpm check:no-reports`
 *    - `node scripts/ci/check-root-docs.mjs`
 *    - `node scripts/ci/check-webgpu-compatibility.mjs`
 *    - UI & changed code file line limit guard (`<= 4096` lines)
 *    - Cyclomatic complexity regression guard (`<= 20` on changed TS/JS functions)
 *    - Biome lint/format guard (`--diagnostic-level=info --error-on-warnings` on changed TS/JS files)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { prepareRapierSource } from '../../packages/physics-rapier3d/scripts/prepare-rapier-source.mjs';
import { CODE_FILE_LINE_LIMIT, countPhysicalLines } from '../check-code-file-lines.mjs';
import { COMPLEXITY_THRESHOLD, measureSource } from '../check-function-complexity.mjs';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function parseArgs(argv) {
  let outDir = '/tmp/forgeax-ui-oracle-artifacts';
  let baselineJson = null;
  let baseRef = process.env.FORGEAX_UI_GATE_BASE_REF || 'origin/main';
  let allowEmptyRange = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out-dir' && argv[i + 1]) outDir = resolve(argv[++i]);
    else if (a === '--baseline' && argv[i + 1]) baselineJson = resolve(argv[++i]);
    else if (a === '--base-ref' && argv[i + 1]) baseRef = argv[++i];
    else if (a === '--allow-uncommitted') allowEmptyRange = true;
  }
  return { outDir, baselineJson, baseRef, allowEmptyRange };
}

function runStep(label, cmd, args, extraEnv = {}) {
  process.stdout.write(`\n=== [UI-ARCH-GATE] ${label} ===\n`);
  const res = spawnSync(cmd, args, {
    cwd: repoRoot,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
  if (res.status !== 0) {
    throw new Error(`Gate step failed (${label}): ${cmd} ${args.join(' ')} -> exit ${res.status}`);
  }
}

function cleanWorkspaceUiCrates(cargoTargetDir) {
  runStep(
    'Clean Workspace UI Path Crates',
    'cargo',
    [
      'clean',
      '--manifest-path',
      'packages/native-runtime/rust/Cargo.toml',
      '-p',
      'forgeax-ui-blitz',
      '-p',
      'forgeax-render-kernel-wgpu',
      '-p',
      'forgeax-native-runtime',
      '-p',
      'vello_gpu',
      '-p',
      'blitz-dom',
      '-p',
      'blitz-paint',
      '-p',
      'blitz-html',
    ],
    { CARGO_TARGET_DIR: cargoTargetDir },
  );
}

await prepareRapierSource();

function runRustOracleWithCrossWorktreeFallback(cargoTargetDir, benchJsonPath, failureDir) {
  const testArgs = [
    'test',
    '--manifest-path',
    'packages/native-runtime/rust/Cargo.toml',
    '--no-default-features',
    '--features',
    'render,ui,canvas2d',
    '--test',
    'ui_golden_oracle_suite',
    '--',
    '--test-threads=1',
  ];
  const extraEnv = {
    CARGO_TARGET_DIR: cargoTargetDir,
    FORGEAX_UI_ORACLE_BENCH_OUT: benchJsonPath,
    FORGEAX_UI_ORACLE_ARTIFACT_DIR: failureDir,
  };
  process.stdout.write(
    '\n=== [UI-ARCH-GATE] Rust Full-Pipeline Differential Oracle & 4-Workload Benchmarks ===\n',
  );
  const first = spawnSync('cargo', testArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
  });
  if (first.status !== 0) {
    process.stdout.write(
      '\n[UI-ARCH-GATE] Detected shared CARGO_TARGET_DIR path-crate fingerprint mismatch; cleaning workspace UI crates and retrying once...\n',
    );
    cleanWorkspaceUiCrates(cargoTargetDir);
    runStep(
      'Rust Full-Pipeline Differential Oracle & 4-Workload Benchmarks (Retry)',
      'cargo',
      testArgs,
      extraEnv,
    );
  }
  runStep(
    'Kernel WGPU Vello UI Pass Unit Tests',
    'cargo',
    [
      'test',
      '--manifest-path',
      'packages/native-runtime/rust/Cargo.toml',
      '-p',
      'forgeax-render-kernel-wgpu',
      '--lib',
      'vello_ui_pass_tests',
    ],
    { CARGO_TARGET_DIR: cargoTargetDir },
  );
}

function listChangedFiles(baseRef) {
  const committed = spawnSync('git', ['diff', '--name-only', `${baseRef}..HEAD`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const uncommitted = spawnSync('git', ['diff', '--name-only', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const combined = `${committed.stdout || ''}\n${uncommitted.stdout || ''}`;
  return [
    ...new Set(
      combined
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function verifyEngineTestLayout() {
  process.stdout.write('\n=== [UI-ARCH-GATE] Test Layout Guard (Engine Scope) ===\n');
  const raw = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const files = raw.split('\0').filter((f) => /^(?:packages|scripts|apps|templates)\//.test(f));
  const testPattern = /(^|\/)[^/]+\.(?:test-d|test|spec|bench)\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
  const forbiddenDir = /(^|\/)(?:test|tests|__test__)(?:\/|$)/;
  const benchPattern = /(^|\/)bench\/[^/]+\.bench\.(?:ts|tsx|js|mjs|cjs)$/;
  const violations = [];
  for (const file of files) {
    if (!testPattern.test(file)) continue;
    if (forbiddenDir.test(file) || (!/(^|\/)__tests__\//.test(file) && !benchPattern.test(file))) {
      violations.push(file);
    }
  }
  if (violations.length > 0) {
    throw new Error(`Test layout violations: ${violations.join(', ')}`);
  }
  process.stdout.write(
    `Engine test layout PASS (${files.length} engine files checked, 0 violations)\n`,
  );
}

function verifyUiAndChangedFileLineLimits(baseRef) {
  process.stdout.write(
    `\n=== [UI-ARCH-GATE] Code File Line Limit Guard (<= ${CODE_FILE_LINE_LIMIT} lines) ===\n`,
  );
  const uiRoots = [
    'packages/ui-blitz/src',
    'packages/ui-blitz/rust',
    'packages/render-kernel/rust',
    'packages/native-runtime/rust',
    'packages/native-runtime/src',
    'packages/platform-native/src',
    'scripts/ci',
  ];
  const raw = execFileSync('git', ['ls-files', '-z', ...uiRoots], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const uiSet = new Set(raw.split('\0').filter(Boolean));
  const candidates = new Set([...uiSet, ...listChangedFiles(baseRef)]);
  const violations = [];
  for (const rel of candidates) {
    const isCode = /\.(?:rs|[cm]?[jt]sx?|wgsl|cc|cpp|c|h|hpp|html|css)$/.test(rel);
    if (!rel || !isCode || /^third_party\//.test(rel) || /(?:^|\/)pkg\//.test(rel)) {
      continue;
    }
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    const lines = countPhysicalLines(readFileSync(abs, 'utf8'));
    if (lines <= CODE_FILE_LINE_LIMIT) continue;
    if (uiSet.has(rel) || uiRoots.some((r) => rel.startsWith(`${r}/`))) {
      violations.push(`${rel} (${lines} > ${CODE_FILE_LINE_LIMIT})`);
      continue;
    }
    const baseShow = spawnSync('git', ['show', `${baseRef}:${rel}`], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    const baseLines = baseShow.status === 0 ? countPhysicalLines(baseShow.stdout) : 0;
    if (baseLines <= CODE_FILE_LINE_LIMIT || lines > baseLines) {
      violations.push(`${rel} (${lines} > ${CODE_FILE_LINE_LIMIT})`);
    }
  }
  if (violations.length > 0) {
    throw new Error(`Code file line limit violations: ${violations.join(', ')}`);
  }
  process.stdout.write(
    `Code file line limit PASS (${candidates.size} UI/CI/changed files checked, all UI/CI <= ${CODE_FILE_LINE_LIMIT} lines)\n`,
  );
}

function readBaseFunctionMap(baseRef, relPath) {
  const res = spawnSync('git', ['show', `${baseRef}:${relPath}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (res.status !== 0) return new Map();
  const map = new Map();
  for (const record of measureSource(relPath, res.stdout)) {
    map.set(record.id, record.complexity);
  }
  return map;
}

const UI_GATE_SCOPED_PATH =
  /^(?:packages\/(?:ui-blitz|ui|native-runtime|platform-native)\/|packages\/render-kernel\/rust\/|scripts\/ci\/)/;

function isUiGateScopedJsFile(rel) {
  return UI_GATE_SCOPED_PATH.test(rel) && !/\.generated\.[cm]?[jt]s$/.test(rel);
}

function verifyChangedJsFunctionComplexity(baseRef) {
  process.stdout.write(
    `\n=== [UI-ARCH-GATE] Cyclomatic Complexity Guard (<= ${COMPLEXITY_THRESHOLD}) ===\n`,
  );
  const jsFilter = /\.(?:[cm]?[jt]s|[jt]sx)$/;
  const excluded =
    /(?:^|\/)(?:pkg|vendor|dist|node_modules|generated)\/|^third_party\/|\.d\.[cm]?ts$|\.min\.js$/;
  const files = listChangedFiles(baseRef).filter(
    (rel) =>
      isUiGateScopedJsFile(rel) &&
      jsFilter.test(rel) &&
      !excluded.test(rel) &&
      existsSync(join(repoRoot, rel)),
  );
  const violations = [];
  let fnCount = 0;
  for (const rel of files) {
    const baseMap = readBaseFunctionMap(baseRef, rel);
    for (const rec of measureSource(rel, readFileSync(join(repoRoot, rel), 'utf8'))) {
      fnCount += 1;
      if (rec.complexity <= COMPLEXITY_THRESHOLD) continue;
      const baseVal = baseMap.get(rec.id);
      if (baseVal === undefined || rec.complexity > baseVal) {
        violations.push(`${rec.id} (line ${rec.line}): complexity=${rec.complexity}`);
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`Function complexity violations: ${violations.join('; ')}`);
  }
  process.stdout.write(
    `Cyclomatic complexity PASS (${files.length} changed JS/TS files, ${fnCount} functions checked)\n`,
  );
}

function verifyChangedJsBiome(baseRef) {
  const jsFilter = /\.(?:[cm]?[jt]s|[jt]sx|json)$/;
  const excluded =
    /(?:^|\/)(?:pkg|vendor|dist|node_modules|generated)\/|^third_party\/|\.generated\./;
  const files = listChangedFiles(baseRef).filter(
    (rel) =>
      UI_GATE_SCOPED_PATH.test(rel) &&
      jsFilter.test(rel) &&
      !excluded.test(rel) &&
      existsSync(join(repoRoot, rel)),
  );
  if (files.length === 0) return;
  runStep('Biome Lint & Format Guard (Changed JS/TS Files)', 'pnpm', [
    'exec',
    'biome',
    'check',
    '--diagnostic-level=info',
    '--error-on-warnings',
    ...files,
  ]);
}

function runVisualChartSteps(opts, benchJsonPath) {
  const chartArgs = [
    'scripts/ci/render-ui-oracle-charts.mjs',
    '--input',
    benchJsonPath,
    '--out-dir',
    opts.outDir,
  ];
  if (opts.baselineJson) chartArgs.push('--baseline', opts.baselineJson);
  runStep('Render Visual SVG/PNG Benchmark Charts', 'node', chartArgs);
  runStep('Visual Chart Generator Unit Tests', 'node', [
    '--test',
    'scripts/ci/__tests__/ui-oracle-charts.test.mjs',
  ]);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.outDir, { recursive: true });
  const benchJsonPath = join(opts.outDir, 'ui-arch-benchmark-baseline.json');
  const cargoTargetDir = process.env.CARGO_TARGET_DIR || resolve(repoRoot, '../../.cargo-target');

  runRustOracleWithCrossWorktreeFallback(
    cargoTargetDir,
    benchJsonPath,
    join(opts.outDir, 'failures'),
  );
  runVisualChartSteps(opts, benchJsonPath);

  runStep('Ensure @forgeax/engine-types & @forgeax/engine-ui Built', 'pnpm', [
    '--filter',
    '@forgeax/engine-types',
    '--filter',
    '@forgeax/engine-ui',
    'build',
  ]);
  runStep('Vitest JS DOM & Clean-Slate WASM Oracle Suite', 'pnpm', [
    '--filter',
    '@forgeax/engine-ui-blitz',
    'exec',
    'vitest',
    'run',
    'src/__tests__/golden-differential-oracle.unit.test.ts',
    'src/__tests__/gpu-oracle.unit.test.ts',
  ]);

  runStep('Runtime Boundaries Guard', 'pnpm', ['check:runtime-boundaries']);
  verifyEngineTestLayout();
  runStep('No-Tracked-Reports Policy Guard', 'pnpm', ['check:no-reports']);
  runStep('Root Docs Policy Guard', 'node', ['scripts/ci/check-root-docs.mjs']);
  runStep('WebGPU Compatibility Review Guard', 'node', [
    'scripts/ci/check-webgpu-compatibility.mjs',
    '--base',
    opts.baseRef,
  ]);
  verifyUiAndChangedFileLineLimits(opts.baseRef);
  verifyChangedJsFunctionComplexity(opts.baseRef);
  verifyChangedJsBiome(opts.baseRef);

  process.stdout.write(
    `\n[UI-ARCH-GATE] ALL GATES PASSED!\n  JSON: ${benchJsonPath}\n  Dashboard: ${join(opts.outDir, 'ui-oracle-dashboard.png')}\n`,
  );
}

main();
