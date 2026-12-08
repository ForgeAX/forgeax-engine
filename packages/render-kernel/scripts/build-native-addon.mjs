#!/usr/bin/env node
// Opt-in cross-platform build of the RenderKernel Node-API addon (`rust/crates/kernel-napi`).
// Never part of `pnpm build:engine`: needs a Rust toolchain + pinned wgpu/blitz sources.
// Supports `--target host|darwin-arm64|win32-x64|linux-x64|android-arm64|ios-arm64`, `--dry-run`, `--json`.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const codecRoot = join(root, '..', 'codec');
const crate = join(root, 'rust', 'crates', 'kernel-napi');
const outDir = join(root, 'native');

const TARGET_SPECS = {
  'darwin-arm64': {
    triple: 'aarch64-apple-darwin',
    artifact: 'libforgeax_render_kernel_napi.dylib',
    output: 'forgeax-render-kernel.darwin-arm64.node',
    hostOnly: 'darwin',
  },
  'darwin-x64': {
    triple: 'x86_64-apple-darwin',
    artifact: 'libforgeax_render_kernel_napi.dylib',
    output: 'forgeax-render-kernel.darwin-x64.node',
    hostOnly: 'darwin',
  },
  'win32-x64': {
    triple: 'x86_64-pc-windows-msvc',
    artifact: 'forgeax_render_kernel_napi.dll',
    output: 'forgeax-render-kernel.win32-x64.node',
    hostOnly: 'win32',
  },
  'linux-x64': {
    triple: 'x86_64-unknown-linux-gnu',
    artifact: 'libforgeax_render_kernel_napi.so',
    output: 'forgeax-render-kernel.linux-x64.node',
    hostOnly: 'linux',
  },
  'android-arm64': {
    triple: 'aarch64-linux-android',
    artifact: 'libforgeax_render_kernel_napi.so',
    output: 'forgeax-render-kernel.android-arm64.node',
    hostOnly: null,
  },
  'ios-arm64': {
    triple: 'aarch64-apple-ios',
    artifact: 'libforgeax_render_kernel_napi.dylib',
    output: 'forgeax-render-kernel.ios-arm64.node',
    hostOnly: 'darwin',
  },
};

function parseCliArgs(argv) {
  let targetArg = 'host';
  let androidApi = '28';
  let iosMin = '15.0';
  let dryRun = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--json') json = true;
    else if (arg === '--target' && argv[i + 1]) targetArg = argv[++i];
    else if (arg.startsWith('--target=')) targetArg = arg.slice('--target='.length);
    else if (arg === '--api-level' && argv[i + 1]) androidApi = argv[++i];
    else if (arg.startsWith('--api-level=')) androidApi = arg.slice('--api-level='.length);
    else if (arg === '--ios-min' && argv[i + 1]) iosMin = argv[++i];
    else if (arg.startsWith('--ios-min=')) iosMin = arg.slice('--ios-min='.length);
  }
  const resolved = targetArg === 'host' ? `${process.platform}-${process.arch}` : targetArg;
  return { resolved, androidApi, iosMin, dryRun, json };
}

function findAndroidNdkBin() {
  const candidates = [
    process.env.ANDROID_NDK_HOME,
    process.env.ANDROID_NDK_ROOT,
    process.env.NDK_HOME,
  ].filter(Boolean);
  const sdkRoots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), 'Library', 'Android', 'sdk'),
    join(homedir(), 'Android', 'Sdk'),
  ].filter(Boolean);
  for (const sdk of sdkRoots) {
    const ndkRoot = join(sdk, 'ndk');
    if (existsSync(ndkRoot)) {
      const versions = readdirSync(ndkRoot).sort().reverse();
      for (const ver of versions) candidates.push(join(ndkRoot, ver));
    }
  }
  const hostTag =
    process.platform === 'darwin'
      ? 'darwin-x86_64'
      : process.platform === 'win32'
        ? 'windows-x86_64'
        : 'linux-x86_64';
  for (const ndkDir of candidates) {
    const bin = join(ndkDir, 'toolchains', 'llvm', 'prebuilt', hostTag, 'bin');
    if (existsSync(bin)) return { ndkDir, bin };
  }
  return undefined;
}

