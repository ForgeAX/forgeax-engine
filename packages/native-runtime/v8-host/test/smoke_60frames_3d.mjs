// 60-completed-frame full-stack 3D Metal + UI Blitz + Canvas2D + platform-native GPU smoke
// running 100% natively inside `forgeax-v8-host` (ZERO Node.js, ZERO N-API, ZERO `node:*`).
import { createCabiNativeAddon } from '../../dist/cabi.mjs';
import { createV8HostSpi } from '../../../platform-native/dist/index.mjs';
import { installNativeGlobals } from '../../../platform-native/dist/web-compat.mjs';
import { createNativeRenderKernel } from '../../../render-kernel/dist/native-cabi.mjs';

function assert(cond, msg) {
  if (!cond) throw new Error(`60-frame smoke assertion failed: ${msg}`);
}

async function run() {
  const t0 = performance.now();
  const spi = createV8HostSpi();
  const globals = installNativeGlobals({ spi, maxWorkers: 4 });
  const addon = createCabiNativeAddon();

  const kernel = createNativeRenderKernel({ maxInFlight: 2 }).unwrap();
  const initStats = kernel.getThreadStats().unwrap();
  console.log(
    `[60F] GPU=${initStats.adapterName} backend=${initStats.backendName} v8=${__forgeaxHost.v8Version}`,
  );

  // Create render target + dynamic Canvas2D texture + UI overlay dynamic texture
  const colorTex = kernel.assets.createTexture({ width: 64, height: 64, format: 0, usage: 0x14 }).unwrap();
  const c2dTex = kernel.assets.createDynamicTexture({ width: 64, height: 64, format: 0 }).unwrap();
  const uiTex = kernel.assets.createDynamicTexture({ width: 128, height: 64, format: 0 }).unwrap();

  const canvas = new addon.NativeCanvas2D(64, 64);
  const doc = addon.NativeUiDocument.with_resources(
    '<!doctype html><html><body style="margin:0;background:transparent;"><div id="fps" style="color:#fff;font-size:16px;">0</div></body></html>',
    128,
    64,
    1,
    new Uint8Array(0),
    null,
    null,
  );
  const fpsNode = doc.query(doc.root(), '#fps')[0];
  let lastCanvasRev = 0;

  const FRAMES = 60;
  const frameTimes = [];
  for (let frame = 1; frame <= FRAMES; frame++) {
    const ft0 = performance.now();

    // 1. Batched FXC2 Canvas2D draw -> async GPU texture upload
    canvas.clearRect(0, 0, 64, 64);
    canvas.setFillColor(frame % 2 === 0 ? '#22cc88' : '#3388ff');
    canvas.fillRect(frame % 32, 8, 24, 24);
    lastCanvasRev = canvas.uploadToKernel(kernel, c2dTex, frame, lastCanvasRev);

    // 2. Batched FXU1 UI Blitz mutation -> vello_gpu/cpu paint into kernel
    doc.set_time(frame * 16.667);
    doc.set_text_content(fpsNode, `F:${frame}`);
    doc.paint_into_kernel(kernel, uiTex, frame, false);

    // 3. Pipelined async 3D GPU render pass (60 frames off main thread!)
    const rec = kernel.preparePipelinedRecorder(frame, 64, 64);
    const r = frame / FRAMES;
    rec.beginRenderPass({
      colorAttachments: [{ texture: colorTex, clearColor: [r, 0.25, 0.75, 1.0] }],
    });
    rec.endRenderPass();
    if (frame === FRAMES) {
      rec.requestReadback(colorTex, 60);
    }
    kernel.submitPipelinedFrameAsync(rec).unwrap();
    frameTimes.push(performance.now() - ft0);
  }

  // Drain all 60 pipelined frames and verify GPU completion + exact frame-60 clear pixel (255, 64, 191, 255)
  kernel.flush().unwrap();
  const finalStats = kernel.getThreadStats().unwrap();
  const rb = kernel.readbackTicketSync(60).unwrap();
  const px = [rb.pixels[0], rb.pixels[1], rb.pixels[2], rb.pixels[3]];

  assert(finalStats.completedFrames >= FRAMES, `Expected >=60 completedFrames, got ${finalStats.completedFrames}`);
  assert(px[0] === 255 && px[1] >= 62 && px[1] <= 66 && px[2] >= 189 && px[2] <= 193 && px[3] === 255, `Unexpected frame-60 pixel: ${px}`);

  // Verify Layer 3 storage persistence roundtrip during frame session
  localStorage.setItem('smoke60.lastFrame', String(finalStats.completedFrames));
  assert(localStorage.getItem('smoke60.lastFrame') === String(finalStats.completedFrames), 'localStorage mismatch');

  doc.free();
  canvas.dispose();
  kernel.dispose();
  globals.dispose();

  const sorted = [...frameTimes].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  const totalMs = performance.now() - t0;
  console.log(
    `[60F PASS] completedFrames=${finalStats.completedFrames} frame60Px=(${px.join(',')}) p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms total=${totalMs.toFixed(2)}ms`,
  );
}

run().catch((err) => {
  console.error('[60F FAIL]', err);
  throw err;
});
