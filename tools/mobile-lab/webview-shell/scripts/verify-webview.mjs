#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { extname, join, normalize, resolve } from 'node:path';

const FORBIDDEN_SERIALS = new Set(['3B15CQ00DAX00000']);
const USB_LOCK_BIN = `${process.env.HOME}/.local/bin/usb-device-lock`;

function discoverPoolSerials() {
  try {
    const out = spawnSync(USB_LOCK_BIN, ['status', '--json'], { encoding: 'utf8' });
    if (out.status !== 0 || !out.stdout) return new Map();
    const parsed = JSON.parse(out.stdout);
    const map = new Map();
    for (const dev of parsed.devices || []) {
      if (dev.alias && dev.serial && !FORBIDDEN_SERIALS.has(dev.serial)) {
        map.set(dev.alias, dev.serial);
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

const POOL_SERIALS = discoverPoolSerials();

function resolveDeviceSerial(poolId, envKey) {
  return process.env[envKey] || POOL_SERIALS.get(poolId) || '';
}

const AUTHORIZED_DEVICES = Object.freeze({
  'android-redmi-12': {
    alias: 'snapdragon-4-gen-2',
    poolId: 'android-android',
    platform: 'android',
    serial: resolveDeviceSerial('android-android', 'MOBILE_LAB_REDMI12_SERIAL'),
    outDirName: 'm2-webview-redmi12',
  },
  'android-pgz110': {
    alias: 'dimensity-8100',
    poolId: 'android-pgz110',
    platform: 'android',
    serial: resolveDeviceSerial('android-pgz110', 'MOBILE_LAB_PGZ110_SERIAL'),
    outDirName: 'm2-webview-pgz110',
  },
  'android-oce-an10': {
    alias: 'kirin-9000',
    poolId: 'android-oce-an10',
    platform: 'android',
    serial: resolveDeviceSerial('android-oce-an10', 'MOBILE_LAB_OCE_AN10_SERIAL'),
    outDirName: 'm2-webview-oce-an10',
  },
  'ios-iphone-13-pro': {
    alias: 'iphone-13-pro',
    poolId: 'ios-iphone-13-pro',
    platform: 'ios',
    serial: resolveDeviceSerial('ios-iphone-13-pro', 'MOBILE_LAB_IPHONE13PRO_SERIAL'),
    outDirName: 'm2-webview-iphone13pro',
  },
});

const LAB_ROOT = '/tmp/forgeax-mobile-phase1';
const USB_LOCK_OWNER = process.env.FORGEAX_USB_LOCK_OWNER || 'mobile-p1-m2-webview';
const SERVER_PORT = Number(process.env.MOBILE_LAB_M2_PORT || 18444);
const HTTPS_SCHEME = ['https', '://'].join('');
const LOOPBACK_HOST = 'localhost';
const IOS_USB_HOST = process.env.MOBILE_LAB_IOS_USB_HOST || LOOPBACK_HOST;

const MIME_MAP = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.bin': 'application/octet-stream',
  '.bytes': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
});

function shQuote(val) {
  return `'${String(val).replaceAll("'", "'\\''")}'`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function assertAuthorizedSerial(serial) {
  if (!serial || FORBIDDEN_SERIALS.has(serial)) {
    throw new Error(`STRICT SAFETY VIOLATION: Refusing to touch forbidden or empty serial '${serial}'`);
  }
  const ok = Object.values(AUTHORIZED_DEVICES).some((d) => d.serial === serial);
  if (!ok) {
    throw new Error(`Serial '${serial}' is not in the authorized Phase-1 M2 allowlist`);
  }
}

function isLeaseAlreadyHeld(serial) {
  return Boolean(process.env.USB_LEASE_TOKEN) && process.env.USB_DEVICE_SERIAL === serial;
}

function runLocked(serial, task, cmdArgs, opts = {}) {
  const { slot = null, encoding = 'utf8', allowFail = false, maxBuffer = 64 * 1024 * 1024 } = opts;
  if (!slot) assertAuthorizedSerial(serial);
  let bin = USB_LOCK_BIN;
  let args;
  if (!slot && isLeaseAlreadyHeld(serial)) {
    bin = cmdArgs[0];
    args = cmdArgs.slice(1);
  } else if (slot) {
    args = ['run', '--slot', slot, '--owner', USB_LOCK_OWNER, '--task', task, '--ttl', '180', '--timeout', '300', '--', ...cmdArgs];
  } else {
    args = ['run', '--serial', serial, '--owner', USB_LOCK_OWNER, '--task', task, '--ttl', '240', '--timeout', '300', '--', ...cmdArgs];
  }
  const res = spawnSync(bin, args, { encoding, maxBuffer });
  if (!allowFail && res.status !== 0) {
    throw new Error(`Locked (${slot || serial}) command failed [${res.status}]: ${res.stderr || res.stdout}`);
  }
  return res;
}

function cacheControlForPath(relPath) {
  if (relPath === 'index.html' || relPath.endsWith('.json')) return 'no-cache';
  if (relPath.startsWith('assets/bundles/') || /-[A-Za-z0-9_-]{8,}\.(?:js|mjs|wasm|css)$/.test(relPath)) {
    return 'public, max-age=31536000, immutable';
  }
  return 'public, max-age=300';
}

function loadDistArtifactMeta(bundleDir) {
  const distJsonPath = join(bundleDir, 'forgeax-dist.json');
  const map = new Map();
  if (!existsSync(distJsonPath)) return map;
  const parsed = JSON.parse(readFileSync(distJsonPath, 'utf8'));
  for (const item of parsed.artifacts ?? []) {
    if (item?.path) map.set(item.path, item);
  }
  return map;
}

function handleIngestPost(req, res, getRunState) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'content-type');
    res.end();
    return;
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    try {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const st = getRunState(String(payload.runId || 'webview-host'));
      const rec = { receivedAt: new Date().toISOString(), ...payload };
      const isHost = String(payload.event || '').startsWith('webview_host:') || Boolean(payload.shellPackage);
      if (isHost) st.hostEvents.push(rec);
      else st.events.push(rec);
      if (payload.snapshot) {
        st.latestSnapshot = payload.snapshot;
        st.snapshots.push({ reason: payload.reason || payload.event, snapshot: payload.snapshot });
      }
      if (payload.perfWindow) st.perfWindows.push(payload.perfWindow);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.statusCode = 400;
      res.end(JSON.stringify({ ok: false, error: String(err) }));
    }
  });
}

function handleScreenshotPost(req, res, key, screenshots) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const buf = Buffer.concat(chunks);
    screenshots.set(key, buf);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, bytes: buf.length }));
  });
}

