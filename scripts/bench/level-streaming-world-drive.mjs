#!/usr/bin/env node
// Drives Pine Basin along its highway on cruise and reports what the player's frames
// and the process's memory did while World streaming prepared and retired cells.
//
//   FORGEAX_BROWSER_GPU=native node scripts/bench/level-streaming-world-drive.mjs <report.json> [--legs 4] [--span 1280] [--headed]
//
// A leg drives `span` metres along the road, away from the start on odd legs and back
// on even ones; the span exceeds the retire radius, so every round trip unloads and
// reloads the start. Memory is sampled with the vehicle stopped after each leg. The
// first return to the start is the warm baseline for every later return. Budgets come
// from the frozen profile.
import { execFileSync, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { browserGpuLaunchOptions } from '../ci/browser-executable.mjs';

const LEG_TIMEOUT_MS = 200_000;
const SETTLE_TIMEOUT_MS = 60_000;
const STATIONARY_MS = 5_000;

/** Nearest-rank percentile of an ascending array. */
export function nearestRank(sorted, quantile) {
  if (sorted.length === 0) return undefined;
  return sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)];
}

export function summarizeIntervals(intervals) {
  const sorted = Float64Array.from(intervals).sort();
  let above33 = 0;
  let above50 = 0;
  for (const value of sorted) {
    if (value > 33.34) above33++;
    if (value > 50) above50++;
  }
  return {
    frames: sorted.length,
    p50Ms: nearestRank(sorted, 0.5),
    p95Ms: nearestRank(sorted, 0.95),
    p99Ms: nearestRank(sorted, 0.99),
    maxMs: sorted.at(-1),
    above33Ms: above33,
    above50Ms: above50,
  };
}

// A position report reaches the page up to one report period (150 ms) after the
// Worker update it describes; a lifecycle change or Worker gap that explains a
// frame is reported inside that window after the frame ends.
const REPORT_LAG_MS = 250;
const PAUSE_MS = 50;

/**
 * Names what overlapped each completed-frame interval above 50 ms. Times are page
 * milliseconds. `frames` holds { endAt, ms }; `lifecycle` { at, started, released,
 * exchanged } counter changes from position reports; `tasks` main-thread long tasks
 * { at, ms }; `workerGaps` reports { at, ms } whose Engine Worker update gap exceeded
 * 33 ms; `render` is the frame's own Render Worker facts from the frame events.
 * A frame may have several causes or none.
 */
export function attributeLongFrames({ frames, lifecycle, tasks, workerGaps }) {
  const pauses = [];
  const counts = { lifecycle: 0, mainThreadTask: 0, engineWorkerGap: 0, unattributed: 0 };
  const stallReasons = {};
  for (const { endAt, ms, render } of frames) {
    if (!(ms > PAUSE_MS)) continue;
    const startAt = endAt - ms;
    const near = (at) => at >= startAt && at <= endAt + REPORT_LAG_MS;
    const changes = lifecycle.filter(({ at }) => near(at));
    const task = tasks
      .filter(({ at, ms: taskMs }) => at < endAt && at + taskMs > startAt)
      .reduce((longest, entry) => Math.max(longest, entry.ms), 0);
    const gap = workerGaps
      .filter(({ at }) => near(at))
      .reduce((longest, entry) => Math.max(longest, entry.ms), 0);
    const pause = {
      ms,
      endAt,
      lifecycle: changes.map(({ started, released, exchanged }) => ({
        started,
        released,
        exchanged,
      })),
      mainThreadTaskMs: task,
      engineWorkerGapMs: gap,
      render,
    };
    const reason = render?.stallReason ?? 'unreported';
    stallReasons[reason] = (stallReasons[reason] ?? 0) + 1;
    if (changes.length > 0) counts.lifecycle++;
    if (task > 0) counts.mainThreadTask++;
    if (gap > 0) counts.engineWorkerGap++;
    if (changes.length === 0 && task === 0 && gap === 0) counts.unattributed++;
    pauses.push(pause);
  }
  return { pauses, counts, stallReasons };
}

/**
 * The Render Worker's share of every cruising frame, split by whether the frame's
 * publication carried asset bytes: submit-to-complete and draw CPU distributions, and
 * how many frames of each kind exceeded the 50 ms pause bound.
 */
