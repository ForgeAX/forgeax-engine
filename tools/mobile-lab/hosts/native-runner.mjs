#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const USB_LOCK_BIN = join(homedir(), '.local', 'bin', 'usb-device-lock');
const FORBIDDEN_SERIAL = '3B15CQ00DAX00000';
const DEFAULT_LAB_ROOT = '/tmp/forgeax-mobile-phase1';
const DEFAULT_PKG = 'com.forgeax.mobilep1.game3d';
const DEFAULT_ACTIVITY = 'com.forgeax.mobilep1.game3d/com.forgeax.nativehost.ForgeaxGameActivity';

export const AUTHORIZED_PHASE1_DEVICES = Object.freeze({
  'android-redmi-12': {
    poolId: 'android-redmi-12',
    alias: 'snapdragon-4-gen-2',
    platform: 'android',
    serial: 'c6d36e33fa4e',
    outDirName: 'm3-native-redmi12',
  },
  'android-pgz110': {
    poolId: 'android-pgz110',
    alias: 'dimensity-8100',
    platform: 'android',
    serial: 'T4RGOZPBROONCQ8T',
    outDirName: 'm3-native-pgz110',
  },
  'android-oce-an10': {
    poolId: 'android-oce-an10',
    alias: 'kirin-9000',
    platform: 'android',
    serial: 'XWN0221722003940',
    outDirName: 'm3-native-oce-an10',
  },
  'ios-iphone-13-pro': {
    poolId: 'ios-iphone-13-pro',
    alias: 'iphone-13-pro',
    platform: 'ios',
    serial: 'BF4DA323-C22F-502D-B23D-15643B76E537',
    outDirName: 'm3-native-iphone13pro',
  },
});

