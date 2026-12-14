#!/usr/bin/env node
// Captures all 7 Astral Clocktower Play-mode QA keyframe plates (1280x720, hardware WebGPU)
// via a single warmed `forgeax dev start --headless true --rhi-capture true` session:
//   - 00_master_regression.png            Default ?view=master (no mode=play), zero HUD leakage
//   - 01_play_idle_reflection.png         ?mode=play&dummy=on idle 2H shoulder pose, water reflection, Souls HUD
//   - 02_lockon_strafe_roll.png           Locked onto Practice Dummy torso + strafe/roll shallow-water ripples
//   - 03_r1_r2_slash_trail.png            Mid-swing R1 / R2 capture with greatsword ribbon trail & dummy HP reduced
//   - 04_guard_sparks.png                 Dummy timed swing blocked frontally with 2H guard + sparks + stamina ghost
//   - 05_estus_drink.png                  Drinking Estus flask after taking damage (flask 5 -> 4, HP recovering)
//   - 06_column_wall_and_tab_recovery.png Camera near Gothic column (spring-arm pull-in) + Tab Viewer recovery check
//
// Also collects hardware GPU adapter info, 60-frame Play-mode frame-interval & CPU profile timings,
// and RHI Debug GPU pass attribution & timing (`rhi summary --passes`, `rhi timing`) in Play mode.
//
// Usage:
//   node scripts/capture-player-views.mjs [--output <dir>] [--metrics|--no-metrics] [--rhi|--no-rhi] [--only <slugs>] [--keep-alive]

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEMO_ROOT = resolve(SCRIPT_DIR, '..');
const FORGEAX_BIN = resolve(DEMO_ROOT, 'node_modules/.bin/forgeax');

function parseArgs(argv) {
  let outputDir = resolve(DEMO_ROOT, 'artifacts/player-qa');
  let collectMetrics = true;
  let collectRhi = true;
  let keepAlive = false;
  /** @type {Set<string> | null} */
  let onlySlugs = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--output' && argv[i + 1]) {
      outputDir = resolve(process.cwd(), argv[i + 1]);
      i += 1;
    } else if (arg === '--metrics') {
      collectMetrics = true;
    } else if (arg === '--no-metrics') {
      collectMetrics = false;
    } else if (arg === '--rhi') {
      collectRhi = true;
    } else if (arg === '--no-rhi') {
      collectRhi = false;
    } else if (arg === '--keep-alive') {
      keepAlive = true;
    } else if (arg === '--only' && argv[i + 1]) {
      onlySlugs = new Set(
        argv[i + 1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
      i += 1;
    }
  }
  return { outputDir, collectMetrics, collectRhi, keepAlive, onlySlugs };
}

