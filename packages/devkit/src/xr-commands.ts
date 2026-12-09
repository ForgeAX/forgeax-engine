import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandResult } from './types.js';
import { completeCommand, failCommand } from './types.js';

export type XrAndroidFlavor = 'openxr-generic' | 'openxr-pico';
export type XrSceneMode = 'smoke' | 'kernel';

export interface XrAdbDeviceInfo {
  readonly serial: string;
  readonly kind: 'emulator' | 'hardware';
  readonly model?: string;
  readonly device?: string;
}

export interface XrDoctorReport {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly androidSdkDir: string | null;
  readonly androidNdkDir: string | null;
  readonly jdkHome: string | null;
  readonly adbAvailable: boolean;
  readonly rustAndroidTargetInstalled: boolean;
  readonly availableFlavors: readonly string[];
  readonly apkBuilderScript: string | null;
  readonly deviceVerifierScript: string | null;
  readonly onlineAdbDevices: readonly XrAdbDeviceInfo[];
}

export interface XrBuildApkOptions {
  readonly root?: string;
  readonly flavor?: XrAndroidFlavor;
  readonly out?: string;
  readonly workDir?: string;
  readonly release?: boolean;
  readonly device?: string;
  readonly launch?: boolean;
  readonly packageId?: string;
}

export interface XrBuildApkReceipt {
  readonly flavor: XrAndroidFlavor;
  readonly apkPath: string;
  readonly release: boolean;
  readonly installedDevice: string | null;
  readonly launched: boolean;
}

export interface XrVerifyDeviceOptions {
  readonly root?: string;
  readonly device?: string;
  readonly autoEmulator?: boolean;
  readonly apk?: string;
  readonly build?: boolean;
  readonly flavor?: XrAndroidFlavor;
  readonly tier?: 'auto' | 'tier2' | 'tier3';
  readonly scene?: XrSceneMode;
  readonly passthrough?: boolean;
  readonly duration?: number;
  readonly minFrames?: number;
  readonly outDir?: string;
  readonly keepRunning?: boolean;
}

export interface XrVerifyDeviceReceipt {
  readonly passed: boolean;
  readonly reportJsonPath: string;
  readonly reportHtmlPath: string;
  readonly tier: string;
  readonly summary: Record<string, unknown>;
  readonly gates: readonly Record<string, unknown>[];
}

async function isDir(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

function latestSubdir(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const entries = readdirSync(dir)
    .filter((name) => !name.startsWith('.'))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const last = entries.at(-1);
  return last ? join(dir, last) : null;
}

function safeExecText(cmd: string, args: readonly string[]): string | null {
  try {
    return execFileSync(cmd, [...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    });
  } catch {
    return null;
  }
}

function parseAdbDevicesOutput(raw: string): readonly XrAdbDeviceInfo[] {
  const devices: XrAdbDeviceInfo[] = [];
  for (const line of raw.split('\n').slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || state !== 'device') continue;
    let model: string | undefined;
    let device: string | undefined;
    for (const token of parts.slice(2)) {
      if (token.startsWith('model:')) model = token.slice('model:'.length);
      else if (token.startsWith('device:')) device = token.slice('device:'.length);
    }
    devices.push({
      serial,
      kind: serial.startsWith('emulator-') ? 'emulator' : 'hardware',
      ...(model === undefined ? {} : { model }),
      ...(device === undefined ? {} : { device }),
    });
  }
  return devices;
}

function candidateNativeRuntimeDirs(projectRoot: string): readonly string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    resolve(projectRoot, 'packages', 'native-runtime'),
    resolve(here, '..', '..', 'native-runtime'),
    resolve(here, '..', '..', '..', 'native-runtime'),
  ];
}

function candidateFlavorDirs(projectRoot: string): readonly string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    resolve(projectRoot, 'packages', 'platform-native', 'hosts', 'android', 'xr-flavors'),
    resolve(here, '..', '..', 'platform-native', 'hosts', 'android', 'xr-flavors'),
    resolve(here, '..', '..', '..', 'platform-native', 'hosts', 'android', 'xr-flavors'),
  ];
}

async function resolveScriptPath(projectRoot: string, scriptName: string): Promise<string | null> {
  for (const base of candidateNativeRuntimeDirs(projectRoot)) {
    const cand = join(base, 'scripts', scriptName);
    if (await isFile(cand)) return cand;
  }
  return null;
}

