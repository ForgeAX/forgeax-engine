// Matched-workload A/B benchmark & 3D+UI+Canvas2D parity suite.
// Runs IDENTICAL workload on:
//   - Baseline: Node.js + N-API fine-grained addon (forgeax-native.*.node)
//   - Candidate: forgeax-v8-host (JIT and --jitless) + C-ABI + FXC2/FXU1 auto-batching
// Zero `node:*` imports in this workload bundle!

import { createCabiNativeAddon, hasGlobalForgeaxNative } from '../../dist/cabi.mjs';
import { createNativeRenderKernel, NativeRenderKernel } from '../../../render-kernel/dist/native-cabi.mjs';

const tBoot0 = performance.now();

function percentiles(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    meanMs: Number((sum / sorted.length).toFixed(4)),
    p50Ms: Number(at(0.5).toFixed(4)),
    p95Ms: Number(at(0.95).toFixed(4)),
    maxMs: Number(at(1.0).toFixed(4)),
    totalMs: Number(sum.toFixed(3)),
  };
}

function runCanvas2dBenchmark(addon) {
  const canvas = new addon.NativeCanvas2D(256, 256);
  const c2dFrameTimes = [];
  const C2D_WARMUP = 20;
  const C2D_FRAMES = 200;
  for (let f = 0; f < C2D_WARMUP + C2D_FRAMES; f++) {
    const t0 = performance.now();
    canvas.clearRect(0, 0, 256, 256);
    for (let i = 0; i < 30; i++) {
      canvas.save();
      canvas.setGlobalAlpha(0.85);
      canvas.setFillColor(i % 2 === 0 ? '#33aaee' : '#ee5533');
      canvas.fillRect(((i * 7 + f) % 200) * 0.5, ((i * 5 + f) % 200) * 0.5, 24, 16);
      canvas.restore();
    }
    canvas.revision();
    if (f >= C2D_WARMUP) c2dFrameTimes.push(performance.now() - t0);
  }
  const region = canvas.getImageData(0, 0, 128, 128);
  let c2dChecksum = 0;
  for (let i = 0; i < region.byteLength; i++) c2dChecksum = (c2dChecksum + region[i]) | 0;
  if (c2dChecksum === 0) throw new Error('Canvas2D rendered all-zero pixels!');
  const samplePx = Array.from(canvas.getImageData(40, 40, 1, 1));
  if (typeof canvas.dispose === 'function') canvas.dispose();
  return { c2dFrameTimes, c2dChecksum, samplePx };
}

function runUiBenchmark(addon) {
  const html =
    '<!doctype html><html><body><div id="hud">' +
    Array.from({ length: 10 }, (_, i) => `<span id="s${i}">0</span>`).join('') +
    '</div></body></html>';
  const doc = addon.NativeUiDocument.with_resources(html, 800, 600, 1, new Uint8Array(0), null, null);
  const root = doc.root();
  const nodes = Array.from({ length: 10 }, (_, i) => doc.query(root, `#s${i}`)[0]);
  const uiFrameTimes = [];
  const UI_WARMUP = 20;
  const UI_FRAMES = 200;
  for (let f = 0; f < UI_WARMUP + UI_FRAMES; f++) {
    const t0 = performance.now();
    doc.set_time(f * 16.667);
    for (let i = 0; i < 10; i++) {
      const id = nodes[i];
      doc.set_text_content(id, `HP:${f * 10 + i}`);
      doc.set_style(id, 'opacity', ((f % 10) / 10).toFixed(1), '');
      doc.set_attribute(id, 'data-frame', String(f));
    }
    const txt = doc.text_content(nodes[9]);
    if (txt !== `HP:${f * 10 + 9}`) throw new Error(`UI text mismatch: ${txt}`);
    if (f >= UI_WARMUP) uiFrameTimes.push(performance.now() - t0);
  }
  const finalUiText = doc.text_content(nodes[0]);
  doc.free();
  return { uiFrameTimes, finalUiText };
}

