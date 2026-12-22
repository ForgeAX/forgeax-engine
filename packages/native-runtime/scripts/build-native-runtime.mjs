#!/usr/bin/env node
// Cross-platform builder for ForgeAX Layer 1 unified native runtime (`packages/native-runtime/rust`).
// Supports:
//   --target host|darwin-arm64|darwin-x64|win32-x64|linux-x64|android-arm64|ios-arm64
//   --c-abi-only         Build pure C-ABI staticlib + cdylib (zero napi, zero v8.h)
//   --features <list>    Override Cargo feature list
//   --api-level <N>      Android NDK API level (default: 28)
//   --ios-min <ver>      iOS minimum deployment target (default: 15.0)
//   --win-crt <mt|md>    Windows CRT mode (default: md to align with V8 MD SDKs; mt for static)
//   --dry-run --json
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
const rapier3dRoot = join(root, '..', 'physics-rapier3d');
const crateDir = join(root, 'rust');
const outDir = join(root, 'native');
const schemaPath = join(root, 'schema', 'native-abi.schema.json');

const TARGET_SPECS = {
  'darwin-arm64': {
    triple: 'aarch64-apple-darwin',
    cdylib: 'libforgeax_native_runtime.dylib',
    staticlib: 'libforgeax_native_runtime.a',
    nodeOut: 'forgeax-native.darwin-arm64.node',
    cAbiOut: 'libforgeax_native.darwin-arm64.dylib',
    staticOut: 'libforgeax_native.darwin-arm64.a',
    hostOnly: 'darwin',
  },
  'darwin-x64': {
    triple: 'x86_64-apple-darwin',
    cdylib: 'libforgeax_native_runtime.dylib',
    staticlib: 'libforgeax_native_runtime.a',
    nodeOut: 'forgeax-native.darwin-x64.node',
    cAbiOut: 'libforgeax_native.darwin-x64.dylib',
    staticOut: 'libforgeax_native.darwin-x64.a',
    hostOnly: 'darwin',
  },
  'win32-x64': {
    triple: 'x86_64-pc-windows-msvc',
    cdylib: 'forgeax_native_runtime.dll',
    staticlib: 'forgeax_native_runtime.lib',
    nodeOut: 'forgeax-native.win32-x64.node',
    cAbiOut: 'forgeax_native.win32-x64.dll',
    staticOut: 'forgeax_native.win32-x64.lib',
    hostOnly: 'win32',
  },
  'linux-x64': {
    triple: 'x86_64-unknown-linux-gnu',
    cdylib: 'libforgeax_native_runtime.so',
    staticlib: 'libforgeax_native_runtime.a',
    nodeOut: 'forgeax-native.linux-x64.node',
    cAbiOut: 'libforgeax_native.linux-x64.so',
    staticOut: 'libforgeax_native.linux-x64.a',
    hostOnly: 'linux',
  },
  'android-arm64': {
    triple: 'aarch64-linux-android',
    cdylib: 'libforgeax_native_runtime.so',
    staticlib: 'libforgeax_native_runtime.a',
    nodeOut: 'forgeax-native.android-arm64.node',
    cAbiOut: 'libforgeax_native.android-arm64.so',
    staticOut: 'libforgeax_native.android-arm64.a',
    hostOnly: null,
  },
  'ios-arm64': {
    triple: 'aarch64-apple-ios',
    cdylib: 'libforgeax_native_runtime.dylib',
    staticlib: 'libforgeax_native_runtime.a',
    nodeOut: 'forgeax-native.ios-arm64.node',
    cAbiOut: 'libforgeax_native.ios-arm64.dylib',
    staticOut: 'libforgeax_native.ios-arm64.a',
    hostOnly: 'darwin',
  },
};

function computeAbiMeta() {
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
  const digest = createHash('sha256').update(JSON.stringify(schema)).digest();
  const hashHex = `0x${digest.readBigUInt64LE(0).toString(16).padStart(16, '0')}`;
  return { abiVersion: schema.abiVersion, abiHash: hashHex };
}

function readFlagValue(argv, index, name) {
  const arg = argv[index];
  if (arg === name && argv[index + 1]) return { matched: true, value: argv[index + 1], step: 1 };
  const prefix = `${name}=`;
  if (arg.startsWith(prefix)) return { matched: true, value: arg.slice(prefix.length), step: 0 };
  return { matched: false, value: null, step: 0 };
}