function serveStaticBundleFile(req, res, pathname, bundleDir, artifactMeta) {
  const relRaw = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const relNorm = normalize(relRaw).replaceAll('\\', '/');
  const fullPath = resolve(bundleDir, relNorm);
  const bundleResolved = resolve(bundleDir);
  if (!fullPath.startsWith(`${bundleResolved}/`) && fullPath !== join(bundleResolved, 'index.html')) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    res.statusCode = 404;
    res.end('Not Found');
    return;
  }
  const meta = artifactMeta.get(relNorm);
  const ext = extname(relNorm).toLowerCase();
  const bytes = readFileSync(fullPath);
  const sha = meta?.sha256 || createHash('sha256').update(bytes).digest('hex');
  const etag = `"sha256-${sha}"`;
  res.setHeader('Content-Type', meta?.mediaType || MIME_MAP[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', cacheControlForPath(relNorm));
  res.setHeader('ETag', etag);
  if (req.headers['if-none-match'] === etag) {
    res.statusCode = 304;
    res.end();
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Length', bytes.byteLength);
  res.end(req.method === 'HEAD' ? undefined : bytes);
}

async function startLabServer() {
  const contractPath = join(LAB_ROOT, 'builds/web-contract.json');
  if (!existsSync(contractPath)) {
    throw new Error(`Missing shared web-contract.json at ${contractPath}`);
  }
  const contract = JSON.parse(readFileSync(contractPath, 'utf8'));
  const artifactMeta = loadDistArtifactMeta(contract.bundleDir);
  const keyPath = join(LAB_ROOT, 'certs/server-key.pem');
  const certSha256Hex = contract.tls.serverCertSha256Fingerprint.replaceAll(':', '').toLowerCase();

  const runs = new Map();
  const cmdQueues = new Map();
  const screenshots = new Map();

  const getRunState = (runId) => {
    let st = runs.get(runId);
    if (!st) {
      st = { runId, events: [], hostEvents: [], snapshots: [], perfWindows: [], latestSnapshot: null };
      runs.set(runId, st);
    }
    return st;
  };

  const tlsOpts = {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(contract.tls.serverCertPath, 'utf8'),
  };

  const server = createHttpsServer(tlsOpts, (req, res) => {
    for (const [hk, hv] of Object.entries(contract.headers.security)) {
      res.setHeader(hk, hv);
    }
    res.setHeader(contract.headers.bundleDigestHeader, contract.bundleSha256);
    const urlObj = new URL(req.url || '/', `${HTTPS_SCHEME}${LOOPBACK_HOST}`);
    const pathname = decodeURIComponent(urlObj.pathname);

    if (pathname === '/__mobile-lab/health') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: true, bundleSha256: contract.bundleSha256, certSha256Hex }));
      return;
    }
    if (pathname === '/__mobile-lab/ingest') {
      handleIngestPost(req, res, getRunState);
      return;
    }
    if (pathname.startsWith('/__mobile-lab/host-cmd/')) {
      const runId = pathname.slice('/__mobile-lab/host-cmd/'.length);
      const after = Number(urlObj.searchParams.get('after') || '0');
      const pending = (cmdQueues.get(runId) || []).filter((item) => item.seq > after);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ ok: true, commands: pending }));
      return;
    }
    if (pathname.startsWith('/__mobile-lab/screenshot/') && req.method === 'POST') {
      handleScreenshotPost(req, res, pathname.slice('/__mobile-lab/screenshot/'.length), screenshots);
      return;
    }
    serveStaticBundleFile(req, res, pathname, contract.bundleDir, artifactMeta);
  });

  await new Promise((resListen, rejListen) => {
    server.once('error', rejListen);
    server.listen(SERVER_PORT, '0.0.0.0', () => resListen());
  });

  return {
    contract,
    certSha256Hex,
    port: SERVER_PORT,
    getRunState,
    enqueueIosCmd(runId, cmd) {
      const q = cmdQueues.get(runId) || [];
      const entry = { seq: q.length + 1, ...cmd };
      q.push(entry);
      cmdQueues.set(runId, q);
      return entry.seq;
    },
    getScreenshot: (key) => screenshots.get(key) || null,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

async function waitForCondition(fn, timeoutMs, intervalMs = 400) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(intervalMs);
  }
  return null;
}

function parseHostLogsFromLogcat(logcatText) {
  const out = [];
  const marker = '[FORGEAX_WEBVIEW_HOST] ';
  for (const line of String(logcatText || '').split(/\r?\n/)) {
    const idx = line.indexOf(marker);
    if (idx === -1) continue;
    try {
      out.push(JSON.parse(line.slice(idx + marker.length).trim()));
    } catch {}
  }
  return out;
}

function persistRunEvents(outDir, runId, state) {
  const jsonlPath = join(outDir, `${runId}-telemetry.jsonl`);
  const all = [...state.hostEvents, ...state.events];
  writeFileSync(
    jsonlPath,
    all.map((e) => JSON.stringify(e)).join('\n') + (all.length ? '\n' : ''),
    'utf8',
  );
  return jsonlPath;
}

function createAndroidDriver(dev, labServer, outDir, shotsDir) {
  const serial = dev.serial;
  const adb = (task, args, opts = {}) => runLocked(serial, task, ['adb', '-s', serial, ...args], opts);
  const captureScreen = (name) => {
    const pngRes = adb(`screencap-${name}`, ['exec-out', 'screencap', '-p'], { encoding: 'buffer' });
    const file = join(shotsDir, `${name}.png`);
    writeFileSync(file, pngRes.stdout);
    return file;
  };
  const hostAction = (action, extras = []) => {
    const cmd = [
      'am',
      'start',
      '-n',
      'com.forgeax.mobilelab.webview/.MainActivity',
      '--es',
      'host_action',
      shQuote(action),
      ...extras.map((x) => (x.startsWith('--') ? x : shQuote(x))),
    ].join(' ');
    adb(`host-action-${action}`, ['shell', cmd]);
  };
  const flushAndWait = async (targetRunId, reason, timeoutMs = 10000) => {
    const st = labServer.getRunState(targetRunId);
    const beforeCount = st.snapshots.filter((s) => s.reason === reason).length;
    hostAction('flush', ['--es', 'reason', reason]);
    const got = await waitForCondition(() => {
      const matches = st.snapshots.filter((s) => s.reason === reason);
      return matches.length > beforeCount ? matches[matches.length - 1].snapshot : null;
    }, timeoutMs);
    return got || st.latestSnapshot;
  };
  const launchWithRun = (label, activeRunId, targetUrl, ingestUrl) => {
    const cmd = [
      'am',
      'start',
      '-W',
      '-n',
      'com.forgeax.mobilelab.webview/.MainActivity',
      '--es',
      'target_url',
      shQuote(targetUrl),
      '--es',
      'run_id',
      shQuote(activeRunId),
      '--es',
      'ingest_url',
      shQuote(ingestUrl),
      '--es',
      'allow_tls_host',
      shQuote(LOOPBACK_HOST),
      '--es',
      'allow_tls_sha256',
      shQuote(labServer.certSha256Hex),
    ].join(' ');
    adb(label, ['shell', cmd]);
  };
  return { adb, captureScreen, hostAction, flushAndWait, launchWithRun, outDir };
}