export function summarizeRenderFrames(intervals, submitToComplete, drawCpu, assetBytes) {
  const groups = { withAssets: [], withoutAssets: [] };
  for (let i = 0; i < intervals.length; i++) {
    if (!Number.isFinite(assetBytes[i])) continue;
    groups[assetBytes[i] > 0 ? 'withAssets' : 'withoutAssets'].push(i);
  }
  const summary = {};
  for (const [name, indices] of Object.entries(groups)) {
    const pick = (series) => indices.map((i) => series[i]).filter(Number.isFinite);
    summary[name] = {
      frames: indices.length,
      above50Ms: indices.filter((i) => intervals[i] > 50).length,
      submitToCompleteMs: summarizeIntervals(pick(submitToComplete)),
      drawCpuMs: summarizeIntervals(pick(drawCpu)),
    };
  }
  return summary;
}

/** Returns to the start after the first one, which is their warm baseline. */
export function laterReturns(legs) {
  return legs.filter((_leg, index) => index > 1 && index % 2 === 1);
}

/** Every failed bound by name; an empty list qualifies the drive. */
export function driveFailures(report, budgets) {
  const failures = [];
  const { frames } = report;
  if (frames.frames === 0) failures.push('no completed frame was observed while cruising');
  if (frames.p95Ms > budgets.presentationIntervalP95Ms) failures.push('frame interval p95');
  if (frames.p99Ms > budgets.presentationIntervalP99Ms) failures.push('frame interval p99');
  if (frames.maxMs > budgets.maximumLifecycleAttributedPauseMs) failures.push('longest frame');
  if (report.streaming.pausedReports > 0) failures.push('vehicle waited for streaming');
  if (report.streaming.released === 0) failures.push('no cell was retired');
  const baseline = report.legs[1]?.memory;
  const later = laterReturns(report.legs);
  if (baseline === undefined || later.length === 0) failures.push('no second return to the start');
  for (const leg of later)
    for (const [population, bytes] of Object.entries(leg.memory.gated)) {
      const allowed =
        baseline.gated[population] * (1 + budgets.maximumWarmOwnedMemoryGrowthPercent / 100) +
        budgets.ownedMemoryAllowanceBytes;
      // A population that could not be read stays unverified, which is a failure to qualify.
      if (bytes === undefined || baseline.gated[population] === undefined)
        failures.push(`leg ${leg.leg} ${population} unverified`);
      else if (bytes > allowed) failures.push(`leg ${leg.leg} ${population}`);
    }
  return failures;
}