function runForgeax(args, timeoutMs = 180_000) {
  const stdout = execFileSync(FORGEAX_BIN, [...args, '--json'], {
    cwd: DEMO_ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const trimmed = stdout.trim();
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart < 0) {
    throw new Error(`forgeax ${args.join(' ')} returned non-JSON output: ${trimmed}`);
  }
  return JSON.parse(trimmed.slice(jsonStart));
}

function runEval(revision, bodyCode, timeoutMs = 60_000) {
  const safeCode = `(async () => { const __res = await (${bodyCode}); return JSON.parse(JSON.stringify(__res ?? null)); })()`;
  const res = runForgeax(['dev', 'eval', '--revision', revision, '--code', safeCode], timeoutMs);
  if (!res.ok) {
    throw new Error(`dev eval failed: ${JSON.stringify(res)}`);
  }
  return res.value?.result ?? null;
}

function summarize(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return { samples: 0, avgMs: null, p50Ms: null, p95Ms: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  const pick = (p) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
  return {
    samples: values.length,
    avgMs: Number(avg.toFixed(2)),
    p50Ms: Number(pick(0.5).toFixed(2)),
    p95Ms: Number(pick(0.95).toFixed(2)),
  };
}

/** Shared helper snippet injected into `dev eval` scripts for live controller/viewer access. */
const HELPER_PREAMBLE = `
  const viewer = globalThis[Symbol.for('astral-clocktower/sanctuary-viewer')];
  const arbiter = globalThis[Symbol.for('astral-clocktower/sanctuary-mode-arbiter')];
  const vfx = globalThis[Symbol.for('souls-greatsword-player/vfx-service')];
  const ctrl = arbiter?.getPlayerController(world);
  if (!viewer || !arbiter || !ctrl) {
    throw new Error('Missing sanctuary viewer, mode arbiter, or SoulsPlayerControllerResource');
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFrames = async (n) => {
    for (let i = 0; i < n; i += 1) {
      await new Promise((r) => requestAnimationFrame(r));
    }
  };
  const distXZ = (a, b) => Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[2] ?? 0) - (b[2] ?? 0));
  const waitUntil = async (pred, timeoutMs = 8000) => {
    const start = performance.now();
    while (performance.now() - start < timeoutMs) {
      if (pred()) return true;
      await waitFrames(1);
    }
    return false;
  };
  const clearQaTimers = () => {
    const bag = globalThis.__qaCombatTimers;
    if (Array.isArray(bag)) {
      for (const id of bag) {
        clearTimeout(id);
        clearInterval(id);
      }
      bag.length = 0;
    }
    globalThis.__qaCombatTimers = [];
  };
  const scheduleQa = (ms, fn) => {
    if (!Array.isArray(globalThis.__qaCombatTimers)) globalThis.__qaCombatTimers = [];
    const id = setTimeout(() => {
      try { fn(); } catch {}
    }, ms);
    globalThis.__qaCombatTimers.push(id);
    return id;
  };
  const applyViewerState = (mode, dummy = false, dummyAttack = false) => {
    viewer.setHudVisible(false);
    viewer.selectCamera('master');
    viewer.setLightFunctionEnabled(true);
    viewer.setLightFunctionPip(false);
    viewer.setLightFunctionSaturation(0.72);
    viewer.setWaterVisible(true);
    viewer.setPlanarReflection({ enabled: true });
    viewer.setFogEnabled(true);
    viewer.setClockworkTime(0, { pause: true });
    arbiter.applyQuery({
      view: 'master',
      mode,
      dummy,
      dummyAttack,
      lf: true,
      lfPip: false,
      lfSat: 0.72,
      clock: 'pause',
      clockTime: 0,
      water: true,
      planar: true,
      fog: true,
      hud: false,
      cutawayRoof: undefined,
      cutawayEastUpper: undefined,
    });
  };
  const walkToTargetXZ = async (targetXZ, stopDistM, timeoutMs = 8000, sprint = false) => {
    const start = performance.now();
    while (performance.now() - start < timeoutMs) {
      const t = ctrl.getTelemetry();
      const dx = targetXZ[0] - t.pos[0];
      const dz = targetXZ[1] - t.pos[2];
      const d = Math.hypot(dx, dz);
      if (d <= stopDistM) break;
      const camYaw = t.camera.yawRad;
      // Camera forward XZ = (-sin(camYaw), -cos(camYaw)), right XZ = (cos(camYaw), -sin(camYaw))
      const fwdX = -Math.sin(camYaw);
      const fwdZ = -Math.cos(camYaw);
      const rightX = Math.cos(camYaw);
      const rightZ = -Math.sin(camYaw);
      const dirX = dx / d;
      const dirZ = dz / d;
      const moveForward = dirX * fwdX + dirZ * fwdZ;
      const moveRight = dirX * rightX + dirZ * rightZ;
      ctrl.setSyntheticInput({
        moveForward,
        moveRight,
        spaceHeld: sprint,
        pointerLocked: true,
      });
      await waitFrames(2);
    }
    ctrl.setSyntheticInput({ moveForward: 0, moveRight: 0, spaceHeld: false, pointerLocked: true });
    await waitFrames(6);
  };
`;

function lookFrame(revision, rawDir, destPath, hideUi = false) {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const lookRes = runForgeax([
      'dev',
      'look',
      '--hide-ui',
      hideUi ? 'true' : 'false',
      '--viewports',
      '1280x720',
      '--output',
      rawDir,
    ]);
    if (!lookRes.ok) {
      throw new Error(`dev look failed: ${JSON.stringify(lookRes)}`);
    }
    revision = lookRes.value?.revision ?? revision;
    const view = lookRes.value?.views?.[0];
    if (!view?.screenshot) {
      throw new Error(`Missing screenshot in dev look output: ${JSON.stringify(lookRes)}`);
    }
    copyFileSync(view.screenshot, destPath);
    if (statSync(destPath).size >= 25_000) {
      return {
        revision,
        view,
        elapsedMs: lookRes.value?.elapsedMs ?? null,
        errors: lookRes.value?.errors ?? { console: 0, page: 0 },
      };
    }
    unlinkSync(destPath);
  }
  throw new Error(`Screenshot ${destPath} stayed below 25,000 bytes after ${maxAttempts} attempts`);
}

function querySceneGeometryStats(revision) {
  const code = `
    (async () => {
      const { MeshFilter, MeshRenderer, Visibility, VisibilityStateValue } = await _import('@forgeax/engine/render');
      const q = world.query({ read: [MeshFilter, MeshRenderer] }).unwrap();
      let meshEntities = 0;
      let visibleEntities = 0;
      let resolvedMeshEntities = 0;
      let submeshDraws = 0;
      let totalTriangles = 0;
      const uniqueMeshes = new Set();
      q.forEach((row) => {
        const entity = row.entity;
        const mf = row.get(MeshFilter);
        const mr = row.get(MeshRenderer);
        const handle = mf.assetHandle;
        meshEntities += 1;
        uniqueMeshes.add(String(handle));
        let isVisible = true;
        if (world.hasComponent(entity, Visibility)) {
          const vis = world.get(entity, Visibility).unwrap();
          if (vis && vis.state === VisibilityStateValue.hidden) isVisible = false;
        }
        if (!isVisible) return;
        visibleEntities += 1;
        const readRes = assets.read(handle);
        const asset = readRes && readRes.ok ? readRes.value : readRes;
        const matCount = Array.isArray(mr?.materials) ? mr.materials.length : 0;
        const submeshes = asset && Array.isArray(asset.submeshes) && asset.submeshes.length > 0
          ? asset.submeshes.length
          : Math.max(1, matCount || (asset && Array.isArray(asset.materialSlots) ? asset.materialSlots.length : 1));
        submeshDraws += submeshes;
        const geomRes = typeof assets.readMeshGeometry === 'function' ? assets.readMeshGeometry(handle) : null;
        const geom = geomRes && geomRes.ok ? geomRes.value : (asset && asset.kind === 'mesh' ? asset : null);
        if (geom) {
          resolvedMeshEntities += 1;
          const idxCount = geom.indices
            ? geom.indices.length
            : (geom.attributes && geom.attributes.position ? geom.attributes.position.length / 3 : 0);
          totalTriangles += Math.floor(idxCount / 3);
        }
      });
      let adapterInfo = null;
      try {
        if (typeof navigator !== 'undefined' && navigator.gpu && typeof navigator.gpu.requestAdapter === 'function') {
          const adapter = await navigator.gpu.requestAdapter();
          if (adapter && adapter.info) {
            adapterInfo = {
              vendor: adapter.info.vendor || '',
              architecture: adapter.info.architecture || '',
              device: adapter.info.device || '',
              description: adapter.info.description || '',
              isFallbackAdapter: Boolean(adapter.isFallbackAdapter),
            };
          }
        }
      } catch {}
      return {
        meshEntities,
        visibleEntities,
        resolvedMeshEntities,
        uniqueMeshes: uniqueMeshes.size,
        submeshDraws,
        totalTriangles,
        adapterInfo,
      };
    })()
  `;
  return runEval(revision, code);
}

function samplePlayModeMetrics(revision) {
  const rafCode = `
    (async () => {
      const intervals = [];
      let prev = performance.now();
      for (let i = 0; i < 68; i += 1) {
        await new Promise((r) => requestAnimationFrame(r));
        const now = performance.now();
        if (i >= 8) intervals.push(now - prev);
        prev = now;
      }
      return intervals;
    })()
  `;
  const rafValues = runEval(revision, rafCode);
  const frameIntervalMs = summarize(rafValues ?? []);

  let engineUpdateProfileMs = null;
  try {
    const profRes = runForgeax(['profile', 'capture', '--revision', revision, '--frame-limit', '60']);
    const profPath = profRes?.value?.artifact?.path ?? profRes?.value?.artifact?.uri;
    if (profPath) {
      const profDoc = JSON.parse(readFileSync(profPath, 'utf8'));
      const updateMs = (profDoc.records ?? [])
        .filter((r) => r.phase === 'world-update-primary' && typeof r.durationMicros === 'number')
        .map((r) => r.durationMicros / 1000);
      engineUpdateProfileMs = summarize(updateMs);
    }
  } catch {
    // Optional profile capture
  }

  const viewStatus = runForgeax(['dev', 'status', '--detail']);
  const perf = viewStatus?.value?.execution?.performance ?? null;

  return {
    frameIntervalMs,
    engineUpdateProfileMs,
    cumulativeHostFrameMs: perf?.hostFrameMs
      ? {
          samples: perf.hostFrameMs.samples,
          p50Ms: Number(perf.hostFrameMs.p50.toFixed(2)),
          p95Ms: Number(perf.hostFrameMs.p95.toFixed(2)),
        }
      : null,
    cumulativeEngineUpdateMs: perf?.engineUpdateMs
      ? {
          samples: perf.engineUpdateMs.samples,
          p50Ms: Number(perf.engineUpdateMs.p50.toFixed(2)),
          p95Ms: Number(perf.engineUpdateMs.p95.toFixed(2)),
        }
      : null,
  };
}

function summarizeRhiPasses(tapePath) {
  try {
    const result = runForgeax(['rhi', 'summary', '--artifact', tapePath, '--passes'], 120_000);
    return result.ok ? result.value?.summary ?? result.value : { ok: false, error: result.error ?? result };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

function replayRhiTiming(tapePath) {
  try {
    const result = runForgeax(['rhi', 'timing', tapePath], 180_000);
    return result.ok ? result.value : { ok: false, error: result.error ?? result };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
}

function finishRhiReplay(rhiDiagnostics) {
  for (const diag of Object.values(rhiDiagnostics)) {
    if (diag && typeof diag === 'object' && 'ok' in diag && diag.ok && 'tapePath' in diag && diag.tapePath && !diag.timing) {
      diag.timing = replayRhiTiming(String(diag.tapePath));
    }
  }
}

function captureRhiDiagnostics(slug, runTimingNow = false) {
  try {
    const capRes = runForgeax(['rhi', 'capture'], 180_000);
    if (!capRes.ok) {
      return { ok: false, stage: 'capture', error: capRes.error ?? capRes };
    }
    const tapePath = capRes.value?.path ?? capRes.value?.artifact?.path;
    const digest = capRes.value?.digest ?? capRes.value?.artifact?.digest ?? null;
    if (!tapePath) {
      return { ok: false, stage: 'capture', error: 'Missing tape path in rhi capture output' };
    }

    const summaryPasses = summarizeRhiPasses(tapePath);
    const timing = runTimingNow ? replayRhiTiming(tapePath) : null;

    return {
      ok: true,
      slug,
      frameId: capRes.value?.frameId ?? null,
      bytes: capRes.value?.bytes ?? null,
      tapePath,
      digest,
      summaryPasses,
      timing,
    };
  } catch (err) {
    return { ok: false, stage: 'exception', error: String(err?.message ?? err) };
  }
}

/** @type {readonly {
 *   slug: string;
 *   label: string;
 *   stage: (rev: string) => unknown;
 *   postCheck?: (rev: string) => unknown;
 *   rhiCapture?: boolean;
 *   sampleMetrics?: boolean;
 * }[]} */
const PLAYER_SHOTS = [
  {
    slug: '00_master_regression',
    label: '00 Master Regression (?view=master, viewer mode, zero HUD leakage)',
    stage: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          ctrl.setSyntheticInput(null);
          applyViewerState('viewer', false, false);
          await waitFrames(12);
          return {
            mode: arbiter.getMode(),
            viewer: viewer.getSnapshot(),
            telemetry: ctrl.getTelemetry(),
          };
        })()`,
      ),
  },
  {
    slug: '01_play_idle_reflection',
    label: '01 Play Idle + Shallow Water Reflection + Souls HUD (?mode=play&dummy=on)',
    sampleMetrics: true,
    rhiCapture: true,
    stage: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          applyViewerState('play', true, false);
          ctrl.reset();
          ctrl.setDummyEnabled(true);
          ctrl.setDummyAttacking(false);
          // Hide initial un-locked prompt banner by marking pointerLocked true briefly, then settle idle.
          ctrl.setSyntheticInput({ pointerLocked: true });
          await waitFrames(18);
          return {
            mode: arbiter.getMode(),
            telemetry: ctrl.getTelemetry(),
            hud: ctrl.getHudSnapshot(),
            vfx: vfx?.getState?.() ?? null,
          };
        })()`,
      ),
  },
  {
    slug: '02_lockon_strafe_roll',
    label: '02 Lock-on Torso Reticle + Strafe & Dodge Roll Shallow-Water Ripples',
    stage: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          applyViewerState('play', true, false);
          ctrl.reset();
          ctrl.setDummyEnabled(true);
          ctrl.setDummyAttacking(false);
          await walkToTargetXZ([0, 5.2], 0.3, 8000, false);
          const lockRes = ctrl.triggerLockToggle();
          await waitFrames(10);
          // Strafe right briefly to generate water ripples, then schedule a real dodge roll
          // timed so dev look captures mid-roll / roll-land with active ripples & lock-on dot.
          ctrl.setSyntheticInput({ moveRight: 1, moveForward: 0, pointerLocked: true });
          await waitFrames(10);
          scheduleQa(360, () => {
            ctrl.setSyntheticInput({ moveRight: 1, moveForward: 0.1, spaceHeld: true, pointerLocked: true });
          });
          scheduleQa(435, () => {
            ctrl.setSyntheticInput({ moveRight: 1, moveForward: 0.1, spaceHeld: false, pointerLocked: true });
          });
          scheduleQa(1050, () => {
            ctrl.setSyntheticInput({ moveRight: 0, moveForward: 0, spaceHeld: false, pointerLocked: true });
          });
          return {
            lockRes,
            telemetry: ctrl.getTelemetry(),
            hud: ctrl.getHudSnapshot(),
          };
        })()`,
      ),
    postCheck: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          ctrl.setSyntheticInput({ pointerLocked: true });
          return { telemetry: ctrl.getTelemetry(), hud: ctrl.getHudSnapshot() };
        })()`,
      ),
  },
  {
    slug: '03_r1_r2_slash_trail',
    label: '03 Mid-Swing Greatsword Slash Ribbon Trail + 2H Grip + Dummy HP Reduced',
    rhiCapture: true,
    stage: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          applyViewerState('play', true, false);
          ctrl.reset();
          ctrl.setDummyEnabled(true);
          ctrl.setDummyAttacking(false);
          await walkToTargetXZ([0, 3.65], 0.25, 8000, false);
          ctrl.triggerLockToggle();
          await walkToTargetXZ([0, 3.55], 0.25, 4000, false);
          await waitFrames(18);
          // Land an initial R1 hit so dummy HP is visibly reduced (2000 -> 1680) before capturing mid-swing R1-1/R1-2.
          ctrl.setSyntheticInput({ lmbHeld: true, pointerLocked: true });
          await waitFrames(6);
          ctrl.setSyntheticInput({ lmbHeld: false, pointerLocked: true });
          await waitUntil(() => ctrl.getTelemetry().dummy.hp < 2000, 4000);
          await waitUntil(() => ctrl.getTelemetry().actionState === 'idle', 4000);
          await waitFrames(20);
          // Track peak VFX visibility during the capture window.
          globalThis.__qaVfxPeak = { ribbonVisible: false, maxRibbonSamples: 0, maxParticles: 0, states: [] };
          const monitorId = setInterval(() => {
            const st = vfx?.getState?.();
            const act = ctrl.getTelemetry().actionState;
            if (st) {
              if (st.ribbonVisible) globalThis.__qaVfxPeak.ribbonVisible = true;
              if (st.ribbonSampleCount > globalThis.__qaVfxPeak.maxRibbonSamples) {
                globalThis.__qaVfxPeak.maxRibbonSamples = st.ribbonSampleCount;
              }
              if (st.activeParticleCount > globalThis.__qaVfxPeak.maxParticles) {
                globalThis.__qaVfxPeak.maxParticles = st.activeParticleCount;
              }
            }
            if (!globalThis.__qaVfxPeak.states.includes(act)) {
              globalThis.__qaVfxPeak.states.push(act);
            }
          }, 16);
          globalThis.__qaCombatTimers.push(monitorId);
          // Schedule a real R1-1 -> R1-2 combo timed directly into the dev look capture window (~780-880ms).
          scheduleQa(400, () => {
            ctrl.setSyntheticInput({ lmbHeld: true, pointerLocked: true });
          });
          scheduleQa(490, () => {
            ctrl.setSyntheticInput({ lmbHeld: false, pointerLocked: true });
          });
          scheduleQa(740, () => {
            ctrl.setSyntheticInput({ lmbHeld: true, pointerLocked: true });
          });
          scheduleQa(830, () => {
            ctrl.setSyntheticInput({ lmbHeld: false, pointerLocked: true });
          });
          return {
            preSwingTelemetry: ctrl.getTelemetry(),
            hud: ctrl.getHudSnapshot(),
          };
        })()`,
      ),
    postCheck: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          ctrl.setSyntheticInput({ pointerLocked: true });
          return {
            telemetry: ctrl.getTelemetry(),
            hud: ctrl.getHudSnapshot(),
            vfx: vfx?.getState?.() ?? null,
            vfxPeak: globalThis.__qaVfxPeak ?? null,
          };
        })()`,
      ),
  },
  {
    slug: '04_guard_sparks',
    label: '04 Dummy Timed Swing Blocked Frontally (2H Guard + Sparks + Chip HP & Stamina Ghost)',
    stage: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          applyViewerState('play', true, false);
          ctrl.reset();
          ctrl.setDummyEnabled(true);
          ctrl.setDummyAttacking(false);
          await walkToTargetXZ([0, 3.85], 0.25, 8000, false);
          ctrl.triggerLockToggle();
          await waitFrames(18);
          // Hold 2H greatsword guard (RMB) and start dummy timed swings (G).
          // Dummy telegraph is 0.70s before active strike -> starting it immediately right before
          // returning means the strike lands right at ~700ms, squarely inside dev look (~750-850ms),
          // showing guard_impact pose, 14-18 warm orange metallic sparks, 946/1000 HP, drained stamina,
          // and classic 0.35s delayed yellow ghost bars!
          ctrl.setSyntheticInput({ rmbHeld: true, pointerLocked: true });
          await waitFrames(6);
          ctrl.setDummyAttacking(true);
          await waitUntil(() => ctrl.getPracticeDummy().getTelemetry().attackPhase === 'telegraph', 2500);
          // Wait ~260ms into the 700ms telegraph so the dummy's active strike lands at ~440ms
          // after eval returns — right inside dev look's capture window with live sparks & yellow ghost bar!
          await sleep(260);
          return {
            preImpactTelemetry: ctrl.getTelemetry(),
            dummyTelemetry: ctrl.getPracticeDummy().getTelemetry(),
          };
        })()`,
      ),
    postCheck: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          ctrl.setDummyAttacking(false);
          ctrl.setSyntheticInput({ rmbHeld: false, pointerLocked: true });
          return {
            telemetry: ctrl.getTelemetry(),
            hud: ctrl.getHudSnapshot(),
            vfx: vfx?.getState?.() ?? null,
            vfxPeak: globalThis.__qaVfxPeak ?? null,
          };
        })()`,
      ),
  },
  {
    slug: '05_estus_drink',
    label: '05 Estus Flask Drink After Damage (Flask 5 -> 4, HP Recovering)',
    stage: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          applyViewerState('play', true, false);
          ctrl.reset();
          ctrl.setDummyEnabled(true);
          ctrl.setDummyAttacking(false);
          await walkToTargetXZ([0, 3.85], 0.25, 8000, false);
          ctrl.triggerLockToggle();
          await waitFrames(10);
          // Take one real unblocked dummy hit (180 dmg -> HP 820/1000) so Estus heal is clearly visible.
          ctrl.setDummyAttacking(true);
          await waitUntil(() => ctrl.getTelemetry().hp < 1000, 6000);
          ctrl.setDummyAttacking(false);
          await waitUntil(() => ctrl.getTelemetry().actionState === 'idle', 4000);
          // Step back slightly for clean silhouette framing while locked on.
          ctrl.setSyntheticInput({ moveForward: -1, pointerLocked: true });
          await waitFrames(18);
          ctrl.setSyntheticInput({ moveForward: 0, pointerLocked: true });
          await waitFrames(10);
          const preEstus = ctrl.getTelemetry();
          // Trigger real Estus drink (R): 68 frames (1.13s), flask consumed & heal starts at F39 (650ms).
          // Returning right as Estus starts lets dev look capture around F45-F52 (flask 5 -> 4, HP rising, drinking pose)!
          ctrl.setSyntheticInput({ estusHeld: true, pointerLocked: true });
          await waitFrames(4);
          ctrl.setSyntheticInput({ estusHeld: false, pointerLocked: true });
          await waitUntil(() => ctrl.getTelemetry().actionState === 'estus_drink', 2000);
          return {
            preEstus,
            drinkingTelemetry: ctrl.getTelemetry(),
          };
        })()`,
      ),
    postCheck: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          ctrl.setSyntheticInput({ pointerLocked: true });
          return { telemetry: ctrl.getTelemetry(), hud: ctrl.getHudSnapshot() };
        })()`,
      ),
  },
  {
    slug: '06_column_wall_and_tab_recovery',
    label: '06 Gothic Column Camera Spring-Arm Pull-In + Tab Viewer Recovery',
    stage: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          applyViewerState('play', true, false);
          ctrl.reset();
          ctrl.setDummyEnabled(true);
          ctrl.setDummyAttacking(false);
          // Walk near west Gothic column col-west-2 at [-8.2, 0, 6.0] so camera raycast intersects the column.
          await walkToTargetXZ([-6.1, 5.6], 0.35, 10000, true);
          // Sweep camera yaw until the 5-ray spring arm pulls cleanly inside the stone column without clipping
          // (preferring 1.25m..2.65m arm length so both the knight silhouette and column pull-in read clearly).
          let occludedHit = false;
          for (let step = 0; step < 110; step += 1) {
            ctrl.setSyntheticInput({ mouseDeltaX: 28, mouseDeltaY: 0, pointerLocked: true });
            await waitFrames(2);
            const cam = ctrl.getTelemetry().camera;
            if (cam.occluded && cam.armLength >= 1.25 && cam.armLength <= 2.65) {
              occludedHit = true;
              break;
            }
          }
          if (!occludedHit) {
            for (let step = 0; step < 60; step += 1) {
              ctrl.setSyntheticInput({ mouseDeltaX: 36, mouseDeltaY: 0, pointerLocked: true });
              await waitFrames(2);
              const cam = ctrl.getTelemetry().camera;
              if (cam.occluded && cam.armLength < 2.8) {
                occludedHit = true;
                break;
              }
            }
          }
          ctrl.setSyntheticInput({ pointerLocked: true });
          await waitFrames(4);
          return {
            occludedHit,
            telemetry: ctrl.getTelemetry(),
            hud: ctrl.getHudSnapshot(),
          };
        })()`,
      ),
    postCheck: (rev) =>
      runEval(
        rev,
        `(async () => {
          ${HELPER_PREAMBLE}
          clearQaTimers();
          ctrl.setSyntheticInput(null);
          // Trigger Tab mode toggle back to Viewer mode and confirm clean 01_master restoration.
          arbiter.toggleMode();
          await waitFrames(14);
          return {
            recoveredMode: arbiter.getMode(),
            viewer: viewer.getSnapshot(),
            telemetry: ctrl.getTelemetry(),
          };
        })()`,
      ),
  },
];

function startCaptureOwner(collectRhi) {
  let startedByScript = false;
  let status = runForgeax(['dev', 'status', '--detail']);
  const phase = status.value?.phase;
  const needsRhiRestart =
    collectRhi && status.ok && phase === 'ready' && !status.value?.rhiCapture;
  if (!status.ok || phase !== 'ready' || needsRhiRestart) {
    if (phase && phase !== 'stopped') {
      try {
        runForgeax(['dev', 'stop']);
      } catch {
        // Ignore stop errors before fresh start
      }
    }
    const startArgs = ['dev', 'start', '--headless', 'true'];
    if (collectRhi) {
      startArgs.push('--rhi-capture', 'true');
    }
    status = runForgeax(startArgs, 300_000);
    if (!status.ok || status.value?.phase !== 'ready') {
      throw new Error(`Failed to start dev owner: ${JSON.stringify(status)}`);
    }
    startedByScript = true;
  }
  return { status, startedByScript };
}

function captureShotRhi(latestRevision, slug, rhiDiagnostics, keepAlive) {
  if (slug === '01_play_idle_reflection') {
    rhiDiagnostics['play_idle_planar'] = captureRhiDiagnostics('play_idle_planar', keepAlive);
    // Also capture main-view submit (`planar: false`) so LightFunction + shadow + opaque knight/dummy
    // + shallow water + post-processing passes are all captured cleanly.
    runEval(
      latestRevision,
      `(async () => {
        const viewer = globalThis[Symbol.for('astral-clocktower/sanctuary-viewer')];
        viewer.setPlanarReflection({ enabled: false });
        for (let i = 0; i < 6; i += 1) await new Promise((r) => requestAnimationFrame(r));
        return true;
      })()`,
    );
    rhiDiagnostics['play_idle_mainview'] = captureRhiDiagnostics('play_idle_mainview', keepAlive);
    runEval(
      latestRevision,
      `(async () => {
        const viewer = globalThis[Symbol.for('astral-clocktower/sanctuary-viewer')];
        viewer.setPlanarReflection({ enabled: true });
        for (let i = 0; i < 4; i += 1) await new Promise((r) => requestAnimationFrame(r));
        return true;
      })()`,
    );
  } else if (slug === '03_r1_r2_slash_trail') {
    // Trigger an active slash with planar off so main-view submit captures active ribbon + knight draw.
    runEval(
      latestRevision,
      `(async () => {
        ${HELPER_PREAMBLE}
        viewer.setPlanarReflection({ enabled: false });
        ctrl.setSyntheticInput({ lmbHeld: true, pointerLocked: true });
        await waitFrames(4);
        ctrl.setSyntheticInput({ lmbHeld: false, pointerLocked: true });
        await waitUntil(() => (vfx?.getState?.()?.ribbonVisible ?? false) === true, 1500);
        return vfx?.getState?.() ?? null;
      })()`,
    );
    rhiDiagnostics['play_combat_vfx_mainview'] = captureRhiDiagnostics(
      'play_combat_vfx_mainview',
      keepAlive,
    );
    runEval(
      latestRevision,
      `(async () => {
        const viewer = globalThis[Symbol.for('astral-clocktower/sanctuary-viewer')];
        viewer.setPlanarReflection({ enabled: true });
        for (let i = 0; i < 4; i += 1) await new Promise((r) => requestAnimationFrame(r));
        return true;
      })()`,
    );
  }
}

function collectShots(latestRevision, { outputDir, rawDir, onlySlugs, collectMetrics, collectRhi, keepAlive }) {
  const selectedShots = onlySlugs
    ? PLAYER_SHOTS.filter((s) => onlySlugs.has(s.slug))
    : PLAYER_SHOTS;

  const results = [];
  /** @type {Record<string, unknown>} */
  const rhiDiagnostics = {};
  let playSceneStats = null;
  let tabRecoveryCheck = null;

  for (const shot of selectedShots) {
    const staged = shot.stage(latestRevision);
    const destPath = resolve(outputDir, `${shot.slug}.png`);
    const { revision, view, elapsedMs, errors } = lookFrame(latestRevision, rawDir, destPath, false);
    latestRevision = revision;

    const post = shot.postCheck ? shot.postCheck(latestRevision) : null;

    let metrics = null;
    if (collectMetrics && shot.sampleMetrics) {
      playSceneStats = querySceneGeometryStats(latestRevision);
      metrics = samplePlayModeMetrics(latestRevision);
    }

    if (collectRhi && shot.rhiCapture) {
      captureShotRhi(latestRevision, shot.slug, rhiDiagnostics, keepAlive);
    }

    if (shot.slug === '06_column_wall_and_tab_recovery') {
      const recoveryDest = resolve(outputDir, '06b_tab_master_recovery.png');
      const recLook = lookFrame(latestRevision, rawDir, recoveryDest, false);
      latestRevision = recLook.revision;
      tabRecoveryCheck = {
        screenshot: recoveryDest,
        errors: recLook.errors,
        post,
      };
    }

    results.push({
      slug: shot.slug,
      label: shot.label,
      screenshot: destPath,
      width: view.width,
      height: view.height,
      lookElapsedMs: elapsedMs,
      errors,
      staged,
      post,
      metrics,
    });
  }
  return { latestRevision, results, rhiDiagnostics, playSceneStats, tabRecoveryCheck };
}

function main() {
  const { outputDir, collectMetrics, collectRhi, keepAlive, onlySlugs } = parseArgs(
    process.argv.slice(2),
  );
  mkdirSync(outputDir, { recursive: true });
  const rawDir = resolve(outputDir, '_raw');
  mkdirSync(rawDir, { recursive: true });

  const owner = startCaptureOwner(collectRhi);
  const { status } = owner;
  let startedByScript = owner.startedByScript;

  try {
    const initialRevision = status.value.revision;
    try {
      runForgeax(['dev', 'camera', 'release', '--revision', initialRevision]);
    } catch {
      // Ignore if not currently held
    }

    const captured = collectShots(initialRevision, {
      outputDir, rawDir, onlySlugs, collectMetrics, collectRhi, keepAlive,
    });
    const { latestRevision, results, rhiDiagnostics, playSceneStats, tabRecoveryCheck } = captured;

    // Restore default clean 01_master Viewer state before exiting.
    runEval(
      latestRevision,
      `(async () => {
        ${HELPER_PREAMBLE}
        clearQaTimers();
        ctrl.setSyntheticInput(null);
        applyViewerState('viewer', false, false);
        await waitFrames(8);
        return viewer.getSnapshot();
      })()`,
    );

    const finalStatus = runForgeax(['dev', 'status', '--detail']);
    const report = {
      capturedAt: new Date().toISOString(),
      revision: latestRevision,
      backend: finalStatus.value?.backend ?? status.value?.backend ?? 'unknown',
      rhiCaptureEnabled: Boolean(finalStatus.value?.rhiCapture ?? status.value?.rhiCapture),
      playSceneStats,
      execution: finalStatus.value?.execution ?? null,
      rhiDiagnostics,
      tabRecoveryCheck,
      views: results,
    };
    const reportPath = resolve(outputDir, 'player-qa-capture.json');
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    // Stop the live browser BEFORE running RHI replay timing so the GPU is idle during replay.
    if (startedByScript && !keepAlive) {
      try {
        runForgeax(['dev', 'stop']);
        startedByScript = false;
      } catch {
        // Best-effort cleanup
      }
      if (collectRhi) {
        finishRhiReplay(rhiDiagnostics);
        writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      }
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          reportPath,
          shotCount: results.length,
          backend: report.backend,
          rhiCaptureEnabled: report.rhiCaptureEnabled,
          playSceneStats,
          rhiCaptured: Object.keys(rhiDiagnostics),
          views: results.map((v) => ({
            slug: v.slug,
            screenshot: v.screenshot,
            width: v.width,
            height: v.height,
            lookElapsedMs: v.lookElapsedMs,
            errors: v.errors,
            frameIntervalAvgMs: v.metrics?.frameIntervalMs?.avgMs ?? null,
            frameIntervalP95Ms: v.metrics?.frameIntervalMs?.p95Ms ?? null,
            engineUpdateAvgMs: v.metrics?.engineUpdateProfileMs?.avgMs ?? null,
            engineUpdateP95Ms: v.metrics?.engineUpdateProfileMs?.p95Ms ?? null,
          })),
        },
        null,
        2,
      ),
    );
  } finally {
    if (startedByScript && !keepAlive) {
      try {
        runForgeax(['dev', 'stop']);
      } catch {
        // Best-effort cleanup
      }
    }
  }
}

main();
