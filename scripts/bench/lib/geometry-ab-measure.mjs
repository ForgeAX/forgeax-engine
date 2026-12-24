// Portable host adapter and offline comparator matching the `geometry-ab/1` contract.
// Pure module: zero device, file, or network access on import.

export const order = `AA${'ABBA'.repeat(3)}`;

const CONTEXT_KEYS = [
  'device',
  'os',
  'backend',
  'host',
  'workers',
  'resolution',
  'scene',
  'assets',
  'trajectory',
  'quality',
  'views',
  'shading',
  'change',
];

const validLabel = (value) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 300;
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const positive = (n) => Number.isFinite(n) && n > 0;
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
};
const p50 = (values) => percentile(values, 0.5);
const mean = (values) => values.reduce((sum, x) => sum + x, 0) / values.length;

/**
 * Measures one deterministic window with `warmup` frames followed by `frames` adjacent
 * queue-completion intervals (max 1 or 2 frames in flight, zero GPU readbacks).
 */
export async function measureWindow(adapter, { warmup = 60, frames = 240, inFlight = 2 } = {}) {
  check(
    count(warmup) &&
      warmup >= 60 &&
      warmup <= 2400 &&
      count(frames) &&
      frames >= 240 &&
      frames <= 2400,
    'Each window requires warmup 60-2400 and frames 240-2400',
  );
  check(inFlight === 1 || inFlight === 2, 'inFlight cap must be 1 or 2');
  const result = { ...structuredClone(adapter.metadata), warmup, frames, inFlight, samples: [] };
  let previous;
  const pending = [];
  try {
    for (let i = 0; i <= warmup + frames; i++) {
      const fence = adapter.submit(i);
      check(typeof fence?.then === 'function', 'submit must return the queue-completion promise');
      const done = fence.then(() => performance.now());
      done.catch(() => {});
      pending.push(done);
      if (i > warmup) {
        const d = adapter.diagnostics();
        check(d, 'Missing frame diagnostics; missing samples must never be filled with 0');
        result.samples.push([
          0,
          d.cpuCutEvalMs,
          d.submittedTriangles,
          d.fallbackCount,
          d.peakDynamicBufferBytes,
        ]);
      }
      if (pending.length === inFlight || i === warmup + frames) {
        do {
          const at = await pending.shift();
          const index = i - pending.length - warmup;
          if (index > 0) result.samples[index - 1][0] = at - previous;
          previous = at;
        } while (i === warmup + frames && pending.length > 0);
      }
    }
    return result;
  } finally {
    await Promise.allSettled(pending);
  }
}

/**
 * Runs the full 14-window `AA + ABBA x 3` interleaved collection protocol.
 */
export async function collect(open, options) {
  const windows = [];
  for (const [index, side] of [...order].entries()) {
    const host = await open(side, index);
    try {
      windows.push({ ...(await measureWindow(host, options)), side });
    } finally {
      await host.close();
    }
  }
  return { format: 'geometry-ab/1', source: 'live', windows };
}

function validateWindowMetadata(run, first, index, builds, proof, ensure) {
  ensure(run?.side === order[index], 'window order must match AA + ABBA x 3');
  for (const key of CONTEXT_KEYS) {
    ensure(validLabel(run.context?.[key]), `missing context.${key}`);
    ensure(run.context[key] === first.context[key], `context.${key} mismatch`);
  }
  ensure(validLabel(run.build) && validLabel(run.variant), 'missing build or variant label');
  const id = JSON.stringify([run.build, run.variant]);
  builds[run.side] ??= id;
  ensure(builds[run.side] === id, 'build or variant changed within the same side');
  ensure(
    run.readback === false && run.capture === false,
    'timing must disable readback and capture',
  );
  ensure(
    run.valid === true && Array.isArray(run.invalidReasons) && run.invalidReasons.length === 0,
    'window marked invalid; inspect invalidReasons',
  );
  ensure(run.qualityPassed === true && validLabel(run.proof), 'missing independent quality proof');
  proof[run.side].add(run.proof);
  ensure(
    [1, 2].includes(run.inFlight) && run.inFlight === first.inFlight,
    'inFlight missing or mismatched',
  );
  ensure(
    count(run.warmup) && run.warmup >= 60 && run.warmup <= 2400 && run.warmup === first.warmup,
    'warmup out of bounds or mismatched',
  );
  ensure(
    Array.isArray(run.samples) &&
      run.frames === first.frames &&
      run.frames === run.samples.length &&
      run.frames >= 240 &&
      run.frames <= 2400,
    'sample count missing, mismatched, or out of range',
  );
}

