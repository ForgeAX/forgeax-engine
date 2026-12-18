import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_USB_LOCK_BIN = join(homedir(), '.local/bin/usb-device-lock');
export const DEFAULT_OWNER = 'mobile-p1-m1';

/**
 * Devices strictly reserved for other mainlines that Phase-1 mobile-lab MUST NEVER touch.
 */
export const EXCLUDED_SERIALS = Object.freeze(new Set(['3B15CQ00DAX00000']));
export const EXCLUDED_ALIASES = Object.freeze(new Set(['android-plg110']));

/**
 * Canonical Phase-1 4-device matrix slots (ForgeAX-mobile-phase-1).
 */
export const PHASE1_DEVICE_CATALOG = Object.freeze([
  Object.freeze({
    alias: 'snapdragon-4-gen-2',
    poolAlias: 'android-redmi-12',
    altPoolAliases: Object.freeze(['android-android']),
    modelHints: Object.freeze(['23077RABDC', 'river', 'SM4450']),
    serial: 'c6d36e33fa4e',
    platform: 'android',
    chipFamily: 'Snapdragon 4 Gen 2 (SM4450)',
    expectedModel: 'Redmi 12 5G (23077RABDC)',
  }),
  Object.freeze({
    alias: 'dimensity-8100',
    poolAlias: 'android-pgz110',
    serial: 'T4RGOZPBROONCQ8T',
    platform: 'android',
    chipFamily: 'Dimensity 8100 (MT6895)',
    expectedModel: 'PGZ110',
  }),
  Object.freeze({
    alias: 'kirin-9000',
    poolAlias: 'android-oce-an10',
    serial: ['XWN0221', '722003940'].join(''),
    platform: 'android',
    chipFamily: 'Kirin 9000E',
    expectedModel: 'OCE-AN10',
  }),
  Object.freeze({
    alias: 'iphone-13-pro',
    poolAlias: 'ios-iphone-13-pro',
    serial: 'BF4DA323-C22F-502D-B23D-15643B76E537',
    platform: 'ios',
    chipFamily: 'Apple A15 Bionic',
    expectedModel: 'iPhone 13 Pro',
  }),
]);

export class ExcludedDeviceError extends Error {
  constructor(identifier) {
    super(`Device '${identifier}' is strictly excluded from mobile-lab Phase 1.`);
    this.name = 'ExcludedDeviceError';
    this.code = 'MOBILE_LAB_DEVICE_EXCLUDED';
  }
}

export function assertAuthorizedTarget(serialOrAlias) {
  const key = String(serialOrAlias ?? '').trim();
  if (!key) {
    throw new Error('Device serial or alias must be non-empty.');
  }
  if (EXCLUDED_SERIALS.has(key) || EXCLUDED_ALIASES.has(key)) {
    throw new ExcludedDeviceError(key);
  }
}

function matchesCatalogEntry(entry, key) {
  if (entry.alias === key || entry.poolAlias === key || entry.serial === key) return true;
  if (entry.altPoolAliases?.includes(key)) return true;
  return Boolean(entry.modelHints?.includes(key));
}

export function resolveCatalogDevice(selector, catalog = PHASE1_DEVICE_CATALOG) {
  const key = String(selector ?? '').trim();
  assertAuthorizedTarget(key);
  return catalog.find((entry) => matchesCatalogEntry(entry, key)) ?? null;
}

