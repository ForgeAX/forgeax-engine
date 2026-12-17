#!/usr/bin/env node
/**
 * One-command vendor-neutral OpenXR 1.1 Android ARM64 APK builder & optional ADB installer.
 *
 * Usage:
 *   node packages/native-runtime/scripts/build-openxr-android-apk.mjs \
 *     --flavor openxr-generic|openxr-pico \
 *     --out /tmp/forgeax-openxr-signed.apk \
 *     [--work-dir /tmp/forgeax-openxr-build] \
 *     [--release] [--device <adb-serial>] [--launch]
 *
 * Output artifacts and cached Khronos OpenXR loader AARs stay strictly outside
 * the git checkout (under --work-dir / OS temp dir).
 */

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareRapierSource } from '../../physics-rapier3d/scripts/prepare-rapier-source.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
await prepareRapierSource();
const REPO_ROOT = resolve(__dirname, '../../..');
const OPENXR_LOADER_VERSION = '1.1.65';
const OPENXR_AAR_URL = `https://repo1.maven.org/maven2/org/khronos/openxr/openxr_loader_for_android/${OPENXR_LOADER_VERSION}/openxr_loader_for_android-${OPENXR_LOADER_VERSION}.aar`;

function parseArgs(argv) {
  const opts = {
    flavor: 'openxr-generic',
    out: join(tmpdir(), 'forgeax-openxr-tier3-signed.apk'),
    workDir: join(tmpdir(), 'forgeax-openxr-apk-work'),
    release: false,
    device: null,
    launch: false,
    packageId: 'com.forgeax.xrlab.tier2',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--flavor' && argv[i + 1]) opts.flavor = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = resolve(argv[++i]);
    else if (a === '--work-dir' && argv[i + 1]) opts.workDir = resolve(argv[++i]);
    else if (a === '--device' && argv[i + 1]) opts.device = argv[++i];
    else if (a === '--package' && argv[i + 1]) opts.packageId = argv[++i];
    else if (a === '--release') opts.release = true;
    else if (a === '--launch') opts.launch = true;
    else if (a === '-h' || a === '--help') {
      console.log(
        'Usage: node build-openxr-android-apk.mjs [--flavor openxr-generic|openxr-pico] [--out <apk>] [--work-dir <dir>] [--release] [--device <serial>] [--launch]',
      );
      process.exit(0);
    }
  }
  return opts;
}

function run(cmd, args, options = {}) {
  console.log(`> ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { stdio: 'inherit', ...options });
}

function latestSubdir(dir, prefix = '') {
  if (!existsSync(dir)) return null;
  const entries = readdirSync(dir)
    .filter((n) => !n.startsWith('.') && n.startsWith(prefix))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return entries.length > 0 ? join(dir, entries[entries.length - 1]) : null;
}

function resolveAndroidSdk() {
  const candidates = [
    process.env.ANDROID_SDK_ROOT,
    process.env.ANDROID_HOME,
    join(homedir(), 'Library/Android/sdk'),
    join(homedir(), 'Android/Sdk'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(join(c, 'build-tools')) && existsSync(join(c, 'platforms'))) return c;
  }
  throw new Error('Android SDK not found. Set ANDROID_SDK_ROOT or ANDROID_HOME.');
}

function resolveNdkBin(sdk) {
  const ndkRoot = process.env.ANDROID_NDK_HOME || latestSubdir(join(sdk, 'ndk'));
  if (!ndkRoot) throw new Error(`Android NDK not found under ${join(sdk, 'ndk')}.`);
  const prebuilt = join(ndkRoot, 'toolchains/llvm/prebuilt');
  const host = latestSubdir(prebuilt);
  if (!host) throw new Error(`NDK LLVM toolchain not found under ${prebuilt}.`);
  return join(host, 'bin');
}

function resolveJdkHome() {
  const candidates = [
    process.env.JAVA_HOME,
    '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    '/usr/lib/jvm/java-17-openjdk-amd64',
    '/usr/lib/jvm/java-21-openjdk-amd64',
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(join(c, 'bin/javac'))) return c;
  }
  throw new Error('JDK (javac) not found. Set JAVA_HOME.');
}

function buildManifest(flavor, packageId) {
  const flavorPath = join(
    REPO_ROOT,
    'packages/platform-native/hosts/android/xr-flavors',
    flavor,
    'AndroidManifest.xml',
  );
  if (!existsSync(flavorPath)) {
    throw new Error(`Unknown XR flavor '${flavor}': missing ${flavorPath}`);
  }
  const raw = readFileSync(flavorPath, 'utf8');
  return raw
    .replace(
      '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android"\n    package="${packageId}"\n    android:versionCode="2"\n    android:versionName="0.2.0-xr">\n    <uses-sdk android:minSdkVersion="29" android:targetSdkVersion="34" />`,
    )
    .replace('android:allowBackup="false">', 'android:allowBackup="false"\n        android:extractNativeLibs="true">')
    .replaceAll('com.forgeax.nativehost.ForgeaxXrActivity', 'com.forgeax.nativehost.ForgeaxXrSmokeActivity');
}