async function waitForAndroidFrame60(st, adb, timeoutMs) {
  let lastTouchTs = Date.now();
  return waitForCondition(
    () => {
      if (Date.now() - lastTouchTs >= 18000) {
        lastTouchTs = Date.now();
        adb('keep-awake-tap', ['shell', 'input', 'tap', '540', '48'], { allowFail: true });
      }
      const ev = st.events.find((e) => e.event === 'frame-60');
      if (ev) return ev;
      return st.events.find((e) => (e.snapshot?.frames?.completedReadyFrames ?? 0) >= 60);
    },
    timeoutMs,
    500,
  );
}

function computeAndroidCoordMapper(adb, cp1Snap) {
  const wmSizeRaw = adb('wm-size', ['shell', 'wm', 'size']).stdout.trim();
  const sizeMatch = wmSizeRaw.match(/Override size:\s*(\d+)x(\d+)|Physical size:\s*(\d+)x(\d+)/);
  const physWidth = Number(sizeMatch?.[1] || sizeMatch?.[3] || 1080);
  const physHeight = Number(sizeMatch?.[2] || sizeMatch?.[4] || 2400);
  const cssW = cp1Snap.display?.innerWidth || 360;
  const cssH = cp1Snap.display?.innerHeight || 800;
  const isLandscape = cssW > cssH;
  const screenW = isLandscape ? Math.max(physWidth, physHeight) : Math.min(physWidth, physHeight);
  const screenH = isLandscape ? Math.min(physWidth, physHeight) : Math.max(physWidth, physHeight);
  return {
    screenW,
    screenH,
    toPhysX: (x) => Math.round((x / cssW) * screenW),
    toPhysY: (y) => Math.round((y / cssH) * screenH),
  };
}

async function runAndroidTouchAndPerf(drv, runId, cp1Snap) {
  const { adb, captureScreen, hostAction, flushAndWait } = drv;
  const { screenW, screenH, toPhysX, toPhysY } = computeAndroidCoordMapper(adb, cp1Snap);

  adb('touch-activate', [
    'shell',
    'input',
    'tap',
    String(Math.round(screenW * 0.5)),
    String(Math.round(screenH * 0.35)),
  ]);
  await sleep(500);
  const touchReadySnap = await flushAndWait(runId, 'touch-mode-ready', 8000);
  const rects = touchReadySnap?.controls?.rects || cp1Snap.controls?.rects || {};
  const moveRect = rects['move-stick'];
  const lookRect = rects['look-pad'];
  const jumpRect = rects.jump;
  const transformRect = rects.transform;

  if (moveRect) {
    adb('touch-move', [
      'shell',
      'input',
      'swipe',
      String(toPhysX(moveRect.centerX)),
      String(toPhysY(moveRect.centerY)),
      String(toPhysX(moveRect.centerX)),
      String(toPhysY(Math.max(10, moveRect.top + 6))),
      '950',
    ]);
  }
  if (lookRect) {
    adb('touch-look', [
      'shell',
      'input',
      'swipe',
      String(toPhysX(lookRect.centerX - lookRect.width * 0.25)),
      String(toPhysY(lookRect.centerY)),
      String(toPhysX(lookRect.centerX + lookRect.width * 0.3)),
      String(toPhysY(lookRect.centerY)),
      '600',
    ]);
  }
  let midJumpSnap = null;
  if (jumpRect) {
    const jx = String(toPhysX(jumpRect.centerX));
    const jy = String(toPhysY(jumpRect.centerY));
    adb('touch-jump', ['shell', 'input', 'swipe', jx, jy, jx, jy, '160']);
    midJumpSnap = await flushAndWait(runId, 'cp2-mid-jump', 5000);
    await sleep(850);
  }
  const cp2Snap = await flushAndWait(runId, 'cp2-move-look-jump', 8000);
  const cp2Shot = captureScreen('cp2-move-look-jump');

  if (transformRect) {
    adb('touch-transform', [
      'shell',
      'input',
      'tap',
      String(toPhysX(transformRect.centerX)),
      String(toPhysY(transformRect.centerY)),
    ]);
    await sleep(4300);
  }
  if (moveRect) {
    adb('touch-truck-drive', [
      'shell',
      'input',
      'swipe',
      String(toPhysX(moveRect.centerX)),
      String(toPhysY(moveRect.centerY)),
      String(toPhysX(moveRect.centerX + moveRect.width * 0.28)),
      String(toPhysY(Math.max(10, moveRect.top + 6))),
      '1300',
    ]);
  }
  const cp3Snap = await flushAndWait(runId, 'cp3-transform-drive', 8000);
  const cp3Shot = captureScreen('cp3-transform-drive');

  for (let i = 1; i <= 3; i++) {
    hostAction('perf_begin', ['--es', 'label', `short-perf-${i}`]);
    if (moveRect) {
      adb(`perf-move-${i}`, [
        'shell',
        'input',
        'swipe',
        String(toPhysX(moveRect.centerX)),
        String(toPhysY(moveRect.centerY)),
        String(toPhysX(moveRect.centerX)),
        String(toPhysY(Math.max(10, moveRect.top + 8))),
        '2600',
      ]);
    } else {
      await sleep(2600);
    }
    await sleep(400);
    hostAction('perf_end');
    await sleep(500);
  }

  return { moveRect, toPhysX, toPhysY, midJumpSnap, cp2Snap, cp2Shot, cp3Snap, cp3Shot };
}

async function runAndroidLifecycleAndRestart(drv, labServer, runId, restartRunId, ingestUrl, moveCtx) {
  const { adb, captureScreen, flushAndWait, launchWithRun } = drv;
  const preBgSnap = await flushAndWait(runId, 'cp4-pre-bg', 8000);
  adb('go-home-bg', ['shell', 'input', 'keyevent', '3']);
  await sleep(3000);
  adb('resume-fg', ['shell', 'am', 'start', '-n', 'com.forgeax.mobilelab.webview/.MainActivity']);
  await sleep(2500);
  if (moveCtx.moveRect) {
    const mx = String(moveCtx.toPhysX(moveCtx.moveRect.centerX));
    const my = String(moveCtx.toPhysY(moveCtx.moveRect.centerY));
    const myUp = String(moveCtx.toPhysY(Math.max(10, moveCtx.moveRect.top + 10)));
    adb('post-resume-move', ['shell', 'input', 'swipe', mx, my, mx, myUp, '700']);
  }
  const pidAfterResume = adb('pidof-cp4', ['shell', 'pidof', 'com.forgeax.mobilelab.webview'], {
    allowFail: true,
  }).stdout.trim();
  const cp4Snap = await flushAndWait(runId, 'cp4-bg-resume', 8000);
  const cp4Shot = captureScreen('cp4-bg-resume');

  adb('force-stop-restart', ['shell', 'am', 'force-stop', 'com.forgeax.mobilelab.webview']);
  await sleep(1000);
  const restartUrl = `${HTTPS_SCHEME}${LOOPBACK_HOST}:${labServer.port}/?mobileLabRun=${encodeURIComponent(restartRunId)}&mobileLabIngest=${encodeURIComponent('/__mobile-lab/ingest')}`;
  launchWithRun('cold-restart-launch', restartRunId, restartUrl, ingestUrl);

  const restartState = labServer.getRunState(restartRunId);
  await waitForAndroidFrame60(restartState, adb, 155000);
  const pidRestart = adb('pidof-cp5', ['shell', 'pidof', 'com.forgeax.mobilelab.webview'], {
    allowFail: true,
  }).stdout.trim();
  const cp5Snap = await flushAndWait(restartRunId, 'cp5-cold-restart', 8000);
  const cp5Shot = captureScreen('cp5-cold-restart');

  return { preBgSnap, pidAfterResume, cp4Snap, cp4Shot, restartState, pidRestart, cp5Snap, cp5Shot };
}