/**
 * Inspects local OpenXR 1.1 Android build & device-verification prerequisites
 * (SDK/NDK/JDK, Rust aarch64-linux-android target, XR flavor manifests, scripts,
 * and online ADB emulators/headsets) without mutating disk or touching devices.
 */
export async function inspectXrToolchainDoctor(
  projectRoot = process.cwd(),
): Promise<CommandResult<XrDoctorReport>> {
  const home = homedir();
  const sdkCandidates = [
    process.env.ANDROID_SDK_ROOT,
    process.env.ANDROID_HOME,
    join(home, 'Library', 'Android', 'sdk'),
    join(home, 'Android', 'Sdk'),
  ].filter((p): p is string => Boolean(p));
  let androidSdkDir: string | null = null;
  for (const cand of sdkCandidates) {
    if (await isDir(cand)) {
      androidSdkDir = cand;
      break;
    }
  }

  const androidNdkDir =
    process.env.ANDROID_NDK_HOME && (await isDir(process.env.ANDROID_NDK_HOME))
      ? process.env.ANDROID_NDK_HOME
      : androidSdkDir
        ? latestSubdir(join(androidSdkDir, 'ndk'))
        : null;

  const jdkCandidates = [
    process.env.JAVA_HOME,
    '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    '/usr/lib/jvm/java-17-openjdk-amd64',
    '/usr/lib/jvm/java-21-openjdk-amd64',
  ].filter((p): p is string => Boolean(p));
  let jdkHome: string | null = null;
  for (const cand of jdkCandidates) {
    if (await isFile(join(cand, 'bin', 'javac'))) {
      jdkHome = cand;
      break;
    }
  }

  const adbRaw = safeExecText('adb', ['devices', '-l']);
  const adbAvailable = adbRaw !== null;
  const onlineAdbDevices = adbRaw === null ? [] : parseAdbDevicesOutput(adbRaw);

  const rustTargets = safeExecText('rustup', ['target', 'list', '--installed']);
  const rustAndroidTargetInstalled = Boolean(
    rustTargets?.split('\n').some((t) => t.trim() === 'aarch64-linux-android'),
  );

  const availableFlavors: string[] = [];
  for (const dir of candidateFlavorDirs(projectRoot)) {
    if (!(await isDir(dir))) continue;
    for (const entry of readdirSync(dir)) {
      if (existsSync(join(dir, entry, 'AndroidManifest.xml'))) {
        availableFlavors.push(entry);
      }
    }
    if (availableFlavors.length > 0) break;
  }
  availableFlavors.sort();

  const apkBuilderScript = await resolveScriptPath(projectRoot, 'build-openxr-android-apk.mjs');
  const deviceVerifierScript = await resolveScriptPath(projectRoot, 'verify-openxr-device.mjs');

  return completeCommand({
    platform: process.platform,
    arch: process.arch,
    androidSdkDir,
    androidNdkDir,
    jdkHome,
    adbAvailable,
    rustAndroidTargetInstalled,
    availableFlavors,
    apkBuilderScript,
    deviceVerifierScript,
    onlineAdbDevices,
  });
}

/**
 * Builds a signed vendor-neutral OpenXR 1.1 Android ARM64 APK via
 * `packages/native-runtime/scripts/build-openxr-android-apk.mjs`.
 */
export async function buildXrAndroidApk(
  options: XrBuildApkOptions = {},
): Promise<CommandResult<XrBuildApkReceipt>> {
  const root = options.root ?? process.cwd();
  const flavor = options.flavor ?? 'openxr-generic';
  if (flavor !== 'openxr-generic' && flavor !== 'openxr-pico') {
    return failCommand(
      'xr-flavor-invalid',
      'flavor to be openxr-generic or openxr-pico',
      'Pass --flavor openxr-generic or --flavor openxr-pico.',
      { flavor },
    );
  }
  const script = await resolveScriptPath(root, 'build-openxr-android-apk.mjs');
  if (!script) {
    return failCommand(
      'xr-script-missing',
      'packages/native-runtime/scripts/build-openxr-android-apk.mjs to exist',
      'Run from a ForgeAX engine checkout containing packages/native-runtime/scripts.',
      { root },
    );
  }
  const outPath = resolve(
    root,
    options.out ?? join(tmpdir(), `forgeax-openxr-${flavor}-signed.apk`),
  );
  const args = [script, '--flavor', flavor, '--out', outPath];
  if (options.workDir) args.push('--work-dir', resolve(root, options.workDir));
  if (options.release) args.push('--release');
  if (options.device) args.push('--device', options.device);
  if (options.launch) args.push('--launch');
  if (options.packageId) args.push('--package', options.packageId);

  try {
    execFileSync(process.execPath, args, { stdio: 'inherit' });
  } catch (err) {
    return failCommand(
      'xr-apk-build-failed',
      'OpenXR Android ARM64 APK build to succeed',
      'Run `forgeax xr doctor` to inspect Android SDK/NDK/JDK and rustup aarch64-linux-android target.',
      { message: err instanceof Error ? err.message : String(err) },
    );
  }

  return completeCommand({
    flavor,
    apkPath: outPath,
    release: Boolean(options.release),
    installedDevice: options.device ?? null,
    launched: Boolean(options.device && options.launch),
  });
}