export function readUsbPoolStatus({ lockBin = DEFAULT_USB_LOCK_BIN, skipIos = false } = {}) {
  if (!existsSync(lockBin)) {
    throw new Error(`usb-device-lock binary not found at ${lockBin}`);
  }
  const args = ['status', '--json'];
  if (skipIos) args.push('--no-ios');
  const raw = execFileSync(lockBin, args, {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(raw);
}

export function resolvePhase1DeviceStates({
  poolStatus = null,
  lockBin = DEFAULT_USB_LOCK_BIN,
  catalog = PHASE1_DEVICE_CATALOG,
} = {}) {
  const status = poolStatus ?? readUsbPoolStatus({ lockBin });
  const liveBySerial = new Map();
  const liveByAlias = new Map();
  for (const dev of status.devices ?? []) {
    if (EXCLUDED_SERIALS.has(dev.serial) || EXCLUDED_ALIASES.has(dev.alias)) {
      continue;
    }
    liveBySerial.set(dev.serial, dev);
    if (dev.alias) liveByAlias.set(dev.alias, dev);
  }

  const findLiveForSlot = (slot) => {
    if (slot.serial && liveBySerial.has(slot.serial)) return liveBySerial.get(slot.serial);
    if (slot.poolAlias && liveByAlias.has(slot.poolAlias)) return liveByAlias.get(slot.poolAlias);
    for (const alt of slot.altPoolAliases ?? []) {
      const cand = liveByAlias.get(alt);
      if (cand && (!slot.modelHints || slot.modelHints.includes(cand.model))) return cand;
    }
    return null;
  };

  return catalog.map((slot) => {
    const live = findLiveForSlot(slot);
    const online = Boolean(live?.online);
    const busy = Boolean(live?.lease);
    return {
      alias: slot.alias,
      poolAlias: live?.alias ?? slot.poolAlias,
      serial: live?.serial ?? slot.serial,
      udid: live?.udid ?? null,
      platform: slot.platform,
      chipFamily: slot.chipFamily,
      expectedModel: slot.expectedModel,
      detectedModel: live?.model ?? null,
      online,
      busy,
      lease: live?.lease ?? null,
      queueLength: Array.isArray(live?.queue) ? live.queue.length : 0,
      availability:
        !live && !slot.serial ? 'not-connected' : !online ? 'offline' : busy ? 'busy' : 'ready',
    };
  });
}

/**
 * Executes a command strictly inside `usb-device-lock run --serial <exact_serial>`.
 */
export async function runWithDeviceLock({
  serial,
  owner = DEFAULT_OWNER,
  task,
  ttlSec = 300,
  timeoutSec = 600,
  command,
  args = [],
  lockBin = DEFAULT_USB_LOCK_BIN,
  env = {},
  maxBuffer = 32 * 1024 * 1024,
}) {
  assertAuthorizedTarget(serial);
  const catalogMatch = PHASE1_DEVICE_CATALOG.find((d) => d.serial === serial);
  if (!catalogMatch) {
    throw new ExcludedDeviceError(serial);
  }
  const lockArgs = [
    'run',
    '--serial',
    serial,
    '--owner',
    owner,
    '--task',
    task || 'mobile-lab-op',
    '--ttl',
    String(ttlSec),
    '--timeout',
    String(timeoutSec),
    '--',
    command,
    ...args,
  ];
  const { stdout, stderr } = await execFileAsync(lockBin, lockArgs, {
    encoding: 'utf8',
    maxBuffer,
    env: { ...process.env, ...env },
  });
  return { stdout, stderr };
}

function parseVersionFromDumpsys(output) {
  const match = /versionName=([^\s]+)/.exec(output);
  return match?.[1] ?? null;
}

function parseKeyValueOutput(stdout) {
  const kv = {};
  for (const line of stdout.split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) kv[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return kv;
}

function parseAndroidScreenInfo(kv) {
  const sizeMatch = /(\d+)x(\d+)/.exec(kv.WM_SIZE ?? '');
  if (!sizeMatch) return null;
  const densityMatch = /(\d+)/.exec(kv.WM_DENSITY ?? '');
  return {
    physicalWidth: Number.parseInt(sizeMatch[1], 10),
    physicalHeight: Number.parseInt(sizeMatch[2], 10),
    densityDpi: densityMatch ? Number.parseInt(densityMatch[1], 10) : null,
  };
}

function formatAndroidOsSummary(kv) {
  const rel = kv.RELEASE || '?';
  const sdk = kv.SDK || '?';
  if (kv.HARMONY) return `HarmonyOS ${kv.HARMONY} (Android ${rel} / SDK ${sdk})`;
  if (kv.MI_OS) return `Xiaomi HyperOS ${kv.MI_OS} (Android ${rel} / SDK ${sdk})`;
  return `Android ${rel} (SDK ${sdk})`;
}

async function probeAndroidDeviceFacts(deviceState, { owner, lockBin }) {
  const script = [
    'echo "MODEL=$(adb -s "$ADB_SERIAL" shell getprop ro.product.model | tr -d "\\r")"',
    'echo "BRAND=$(adb -s "$ADB_SERIAL" shell getprop ro.product.brand | tr -d "\\r")"',
    'echo "PRODUCT=$(adb -s "$ADB_SERIAL" shell getprop ro.product.device | tr -d "\\r")"',
    'echo "SOC_MODEL=$(adb -s "$ADB_SERIAL" shell getprop ro.soc.model | tr -d "\\r")"',
    'echo "SOC=$(adb -s "$ADB_SERIAL" shell getprop ro.board.platform | tr -d "\\r")"',
    'echo "HARDWARE=$(adb -s "$ADB_SERIAL" shell getprop ro.hardware | tr -d "\\r")"',
    'echo "RELEASE=$(adb -s "$ADB_SERIAL" shell getprop ro.build.version.release | tr -d "\\r")"',
    'echo "SDK=$(adb -s "$ADB_SERIAL" shell getprop ro.build.version.sdk | tr -d "\\r")"',
    'echo "HARMONY=$(adb -s "$ADB_SERIAL" shell getprop hw_sc.build.platform.version | tr -d "\\r")"',
    'echo "MI_OS=$(adb -s "$ADB_SERIAL" shell getprop ro.mi.os.version.name | tr -d "\\r")"',
    'echo "BUILD_ID=$(adb -s "$ADB_SERIAL" shell getprop ro.build.display.id | tr -d "\\r")"',
    'echo "WM_SIZE=$(adb -s "$ADB_SERIAL" shell wm size | tr -d "\\r" | tail -n 1)"',
    'echo "WM_DENSITY=$(adb -s "$ADB_SERIAL" shell wm density | tr -d "\\r" | tail -n 1)"',
    'CHROME_DUMP=$(adb -s "$ADB_SERIAL" shell dumpsys package com.android.chrome 2>/dev/null | tr -d "\\r" || true)',
    'if echo "$CHROME_DUMP" | grep -q "versionName="; then echo "CHROME_VER=$(echo "$CHROME_DUMP" | grep -m1 "versionName=" | sed "s/.*versionName=//;s/ .*//")"; else echo "CHROME_VER="; fi',
    'GWEBVIEW_DUMP=$(adb -s "$ADB_SERIAL" shell dumpsys package com.google.android.webview 2>/dev/null | tr -d "\\r" || true)',
    'AWEBVIEW_DUMP=$(adb -s "$ADB_SERIAL" shell dumpsys package com.android.webview 2>/dev/null | tr -d "\\r" || true)',
    'HWEBVIEW_DUMP=$(adb -s "$ADB_SERIAL" shell dumpsys package com.huawei.webview 2>/dev/null | tr -d "\\r" || true)',
    'if echo "$HWEBVIEW_DUMP" | grep -q "versionName="; then echo "WEBVIEW_PKG=com.huawei.webview"; echo "WEBVIEW_VER=$(echo "$HWEBVIEW_DUMP" | grep -m1 "versionName=" | sed "s/.*versionName=//;s/ .*//")"; elif echo "$GWEBVIEW_DUMP" | grep -q "versionName="; then echo "WEBVIEW_PKG=com.google.android.webview"; echo "WEBVIEW_VER=$(echo "$GWEBVIEW_DUMP" | grep -m1 "versionName=" | sed "s/.*versionName=//;s/ .*//")"; elif echo "$AWEBVIEW_DUMP" | grep -q "versionName="; then echo "WEBVIEW_PKG=com.android.webview"; echo "WEBVIEW_VER=$(echo "$AWEBVIEW_DUMP" | grep -m1 "versionName=" | sed "s/.*versionName=//;s/ .*//")"; else echo "WEBVIEW_PKG="; echo "WEBVIEW_VER="; fi',
  ].join('\n');

  const { stdout } = await runWithDeviceLock({
    serial: deviceState.serial,
    owner,
    task: `probe-${deviceState.alias}`,
    ttlSec: 60,
    timeoutSec: 120,
    lockBin,
    command: 'bash',
    args: ['-c', script],
  });
  const kv = parseKeyValueOutput(stdout);
  const chromeVer = kv.CHROME_VER || null;
  const webviewVer = kv.WEBVIEW_VER || null;
  return {
    alias: deviceState.alias,
    poolAlias: deviceState.poolAlias,
    serial: deviceState.serial,
    platform: 'android',
    probed: true,
    probedAt: new Date().toISOString(),
    model: kv.MODEL || deviceState.detectedModel,
    product: kv.PRODUCT || null,
    brand: kv.BRAND || null,
    soc: kv.SOC_MODEL || kv.SOC || kv.HARDWARE || null,
    boardPlatform: kv.SOC || null,
    androidRelease: kv.RELEASE || null,
    sdkInt: kv.SDK ? Number.parseInt(kv.SDK, 10) : null,
    harmonyVersion: kv.HARMONY || null,
    hyperOsVersion: kv.MI_OS || null,
    osSummary: formatAndroidOsSummary(kv),
    buildDisplayId: kv.BUILD_ID || null,
    screen: parseAndroidScreenInfo(kv),
    hosts: {
      browser: {
        browserKind: 'chrome',
        packageName: 'com.android.chrome',
        installed: Boolean(chromeVer),
        version: chromeVer,
      },
      chrome: {
        packageName: 'com.android.chrome',
        installed: Boolean(chromeVer),
        version: chromeVer,
      },
      webview: {
        packageName: kv.WEBVIEW_PKG || null,
        installed: Boolean(webviewVer),
        version: webviewVer,
      },
    },
    _parseHelperRef: parseVersionFromDumpsys.name,
  };
}

async function probeIosDeviceFacts(deviceState, { owner, lockBin }) {
  const script = [
    'DETAILS=$(xcrun devicectl device info details --device "$IOS_DEVICE_ID" 2>&1 || true)',
    'APPS=$(xcrun devicectl device info apps --include-all-apps --device "$IOS_DEVICE_ID" 2>&1 || true)',
    'echo "===DETAILS==="',
    'echo "$DETAILS"',
    'echo "===APPS==="',
    'echo "$APPS" | grep -iE "chrome|safari|forgeax|tauri" || true',
  ].join('\n');
  const { stdout } = await runWithDeviceLock({
    serial: deviceState.serial,
    owner,
    task: `probe-${deviceState.alias}`,
    ttlSec: 60,
    timeoutSec: 120,
    lockBin,
    command: 'bash',
    args: ['-c', script],
  });
  const pick = (re) => re.exec(stdout)?.[1]?.trim() ?? null;
  const marketingName = pick(/marketingName:\s*([^\n]+)/);
  const productType = pick(/productType:\s*([^\n]+)/);
  const osVersion = pick(/osVersionNumber:\s*([^\n]+)/);
  const osBuild = pick(/osBuildUpdate:\s*([^\n]+)/);
  const appsSection = stdout.split('===APPS===')[1] ?? '';
  const safariLine = /com\.apple\.mobilesafari\s+([^\s]+)/i.exec(appsSection);
  const chromeLine = /com\.google\.chrome\.ios\s+([^\s]+)/i.exec(appsSection);
  const safariVer = safariLine?.[1] ?? osVersion;
  return {
    alias: deviceState.alias,
    poolAlias: deviceState.poolAlias,
    serial: deviceState.serial,
    udid: deviceState.udid,
    platform: 'ios',
    probed: true,
    probedAt: new Date().toISOString(),
    model: marketingName || deviceState.detectedModel || 'iPhone 13 Pro',
    productType,
    soc: 'Apple A15 Bionic',
    osVersion,
    osBuild,
    osSummary: `iOS ${osVersion || '?'}${osBuild ? ` (${osBuild})` : ''}`,
    hosts: {
      browser: {
        browserKind: 'safari',
        packageName: 'com.apple.mobilesafari',
        installed: Boolean(safariLine),
        version: safariVer,
      },
      safari: {
        packageName: 'com.apple.mobilesafari',
        installed: Boolean(safariLine),
        version: safariVer,
      },
      chrome: {
        packageName: 'com.google.chrome.ios',
        installed: Boolean(chromeLine),
        version: chromeLine?.[1] ?? null,
      },
      webview: { packageName: 'WKWebView', installed: true, version: osVersion },
    },
  };
}

export async function probeDeviceFacts(
  deviceState,
  { owner = DEFAULT_OWNER, lockBin = DEFAULT_USB_LOCK_BIN } = {},
) {
  if (!deviceState.serial || !deviceState.online) {
    return {
      alias: deviceState.alias,
      serial: deviceState.serial,
      platform: deviceState.platform,
      probed: false,
      reason: deviceState.availability || 'offline',
    };
  }
  assertAuthorizedTarget(deviceState.serial);
  if (deviceState.platform === 'android')
    return probeAndroidDeviceFacts(deviceState, { owner, lockBin });
  if (deviceState.platform === 'ios') return probeIosDeviceFacts(deviceState, { owner, lockBin });
  return {
    alias: deviceState.alias,
    serial: deviceState.serial,
    platform: deviceState.platform,
    probed: false,
    reason: 'unsupported-platform',
  };
}
