// E2E verification for ForgeAX Native V8 4-pipeline profiling bridge:
//  1. __forgeaxHost.getHeapStatistics() / getMemoryStats() (V8 + OS physical footprint)
//  2. __forgeaxHost.startCpuProfile / stopCpuProfile -> standard Chrome .cpuprofile JSON (cpu.mjs report)
//  3. __forgeaxHost.startHeapProfile / stopHeapProfile -> standard Chrome .heapprofile JSON (memory.mjs report)
//  4. RenderKernel PassTiming (kernelSetPassLabels + kernelEnablePassTiming + kernelTakePassTimingJson)
//     -> exact gpu.mjs timing schema 1.0 JSON + multi-frame native_v8_trace.mjs JSON
const host = globalThis.__forgeaxHost;
const native = globalThis.__forgeaxNative;

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

assert(host && typeof host === 'object', '__forgeaxHost must exist');
assert(typeof host.getHeapStatistics === 'function', 'getHeapStatistics must exist');
assert(typeof host.getMemoryStats === 'function', 'getMemoryStats must exist');
assert(typeof host.startCpuProfile === 'function', 'startCpuProfile must exist');
assert(typeof host.stopCpuProfile === 'function', 'stopCpuProfile must exist');
assert(typeof host.startHeapProfile === 'function', 'startHeapProfile must exist');
assert(typeof host.stopHeapProfile === 'function', 'stopHeapProfile must exist');

// 1. V8 Heap + OS Memory stats
const hs = host.getHeapStatistics();
assert(typeof hs.usedHeapSize === 'number' && hs.usedHeapSize > 0, `usedHeapSize > 0 (got ${hs.usedHeapSize})`);
assert(typeof hs.totalHeapSize === 'number' && hs.totalHeapSize >= hs.usedHeapSize, 'totalHeapSize >= usedHeapSize');
assert(typeof hs.heapSizeLimit === 'number' && hs.heapSizeLimit > 0, 'heapSizeLimit > 0');
assert(typeof hs.externalMemory === 'number' && hs.externalMemory >= 0, 'externalMemory >= 0');

const mem = host.getMemoryStats();
assert(typeof mem.usedHeapSize === 'number' && mem.usedHeapSize > 0, 'mem.usedHeapSize > 0');
assert(typeof mem.rssBytes === 'number' && mem.rssBytes > 0, `mem.rssBytes > 0 (got ${mem.rssBytes})`);
if (host.platform === 'macos' || host.platform === 'ios') {
  assert(
    typeof mem.physFootprintBytes === 'number' && mem.physFootprintBytes > 0,
    `Apple physFootprintBytes > 0 (got ${mem.physFootprintBytes})`,
  );
}

// Named hot functions for recognizable stack frames in .cpuprofile & .heapprofile
function hotMatrixWorkload(iterations) {
  let acc = 0;
  for (let i = 0; i < iterations; i++) {
    acc += Math.sin(i * 0.0013) * Math.cos(i * 0.0029);
  }
  return acc;
}

function allocBurstWorkload(batches) {
  const retained = [];
  for (let i = 0; i < batches; i++) {
    const arr = new Array(2048);
    for (let j = 0; j < arr.length; j++) arr[j] = { idx: i * 2048 + j, v: j * 0.5 };
    retained.push(arr);
  }
  return retained;
}

// 2. CPU Profiler capture (.cpuprofile -> cpu.mjs report)
assert(host.startCpuProfile('smoke-cpu', 250) === true, 'startCpuProfile returns true');
assert(host.startCpuProfile('smoke-cpu', 250) === false, 'duplicate title returns false');
let sink = 0;
const t0 = host.nowMs();
while (host.nowMs() - t0 < 80) {
  sink += hotMatrixWorkload(20000);
}
const cpuJson = host.stopCpuProfile('smoke-cpu');
assert(typeof cpuJson === 'string' && cpuJson.length > 50, 'cpuJson non-empty');
const cpuProfile = JSON.parse(cpuJson);
assert(Array.isArray(cpuProfile.nodes) && cpuProfile.nodes.length >= 2, 'cpuProfile.nodes >= 2');
assert(Array.isArray(cpuProfile.samples) && cpuProfile.samples.length > 0, `cpuProfile.samples > 0 (got ${cpuProfile.samples.length})`);
assert(cpuProfile.samples.length === cpuProfile.timeDeltas.length, 'samples/timeDeltas length match');
assert(cpuProfile.endTime > cpuProfile.startTime, 'endTime > startTime');
assert(
  cpuProfile.nodes.some((n) => n.callFrame?.functionName === 'hotMatrixWorkload'),
  'cpuProfile captured hotMatrixWorkload symbol',
);

