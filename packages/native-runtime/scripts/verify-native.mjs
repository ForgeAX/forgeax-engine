#!/usr/bin/env node
// Unified ForgeAX native verification & doctor gate (ELF 16 KB alignment + zero N-API/libnode).
// Subcommands:
//   doctor                 Check host toolchains (Rust targets, NDK, JDK, Xcode, cmake, ninja)
//   scan-node <dir|file>   Static gate asserting ZERO `node:*` imports in game/runtime bundles
//   check-elf-16k <file>   Verify Android ELF LOAD segments satisfy 16 KB (0x4000) alignment
//   check-zero-napi <bin>  Verify Phase 2b N-API retirement (0 napi_* symbols and 0 libnode deps)
//   check-abi              Verify schema codegen has zero drift across Rust/C/C++/TS
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function runCmd(cmd, args) {
  return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
}

function findNdkTool(toolName) {
  const sdkRoots = [
    process.env.ANDROID_NDK_HOME,
    process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, 'ndk') : null,
    join(homedir(), 'Library', 'Android', 'sdk', 'ndk'),
  ].filter(Boolean);
  const hostTag =
    process.platform === 'darwin'
      ? 'darwin-x86_64'
      : process.platform === 'win32'
        ? 'windows-x86_64'
        : 'linux-x86_64';
  for (const root of sdkRoots) {
    if (!existsSync(root)) continue;
    const direct = join(root, 'toolchains', 'llvm', 'prebuilt', hostTag, 'bin', toolName);
    if (existsSync(direct)) return direct;
    try {
      for (const ver of readdirSync(root).sort().reverse()) {
        const cand = join(root, ver, 'toolchains', 'llvm', 'prebuilt', hostTag, 'bin', toolName);
        if (existsSync(cand)) return cand;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function cmdDoctor() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  const rustc = runCmd('rustc', ['--version']);
  add('rustc', rustc.status === 0, (rustc.stdout || rustc.stderr).trim());

  const targets = runCmd('rustup', ['target', 'list', '--installed']);
  const installed = new Set((targets.stdout || '').split(/\s+/).filter(Boolean));
  for (const t of ['aarch64-linux-android', 'aarch64-apple-ios', 'aarch64-apple-darwin']) {
    add(`rust-target:${t}`, installed.has(t), installed.has(t) ? 'installed' : `run: rustup target add ${t}`);
  }

  const readelf = findNdkTool('llvm-readelf');
  add('android-ndk', readelf !== null, readelf ?? 'Install Android NDK r27+ under $ANDROID_HOME/ndk');

  const cmake = runCmd('cmake', ['--version']);
  add('cmake', cmake.status === 0, (cmake.stdout || '').split('\n')[0] || 'missing');

  const ninja = runCmd('ninja', ['--version']);
  add('ninja', ninja.status === 0, (ninja.stdout || '').trim() || 'missing');

  if (process.platform === 'darwin') {
    const xcode = runCmd('xcodebuild', ['-version']);
    add('xcode', xcode.status === 0, (xcode.stdout || '').split('\n')[0] || 'missing');
  }

  let allOk = true;
  for (const c of checks) {
    const icon = c.ok ? 'PASS' : 'FAIL';
    console.log(`[${icon}] ${c.name}: ${c.detail}`);
    if (!c.ok) allOk = false;
  }
  process.exit(allOk ? 0 : 1);
}

function collectJsFiles(target, out = []) {
  const st = statSync(target);
  if (st.isFile()) {
    const ext = extname(target);
    if (['.js', '.mjs', '.cjs', '.ts', '.mts'].includes(ext)) out.push(target);
    return out;
  }
  for (const entry of readdirSync(target)) {
    if (entry === 'node_modules' || entry === '.git') continue;
    collectJsFiles(join(target, entry), out);
  }
  return out;
}

function cmdScanNode(targetPath) {
  if (!targetPath || !existsSync(targetPath)) {
    console.error(`[verify-native] scan-node target does not exist: ${targetPath}`);
    process.exit(1);
  }
  const files = collectJsFiles(targetPath);
  const violations = [];
  const pattern = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]node:([^'"]+)['"]/g;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    let match;
    while ((match = pattern.exec(text)) !== null) {
      violations.push({ file, specifier: `node:${match[1]}` });
    }
  }
  if (violations.length > 0) {
    console.error(`[verify-native] FAIL: found ${violations.length} forbidden node:* import(s):`);
    for (const v of violations.slice(0, 30)) {
      console.error(`  - ${v.file}: ${v.specifier}`);
    }
    process.exit(1);
  }
  console.log(`[verify-native] PASS: scanned ${files.length} file(s), 0 node:* imports.`);
}

function cmdCheckElf16k(elfPath) {
  if (!elfPath || !existsSync(elfPath)) {
    console.error(`[verify-native] ELF file not found: ${elfPath}`);
    process.exit(1);
  }
  const readelf = findNdkTool('llvm-readelf') ?? 'readelf';
  const res = runCmd(readelf, ['-lW', elfPath]);
  if (res.status !== 0) {
    console.error(`[verify-native] ${readelf} failed: ${res.stderr}`);
    process.exit(1);
  }
  const loadLines = res.stdout.split('\n').filter((line) => /^\s*LOAD\s+/.test(line));
  if (loadLines.length === 0) {
    console.error(`[verify-native] No ELF LOAD segments found in ${elfPath}`);
    process.exit(1);
  }
  const bad = [];
  for (const line of loadLines) {
    const tokens = line.trim().split(/\s+/);
    const alignStr = tokens[tokens.length - 1];
    const align = Number.parseInt(alignStr, 16);
    if (!Number.isFinite(align) || align < 0x4000) {
      bad.push({ line: line.trim(), alignStr });
    }
  }
  if (bad.length > 0) {
    console.error(`[verify-native] FAIL: ${elfPath} has LOAD segments < 16 KB (0x4000):`);
    for (const b of bad) console.error(`  - ${b.line}`);
    process.exit(1);
  }
  console.log(
    `[verify-native] PASS: ${elfPath} (${loadLines.length} LOAD segments all >= 16 KB aligned).`,
  );
}

function cmdCheckZeroNapi(binPath) {
  if (!binPath || !existsSync(binPath)) {
    console.error(`[verify-native] Binary not found: ${binPath}`);
    process.exit(1);
  }
  const isElf = binPath.endsWith('.so') || binPath.endsWith('.node');
  const nm = isElf ? (findNdkTool('llvm-nm') ?? 'nm') : 'nm';
  const nmArgs = isElf ? ['-D', binPath] : ['-g', binPath];
  const nmRes = runCmd(nm, nmArgs);
  if (nmRes.status !== 0) {
    console.error(`[verify-native] ${nm} failed on ${binPath}: ${nmRes.stderr}`);
    process.exit(1);
  }
  const napiSyms = nmRes.stdout
    .split('\n')
    .filter((line) => /\b_?napi_[a-zA-Z0-9_]+/.test(line));
  if (napiSyms.length > 0) {
    console.error(
      `[verify-native] FAIL: ${binPath} contains ${napiSyms.length} forbidden napi_* symbol(s):`,
    );
    for (const s of napiSyms.slice(0, 15)) console.error(`  - ${s.trim()}`);
    process.exit(1);
  }

  // Also verify zero libnode shared library dependency on ELF (.so) or Mach-O binaries.
  if (binPath.endsWith('.so')) {
    const readelf = findNdkTool('llvm-readelf') ?? 'readelf';
    const dynRes = runCmd(readelf, ['-d', binPath]);
    if (dynRes.status === 0 && /Shared library:.*libnode/i.test(dynRes.stdout)) {
      console.error(`[verify-native] FAIL: ${binPath} has forbidden DT_NEEDED libnode dependency.`);
      process.exit(1);
    }
  } else if (process.platform === 'darwin' && !binPath.endsWith('.a')) {
    const otool = runCmd('otool', ['-L', binPath]);
    if (otool.status === 0 && /libnode/i.test(otool.stdout)) {
      console.error(`[verify-native] FAIL: ${binPath} links against forbidden libnode.`);
      process.exit(1);
    }
  }

  console.log(`[verify-native] PASS: ${binPath} has 0 napi_* symbols and 0 libnode dependencies.`);
}

function cmdCheckAbi() {
  const res = runCmd(process.execPath, [join(pkgRoot, 'codegen', 'generate.mjs'), '--check']);
  process.stdout.write(res.stdout);
  process.stderr.write(res.stderr);
  process.exit(res.status ?? 1);
}

const [sub, arg] = process.argv.slice(2);
switch (sub) {
  case 'doctor':
    cmdDoctor();
    break;
  case 'scan-node':
    cmdScanNode(arg);
    break;
  case 'check-elf-16k':
    cmdCheckElf16k(arg);
    break;
  case 'check-zero-napi':
    cmdCheckZeroNapi(arg);
    break;
  case 'check-abi':
    cmdCheckAbi();
    break;
  default:
    console.error(
      'Usage: verify-native.mjs <doctor|scan-node <path>|check-elf-16k <so>|check-zero-napi <bin>|check-abi>',
    );
    process.exit(1);
}