function parseCliArgs(argv) {
  const opts = {
    targetArg: 'host',
    androidApi: '28',
    iosMin: '15.0',
    winCrt: 'md',
    cAbiOnly: false,
    features: null,
    dryRun: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--c-abi-only') opts.cAbiOnly = true;
    else {
      for (const [flag, key] of [
        ['--target', 'targetArg'],
        ['--features', 'features'],
        ['--api-level', 'androidApi'],
        ['--ios-min', 'iosMin'],
        ['--win-crt', 'winCrt'],
      ]) {
        const parsed = readFlagValue(argv, i, flag);
        if (parsed.matched) {
          opts[key] = parsed.value;
          i += parsed.step;
          break;
        }
      }
    }
  }
  const resolved = opts.targetArg === 'host' ? `${process.platform}-${process.arch}` : opts.targetArg;
  return { ...opts, resolved };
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

function configureAndroidTargetEnv(env, androidApi, cAbiOnly) {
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
  const existing = env.CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS ?? '';
  const extra = [
    '-C link-arg=-Wl,-z,max-page-size=16384',
    '-C link-arg=-Wl,-z,common-page-size=16384',
    '-C link-arg=-lc++_shared',
  ];
  if (!cAbiOnly) {
    const libnode =
      process.env.FORGEAX_ANDROID_LIBNODE || process.env.NODEJS_MOBILE_ANDROID_LIBNODE || '';
    if (libnode && existsSync(libnode)) {
      extra.push(
        `-C link-arg=-L${dirname(libnode)}`,
        '-C link-arg=-Wl,--no-as-needed',
        '-C link-arg=-lnode',
        '-C link-arg=-Wl,--as-needed',
      );
    } else {
      extra.push('-C link-arg=-Wl,--allow-shlib-undefined');
    }
  }
  env.CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS = `${existing} ${extra.join(' ')}`.trim();
}

function configureIosTargetEnv(env, iosMin, cAbiOnly) {
  env.IPHONEOS_DEPLOYMENT_TARGET = env.IPHONEOS_DEPLOYMENT_TARGET ?? iosMin;
  // Disable Rust ThinLTO bitcode embedding for iOS staticlibs so Apple Xcode ld
  // does not reject newer rustc LLVM bitcode versions.
  env.CARGO_PROFILE_RELEASE_LTO = env.CARGO_PROFILE_RELEASE_LTO ?? 'false';
  let flags = env.CARGO_TARGET_AARCH64_APPLE_IOS_RUSTFLAGS ?? '';
  if (!flags.includes('embed-bitcode')) {
    flags = `${flags} -C embed-bitcode=no`.trim();
  }
  if (!cAbiOnly && !flags.includes('dynamic_lookup')) {
    flags = `${flags} -C link-arg=-Wl,-undefined,dynamic_lookup`.trim();
  }
  env.CARGO_TARGET_AARCH64_APPLE_IOS_RUSTFLAGS = flags;
}

function configureWindowsTargetEnv(env, winCrt) {
  const existing = env.RUSTFLAGS ?? '';
  const crtFlag = winCrt === 'mt' ? '-C target-feature=+crt-static' : '-C target-feature=-crt-static';
  if (!existing.includes('crt-static')) {
    env.RUSTFLAGS =
      `${existing} -C target-cpu=x86-64 ${crtFlag} --remap-path-prefix=C:\\=/forgeax/c --remap-path-prefix=D:\\=/forgeax/d`.trim();
  }
}

function resolveTargetEnv(resolved, androidApi, iosMin, winCrt, cAbiOnly) {
  const env = { ...process.env };
  const cargoTargetDir = process.env.CARGO_TARGET_DIR ?? join(crateDir, 'target');
  env.CARGO_TARGET_DIR = cargoTargetDir;

  if (resolved === 'android-arm64') {
    configureAndroidTargetEnv(env, androidApi, cAbiOnly);
  } else if (resolved === 'ios-arm64') {
    configureIosTargetEnv(env, iosMin, cAbiOnly);
  } else if (resolved === 'win32-x64') {
    configureWindowsTargetEnv(env, winCrt);
  }
  return { env, cargoTargetDir };
}

function ensureCodecVendors() {
  const vendors = [
    {
      sentinel: join(codecRoot, 'vendor', 'basis', 'transcoder', 'basisu_transcoder.cpp'),
      script: join(codecRoot, 'scripts', 'fetch-basis.mjs'),
      label: 'Basis Universal',
    },
    {
      sentinel: join(codecRoot, 'vendor', 'meshopt', 'src', 'meshoptimizer.h'),
      script: join(codecRoot, 'scripts', 'fetch-meshopt.mjs'),
      label: 'Meshoptimizer',
    },
    {
      sentinel: join(codecRoot, 'vendor', 'draco', 'src', 'draco', 'compression', 'decode.cc'),
      script: join(codecRoot, 'scripts', 'fetch-draco.mjs'),
      label: 'Draco',
    },
  ];
  for (const v of vendors) {
    if (existsSync(v.sentinel) || !existsSync(v.script)) continue;
    const fetched = spawnSync(process.execPath, [v.script], {
      cwd: codecRoot,
      stdio: 'inherit',
    });
    if (fetched.status !== 0) {
      throw new Error(`Failed to fetch pinned ${v.label} source for codec-native`);
    }
  }
}

function ensureRapierSource() {
  const prepScript = join(rapier3dRoot, 'scripts', 'prepare-rapier-source.mjs');
  if (!existsSync(prepScript)) {
    throw new Error(`Missing Rapier source preparation script at ${prepScript}`);
  }
  const res = spawnSync(process.execPath, [prepScript], {
    cwd: rapier3dRoot,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error('Failed to prepare patched Rapier/Parry sources for native-runtime');
  }
}

function updateManifest(targetKey, spec, outputPath, featureList) {
  const { abiVersion, abiHash } = computeAbiMeta();
  const manifestPath = join(outDir, 'manifest.json');
  let manifest = { schemaVersion: 'forgeax-native-runtime/1', targets: {} };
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
    file: outputPath.split('/').pop(),
    bytes: statSync(outputPath).size,
    sha256: digest,
    abiVersion,
    abiHash,
    features: featureList,
    builtAt: new Date().toISOString(),
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest.targets[targetKey];
}

function resolveCargoBuildPlan(cli, spec) {
  const isHostBuild = cli.resolved === `${process.platform}-${process.arch}`;
  const { env, cargoTargetDir } = resolveTargetEnv(
    cli.resolved,
    cli.androidApi,
    cli.iosMin,
    cli.winCrt,
    cli.cAbiOnly,
  );
  const cargoArgs = ['build', '--release'];
  if (!isHostBuild) cargoArgs.push('--target', spec.triple);

  let featureList;
  if (cli.cAbiOnly) {
    const f = cli.features ?? 'c-abi-only';
    cargoArgs.push('--no-default-features', '--features', f);
    featureList = f.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (cli.features) {
    cargoArgs.push('--no-default-features', '--features', cli.features);
    featureList = cli.features.split(',').map((s) => s.trim()).filter(Boolean);
  } else {
    featureList = ['render', 'rhi-debug', 'ui', 'canvas2d', 'codec', 'video', 'window', 'io', 'physics', 'napi-binding'];
  }

  const targetOutRoot = isHostBuild
    ? join(cargoTargetDir, 'release')
    : join(cargoTargetDir, spec.triple, 'release');
  return {
    env,
    plan: {
      target: cli.resolved,
      triple: spec.triple,
      cAbiOnly: cli.cAbiOnly,
      features: featureList,
      cargoArgs,
      builtCdylib: join(targetOutRoot, spec.cdylib),
      builtStatic: join(targetOutRoot, spec.staticlib),
      outputPath: join(outDir, cli.cAbiOnly ? spec.cAbiOut : spec.nodeOut),
      staticOutputPath: join(outDir, spec.staticOut),
    },
  };
}

function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const spec = TARGET_SPECS[cli.resolved];
  if (!spec) {
    console.error(
      `[native-runtime] unsupported target "${cli.resolved}". Valid targets: host, ${Object.keys(TARGET_SPECS).join(', ')}`,
    );
    process.exit(1);
  }
  if (spec.hostOnly !== null && process.platform !== spec.hostOnly) {
    console.error(
      `[native-runtime] target "${cli.resolved}" requires a ${spec.hostOnly} build host (current: ${process.platform})`,
    );
    process.exit(1);
  }

  const { env, plan } = resolveCargoBuildPlan(cli, spec);
  if (cli.dryRun) {
    console.log(cli.json ? JSON.stringify(plan) : `[native-runtime] dry-run ${JSON.stringify(plan)}`);
    return;
  }

  const drift = spawnSync(process.execPath, [join(root, 'codegen', 'generate.mjs'), '--check'], {
    stdio: cli.json ? 'pipe' : 'inherit',
  });
  if (drift.status !== 0) {
    throw new Error('Schema codegen drift detected; run `pnpm --filter @forgeax/engine-native-runtime codegen`.');
  }

  if (plan.features.includes('codec') || plan.features.includes('c-abi-only')) {
    ensureCodecVendors();
  }
  // Cargo resolves all path dependencies in Cargo.toml even when optional physics features are disabled.
  ensureRapierSource();
  const built = spawnSync('cargo', plan.cargoArgs, {
    cwd: crateDir,
    stdio: cli.json ? 'pipe' : 'inherit',
    env,
  });
  if (built.status !== 0) {
    if (cli.json && built.stderr) process.stderr.write(built.stderr);
    console.error(`[native-runtime] cargo build failed for target ${cli.resolved}`);
    process.exit(built.status ?? 1);
  }

  mkdirSync(outDir, { recursive: true });
  copyFileSync(plan.builtCdylib, plan.outputPath);
  if (existsSync(plan.builtStatic)) {
    copyFileSync(plan.builtStatic, plan.staticOutputPath);
  }
  const key = cli.cAbiOnly ? `${cli.resolved}:c-abi` : cli.resolved;
  const entry = updateManifest(key, spec, plan.outputPath, plan.features);
  if (cli.json) {
    console.log(JSON.stringify({ target: key, outputPath: plan.outputPath, staticOutputPath: plan.staticOutputPath, ...entry }));
  } else {
    console.log(
      `[native-runtime] built ${key} -> ${plan.outputPath} (${entry.bytes} bytes, sha256=${entry.sha256.slice(0, 12)}, abi=${entry.abiHash})`,
    );
  }
}

try {
  main();
} catch (error) {
  console.error(`[native-runtime] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
