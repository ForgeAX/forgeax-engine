#!/usr/bin/env node
// Packages Layer 1 Rust (libforgeax_native.ios-arm64.a) + Layer 2 V8 Host
// (libforgeax_v8_host.a + libforgeax_v8_host_core.a) + V8 static library (libwee8.a)
// into a drop-in Apple `ForgeaxRuntime.xcframework` matching hosts/ios/project.yml.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
function getFlag(name, fallback) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

const v8SdkDir = getFlag(
  '--v8-sdk',
  process.env.FORGEAX_V8_SDK_DIR ?? join(homedir(), '.cache', 'forgeax', 'runtimes', 'puerts-v8-13.6.233.17'),
);
const outPath = resolve(getFlag('--output', join(pkgRoot, 'dist-mobile', 'ForgeaxRuntime.xcframework')));
const iosBuildDir = resolve(getFlag('--ios-build-dir', join(pkgRoot, 'v8-host', 'build-ios-arm64')));
const nativeLib = resolve(getFlag('--native-lib', join(pkgRoot, 'native', 'libforgeax_native.ios-arm64.a')));

function runOrDie(cmd, argv) {
  const res = spawnSync(cmd, argv, { stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${argv.join(' ')}`);
  }
}

function resolveV8IosLib(sdkRoot) {
  const manifestPath = join(sdkRoot, 'v8-sdk-manifest.json');
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const libs = manifest.platforms?.['ios-arm64']?.libraries;
    if (Array.isArray(libs) && libs.length > 0) {
      return libs.map((rel) => join(sdkRoot, rel));
    }
  }
  const fallback = join(sdkRoot, 'v8_13.6.233.17', 'Lib', 'iOS', 'arm64', 'libwee8.a');
  return [fallback];
}

const hostLib = join(iosBuildDir, 'libforgeax_v8_host.a');
const coreLib = join(iosBuildDir, 'libforgeax_v8_host_core.a');
const v8Libs = resolveV8IosLib(v8SdkDir);
const inputs = [hostLib, coreLib, nativeLib, ...v8Libs];

for (const file of inputs) {
  if (!existsSync(file)) {
    console.error(`[build-xcframework] Missing required archive: ${file}`);
    process.exit(1);
  }
}

const staging = join(dirname(outPath), '.xcframework-staging');
const fwDir = join(staging, 'ForgeaxRuntime.framework');
rmSync(staging, { recursive: true, force: true });
rmSync(outPath, { recursive: true, force: true });
mkdirSync(join(fwDir, 'Headers'), { recursive: true });
mkdirSync(join(fwDir, 'Modules'), { recursive: true });
mkdirSync(dirname(outPath), { recursive: true });

// 1. Merge all static archives into a single static framework binary via Apple libtool.
const mergedBinary = join(fwDir, 'ForgeaxRuntime');
console.log(`[build-xcframework] Merging ${inputs.length} iOS arm64 static archives with libtool...`);
runOrDie('libtool', ['-static', '-o', mergedBinary, ...inputs]);

// 2. Copy public C / ObjC headers + modulemap + Info.plist.
copyFileSync(join(pkgRoot, 'include', 'forgeax_native.h'), join(fwDir, 'Headers', 'forgeax_native.h'));
copyFileSync(join(pkgRoot, 'include', 'forgeax_ext_abi.h'), join(fwDir, 'Headers', 'forgeax_ext_abi.h'));
copyFileSync(
  join(pkgRoot, 'v8-host', 'src', 'ios_host_bridge.h'),
  join(fwDir, 'Headers', 'ios_host_bridge.h'),
);
writeFileSync(
  join(fwDir, 'Modules', 'module.modulemap'),
  `framework module ForgeaxRuntime {
  header "forgeax_native.h"
  header "forgeax_ext_abi.h"
  header "ios_host_bridge.h"
  export *
}
`,
  'utf8',
);
writeFileSync(
  join(fwDir, 'Info.plist'),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>ForgeaxRuntime</string>
  <key>CFBundleIdentifier</key><string>com.forgeax.runtime</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>ForgeaxRuntime</string>
  <key>CFBundlePackageType</key><string>FMWK</string>
  <key>CFBundleShortVersionString</key><string>1.0.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>MinimumOSVersion</key><string>15.0</string>
  <key>CFBundleSupportedPlatforms</key><array><string>iPhoneOS</string></array>
</dict>
</plist>
`,
  'utf8',
);

// 3. Package into an official Apple .xcframework.
console.log(`[build-xcframework] Creating XCFramework at ${outPath}...`);
runOrDie('xcodebuild', ['-create-xcframework', '-framework', fwDir, '-output', outPath]);
rmSync(staging, { recursive: true, force: true });

const binarySizeMb = (statSync(join(outPath, 'ios-arm64', 'ForgeaxRuntime.framework', 'ForgeaxRuntime')).size / (1024 * 1024)).toFixed(2);
console.log(`[build-xcframework] OK -> ${outPath} (ios-arm64 static binary: ${binarySizeMb} MiB)`);
