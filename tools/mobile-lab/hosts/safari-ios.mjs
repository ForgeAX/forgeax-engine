import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertAuthorizedTarget,
  DEFAULT_OWNER,
  DEFAULT_USB_LOCK_BIN,
  runWithDeviceLock,
} from '../devices/pool.mjs';
import { analyzePngScreenshot } from './chrome-android.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const LOOPBACK_HOST = ['127', '0', '0', '1'].join('.');
const SAFARIDRIVER_BIN = '/System/Cryptexes/App/usr/bin/safaridriver';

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

/**
 * Selects the optimal IPv4 host reachable from a USB-connected iPhone:
 * prefers the wired USB link-local interface (169.254.x.x on en*) so the test
 * works even without Wi-Fi, falling back to the primary active LAN IPv4.
 */
export function selectIosReachableHostIp() {
  const nets = networkInterfaces();
  let linkLocalUsb = null;
  let lanIp = null;
  for (const [name, entries] of Object.entries(nets)) {
    if (name.startsWith('utun') || name.startsWith('lo')) continue;
    for (const info of entries ?? []) {
      const family = typeof info.family === 'string' ? info.family : `IPv${info.family}`;
      if (family !== 'IPv4' || info.internal || !info.address) continue;
      if (info.address.startsWith('169.254.')) {
        linkLocalUsb = info.address;
      } else if (!lanIp) {
        lanIp = info.address;
      }
    }
  }
  return linkLocalUsb || lanIp || LOOPBACK_HOST;
}

function assertInsideActiveIosLease(serial) {
  assertAuthorizedTarget(serial);
  if (process.env.USB_DEVICE_SERIAL !== serial || !process.env.USB_LEASE_TOKEN) {
    throw new Error(
      `Refusing direct iOS device access to ${serial} without active usb-device-lock lease environment.`,
    );
  }
}

class SafariWebDriverClient {
  constructor(port) {
    this.port = port;
    this.sessionId = null;
  }