async function runWorkerStress() {
  if (!hasGlobalForgeaxNative() || typeof Worker !== 'function') return null;
  const wt0 = performance.now();
  const code = `
      self.onmessage = (ev) => {
        const { sab, idx, buf } = ev.data;
        Atomics.add(new Int32Array(sab), idx, 1);
        const u8 = new Uint8Array(buf);
        u8[0] = (u8[0] + idx + 1) & 0xff;
        self.postMessage({ idx, buf }, [buf]);
      };
    `;
  const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  const sab = new SharedArrayBuffer(16);
  const workers = Array.from({ length: 4 }, () => new Worker(blobUrl, { type: 'classic' }));
  await Promise.all(
    workers.map(
      (w, idx) =>
        new Promise((resolve, reject) => {
          const ab = new ArrayBuffer(64 * 1024);
          w.onmessage = (ev) => {
            if (ev.data.buf.byteLength !== 64 * 1024) reject(new Error('bad buf len'));
            else resolve();
          };
          w.onerror = (e) => reject(new Error(e.message || 'worker err'));
          w.postMessage({ sab, idx, buf: ab }, [ab]);
        }),
    ),
  );
  for (const w of workers) w.terminate();
  URL.revokeObjectURL(blobUrl);
  const sabSum = [0, 1, 2, 3].reduce((acc, i) => acc + Atomics.load(new Int32Array(sab), i), 0);
  if (sabSum !== 4) throw new Error(`4-worker SAB sum mismatch: ${sabSum}`);
  return Number((performance.now() - wt0).toFixed(3));
}

export async function runMatchedWorkload(injectedAddon, modeLabel) {
  const addon = injectedAddon ?? (hasGlobalForgeaxNative() ? createCabiNativeAddon() : null);
  if (!addon) {
    throw new Error('No native addon available (neither __forgeaxNative nor injected N-API addon)');
  }

  // 1. Real 3D RenderKernel GPU initialization + clear-pass pixel readback parity
  const k = injectedAddon
    ? new NativeRenderKernel(injectedAddon, 2)
    : createNativeRenderKernel({ maxInFlight: 2 }).unwrap();
  const stats = k.getThreadStats().unwrap();
  const adapterName = stats.adapterName;
  const backendName = stats.backendName;

  const texId = k.assets.createTexture({ width: 32, height: 32, format: 0, usage: 0x14 }).unwrap();
  const rec = k.beginFrame(1, 32, 32).unwrap();
  rec.beginRenderPass({
    colorAttachments: [{ texture: texId, clearColor: [0.2, 0.6, 0.9, 1.0] }],
  });
  rec.endRenderPass();
  rec.requestReadback(texId, 1);
  k.submitFrame(rec).unwrap();
  const rb = k.readbackTicketSync(1).unwrap();
  const gpuPixel = [rb.pixels[0], rb.pixels[1], rb.pixels[2], rb.pixels[3]];
  k.dispose();

  const gpuReadyMs = Number((performance.now() - tBoot0).toFixed(3));
  const { c2dFrameTimes, c2dChecksum, samplePx } = runCanvas2dBenchmark(addon);
  const { uiFrameTimes, finalUiText } = runUiBenchmark(addon);
  const workerStressMs = await runWorkerStress();

  const result = {
    mode: modeLabel ?? (hasGlobalForgeaxNative() ? 'v8-host-cabi' : 'node-napi'),
    adapterName,
    backendName,
    gpuReadyMs,
    gpuPixel,
    c2dChecksum,
    c2dSamplePx: samplePx,
    finalUiText,
    canvas2d: percentiles(c2dFrameTimes),
    uiMutations: percentiles(uiFrameTimes),
    workerStressMs,
  };
  console.log(`__AB_RESULT__=${JSON.stringify(result)}`);
  return result;
}

// Auto-run when launched directly inside `forgeax-v8-host`
if (hasGlobalForgeaxNative()) {
  runMatchedWorkload(null, globalThis.__forgeaxMode ?? 'v8-host-cabi').catch((e) => {
    console.error('[AB FAIL]', e);
    throw e;
  });
}