/** Installed once the page can drive: frame intervals and streaming reports, preallocated. */
function installRecorder() {
  const drive = {
    intervals: new Float32Array(1 << 17),
    // Per ready frame, aligned with intervals: the Render Worker's submit-to-complete
    // and draw CPU milliseconds, and the asset bytes its publication carried.
    submitToComplete: new Float32Array(1 << 17),
    drawCpu: new Float32Array(1 << 17),
    assetBytes: new Float32Array(1 << 17),
    count: 0,
    last: 0,
    latest: undefined,
    reports: 0,
    pausedReports: 0,
    maxResidents: 0,
    maxAssetBytes: 0,
    reportMs: { wildlife: 0, stream: 0, update: 0 },
    worker: { updates: 0, slowUpdates: 0, maxGapMs: 0, maxFixedSteps: 0 },
    failure: undefined,
    turnAt: undefined,
    // Bounded timelines for attributing long frames; each stops recording when full.
    long: { endAt: new Float64Array(4096), ms: new Float32Array(4096), render: [], count: 0 },
    // The Render Worker facts of the latest submitted frames, by frame id.
    submitted: new Map(),
    // Completions since the last ready picture that were not presentable, and why.
    pending: [],
    lifecycle: { at: new Float64Array(4096), counts: new Int32Array(4096 * 3), count: 0 },
    tasks: { at: new Float64Array(4096), ms: new Float32Array(4096), count: 0 },
    workerGaps: { at: new Float64Array(4096), ms: new Float32Array(4096), count: 0 },
    counters: undefined,
  };
  window.__pineBasinDrive = drive;
  const push = (timeline, at, ms) => {
    if (timeline.count === timeline.at.length) return;
    timeline.at[timeline.count] = at;
    timeline.ms[timeline.count++] = ms;
  };
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) push(drive.tasks, entry.startTime, entry.duration);
  }).observe({ type: 'longtask' });
  const view = document.querySelector('#view');
  view.addEventListener('forgeax:frame-submitted', ({ detail }) => {
    drive.submitted.set(detail.frameId, detail);
    if (drive.submitted.size > 16) drive.submitted.delete(drive.submitted.keys().next().value);
  });
  view.addEventListener('forgeax:frame-completed', ({ detail }) => {
    if (detail.presentation !== 'ready') {
      if (drive.pending.length < 8)
        drive.pending.push(detail.presentationPendingReason?.code ?? detail.presentation);
      return;
    }
    const now = performance.now();
    if (drive.last !== 0 && drive.count < drive.intervals.length) {
      const interval = now - drive.last;
      const facts = drive.submitted.get(detail.frameId);
      drive.submitToComplete[drive.count] = detail.renderSubmitToCompleteMs ?? Number.NaN;
      drive.drawCpu[drive.count] = facts?.renderDrawCpuMs ?? Number.NaN;
      drive.assetBytes[drive.count] = facts?.publicationBytes?.assets ?? Number.NaN;
      drive.intervals[drive.count++] = interval;
      if (interval > 33.34 && drive.long.count < drive.long.ms.length) {
        drive.long.render[drive.long.count] = {
          submitToCompleteMs: detail.renderSubmitToCompleteMs,
          drawCpuMs: facts?.renderDrawCpuMs,
          drawIntervalMs: facts?.renderDrawIntervalMs,
          awaitMs: facts?.renderAwaitMs,
          queuedMs: facts?.renderQueuedMs,
          stallReason: facts?.renderStallReason,
          engineUpdateMs: facts?.engineUpdateMs,
          creditWaitMs: facts?.engineCreditWaitMs,
          graphCompiles: facts?.renderGraphCompiles,
          publicationBytes: facts?.publicationBytes,
          pendingBefore: drive.pending.slice(),
        };
        drive.long.endAt[drive.long.count] = now;
        drive.long.ms[drive.long.count++] = interval;
      }
    }
    drive.last = now;
    drive.pending.length = 0;
  });
  document.addEventListener('pine-basin-streaming', ({ detail }) => {
    if (detail.kind === 'failed') drive.failure = `${detail.message ?? ''} ${detail.reason ?? ''}`;
    if (detail.kind !== 'position') return;
    drive.latest = detail;
    const at = performance.now();
    if (detail.cadence.maxGapMs > 33.34) push(drive.workerGaps, at, detail.cadence.maxGapMs);
    const counters = [detail.started, detail.released, detail.exchanges];
    const previous = drive.counters;
    drive.counters = counters;
    const changed = previous !== undefined && counters.some((value, i) => value !== previous[i]);
    if (changed && drive.lifecycle.count < drive.lifecycle.at.length) {
      const index = drive.lifecycle.count++;
      drive.lifecycle.at[index] = at;
      for (let i = 0; i < 3; i++) drive.lifecycle.counts[index * 3 + i] = counters[i] - previous[i];
    }
    if (detail.cruise && drive.turnAt?.(detail.z)) {
      drive.turnAt = undefined;
      document.dispatchEvent(
        new CustomEvent('pine-basin-command', { detail: { kind: 'cruise', enabled: false } }),
      );
    }
    for (const part of ['wildlife', 'stream', 'update'])
      drive.reportMs[part] = Math.max(drive.reportMs[part], detail.reportMs[part]);
    drive.worker.updates += detail.cadence.updates;
    drive.worker.slowUpdates += detail.cadence.slowUpdates;
    drive.worker.maxGapMs = Math.max(drive.worker.maxGapMs, detail.cadence.maxGapMs);
    drive.worker.maxFixedSteps = Math.max(drive.worker.maxFixedSteps, detail.cadence.maxFixedSteps);
    if (!detail.cruise) return;
    drive.reports++;
    if (detail.paused) drive.pausedReports++;
    drive.maxResidents = Math.max(drive.maxResidents, detail.residents);
    drive.maxAssetBytes = Math.max(drive.maxAssetBytes, detail.bytes);
  });
}

/**
 * What this host and browser can present without the Engine: one cleared WebGPU canvas
 * per animation frame, each interval ending when the GPU reports the work done. A drive
 * on a host whose control misses the budget says nothing about the Engine's frames.
 */