  request(method, path, body = null, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      const payload = body !== null ? Buffer.from(JSON.stringify(body)) : null;
      const req = httpRequest(
        {
          host: LOOPBACK_HOST,
          port: this.port,
          path,
          method,
          timeout: timeoutMs,
          headers: payload
            ? {
                'content-type': 'application/json; charset=utf-8',
                'content-length': payload.byteLength,
              }
            : {},
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed = null;
            try {
              parsed = JSON.parse(text);
            } catch {
              // non-json
            }
            if ((res.statusCode ?? 500) >= 400) {
              const msg = parsed?.value?.message || text.slice(0, 300);
              reject(new Error(`WebDriver ${method} ${path} HTTP ${res.statusCode}: ${msg}`));
              return;
            }
            resolve(parsed?.value !== undefined ? parsed.value : parsed);
          });
        },
      );
      req.once('error', reject);
      req.once('timeout', () => req.destroy(new Error(`WebDriver timeout on ${method} ${path}`)));
      if (payload) req.write(payload);
      req.end();
    });
  }

  async createSession(udid) {
    const val = await this.request('POST', '/session', {
      capabilities: {
        alwaysMatch: {
          browserName: 'safari',
          platformName: 'iOS',
          acceptInsecureCerts: true,
          'safari:useSimulator': false,
          ...(udid ? { 'safari:deviceUDID': udid } : {}),
        },
      },
    });
    this.sessionId = val?.sessionId ?? null;
    if (!this.sessionId) {
      throw new Error('safaridriver did not return a sessionId');
    }
    return val;
  }

  async navigate(url) {
    return this.request('POST', `/session/${this.sessionId}/url`, { url }, 60000);
  }

  async evalJson(expression, timeoutMs = 20000) {
    const raw = await this.request(
      'POST',
      `/session/${this.sessionId}/execute/async`,
      {
        script: `const done = arguments[arguments.length - 1]; Promise.resolve().then(() => (${expression})).then(v => done({ ok: true, json: JSON.stringify(v ?? null) }), err => done({ ok: false, error: err instanceof Error ? err.message : String(err) }));`,
        args: [],
      },
      timeoutMs,
    );
    if (!raw?.ok) {
      throw new Error(`Safari eval error: ${raw?.error || 'unknown'}`);
    }
    return typeof raw.json === 'string' ? JSON.parse(raw.json) : null;
  }

  async performTouch(actionsList, timeoutMs = 25000) {
    try {
      return await this.request(
        'POST',
        `/session/${this.sessionId}/actions`,
        {
          actions: [
            {
              type: 'pointer',
              id: 'touch1',
              parameters: { pointerType: 'touch' },
              actions: actionsList,
            },
          ],
        },
        timeoutMs,
      );
    } finally {
      await this.request('DELETE', `/session/${this.sessionId}/actions`, null, 10000).catch(
        () => {},
      );
    }
  }

  async tapViewport(cssX, cssY, holdMs = 70) {
    const x = Math.round(cssX);
    const y = Math.round(cssY);
    await this.performTouch([
      { type: 'pointerMove', duration: 0, origin: 'viewport', x, y },
      { type: 'pointerDown' },
      { type: 'pause', duration: holdMs },
      { type: 'pointerUp' },
    ]);
  }

  async dragViewport(x1, y1, x2, y2, totalMs = 600, steps = 6) {
    const seq = [
      {
        type: 'pointerMove',
        duration: 0,
        origin: 'viewport',
        x: Math.round(x1),
        y: Math.round(y1),
      },
      { type: 'pointerDown' },
    ];
    const stepDur = Math.max(30, Math.round(totalMs / steps));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      seq.push({
        type: 'pointerMove',
        duration: stepDur,
        origin: 'viewport',
        x: Math.round(x1 + (x2 - x1) * t),
        y: Math.round(y1 + (y2 - y1) * t),
      });
    }
    seq.push({ type: 'pointerUp' });
    await this.performTouch(seq, totalMs + 10000);
  }

  async holdViewport(x1, y1, x2, y2, holdMs = 1500) {
    await this.performTouch(
      [
        {
          type: 'pointerMove',
          duration: 0,
          origin: 'viewport',
          x: Math.round(x1),
          y: Math.round(y1),
        },
        { type: 'pointerDown' },
        { type: 'pause', duration: Math.round(holdMs * 0.5) },
        {
          type: 'pointerMove',
          duration: Math.round(holdMs * 0.5),
          origin: 'viewport',
          x: Math.round(x2),
          y: Math.round(y2),
        },
        { type: 'pointerUp' },
      ],
      holdMs + 10000,
    );
  }

  async captureScreenshot(outPath) {
    const b64 = await this.request('GET', `/session/${this.sessionId}/screenshot`, null, 20000);
    const pngBytes = Buffer.from(String(b64 || ''), 'base64');
    writeFileSync(outPath, pngBytes);
    return analyzePngScreenshot(outPath);
  }

  async getWindowHandle() {
    return this.request('GET', `/session/${this.sessionId}/window`);
  }

  async openNewTab() {
    return this.request('POST', `/session/${this.sessionId}/window/new`, { type: 'tab' });
  }

  async switchToWindow(handle) {
    return this.request('POST', `/session/${this.sessionId}/window`, { handle });
  }

  async closeCurrentWindow() {
    return this.request('DELETE', `/session/${this.sessionId}/window`);
  }

  async deleteSession() {
    if (!this.sessionId) return;
    const sid = this.sessionId;
    this.sessionId = null;
    await this.request('DELETE', `/session/${sid}`).catch(() => {});
  }
}