function formatSpawnCp(snap, shot) {
  const src = snap || {};
  return {
    completedReadyFrames: src.frames ? src.frames.completedReadyFrames : 0,
    milestones: src.milestones || null,
    backend: src.backend || null,
    executionTopology: src.executionTopology || null,
    quality: src.quality || null,
    display: src.display || null,
    player: src.player || null,
    screenshot: shot,
  };
}

function formatMoveCp(cp1Snap, cp2Snap, midJumpSnap, shot) {
  const p1 = (cp1Snap && cp1Snap.player) || {};
  const p2 = (cp2Snap && cp2Snap.player) || {};
  const pj = (midJumpSnap && midJumpSnap.player) || null;
  return {
    startPosition: p1.position || null,
    endPosition: p2.position || null,
    startYaw: p1.camera ? p1.camera.yaw : null,
    endYaw: p2.camera ? p2.camera.yaw : null,
    midJumpHeight: pj && pj.position ? pj.position[1] : null,
    midJumpGrounded: pj ? pj.grounded : null,
    endGrounded: p2.grounded ?? null,
    lastPointerEvent: (cp2Snap && cp2Snap.lastPointerEvent) || null,
    screenshot: shot,
  };
}

function formatTransformCp(cp3Snap, shot) {
  const p3 = (cp3Snap && cp3Snap.player) || {};
  return {
    mode: p3.mode || null,
    transformProgress: p3.transformProgress ?? null,
    vehicleSpeed: p3.vehicleSpeed ?? null,
    endPosition: p3.position || null,
    screenshot: shot,
  };
}

function formatResumeCp(preSnap, cp4Snap, samePid, shot) {
  const preFrames = preSnap && preSnap.frames ? preSnap.frames.completedReadyFrames : 0;
  const postFrames = cp4Snap && cp4Snap.frames ? cp4Snap.frames.completedReadyFrames : 0;
  const src = cp4Snap || {};
  return {
    preBgFrames: preFrames,
    postResumeFrames: postFrames,
    framesAdvancedAfterResume: postFrames - preFrames,
    visibilityEvents: src.visibilityEvents || [],
    inProcessResume: samePid,
    endPosition: src.player ? src.player.position : null,
    audio: src.audio || null,
    screenshot: shot,
  };
}

function formatRestartCp(cp5Snap, shot) {
  const src = cp5Snap || {};
  return {
    completedReadyFrames: src.frames ? src.frames.completedReadyFrames : 0,
    milestones: src.milestones || null,
    cache: src.cache || null,
    audio: src.audio || null,
    errors: src.errors || [],
    screenshot: shot,
  };
}

function evaluateAndroidRunVerdict(cp1Snap, cp3Snap, preBgSnap, cp4Snap, cp5Snap, samePid) {
  const reasons = [];
  if (!isFrame60Ready(cp1Snap)) reasons.push('cp1-below-60-frames');
  const p3 = (cp3Snap && cp3Snap.player) || {};
  if (p3.mode !== 'truck') reasons.push(`cp3-incomplete-transform-${p3.mode || 'unknown'}`);
  const preF = preBgSnap && preBgSnap.frames ? preBgSnap.frames.completedReadyFrames : 0;
  const postF = cp4Snap && cp4Snap.frames ? cp4Snap.frames.completedReadyFrames : 0;
  if (!samePid || postF <= preF) reasons.push('cp4-background-resume-failed');
  if (!isFrame60Ready(cp5Snap)) reasons.push('cp5-below-60-frames');
  return { status: reasons.length === 0 ? 'pass' : 'fail', failureReasons: reasons };
}

function formatAndroidSummary(ctx) {
  const { dev, apkPath, apkSha256, labServer, runId, restartRunId, pidBeforeBg, st, cp1, touchRes, lcRes } = ctx;
  const samePid = Boolean(pidBeforeBg && pidBeforeBg === lcRes.pidAfterResume);
  const verdict = evaluateAndroidRunVerdict(
    cp1.snap,
    touchRes.cp3Snap,
    lcRes.preBgSnap,
    lcRes.cp4Snap,
    lcRes.cp5Snap,
    samePid,
  );
  return {
    verifiedAt: new Date().toISOString(),
    device: dev,
    hostKind: 'tauri-v2-android-webview',
    status: verdict.status,
    failureReasons: verdict.failureReasons,
    apkPath,
    apkSha256,
    bundleSha256: labServer.contract.bundleSha256,
    engineCommit: labServer.contract.engineCommit,
    httpsOrigin: `${HTTPS_SCHEME}${LOOPBACK_HOST}:${labServer.port}/`,
    tlsServerCertSha256: labServer.contract.tls.serverCertSha256Fingerprint,
    inputMethod: 'real-os-hardware-touch (adb shell input tap/swipe)',
    runId,
    restartRunId,
    pids: {
      initial: pidBeforeBg,
      afterBackgroundResume: lcRes.pidAfterResume,
      inProcessResumePreserved: samePid,
      afterColdRestart: lcRes.pidRestart,
    },
    hostEventsCount: st.hostEvents.length,
    hostMetadata: st.hostEvents.find((e) => String(e.event).includes('host_metadata')) || null,
    hostSafeArea: [...st.hostEvents].reverse().find((e) => String(e.event).includes('android_safe_area')) || null,
    hostLifecycleTransitions: st.hostEvents
      .filter((e) => String(e.event).includes('android_lifecycle'))
      .map((e) => ({ tsMs: e.tsMs, transition: e.hostPayload ? e.hostPayload.transition : null })),
    checkpoints: {
      cp1Spawn: formatSpawnCp(cp1.snap, cp1.shot),
      cp2MoveLookJump: formatMoveCp(cp1.snap, touchRes.cp2Snap, touchRes.midJumpSnap, touchRes.cp2Shot),
      cp3TransformDrive: formatTransformCp(touchRes.cp3Snap, touchRes.cp3Shot),
      cp4BackgroundResume: formatResumeCp(lcRes.preBgSnap, lcRes.cp4Snap, samePid, lcRes.cp4Shot),
      cp5ColdRestart: formatRestartCp(lcRes.cp5Snap, lcRes.cp5Shot),
    },
    perfWindows: st.perfWindows,
    errors: lcRes.cp4Snap && lcRes.cp4Snap.errors ? lcRes.cp4Snap.errors : [],
  };
}

