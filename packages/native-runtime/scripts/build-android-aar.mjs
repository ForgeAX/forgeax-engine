#!/usr/bin/env node
// Packages Layer 1+2 Android V8 Host (`libforgeax_v8_host.so` + `libc++_shared.so`) +
// ProGuard keep rules + AAR manifest into a drop-in Gradle `forgeax-runtime.aar`
// with enforced 16 KB ELF page alignment and zero libnode.so / zero napi_* verification.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
function getFlag(name, fallback) {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

const androidBuildDir = resolve(getFlag('--android-build-dir', join(pkgRoot, 'v8-host', 'build-android-arm64')));
const outPath = resolve(getFlag('--output', join(pkgRoot, 'dist-mobile', 'forgeax-runtime.aar')));
function resolveNdkHome() {
  for (const envVar of [process.env.ANDROID_NDK_HOME, process.env.ANDROID_NDK_ROOT]) {
    if (envVar && existsSync(envVar)) return envVar;
  }
  const sdkNdkRoot = join(
    process.env.ANDROID_HOME ?? join(process.env.HOME ?? '', 'Library', 'Android', 'sdk'),
    'ndk',
  );
  if (existsSync(sdkNdkRoot)) {
    const versions = readdirSync(sdkNdkRoot).sort().reverse();
    if (versions.length > 0) return join(sdkNdkRoot, versions[0]);
  }
  return '';
}

const ndkHome = resolveNdkHome();

function findNdkTool(name) {
  const hostTags = ['darwin-x86_64', 'darwin-arm64', 'linux-x86_64'];
  for (const tag of hostTags) {
    const p = join(ndkHome, 'toolchains', 'llvm', 'prebuilt', tag, 'bin', name);
    if (existsSync(p)) return p;
  }
  return name;
}

function findLibcxxShared() {
  const hostTags = ['darwin-x86_64', 'darwin-arm64', 'linux-x86_64'];
  for (const tag of hostTags) {
    const p = join(
      ndkHome,
      'toolchains',
      'llvm',
      'prebuilt',
      tag,
      'sysroot',
      'usr',
      'lib',
      'aarch64-linux-android',
      'libc++_shared.so',
    );
    if (existsSync(p)) return p;
  }
  return join(pkgRoot, 'native', 'libc++_shared.so');
}

const rawHostSo = join(androidBuildDir, 'libforgeax_v8_host.so');
const libcxxSo = findLibcxxShared();

if (!existsSync(rawHostSo)) {
  console.error(`[build-android-aar] Missing Android V8 Host .so: ${rawHostSo}`);
  process.exit(1);
}
if (!existsSync(libcxxSo)) {
  console.error(`[build-android-aar] Missing libc++_shared.so: ${libcxxSo}`);
  process.exit(1);
}

const staging = join(dirname(outPath), '.aar-staging');
const jniDir = join(staging, 'jni', 'arm64-v8a');
rmSync(staging, { recursive: true, force: true });
rmSync(outPath, { force: true });
mkdirSync(jniDir, { recursive: true });
mkdirSync(dirname(outPath), { recursive: true });

// 1. Strip debug symbols while keeping JNI + ForgeAX exports intact.
const strippedSo = join(jniDir, 'libforgeax_v8_host.so');
const llvmStrip = findNdkTool('llvm-strip');
const stripRes = spawnSync(llvmStrip, ['--strip-unneeded', '-o', strippedSo, rawHostSo], {
  stdio: 'inherit',
});
if (stripRes.status !== 0) {
  copyFileSync(rawHostSo, strippedSo);
}
copyFileSync(libcxxSo, join(jniDir, 'libc++_shared.so'));

// 2. Enforce 16 KB ELF alignment and zero libnode.so / zero napi_* gate BEFORE packaging.
const verifyScript = join(pkgRoot, 'scripts', 'verify-native.mjs');
for (const checkArgs of [
  [verifyScript, 'check-elf-16k', strippedSo],
  [verifyScript, 'check-zero-napi', strippedSo],
]) {
  const res = spawnSync(process.execPath, checkArgs, { stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`[build-android-aar] Verification gate failed: ${checkArgs.join(' ')}`);
  }
}

// 3. Emit standard AAR metadata (AndroidManifest.xml, proguard.txt, R.txt, empty classes.jar).
writeFileSync(
  join(staging, 'AndroidManifest.xml'),
  `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="com.forgeax.runtime">
    <uses-sdk android:minSdkVersion="28" />
</manifest>
`,
  'utf8',
);
writeFileSync(
  join(staging, 'proguard.txt'),
  `-keep class com.forgeax.nativehost.** { *; }
-keepclasseswithmembernames class * {
    native <methods>;
}
`,
  'utf8',
);
writeFileSync(join(staging, 'R.txt'), '', 'utf8');

// Create valid empty classes.jar (required by AGP AAR specification).
const jarDir = join(staging, '.empty-jar');
mkdirSync(join(jarDir, 'META-INF'), { recursive: true });
writeFileSync(join(jarDir, 'META-INF', 'MANIFEST.MF'), 'Manifest-Version: 1.0\nCreated-By: ForgeAX\n', 'utf8');
const jarRes = spawnSync('zip', ['-q', '-r', join(staging, 'classes.jar'), 'META-INF'], { cwd: jarDir });
if (jarRes.status !== 0) throw new Error('Failed to create classes.jar');
rmSync(jarDir, { recursive: true, force: true });

// 4. Zip AAR with store (-0) for .so to keep native libraries uncompressed and fast to inspect.
const zipRes = spawnSync(
  'zip',
  ['-q', '-0', '-r', outPath, 'AndroidManifest.xml', 'classes.jar', 'R.txt', 'proguard.txt', 'jni'],
  { cwd: staging, stdio: 'inherit' },
);
if (zipRes.status !== 0) throw new Error('Failed to zip forgeax-runtime.aar');
rmSync(staging, { recursive: true, force: true });

const aarMb = (statSync(outPath).size / (1024 * 1024)).toFixed(2);
console.log(`[build-android-aar] OK -> ${outPath} (${aarMb} MiB, arm64-v8a 16KB aligned, zero libnode/napi)`);