// 3. Sampling Heap Profiler capture (.heapprofile -> memory.mjs report)
assert(host.startHeapProfile(4096, 32, 0) === true, 'startHeapProfile returns true');
assert(host.startHeapProfile(4096, 32, 0) === false, 'duplicate startHeapProfile returns false');
const keep = allocBurstWorkload(48);
const heapJson = host.stopHeapProfile();
assert(keep.length === 48, 'keep retained during profiling');
assert(typeof heapJson === 'string' && heapJson.length > 50, 'heapJson non-empty');
const heapProfile = JSON.parse(heapJson);
assert(heapProfile.head && Array.isArray(heapProfile.head.children), 'heapProfile.head valid');
assert(Array.isArray(heapProfile.samples) && heapProfile.samples.length > 0, `heapProfile.samples > 0 (got ${heapProfile.samples.length})`);

// 4. RenderKernel PassTiming + per-frame V8 Trace capture
let tsQuery = null;
let tsPeriodNs = null;
let gpuTimingJson = '';
let gpuMeasuredPasses = 0;
let v8TraceJson = '';
if (typeof native?.kernelCreate === 'function' && typeof native?.kernelStatsJson === 'function') {
  const k = native.kernelCreate(2, '');
  try {
    const kStart = JSON.parse(native.kernelStatsJson(k));
    assert(typeof kStart.timestampQuery === 'boolean', `timestampQuery must be boolean (got ${typeof kStart.timestampQuery})`);
    assert(typeof kStart.timestampPeriodNs === 'number' && kStart.timestampPeriodNs >= 0, `timestampPeriodNs >= 0 (got ${kStart.timestampPeriodNs})`);
    tsQuery = kStart.timestampQuery;
    tsPeriodNs = kStart.timestampPeriodNs;

    // Create two offscreen RGBA8 render targets and run 8 multi-pass frames with PassTiming enabled
    const texA = native.kernelCreateTexture(
      k,
      JSON.stringify({ width: 128, height: 128, format: 1, usage: 0x14, mipLevelCount: 1, arrayLayerCount: 1, sampleCount: 1 }),
      new Uint8Array(0),
    );
    const texB = native.kernelCreateTexture(
      k,
      JSON.stringify({ width: 128, height: 128, format: 1, usage: 0x14, mipLevelCount: 1, arrayLayerCount: 1, sampleCount: 1 }),
      new Uint8Array(0),
    );

    if (typeof native.kernelSetPassLabels === 'function') {
      native.kernelSetPassLabels(k, JSON.stringify(['', 'shadow-clear', 'forward-main']));
    }
    const timingEnabled =
      typeof native.kernelEnablePassTiming === 'function'
        ? native.kernelEnablePassTiming(k, 64, 4)
        : false;
    if (tsQuery) {
      assert(timingEnabled === true, 'kernelEnablePassTiming must return true when timestampQuery=true');
    }

    const f32Bits = (v) => {
      const buf = new ArrayBuffer(4);
      new DataView(buf).setFloat32(0, v, true);
      return new DataView(buf).getUint32(0, true);
    };
    const buildTwoPassCmdBytes = (r) => {
      const words = new Uint32Array([
        // Pass 1: labelId=1 ('shadow-clear'), meta=1 (1 color, no depth), clear texA
        (11 << 16) | 0x10, 1, 1, texA, 0, 0, 0, f32Bits(r), f32Bits(0.2), f32Bits(0.4), f32Bits(1.0),
        (1 << 16) | 0x14,
        // Pass 2: labelId=2 ('forward-main'), meta=1, clear texB
        (11 << 16) | 0x10, 2, 1, texB, 0, 0, 0, f32Bits(0.1), f32Bits(r), f32Bits(0.8), f32Bits(1.0),
        (1 << 16) | 0x14,
      ]);
      return new Uint8Array(words.buffer);
    };

    const timelineFrames = [];
    const traceOrigin = host.nowMs();
    let prevK = kStart;
    for (let f = 1; f <= 8; f++) {
      const fStart = host.nowMs();
      sink += hotMatrixWorkload(2000);
      const rStart = host.nowMs();
      native.kernelBeginFrame(k, BigInt(f), 128, 128);
      native.kernelSubmitFrameSyncJson(k, buildTwoPassCmdBytes(f / 8), new Uint8Array(0));
      const rEnd = host.nowMs();
      const curK = JSON.parse(native.kernelStatsJson(k));
      const dFrames = Math.max(1, (curK.completedFrames ?? 0) - (prevK.completedFrames ?? 0));
      timelineFrames.push({
        f: f - 1,
        startMs: Number((fStart - traceOrigin).toFixed(3)),
        activeMs: Number(Math.max(0.01, rEnd - fStart).toFixed(3)),
        sleepMs: 0.5,
        rafMs: Number(Math.max(0.01, rEnd - fStart).toFixed(3)),
        renderMs: Number(Math.max(0.01, rEnd - rStart).toFixed(3)),
        cabiMs: Number(Math.max(0.01, rEnd - rStart).toFixed(3)),
        cabiSubmitMs: Number(Math.max(0.01, rEnd - rStart).toFixed(3)),
        uiCabiMs: 0,
        isSpike: false,
        rust: {
          planMs: Number((((curK.totalPlanUs ?? 0) - (prevK.totalPlanUs ?? 0)) / 1000 / dFrames).toFixed(3)),
          syncGpuMs: Number((((curK.totalSyncGpuUs ?? 0) - (prevK.totalSyncGpuUs ?? 0)) / 1000 / dFrames).toFixed(3)),
          encodeOnlyMs: Number((((curK.totalEncodeUs ?? 0) - (prevK.totalEncodeUs ?? 0)) / 1000 / dFrames).toFixed(3)),
          velloUiMs: Number((((curK.totalVelloUiUs ?? 0) - (prevK.totalVelloUiUs ?? 0)) / 1000 / dFrames).toFixed(3)),
          submitMs: Number((((curK.totalSubmitUs ?? 0) - (prevK.totalSubmitUs ?? 0)) / 1000 / dFrames).toFixed(3)),
          gpuWaitMs: Number((((curK.totalGpuWaitUs ?? 0) - (prevK.totalGpuWaitUs ?? 0)) / 1000 / dFrames).toFixed(3)),
          velloUiRasters: 0,
          inFlight: curK.inFlightFrames ?? 0,
        },
      });
      prevK = curK;
    }

    if (timingEnabled && typeof native.kernelTakePassTimingJson === 'function') {
      gpuTimingJson = native.kernelTakePassTimingJson(k);
      assert(typeof gpuTimingJson === 'string' && gpuTimingJson.length > 20, 'gpuTimingJson non-empty');
      const parsedGpu = JSON.parse(gpuTimingJson);
      assert(parsedGpu.schemaVersion === '1.0', 'gpuTiming schemaVersion === 1.0');
      assert(parsedGpu.executedPassCount === 2, `expected 2 executed passes, got ${parsedGpu.executedPassCount}`);
      assert(parsedGpu.measuredPassCount === 2, `expected 2 measured passes, got ${parsedGpu.measuredPassCount}`);
      assert(parsedGpu.passes[0].passName === 'shadow-clear', `pass[0] name=${parsedGpu.passes[0].passName}`);
      assert(parsedGpu.passes[1].passName === 'forward-main', `pass[1] name=${parsedGpu.passes[1].passName}`);
      gpuMeasuredPasses = parsedGpu.measuredPassCount;
    }

    const kEnd = JSON.parse(native.kernelStatsJson(k));
    const kf = Math.max(1, (kEnd.completedFrames ?? 0) - (kStart.completedFrames ?? 0));
    const meanActive = timelineFrames.reduce((a, b) => a + b.activeMs, 0) / timelineFrames.length;
    v8TraceJson = JSON.stringify({
      scene: 'profiler_bridge_smoke',
      frames: timelineFrames.length,
      zeroSleepAblation: false,
      wallInterval: { meanMs: Number((meanActive + 0.5).toFixed(3)), p50Ms: Number((meanActive + 0.5).toFixed(3)), p95Ms: Number((meanActive + 0.5).toFixed(3)), maxMs: Number((meanActive + 0.5).toFixed(3)) },
      activeTick: { meanMs: Number(meanActive.toFixed(3)), p50Ms: Number(meanActive.toFixed(3)), p95Ms: Number(meanActive.toFixed(3)), maxMs: Number(meanActive.toFixed(3)) },
      sleepWait: { meanMs: 0.5, p50Ms: 0.5, p95Ms: 0.5, maxMs: 0.5 },
      layersMsPerFrame: {
        rafTotalMs: Number(meanActive.toFixed(3)),
        gameJsExclRenderMs: Number(Math.max(0, meanActive - timelineFrames[0].renderMs).toFixed(3)),
        rendererRenderTotalMs: timelineFrames[0].renderMs,
        threeDirectJsOnlyMs: 0,
        cabiUiMs: 0,
        cabiKernelSubmitMs: timelineFrames[0].cabiSubmitMs,
        cabiKernelOtherMs: 0,
        cabiInsideRafMs: timelineFrames[0].cabiSubmitMs,
        cabiOutsideRafMs: 0,
      },
      rustThread: {
        completedFrames: kf,
        planMsPerFrame: Number((((kEnd.totalPlanUs ?? 0) - (kStart.totalPlanUs ?? 0)) / 1000 / kf).toFixed(3)),
        syncGpuMsPerFrame: Number((((kEnd.totalSyncGpuUs ?? 0) - (kStart.totalSyncGpuUs ?? 0)) / 1000 / kf).toFixed(3)),
        encodeOnlyMsPerFrame: Number((((kEnd.totalEncodeUs ?? 0) - (kStart.totalEncodeUs ?? 0)) / 1000 / kf).toFixed(3)),
        velloUiMsPerFrame: Number((((kEnd.totalVelloUiUs ?? 0) - (kStart.totalVelloUiUs ?? 0)) / 1000 / kf).toFixed(3)),
        submitMsPerFrame: Number((((kEnd.totalSubmitUs ?? 0) - (kStart.totalSubmitUs ?? 0)) / 1000 / kf).toFixed(3)),
        gpuWaitMsPerFrame: Number((((kEnd.totalGpuWaitUs ?? 0) - (kStart.totalGpuWaitUs ?? 0)) / 1000 / kf).toFixed(3)),
        encodeSubmitMsPerFrame: Number((((kEnd.totalEncodeSubmitUs ?? 0) - (kStart.totalEncodeSubmitUs ?? 0)) / 1000 / kf).toFixed(3)),
        velloUiRasters: 0,
        presents: 0,
        lastPassCount: kEnd.lastPassCount ?? 2,
        lastDrawCount: kEnd.lastDrawCount ?? 0,
        inFlightEnd: kEnd.inFlightFrames ?? 0,
      },
      rustStatsEndRaw: kEnd,
      topCabiFns: [],
      topSpikes: [timelineFrames[0]],
      timelineFrames,
    });
  } finally {
    native.kernelDispose(k);
  }
}