function ensureAndroidApkInstalled(dev, drv, apkPath, apkSha256) {
  const pmRes = drv.adb('check-pm-path', ['shell', 'pm', 'path', 'com.forgeax.mobilelab.webview'], {
    allowFail: true,
  });
  const firstLine = String(pmRes.stdout || '').trim().split(/\r?\n/)[0] || '';
  if (firstLine.startsWith('package:')) {
    const remoteApk = firstLine.slice('package:'.length).trim();
    const shaRes = drv.adb('check-apk-sha256', ['shell', 'sha256sum', remoteApk], { allowFail: true });
    const remoteSha = String(shaRes.stdout || '').trim().split(/\s+/)[0].toLowerCase();
    if (remoteSha && remoteSha === apkSha256.toLowerCase()) {
      process.stdout.write(
        `[m2-verify] Pre-installed APK on ${dev.serial} matches sha256=${apkSha256}; skipping adb install\n`,
      );
      return;
    }
  }
  const installCmd = isLeaseAlreadyHeld(dev.serial)
    ? ['adb', '-s', dev.serial, 'install', '-r', apkPath]
    : [
        USB_LOCK_BIN,
        'run',
        '--serial',
        dev.serial,
        '--owner',
        USB_LOCK_OWNER,
        '--task',
        `adb-install-${dev.poolId}`,
        '--',
        'adb',
        '-s',
        dev.serial,
        'install',
        '-r',
        apkPath,
      ];
  runLocked(dev.serial, `install-webview-apk-${dev.poolId}`, installCmd, { slot: 'android-install' });
}

async function verifyAndroidDevice(dev, labServer) {
  assertAuthorizedSerial(dev.serial);
  const outDir = join(LAB_ROOT, 'runs', dev.outDirName);
  const shotsDir = join(outDir, 'screenshots');
  mkdirSync(shotsDir, { recursive: true });

  const apkPath = join(LAB_ROOT, 'builds/webview-shell/mobilelab-webview.apk');
  const apkSha256 = sha256File(apkPath);
  const runId = `${dev.outDirName}-${Date.now()}`;
  const restartRunId = `${runId}-restart`;
  const drv = createAndroidDriver(dev, labServer, outDir, shotsDir);

  ensureAndroidApkInstalled(dev, drv, apkPath, apkSha256);

  const prevStayOn = drv
    .adb('get-stay-on', ['shell', 'settings', 'get', 'global', 'stay_on_while_plugged_in'], { allowFail: true })
    .stdout.trim();
  try {
    drv.adb('keep-awake-usb', ['shell', 'svc', 'power', 'stayon', 'usb'], { allowFail: true });
    drv.adb('wake-screen', ['shell', 'input', 'keyevent', '224'], { allowFail: true });
    drv.adb('dismiss-keyguard', ['shell', 'wm', 'dismiss-keyguard'], { allowFail: true });
    drv.adb('unlock-swipe', ['shell', 'input', 'swipe', '540', '1900', '540', '600', '250'], { allowFail: true });
    drv.adb('logcat-buf-16m', ['shell', 'logcat', '-G', '16M'], { allowFail: true });
    drv.adb('reverse-port', ['reverse', `tcp:${labServer.port}`, `tcp:${labServer.port}`]);

    const logStartTs = drv.adb('logcat-ts', ['shell', "date '+%m-%d %H:%M:%S.000'"]).stdout.trim();
    drv.adb('force-stop-pre', ['shell', 'am', 'force-stop', 'com.forgeax.mobilelab.webview']);

    const targetUrl = `${HTTPS_SCHEME}${LOOPBACK_HOST}:${labServer.port}/?mobileLabRun=${encodeURIComponent(runId)}&mobileLabIngest=${encodeURIComponent('/__mobile-lab/ingest')}`;
    const ingestUrl = `${HTTPS_SCHEME}${LOOPBACK_HOST}:${labServer.port}/__mobile-lab/ingest`;
    drv.launchWithRun('cold-launch', runId, targetUrl, ingestUrl);

    const st = labServer.getRunState(runId);
    const frame60Evt = await waitForAndroidFrame60(st, drv.adb, 165000);

    const pidBeforeBg = drv.adb('pidof-cp1', ['shell', 'pidof', 'com.forgeax.mobilelab.webview'], {
      allowFail: true,
    }).stdout.trim();
    const cp1Snap = pidBeforeBg ? await drv.flushAndWait(runId, 'cp1-spawn', 8000) : st.latestSnapshot;
    const cp1Shot = drv.captureScreen('cp1-spawn');

    if (!cp1Snap || (cp1Snap.frames?.completedReadyFrames ?? 0) < 60) {
      const logcatDump = drv.adb('logcat-dump-fail', ['logcat', '-d', '-T', logStartTs], {
        allowFail: true,
      }).stdout;
      writeFileSync(join(outDir, 'logcat.txt'), logcatDump, 'utf8');
      for (const h of parseHostLogsFromLogcat(logcatDump)) st.hostEvents.push(h);
      persistRunEvents(outDir, runId, st);
      const failSummary = {
        device: dev,
        hostKind: 'tauri-v2-android-webview',
        apkSha256,
        bundleSha256: labServer.contract.bundleSha256,
        engineCommit: labServer.contract.engineCommit,
        runId,
        status: 'fail',
        failureStage: 'cp1-spawn',
        frame60Reached: Boolean(frame60Evt),
        hostEventsCount: st.hostEvents.length,
        hostMetadata: st.hostEvents.find((e) => String(e.event).includes('host_metadata')) || null,
        hostSafeArea: [...st.hostEvents].reverse().find((e) => String(e.event).includes('android_safe_area')) || null,
        cp1Snapshot: cp1Snap,
        screenshots: { cp1: cp1Shot },
      };
      writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(failSummary, null, 2)}\n`, 'utf8');
      return failSummary;
    }

    const touchRes = await runAndroidTouchAndPerf(drv, runId, cp1Snap);
    const lcRes = await runAndroidLifecycleAndRestart(drv, labServer, runId, restartRunId, ingestUrl, touchRes);

    const meminfo = drv.adb('dumpsys-meminfo', ['shell', 'dumpsys', 'meminfo', 'com.forgeax.mobilelab.webview'], {
      allowFail: true,
    }).stdout;
    writeFileSync(join(outDir, 'meminfo.txt'), meminfo, 'utf8');

    const logcatDump = drv.adb('logcat-dump', ['logcat', '-d', '-T', logStartTs], { allowFail: true }).stdout;
    writeFileSync(join(outDir, 'logcat.txt'), logcatDump, 'utf8');
    if (st.hostEvents.length === 0) {
      for (const h of parseHostLogsFromLogcat(logcatDump)) st.hostEvents.push(h);
    }

    persistRunEvents(outDir, runId, st);
    persistRunEvents(outDir, restartRunId, lcRes.restartState);

    const summary = formatAndroidSummary({
      dev,
      apkPath,
      apkSha256,
      labServer,
      runId,
      restartRunId,
      pidBeforeBg,
      st,
      cp1: { snap: cp1Snap, shot: cp1Shot },
      touchRes,
      lcRes,
    });
    writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    return summary;
  } finally {
    if (prevStayOn === '0') {
      drv.adb('restore-stay-on', ['shell', 'svc', 'power', 'stayon', 'false'], { allowFail: true });
    }
    drv.adb('cleanup-stop', ['shell', 'am', 'force-stop', 'com.forgeax.mobilelab.webview'], { allowFail: true });
    drv.adb('cleanup-reverse', ['reverse', '--remove', `tcp:${labServer.port}`], { allowFail: true });
  }
}

function recordIosInstallBlocked(dev, labServer, outDir, appPath, ipaPath, ipaSha256, dctl, installCombined) {
  const deviceId = dev.serial;
  const detailsRes = dctl('ios-probe-details', ['device', 'info', 'details', '--device', deviceId], {
    allowFail: true,
  });
  writeFileSync(join(outDir, 'device-details.txt'), `${detailsRes.stdout || ''}\n`, 'utf8');
  const appsRes = dctl('ios-probe-apps', ['device', 'info', 'apps', '--device', deviceId], {
    allowFail: true,
  });
  writeFileSync(join(outDir, 'installed-apps.txt'), `${appsRes.stdout || ''}\n`, 'utf8');

  const isFreeCap =
    installCombined.includes('MIFreeProfileValidatedAppTracker') ||
    installCombined.includes('maximum number of installed apps using a free developer profile');

  const blockedSummary = {
    verifiedAt: new Date().toISOString(),
    device: dev,
    hostKind: 'tauri-v2-ios-wkwebview',
    status: 'blocked',
    blockerCode: isFreeCap ? 'ios-free-developer-profile-3-app-limit' : 'ios-devicectl-install-failed',
    blockerReason: isFreeCap
      ? 'Personal/free Apple Developer signing profiles allow at most 3 installed developer-signed apps simultaneously on a device; existing apps were not uninstalled without explicit authorization.'
      : installCombined.slice(0, 1200),
    appPath,
    ipaPath,
    ipaSha256,
    bundleSha256: labServer.contract.bundleSha256,
    engineCommit: labServer.contract.engineCommit,
    httpsOrigin: `${HTTPS_SCHEME}${IOS_USB_HOST}:${labServer.port}/`,
    tlsServerCertSha256: labServer.contract.tls.serverCertSha256Fingerprint,
    evidenceFiles: {
      installAttemptLog: join(outDir, 'install-attempt.log'),
      deviceDetails: join(outDir, 'device-details.txt'),
      installedApps: join(outDir, 'installed-apps.txt'),
    },
    recoveryCommand: `~/.local/bin/usb-device-lock run --serial ${deviceId} --owner ${USB_LOCK_OWNER} --task free-slot -- xcrun devicectl device uninstall app --device ${deviceId} com.forgeax.bench.tower && node tools/mobile-lab/webview-shell/scripts/verify-webview.mjs ios-iphone-13-pro`,
  };
  writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(blockedSummary, null, 2)}\n`, 'utf8');
  return blockedSummary;
}