async function measureHostControl(page, origin) {
  const url = `${origin}/__level/host-control`;
  await page.route(url, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<canvas width="1280" height="720"></canvas>',
    }),
  );
  await page.goto(url);
  const intervals = await page.evaluate(async (windowMs) => {
    const adapter = await navigator.gpu?.requestAdapter();
    const device = await adapter?.requestDevice();
    if (device === undefined) return undefined;
    const context = document.querySelector('canvas').getContext('webgpu');
    context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat() });
    const gaps = [];
    let last = 0;
    const started = performance.now();
    return new Promise((done) => {
      const frame = async () => {
        const encoder = device.createCommandEncoder();
        const view = context.getCurrentTexture().createView();
        encoder
          .beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] })
          .end();
        device.queue.submit([encoder.finish()]);
        await device.queue.onSubmittedWorkDone();
        const now = performance.now();
        if (last !== 0) gaps.push(now - last);
        last = now;
        if (now - started < windowMs) requestAnimationFrame(frame);
        else done(gaps);
      };
      requestAnimationFrame(frame);
    });
  }, STATIONARY_MS);
  await page.unroute(url);
  return intervals === undefined ? undefined : summarizeIntervals(intervals);
}

const send = (page, detail) =>
  page.evaluate(
    (command) => document.dispatchEvent(new CustomEvent('pine-basin-command', { detail: command })),
    detail,
  );

async function driveLeg(page, direction, turnZ) {
  const { from, startedAt } = await page.evaluate(
    ([away, z]) => {
      // Odd legs drive towards -z and stop at or below the turn; even legs come back.
      window.__pineBasinDrive.turnAt = away ? (at) => at <= z : (at) => at >= z;
      return { from: window.__pineBasinDrive.count, startedAt: performance.now() };
    },
    [direction > 0, turnZ],
  );
  await send(
    page,
    direction > 0 ? { kind: 'cruise', enabled: true } : { kind: 'cruise-direction', direction },
  );
  await page.waitForFunction(() => window.__pineBasinDrive.latest?.cruise === true, null, {
    timeout: 10_000,
  });
  // The recorder ends cruise at the turn; a failure ends the wait as well.
  await page.waitForFunction(
    () =>
      window.__pineBasinDrive.failure !== undefined ||
      window.__pineBasinDrive.latest?.cruise === false,
    null,
    { timeout: LEG_TIMEOUT_MS },
  );
  const failure = await page.evaluate(() => window.__pineBasinDrive.failure);
  if (failure !== undefined) throw new Error(`Pine Basin stopped: ${failure}`);
  return page.evaluate(
    ([start, startedAt]) => {
      const { intervals, count, latest } = window.__pineBasinDrive;
      return {
        intervals: Array.from(intervals.subarray(start, count)),
        render: ['submitToComplete', 'drawCpu', 'assetBytes'].map((key) =>
          Array.from(window.__pineBasinDrive[key].subarray(start, count)),
        ),
        window: [startedAt, performance.now()],
        z: latest.z,
        distance: latest.distance,
      };
    },
    [from, startedAt],
  );
}

/** Wait until every live cell has reached its goal and the counts held for a second. */
async function settle(page) {
  await page.waitForFunction(
    () => {
      const drive = window.__pineBasinDrive;
      const { latest } = drive;
      if (latest === undefined) return false;
      const key = `${latest.started}/${latest.released}/${latest.residents}`;
      const quiet = latest.live.every((cell) => cell.phase === cell.target);
      const now = performance.now();
      if (!quiet || drive.settleKey !== key) {
        drive.settleKey = key;
        drive.settleSince = now;
        return false;
      }
      return now - drive.settleSince >= 1_000;
    },
    null,
    { timeout: SETTLE_TIMEOUT_MS, polling: 200 },
  );
}

function residentKilobytes(processes) {
  const pids = processes.map(({ id }) => id).join(',');
  const rows = execFileSync('ps', ['-o', 'pid=,rss=', '-p', pids], { encoding: 'utf8' });
  const rss = new Map(
    rows
      .trim()
      .split('\n')
      .map((row) => row.trim().split(/\s+/).map(Number)),
  );
  const byType = {};
  for (const { id, type } of processes) byType[type] = (byType[type] ?? 0) + (rss.get(id) ?? 0);
  return byType;
}

