// ECS lanes of the renderer comparison: the same workload through `createApp`, either on the
// main thread (`ecs-local`) or with the Engine and Render Workers (`ecs-worker`).
import { createApp } from '@forgeax/engine-app/browser';
import { buildProfileModel, createProfiler } from '@forgeax/engine/profiler';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { CAPTURE_POSE, readCoverage } from './coverage.mjs';

const WORKERS = {
  'ecs-local': { engine: false },
  'ecs-worker': { engine: true, render: true, kernels: false },
};
const WARMUP = 24;

// Poll the execution report between tasks and timestamp every completed picture. The local
// frame loop counts settled receipts. A Render Worker reports the source frame id of its
// latest completed picture and may skip superseded frames, so each advance is one picture.
function observeCompletions(app, coldStart, target, stamps) {
  let seen = 0;
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + 120000;
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      const now = performance.now();
      const report = app.execution.report();
      if (report.fault !== null)
        return reject(Error(`Execution fault: ${JSON.stringify(report.fault)}`));
      const completed = report.render?.completedFrame ?? report.frame.completed;
      if (completed > seen) {
        const pictures = report.render === undefined ? completed - seen : 1;
        for (let k = 0; k < pictures; k++) stamps.push(now - coldStart);
        seen = completed;
      }
      if (stamps.length >= target) return resolve();
      if (now > deadline) return reject(Error(`ECS lane completed ${stamps.length} frames`));
      channel.port2.postMessage(0);
    };
    channel.port2.postMessage(0);
  });
}

// Resolve once `done()` holds, yielding a task between checks so GPU completions can land.
function untilTask(done, what) {
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + 30000;
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      if (done()) return resolve();
      if (performance.now() > deadline) return reject(Error(`Timed out waiting for ${what}`));
      channel.port2.postMessage(0);
    };
    channel.port2.postMessage(0);
  });
}

// The local lane advances like the Three lanes: one explicit frame, then its settled receipt.
// A free-running local App is paced by the browser's animation frames, which an uncapped
// headless browser delivers in bursts unrelated to the renderer.
async function stepCompletedFrame(app) {
  const before = app.execution.report().frame.completed;
  const start = performance.now();
  const stepped = app.stepFrame(1 / 60);
  if (!stepped.ok) throw stepped.error;
  const submitted = performance.now();
  await untilTask(() => {
    const report = app.execution.report();
    if (report.fault !== null) throw Error(`Execution fault: ${JSON.stringify(report.fault)}`);
    return report.frame.completed > before;
  }, 'a settled frame receipt');
  return { submitMs: submitted - start, completeMs: performance.now() - start };
}

async function measureStepped(app, frames) {
  const submit = [],
    complete = [],
    intervals = [];
  for (let i = 0; i < WARMUP; i++) await stepCompletedFrame(app);
  if (globalThis.beginRendererProfile) {
    await globalThis.beginRendererProfile();
    performance.mark('renderer-benchmark-start');
  }
  let previous = performance.now();
  for (let i = 0; i < frames; i++) {
    const frame = await stepCompletedFrame(app);
    const now = performance.now();
    submit.push(frame.submitMs);
    complete.push(frame.completeMs);
    intervals.push(now - previous);
    previous = now;
  }
  return { submit, complete, intervals };
}

// Per-stage CPU of the stepped lane from the engine's own Profiler: a separate pass after the
// timed frames, so recording never sits inside a reported interval. Each row is one phase
// identity with its median time per frame; `selfMs` excludes recorded children.
async function measureStages(app, profiler, frames) {
  const started = profiler.startCapture({
    frameLimit: frames,
    eventLimit: frames * 256,
    detail: 'nested',
  });
  if (!started.ok) throw started.error;
  for (let i = 0; i < frames; i++) await stepCompletedFrame(app);
  const finished = started.value.finish();
  if (!finished.ok) throw finished.error;
  const model = buildProfileModel(finished.value, { orderEvidence: 'recorder-closure' });
  if (!model.ok) throw model.error;
  const ms = (micros) => (micros === null ? null : micros / 1000);
  return {
    completeness: model.value.summary.completeness.status,
    phases: model.value.phases.map((phase) => ({
      source: phase.source,
      parent: phase.parentPhase ?? null,
      phase: phase.phase,
      p50Ms: ms(phase.frameDuration.p50DurationMicros),
      p95Ms: ms(phase.frameDuration.p95DurationMicros),
      selfMs:
        phase.selfDurationMicros === null
          ? null
          : phase.selfDurationMicros / 1000 / Math.max(1, phase.calledFrameCount),
    })),
  };
}