function buildVerifyCliArgs(
  script: string,
  outDir: string,
  root: string,
  options: XrVerifyDeviceOptions,
): string[] {
  const args = [script, '--out-dir', outDir];
  const valueFlags: readonly (readonly [string, string | undefined])[] = [
    ['--device', options.device],
    ['--apk', options.apk ? resolve(root, options.apk) : undefined],
    ['--flavor', options.flavor],
    ['--tier', options.tier],
    ['--scene', options.scene],
    ['--duration', options.duration !== undefined ? String(options.duration) : undefined],
    ['--min-frames', options.minFrames !== undefined ? String(options.minFrames) : undefined],
  ];
  for (const [flag, value] of valueFlags) {
    if (value) args.push(flag, value);
  }
  const boolFlags: readonly (readonly [string, boolean | undefined])[] = [
    ['--auto-emulator', options.autoEmulator],
    ['--build', options.build],
    ['--passthrough', options.passthrough],
    ['--keep-running', options.keepRunning],
  ];
  for (const [flag, enabled] of boolFlags) {
    if (enabled) args.push(flag);
  }
  return args;
}

/**
 * Runs automated Tier 2 (Emulator) or Tier 3 (Retail Headset) OpenXR verification
 * via `packages/native-runtime/scripts/verify-openxr-device.mjs`.
 *
 * Requires explicit `device` or `autoEmulator: true` so unrelated attached USB
 * phones are never touched.
 */
export async function verifyXrDevice(
  options: XrVerifyDeviceOptions = {},
): Promise<CommandResult<XrVerifyDeviceReceipt>> {
  const root = options.root ?? process.cwd();
  if (!options.device && !options.autoEmulator) {
    return failCommand(
      'xr-device-target-required',
      'explicit --device <adb-serial> or --auto-emulator',
      'Run `forgeax xr doctor` to list online devices, then pass --device <serial> or --auto-emulator.',
      {},
    );
  }
  const script = await resolveScriptPath(root, 'verify-openxr-device.mjs');
  if (!script) {
    return failCommand(
      'xr-script-missing',
      'packages/native-runtime/scripts/verify-openxr-device.mjs to exist',
      'Run from a ForgeAX engine checkout containing packages/native-runtime/scripts.',
      { root },
    );
  }
  const outDir = resolve(root, options.outDir ?? join(tmpdir(), `forgeax-xr-verify-${Date.now()}`));
  const args = buildVerifyCliArgs(script, outDir, root, options);

  let exitOk = true;
  try {
    execFileSync(process.execPath, args, { stdio: 'inherit' });
  } catch {
    exitOk = false;
  }

  const reportJsonPath = join(outDir, 'report.json');
  const reportHtmlPath = join(outDir, 'report.html');
  if (!existsSync(reportJsonPath)) {
    return failCommand(
      'xr-verify-failed',
      `verification report at ${reportJsonPath}`,
      'Check device connectivity, APK installation, and logcat output in outDir.',
      { outDir },
    );
  }

  const parsed = JSON.parse(readFileSync(reportJsonPath, 'utf8')) as {
    readonly passed?: boolean;
    readonly tier?: string;
    readonly summary?: Record<string, unknown>;
    readonly gates?: readonly Record<string, unknown>[];
  };
  const receipt: XrVerifyDeviceReceipt = {
    passed: Boolean(parsed.passed) && exitOk,
    reportJsonPath,
    reportHtmlPath,
    tier: parsed.tier ?? 'unknown',
    summary: parsed.summary ?? {},
    gates: parsed.gates ?? [],
  };
  if (!receipt.passed) {
    return failCommand(
      'xr-verify-gates-failed',
      'all OpenXR device verification gates to pass',
      `Inspect ${reportHtmlPath} and ${reportJsonPath} for failing gates.`,
      { ...receipt },
    );
  }
  return completeCommand(receipt);
}
