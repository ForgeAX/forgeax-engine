import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import WebSocket from 'ws';
import {
  assertAuthorizedTarget,
  DEFAULT_OWNER,
  DEFAULT_USB_LOCK_BIN,
  runWithDeviceLock,
} from '../devices/pool.mjs';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const LOOPBACK_HOST = ['127', '0', '0', '1'].join('.');

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function allocateFreeTcpPort() {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, LOOPBACK_HOST, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function deviceReversePortForSerial(serial) {
  let hash = 0;
  for (let i = 0; i < serial.length; i++) {
    hash = (hash * 33 + serial.charCodeAt(i)) % 900;
  }
  return 18500 + hash;
}

function httpGetJson(port, path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: LOOPBACK_HOST,
        port,
        path,
        method,
        timeout: 4000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`CDP HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.once('error', reject);
    req.once('timeout', () => {
      req.destroy(new Error('CDP HTTP timeout'));
    });
    req.end();
  });
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl, { handshakeTimeout: 8000 });
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (data) => {
      try {
        const msg = JSON.parse(String(data));
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error)
            entry.reject(new Error(`CDP ${msg.error.message || JSON.stringify(msg.error)}`));
          else entry.resolve(msg.result);
        }
      } catch {
        // ignore malformed frames
      }
    });
    this.ws.on('close', () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout calling ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expression, timeoutMs = 15000) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression: `(async () => { const v = await (${expression}); return JSON.stringify(v ?? null); })()`,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs,
    );
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval failed';
      throw new Error(`CDP eval exception: ${desc}`);
    }
    const raw = res?.result?.value;
    return typeof raw === 'string' ? JSON.parse(raw) : null;
  }

  close() {
    if (!this.ws) return;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }
}

function assertInsideActiveLease(serial) {
  assertAuthorizedTarget(serial);
  if (process.env.USB_DEVICE_SERIAL !== serial || !process.env.USB_LEASE_TOKEN) {
    throw new Error(
      `Refusing direct adb access to ${serial} without active usb-device-lock lease environment.`,
    );
  }
}

function adbSync(serial, args, options = {}) {
  assertInsideActiveLease(serial);
  return execFileSync('adb', ['-s', serial, ...args], {
    encoding: options.encoding ?? 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function adbAsync(serial, args) {
  assertInsideActiveLease(serial);
  const { stdout, stderr } = await execFileAsync('adb', ['-s', serial, ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout, stderr };
}

function adbSpawnHold(serial, args) {
  assertInsideActiveLease(serial);
  return spawn('adb', ['-s', serial, ...args], { stdio: 'ignore' });
}

function parseBoundsCenter(xml, pattern) {
  const regex = new RegExp(`${pattern}[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`, 'i');
  const match = regex.exec(xml);
  if (!match) return null;
  const x1 = Number.parseInt(match[1], 10);
  const y1 = Number.parseInt(match[2], 10);
  const x2 = Number.parseInt(match[3], 10);
  const y2 = Number.parseInt(match[4], 10);
  return { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) };
}

async function dismissChromeModalsIfPresent(serial) {
  const modalSelectors = [
    'resource-id="android:id/button1"',
    'resource-id="com.android.chrome:id/signin_fre_dismiss_button"',
    'resource-id="com.android.chrome:id/signin_fre_continue_button"',
    'resource-id="com.android.chrome:id/terms_accept"',
    'resource-id="com.android.chrome:id/more_button"',
    'resource-id="com.android.chrome:id/ack_button"',
    'resource-id="com.android.chrome:id/negative_button"',
    'resource-id="com.android.chrome:id/button_secondary"',
    'resource-id="com.android.chrome:id/no_thanks_button"',
    'resource-id="com.android.permissioncontroller:id/permission_deny_button"',
    'resource-id="com.lbe.security.miui:id/permission_deny_button"',
  ];
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      adbSync(serial, ['shell', 'uiautomator', 'dump', '/data/local/tmp/mlab_ui.xml']);
      const xml = adbSync(serial, ['shell', 'cat', '/data/local/tmp/mlab_ui.xml']);
      adbSync(serial, ['shell', 'rm', '-f', '/data/local/tmp/mlab_ui.xml']);
      let tapped = false;
      for (const sel of modalSelectors) {
        if (!xml.includes(sel)) continue;
        const pt = parseBoundsCenter(xml, sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        if (pt) {
          adbSync(serial, ['shell', 'input', 'tap', String(pt.x), String(pt.y)]);
          tapped = true;
          await sleepMs(1200);
          break;
        }
      }
      if (!tapped) return;
    } catch {
      return;
    }
  }
}

async function ensureScreenAwake(serial) {
  try {
    const power = adbSync(serial, ['shell', 'dumpsys', 'power']);
    if (/mWakefulness=Asleep|Display Power: state=OFF/i.test(power)) {
      adbSync(serial, ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP']);
      await sleepMs(500);
      adbSync(serial, ['shell', 'input', 'keyevent', '82']);
      await sleepMs(500);
    }
  } catch {
    // non-fatal
  }
}

function configureChromeFreBypass(serial) {
  try {
    adbSync(serial, [
      'shell',
      'echo chrome --disable-fre --no-default-browser-check --no-first-run > /data/local/tmp/chrome-command-line && chmod 644 /data/local/tmp/chrome-command-line',
    ]);
    adbSync(serial, ['shell', 'am', 'set-debug-app', '--persistent', 'com.android.chrome']);
  } catch {
    // non-fatal on restricted builds; UIAutomator modal dismissal still runs as fallback
  }
}

function clearChromeDebugAppFlag(serial) {
  try {
    adbSync(serial, ['shell', 'am', 'clear-debug-app']);
  } catch {
    // ignore
  }
}

async function waitForDevtoolsEndpoint(serial, localCdpPort, timeoutMs = 18000) {
  adbSync(serial, ['forward', `tcp:${localCdpPort}`, 'localabstract:chrome_devtools_remote']);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const versionInfo = await httpGetJson(localCdpPort, '/json/version');
      if (versionInfo?.Browser || versionInfo?.webSocketDebuggerUrl) {
        return versionInfo;
      }
    } catch {
      // socket not listening yet; check modals and retry
    }
    await dismissChromeModalsIfPresent(serial);
    await sleepMs(700);
  }
  return null;
}

async function resolveInspectablePageTarget(localCdpPort) {
  let pageTarget = null;
  try {
    pageTarget = await httpGetJson(localCdpPort, '/json/new?about:blank', 'PUT').catch(() =>
      httpGetJson(localCdpPort, '/json/new?about:blank', 'GET'),
    );
  } catch {
    pageTarget = null;
  }
  if (!pageTarget?.webSocketDebuggerUrl) {
    const list = await httpGetJson(localCdpPort, '/json/list');
    pageTarget = (Array.isArray(list) ? list : []).find(
      (t) => t.type === 'page' && t.webSocketDebuggerUrl,
    );
  }
  return pageTarget ?? null;
}

async function openChromeAndConnectCdp(serial, localCdpPort, targetUrl) {
  await ensureScreenAwake(serial);
  configureChromeFreBypass(serial);
  adbSync(serial, [
    'shell',
    'am',
    'start',
    '-n',
    'com.android.chrome/com.google.android.apps.chrome.Main',
    '-d',
    'about:blank',
  ]);
  await sleepMs(1200);
  const versionInfo = await waitForDevtoolsEndpoint(serial, localCdpPort, 18000);
  if (!versionInfo) {
    throw new Error('chrome_devtools_remote endpoint did not respond after launching Chrome');
  }

  let browserSession = null;
  if (versionInfo.webSocketDebuggerUrl) {
    try {
      browserSession = new CdpSession(versionInfo.webSocketDebuggerUrl);
      await browserSession.connect();
      await browserSession
        .send('Security.setIgnoreCertificateErrors', { ignore: true })
        .catch(() => {});
    } catch {
      browserSession = null;
    }
  }

  const pageTarget = await resolveInspectablePageTarget(localCdpPort);
  if (!pageTarget?.webSocketDebuggerUrl) {
    browserSession?.close();
    throw new Error('No inspectable Chrome page target with webSocketDebuggerUrl found');
  }

  const page = new CdpSession(pageTarget.webSocketDebuggerUrl);
  await page.connect();
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Security.enable').catch(() => {});
  await page.send('Security.setIgnoreCertificateErrors', { ignore: true }).catch(() => {});
  await page.send('Target.activateTarget', { targetId: pageTarget.id }).catch(() => {});
  await page.send('Page.navigate', { url: targetUrl });

  return {
    page,
    browserSession,
    targetId: pageTarget.id,
    closeAll: () => {
      page.close();
      browserSession?.close();
    },
  };
}

/**
 * Pure Node PNG pixel inspector (decodes IDAT via node:zlib) to verify captured
 * device screenshots contain a real rendered 3D scene rather than a blank/black/loading screen.
 */
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function unfilterPngScanline(raw, rowOff, curRow, prevRow, rowBytes, bpp) {
  const filter = raw[rowOff];
  for (let i = 0; i < rowBytes; i++) {
    const xByte = raw[rowOff + 1 + i];
    const a = i >= bpp ? curRow[i - bpp] : 0;
    const b = prevRow[i];
    const c = i >= bpp ? prevRow[i - bpp] : 0;
    let val = xByte;
    if (filter === 1) val = (xByte + a) & 0xff;
    else if (filter === 2) val = (xByte + b) & 0xff;
    else if (filter === 3) val = (xByte + ((a + b) >> 1)) & 0xff;
    else if (filter === 4) val = (xByte + paethPredictor(a, b, c)) & 0xff;
    curRow[i] = val;
  }
  prevRow.set(curRow);
}

function extractPngIdatStream(buf) {
  const idatChunks = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') idatChunks.push(buf.subarray(offset + 8, offset + 8 + len));
    else if (type === 'IEND') break;
    offset += 12 + len;
  }
  return inflateSync(Buffer.concat(idatChunks));
}

function samplePngViewportRow(curRow, xStart, xEnd, bpp, sampleBytes, stats) {
  for (let x = xStart; x < xEnd; x += 4) {
    const idx = x * bpp;
    const r = curRow[idx];
    const g = curRow[idx + sampleBytes];
    const bl = curRow[idx + sampleBytes * 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * bl;
    stats.sampled += 1;
    stats.sumLuma += luma;
    stats.sumLumaSq += luma * luma;
    stats.buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (bl >> 4));
    if (r >= 9 && r <= 14 && g >= 11 && g <= 16 && bl >= 14 && bl <= 19) stats.darkCoverPixels += 1;
    if (r > g + 25 && r > 110) stats.warmAccentPixels += 1;
    if (bl > r + 15 && bl > 70) stats.coolScenePixels += 1;
  }
}

function summarizePngViewportStats(stats, meta) {
  const meanLuma = stats.sampled > 0 ? stats.sumLuma / stats.sampled : 0;
  const variance =
    stats.sampled > 0 ? Math.max(0, stats.sumLumaSq / stats.sampled - meanLuma * meanLuma) : 0;
  const stdLuma = Math.sqrt(variance);
  const darkCoverRatio = stats.sampled > 0 ? stats.darkCoverPixels / stats.sampled : 1;
  const hasSceneColor = stats.warmAccentPixels > 5 || stats.coolScenePixels > 20;
  const looksLikeReal3dScene =
    stats.sampled > 200 &&
    stats.buckets.size >= 45 &&
    stdLuma >= 12 &&
    darkCoverRatio < 0.72 &&
    hasSceneColor;

  return {
    validPng: true,
    pixelAnalyzed: true,
    ...meta,
    sampledPixels: stats.sampled,
    distinctColorBuckets12Bit: stats.buckets.size,
    meanLuma: Number(meanLuma.toFixed(2)),
    stdLuma: Number(stdLuma.toFixed(2)),
    darkCoverRatio: Number(darkCoverRatio.toFixed(3)),
    warmAccentPixels: stats.warmAccentPixels,
    coolScenePixels: stats.coolScenePixels,
    looksLikeReal3dScene,
  };
}

function isSupportedTruecolorPng(bitDepth, colorType) {
  return (bitDepth === 8 || bitDepth === 16) && (colorType === 6 || colorType === 2);
}

export function analyzePngScreenshot(pngPath) {
  const buf = readFileSync(pngPath);
  if (buf.length < 64 || buf[0] !== 0x89 || buf[1] !== 0x50) {
    return { validPng: false, reason: 'invalid-png-header' };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  if (!isSupportedTruecolorPng(bitDepth, colorType)) {
    return { validPng: true, width, height, bytes: buf.length, pixelAnalyzed: false };
  }
  const bpp = (colorType === 6 ? 4 : 3) * (bitDepth === 16 ? 2 : 1);
  const sampleBytes = bitDepth === 16 ? 2 : 1;
  const raw = extractPngIdatStream(buf);
  const rowBytes = width * bpp;
  const stride = rowBytes + 1;
  const yStart = Math.floor(height * 0.22);
  const yEnd = Math.floor(height * 0.72);
  const xStart = Math.floor(width * 0.1);
  const xEnd = Math.floor(width * 0.9);
  const prevRow = new Uint8Array(rowBytes);
  const curRow = new Uint8Array(rowBytes);
  const stats = {
    sampled: 0,
    sumLuma: 0,
    sumLumaSq: 0,
    darkCoverPixels: 0,
    warmAccentPixels: 0,
    coolScenePixels: 0,
    buckets: new Set(),
  };

  for (let y = 0; y < yEnd && (y + 1) * stride <= raw.length; y++) {
    unfilterPngScanline(raw, y * stride, curRow, prevRow, rowBytes, bpp);
    if (y >= yStart && y % 4 === 0)
      samplePngViewportRow(curRow, xStart, xEnd, bpp, sampleBytes, stats);
  }

  return summarizePngViewportStats(stats, { width, height, bytes: buf.length });
}

function captureScreenshot(serial, outPath) {
  const pngBytes = adbSync(serial, ['exec-out', 'screencap', '-p'], { encoding: 'buffer' });
  writeFileSync(outPath, pngBytes);
  return analyzePngScreenshot(outPath);
}

async function waitForSceneReady(page, minFrames = 60, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let lastSnap = null;
  while (Date.now() < deadline) {
    try {
      lastSnap = await page.evalJson('globalThis.__forgeaxMobileLab?.snapshot?.()');
      if (lastSnap) {
        const phase = lastSnap.startup?.phase;
        if (phase === 'failed') {
          const failErr = new Error(
            `ForgeaX startup failed: ${lastSnap.startup?.message || ''} ${lastSnap.startup?.diagnostics || ''}`.trim(),
          );
          failErr.lastSnapshot = lastSnap;
          throw failErr;
        }
        if (
          lastSnap.frames?.completedReadyFrames >= minFrames &&
          (phase === 'entered' || phase === 'fading') &&
          lastSnap.player &&
          !lastSnap.player.error
        ) {
          return lastSnap;
        }
      }
    } catch (err) {
      if (String(err.message).includes('ForgeaX startup failed')) throw err;
    }
    await sleepMs(450);
  }
  const timeoutErr = new Error(
    `Timed out waiting for >=${minFrames} ready scene frames. Last state: ${JSON.stringify({
      frames: lastSnap?.frames,
      phase: lastSnap?.startup?.phase,
      errors: lastSnap?.errors,
    })}`,
  );
  timeoutErr.lastSnapshot = lastSnap;
  throw timeoutErr;
}

async function calibrateTouchMapping(serial, page, physicalScreen) {
  let snap = await page.evalJson('globalThis.__forgeaxMobileLab?.snapshot?.()');
  const screenW =
    physicalScreen?.physicalWidth ||
    Math.round(snap.display.innerWidth * snap.display.devicePixelRatio);
  const screenH =
    physicalScreen?.physicalHeight ||
    Math.round(snap.display.innerHeight * snap.display.devicePixelRatio);

  if (!snap.controls?.rects?.['look-pad'] || snap.controls.rects['look-pad'].width === 0) {
    adbSync(serial, [
      'shell',
      'input',
      'tap',
      String(Math.round(screenW * 0.5)),
      String(Math.round(screenH * 0.5)),
    ]);
    await sleepMs(400);
    snap = await page.evalJson('globalThis.__forgeaxMobileLab?.snapshot?.()');
  }

  const scale = screenW / snap.display.innerWidth;
  const estTopOffset = Math.max(
    0,
    Math.round(screenH - snap.display.innerHeight * scale - screenH * 0.04),
  );
  const lookRect = snap.controls?.rects?.['look-pad'];
  const probeCssX = lookRect?.width > 0 ? lookRect.centerX : snap.display.innerWidth * 0.78;
  const probeCssY = lookRect?.height > 0 ? lookRect.centerY : snap.display.innerHeight * 0.72;
  const tapPhysX = Math.round(probeCssX * scale);
  const tapPhysY = Math.min(
    screenH - 80,
    Math.max(120, Math.round(probeCssY * scale + estTopOffset)),
  );

  const prevAt = snap.lastPointerEvent?.atMs ?? -1;
  adbSync(serial, ['shell', 'input', 'tap', String(tapPhysX), String(tapPhysY)]);
  await sleepMs(350);
  const ptr = await page.evalJson('globalThis.__forgeaxMobileLab?.lastPointer?.()');

  let offsetX = 0;
  let offsetY = estTopOffset;
  let calibrated = false;
  if (ptr && ptr.atMs > prevAt && Number.isFinite(ptr.clientX) && Number.isFinite(ptr.clientY)) {
    offsetX = tapPhysX - ptr.clientX * scale;
    offsetY = tapPhysY - ptr.clientY * scale;
    calibrated = true;
  }

  const toPhysical = (cssX, cssY) => ({
    x: Math.max(10, Math.min(screenW - 10, Math.round(cssX * scale + offsetX))),
    y: Math.max(10, Math.min(screenH - 10, Math.round(cssY * scale + offsetY))),
  });

  return {
    calibrated,
    scale: Number(scale.toFixed(4)),
    offsetX: Number(offsetX.toFixed(1)),
    offsetY: Number(offsetY.toFixed(1)),
    screenW,
    screenH,
    rects: snap.controls?.rects ?? {},
    toPhysical,
  };
}

function planarDistance(a, b) {
  return Math.hypot((b[0] ?? 0) - (a[0] ?? 0), (b[2] ?? 0) - (a[2] ?? 0));
}

async function resolveAndroidTouchRects(page, touchMap) {
  const inspected = await page.evalJson('globalThis.__forgeaxMobileLab?.inspectControlsRects?.()');
  return inspected?.rects ?? touchMap.rects;
}

async function sampleAndroidJumpApex(serial, page, jumpPt, baseHeight) {
  let peakHeight = baseHeight;
  let observedAirborne = false;
  const jumpChild = adbSpawnHold(serial, [
    'shell',
    'input',
    'swipe',
    String(jumpPt.x),
    String(jumpPt.y),
    String(jumpPt.x),
    String(jumpPt.y),
    '320',
  ]);
  const pollStart = Date.now();
  while (Date.now() - pollStart < 1700) {
    const cur = await page.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
    const curY = cur?.position?.[1] ?? baseHeight;
    peakHeight = Math.max(peakHeight, curY);
    if (cur?.grounded === false || curY > baseHeight + 0.12) observedAirborne = true;
    if (observedAirborne && cur?.grounded === true && Date.now() - pollStart > 450) break;
    await sleepMs(75);
  }
  await new Promise((r) => {
    if (jumpChild.exitCode !== null) r();
    else jumpChild.once('close', r);
  });
  await sleepMs(250);
  const afterJump = await page.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  return { afterJump, jumpGainMeters: peakHeight - baseHeight, observedAirborne };
}

async function runCheckpoint2MoveLookJump(serial, page, touchMap, screenshotDir) {
  const rects = await resolveAndroidTouchRects(page, touchMap);
  const moveRect = rects['move-stick'];
  const lookRect = rects['look-pad'];
  const jumpRect = rects.jump;
  if (!moveRect || !lookRect || !jumpRect || moveRect.width <= 0) {
    throw new Error(`Touch controls not visible in DOM: ${JSON.stringify(rects)}`);
  }

  const before = await page.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  const lookOffset = Math.min(48, lookRect.width * 0.32);
  const lookStart = touchMap.toPhysical(lookRect.centerX - lookOffset, lookRect.centerY);
  const lookEnd = touchMap.toPhysical(lookRect.centerX + lookOffset, lookRect.centerY);
  await adbAsync(serial, [
    'shell',
    'input',
    'swipe',
    String(lookStart.x),
    String(lookStart.y),
    String(lookEnd.x),
    String(lookEnd.y),
    '550',
  ]);
  await sleepMs(250);
  const afterLook = await page.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  const yawDelta = Math.abs((afterLook.camera?.yaw ?? 0) - (before.camera?.yaw ?? 0));

  const stickDeflect = Math.min(44, moveRect.height * 0.36);
  const moveHoldA = touchMap.toPhysical(moveRect.centerX, moveRect.centerY - stickDeflect);
  const moveHoldB = touchMap.toPhysical(moveRect.centerX + 2, moveRect.centerY - stickDeflect - 2);
  await adbAsync(serial, [
    'shell',
    'input',
    'swipe',
    String(moveHoldA.x),
    String(moveHoldA.y),
    String(moveHoldB.x),
    String(moveHoldB.y),
    '1500',
  ]);
  await sleepMs(300);
  const afterMove = await page.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  const movedMeters = planarDistance(before.position, afterMove.position);
  const stoppedAfterRelease =
    Math.abs(afterMove.controls?.horizontal ?? 0) < 0.01 &&
    Math.abs(afterMove.controls?.vertical ?? 0) < 0.01;

  const jumpPt = touchMap.toPhysical(jumpRect.centerX, jumpRect.centerY);
  const { afterJump, jumpGainMeters, observedAirborne } = await sampleAndroidJumpApex(
    serial,
    page,
    jumpPt,
    afterMove.position[1] ?? 0,
  );
  const shotPath = join(screenshotDir, '02-move-look-jump.png');
  const shotAnalysis = captureScreenshot(serial, shotPath);
  const jumpedOk = observedAirborne || jumpGainMeters >= 0.12;
  const pass =
    yawDelta >= 0.03 &&
    movedMeters >= 0.35 &&
    stoppedAfterRelease &&
    jumpedOk &&
    afterJump.grounded === true &&
    shotAnalysis.looksLikeReal3dScene;

  return {
    id: 'move-look-jump',
    status: pass ? 'pass' : 'fail',
    inputMethod: 'real-os-adb-touch',
    metrics: {
      yawDeltaRad: Number(yawDelta.toFixed(4)),
      movedMeters: Number(movedMeters.toFixed(3)),
      stoppedAfterRelease,
      jumpHeightGainMeters: Number(jumpGainMeters.toFixed(3)),
      observedAirborne,
      landedGrounded: afterJump.grounded === true,
      startPosition: before.position.map((v) => Number(v.toFixed(3))),
      endPosition: afterJump.position.map((v) => Number(v.toFixed(3))),
    },
    screenshot: { path: shotPath, analysis: shotAnalysis },
  };
}

async function pollAndroidTruckTransform(page, timeoutMs) {
  let observedTransforming = false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = await page.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
    if (s?.mode === 'transforming') observedTransforming = true;
    if (s?.mode === 'truck' && s.transformProgress >= 0.99)
      return { truckState: s, observedTransforming };
    await sleepMs(90);
  }
  return { truckState: null, observedTransforming };
}

function computeAndroidHeadingDelta(beforeFacing, afterFacing) {
  const a0 = Math.atan2(beforeFacing?.[0] ?? 0, beforeFacing?.[1] ?? -1);
  const a1 = Math.atan2(afterFacing?.[0] ?? 0, afterFacing?.[1] ?? -1);
  return Math.abs(a1 - a0);
}

async function runCheckpoint3TransformDrive(serial, page, touchMap, screenshotDir) {
  const rects = await resolveAndroidTouchRects(page, touchMap);
  const transformRect = rects.transform;
  const moveRect = rects['move-stick'];
  if (!transformRect || !moveRect) throw new Error('Missing transform or move-stick rect');

  const before = await page.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  const txPt = touchMap.toPhysical(transformRect.centerX, transformRect.centerY);
  adbSync(serial, ['shell', 'input', 'tap', String(txPt.x), String(txPt.y)]);
  const { truckState, observedTransforming } = await pollAndroidTruckTransform(page, 6000);

  if (!truckState) {
    const fallbackState = await page.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
    const failShot = join(screenshotDir, '03-transform-drive.png');
    return {
      id: 'transform-drive',
      status: 'fail',
      reason: `Did not enter truck mode after tapping Transform (mode=${fallbackState?.mode}, progress=${fallbackState?.transformProgress})`,
      screenshot: { path: failShot, analysis: captureScreenshot(serial, failShot) },
    };
  }

  const dx = Math.min(26, moveRect.width * 0.24);
  const dy = Math.min(44, moveRect.height * 0.36);
  const driveA = touchMap.toPhysical(moveRect.centerX + dx, moveRect.centerY - dy);
  const driveB = touchMap.toPhysical(moveRect.centerX + dx + 2, moveRect.centerY - dy - 2);
  await adbAsync(serial, [
    'shell',
    'input',
    'swipe',
    String(driveA.x),
    String(driveA.y),
    String(driveB.x),
    String(driveB.y),
    '1700',
  ]);
  await sleepMs(350);
  const afterDrive = await page.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  const drivenMeters = planarDistance(truckState.position, afterDrive.position);
  const wheelRotated = Math.abs((afterDrive.wheelTime ?? 0) - (truckState.wheelTime ?? 0)) > 0.001;
  const steerHeadingDeltaRad = computeAndroidHeadingDelta(truckState.facing, afterDrive.facing);
  const headRetraction = truckState.pose?.headRetraction ?? 0;

  const shotPath = join(screenshotDir, '03-transform-drive.png');
  const shotAnalysis = captureScreenshot(serial, shotPath);
  const pass =
    headRetraction >= 0.35 &&
    drivenMeters >= 0.5 &&
    wheelRotated &&
    steerHeadingDeltaRad >= 0.02 &&
    shotAnalysis.looksLikeReal3dScene;

  return {
    id: 'transform-drive',
    status: pass ? 'pass' : 'fail',
    inputMethod: 'real-os-adb-touch',
    metrics: {
      startMode: before.mode,
      observedTransformingPose: observedTransforming,
      endMode: afterDrive.mode,
      headRetraction: Number(headRetraction.toFixed(3)),
      drivenMeters: Number(drivenMeters.toFixed(3)),
      wheelRotated,
      steerHeadingDeltaRad: Number(steerHeadingDeltaRad.toFixed(4)),
      endPosition: afterDrive.position.map((v) => Number(v.toFixed(3))),
    },
    screenshot: { path: shotPath, analysis: shotAnalysis },
  };
}

async function waitForAndroidForegroundFrames(page, minFrames, timeoutMs) {
  let postSnap = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      postSnap = await page.evalJson('globalThis.__forgeaxMobileLab.snapshot()');
      if (
        postSnap &&
        postSnap.visibilityState === 'visible' &&
        postSnap.frames.completedReadyFrames >= minFrames
      ) {
        break;
      }
    } catch {}
    await sleepMs(350);
  }
  return postSnap;
}

async function measureAndroidPostResumeLook(serial, page, touchMap, postSnap) {
  const lookRect = postSnap?.controls?.rects?.['look-pad'] ?? touchMap.rects['look-pad'];
  if (!postSnap || !lookRect) return 0;
  const yawBefore = postSnap.player?.camera?.yaw ?? 0;
  const pA = touchMap.toPhysical(lookRect.centerX + 40, lookRect.centerY);
  const pB = touchMap.toPhysical(lookRect.centerX - 40, lookRect.centerY);
  await adbAsync(serial, [
    'shell',
    'input',
    'swipe',
    String(pA.x),
    String(pA.y),
    String(pB.x),
    String(pB.y),
    '500',
  ]);
  await sleepMs(250);
  const afterTouch = await page.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  return Math.abs((afterTouch?.camera?.yaw ?? 0) - yawBefore);
}

async function runCheckpoint4BackgroundResume(serial, page, touchMap, screenshotDir) {
  const preSnap = await page.evalJson('globalThis.__forgeaxMobileLab.snapshot()');
  const preFrames = preSnap.frames.completedReadyFrames;
  const prePlayer = preSnap.player;

  adbSync(serial, ['shell', 'input', 'keyevent', 'KEYCODE_HOME']);
  await sleepMs(2400);
  adbSync(serial, [
    'shell',
    'am',
    'start',
    '-n',
    'com.android.chrome/com.google.android.apps.chrome.Main',
  ]);
  await sleepMs(1000);

  const postSnap = await waitForAndroidForegroundFrames(page, preFrames + 30, 12000);
  const postInputYawDelta = await measureAndroidPostResumeLook(serial, page, touchMap, postSnap);
  const finalSnap = await page.evalJson('globalThis.__forgeaxMobileLab.snapshot()');
  const shotPath = join(screenshotDir, '04-background-resume.png');
  const shotAnalysis = captureScreenshot(serial, shotPath);

  const visEvents = finalSnap?.visibilityEvents ?? [];
  const sawHidden = visEvents.some((e) => e.state === 'hidden');
  const sawVisible = visEvents.some((e) => e.state === 'visible');
  const postFrames = finalSnap?.frames?.completedReadyFrames ?? 0;
  const newFrames = postFrames - preFrames;
  const inProcessResume = finalSnap?.runId === preSnap.runId && postFrames >= preFrames;
  const modePreserved = finalSnap?.player?.mode === prePlayer?.mode;
  const errorCount = finalSnap?.errors?.length ?? 0;
  const pass =
    Boolean(finalSnap) &&
    sawHidden &&
    sawVisible &&
    newFrames >= 30 &&
    modePreserved &&
    postInputYawDelta >= 0.02 &&
    errorCount === 0 &&
    shotAnalysis.looksLikeReal3dScene;

  return {
    id: 'background-resume',
    status: pass ? 'pass' : 'fail',
    metrics: {
      resumeClassification: inProcessResume ? 'in-process-preserved' : 'os-recreated',
      observedHiddenTransition: sawHidden,
      observedVisibleTransition: sawVisible,
      preBackgroundFrames: preFrames,
      postResumeFrames: postFrames,
      newCompletedFramesAfterResume: newFrames,
      modeBefore: prePlayer?.mode ?? null,
      modeAfter: finalSnap?.player?.mode ?? null,
      positionPreservedMeters:
        prePlayer && finalSnap?.player
          ? Number(planarDistance(prePlayer.position, finalSnap.player.position).toFixed(3))
          : null,
      postResumeTouchYawDeltaRad: Number(postInputYawDelta.toFixed(4)),
      audioContextStates: finalSnap?.audio?.contextStates ?? [],
      activeAudioSources: finalSnap?.audio?.activeEngineSources ?? null,
      runtimeErrorCount: errorCount,
    },
    screenshot: { path: shotPath, analysis: shotAnalysis },
  };
}

async function runPerfRepeats(serial, page, touchMap, repeats = 3) {
  const results = [];
  const rects =
    (await page.evalJson('globalThis.__forgeaxMobileLab?.inspectControlsRects?.()'))?.rects ??
    touchMap.rects;
  const moveRect = rects['move-stick'];
  if (!moveRect || repeats <= 0) return results;

  for (let i = 0; i < repeats; i++) {
    const label = `short-steady-repeat-${i + 1}`;
    let sampledWindow = null;
    for (let retry = 0; retry < 2 && !sampledWindow; retry++) {
      try {
        await page.evalJson(
          `globalThis.__forgeaxMobileLab.beginPerfWindow(${JSON.stringify(label)})`,
        );
        const dirSign = i % 2 === 0 ? 1 : -1;
        const dx = Math.min(22, moveRect.width * 0.2) * dirSign;
        const dy = Math.min(44, moveRect.height * 0.36);
        const ptA = touchMap.toPhysical(moveRect.centerX + dx, moveRect.centerY - dy);
        const ptB = touchMap.toPhysical(moveRect.centerX - dx, moveRect.centerY - dy);
        await adbAsync(serial, [
          'shell',
          'input',
          'swipe',
          String(ptA.x),
          String(ptA.y),
          String(ptB.x),
          String(ptB.y),
          '3200',
        ]);
        await sleepMs(450);
        sampledWindow = await page.evalJson('globalThis.__forgeaxMobileLab.endPerfWindow()');
      } catch {
        // Discard interrupted window completely and re-sample clean full window on retry
        await page.evalJson('globalThis.__forgeaxMobileLab.endPerfWindow()').catch(() => {});
        await sleepMs(600);
      }
    }
    if (sampledWindow) results.push(sampledWindow);
  }
  return results;
}

function buildAndroidColdLaunchCheckpoint(coldSnapshot, shot1Path, shot1Analysis) {
  const cp1Pass =
    coldSnapshot.frames.completedReadyFrames >= 60 &&
    coldSnapshot.player?.mode === 'robot' &&
    shot1Analysis.looksLikeReal3dScene;
  const canvas = coldSnapshot.display.canvas;
  return {
    id: 'cold-launch',
    status: cp1Pass ? 'pass' : 'fail',
    metrics: {
      firstSubmittedFrameMs: coldSnapshot.milestones.firstSubmittedFrameMs,
      firstSceneFrameMs: coldSnapshot.milestones.firstSceneFrameMs,
      interactiveMs: coldSnapshot.milestones.interactiveMs,
      frame60Ms: coldSnapshot.milestones.frame60Ms,
      completedReadyFrames: coldSnapshot.frames.completedReadyFrames,
      actualBackend: coldSnapshot.backend.actualBackend,
      fallbackReason: coldSnapshot.backend.fallbackReason,
      executionMode: coldSnapshot.executionTopology.mode,
      workerCount: coldSnapshot.executionTopology.workerCount,
      canvasDrawingSize: canvas ? `${canvas.drawingWidth}x${canvas.drawingHeight}` : null,
      devicePixelRatio: coldSnapshot.display.devicePixelRatio,
      initialPlayerMode: coldSnapshot.player?.mode ?? null,
    },
    screenshot: { path: shot1Path, analysis: shot1Analysis },
  };
}

function buildAndroidRestartCheckpoint(
  restartRunId,
  coldSnapshot,
  restartSnapshot,
  shot5Path,
  shot5Analysis,
) {
  const trackedCtx = restartSnapshot.audio?.trackedAudioContexts ?? 0;
  const errCount = restartSnapshot.errors?.length ?? 0;
  const cp5Pass =
    restartSnapshot.frames.completedReadyFrames >= 60 &&
    restartSnapshot.player?.mode === 'robot' &&
    trackedCtx <= 1 &&
    errCount === 0 &&
    shot5Analysis.looksLikeReal3dScene;
  return {
    id: 'cold-restart',
    status: cp5Pass ? 'pass' : 'fail',
    metrics: {
      restartRunId,
      coldFirstSceneFrameMs: coldSnapshot?.milestones?.firstSceneFrameMs ?? null,
      restartFirstSceneFrameMs: restartSnapshot.milestones.firstSceneFrameMs,
      coldInteractiveMs: coldSnapshot?.milestones?.interactiveMs ?? null,
      restartInteractiveMs: restartSnapshot.milestones.interactiveMs,
      restartFrame60Ms: restartSnapshot.milestones.frame60Ms,
      completedReadyFrames: restartSnapshot.frames.completedReadyFrames,
      cacheSummary: restartSnapshot.cache,
      effectiveQuality: restartSnapshot.quality,
      trackedAudioContexts: restartSnapshot.audio?.trackedAudioContexts ?? null,
      activeAudioSources: restartSnapshot.audio?.activeEngineSources ?? null,
      runtimeErrorCount: errCount,
    },
    screenshot: { path: shot5Path, analysis: shot5Analysis },
  };
}

function safeAdbIgnoreError(serial, args) {
  try {
    adbSync(serial, args);
  } catch {}
}

function formatAndroidCellFailure(failureReason, allCheckpointsPassed, checkpoints) {
  if (failureReason) return failureReason.split('\n')[0];
  if (allCheckpointsPassed) return null;
  const failedIds = checkpoints.filter((c) => c.status !== 'pass').map((c) => c.id);
  return `Failed checkpoints: ${failedIds.join(', ')}`;
}

async function runAndroidRestartAndPerfPhase({
  serial,
  restartRunId,
  restartUrl,
  coldSnapshot,
  screenshotDir,
  checkpoints,
  perfRepeats,
  screenFacts,
}) {
  adbSync(serial, ['shell', 'am', 'force-stop', 'com.android.chrome']);
  await sleepMs(900);
  const restartCdpPort = await allocateFreeTcpPort();
  let cdpRestart = null;
  let restartSnapshot = null;
  let perfWindows = [];
  try {
    cdpRestart = await openChromeAndConnectCdp(serial, restartCdpPort, restartUrl);
    restartSnapshot = await waitForSceneReady(cdpRestart.page, 60, 45000);
    await cdpRestart.page
      .evalJson('globalThis.__forgeaxMobileLab?.flush?.("cold-restart-ready")')
      .catch(() => {});
    const shot5Path = join(screenshotDir, '05-cold-restart.png');
    const shot5Analysis = captureScreenshot(serial, shot5Path);
    checkpoints.push(
      buildAndroidRestartCheckpoint(
        restartRunId,
        coldSnapshot,
        restartSnapshot,
        shot5Path,
        shot5Analysis,
      ),
    );

    if (
      checkpoints.length === 5 &&
      checkpoints.every((c) => c.status === 'pass') &&
      perfRepeats > 0
    ) {
      const restartTouchMap = await calibrateTouchMapping(serial, cdpRestart.page, screenFacts);
      perfWindows = await runPerfRepeats(serial, cdpRestart.page, restartTouchMap, perfRepeats);
      restartSnapshot = await cdpRestart.page
        .evalJson('globalThis.__forgeaxMobileLab?.snapshot?.()')
        .catch(() => restartSnapshot);
    }
  } finally {
    cdpRestart?.closeAll();
    safeAdbIgnoreError(serial, ['forward', '--remove', `tcp:${restartCdpPort}`]);
  }
  return { restartSnapshot, perfWindows };
}

function recordAndroidErrorEvidence(
  serial,
  screenshotDir,
  checkpoints,
  failureReason,
  coldSnapshot,
) {
  try {
    const errShotPath = join(screenshotDir, 'error-state.png');
    const errAnalysis = captureScreenshot(serial, errShotPath);
    if (checkpoints.length > 0) return;
    const metrics = coldSnapshot
      ? {
          firstSubmittedFrameMs: coldSnapshot.milestones?.firstSubmittedFrameMs ?? null,
          firstSceneFrameMs: coldSnapshot.milestones?.firstSceneFrameMs ?? null,
          completedReadyFrames: coldSnapshot.frames?.completedReadyFrames ?? 0,
          actualBackend: coldSnapshot.backend?.actualBackend ?? null,
          fallbackReason: coldSnapshot.backend?.fallbackReason ?? null,
          executionMode: coldSnapshot.executionTopology?.mode ?? null,
          workerCount: coldSnapshot.executionTopology?.workerCount ?? 0,
        }
      : null;
    checkpoints.push({
      id: 'cold-launch',
      status: 'fail',
      reason: failureReason.split('\n')[0],
      metrics,
      screenshot: { path: errShotPath, analysis: errAnalysis },
    });
  } catch {}
}

export async function executeLockedAndroidChromeCell(spec) {
  const {
    serial,
    deviceAlias,
    runId,
    hostHttpsPort,
    outDir,
    perfRepeats = 3,
    deviceFacts = null,
  } = spec;
  assertInsideActiveLease(serial);

  const screenshotDir = join(outDir, 'screenshots');
  const logDir = join(outDir, 'logs');
  mkdirSync(screenshotDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const deviceReversePort = deviceReversePortForSerial(serial);
  const localCdpPort = await allocateFreeTcpPort();
  const scheme = ['https', '://'].join('');
  const coldUrl = `${scheme}localhost:${deviceReversePort}/?mobileLabRun=${encodeURIComponent(runId)}`;
  const restartRunId = `${runId}-restart`;
  const restartUrl = `${scheme}localhost:${deviceReversePort}/?mobileLabRun=${encodeURIComponent(restartRunId)}`;

  let cdp = null;
  const checkpoints = [];
  let coldSnapshot = null;
  let restartSnapshot = null;
  let perfWindows = [];
  let failureReason = null;

  try {
    adbSync(serial, ['shell', 'am', 'force-stop', 'com.android.chrome']);
    await sleepMs(600);
    adbSync(serial, ['shell', 'logcat', '-c']);
    adbSync(serial, ['reverse', `tcp:${deviceReversePort}`, `tcp:${hostHttpsPort}`]);

    cdp = await openChromeAndConnectCdp(serial, localCdpPort, coldUrl);
    coldSnapshot = await waitForSceneReady(cdp.page, 60, 70000);
    const shot1Path = join(screenshotDir, '01-cold-launch.png');
    const shot1Analysis = captureScreenshot(serial, shot1Path);
    checkpoints.push(buildAndroidColdLaunchCheckpoint(coldSnapshot, shot1Path, shot1Analysis));

    const touchMap = await calibrateTouchMapping(serial, cdp.page, deviceFacts?.screen);
    checkpoints.push(await runCheckpoint2MoveLookJump(serial, cdp.page, touchMap, screenshotDir));
    checkpoints.push(await runCheckpoint3TransformDrive(serial, cdp.page, touchMap, screenshotDir));
    checkpoints.push(
      await runCheckpoint4BackgroundResume(serial, cdp.page, touchMap, screenshotDir),
    );

    await cdp.page
      .evalJson('globalThis.__forgeaxMobileLab?.flush?.("pre-restart")')
      .catch(() => {});
    coldSnapshot = await cdp.page
      .evalJson('globalThis.__forgeaxMobileLab?.snapshot?.()')
      .catch(() => coldSnapshot);
    cdp.closeAll();
    cdp = null;
    safeAdbIgnoreError(serial, ['forward', '--remove', `tcp:${localCdpPort}`]);

    const restartPhase = await runAndroidRestartAndPerfPhase({
      serial,
      restartRunId,
      restartUrl,
      coldSnapshot,
      screenshotDir,
      checkpoints,
      perfRepeats,
      screenFacts: deviceFacts?.screen,
    });
    restartSnapshot = restartPhase.restartSnapshot;
    perfWindows = restartPhase.perfWindows;
  } catch (err) {
    if (!coldSnapshot && err && typeof err === 'object' && 'lastSnapshot' in err) {
      coldSnapshot = err.lastSnapshot;
    }
    failureReason = err instanceof Error ? `${err.message}\n${err.stack || ''}` : String(err);
    recordAndroidErrorEvidence(serial, screenshotDir, checkpoints, failureReason, coldSnapshot);
  } finally {
    cdp?.closeAll();
    try {
      const logcat = adbSync(serial, ['shell', 'logcat', '-d', '-t', '400']);
      writeFileSync(join(logDir, 'adb-logcat-tail.txt'), logcat, 'utf8');
    } catch {}
    safeAdbIgnoreError(serial, ['forward', '--remove', `tcp:${localCdpPort}`]);
    safeAdbIgnoreError(serial, ['reverse', '--remove', `tcp:${deviceReversePort}`]);
    clearChromeDebugAppFlag(serial);
  }

  const allCheckpointsPassed =
    !failureReason && checkpoints.length === 5 && checkpoints.every((cp) => cp.status === 'pass');
  const result = {
    status: allCheckpointsPassed ? 'pass' : 'fail',
    deviceAlias,
    serial,
    host: 'chrome',
    runId,
    completedAt: new Date().toISOString(),
    failureReason: formatAndroidCellFailure(failureReason, allCheckpointsPassed, checkpoints),
    checkpoints,
    perfWindows,
    telemetry: { coldLaunchSnapshot: coldSnapshot, coldRestartSnapshot: restartSnapshot },
    evidencePaths: {
      cellDir: outDir,
      screenshotDir,
      logcatPath: join(logDir, 'adb-logcat-tail.txt'),
    },
  };
  writeFileSync(
    join(outDir, 'chrome-cell-result.json'),
    `${JSON.stringify(result, null, 2)}\n`,
    'utf8',
  );
  return result;
}

export async function runAndroidChromeCell({
  serial,
  deviceAlias,
  runId,
  hostHttpsPort,
  outDir,
  perfRepeats = 3,
  deviceFacts = null,
  owner = DEFAULT_OWNER,
  lockBin = DEFAULT_USB_LOCK_BIN,
}) {
  assertAuthorizedTarget(serial);
  mkdirSync(outDir, { recursive: true });
  const specPath = join(outDir, 'worker-spec.json');
  writeFileSync(
    specPath,
    `${JSON.stringify({ serial, deviceAlias, runId, hostHttpsPort, outDir, perfRepeats, deviceFacts }, null, 2)}\n`,
    'utf8',
  );

  const workerFile = join(HERE, 'chrome-android.mjs');
  await runWithDeviceLock({
    serial,
    owner,
    task: `chrome-e2e-${deviceAlias}`,
    ttlSec: 420,
    timeoutSec: 900,
    lockBin,
    command: process.execPath,
    args: [workerFile, '--locked-worker', specPath],
  });

  const resultPath = join(outDir, 'chrome-cell-result.json');
  if (!existsSync(resultPath)) {
    throw new Error(`Chrome worker finished without writing ${resultPath}`);
  }
  return JSON.parse(readFileSync(resultPath, 'utf8'));
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
  process.argv[2] === '--locked-worker' &&
  process.argv[3]
) {
  const spec = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  executeLockedAndroidChromeCell(spec).then(
    () => process.exit(0),
    (err) => {
      process.stderr.write(
        `chrome-android worker failed: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
      );
      process.exit(1);
    },
  );
}
