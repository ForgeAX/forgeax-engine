#!/usr/bin/env node
// Captures all 15 Astral Clocktower V2 full-moon night shots (1280x720, hardware WebGPU)
// via a single warmed `forgeax dev start --headless true --rhi-capture true` session:
//   - 8 canonical views (01_master .. 08_water_reflection)
//   - 3 fixed-camera clockwork timestamps (t0=0s, t1=35s, t2=75s) on 07_clockwork_shadow
//   - RGB LightFunction A/B shots of the 12-petal kaleidoscope (lf=off, lfSat=1.0, lfPip=on)
//     on 06_rgb_projection; the atlas preview shows the rose and the shared east lancet slot
//   - Shallow-water & PlanarReflection A/B shots (planar=off, water=off) on 08_water_reflection
// Also collects real hardware GPU adapter info, scene draw/triangle stats, 60-frame frame-interval
// & CPU profile timings, and RHI Debug frame capture (`rhi summary --passes`, `rhi timing`).
//
// Usage:
//   node scripts/capture-views.mjs [--output <dir>] [--metrics|--no-metrics] [--rhi|--no-rhi] [--only <slugs>] [--keep-alive]

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEMO_ROOT = resolve(SCRIPT_DIR, '..');
const FORGEAX_BIN = resolve(DEMO_ROOT, 'node_modules/.bin/forgeax');

/** @typedef {{
 *   slug: string;
 *   view: string;
 *   label: string;
 *   referenceImage?: string;
 *   lf?: boolean;
 *   lfPip?: boolean;
 *   lfSat?: number;
 *   clockTime?: number;
 *   water?: boolean;
 *   planar?: boolean;
 *   fog?: boolean;
 *   sampleMetrics?: boolean;
 *   rhiCapture?: boolean;
 * }} ShotSpec */

/** @type {readonly ShotSpec[]} */
const VERIFICATION_SHOTS = [
  {
    slug: '01_master',
    view: 'master',
    label: '01 Master Scene (full-moon night sky, lfSat=0.72, t=0s)',
    referenceImage: '01_scene/01_master_scene.png',
    clockTime: 0,
    sampleMetrics: true,
    rhiCapture: true,
  },
  {
    slug: '02_overhead',
    view: 'overhead',
    label: '02 Moonlit Overhead Layout (roof cutaway)',
    referenceImage: '01_scene/02_overhead_layout.png',
    clockTime: 0,
    sampleMetrics: true,
  },
  {
    slug: '03_player',
    view: 'player',
    label: '03 Player View of the Moonlit Rose Window',
    referenceImage: '01_scene/03_player_view.png',
    clockTime: 0,
    sampleMetrics: true,
  },
  {
    slug: '04_cutaway',
    view: 'cutaway',
    label: '04 Moonlit Isometric Cutaway (roof + east-upper cutaway)',
    referenceImage: '01_scene/04_isometric_cutaway.png',
    clockTime: 0,
    sampleMetrics: true,
  },
  {
    slug: '05_glass_closeup',
    view: 'glass-closeup',
    label: '05 12-Petal Kaleidoscope Glass & Clockwork Closeup',
    referenceImage: '03_material/15_stained_glass_detail.png',
    clockTime: 0,
    sampleMetrics: true,
  },
  {
    slug: '06_rgb_projection',
    view: 'rgb-projection',
    label: '06 Kaleidoscope RGB Projection (lf=on, lfSat=0.72)',
    referenceImage: '04_effects/16_rgb_window_projection.png',
    lf: true,
    lfPip: false,
    lfSat: 0.72,
    clockTime: 0,
    sampleMetrics: true,
    rhiCapture: true,
  },
  {
    slug: '06_rgb_projection_sat100',
    view: 'rgb-projection',
    label: '06 Kaleidoscope RGB Projection (lf=on, lfSat=1.00)',
    referenceImage: '04_effects/16_rgb_window_projection.png',
    lf: true,
    lfPip: false,
    lfSat: 1.0,
    clockTime: 0,
  },
  {
    slug: '06_rgb_projection_lf_off',
    view: 'rgb-projection',
    label: '06 Kaleidoscope RGB Projection A/B (lf=off)',
    lf: false,
    lfPip: false,
    lfSat: 0.72,
    clockTime: 0,
  },
  {
    slug: '06_rgb_projection_lf_pip',
    view: 'rgb-projection',
    label: '06 Atlas PiP: Rose and Three East Lancets (lf=on, lfPip=on)',
    lf: true,
    lfPip: true,
    lfSat: 0.72,
    clockTime: 0,
  },
  {
    slug: '07_clockwork_shadow_t0',
    view: 'clockwork-shadow',
    label: '07 Moonlit Clockwork Shadow Sweep (t0=0s)',
    referenceImage: '04_effects/17_clockwork_shadow.png',
    clockTime: 0,
    sampleMetrics: true,
  },
  {
    slug: '07_clockwork_shadow_t1',
    view: 'clockwork-shadow',
    label: '07 Moonlit Clockwork Shadow Sweep (t1=35s)',
    referenceImage: '04_effects/17_clockwork_shadow.png',
    clockTime: 35,
  },
  {
    slug: '07_clockwork_shadow_t2',
    view: 'clockwork-shadow',
    label: '07 Moonlit Clockwork Shadow Sweep (t2=75s)',
    referenceImage: '04_effects/17_clockwork_shadow.png',
    clockTime: 75,
  },
  {
    slug: '08_water_reflection',
    view: 'water-reflection',
    label: '08 Moonlit Shallow Water Reflection (water=on, planar=on)',
    referenceImage: '04_effects/18_shallow_water_reflection.png',
    water: true,
    planar: true,
    clockTime: 0,
    sampleMetrics: true,
    rhiCapture: true,
  },
  {
    slug: '08_water_reflection_planar_off',
    view: 'water-reflection',
    label: '08 Moonlit Shallow Water Reflection A/B (water=on, planar=off)',
    water: true,
    planar: false,
    clockTime: 0,
  },
  {
    slug: '08_water_reflection_water_off',
    view: 'water-reflection',
    label: '08 Moonlit Shallow Water Reflection A/B (water=off, planar=off)',
    water: false,
    planar: false,
    clockTime: 0,
  },
];