function accumulateWindowSamples(samples, ensure) {
  const zeros = samples.filter((row) => row?.[0] === 0).length;
  ensure(
    zeros === 0,
    `${zeros} completion interval(s) equal to 0; check timer resolution / completion coalescing`,
  );
  const frame = [];
  const cut = [];
  let peak = 0;
  let triangles = 0;
  for (const [i, row] of samples.entries()) {
    ensure(Array.isArray(row) && row.length === 5, 'sample row must contain 5 columns');
    const [dt, cpu, tris, fallbacks, bytes] = row;
    ensure(
      positive(dt) &&
        Number.isFinite(cpu) &&
        cpu >= 0 &&
        count(tris) &&
        tris > 0 &&
        count(fallbacks) &&
        count(bytes),
      `sample ${i + 1} has invalid timing, missing counter, or zero geometry`,
    );
    ensure(fallbacks === 0, `sample ${i + 1} triggered fallback; analyze separately`);
    frame.push(dt);
    cut.push(cpu);
    peak = Math.max(peak, bytes);
    triangles += tris;
  }
  return { frame, cut, peak, triangles };
}

function summarizeWindow(run, first, index, builds, proof) {
  const prefix = `Window ${index + 1}: `;
  const ensure = (ok, why) => check(ok, prefix + why);
  validateWindowMetadata(run, first, index, builds, proof, ensure);
  const { frame, cut, peak, triangles } = accumulateWindowSamples(run.samples, ensure);
  return {
    side: run.side,
    p50: p50(frame),
    p95: percentile(frame, 0.95),
    p99: percentile(frame, 0.99),
    mean: mean(frame),
    cpu: p50(cut),
    peak,
    triangles: triangles / frame.length,
  };
}

function compareMetric(runs, key) {
  const values = runs.map((row) => row[key]);
  const control = Math.abs(values[0] - values[1]);
  const blocks = [];
  let noise = control;
  for (let i = 2; i < values.length; i += 4) {
    const [a1, b1, b2, a2] = values.slice(i, i + 4);
    noise = Math.max(noise, Math.abs(a1 - a2), Math.abs(b1 - b2));
    blocks.push({ a: (a1 + a2) / 2, b: (b1 + b2) / 2 });
  }
  const a = mean(blocks.map((block) => block.a));
  const b = mean(blocks.map((block) => block.b));
  const delta = b - a;
  const faster = blocks.every((block) => block.a - block.b > noise);
  const slower = blocks.every((block) => block.b - block.a > noise);
  return { a, b, delta, control, noise, blocks, faster, slower };
}

/**
 * Summarizes two A/A repeat windows to measure baseline repeat noise before A/B testing.
 */
export function summarizeRepeatControl(windows) {
  check(Array.isArray(windows) && windows.length === 2, 'A/A control requires exactly 2 windows');
  const builds = {};
  const proof = { A: new Set(), B: new Set() };
  const rows = windows.map((w, idx) => summarizeWindow(w, windows[0], idx, builds, proof));
  return {
    rows,
    noise: {
      p50: Math.abs(rows[0].p50 - rows[1].p50),
      p95: Math.abs(rows[0].p95 - rows[1].p95),
      p99: Math.abs(rows[0].p99 - rows[1].p99),
      mean: Math.abs(rows[0].mean - rows[1].mean),
      cpu: Math.abs(rows[0].cpu - rows[1].cpu),
      peak: Math.abs(rows[0].peak - rows[1].peak),
      triangles: Math.abs(rows[0].triangles - rows[1].triangles),
    },
  };
}

/**
 * Validates and compares a complete 14-window `geometry-ab/1` dataset.
 */