async function sampleMemory(page, browserSession, pageSession) {
  await settle(page);
  await pageSession.send('HeapProfiler.collectGarbage');
  const inPage = await page.evaluate(async () => {
    const residency = await new Promise((done) => {
      document.addEventListener('pine-basin-residency', ({ detail }) => done(detail), {
        once: true,
      });
      document.dispatchEvent(new CustomEvent('pine-basin-measure-residency'));
      setTimeout(() => done({ ok: false, error: 'no residency reply within 10 s' }), 10_000);
    });
    const agent = await Promise.race([
      performance.measureUserAgentSpecificMemory().then(({ bytes }) => bytes),
      new Promise((done) => setTimeout(() => done(undefined), 30_000)),
    ]).catch(() => undefined);
    const { latest } = window.__pineBasinDrive;
    return { residency, agent, assetBytes: latest.bytes, residents: latest.residents };
  });
  const { processInfo } = await browserSession.send('SystemInfo.getProcessInfo');
  return {
    // Gated: logical owned bytes and the agent heap, each against its own baseline.
    gated: {
      assetBytes: inPage.assetBytes,
      // The kernel's own account of device memory: meshes, textures, buffers, uniforms.
      deviceKernelBytes: inPage.residency?.value?.deviceMemory?.kernelBytes,
      agentMemoryBytes: inPage.agent,
    },
    residents: inPage.residents,
    // Reported: allocator retention makes process RSS a ceiling, not an owned-byte count.
    residentKilobytes: residentKilobytes(processInfo),
  };
}