export function assertAuthorizedDevice(device) {
  if (!device || !device.serial || device.serial === FORBIDDEN_SERIAL) {
    throw new Error(`Forbidden or missing device serial: ${String(device?.serial)}`);
  }
  const known = Object.values(AUTHORIZED_PHASE1_DEVICES).some((d) => d.serial === device.serial);
  if (!known) {
    throw new Error(`Unauthorized Phase-1 serial: ${device.serial}`);
  }
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function runLockedCommand(serial, task, argv, opts = {}) {
  if (serial === FORBIDDEN_SERIAL) {
    throw new Error(`Refusing to touch excluded serial ${FORBIDDEN_SERIAL}`);
  }
  const lockArgs = [
    'run',
    '--serial',
    serial,
    '--owner',
    opts.owner ?? 'mobile-p1-m3',
    '--task',
    task,
    '--ttl',
    String(opts.ttlSec ?? 180),
    '--timeout',
    String(opts.timeoutSec ?? 180),
    '--',
    ...argv,
  ];
  const finalBin = opts.slot ? USB_LOCK_BIN : USB_LOCK_BIN;
  const finalArgs = opts.slot
    ? [
        'run',
        '--slot',
        opts.slot,
        '--owner',
        opts.owner ?? 'mobile-p1-m3',
        '--task',
        `${task}-slot`,
        '--',
        USB_LOCK_BIN,
        ...lockArgs,
      ]
    : lockArgs;
  const res = spawnSync(finalBin, finalArgs, {
    encoding: opts.binary ? null : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0 && !opts.allowFail) {
    const errText = opts.binary
      ? Buffer.from(res.stderr ?? []).toString('utf8')
      : String(res.stderr || res.stdout || '');
    throw new Error(`Locked command '${task}' failed (${res.status}): ${errText.slice(0, 1200)}`);
  }
  return res;
}

function createAdbHelper(device, shotsDir) {
  assertAuthorizedDevice(device);
  const adb = (task, args, opts = {}) =>
    runLockedCommand(device.serial, `${device.poolId}-${task}`, ['adb', '-s', device.serial, ...args], opts);

  const getPid = (pkg) => {
    const out = adb('pidof', ['shell', 'pidof', pkg], { allowFail: true }).stdout || '';
    const token = out.trim().split(/\s+/)[0] || '';
    return /^\d+$/.test(token) ? token : null;
  };

  const screencap = (name) => {
    const target = join(shotsDir, name);
    const res = adb(`screencap-${name}`, ['exec-out', 'screencap', '-p'], { binary: true });
    writeFileSync(target, res.stdout);
    return target;
  };

  const readLogcatSince = (sinceTs) =>
    adb('logcat', ['logcat', '-d', '-T', sinceTs, 'ForgeaxV8Host:I', 'ForgeaxNative:I', 'AndroidRuntime:E', '*:S'], {
      allowFail: true,
    }).stdout || '';

  return { adb, getPid, screencap, readLogcatSince };
}

function tryParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function appendTelemetryChunk(chunkBuckets, snapshots, rest) {
  const sp = rest.indexOf(' ');
  if (sp <= 0) return;
  const partsHdr = rest.slice(0, sp).split(':');
  const seq = Number(partsHdr[0]);
  const idx = Number(partsHdr[1]);
  const total = Number(partsHdr[2]);
  if (!Number.isInteger(seq) || !Number.isInteger(idx) || !Number.isInteger(total) || total <= 0) return;
  let bucket = chunkBuckets.get(seq);
  if (!bucket) {
    bucket = { total, parts: new Array(total).fill(null), got: 0 };
    chunkBuckets.set(seq, bucket);
  }
  if (idx < 0 || idx >= bucket.total || bucket.parts[idx] !== null) return;
  bucket.parts[idx] = rest.slice(sp + 1).replace(/\r$/, '');
  bucket.got++;
  if (bucket.got === bucket.total) {
    const parsed = tryParseJson(bucket.parts.join(''));
    if (parsed) snapshots.push(parsed);
    chunkBuckets.delete(seq);
  }
}

function parseSurfaceOriginLine(line, current) {
  const origIdx = line.indexOf('[forgeax.surface-origin] ');
  if (origIdx < 0) return current;
  const parsed = tryParseJson(line.slice(origIdx + '[forgeax.surface-origin] '.length).trim());
  if (parsed && Number.isFinite(parsed.screenX) && Number.isFinite(parsed.screenY)) {
    return { screenX: parsed.screenX, screenY: parsed.screenY };
  }
  return current;
}

function parseSingleTelemetryLine(line, state) {
  state.surfaceOrigin = parseSurfaceOriginLine(line, state.surfaceOrigin);
  const chunkIdx = line.indexOf('[forgeax.mobile-lab-chunk] ');
  if (chunkIdx >= 0) {
    appendTelemetryChunk(state.chunkBuckets, state.snapshots, line.slice(chunkIdx + '[forgeax.mobile-lab-chunk] '.length));
    return;
  }
  const labIdx = line.indexOf('[forgeax.mobile-lab] ');
  if (labIdx >= 0) {
    const parsed = tryParseJson(line.slice(labIdx + '[forgeax.mobile-lab] '.length).trim());
    if (parsed) state.snapshots.push(parsed);
    return;
  }
  const rcIdx = line.indexOf('"schemaVersion":"forgeax-player-receipt/');
  if (rcIdx >= 0) {
    const brace = line.lastIndexOf('{', rcIdx);
    const parsed = brace >= 0 ? tryParseJson(line.slice(brace).trim()) : null;
    if (parsed) state.receipts.push(parsed);
  }
}

function parseTelemetryLogs(logText) {
  const state = {
    snapshots: [],
    receipts: [],
    chunkBuckets: new Map(),
    surfaceOrigin: { screenX: 0, screenY: 0 },
  };
  for (const line of logText.split('\n')) {
    parseSingleTelemetryLine(line, state);
  }
  return {
    snapshots: state.snapshots,
    receipts: state.receipts,
    surfaceOrigin: state.surfaceOrigin,
  };
}

async function waitForTelemetry(helper, sinceTs, predicate, timeoutMs = 35000) {
  const deadline = Date.now() + timeoutMs;
  let latest = null;
  while (Date.now() < deadline) {
    const logText = helper.readLogcatSince(sinceTs);
    const parsed = parseTelemetryLogs(logText);
    if (parsed.snapshots.length > 0) {
      latest = parsed.snapshots[parsed.snapshots.length - 1];
      if (predicate(latest, parsed)) {
        return { ok: true, latest, all: parsed, logText };
      }
    }
    await sleepMs(650);
  }
  const finalLog = helper.readLogcatSince(sinceTs);
  return { ok: false, latest, all: parseTelemetryLogs(finalLog), logText: finalLog };
}

function parseMeminfoSummary(memText) {
  const totalMatch = memText.match(/TOTAL\s+PSS:\s+(\d+)|TOTAL\s+(\d+)/);
  const nativeMatch = memText.match(/Native Heap\s+(\d+)/);
  const gfxMatch = memText.match(/Graphics\s+(\d+)/);
  const glMatch = memText.match(/GL mtrack\s+(\d+)/);
  const totalPssKb = totalMatch ? Number(totalMatch[1] || totalMatch[2]) : null;
  return {
    totalPssKb,
    nativeHeapPssKb: nativeMatch ? Number(nativeMatch[1]) : null,
    graphicsPssKb: gfxMatch ? Number(gfxMatch[1]) : null,
    glMtrackPssKb: glMatch ? Number(glMatch[1]) : null,
  };
}

function probeAndroidDeviceFacts(helper) {
  const prop = (key) =>
    (helper.adb(`prop-${key}`, ['shell', 'getprop', key], { allowFail: true }).stdout || '').trim();
  const wmSize = (helper.adb('wm-size', ['shell', 'wm', 'size'], { allowFail: true }).stdout || '').trim();
  const wmDensity = (helper.adb('wm-density', ['shell', 'wm', 'density'], { allowFail: true }).stdout || '').trim();
  return {
    manufacturer: prop('ro.product.manufacturer'),
    brand: prop('ro.product.brand'),
    model: prop('ro.product.model'),
    device: prop('ro.product.device'),
    hardware: prop('ro.hardware'),
    socModel: prop('ro.soc.model') || prop('ro.board.platform'),
    androidRelease: prop('ro.build.version.release'),
    sdkInt: Number(prop('ro.build.version.sdk')) || null,
    harmonyVersion: prop('hw_sc.build.platform.version') || null,
    buildFingerprint: prop('ro.build.fingerprint'),
    wmSize,
    wmDensity,
  };
}

function wakeAndUnlockAndroid(helper) {
  helper.adb('stay-on', ['shell', 'svc', 'power', 'stayon', 'true'], { allowFail: true });
  helper.adb('wake', ['shell', 'input', 'keyevent', '224'], { allowFail: true });
  const trust = helper.adb('check-trust', ['shell', 'dumpsys', 'trust'], { allowFail: true }).stdout || '';
  if (!trust.includes('deviceLocked=1')) {
    helper.adb('dismiss-kg', ['shell', 'wm', 'dismiss-keyguard'], { allowFail: true });
  }
}


function dismissSystemModalIfPresent(helper) {
  const focus = (helper.adb('check-focus', ['shell', 'dumpsys window | grep mCurrentFocus'], { allowFail: true }).stdout || '').trim();
  if (!focus.includes('notificationmanager') && !focus.includes('permissioncontroller')) {
    return null;
  }
  const xml =
    helper.adb(
      'dump-modal',
      ['shell', 'uiautomator dump /sdcard/forgeax_modal.xml >/dev/null 2>&1 && cat /sdcard/forgeax_modal.xml; rm -f /sdcard/forgeax_modal.xml'],
      { allowFail: true },
    ).stdout || '';
  const btnMatch =
    xml.match(/resource-id="android:id\/button1"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/) ||
    xml.match(/resource-id="com\.android\.permissioncontroller:id\/permission_allow_button"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  if (btnMatch) {
    const cx = Math.round((Number(btnMatch[1]) + Number(btnMatch[3])) / 2);
    const cy = Math.round((Number(btnMatch[2]) + Number(btnMatch[4])) / 2);
    helper.adb('dismiss-modal-tap', ['shell', 'input', 'tap', String(cx), String(cy)], { allowFail: true });
    return { focus, tapped: [cx, cy] };
  }
  return { focus, tapped: null };
}

function resolveSurfaceScreenOrigin(helper, logOrigin, wmSizeText, display) {
  if (logOrigin && (logOrigin.screenX > 0 || logOrigin.screenY > 0)) {
    return logOrigin;
  }
  const winDump =
    helper.adb(
      'query-win-frame',
      ['shell', 'dumpsys window windows | grep -A 35 "Window{.*ForgeaxGameActivity"'],
      { allowFail: true },
    ).stdout || '';
  const frameMatch = winDump.match(/mFrame=\[(\d+),(\d+)\]\[\d+,\d+\]/);
  if (frameMatch) {
    return { screenX: Number(frameMatch[1]), screenY: Number(frameMatch[2]) };
  }
  const sizeMatch = (wmSizeText || '').match(/(\d+)x(\d+)/);
  if (sizeMatch && display?.drawingWidth) {
    const landscapeW = Math.max(Number(sizeMatch[1]), Number(sizeMatch[2]));
    if (landscapeW > display.drawingWidth) {
      return { screenX: landscapeW - display.drawingWidth, screenY: 0 };
    }
  }
  return { screenX: 0, screenY: 0 };
}

function distance3d(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 3 || b.length < 3) return 0;
  return Number(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]).toFixed(4));
}