function resolveTargetEnv(resolved, androidApi, iosMin) {
  const env = { ...process.env };
  const cargoTargetDir = process.env.CARGO_TARGET_DIR ?? join(root, 'rust', 'target');
  env.CARGO_TARGET_DIR = cargoTargetDir;

  if (resolved === 'android-arm64') {
    const ndk = findAndroidNdkBin();
    if (!ndk) {
      throw new Error(
        'Android NDK not found. Set ANDROID_NDK_HOME or install NDK under $ANDROID_HOME/ndk/.',
      );
    }
    const ext = process.platform === 'win32' ? '.cmd' : '';
    const cc = join(ndk.bin, `aarch64-linux-android${androidApi}-clang${ext}`);
    const cxx = join(ndk.bin, `aarch64-linux-android${androidApi}-clang++${ext}`);
    const ar = join(ndk.bin, process.platform === 'win32' ? 'llvm-ar.exe' : 'llvm-ar');
    if (!existsSync(cc)) {
      throw new Error(`Android NDK compiler not found at ${cc}`);
    }
    env.CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = cc;
    env.CC_aarch64_linux_android = cc;
    env.CXX_aarch64_linux_android = cxx;
    env.AR_aarch64_linux_android = ar;
    // Allow unresolved N-API symbols to resolve from libnode.so at Android runtime.
    const existingFlags = env.CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS ?? '';
    if (!existingFlags.includes('undefined=dynamic_lookup') && !existingFlags.includes('--allow-shlib-undefined')) {
      env.CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS =
        `${existingFlags} -C link-arg=-Wl,--allow-shlib-undefined`.trim();
    }
  } else if (resolved === 'ios-arm64') {
    env.IPHONEOS_DEPLOYMENT_TARGET = env.IPHONEOS_DEPLOYMENT_TARGET ?? iosMin;
    const existingFlags = env.CARGO_TARGET_AARCH64_APPLE_IOS_RUSTFLAGS ?? '';
    if (!existingFlags.includes('dynamic_lookup')) {
      env.CARGO_TARGET_AARCH64_APPLE_IOS_RUSTFLAGS =
        `${existingFlags} -C link-arg=-Wl,-undefined,dynamic_lookup`.trim();
    }
  } else if (resolved === 'win32-x64') {
    // Match windows-artifact.mjs PE import audit (zero unbundled vcruntime/msvcp DLL dependencies).
    const existingFlags = env.RUSTFLAGS ?? '';
    if (!existingFlags.includes('crt-static')) {
      const defaults =
        '-C target-cpu=x86-64 -C target-feature=+crt-static --remap-path-prefix=C:\\=/forgeax/c --remap-path-prefix=D:\\=/forgeax/d';
      env.RUSTFLAGS = `${existingFlags} ${defaults}`.trim();
    }
  }
  return { env, cargoTargetDir };
}

function ensureBasisSource() {
  const basisCpp = join(codecRoot, 'vendor', 'basis', 'transcoder', 'basisu_transcoder.cpp');
  if (existsSync(basisCpp)) return;
  const fetchScript = join(codecRoot, 'scripts', 'fetch-basis.mjs');
  if (!existsSync(fetchScript)) return;
  const fetched = spawnSync(process.execPath, [fetchScript], {
    cwd: codecRoot,
    stdio: 'inherit',
  });
  if (fetched.status !== 0) {
    throw new Error('Failed to fetch pinned Basis Universal source for codec-native');
  }
}

function updateManifest(targetKey, spec, outputPath) {
  const manifestPath = join(outDir, 'manifest.json');
  let manifest = { schemaVersion: 'forgeax-native-addons/1', targets: {} };
  if (existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.targets) manifest = parsed;
    } catch {
      // Rewrite corrupt manifest cleanly.
    }
  }
  const bytes = readFileSync(outputPath);
  const digest = createHash('sha256').update(bytes).digest('hex');
  manifest.targets[targetKey] = {
    triple: spec.triple,
    file: spec.output,
    bytes: statSync(outputPath).size,
    sha256: digest,
    builtAt: new Date().toISOString(),
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest.targets[targetKey];
}

function main() {
  const { resolved, androidApi, iosMin, dryRun, json } = parseCliArgs(process.argv.slice(2));
  const spec = TARGET_SPECS[resolved];
  if (!spec) {
    console.error(
      `[render-kernel] unsupported target "${resolved}". Valid targets: host, ${Object.keys(TARGET_SPECS).join(', ')}`,
    );
    process.exit(1);
  }
  if (spec.hostOnly !== null && process.platform !== spec.hostOnly) {
    console.error(
      `[render-kernel] target "${resolved}" requires a ${spec.hostOnly} build host (current: ${process.platform})`,
    );
    process.exit(1);
  }

  const isHostBuild = resolved === `${process.platform}-${process.arch}`;
  const { env, cargoTargetDir } = resolveTargetEnv(resolved, androidApi, iosMin);
  const cargoArgs = ['build', '--release'];
  if (!isHostBuild) cargoArgs.push('--target', spec.triple);
  if (existsSync(join(crate, 'Cargo.lock'))) cargoArgs.push('--locked');
  const builtArtifact = isHostBuild
    ? join(cargoTargetDir, 'release', spec.artifact)
    : join(cargoTargetDir, spec.triple, 'release', spec.artifact);
  const outputPath = join(outDir, spec.output);

  if (dryRun) {
    const plan = {
      target: resolved,
      triple: spec.triple,
      cargoArgs,
      builtArtifact,
      outputPath,
    };
    console.log(json ? JSON.stringify(plan) : `[render-kernel] dry-run ${JSON.stringify(plan)}`);
    return;
  }

  ensureBasisSource();
  const built = spawnSync('cargo', cargoArgs, {
    cwd: crate,
    stdio: json ? 'pipe' : 'inherit',
    env,
  });
  if (built.status !== 0) {
    if (json && built.stderr) process.stderr.write(built.stderr);
    console.error(`[render-kernel] cargo build failed for target ${resolved}`);
    process.exit(built.status ?? 1);
  }
  mkdirSync(outDir, { recursive: true });
  copyFileSync(builtArtifact, outputPath);
  const entry = updateManifest(resolved, spec, outputPath);
  if (json) {
    console.log(JSON.stringify({ target: resolved, outputPath, ...entry }));
  } else {
    console.log(
      `[render-kernel] built ${resolved} -> ${outputPath} (${entry.bytes} bytes, sha256=${entry.sha256.slice(0, 12)})`,
    );
  }
}

try {
  main();
} catch (error) {
  console.error(`[render-kernel] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