async function startPreview(root) {
  const child = spawn(
    process.execPath,
    [
      join(root, 'scripts/bench/level-streaming-preview.mjs'),
      join(tmpdir(), 'pine-basin-preview.json'),
    ],
    { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const lines = createInterface({ input: child.stdout });
  const playUrl = await new Promise((done, fail) => {
    child.once('exit', (code) => fail(new Error(`preview server exited with ${code}`)));
    lines.on('line', (line) => {
      try {
        const { playUrl: url } = JSON.parse(line);
        if (typeof url === 'string') done(url);
      } catch {
        // Other lines belong to the server's own logging.
      }
    });
  });
  return { playUrl, stop: () => child.kill('SIGTERM') };
}

async function main() {
  const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const args = process.argv.slice(2);
  const output = args[0]?.startsWith('--') ? undefined : args[0];
  if (output === undefined) throw new Error('usage: level-streaming-world-drive.mjs <report.json>');
  const option = (name, fallback) => {
    const at = args.indexOf(name);
    return at < 0 ? fallback : Number(args[at + 1]);
  };
  const legCount = option('--legs', 4);
  const span = option('--span', 1280);
  if (!(span > 0)) throw new Error('--span must be a positive number of metres');
  // Zero legs measures the host control and the stationary view only.
  if (!Number.isInteger(legCount) || legCount < 0) throw new Error('--legs must be 0 or more');
  const profile = JSON.parse(
    await readFile(new URL('./level-streaming-profile.json', import.meta.url), 'utf8'),
  );
  const launch = JSON.parse(
    await readFile(new URL('../ci/browser-launch.json', import.meta.url), 'utf8'),
  );
  const { chromium } = await import('playwright');
  const preview = await startPreview(root);
  const browser = await chromium.launch({
    ...browserGpuLaunchOptions(launch),
    headless: !args.includes('--headed'),
    chromiumSandbox: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const hostControl = await measureHostControl(page, new URL(preview.playUrl).origin);
    await page.goto(preview.playUrl);
    await page.waitForFunction(
      () =>
        !document.querySelector('#error').hidden ||
        document.querySelector('#cruise').disabled === false,
      null,
      { timeout: 120_000 },
    );
    const startupError = await page.evaluate(() => {
      const error = document.querySelector('#error');
      return error.hidden ? undefined : error.textContent;
    });
    if (startupError !== undefined) throw new Error(`Pine Basin did not start: ${startupError}`);
    await page.evaluate(installRecorder);
    const pageSession = await page.context().newCDPSession(page);
    const browserSession = await browser.newBrowserCDPSession();
    const identity = await page.evaluate(async () => {
      const adapter = await navigator.gpu?.requestAdapter();
      const { vendor, architecture, device, description } = adapter?.info ?? {};
      return {
        userAgent: navigator.userAgent,
        adapter: { vendor, architecture, device, description },
        crossOriginIsolated,
      };
    });
    // The same view before any movement: what the frame costs without streaming work.
    await settle(page);
    const stationaryFrom = await page.evaluate(() => window.__pineBasinDrive.count);
    await page.waitForTimeout(STATIONARY_MS);
    const stationary = summarizeIntervals(
      await page.evaluate(
        (start) =>
          Array.from(
            window.__pineBasinDrive.intervals.subarray(start, window.__pineBasinDrive.count),
          ),
        stationaryFrom,
      ),
    );
    const stationaryWorker = await page.evaluate(() => ({
      reportMs: { ...window.__pineBasinDrive.reportMs },
      engineWorker: { ...window.__pineBasinDrive.worker },
    }));
    console.error(
      `[drive] ${JSON.stringify({ adapter: identity.adapter, hostControl, stationary, stationaryWorker })}`,
    );
    const startZ = await page.evaluate(() => window.__pineBasinDrive.latest.z);
    const intervals = [];
    const cruiseWindows = [];
    const renderSeries = [[], [], []];
    const legs = [];
    for (let leg = 1; leg <= legCount; leg++) {
      const driven = await driveLeg(
        page,
        leg % 2 === 1 ? 1 : -1,
        leg % 2 === 1 ? startZ - span : startZ,
      ).catch(async (cause) => {
        // A leg that does not finish reports where the vehicle and its cells stood.
        const state = await page.evaluate(() => {
          const { latest, reports, pausedReports, count } = window.__pineBasinDrive;
          const { live, retired, wildlife, ...position } = latest ?? {};
          return { position, live, reports, pausedReports, frames: count };
        });
        throw new Error(`leg ${leg} did not finish: ${JSON.stringify(state)}`, { cause });
      });
      console.error(
        `[drive] leg ${leg} ended at z=${driven.z.toFixed(0)} after ${driven.intervals.length} frames`,
      );
      for (const value of driven.intervals) intervals.push(value);
      cruiseWindows.push(driven.window);
      driven.render.forEach((series, i) => {
        for (const value of series) renderSeries[i].push(value);
      });
      legs.push({
        leg,
        endZ: driven.z,
        distanceMeters: driven.distance,
        frames: summarizeIntervals(driven.intervals),
        memory: await sampleMemory(page, browserSession, pageSession),
      });
      // Completed legs survive a later leg that does not finish.
      await writeFile(
        resolve(output),
        `${JSON.stringify({ partial: true, identity, hostControl, stationary, legs }, null, 2)}\n`,
      );
    }
    const streaming = await page.evaluate(() => {
      const { reports, pausedReports, maxResidents, maxAssetBytes, latest, reportMs, worker } =
        window.__pineBasinDrive;
      return {
        maxReportMs: reportMs,
        engineWorker: worker,
        reports,
        pausedReports,
        maxResidents,
        maxAssetBytes,
        started: latest.started,
        released: latest.released,
        exchanges: latest.exchanges,
        exchangeRefusals: latest.exchangeRefusals,
        lastExchangeRefusal: latest.exchangeFailure,
        visitedCells: latest.visited,
      };
    });
    const timelines = await page.evaluate(() => {
      const { long, lifecycle, tasks, workerGaps } = window.__pineBasinDrive;
      const pairs = (timeline, key) =>
        Array.from({ length: timeline.count }, (_, i) => ({
          [key]: timeline[key][i],
          ms: timeline.ms[i],
        }));
      return {
        frames: pairs(long, 'endAt').map((frame, i) => ({ ...frame, render: long.render[i] })),
        lifecycle: Array.from({ length: lifecycle.count }, (_, i) => ({
          at: lifecycle.at[i],
          started: lifecycle.counts[i * 3],
          released: lifecycle.counts[i * 3 + 1],
          exchanged: lifecycle.counts[i * 3 + 2],
        })),
        tasks: pairs(tasks, 'at'),
        workerGaps: pairs(workerGaps, 'at'),
      };
    });
    const cruising = ({ endAt }) => cruiseWindows.some(([from, to]) => endAt > from && endAt <= to);
    const longFrames = attributeLongFrames({
      ...timelines,
      frames: timelines.frames.filter(cruising),
    });
    const report = {
      schemaVersion: 1,
      workload: 'pine-basin-cruise',
      identity: {
        ...identity,
        browserVersion: browser.version(),
        headless: !args.includes('--headed'),
        spanMeters: span,
        gpuMode: process.env.FORGEAX_BROWSER_GPU ?? 'software',
        sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: root,
          encoding: 'utf8',
        }).trim(),
      },
      budgets: profile.budgets,
      hostControl,
      stationary,
      frames: summarizeIntervals(intervals),
      streaming,
      longFrames,
      renderFrames: summarizeRenderFrames(intervals, ...renderSeries),
      legs,
    };
    report.failures = driveFailures(report, profile.budgets);
    report.qualified = report.failures.length === 0;
    await writeFile(resolve(output), `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      JSON.stringify({
        output: resolve(output),
        qualified: report.qualified,
        failures: report.failures,
        frames: report.frames,
      }),
    );
    process.exitCode = report.qualified ? 0 : 1;
  } finally {
    await browser.close();
    preview.stop();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