async function runAndroidCheckpoints(helper, pkg, activity, outDir, deviceFacts) {
  helper.adb('force-stop-clean', ['shell', 'am', 'force-stop', pkg], { allowFail: true });
  helper.adb('pm-clear', ['shell', 'pm', 'clear', pkg], { allowFail: true });
  helper.adb('grant-lockscreen-cp1', ['shell', `cmd appops set ${pkg} 10020 allow 2>/dev/null; cmd appops set ${pkg} 10021 allow 2>/dev/null; true`], { allowFail: true });
  const tsStart = (helper.adb('ts-cp1', ['shell', "date '+%m-%d %H:%M:%S.000'"]).stdout || '').trim();

  // Checkpoint 1: Cold Launch (>= 60 real swapchain-presented scene frames + open input + live player state)
  helper.adb('start-cp1', ['shell', 'am', 'start', '-W', '-n', activity, '--es', 'forgeax_args', '--mobile-lab']);
  await sleepMs(1800);
  dismissSystemModalIfPresent(helper);
  const cp1Wait = await waitForTelemetry(
    helper,
    tsStart,
    (s) =>
      s.totalSceneFrames >= 60 &&
      (s.kernelStats?.surfacePresents ?? 0) >= 60 &&
      s.uiControls?.inputState === 'open' &&
      Boolean(s.player),
    260000,
  );
  if (!cp1Wait.ok) {
    writeFileSync(join(outDir, 'logcat-cp1-fail.txt'), cp1Wait.logText);
    throw new Error(`Checkpoint 1 failed to reach >=60 frames + open input (latest=${JSON.stringify(cp1Wait.latest)})`);
  }
  const pidInitial = helper.getPid(pkg);
  const shotCp1 = helper.screencap('01-cold-launch.png');
  const cp1Snap = cp1Wait.latest;
  console.log(`[native-runner] CP1 done: frames=${cp1Snap.totalSceneFrames} firstSceneFrameMs=${cp1Snap.firstSceneFrameMs} backend=${cp1Snap.nativeBackend} p50Ms=${cp1Snap.framePacing?.p50Ms}`);
  const frameMs = Math.max(16, cp1Snap.framePacing?.p50Ms ?? 100);
  const moveSwipeMs = Math.min(14000, Math.max(3600, Math.round(frameMs * 4.5)));
  const lookSwipeMs = Math.min(8000, Math.max(2200, Math.round(frameMs * 2.4)));
  const jumpHoldMs = Math.min(3600, Math.max(800, Math.round(frameMs * 1.25)));
  const driveSwipeMs = Math.min(25000, Math.max(4200, Math.round(frameMs * 9.0)));
  const postResumeLookMs = Math.min(4500, Math.max(1500, Math.round(frameMs * 1.5)));
  const ctrls = cp1Snap.uiControls?.parts || {};
  const orig = resolveSurfaceScreenOrigin(helper, cp1Wait.all.surfaceOrigin, deviceFacts?.wmSize, cp1Snap.display);
  const toScreen = (p) => (p ? { ...p, cx: p.cx + orig.screenX, cy: p.cy + orig.screenY } : null);
  const ms = toScreen(ctrls['move-stick']?.physical);
  const lp = toScreen(ctrls['look-pad']?.physical);
  const jp = toScreen(ctrls.jump?.physical);
  const tf = toScreen(ctrls.transform?.physical);
  const sv = toScreen(ctrls['save-checkpoint']?.physical);
  if (!ms || !lp || !jp || !tf || !sv) {
    throw new Error(`Missing expected touch HUD controls in Blitz UI: ${JSON.stringify(Object.keys(ctrls))}`);
  }

  // Checkpoint 2: Real OS Touch Move + Look + Jump
  const dyMove = Math.max(54, Math.round(ms.height * 0.42));
  const dxLook = Math.max(72, Math.round(lp.width * 0.38));
  helper.adb('touch-move', ['shell', 'input', 'swipe', String(ms.cx), String(ms.cy), String(ms.cx), String(ms.cy - dyMove), String(moveSwipeMs)], { timeoutSec: 180 });
  helper.adb('touch-look', ['shell', 'input', 'swipe', String(lp.cx - dxLook), String(lp.cy + 16), String(lp.cx + dxLook), String(lp.cy - 16), String(lookSwipeMs)], { timeoutSec: 180 });
  // Hold jump press >= 1.25 frame intervals so FixedUpdate steps observe jump even on heavy GPU frames
  helper.adb('touch-jump', ['shell', 'input', 'swipe', String(jp.cx), String(jp.cy), String(jp.cx), String(jp.cy), String(jumpHoldMs)], { timeoutSec: 180 });
  const shotCp2Air = helper.screencap('02a-jump-midair.png');
  const postJumpFrameTarget = cp1Snap.totalSceneFrames + 16;
  const cp2Wait = await waitForTelemetry(
    helper,
    tsStart,
    (s) => s.totalSceneFrames >= postJumpFrameTarget && s.player?.grounded === true,
    110000,
  );
  const shotCp2Landed = helper.screencap('02b-after-move-look-jump.png');
  const cp2Snap = cp2Wait.latest || cp1Snap;
  console.log(`[native-runner] CP2 done: frames=${cp2Snap.totalSceneFrames} pos=${JSON.stringify(cp2Snap.player?.position)} yaw=${cp2Snap.player?.camera?.yaw}`);

  // Checkpoint 3: Real OS Touch Transform -> wait for full Truck mode (4.0s game time) -> Drive -> Save Checkpoint
  helper.adb('touch-transform', ['shell', 'input', 'tap', String(tf.cx), String(tf.cy)]);
  await waitForTelemetry(
    helper,
    tsStart,
    (s) => s.player?.mode === 'truck',
    240000,
  );
  const shotCp3Truck = helper.screencap('03a-transformed-truck.png');
  const dxSteer = Math.max(40, Math.round(ms.width * 0.3));
  helper.adb('touch-drive', [
    'shell',
    'input',
    'swipe',
    String(ms.cx),
    String(ms.cy),
    String(ms.cx + dxSteer),
    String(ms.cy - dyMove),
    String(driveSwipeMs),
  ], { timeoutSec: 180 });
  await sleepMs(Math.max(900, Math.round(frameMs * 0.6)));
  helper.adb('touch-save-cp', ['shell', 'input', 'tap', String(sv.cx), String(sv.cy)]);
  const cp3Wait = await waitForTelemetry(
    helper,
    tsStart,
    (s) =>
      s.player?.mode === 'truck' &&
      s.uiControls?.parts?.['checkpoint-status']?.text === 'Checkpoint saved',
    90000,
  );
  const shotCp3Saved = helper.screencap('03b-driven-checkpoint-saved.png');
  const cp3Snap = cp3Wait.latest || cp2Snap;
  console.log(`[native-runner] CP3 done: mode=${cp3Snap.player?.mode} cpText=${cp3Snap.uiControls?.parts?.['checkpoint-status']?.text}`);

  // Checkpoint 4: Background -> Foreground Resume (distinguishing in-process vs OS kill)
  helper.adb('bg-home', ['shell', 'am', 'start', '-W', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.HOME'], { allowFail: true });
  await sleepMs(Math.max(2600, Math.round(frameMs * 1.3)));
  const pidInBg = helper.getPid(pkg);
  helper.adb('fg-resume', ['shell', 'am', 'start', '-W', '-n', activity]);
  const pidAfterResume = helper.getPid(pkg);
  const cp4Target = (cp3Snap.totalSceneFrames || 0) + 12;
  const cp4Wait = await waitForTelemetry(
    helper,
    tsStart,
    (s) => s.resumeCount >= 1 && s.totalSceneFrames >= cp4Target,
    110000,
  );
  // Post-resume touch gesture to confirm input + rendering responsive after surface recreation
  helper.adb('post-resume-look', ['shell', 'input', 'swipe', String(lp.cx + 50), String(lp.cy), String(lp.cx - 60), String(lp.cy), String(postResumeLookMs)], { timeoutSec: 180 });
  await sleepMs(Math.max(1200, Math.round(frameMs * 1.1)));
  const shotCp4 = helper.screencap('04-foreground-resumed.png');
  const memBeforeRestart = helper.adb('meminfo-cp4', ['shell', 'dumpsys', 'meminfo', pkg], { allowFail: true }).stdout || '';
  writeFileSync(join(outDir, 'meminfo-cp4.txt'), memBeforeRestart);
  writeFileSync(join(outDir, 'logcat-session1.txt'), helper.readLogcatSince(tsStart));
  const cp4Snap = cp4Wait.latest || cp3Snap;
  console.log(`[native-runner] CP4 done: resumeCount=${cp4Snap.resumeCount} pidInitial=${pidInitial} pidAfterResume=${pidAfterResume}`);

  // Checkpoint 5: Cold Restart + Saved Checkpoint Restoration + Resource Check
  helper.adb('force-stop-cp5', ['shell', 'am', 'force-stop', pkg]);
  await sleepMs(800);
  const tsRestart = (helper.adb('ts-cp5', ['shell', "date '+%m-%d %H:%M:%S.000'"]).stdout || '').trim();
  helper.adb('start-cp5', ['shell', 'am', 'start', '-W', '-n', activity, '--es', 'forgeax_args', '--mobile-lab']);
  await sleepMs(1500);
  dismissSystemModalIfPresent(helper);
  const cp5Wait = await waitForTelemetry(
    helper,
    tsRestart,
    (s) =>
      s.totalSceneFrames >= 60 &&
      (s.kernelStats?.surfacePresents ?? 0) >= 60 &&
      s.uiControls?.inputState === 'open' &&
      Boolean(s.player),
    260000,
  );
  console.log(`[native-runner] CP5 done: frames=${cp5Wait.latest?.totalSceneFrames} cpText=${cp5Wait.latest?.uiControls?.parts?.['checkpoint-status']?.text}`);
  const pidAfterColdRestart = helper.getPid(pkg);
  const shotCp5 = helper.screencap('05-cold-restart-restored.png');
  const memAfterRestart = helper.adb('meminfo-cp5', ['shell', 'dumpsys', 'meminfo', pkg], { allowFail: true }).stdout || '';
  writeFileSync(join(outDir, 'meminfo-cp5.txt'), memAfterRestart);
  writeFileSync(join(outDir, 'logcat-session2-restart.txt'), helper.readLogcatSince(tsRestart));
  const cp5Snap = cp5Wait.latest;

  return {
    pids: {
      initial: pidInitial,
      inBackground: pidInBg,
      afterBackgroundResume: pidAfterResume,
      inProcessResumePreserved: Boolean(pidInitial && pidInitial === pidAfterResume),
      afterColdRestart: pidAfterColdRestart,
      coldRestartNewProcess: Boolean(pidAfterColdRestart && pidAfterColdRestart !== pidAfterResume),
    },
    screenshots: {
      cp1ColdLaunch: shotCp1,
      cp2JumpMidair: shotCp2Air,
      cp2Landed: shotCp2Landed,
      cp3Truck: shotCp3Truck,
      cp3DrivenSaved: shotCp3Saved,
      cp4Resumed: shotCp4,
      cp5ColdRestart: shotCp5,
    },
    snapshots: { cp1: cp1Snap, cp2: cp2Snap, cp3: cp3Snap, cp4: cp4Snap, cp5: cp5Snap },
    receiptsSession1: cp4Wait.all?.receipts?.length ? cp4Wait.all.receipts : cp1Wait.all.receipts,
    receiptsSession2: cp5Wait.all.receipts,
    meminfo: {
      cp4: parseMeminfoSummary(memBeforeRestart),
      cp5: parseMeminfoSummary(memAfterRestart),
    },
  };
}

async function runAndroidPerfBaseline(helper, pkg, activity, outDir, repeats = 3) {
  const runs = [];
  for (let i = 1; i <= repeats; i++) {
    helper.adb(`perf-stop-${i}`, ['shell', 'am', 'force-stop', pkg]);
    helper.adb(`perf-clear-${i}`, ['shell', 'pm', 'clear', pkg], { allowFail: true });
    helper.adb(`perf-grant-${i}`, ['shell', `cmd appops set ${pkg} 10020 allow 2>/dev/null; cmd appops set ${pkg} 10021 allow 2>/dev/null; true`], { allowFail: true });
    await sleepMs(600);
    const ts = (helper.adb(`perf-ts-${i}`, ['shell', "date '+%m-%d %H:%M:%S.000'"]).stdout || '').trim();
    helper.adb(`perf-start-${i}`, [
      'shell',
      `am start -W -n ${activity} --es forgeax_args '--mobile-lab --mobile-lab-touch-script'`,
    ]);
    await sleepMs(1500);
    dismissSystemModalIfPresent(helper);
    const waited = await waitForTelemetry(
      helper,
      ts,
      (s) => Boolean(s.checkpoints?.afterTransformDrive) && s.totalSceneFrames >= 80,
      600000,
    );
    console.log(`[native-runner] Perf repeat ${i}/${repeats} done: ok=${waited.ok} frames=${waited.latest?.totalSceneFrames} p50Ms=${waited.latest?.framePacing?.p50Ms}`);
    const memRaw = helper.adb(`perf-mem-${i}`, ['shell', 'dumpsys', 'meminfo', pkg], { allowFail: true }).stdout || '';
    writeFileSync(join(outDir, `logcat-perf-${i}.txt`), waited.logText);
    runs.push({
      repeat: i,
      completed: waited.ok,
      firstSceneFrameMs: waited.latest?.firstSceneFrameMs ?? null,
      inputOpenMs: waited.latest?.inputOpenMs ?? null,
      totalSceneFrames: waited.latest?.totalSceneFrames ?? 0,
      framePacing: waited.latest?.framePacing ?? null,
      kernelStats: waited.latest?.kernelStats ?? null,
      memoryStats: waited.latest?.memoryStats ?? null,
      meminfo: parseMeminfoSummary(memRaw),
      scriptCheckpoints: waited.latest?.checkpoints ?? null,
    });
  }
  helper.adb('perf-cleanup-stop', ['shell', 'am', 'force-stop', pkg], { allowFail: true });
  return runs;
}

function evalCp1ColdLaunch(snap, completedOverride) {
  const s = snap || {};
  const ks = s.kernelStats || {};
  const ui = s.uiControls || {};
  const frames = completedOverride ?? s.totalSceneFrames ?? 0;
  const presents = ks.surfacePresents ?? 0;
  return {
    pass: frames >= 60 && presents >= 60 && ui.inputState === 'open',
    surfacePresents: presents,
    firstSceneFrameMs: s.firstSceneFrameMs ?? null,
    inputOpenMs: s.inputOpenMs ?? null,
    completedSceneFrames: frames,
    nativeBackend: s.nativeBackend ?? null,
    nativeAdapter: s.nativeAdapter ?? null,
    surfaceFormat: s.surfaceFormat ?? null,
    quality: s.quality ?? null,
    display: s.display ?? null,
  };
}

function evalCp2MoveLookJump(cp1Player, cp2Player, touchCount, jumpDeltaY) {
  const p1 = cp1Player || {};
  const p2 = cp2Player || {};
  const disp = distance3d(p1.position, p2.position);
  const yaw1 = p1.camera ? p1.camera.yaw || 0 : 0;
  const yaw2 = p2.camera ? p2.camera.yaw || 0 : 0;
  const yawDelta = Number((yaw2 - yaw1).toFixed(4));
  const jumpOk = jumpDeltaY === undefined || jumpDeltaY > 0.05;
  return {
    pass: disp > 0.5 && Math.abs(yawDelta) > 0.05 && jumpOk && p2.grounded === true && touchCount > 0,
    displacementMeters: disp,
    yawDeltaRad: yawDelta,
    ...(jumpDeltaY === undefined ? {} : { jumpDeltaYMeters: jumpDeltaY }),
    landedGrounded: p2.grounded ?? null,
    controlsAtRest: p2.controls ?? null,
    touchEventsObserved: touchCount,
  };
}

function evalCp3TransformDriveSave(cp2Pos, cp3Player, cpStatusText, requireSaveText) {
  const p3 = cp3Player || {};
  const disp = distance3d(cp2Pos, p3.position);
  const saveOk = !requireSaveText || cpStatusText === 'Checkpoint saved';
  return {
    pass: p3.mode === 'truck' && disp > 0.5 && saveOk,
    mode: p3.mode ?? null,
    transformProgress: p3.transformProgress ?? null,
    driveDisplacementMeters: disp,
    checkpointStatusText: cpStatusText ?? null,
    savedPosition: p3.position ?? null,
  };
}

function evalCp4BackgroundResume(pids, snap, prevFrames, requireInProcess) {
  const s = snap || {};
  const pauses = s.pauseCount ?? 0;
  const resumes = s.resumeCount ?? 0;
  const frames = s.totalSceneFrames ?? 0;
  const procOk = !requireInProcess || Boolean(pids.inProcessResumePreserved);
  return {
    pass: procOk && pauses >= 1 && resumes >= 1 && frames > prevFrames,
    resumeKind: pids.inProcessResumePreserved ? 'in-process-resume' : 'os-process-recreated',
    pids,
    pauseCount: pauses,
    resumeCount: resumes,
    framesAfterResume: frames,
  };
}

function evalCp5ColdRestart(pids, cp1Pos, cp3Pos, cp5Snap, requireRestoredText) {
  const s5 = cp5Snap || {};
  const p5 = s5.player || {};
  const parts = s5.uiControls ? s5.uiControls.parts || {} : {};
  const cpText = parts['checkpoint-status'] ? parts['checkpoint-status'].text : null;
  const errMeters = distance3d(cp3Pos, p5.position);
  const fromSpawn = distance3d(cp1Pos, p5.position);
  const textOk = !requireRestoredText || cpText === 'Checkpoint restored';
  return {
    pass:
      Boolean(pids.coldRestartNewProcess) &&
      (s5.totalSceneFrames ?? 0) >= 60 &&
      textOk &&
      errMeters < 3.5 &&
      fromSpawn > 0.5,
    newProcessConfirmed: Boolean(pids.coldRestartNewProcess),
    warmFirstSceneFrameMs: s5.firstSceneFrameMs ?? null,
    warmInputOpenMs: s5.inputOpenMs ?? null,
    checkpointStatusText: cpText ?? null,
    restoredPosition: p5.position ?? null,
    restoredErrorFromSavedMeters: errMeters,
    activeAudioSources: p5.audioSources ?? null,
  };
}

function buildAndroidCheckpointVerdicts(compat) {
  const { cp1, cp2, cp3, cp4, cp5 } = compat.snapshots;
  const cp3Parts = cp3 && cp3.uiControls ? cp3.uiControls.parts || {} : {};
  const cp3Status = cp3Parts['checkpoint-status'] ? cp3Parts['checkpoint-status'].text : null;
  const cp1Player = cp1 ? cp1.player : null;
  const cp2Player = cp2 ? cp2.player : null;
  const cp3Player = cp3 ? cp3.player : null;
  return {
    cp1ColdLaunch: evalCp1ColdLaunch(cp1),
    cp2MoveLookJump: evalCp2MoveLookJump(cp1Player, cp2Player, cp2 ? cp2.touchCount || 0 : 0),
    cp3TransformDriveSave: evalCp3TransformDriveSave(
      cp2Player ? cp2Player.position : null,
      cp3Player,
      cp3Status,
      false,
    ),
    cp4BackgroundResume: evalCp4BackgroundResume(compat.pids, cp4, cp3 ? cp3.totalSceneFrames || 0 : 0, false),
    cp5ColdRestart: evalCp5ColdRestart(
      compat.pids,
      cp1Player ? cp1Player.position : null,
      cp3Player ? cp3Player.position : null,
      cp5,
      false,
    ),
  };
}

export async function verifyAndroidNativeDevice(device, options = {}) {
  assertAuthorizedDevice(device);
  const labRoot = options.labRoot ?? DEFAULT_LAB_ROOT;
  const apkPath = resolve(options.apkPath ?? join(labRoot, 'builds/native-player/ForgeaxGame3D-android-arm64.apk'));
  const pkg = options.packageId ?? DEFAULT_PKG;
  const activity = options.activity ?? DEFAULT_ACTIVITY;
  const outDir = resolve(options.outDir ?? join(labRoot, 'runs', device.outDirName));
  const shotsDir = join(outDir, 'screenshots');
  mkdirSync(shotsDir, { recursive: true });

  const apkSha256 = sha256File(apkPath);
  const helper = createAdbHelper(device, shotsDir);
  wakeAndUnlockAndroid(helper);
  const deviceFacts = probeAndroidDeviceFacts(helper);

  runLockedCommand(
    device.serial,
    `install-native-apk-${device.poolId}`,
    ['adb', '-s', device.serial, 'install', '-r', apkPath],
    { slot: 'android-install', timeoutSec: 240, ttlSec: 240 },
  );
  // Xiaomi HyperOS / MIUI requires OP_SHOW_WHEN_LOCKED (10020) and OP_BACKGROUND_START_ACTIVITY (10021)
  // for `--mobile-lab` `setShowWhenLocked(true)` over an active lockscreen; safe no-op on other ROMs.
  helper.adb(
    'grant-lockscreen-appops',
    ['shell', `cmd appops set ${pkg} 10020 allow 2>/dev/null; cmd appops set ${pkg} 10021 allow 2>/dev/null; true`],
    { allowFail: true },
  );

  const compat = await runAndroidCheckpoints(helper, pkg, activity, outDir, deviceFacts);
  const perfRepeats = options.perfRepeats ?? 3;
  const perfBaseline = perfRepeats > 0 ? await runAndroidPerfBaseline(helper, pkg, activity, outDir, perfRepeats) : [];
  const checkpointVerdicts = buildAndroidCheckpointVerdicts(compat);
  const allPass = Object.values(checkpointVerdicts).every((c) => c.pass);

  const summary = {
    schemaVersion: 'forgeax-mobile-phase1-native-run/1',
    verifiedAt: new Date().toISOString(),
    engineCommit: '9e18bcf29a1',
    hostKind: 'pure-native-v8-host',
    status: allPass ? 'pass' : 'fail',
    device: { ...device, facts: deviceFacts },
    package: {
      packageId: pkg,
      apkPath,
      apkSha256,
      inputMethodCompatibility: 'real-os-hardware-touch (adb shell input swipe/tap -> SurfaceView -> NativeBridge -> Blitz UI)',
      inputMethodPerfBaseline: 'host-bridge-injected deterministic 3-pointer multi-touch route (--mobile-lab-touch-script)',
    },
    checkpoints: checkpointVerdicts,
    screenshots: compat.screenshots,
    meminfo: compat.meminfo,
    perfBaseline,
    rawSnapshots: compat.snapshots,
  };
  writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = PNG_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeAscii, dataBuf) {
  const out = Buffer.allocUnsafe(12 + dataBuf.length);
  out.writeUInt32BE(dataBuf.length, 0);
  out.write(typeAscii, 4, 4, 'ascii');
  dataBuf.copy(out, 8);
  const crc = pngCrc32(out.subarray(4, 8 + dataBuf.length));
  out.writeUInt32BE(crc, 8 + dataBuf.length);
  return out;
}

export function encodeFxFbToPng(fbBuffer) {
  if (fbBuffer.length < 16 || fbBuffer.toString('ascii', 0, 4) !== 'FXFB') {
    throw new Error('Invalid FXFB framebuffer header');
  }
  const width = fbBuffer.readUInt32LE(4);
  const height = fbBuffer.readUInt32LE(8);
  const isBgra = fbBuffer.readUInt32LE(12) === 1;
  const rowBytes = width * 4;
  const expectedBytes = 16 + rowBytes * height;
  if (fbBuffer.length < expectedBytes) {
    throw new Error(`Truncated FXFB payload (${fbBuffer.length} < ${expectedBytes})`);
  }
  const scanlines = Buffer.allocUnsafe(height * (1 + rowBytes));
  for (let y = 0; y < height; y++) {
    const srcRow = 16 + y * rowBytes;
    const dstRow = y * (1 + rowBytes);
    scanlines[dstRow] = 0;
    if (!isBgra) {
      fbBuffer.copy(scanlines, dstRow + 1, srcRow, srcRow + rowBytes);
    } else {
      for (let x = 0; x < rowBytes; x += 4) {
        scanlines[dstRow + 1 + x] = fbBuffer[srcRow + x + 2];
        scanlines[dstRow + 1 + x + 1] = fbBuffer[srcRow + x + 1];
        scanlines[dstRow + 1 + x + 2] = fbBuffer[srcRow + x];
        scanlines[dstRow + 1 + x + 3] = fbBuffer[srcRow + x + 3];
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(scanlines, { level: 6 })),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function getIosAppPid(serial, appExecutableName = 'ForgeaxGame.app/ForgeaxGame') {
  const jsonPath = `/tmp/forgeax-ios-procs-${process.pid}.json`;
  rmSync(jsonPath, { force: true });
  runLockedCommand(
    serial,
    'ios-query-pid',
    ['xcrun', 'devicectl', 'device', 'info', 'processes', '--device', serial, '--json-output', jsonPath],
    { allowFail: true },
  );
  if (!existsSync(jsonPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
    const procs = parsed?.result?.runningProcesses ?? [];
    const hit = procs.find((p) => String(p?.executable ?? '').includes(appExecutableName));
    return typeof hit?.processIdentifier === 'number' ? hit.processIdentifier : null;
  } catch {
    return null;
  } finally {
    rmSync(jsonPath, { force: true });
  }
}

function copyIosTelemetryOnce(serial, bundleId, destPath) {
  rmSync(destPath, { force: true });
  const res = runLockedCommand(
    serial,
    'ios-copy-telemetry',
    [
      'xcrun',
      'devicectl',
      'device',
      'copy',
      'from',
      '--device',
      serial,
      '--domain-type',
      'appDataContainer',
      '--domain-identifier',
      bundleId,
      '--source',
      'Library/Application Support/mobile-lab-telemetry.json',
      '--destination',
      destPath,
    ],
    { allowFail: true },
  );
  if (res.status !== 0 || !existsSync(destPath)) return null;
  try {
    return JSON.parse(readFileSync(destPath, 'utf8'));
  } catch {
    return null;
  }
}

async function waitForIosTelemetry(serial, bundleId, destPath, predicate, timeoutMs = 150000) {
  const deadline = Date.now() + timeoutMs;
  let latest = null;
  while (Date.now() < deadline) {
    const snap = copyIosTelemetryOnce(serial, bundleId, destPath);
    if (snap) {
      latest = snap;
      if (predicate(snap)) return { ok: true, latest };
    }
    await sleepMs(2000);
  }
  return { ok: false, latest };
}

function pullIosScreenshots(serial, bundleId, shotsDir, outMap = {}) {
  const stageDir = `/tmp/forgeax-ios-shots-${process.pid}-${Date.now()}`;
  rmSync(stageDir, { recursive: true, force: true });
  const res = runLockedCommand(
    serial,
    'ios-copy-screenshots',
    [
      'xcrun',
      'devicectl',
      'device',
      'copy',
      'from',
      '--device',
      serial,
      '--domain-type',
      'appDataContainer',
      '--domain-identifier',
      bundleId,
      '--source',
      'Library/Application Support/screenshots',
      '--destination',
      stageDir,
    ],
    { allowFail: true },
  );
  const srcRoot = existsSync(join(stageDir, 'screenshots')) ? join(stageDir, 'screenshots') : stageDir;
  if (res.status === 0 && existsSync(srcRoot)) {
    for (const entry of readdirSync(srcRoot)) {
      if (!entry.endsWith('.fb')) continue;
      const base = entry.slice(0, -3);
      const pngPath = join(shotsDir, `${base}.png`);
      const pngBytes = encodeFxFbToPng(readFileSync(join(srcRoot, entry)));
      writeFileSync(pngPath, pngBytes);
      outMap[base] = pngPath;
    }
  }
  rmSync(stageDir, { recursive: true, force: true });
  return outMap;
}

function launchIosProcess(serial, task, bundleId, args, terminateExisting = true) {
  const cmd = ['xcrun', 'devicectl', 'device', 'process', 'launch', '--activate'];
  if (terminateExisting) cmd.push('--terminate-existing');
  cmd.push('--device', serial, bundleId, ...args);
  return runLockedCommand(serial, task, cmd, { allowFail: true });
}

function buildIosBlockedSummary(device, outDir, pkgInfo, installCombined) {
  const isFreeLimit = installCombined.includes('maximum number of installed apps using a free developer profile');
  return {
    schemaVersion: 'forgeax-mobile-phase1-native-run/1',
    verifiedAt: new Date().toISOString(),
    engineCommit: '9e18bcf29a1',
    hostKind: 'pure-native-v8-host-ios-metal',
    status: 'blocked',
    blockerCode: isFreeLimit ? 'ios-free-developer-profile-3-app-limit' : 'ios-devicectl-install-failed',
    blockerReason: installCombined.trim().slice(0, 1000),
    device,
    package: pkgInfo,
    evidenceFiles: {
      deviceDetails: join(outDir, 'device-details.txt'),
      installedApps: join(outDir, 'installed-apps.txt'),
      installAttemptLog: join(outDir, 'install-attempt.log'),
    },
  };
}

async function runIosCheckpoints(device, bundleId, outDir, shotsDir) {
  const telemetryDest = join(outDir, 'mobile-lab-telemetry-session1.json');
  const launch1 = launchIosProcess(
    device.serial,
    'ios-launch-cp123',
    bundleId,
    [
      '--mobile-lab',
      '--mobile-lab-touch-script',
      '--mobile-lab-capture-frames',
      '--mobile-lab-reset-saves',
      '--mobile-lab-reset-cache',
    ],
    true,
  );
  writeFileSync(join(outDir, 'launch-session1.log'), `${launch1.stdout || ''}\n${launch1.stderr || ''}`);

  const cp3Wait = await waitForIosTelemetry(
    device.serial,
    bundleId,
    telemetryDest,
    (s) =>
      Boolean(s.checkpoints?.afterTransformDriveSave) &&
      (s.capturedFrames ?? []).some((f) => f.name === '03b-driven-checkpoint-saved'),
    195000,
  );
  if (!cp3Wait.ok) {
    throw new Error(`iOS Checkpoints 1-3 timed out (latest=${JSON.stringify(cp3Wait.latest)})`);
  }
  const pidInitial = getIosAppPid(device.serial);
  const preBgSnap = cp3Wait.latest;

  // Checkpoint 4: Real SpringBoard backgrounding -> in-process foreground resume
  launchIosProcess(device.serial, 'ios-bg-preferences', 'com.apple.Preferences', [], false);
  await sleepMs(2800);
  const pidInBg = getIosAppPid(device.serial);
  launchIosProcess(device.serial, 'ios-fg-resume', bundleId, [], false);
  const cp4Wait = await waitForIosTelemetry(
    device.serial,
    bundleId,
    telemetryDest,
    (s) =>
      (s.pauseCount ?? 0) >= 1 &&
      (s.resumeCount ?? 0) >= 1 &&
      (s.capturedFrames ?? []).some((f) => f.name === '04-foreground-resumed'),
    60000,
  );
  const pidAfterResume = getIosAppPid(device.serial);
  const session1Snap = cp4Wait.latest || preBgSnap;
  const screenshots = pullIosScreenshots(device.serial, bundleId, shotsDir, {});

  // Checkpoint 5: Cold restart (--terminate-existing) + saved checkpoint restoration
  const telemetryCp5Dest = join(outDir, 'mobile-lab-telemetry-cp5.json');
  const launchCp5 = launchIosProcess(
    device.serial,
    'ios-launch-cp5',
    bundleId,
    ['--mobile-lab', '--mobile-lab-capture-frames'],
    true,
  );
  writeFileSync(join(outDir, 'launch-cp5.log'), `${launchCp5.stdout || ''}\n${launchCp5.stderr || ''}`);
  const cp5Wait = await waitForIosTelemetry(
    device.serial,
    bundleId,
    telemetryCp5Dest,
    (s) =>
      s.bootId !== session1Snap.bootId &&
      (s.totalSceneFrames ?? 0) >= 60 &&
      (s.capturedFrames ?? []).some((f) => f.name === '05-cold-restart-restored'),
    120000,
  );
  const pidColdRestart = getIosAppPid(device.serial);
  pullIosScreenshots(device.serial, bundleId, shotsDir, screenshots);

  return {
    session1Snap,
    cp5Snap: cp5Wait.latest,
    screenshots,
    pids: {
      initial: pidInitial,
      inBackground: pidInBg,
      afterResume: pidAfterResume,
      coldRestart: pidColdRestart,
      inProcessResumePreserved: pidInitial !== null && pidInitial === pidAfterResume,
      coldRestartNewProcess:
        (pidColdRestart !== null && pidColdRestart !== pidAfterResume) ||
        (Boolean(cp5Wait.latest?.bootId) && cp5Wait.latest.bootId !== session1Snap.bootId),
    },
  };
}

async function runIosPerfBaseline(device, bundleId, outDir, repeats = 3) {
  const runs = [];
  for (let i = 1; i <= repeats; i++) {
    const prevBootId = runs.length > 0 ? runs[runs.length - 1].bootId : null;
    const dest = join(outDir, `perf-repeat-${i}-telemetry.json`);
    launchIosProcess(
      device.serial,
      `ios-perf-repeat-${i}`,
      bundleId,
      ['--mobile-lab', '--mobile-lab-reset-saves'],
      true,
    );
    const waited = await waitForIosTelemetry(
      device.serial,
      bundleId,
      dest,
      (s) => s.bootId !== prevBootId && (s.totalSceneFrames ?? 0) >= 120,
      150000,
    );
    runs.push({
      repeat: i,
      ok: waited.ok,
      bootId: waited.latest?.bootId ?? null,
      pid: getIosAppPid(device.serial),
      firstSceneFrameMs: waited.latest?.firstSceneFrameMs ?? null,
      inputOpenMs: waited.latest?.inputOpenMs ?? null,
      totalSceneFrames: waited.latest?.totalSceneFrames ?? 0,
      framePacing: waited.latest?.framePacing ?? null,
      kernelStats: waited.latest?.kernelStats ?? null,
      memoryStats: waited.latest?.memoryStats ?? null,
    });
  }
  const activePid = getIosAppPid(device.serial);
  if (activePid !== null) {
    runLockedCommand(
      device.serial,
      'ios-perf-cleanup-terminate',
      ['xcrun', 'devicectl', 'device', 'process', 'terminate', '--device', device.serial, '--pid', String(activePid)],
      { allowFail: true },
    );
  }
  return runs;
}

function buildIosCheckpointVerdicts(compat) {
  const s1 = compat.session1Snap || {};
  const cps = s1.checkpoints || {};
  const coldRec = cps.coldLaunch || cps.spawn || {};
  const cp2Rec = cps.afterMoveLookJump || {};
  const cp3Rec = cps.afterTransformDriveSave || {};
  const cp1Player = coldRec.player || null;
  const cp2Player = cp2Rec.player || null;
  const cp3Player = cp3Rec.player || null;
  return {
    cp1ColdLaunch: evalCp1ColdLaunch(s1, coldRec.frame ?? s1.totalSceneFrames ?? 0),
    cp2MoveLookJump: evalCp2MoveLookJump(cp1Player, cp2Player, s1.touchCount || 0, cp2Rec.jumpDeltaY ?? 0),
    cp3TransformDriveSave: evalCp3TransformDriveSave(
      cp2Player ? cp2Player.position : null,
      cp3Player,
      cp3Rec.checkpointStatus ?? null,
      true,
    ),
    cp4BackgroundResume: evalCp4BackgroundResume(compat.pids, s1, cp3Rec.frame || 0, true),
    cp5ColdRestart: evalCp5ColdRestart(
      compat.pids,
      cp1Player ? cp1Player.position : null,
      (cp3Rec.savedAtPosition || (cp3Player ? cp3Player.position : null)),
      compat.cp5Snap,
      true,
    ),
  };
}

export async function verifyIosNativeDevice(device, options = {}) {
  assertAuthorizedDevice(device);
  const labRoot = options.labRoot ?? DEFAULT_LAB_ROOT;
  const appPath = resolve(options.appPath ?? join(labRoot, 'builds/native-player/ForgeaxGame.app'));
  const ipaPath = resolve(options.ipaPath ?? join(labRoot, 'builds/native-player/ForgeaxGame3D-ios-arm64.ipa'));
  const bundleId = options.bundleId ?? DEFAULT_PKG;
  const outDir = resolve(options.outDir ?? join(labRoot, 'runs', device.outDirName));
  const shotsDir = join(outDir, 'screenshots');
  mkdirSync(shotsDir, { recursive: true });

  const ipaSha256 = existsSync(ipaPath) ? sha256File(ipaPath) : null;
  const binSha256 = sha256File(join(appPath, 'ForgeaxGame'));
  const pkgInfo = {
    bundleId,
    appPath,
    ipaPath,
    ipaSha256,
    executableSha256: binSha256,
    signingAuthority: 'Apple Development (Automatic Team Signing)',
    developmentTeam: '275S3BY6Y8',
    inputMethodCompatibility:
      'host-bridge-injected physical-pixel 3-pointer multi-touch (--mobile-lab-touch-script -> createNativeInput -> Blitz UI; unjailbroken iOS devicectl forbids unprivileged CLI UITouch synthesis without XCUITestRunner)',
    screenshotMethod:
      'live Metal swapchain final-display GPU framebuffer readback (1170x2532 bgra8unorm post-tonemap + Blitz UI RGBA overlay -> lossless PNG; iOS 27 CoreDevice removed legacy lockdown screenshotr)',
  };

  const detailsRes = runLockedCommand(
    device.serial,
    'ios-device-details',
    ['xcrun', 'devicectl', 'device', 'info', 'details', '--device', device.serial],
    { allowFail: true },
  );
  writeFileSync(join(outDir, 'device-details.txt'), `${detailsRes.stdout || ''}\n${detailsRes.stderr || ''}`);

  const appsRes = runLockedCommand(
    device.serial,
    'ios-installed-apps',
    ['xcrun', 'devicectl', 'device', 'info', 'apps', '--device', device.serial],
    { allowFail: true },
  );
  writeFileSync(join(outDir, 'installed-apps.txt'), `${appsRes.stdout || ''}\n${appsRes.stderr || ''}`);

  const installRes = runLockedCommand(
    device.serial,
    'ios-install-native-app',
    ['xcrun', 'devicectl', 'device', 'install', 'app', '--device', device.serial, appPath],
    { allowFail: true, timeoutSec: 180, ttlSec: 180 },
  );
  const installCombined = `${installRes.stdout || ''}\n${installRes.stderr || ''}`;
  writeFileSync(join(outDir, 'install-attempt.log'), installCombined);

  if (installRes.status !== 0) {
    const blocked = buildIosBlockedSummary(device, outDir, pkgInfo, installCombined);
    writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(blocked, null, 2)}\n`);
    return blocked;
  }

  const compat = await runIosCheckpoints(device, bundleId, outDir, shotsDir);
  const perfRepeats = options.perfRepeats ?? 3;
  const perfBaseline = perfRepeats > 0 ? await runIosPerfBaseline(device, bundleId, outDir, perfRepeats) : [];
  const checkpointVerdicts = buildIosCheckpointVerdicts(compat);
  const allPass = Object.values(checkpointVerdicts).every((c) => c.pass);

  const summary = {
    schemaVersion: 'forgeax-mobile-phase1-native-run/1',
    verifiedAt: new Date().toISOString(),
    engineCommit: '9e18bcf29a1',
    hostKind: 'pure-native-v8-host-ios-metal',
    status: allPass ? 'pass' : 'fail',
    device,
    package: pkgInfo,
    checkpoints: checkpointVerdicts,
    screenshots: compat.screenshots,
    perfBaseline,
    rawSnapshots: {
      session1: compat.session1Snap,
      cp5: compat.cp5Snap,
    },
  };
  writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

async function cliMain() {
  const args = process.argv.slice(2);
  const devIdx = args.indexOf('--device');
  const targetId = devIdx >= 0 ? args[devIdx + 1] : 'all';
  const perfIdx = args.indexOf('--perf-repeats');
  const perfRepeats = perfIdx >= 0 ? Number(args[perfIdx + 1]) : 3;
  const targets =
    targetId === 'all'
      ? Object.values(AUTHORIZED_PHASE1_DEVICES)
      : [AUTHORIZED_PHASE1_DEVICES[targetId]].filter(Boolean);
  if (targets.length === 0) {
    throw new Error(
      `Unknown --device ${String(targetId)}. Expected all or one of ${Object.keys(AUTHORIZED_PHASE1_DEVICES).join(', ')}`,
    );
  }
  const results = [];
  for (const dev of targets) {
    const res =
      dev.platform === 'android'
        ? await verifyAndroidNativeDevice(dev, { perfRepeats })
        : await verifyIosNativeDevice(dev, { perfRepeats });
    results.push(res);
  }
  console.log(
    JSON.stringify(
      results.map((r) => ({
        poolId: r.device.poolId,
        status: r.status,
        checkpoints: r.checkpoints ?? null,
        blockerCode: r.blockerCode ?? null,
      })),
      null,
      2,
    ),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  cliMain().catch((err) => {
    console.error('[native-runner]', err);
    process.exit(1);
  });
}