export function analyse(input) {
  check(
    input?.format === 'geometry-ab/1' && ['live', 'teaching'].includes(input.source),
    'Expected geometry-ab/1 raw dataset',
  );
  check(
    Array.isArray(input.windows) && input.windows.length === order.length,
    'Requires all 14 windows; summaries or replays are not valid substitutes',
  );
  const builds = {};
  const proof = { A: new Set(), B: new Set() };
  const rows = input.windows.map((row, idx) =>
    summarizeWindow(row, input.windows[0], idx, builds, proof),
  );
  check(
    builds.A !== builds.B,
    'A and B share identical build and variant; inspect experiment variable',
  );
  const metrics = Object.fromEntries(
    ['p50', 'p95', 'p99', 'mean', 'cpu', 'peak', 'triangles'].map((k) => [
      k,
      compareMetric(rows, k),
    ]),
  );
  const tail = ['p95', 'p99'].some((k) =>
    metrics[k].blocks.some((block) => block.b - block.a > metrics[k].noise),
  );
  const cost = metrics.peak.blocks.some((block) => block.b > block.a);
  const inFlight = input.windows[0].inFlight;
  const verdict =
    inFlight === 1
      ? 'serial-in-flight-diagnostic'
      : tail
        ? 'tail-regression-review'
        : cost
          ? 'dynamic-buffer-growth-review'
          : metrics.p50.slower
            ? 'frame-slower'
            : metrics.p50.faster && metrics.mean.faster
              ? 'frame-improved-pending-quality-and-resource-check'
              : 'no-confirmed-frame-improvement';
  return {
    source: input.source,
    inFlight,
    context: input.windows[0].context,
    identities: { A: JSON.parse(builds.A), B: JSON.parse(builds.B) },
    evidence: { A: [...proof.A], B: [...proof.B] },
    frames: input.windows[0].frames,
    warmup: input.windows[0].warmup,
    verdict,
    rows,
    metrics,
  };
}

const REQUIRED_PROOF_FIELDS = ['build', 'scene', 'variant', 'resolution'];
const OPTIONAL_PROOF_FIELDS = ['sceneId', 'assets', 'targetPx', 'shading', 'views'];

function validateVerifyProofHeader(proofObj, expected, reasons) {
  if (proofObj.mode !== 'verify') reasons.push('proof-not-verify-artifact');
  for (const field of REQUIRED_PROOF_FIELDS) {
    if (proofObj[field] !== expected[field]) {
      reasons.push(`proof-${field}-mismatch:${proofObj[field]}!=${expected[field]}`);
    }
  }
  for (const field of OPTIONAL_PROOF_FIELDS) {
    if (expected[field] !== undefined && proofObj[field] !== expected[field]) {
      reasons.push(`proof-${field}-mismatch:${proofObj[field]}!=${expected[field]}`);
    }
  }
  if (proofObj.qualityPassed !== true) reasons.push('proof-quality-failed');
}

function validateVerifyProofKeyframes(keyframes, reasons) {
  if (!Array.isArray(keyframes) || keyframes.length === 0) {
    reasons.push('proof-missing-keyframes');
    return;
  }
  const pixelHashes = new Set();
  for (const kf of keyframes) {
    const id = kf?.keyframe ?? 'unknown';
    if (
      !kf?.image ||
      kf.image.magentaFallbackPixels !== 0 ||
      !(kf.image.foregroundCoveragePct > 0)
    ) {
      reasons.push(`proof-keyframe-image-failed:${id}`);
    }
    if (typeof kf?.image?.overexposedPct === 'number' && kf.image.overexposedPct > 35) {
      reasons.push(`proof-keyframe-overexposed:${id}:${kf.image.overexposedPct}`);
    }
    if (kf?.gpuMatchesCpu !== true) reasons.push(`proof-keyframe-gpu-parity-failed:${id}`);
    if (kf?.referenceDiff && !(kf.referenceDiff.mae <= 16)) {
      reasons.push(`proof-keyframe-ref-mae-high:${id}:${kf.referenceDiff.mae}`);
    }
    if (typeof kf?.pixelSha256 === 'string' && kf.pixelSha256.length > 0) {
      pixelHashes.add(kf.pixelSha256);
    }
  }
  if (keyframes.length > 1 && pixelHashes.size > 0 && pixelHashes.size < keyframes.length) {
    reasons.push(`proof-static-keyframes:${pixelHashes.size}/${keyframes.length}`);
  }
}

/**
 * Validates an independent verification artifact (`verify-*.json`) against the expected
 * build, scene, variant, and resolution before a timing window may claim `qualityPassed: true`.
 */
export function validateVerifyProof(proofObj, expected) {
  if (!proofObj || typeof proofObj !== 'object') {
    return { ok: false, proof: '', reasons: ['missing-verify-proof'] };
  }
  const reasons = [];
  validateVerifyProofHeader(proofObj, expected, reasons);
  validateVerifyProofKeyframes(proofObj.keyframes, reasons);
  if (!validLabel(proofObj.proof)) reasons.push('proof-missing-id');
  return {
    ok: reasons.length === 0,
    proof: validLabel(proofObj.proof) ? proofObj.proof : '',
    reasons,
  };
}