// Write all 4 profile artifacts to dataRoot via ioWriteDataAtomic
const enc = new TextEncoder();
if (host.dataRoot && typeof native?.ioWriteDataAtomic === 'function') {
  native.ioWriteDataAtomic('profiles/test.cpuprofile', enc.encode(cpuJson));
  native.ioWriteDataAtomic('profiles/test.heapprofile', enc.encode(heapJson));
  if (v8TraceJson) native.ioWriteDataAtomic('profiles/test.v8trace.json', enc.encode(v8TraceJson));
  if (gpuTimingJson) native.ioWriteDataAtomic('profiles/test.gpu-timing.json', enc.encode(gpuTimingJson));
}

console.log(
  `[profiler-bridge-test] PASS sink=${sink.toFixed(1)} cpuNodes=${cpuProfile.nodes.length} cpuSamples=${cpuProfile.samples.length} heapSamples=${heapProfile.samples.length} usedHeapMiB=${(mem.usedHeapSize / 1048576).toFixed(2)} rssMiB=${(mem.rssBytes / 1048576).toFixed(2)} physFootprintMiB=${mem.physFootprintBytes ? (mem.physFootprintBytes / 1048576).toFixed(2) : 'n/a'} timestampQuery=${tsQuery} timestampPeriodNs=${tsPeriodNs} gpuMeasuredPasses=${gpuMeasuredPasses}`,
);