function parseArgs(argv) {
  let outputDir = resolve(DEMO_ROOT, 'artifacts/review');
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

function applyShotState(revision, shot) {
  const cfg = {
    view: shot.view,
    lf: shot.lf ?? true,
    lfPip: shot.lfPip ?? false,
    lfSat: shot.lfSat ?? 0.72,
    clockTime: shot.clockTime ?? 0,
    water: shot.water ?? true,
    planar: shot.planar ?? true,
    fog: shot.fog ?? true,
  };
  const code = `
    (async () => {
      const viewer = globalThis[Symbol.for('astral-clocktower/sanctuary-viewer')];
      if (!viewer) {
        throw new Error('SanctuaryViewerController not registered on globalThis');
      }
      const cfg = ${JSON.stringify(cfg)};
      viewer.setHudVisible(false);
      viewer.selectCamera(cfg.view);
      viewer.setLightFunctionEnabled(cfg.lf);
      viewer.setLightFunctionPip(cfg.lfPip);
      viewer.setLightFunctionSaturation(cfg.lfSat);
      viewer.setWaterVisible(cfg.water);
      viewer.setPlanarReflection({ enabled: cfg.planar });
      viewer.setFogEnabled(cfg.fog);
      viewer.setClockworkTime(cfg.clockTime, { pause: true });
      for (let i = 0; i < 10; i += 1) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      return viewer.getSnapshot();
    })()
  `;
  const res = runForgeax(['dev', 'eval', '--revision', revision, '--code', code]);
  if (!res.ok) {
    throw new Error(`dev eval applyShotState failed for ${shot.slug}: ${JSON.stringify(res)}`);
  }
  return res.value?.result ?? null;
}

function captureShot(revision, shot, rawDir, destPath) {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const snapshot = applyShotState(revision, shot);
    const lookRes = runForgeax([
      'dev',
      'look',
      '--hide-ui',
      'true',
      '--viewports',
      '1280x720',
      '--output',
      rawDir,
    ]);
    if (!lookRes.ok) {
      throw new Error(`dev look failed for ${shot.slug}: ${JSON.stringify(lookRes)}`);
    }
    revision = lookRes.value?.revision ?? revision;
    const view = lookRes.value?.views?.[0];
    if (!view?.screenshot) {
      throw new Error(`Missing screenshot path for ${shot.slug}: ${JSON.stringify(lookRes)}`);
    }
    copyFileSync(view.screenshot, destPath);
    if (statSync(destPath).size >= 25_000) {
      return { revision, snapshot, view, errors: lookRes.value?.errors ?? { console: 0, page: 0 } };
    }
    // An RHI capture toggle can leave a transient white frame.
    unlinkSync(destPath);
  }
  throw new Error(`Screenshot for ${shot.slug} stayed below 25,000 bytes after ${maxAttempts} attempts`);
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
  const res = runForgeax(['dev', 'eval', '--revision', revision, '--code', code]);
  return res?.value?.result ?? null;
}