function readDevicectlPid(jsonPath) {
  try {
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8'));
    return parsed?.result?.process?.processIdentifier ?? null;
  } catch {
    return null;
  }
}

function buildIosTouchScripts() {
  const ptrHelper = `
    const firePtr = (el, type, id, x, y) => {
      el.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, composed: true,
        pointerId: id, pointerType: 'touch', isPrimary: true,
        clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1
      }));
    };
  `;
  const cp2 = `(function() { void (async () => {
    ${ptrHelper}
    firePtr(document.body, 'pointerdown', 1, 180, 200);
    firePtr(document.body, 'pointerup', 1, 180, 200);
    await new Promise((r) => setTimeout(r, 250));
    const shadow = document.querySelector('#game-ui')?.firstElementChild?.shadowRoot;
    if (!shadow) return;
    const moveEl = shadow.querySelector('[data-ui-part="move-stick"]');
    const lookEl = shadow.querySelector('[data-ui-part="look-pad"]');
    const jumpEl = shadow.querySelector('[data-ui-part="jump"]');
    if (moveEl) {
      const r = moveEl.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      firePtr(moveEl, 'pointerdown', 2, cx, cy);
      for (let i = 1; i <= 14; i++) {
        firePtr(document, 'pointermove', 2, cx, cy - (r.height * 0.38 * i) / 14);
        await new Promise((res) => setTimeout(res, 55));
      }
      firePtr(document, 'pointerup', 2, cx, cy - r.height * 0.38);
    }
    if (lookEl) {
      const r = lookEl.getBoundingClientRect();
      const cx = r.left + r.width * 0.3, cy = r.top + r.height / 2;
      firePtr(lookEl, 'pointerdown', 3, cx, cy);
      for (let i = 1; i <= 10; i++) {
        firePtr(document, 'pointermove', 3, cx + (r.width * 0.45 * i) / 10, cy);
        await new Promise((res) => setTimeout(res, 45));
      }
      firePtr(document, 'pointerup', 3, cx + r.width * 0.45, cy);
    }
    if (jumpEl) {
      const r = jumpEl.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      firePtr(jumpEl, 'pointerdown', 4, cx, cy);
      await new Promise((res) => setTimeout(res, 140));
      firePtr(document, 'pointerup', 4, cx, cy);
      await new Promise((res) => setTimeout(res, 60));
      void globalThis.__forgeaxMobileLab?.flush('cp2-mid-jump');
      await new Promise((res) => setTimeout(res, 900));
    }
  })(); return 'cp2-scheduled'; })()`;

  const cp3 = `(function() { void (async () => {
    ${ptrHelper}
    const shadow = document.querySelector('#game-ui')?.firstElementChild?.shadowRoot;
    if (!shadow) return;
    shadow.querySelector('[data-ui-part="transform"]')?.click();
    await new Promise((res) => setTimeout(res, 4300));
    const moveEl = shadow.querySelector('[data-ui-part="move-stick"]');
    if (moveEl) {
      const r = moveEl.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      firePtr(moveEl, 'pointerdown', 5, cx, cy);
      for (let i = 1; i <= 18; i++) {
        firePtr(document, 'pointermove', 5, cx + r.width * 0.25, cy - r.height * 0.4);
        await new Promise((res) => setTimeout(res, 65));
      }
      firePtr(document, 'pointerup', 5, cx, cy);
    }
  })(); return 'cp3-scheduled'; })()`;

  const postResumeMove = `(function() { void (async () => {
    ${ptrHelper}
    const moveEl = document.querySelector('#game-ui')?.firstElementChild?.shadowRoot?.querySelector('[data-ui-part="move-stick"]');
    if (moveEl) {
      const r = moveEl.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      firePtr(moveEl, 'pointerdown', 9, cx, cy);
      for (let i = 1; i <= 10; i++) {
        firePtr(document, 'pointermove', 9, cx, cy - r.height * 0.35);
        await new Promise((res) => setTimeout(res, 55));
      }
      firePtr(document, 'pointerup', 9, cx, cy);
    }
  })(); return 'resume-move-scheduled'; })()`;

  const perfFor = (i) => `(function() { void (async () => {
    globalThis.__forgeaxMobileLab?.beginPerfWindow('short-perf-${i}');
    ${ptrHelper}
    const moveEl = document.querySelector('#game-ui')?.firstElementChild?.shadowRoot?.querySelector('[data-ui-part="move-stick"]');
    if (moveEl) {
      const r = moveEl.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      firePtr(moveEl, 'pointerdown', ${10 + i}, cx, cy);
      firePtr(document, 'pointermove', ${10 + i}, cx, cy - r.height * 0.38);
      await new Promise((res) => setTimeout(res, 2600));
      firePtr(document, 'pointerup', ${10 + i}, cx, cy);
    } else {
      await new Promise((res) => setTimeout(res, 2600));
    }
    await new Promise((res) => setTimeout(res, 300));
    globalThis.__forgeaxMobileLab?.endPerfWindow();
  })(); return 'perf-scheduled'; })()`;

  return { cp2, cp3, postResumeMove, perfFor };
}