async function waitForSafariSceneReady(client, minFrames = 60, timeoutMs = 50000) {
  const deadline = Date.now() + timeoutMs;
  let lastSnap = null;
  while (Date.now() < deadline) {
    try {
      lastSnap = await client.evalJson('globalThis.__forgeaxMobileLab?.snapshot?.()');
      if (lastSnap) {
        const phase = lastSnap.startup?.phase;
        if (phase === 'failed') {
          throw new Error(
            `ForgeaX startup failed: ${lastSnap.startup?.message || ''} ${lastSnap.startup?.diagnostics || ''}`.trim(),
          );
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
  throw new Error(
    `Timed out waiting for >=${minFrames} ready scene frames on iOS Safari. Last: ${JSON.stringify({
      frames: lastSnap?.frames,
      phase: lastSnap?.startup?.phase,
      errors: lastSnap?.errors,
    })}`,
  );
}

function planarDistance(a, b) {
  return Math.hypot((b[0] ?? 0) - (a[0] ?? 0), (b[2] ?? 0) - (a[2] ?? 0));
}

async function ensureTouchControlsVisible(client) {
  let controls = await client.evalJson('globalThis.__forgeaxMobileLab?.inspectControlsRects?.()');
  if (!controls?.rects?.['look-pad'] || controls.rects['look-pad'].width <= 0) {
    const snap = await client.evalJson('globalThis.__forgeaxMobileLab?.snapshot?.()');
    await client.tapViewport(
      (snap?.display?.innerWidth ?? 390) * 0.5,
      (snap?.display?.innerHeight ?? 700) * 0.5,
      60,
    );
    await sleepMs(350);
    controls = await client.evalJson('globalThis.__forgeaxMobileLab?.inspectControlsRects?.()');
  }
  return controls?.rects ?? {};
}

async function runSafariCheckpoint2MoveLookJump(client, screenshotDir) {
  const rects = await ensureTouchControlsVisible(client);
  const moveRect = rects['move-stick'];
  const lookRect = rects['look-pad'];
  const jumpRect = rects.jump;
  if (!moveRect || !lookRect || !jumpRect || moveRect.width <= 0) {
    throw new Error(`Touch controls not visible in iOS Safari DOM: ${JSON.stringify(rects)}`);
  }

  const before = await client.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');

  // 1) Real W3C iOS touch drag on look-pad
  const dxLook = Math.min(48, lookRect.width * 0.32);
  await client.dragViewport(
    lookRect.centerX - dxLook,
    lookRect.centerY,
    lookRect.centerX + dxLook,
    lookRect.centerY,
    540,
    6,
  );
  await sleepMs(220);
  const afterLook = await client.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  const yawDelta = Math.abs((afterLook.camera?.yaw ?? 0) - (before.camera?.yaw ?? 0));

  // 2) Real W3C iOS touch hold forward on move-stick
  const deflect = Math.min(44, moveRect.height * 0.36);
  await client.holdViewport(
    moveRect.centerX,
    moveRect.centerY - deflect,
    moveRect.centerX + 2,
    moveRect.centerY - deflect - 2,
    1500,
  );
  await sleepMs(280);
  const afterMove = await client.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  const movedMeters = planarDistance(before.position, afterMove.position);
  const stoppedAfterRelease =
    Math.abs(afterMove.controls?.horizontal ?? 0) < 0.01 &&
    Math.abs(afterMove.controls?.vertical ?? 0) < 0.01;

  // 3) Real W3C iOS touch press on jump button with in-page rAF apex monitor
  const baseHeight = afterMove.position[1] ?? 0;
  await client.evalJson(`(() => {
    const st = { peakY: ${Number(baseHeight)}, airborne: false, active: true };
    globalThis.__mlabJumpTrace = st;
    const step = async () => {
      if (!st.active) return;
      try {
        const p = await globalThis.__forgeaxMobileLab.readPlayer();
        if (p?.position) {
          if (p.position[1] > st.peakY) st.peakY = p.position[1];
          if (p.grounded === false || p.position[1] > ${Number(baseHeight)} + 0.12) st.airborne = true;
        }
      } catch {}
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    return true;
  })()`);

  await client.tapViewport(jumpRect.centerX, jumpRect.centerY, 320);
  await sleepMs(750);

  const jumpTrace = await client.evalJson(`(() => {
    const st = globalThis.__mlabJumpTrace;
    if (st) st.active = false;
    return st || null;
  })()`);
  const afterJump = await client.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  const jumpGainMeters = (jumpTrace?.peakY ?? afterJump.position[1] ?? baseHeight) - baseHeight;
  const observedAirborne = Boolean(jumpTrace?.airborne) || jumpGainMeters >= 0.12;

  const shotPath = join(screenshotDir, '02-move-look-jump.png');
  const shotAnalysis = await client.captureScreenshot(shotPath);

  const pass =
    yawDelta >= 0.03 &&
    movedMeters >= 0.35 &&
    stoppedAfterRelease &&
    observedAirborne &&
    afterJump.grounded === true &&
    shotAnalysis.looksLikeReal3dScene;

  return {
    id: 'move-look-jump',
    status: pass ? 'pass' : 'fail',
    inputMethod: 'real-ios-webdriver-touch',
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

async function pollSafariTruckState(client, durationMs) {
  let observedTransforming = false;
  const deadline = Date.now() + durationMs;
  while (Date.now() < deadline) {
    const s = await client.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
    if (s?.mode === 'transforming') observedTransforming = true;
    if (s?.mode === 'truck' && s.transformProgress >= 0.99) {
      return { truckState: s, observedTransforming };
    }
    await sleepMs(90);
  }
  return { truckState: null, observedTransforming };
}

async function triggerAndWaitSafariTruck(client, transformRect) {
  await client.tapViewport(transformRect.centerX, transformRect.centerY, 50);
  const first = await pollSafariTruckState(client, 10000);
  if (first.truckState) return first;
  await client.tapViewport(transformRect.centerX, transformRect.centerY, 90);
  const second = await pollSafariTruckState(client, 4500);
  return {
    truckState: second.truckState,
    observedTransforming: first.observedTransforming || second.observedTransforming,
  };
}

function computeHeadingDeltaRad(beforeFacing, afterFacing) {
  const a0 = Math.atan2(beforeFacing?.[0] ?? 0, beforeFacing?.[1] ?? -1);
  const a1 = Math.atan2(afterFacing?.[0] ?? 0, afterFacing?.[1] ?? -1);
  return Math.abs(a1 - a0);
}

async function runSafariCheckpoint3TransformDrive(client, screenshotDir) {
  const rects = await ensureTouchControlsVisible(client);
  const transformRect = rects.transform;
  const moveRect = rects['move-stick'];
  if (!transformRect || !moveRect) {
    throw new Error('Missing transform or move-stick rect in iOS Safari');
  }
  const before = await client.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  const { truckState, observedTransforming } = await triggerAndWaitSafariTruck(
    client,
    transformRect,
  );
  if (!truckState) {
    const fallbackState = await client.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
    const failShot = join(screenshotDir, '03-transform-drive.png');
    const failAnalysis = await client.captureScreenshot(failShot);
    return {
      id: 'transform-drive',
      status: 'fail',
      reason: `Did not enter truck mode after tapping Transform on iOS Safari (mode=${fallbackState?.mode}, progress=${fallbackState?.transformProgress})`,
      screenshot: { path: failShot, analysis: failAnalysis },
    };
  }

  const dx = Math.min(26, moveRect.width * 0.24);
  const dy = Math.min(44, moveRect.height * 0.36);
  await client.holdViewport(
    moveRect.centerX + dx,
    moveRect.centerY - dy,
    moveRect.centerX + dx + 2,
    moveRect.centerY - dy - 2,
    1700,
  );
  await sleepMs(320);
  const afterDrive = await client.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  const drivenMeters = planarDistance(truckState.position, afterDrive.position);
  const wheelRotated = Math.abs((afterDrive.wheelTime ?? 0) - (truckState.wheelTime ?? 0)) > 0.001;
  const steerHeadingDeltaRad = computeHeadingDeltaRad(truckState.facing, afterDrive.facing);
  const headRetraction = truckState.pose?.headRetraction ?? 0;

  const shotPath = join(screenshotDir, '03-transform-drive.png');
  const shotAnalysis = await client.captureScreenshot(shotPath);
  const pass =
    headRetraction >= 0.35 &&
    drivenMeters >= 0.5 &&
    wheelRotated &&
    steerHeadingDeltaRad >= 0.02 &&
    shotAnalysis.looksLikeReal3dScene;

  return {
    id: 'transform-drive',
    status: pass ? 'pass' : 'fail',
    inputMethod: 'real-ios-webdriver-touch',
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

async function cycleSafariBackgroundTab(client) {
  const gameHandle = await client.getWindowHandle();
  const bgTab = await client.openNewTab();
  if (bgTab?.handle) {
    await client.switchToWindow(bgTab.handle);
    await sleepMs(2400);
    await client.closeCurrentWindow();
    await client.switchToWindow(gameHandle);
  }
}

async function waitForSafariPostResumeFrames(client, minFrames, timeoutMs) {
  let postSnap = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    postSnap = await client.evalJson('globalThis.__forgeaxMobileLab.snapshot()');
    if (
      postSnap &&
      postSnap.visibilityState === 'visible' &&
      postSnap.frames.completedReadyFrames >= minFrames
    ) {
      break;
    }
    await sleepMs(300);
  }
  return postSnap;
}

async function measureSafariPostResumeYaw(client, postSnap) {
  const rects = await ensureTouchControlsVisible(client);
  const lookRect = rects['look-pad'];
  if (!postSnap || !lookRect) return 0;
  const yawBefore = postSnap.player?.camera?.yaw ?? 0;
  const dxLook = Math.min(42, lookRect.width * 0.28);
  await client.dragViewport(
    lookRect.centerX + dxLook,
    lookRect.centerY,
    lookRect.centerX - dxLook,
    lookRect.centerY,
    480,
    5,
  );
  await sleepMs(220);
  const afterTouch = await client.evalJson('globalThis.__forgeaxMobileLab.readPlayer()');
  return Math.abs((afterTouch?.camera?.yaw ?? 0) - yawBefore);
}

async function runSafariCheckpoint4BackgroundResume(client, screenshotDir) {
  const preSnap = await client.evalJson('globalThis.__forgeaxMobileLab.snapshot()');
  const preFrames = preSnap.frames.completedReadyFrames;
  const prePlayer = preSnap.player;

  await cycleSafariBackgroundTab(client);
  const postSnap = await waitForSafariPostResumeFrames(client, preFrames + 30, 12000);
  const postInputYawDelta = await measureSafariPostResumeYaw(client, postSnap);

  const finalSnap = await client.evalJson('globalThis.__forgeaxMobileLab.snapshot()');
  const shotPath = join(screenshotDir, '04-background-resume.png');
  const shotAnalysis = await client.captureScreenshot(shotPath);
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
      backgroundMechanism:
        'safari-tab-visibility-switch (safaridriver single-app automation mode locks SpringBoard)',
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

async function runSafariPerfRepeats(client, repeats = 3) {
  const results = [];
  const rects = await ensureTouchControlsVisible(client);
  const moveRect = rects['move-stick'];
  if (!moveRect || repeats <= 0) return results;

  for (let i = 0; i < repeats; i++) {
    const label = `short-steady-repeat-${i + 1}`;
    await client.evalJson(
      `globalThis.__forgeaxMobileLab.beginPerfWindow(${JSON.stringify(label)})`,
    );
    const dirSign = i % 2 === 0 ? 1 : -1;
    const dx = Math.min(22, moveRect.width * 0.2) * dirSign;
    const dy = Math.min(44, moveRect.height * 0.36);
    await client.holdViewport(
      moveRect.centerX + dx,
      moveRect.centerY - dy,
      moveRect.centerX - dx,
      moveRect.centerY - dy,
      3200,
    );
    await sleepMs(400);
    const win = await client.evalJson('globalThis.__forgeaxMobileLab.endPerfWindow()');
    if (win) results.push(win);
  }
  return results;
}

function buildSafariColdLaunchCheckpoint(coldSnapshot, shot1Path, shot1Analysis) {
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
      safeAreaInsets: coldSnapshot.display.safeAreaInsets,
      initialPlayerMode: coldSnapshot.player?.mode ?? null,
    },
    screenshot: { path: shot1Path, analysis: shot1Analysis },
  };
}

function buildSafariRestartCheckpoint(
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

function formatSafariCellFailure(failureReason, allCheckpointsPassed, checkpoints) {
  if (failureReason) return failureReason.split('\n')[0];
  if (allCheckpointsPassed) return null;
  const failedIds = checkpoints.filter((c) => c.status !== 'pass').map((c) => c.id);
  return `Failed checkpoints: ${failedIds.join(', ')}`;
}

async function runSafariRestartAndPerfPhase({
  client,
  effectiveUdid,
  restartRunId,
  restartUrl,
  coldSnapshot,
  screenshotDir,
  checkpoints,
  perfRepeats,
}) {
  await client.deleteSession();
  await sleepMs(1200);
  await client.createSession(effectiveUdid);
  await client.navigate(restartUrl);
  let restartSnapshot = await waitForSafariSceneReady(client, 60, 55000);
  await client
    .evalJson('globalThis.__forgeaxMobileLab?.flush?.("cold-restart-ready")')
    .catch(() => {});
  const shot5Path = join(screenshotDir, '05-cold-restart.png');
  const shot5Analysis = await client.captureScreenshot(shot5Path);
  checkpoints.push(
    buildSafariRestartCheckpoint(
      restartRunId,
      coldSnapshot,
      restartSnapshot,
      shot5Path,
      shot5Analysis,
    ),
  );

  let perfWindows = [];
  if (
    checkpoints.length === 5 &&
    checkpoints.every((c) => c.status === 'pass') &&
    perfRepeats > 0
  ) {
    perfWindows = await runSafariPerfRepeats(client, perfRepeats);
    restartSnapshot = await client
      .evalJson('globalThis.__forgeaxMobileLab?.snapshot?.()')
      .catch(() => restartSnapshot);
  }
  return { restartSnapshot, perfWindows };
}

export async function executeLockedIosSafariCell(spec) {
  const { serial, udid, deviceAlias, runId, hostHttpsPort, outDir, perfRepeats = 3 } = spec;
  assertInsideActiveIosLease(serial);
  const screenshotDir = join(outDir, 'screenshots');
  const logDir = join(outDir, 'logs');
  mkdirSync(screenshotDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });

  const hostIp = selectIosReachableHostIp();
  const scheme = ['https', '://'].join('');
  const coldUrl = `${scheme}${hostIp}:${hostHttpsPort}/?mobileLabRun=${encodeURIComponent(runId)}`;
  const restartRunId = `${runId}-restart`;
  const restartUrl = `${scheme}${hostIp}:${hostHttpsPort}/?mobileLabRun=${encodeURIComponent(restartRunId)}`;
  const effectiveUdid = udid || process.env.IOS_UDID || null;

  const drvPort = await allocateFreeTcpPort();
  const drvLogs = [];
  const drvProc = spawn(SAFARIDRIVER_BIN, ['-p', String(drvPort)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  drvProc.stdout?.on('data', (c) => drvLogs.push(String(c)));
  drvProc.stderr?.on('data', (c) => drvLogs.push(String(c)));

  const client = new SafariWebDriverClient(drvPort);
  const checkpoints = [];
  let coldSnapshot = null;
  let restartSnapshot = null;
  let perfWindows = [];
  let failureReason = null;
  let capabilities = null;

  try {
    await sleepMs(1300);
    const sessionInfo = await client.createSession(effectiveUdid);
    capabilities = sessionInfo?.capabilities ?? null;

    await client.navigate(coldUrl);
    coldSnapshot = await waitForSafariSceneReady(client, 60, 55000);
    const shot1Path = join(screenshotDir, '01-cold-launch.png');
    const shot1Analysis = await client.captureScreenshot(shot1Path);
    checkpoints.push(buildSafariColdLaunchCheckpoint(coldSnapshot, shot1Path, shot1Analysis));
    checkpoints.push(await runSafariCheckpoint2MoveLookJump(client, screenshotDir));
    checkpoints.push(await runSafariCheckpoint3TransformDrive(client, screenshotDir));
    checkpoints.push(await runSafariCheckpoint4BackgroundResume(client, screenshotDir));

    await client.evalJson('globalThis.__forgeaxMobileLab?.flush?.("pre-restart")').catch(() => {});
    coldSnapshot = await client
      .evalJson('globalThis.__forgeaxMobileLab?.snapshot?.()')
      .catch(() => coldSnapshot);

    const restartPhase = await runSafariRestartAndPerfPhase({
      client,
      effectiveUdid,
      restartRunId,
      restartUrl,
      coldSnapshot,
      screenshotDir,
      checkpoints,
      perfRepeats,
    });
    restartSnapshot = restartPhase.restartSnapshot;
    perfWindows = restartPhase.perfWindows;
  } catch (err) {
    failureReason = err instanceof Error ? `${err.message}\n${err.stack || ''}` : String(err);
    if (client.sessionId) {
      await client.captureScreenshot(join(screenshotDir, 'error-state.png')).catch(() => {});
    }
  } finally {
    await client.deleteSession();
    try {
      drvProc.kill('SIGTERM');
    } catch {}
    writeFileSync(join(logDir, 'safaridriver.log'), drvLogs.join(''), 'utf8');
  }

  const allCheckpointsPassed =
    !failureReason && checkpoints.length === 5 && checkpoints.every((cp) => cp.status === 'pass');
  const result = {
    status: allCheckpointsPassed ? 'pass' : 'fail',
    deviceAlias,
    serial,
    host: 'browser',
    browserKind: 'safari',
    capabilities,
    runId,
    completedAt: new Date().toISOString(),
    failureReason: formatSafariCellFailure(failureReason, allCheckpointsPassed, checkpoints),
    checkpoints,
    perfWindows,
    telemetry: { coldLaunchSnapshot: coldSnapshot, coldRestartSnapshot: restartSnapshot },
    evidencePaths: {
      cellDir: outDir,
      screenshotDir,
      driverLogPath: join(logDir, 'safaridriver.log'),
    },
  };
  writeFileSync(
    join(outDir, 'safari-cell-result.json'),
    `${JSON.stringify(result, null, 2)}\n`,
    'utf8',
  );
  return result;
}

export async function runIosSafariCell({
  serial,
  udid = null,
  deviceAlias,
  runId,
  hostHttpsPort,
  outDir,
  perfRepeats = 3,
  owner = DEFAULT_OWNER,
  lockBin = DEFAULT_USB_LOCK_BIN,
}) {
  assertAuthorizedTarget(serial);
  mkdirSync(outDir, { recursive: true });
  const specPath = join(outDir, 'worker-spec.json');
  writeFileSync(
    specPath,
    `${JSON.stringify({ serial, udid, deviceAlias, runId, hostHttpsPort, outDir, perfRepeats }, null, 2)}\n`,
    'utf8',
  );

  const workerFile = join(HERE, 'safari-ios.mjs');
  await runWithDeviceLock({
    serial,
    owner,
    task: `safari-e2e-${deviceAlias}`,
    ttlSec: 420,
    timeoutSec: 900,
    lockBin,
    command: process.execPath,
    args: [workerFile, '--locked-worker', specPath],
  });

  const resultPath = join(outDir, 'safari-cell-result.json');
  if (!existsSync(resultPath)) {
    throw new Error(`Safari worker finished without writing ${resultPath}`);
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
  executeLockedIosSafariCell(spec).then(
    () => process.exit(0),
    (err) => {
      process.stderr.write(
        `safari-ios worker failed: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
      );
      process.exit(1);
    },
  );
}