function sampleViewMetrics(revision) {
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
  const rafRes = runForgeax(['dev', 'eval', '--revision', revision, '--code', rafCode]);
  const frameIntervalStats = summarize(rafRes?.value?.result ?? []);

  let engineProfileStats = null;
  try {
    const profRes = runForgeax(['profile', 'capture', '--revision', revision, '--frame-limit', '60']);
    const profPath = profRes?.value?.artifact?.path ?? profRes?.value?.artifact?.uri;
    if (profPath) {
      const profDoc = JSON.parse(readFileSync(profPath, 'utf8'));
      const updateMs = (profDoc.records ?? [])
        .filter((r) => r.phase === 'world-update-primary' && typeof r.durationMicros === 'number')
        .map((r) => r.durationMicros / 1000);
      engineProfileStats = summarize(updateMs);
    }
  } catch {
    // Optional profile capture
  }

  const viewStatus = runForgeax(['dev', 'status', '--detail']);
  const perf = viewStatus?.value?.execution?.performance ?? null;

  return {
    frameIntervalMs: frameIntervalStats,
    engineUpdateProfileMs: engineProfileStats,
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

function startCaptureOwner(collectRhi) {
  let startedByScript = false;
  let status = runForgeax(['dev', 'status', '--detail']);
  const needsRhiRestart = collectRhi && status.ok && status.value?.phase === 'ready' && !status.value?.rhiCapture;
  if (!status.ok || status.value?.phase !== 'ready' || needsRhiRestart) {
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

function collectShots(latestRevision, { outputDir, rawDir, onlySlugs, collectMetrics, collectRhi, keepAlive }) {
  const selectedShots = onlySlugs
    ? VERIFICATION_SHOTS.filter((s) => onlySlugs.has(s.slug))
    : VERIFICATION_SHOTS;

  // Ensure full enclosed hall before measuring geometry stats.
  applyShotState(latestRevision, VERIFICATION_SHOTS[0]);
  const sceneStats = collectMetrics ? querySceneGeometryStats(latestRevision) : null;

  const results = [];
  /** @type {Record<string, unknown>} */
  const rhiDiagnostics = {};

  for (const shot of selectedShots) {
    const destPath = resolve(outputDir, `${shot.slug}.png`);
    const { revision, snapshot, view, errors } = captureShot(latestRevision, shot, rawDir, destPath);
    latestRevision = revision;

    let metrics = null;
    if (collectMetrics && shot.sampleMetrics) {
      metrics = sampleViewMetrics(latestRevision);
    }

    if (collectRhi && shot.rhiCapture) {
      rhiDiagnostics[shot.slug] = captureRhiDiagnostics(shot.slug, keepAlive);
      // When PlanarReflection is active, `rhi capture` records submit #0 (PlanarReflection + mipgen).
      // For `01_master`, also capture the main-view submit (`planar: false`) so `light-function-atlas-bake`,
      // `standard-shadow-depth`, MSAA 4x `standard-forward-opaque`, `single-layer-medium`, and post-processing
      // are all verified in the same report.
      if (shot.slug === '01_master') {
        applyShotState(latestRevision, { ...shot, planar: false });
        rhiDiagnostics['01_master_mainview'] = captureRhiDiagnostics('01_master_mainview', keepAlive);
        applyShotState(latestRevision, shot);
      }
    }

    results.push({
      slug: shot.slug,
      view: shot.view,
      label: shot.label,
      referenceImage: shot.referenceImage ?? null,
      screenshot: destPath,
      width: view.width,
      height: view.height,
      errors,
      snapshot,
      metrics,
    });
  }
  return { latestRevision, results, rhiDiagnostics, sceneStats };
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
    const { latestRevision, results, rhiDiagnostics, sceneStats } = captured;

    // Restore clean default 01_master state on exit.
    applyShotState(latestRevision, VERIFICATION_SHOTS[0]);

    const finalStatus = runForgeax(['dev', 'status', '--detail']);
    const report = {
      capturedAt: new Date().toISOString(),
      revision: latestRevision,
      backend: finalStatus.value?.backend ?? status.value?.backend ?? 'unknown',
      rhiCaptureEnabled: Boolean(finalStatus.value?.rhiCapture ?? status.value?.rhiCapture),
      sceneStats,
      execution: finalStatus.value?.execution ?? null,
      rhiDiagnostics,
      views: results,
    };
    const reportPath = resolve(outputDir, 'capture-report.json');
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
          sceneStats,
          rhiCaptured: Object.keys(rhiDiagnostics),
          views: results.map((v) => ({
            slug: v.slug,
            screenshot: v.screenshot,
            width: v.width,
            height: v.height,
            frameIntervalAvgMs: v.metrics?.frameIntervalMs?.avgMs ?? null,
            frameIntervalP95Ms: v.metrics?.frameIntervalMs?.p95Ms ?? null,
            engineUpdateAvgMs: v.metrics?.engineUpdateProfileMs?.avgMs ?? null,
            engineUpdateP95Ms: v.metrics?.engineUpdateProfileMs?.p95Ms ?? null,
            lfAtlas: v.snapshot?.lightFunction ?? null,
            water: v.snapshot?.water ?? null,
            clockTime: v.snapshot?.clockwork?.timeSec ?? null,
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