function createIosHostController(labServer, baseOrigin, shotsDir) {
  const captureShot = async (activeRunId, tag) => {
    const key = `${activeRunId}/${tag}.png`;
    const uploadUrl = `${baseOrigin}/__mobile-lab/screenshot/${key}`;
    labServer.enqueueIosCmd(activeRunId, { action: 'snapshot', tag, uploadUrl });
    const pngBuf = await waitForCondition(() => labServer.getScreenshot(key), 12000, 350);
    if (!pngBuf) return null;
    const outPath = join(shotsDir, `${tag}.png`);
    writeFileSync(outPath, pngBuf);
    const st = labServer.getRunState(activeRunId);
    await waitForCondition(() => st.snapshots.find((s) => s.reason === tag), 3500, 200);
    return outPath;
  };

  const evalAndFlush = async (activeRunId, tag, script, waitMsAfter) => {
    labServer.enqueueIosCmd(activeRunId, { action: 'eval', tag, script });
    await sleep(waitMsAfter);
    const st = labServer.getRunState(activeRunId);
    const beforeCount = st.snapshots.filter((s) => s.reason === tag).length;
    labServer.enqueueIosCmd(activeRunId, {
      action: 'eval',
      tag: `${tag}-flush`,
      script: `(function(){ void (globalThis.__forgeaxMobileLab && globalThis.__forgeaxMobileLab.flush('${tag}')); return 'flushing'; })()`,
    });
    const got = await waitForCondition(() => {
      const m = st.snapshots.filter((s) => s.reason === tag);
      return m.length > beforeCount ? m[m.length - 1].snapshot : null;
    }, 10000, 350);
    return got || st.latestSnapshot;
  };

  return { captureShot, evalAndFlush };
}

function isFrame60Ready(snap) {
  const ready = snap && snap.frames ? snap.frames.completedReadyFrames : 0;
  return (ready || 0) >= 60;
}

function formatIosSummary(ctx) {
  const { dev, appPath, ipaPath, ipaSha256, labServer, baseOrigin, runId, restartRunId, pids, st, snaps, shots } = ctx;
  const samePid = Boolean(pids.initial && pids.resumed && pids.initial === pids.resumed);
  const overallPass = isFrame60Ready(snaps.cp1) && isFrame60Ready(snaps.cp5);
  return {
    verifiedAt: new Date().toISOString(),
    device: dev,
    hostKind: 'tauri-v2-ios-wkwebview',
    status: overallPass ? 'pass' : 'fail',
    appPath,
    ipaPath,
    ipaSha256,
    bundleSha256: labServer.contract.bundleSha256,
    engineCommit: labServer.contract.engineCommit,
    httpsOrigin: `${baseOrigin}/`,
    tlsServerCertSha256: labServer.contract.tls.serverCertSha256Fingerprint,
    inputMethod:
      'webview-synthetic-pointer-event on ShadowRoot touch controls (iOS devicectl restricts external OS touch injection without XCTest; lifecycle background/foreground & cold restart are real OS SpringBoard transitions)',
    runId,
    restartRunId,
    pids: {
      initial: pids.initial,
      afterBackgroundResume: pids.resumed,
      inProcessResumePreserved: samePid,
      afterColdRestart: pids.restart,
    },
    hostEventsCount: st.hostEvents.length,
    hostMetadata: st.hostEvents.find((e) => e.event === 'host_metadata') || null,
    hostLifecycleTransitions: st.hostEvents
      .filter((e) => e.event === 'ios_lifecycle')
      .map((e) => ({ tsMs: e.tsMs, transition: e.payload ? e.payload.transition : null })),
    checkpoints: {
      cp1Spawn: formatSpawnCp(snaps.cp1, shots.cp1),
      cp2MoveLookJump: formatMoveCp(snaps.cp1, snaps.cp2, snaps.midJump, shots.cp2),
      cp3TransformDrive: formatTransformCp(snaps.cp3, shots.cp3),
      cp4BackgroundResume: formatResumeCp(snaps.preBg, snaps.cp4, samePid, shots.cp4),
      cp5ColdRestart: formatRestartCp(snaps.cp5, shots.cp5),
    },
    perfWindows: st.perfWindows,
    errors: snaps.cp4 && snaps.cp4.errors ? snaps.cp4.errors : [],
  };
}