async function measureFreeRunning(app, coldStart, frames) {
  const stamps = [];
  await observeCompletions(app, coldStart, WARMUP + 1, stamps);
  if (globalThis.beginRendererProfile) {
    await globalThis.beginRendererProfile();
    performance.mark('renderer-benchmark-start');
    // Profiler start-up is not a frame interval; restart the measured window here.
    stamps.length = WARMUP;
    stamps.push(performance.now() - coldStart);
  }
  await observeCompletions(app, coldStart, WARMUP + frames + 1, stamps);
  const intervals = [];
  for (let i = WARMUP + 1; i <= WARMUP + frames; i++) intervals.push(stamps[i] - stamps[i - 1]);
  // These frames are pipelined, so submit and complete times per frame are not separable.
  return { submit: [], complete: [], intervals };
}

// Read the settled picture. A local canvas holds it within the task that drew it; a Worker
// presents on its own schedule, so retry over a bounded number of animation frames.
async function captureSettled(app, canvas, objects, stepped) {
  if (stepped) {
    await stepCompletedFrame(app);
    const drawn = app.stepFrame(1 / 60);
    if (!drawn.ok) throw drawn.error;
    return readCoverage(canvas, objects);
  }
  const from = app.execution.report().render.completedFrame;
  await untilTask(
    () => app.execution.report().render.completedFrame > from + 8,
    'the settled Worker picture',
  );
  for (let tick = 0; ; tick++) {
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    try {
      return readCoverage(canvas, objects);
    } catch (error) {
      if (tick >= 120) throw error;
    }
  }
}

export async function runEcsComparison(lane, changed, objects, frames, _materialKind, variety = {}) {
  const { geometries = 1, materials = 1, churn = 0 } = variety;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 384;
  canvas.style.width = canvas.style.height = '384px';
  document.body.replaceChildren(canvas);
  const coldStart = performance.now();
  const game = new MessageChannel();
  // The stepped lane owns its frames, so only it can attribute them to stages.
  const profiler = lane === 'ecs-local' ? createProfiler() : undefined;
  const created = await createApp(
    canvas,
    {
      canvasPixelRatio: 1,
      ...(profiler === undefined ? {} : { profiler }),
      execution: {
        workers: WORKERS[lane],
        bootstrap: new URL('/bench/ecs-lane-bootstrap.mjs', location.href),
        bootstrapData: { objects, changed, geometries, materials, churn, capturePose: CAPTURE_POSE },
        bootstrapPort: game.port2,
        startupTimeoutMs: 120000,
        frameTimeoutMs: 30000,
      },
    },
    forgeaxBundlerAdapter(),
  );
  if (!created.ok) throw Error(`createApp failed: ${created.error?.message ?? created.error}`);
  const app = created.value;
  const initMs = performance.now() - coldStart;
  const started = app.start();
  if (!started.ok) throw started.error;
  // The Worker lane keeps its own frame source and is observed free-running.
  const stepped = lane === 'ecs-local';
  if (stepped) {
    const paused = app.pause();
    if (!paused.ok) throw paused.error;
  }
  try {
    const firstReadyMs = performance.now() - coldStart;
    const measured = stepped
      ? await measureStepped(app, frames)
      : await measureFreeRunning(app, coldStart, frames);
    if (globalThis.endRendererProfile) {
      performance.mark('renderer-benchmark-end');
      await globalThis.endRendererProfile();
    }
    const stages = profiler === undefined ? undefined : await measureStages(app, profiler, frames);
    const report = app.execution.report();
    // Move to the shared capture pose, then let the settled scene reach the canvas.
    const settled = new Promise((resolve) => {
      game.port1.onmessage = (event) => {
        if (event.data?.kind === 'settled') resolve();
      };
    });
    game.port1.postMessage({ kind: 'settle' });
    // The scene answers from a World update; a stepped App needs one to run.
    if (stepped) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await stepCompletedFrame(app);
    }
    await settled;
    const coverage = await captureSettled(app, canvas, objects, stepped);
    // Present only when the driver installed the RHI recorder for a tape run.
    const captured = await app.rhiCapture?.captureFrame();
    if (captured !== undefined && !captured.ok) throw captured.error;
    return {
      lane,
      changed,
      objects,
      warmup: WARMUP,
      completed: WARMUP + frames,
      attempts: report.frame.submitted,
      firstReadyMs,
      ...coverage,
      tape: captured?.value.bytes.toBase64(),
      materialKind: 'basic',
      variety: { geometries, materials, pointLights: 0, shadows: false, churn },
      initMs,
      workers: {
        engine: report.workers.engine.enabled,
        render: report.workers.render.enabled,
      },
      framesInFlightHighWater: report.frame.highWater,
      engineUpdateMs: report.performance.engineUpdateMs,
      pacing: stepped ? 'stepped' : 'free-running',
      stages,
      ...measured,
    };
  } finally {
    app.stop();
    await app.dispose?.();
  }
}