const SMOKE_ACTIVITY_JAVA = `package com.forgeax.nativehost;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;

public class ForgeaxXrSmokeActivity extends Activity {
    private static final String TAG = "ForgeaxXR";

    static {
        Log.i(TAG, "Loading libopenxr_loader.so and libforgeax_native_runtime.so");
        System.loadLibrary("openxr_loader");
        System.loadLibrary("forgeax_native_runtime");
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String scene = getIntent() != null ? getIntent().getStringExtra("forgeax_scene") : null;
        if (scene == null || scene.isEmpty()) {
            scene = "smoke";
        }
        Log.i(TAG, "ForgeaxXrSmokeActivity.onCreate -> starting OpenXR 1.1 runtime (scene=" + scene + ")");
        nativeStartOpenXrScene(scene);
    }

    @Override
    protected void onResume() {
        super.onResume();
        nativeOnXrLifecycle(true);
    }

    @Override
    protected void onPause() {
        nativeOnXrLifecycle(false);
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        nativeStopOpenXrSmoke();
        super.onDestroy();
    }

    private native void nativeStartOpenXrSmoke();
    private native void nativeStartOpenXrScene(String sceneMode);
    private native void nativeOnXrLifecycle(boolean resumed);
    private native void nativeStopOpenXrSmoke();
}
`;

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sdk = resolveAndroidSdk();
  const buildTools = latestSubdir(join(sdk, 'build-tools'));
  const platformDir = latestSubdir(join(sdk, 'platforms'), 'android-');
  const ndkBin = resolveNdkBin(sdk);
  const jdk = resolveJdkHome();
  if (!buildTools || !platformDir) {
    throw new Error('Android SDK missing build-tools or platforms/android-*.');
  }
  const androidJar = join(platformDir, 'android.jar');
  mkdirSync(opts.workDir, { recursive: true });
  mkdirSync(dirname(opts.out), { recursive: true });

  // 1) Ensure official Khronos openxr_loader_for_android AAR is cached in workDir
  const aarPath = join(opts.workDir, `openxr_loader_for_android-${OPENXR_LOADER_VERSION}.aar`);
  const aarDir = join(opts.workDir, 'openxr-aar');
  const loaderSo = join(aarDir, 'jni/arm64-v8a/libopenxr_loader.so');
  if (!existsSync(loaderSo)) {
    mkdirSync(aarDir, { recursive: true });
    if (!existsSync(aarPath)) {
      run('curl', ['-fsSL', OPENXR_AAR_URL, '-o', aarPath]);
    }
    run('unzip', ['-q', '-o', aarPath, '-d', aarDir]);
  }

  // 2) Cross-compile libforgeax_native_runtime.so for aarch64-linux-android
  run(process.execPath, [join(REPO_ROOT, 'packages/physics-rapier3d/scripts/prepare-rapier-source.mjs')]);
  const cargoTargetDir = process.env.CARGO_TARGET_DIR || join(REPO_ROOT, '.cargo-target');
  const clang = join(ndkBin, 'aarch64-linux-android30-clang');
  const cargoArgs = [
    'build',
    '--manifest-path',
    join(REPO_ROOT, 'packages/native-runtime/rust/Cargo.toml'),
    '--target',
    'aarch64-linux-android',
    '--no-default-features',
    '--features',
    'io,openxr-vulkan',
  ];
  if (opts.release) cargoArgs.push('--release');
  run('cargo', cargoArgs, {
    env: {
      ...process.env,
      CARGO_TARGET_DIR: cargoTargetDir,
      CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER: clang,
      CC_aarch64_linux_android: clang,
      AR_aarch64_linux_android: join(ndkBin, 'llvm-ar'),
    },
  });
  const profileDir = opts.release ? 'release' : 'debug';
  const runtimeSo = join(cargoTargetDir, 'aarch64-linux-android', profileDir, 'libforgeax_native_runtime.so');

  // 3) Compile Activity Java -> DEX & prepare debug keystore
  const javaDir = join(opts.workDir, 'src/com/forgeax/nativehost');
  const classesDir = join(opts.workDir, 'classes');
  const dexDir = join(opts.workDir, 'dex');
  mkdirSync(javaDir, { recursive: true });
  mkdirSync(classesDir, { recursive: true });
  mkdirSync(dexDir, { recursive: true });
  const javaFile = join(javaDir, 'ForgeaxXrSmokeActivity.java');
  writeFileSync(javaFile, SMOKE_ACTIVITY_JAVA, 'utf8');

  const javaEnv = { ...process.env, JAVA_HOME: jdk, PATH: `${join(jdk, 'bin')}:${process.env.PATH ?? ''}` };
  run(join(jdk, 'bin/javac'), ['--release', '11', '-classpath', androidJar, '-d', classesDir, javaFile], {
    env: javaEnv,
  });
  run(
    join(buildTools, 'd8'),
    ['--min-api', '29', '--lib', androidJar, '--output', dexDir, join(classesDir, 'com/forgeax/nativehost/ForgeaxXrSmokeActivity.class')],
    { env: javaEnv },
  );

  const keystore = join(opts.workDir, 'debug.keystore');
  if (!existsSync(keystore)) {
    run(
      join(jdk, 'bin/keytool'),
      [
        '-genkeypair',
        '-keystore',
        keystore,
        '-storepass',
        'android',
        '-alias',
        'androiddebugkey',
        '-keypass',
        'android',
        '-keyalg',
        'RSA',
        '-keysize',
        '2048',
        '-validity',
        '10000',
        '-dname',
        'CN=ForgeAX Debug,O=ForgeAX,C=US',
      ],
      { env: javaEnv },
    );
  }

  // 4) Link manifest, stage native libs (strip debug symbols in copy), zipalign & sign APK
  const manifestOut = join(opts.workDir, 'AndroidManifest.xml');
  writeFileSync(manifestOut, buildManifest(opts.flavor, opts.packageId), 'utf8');

  const stageDir = join(opts.workDir, 'apk-stage');
  const unalignedApk = join(opts.workDir, 'unaligned.apk');
  const alignedApk = join(opts.workDir, 'aligned.apk');
  rmSync(stageDir, { recursive: true, force: true });
  rmSync(unalignedApk, { force: true });
  rmSync(alignedApk, { force: true });

  run(join(buildTools, 'aapt2'), [
    'link',
    '-o',
    unalignedApk,
    '-I',
    androidJar,
    '--manifest',
    manifestOut,
    '--min-sdk-version',
    '29',
    '--target-sdk-version',
    '34',
  ]);

  const libDir = join(stageDir, 'lib/arm64-v8a');
  mkdirSync(libDir, { recursive: true });
  copyFileSync(join(dexDir, 'classes.dex'), join(stageDir, 'classes.dex'));
  copyFileSync(loaderSo, join(libDir, 'libopenxr_loader.so'));
  const stagedRuntimeSo = join(libDir, 'libforgeax_native_runtime.so');
  copyFileSync(runtimeSo, stagedRuntimeSo);
  run(join(ndkBin, 'llvm-strip'), ['--strip-debug', stagedRuntimeSo]);

  run('zip', ['-q', '-r', unalignedApk, 'classes.dex', 'lib/arm64-v8a/'], { cwd: stageDir });
  run(join(buildTools, 'zipalign'), ['-f', '-p', '4', unalignedApk, alignedApk]);
  run(
    join(buildTools, 'apksigner'),
    [
      'sign',
      '--ks',
      keystore,
      '--ks-pass',
      'pass:android',
      '--key-pass',
      'pass:android',
      '--ks-key-alias',
      'androiddebugkey',
      '--out',
      opts.out,
      alignedApk,
    ],
    { env: javaEnv },
  );
  run(join(buildTools, 'apksigner'), ['verify', opts.out], { env: javaEnv });
  console.log(`\n[ok] Signed OpenXR Android APK (${opts.flavor}): ${opts.out}`);

  if (opts.device) {
    run('adb', ['-s', opts.device, 'install', '-r', opts.out]);
    if (opts.launch) {
      run('adb', ['-s', opts.device, 'shell', 'am', 'start', '-n', `${opts.packageId}/com.forgeax.nativehost.ForgeaxXrSmokeActivity`]);
    }
  }
}

main();