function summarizeControlWindowSamples(warmup, frames, inFlight, intervals, clusterSamples) {
  const hasClusterDiag = clusterSamples.every((s) => s !== null);
  const validIntervals = intervals.filter((x) => positive(x));
  const zeroIntervals = intervals.filter((x) => x === 0).length;
  return {
    warmup,
    frames,
    inFlight,
    zeroIntervals,
    valid: zeroIntervals === 0 && validIntervals.length === frames,
    p50Ms: validIntervals.length > 0 ? p50(validIntervals) : null,
    p95Ms: validIntervals.length > 0 ? percentile(validIntervals, 0.95) : null,
    p99Ms: validIntervals.length > 0 ? percentile(validIntervals, 0.99) : null,
    meanMs: validIntervals.length > 0 ? mean(validIntervals) : null,
    clusterLodActive: hasClusterDiag,
    cpuCutEvalP50Ms: hasClusterDiag ? p50(clusterSamples.map((s) => s.cpuCutEvalMs)) : null,
    meanClusterSubmittedTriangles: hasClusterDiag
      ? Math.round(mean(clusterSamples.map((s) => s.submittedTriangles)))
      : null,
    maxFallbacks: hasClusterDiag ? Math.max(...clusterSamples.map((s) => s.fallbackCount)) : null,
    peakDynamicBufferBytes: hasClusterDiag
      ? Math.max(...clusterSamples.map((s) => s.peakDynamicBufferBytes))
      : null,
  };
}

/**
 * Measures one standalone control window (e.g. ordinary mesh, manual-8-seg, or Forward control)
 * without fabricating Cluster LOD counters when Cluster LOD is disabled. Missing counters stay null.
 */
export async function measureControlWindow(
  adapter,
  { warmup = 60, frames = 240, inFlight = 2 } = {},
) {
  check(
    count(warmup) &&
      warmup >= 60 &&
      warmup <= 2400 &&
      count(frames) &&
      frames >= 240 &&
      frames <= 2400,
    'Each window requires warmup 60-2400 and frames 240-2400',
  );
  check(inFlight === 1 || inFlight === 2, 'inFlight cap must be 1 or 2');
  const intervals = new Array(frames).fill(0);
  const clusterSamples = [];
  let previous;
  const pending = [];
  try {
    for (let i = 0; i <= warmup + frames; i++) {
      const fence = adapter.submit(i);
      check(typeof fence?.then === 'function', 'submit must return the queue-completion promise');
      const done = fence.then(() => performance.now());
      done.catch(() => {});
      pending.push(done);
      if (i > warmup) {
        const d = adapter.diagnostics();
        clusterSamples.push(
          d
            ? {
                cpuCutEvalMs: d.cpuCutEvalMs,
                submittedTriangles: d.submittedTriangles,
                fallbackCount: d.fallbackCount,
                peakDynamicBufferBytes: d.peakDynamicBufferBytes,
              }
            : null,
        );
      }
      if (pending.length === inFlight || i === warmup + frames) {
        do {
          const at = await pending.shift();
          const index = i - pending.length - warmup;
          if (index > 0) intervals[index - 1] = at - previous;
          previous = at;
        } while (i === warmup + frames && pending.length > 0);
      }
    }
  } finally {
    await Promise.allSettled(pending);
  }
  return summarizeControlWindowSamples(warmup, frames, inFlight, intervals, clusterSamples);
}

export function teaching() {
  const context = {
    device: 'teaching-device',
    os: 'teaching-os',
    backend: 'WebGPU',
    host: 'Local',
    workers: '0',
    resolution: '1280x720',
    scene: 'long-bridge',
    assets: 'bridge-v1',
    trajectory: 'dolly-01',
    quality: '1.5 px',
    views: 'main',
    shading: 'GBuffer',
    change: 'simulated-cpu-cut-reduction',
  };
  return {
    format: 'geometry-ab/1',
    source: 'teaching',
    windows: [...order].map((side, w) => ({
      side,
      context: { ...context },
      build: 'teaching-build',
      variant: side === 'A' ? 'baseline' : 'candidate',
      valid: true,
      invalidReasons: [],
      proof: `teaching-placeholder-${side}`,
      qualityPassed: true,
      capture: false,
      readback: false,
      inFlight: 2,
      warmup: 60,
      frames: 240,
      samples: Array.from({ length: 240 }, (_, i) => [
        +(
          14 +
          (side === 'A' ? 2 : 0) +
          (w % 3) * 0.13 +
          (i % 20) / 10 +
          (i % 41 === 0 ? 3 : 0)
        ).toFixed(3),
        (side === 'A' ? 4 : 2) + (w % 4) / 10,
        450000 + i,
        0,
        33554432,
      ]),
    })),
  };
}