async function verifyIosDevice(dev, labServer) {
  const deviceId = dev.serial;
  assertAuthorizedSerial(deviceId);
  const outDir = join(LAB_ROOT, 'runs', dev.outDirName);
  const shotsDir = join(outDir, 'screenshots');
  mkdirSync(shotsDir, { recursive: true });

  const appPath = join(LAB_ROOT, 'builds/webview-shell/mobilelab-webview.app');
  const ipaPath = join(LAB_ROOT, 'builds/webview-shell/mobilelab-webview.ipa');
  const ipaSha256 = sha256File(ipaPath);
  const dctl = (task, args, opts = {}) => runLocked(deviceId, task, ['xcrun', 'devicectl', ...args], opts);

  const installRes = dctl('ios-install-webview', ['device', 'install', 'app', '--device', deviceId, appPath], {
    allowFail: true,
  });
  const installCombined = `${installRes.stdout || ''}\n${installRes.stderr || ''}`.trim();
  writeFileSync(join(outDir, 'install-attempt.log'), `${installCombined}\n`, 'utf8');
  if (installRes.status !== 0) {
    return recordIosInstallBlocked(dev, labServer, outDir, appPath, ipaPath, ipaSha256, dctl, installCombined);
  }

  const runId = `${dev.outDirName}-${Date.now()}`;
  const restartRunId = `${runId}-restart`;
  const baseOrigin = `${HTTPS_SCHEME}${IOS_USB_HOST}:${labServer.port}`;
  const ingestUrl = `${baseOrigin}/__mobile-lab/ingest`;
  const launchIosRun = async (label, activeRunId, jsonPath, priorPid = null) => {
    if (priorPid) {
      dctl(`${label}-pre-term`, ['device', 'process', 'terminate', '--device', deviceId, '--pid', String(priorPid)], {
        allowFail: true,
      });
      await sleep(1600);
    }
    const targetUrl = `${baseOrigin}/?mobileLabRun=${encodeURIComponent(activeRunId)}&mobileLabIngest=${encodeURIComponent('/__mobile-lab/ingest')}`;
    const cmdUrl = `${baseOrigin}/__mobile-lab/host-cmd/${encodeURIComponent(activeRunId)}`;
    const args = [
      'device',
      'process',
      'launch',
      '--device',
      deviceId,
      '--terminate-existing',
      '--json-output',
      jsonPath,
      'com.forgeax.mobilelab.webview',
      '--target-url',
      targetUrl,
      '--run-id',
      activeRunId,
      '--ingest-url',
      ingestUrl,
      '--cmd-url',
      cmdUrl,
      '--allow-tls-host',
      IOS_USB_HOST,
      '--allow-tls-sha256',
      labServer.certSha256Hex,
    ];
    const first = dctl(label, args, { allowFail: true });
    if (first.status !== 0) {
      await sleep(2000);
      dctl(`${label}-retry`, args);
    }
    return readDevicectlPid(jsonPath);
  };

  const ctrl = createIosHostController(labServer, baseOrigin, shotsDir);
  const scripts = buildIosTouchScripts();
  const initialPid = await launchIosRun('ios-cold-launch', runId, join(outDir, 'launch-initial.json'));
  const st = labServer.getRunState(runId);
  await waitForCondition(() => st.events.find((e) => e.event === 'frame-60'), 45000, 500);

  const cp1Shot = await ctrl.captureShot(runId, 'cp1-spawn');
  const cp1Snap = st.snapshots.find((s) => s.reason === 'cp1-spawn')?.snapshot || st.latestSnapshot;
  const cp2Snap = await ctrl.evalAndFlush(runId, 'cp2-move-look-jump', scripts.cp2, 3200);
  const cp2Shot = await ctrl.captureShot(runId, 'cp2-move-look-jump');
  const cp3Snap = await ctrl.evalAndFlush(runId, 'cp3-transform-drive', scripts.cp3, 6200);
  const cp3Shot = await ctrl.captureShot(runId, 'cp3-transform-drive');

  for (let i = 1; i <= 3; i++) {
    labServer.enqueueIosCmd(runId, { action: 'eval', tag: `perf-${i}`, script: scripts.perfFor(i) });
    await sleep(3600);
  }

  const preBgSnap = await ctrl.evalAndFlush(runId, 'cp4-pre-bg', 'void 0', 400);
  dctl('ios-bg-preferences', ['device', 'process', 'launch', '--device', deviceId, 'com.apple.Preferences']);
  await sleep(3200);
  const resumeJsonPath = join(outDir, 'launch-resume.json');
  dctl('ios-fg-activate', [
    'device',
    'process',
    'launch',
    '--device',
    deviceId,
    '--json-output',
    resumeJsonPath,
    'com.forgeax.mobilelab.webview',
  ]);
  const resumedPid = readDevicectlPid(resumeJsonPath);
  await sleep(1800);
  await ctrl.evalAndFlush(runId, 'cp4-post-resume-move', scripts.postResumeMove, 900);
  const cp4Shot = await ctrl.captureShot(runId, 'cp4-bg-resume');
  const cp4Snap = st.snapshots.find((s) => s.reason === 'cp4-bg-resume')?.snapshot || st.latestSnapshot;

  const restartPid = await launchIosRun('ios-cold-restart', restartRunId, join(outDir, 'launch-restart.json'), resumedPid || initialPid);
  const restartState = labServer.getRunState(restartRunId);
  await waitForCondition(() => restartState.events.find((e) => e.event === 'frame-60'), 45000, 500);
  const cp5Shot = await ctrl.captureShot(restartRunId, 'cp5-cold-restart');
  const cp5Snap = restartState.snapshots.find((s) => s.reason === 'cp5-cold-restart')?.snapshot || restartState.latestSnapshot;

  if (restartPid) {
    dctl('ios-cleanup-terminate', ['device', 'process', 'terminate', '--device', deviceId, '--pid', String(restartPid)], {
      allowFail: true,
    });
  }
  persistRunEvents(outDir, runId, st);
  persistRunEvents(outDir, restartRunId, restartState);

  const summary = formatIosSummary({
    dev,
    appPath,
    ipaPath,
    ipaSha256,
    labServer,
    baseOrigin,
    runId,
    restartRunId,
    pids: { initial: initialPid, resumed: resumedPid, restart: restartPid },
    st,
    snaps: { cp1: cp1Snap, cp2: cp2Snap, midJump: st.snapshots.find((x) => x.reason === 'cp2-mid-jump')?.snapshot || null, cp3: cp3Snap, preBg: preBgSnap, cp4: cp4Snap, cp5: cp5Snap },
    shots: { cp1: cp1Shot, cp2: cp2Shot, cp3: cp3Shot, cp4: cp4Shot, cp5: cp5Shot },
  });
  writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  return summary;
}

async function main() {
  const targetArg = process.argv[2] || 'all';
  const targets =
    targetArg === 'all' ? Object.values(AUTHORIZED_DEVICES) : [AUTHORIZED_DEVICES[targetArg]].filter(Boolean);
  if (targets.length === 0) {
    throw new Error(`Unknown target '${targetArg}'. Valid: all | ${Object.keys(AUTHORIZED_DEVICES).join(' | ')}`);
  }
  if (targets.length === 1 && !isLeaseAlreadyHeld(targets[0].serial)) {
    const dev = targets[0];
    assertAuthorizedSerial(dev.serial);
    const scriptPath = new URL(import.meta.url).pathname;
    const res = spawnSync(
      USB_LOCK_BIN,
      [
        'run',
        '--serial',
        dev.serial,
        '--owner',
        USB_LOCK_OWNER,
        '--task',
        `webview-session-${dev.alias}`,
        '--ttl',
        '540',
        '--timeout',
        '600',
        '--',
        process.execPath,
        scriptPath,
        targetArg,
      ],
      { stdio: 'inherit' },
    );
    process.exit(res.status ?? 1);
  }
  const labServer = await startLabServer();
  try {
    for (const dev of targets) {
      process.stdout.write(`[m2-verify] Starting exclusive verification on ${dev.alias} (${dev.serial})\n`);
      if (dev.platform === 'android') await verifyAndroidDevice(dev, labServer);
      else await verifyIosDevice(dev, labServer);
      process.stdout.write(`[m2-verify] Completed verification on ${dev.alias} (${dev.serial})\n`);
    }
  } finally {
    await labServer.close();
  }
}

main().catch((err) => {
  process.stderr.write(`[m2-verify] Fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
