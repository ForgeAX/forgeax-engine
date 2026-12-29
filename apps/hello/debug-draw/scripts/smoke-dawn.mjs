#!/usr/bin/env node
// hello-debug-draw headless smoke.
//
// Draws the debug overlay through the renderer whose kernel owns the device: a
// `DebugDrawSource` bound as the renderer's overlay line source, the same route
// `app.debugDraw` takes. On dawn-node it proves, from presented pixels:
//   shapes        four shapes in four colours on every one of the smoke frames, and the red
//                 line at full strength (the overlay is drawn after tone mapping)
//   empty         a frame with nothing staged shows no overlay
//   cap-recovery  a batch over the vertex cap is truncated, the frame still completes, and the
//                 same source draws in full again on the same device
// The `less-equal` / `always` depth modes are proven in
// packages/runtime/src/__tests__/debug-draw-kernel-overlay.browser.test.ts.
//
// FALSIFY=skip-shapes stages nothing in the shapes phase, which must fail it.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDebugDrawSource } from '@forgeax/engine-render/debug-draw';
import { encodePng } from '@forgeax/engine-image/png';
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
import { standard3dBrowserPlugin } from '../../../../packages/render-kernel/dist/plugins/standard-3d-browser.mjs';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { emitSmokeReceipt } from '../../../shared/scripts/smoke-receipt.mjs';

const WIDTH = 256;
const HEIGHT = 256;
const FRAMES = Number.parseInt(process.env.SMOKE_MIN_FRAMES ?? '60', 10);
const FALSIFY = process.env.FALSIFY === 'skip-shapes';

// --- dawn.node binding and a canvas that presents into a readable texture ---
const { create, globals } = await import('upstream-webgpu');
Object.assign(globalThis, globals);
if (!('navigator' in globalThis) || globalThis.navigator === undefined)
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
const gpu = create([]);
Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true, writable: true });
gpu.getPreferredCanvasFormat = () => 'rgba8unorm';

let device;
const requestAdapter = gpu.requestAdapter.bind(gpu);
gpu.requestAdapter = async (options) => {
  const adapter = await requestAdapter(options);
  if (adapter === null) return adapter;
  const requestDevice = adapter.requestDevice.bind(adapter);
  adapter.requestDevice = async (descriptor) => {
    const created = await requestDevice(descriptor);
    device ??= created;
    return created;
  };
  return adapter;
};

let target;
const ensureTarget = (owner, format) => {
  target ??= owner.createTexture({
    size: { width: WIDTH, height: HEIGHT, depthOrArrayLayers: 1 },
    format,
    usage: 0x10 | 0x01,
    viewFormats: ['rgba8unorm-srgb'],
  });
  return target;
};
const canvas = {
  width: WIDTH,
  height: HEIGHT,
  getContext(kind) {
    if (kind !== 'webgpu') return null;
    return {
      configure: (descriptor) => void ensureTarget(descriptor.device, descriptor.format ?? 'rgba8unorm'),
      unconfigure() {},
      getCurrentTexture: () => ensureTarget(device, 'rgba8unorm'),
    };
  },
  addEventListener() {},
  removeEventListener() {},
};

const bytesPerRow = Math.ceil((WIDTH * 4) / 256) * 256;
async function capture() {
  await device.queue.onSubmittedWorkDone();
  const buffer = device.createBuffer({ size: bytesPerRow * HEIGHT, usage: 0x01 | 0x08 });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer(
    { texture: target },
    { buffer, bytesPerRow, rowsPerImage: HEIGHT },
    { width: WIDTH, height: HEIGHT, depthOrArrayLayers: 1 },
  );
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(0x01);
  const raw = new Uint8Array(buffer.getMappedRange().slice(0));
  buffer.unmap();
  buffer.destroy();
  const tight = new Uint8Array(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y++)
    tight.set(raw.subarray(y * bytesPerRow, y * bytesPerRow + WIDTH * 4), y * WIDTH * 4);
  return tight;
}

/** Pixels of each overlay colour in a presented frame, and the strongest red value. */
function overlayPixels(frame) {
  const counts = { red: 0, green: 0, blue: 0, yellow: 0, maxRed: 0 };
  for (let i = 0; i < frame.length; i += 4) {
    const r = frame[i] / 255;
    const g = frame[i + 1] / 255;
    const b = frame[i + 2] / 255;
    const high = (v) => v > 0.6;
    const low = (v) => v < 0.25;
    if (high(r) && low(g) && low(b)) {
      counts.red += 1;
      counts.maxRed = Math.max(counts.maxRed, r);
    } else if (low(r) && high(g) && low(b)) counts.green += 1;
    else if (low(r) && low(g) && high(b)) counts.blue += 1;
    else if (high(r) && high(g) && low(b)) counts.yellow += 1;
  }
  return counts;
}
const total = (counts) => counts.red + counts.green + counts.blue + counts.yellow;

function fail(message) {
  console.error(`[smoke] FAIL - ${message}`);
  process.exit(1);
}

// --- renderer, an empty world with one camera, and the overlay source ---
const { World } = await import('@forgeax/engine-ecs');
const { mat4, vec3 } = await import('@forgeax/engine-math');
const { Camera } = await import('@forgeax/engine-render');
const { propagateTransforms, Transform } = await import('@forgeax/engine-scene');

const created = await createKernelCompatRenderer(canvas, {
  renderPlugins: [standard3dBrowserPlugin()],
});
if (!created.ok) fail(`createKernelCompatRenderer: ${created.error.code}`);
const host = created.value;
const renderer = host.renderer;
console.log(`[hello-debug-draw] backend=${renderer.inspect().capabilities.backendKind}`);
const errors = [];
renderer.subscribe((event) => {
  if (event.kind === 'error') errors.push(event.error.code);
});

const world = new World({ assets: host.assets });
const attached = renderer.attach(world);
if (!attached.ok) fail(`attach: ${attached.error.code}`);
const worldLease = attached.value;
world
  .spawn(
    { component: Transform, data: { pos: [0, 2, 5], quat: [-0.19, 0, 0, 0.98] } },
    { component: Camera, data: { fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 } },
  )
  .unwrap();
propagateTransforms(world);

async function frame() {
  world.update().unwrap();
  await drawReadyFrame(renderer, { source: worldLease });
}

// A second frustum for the frustum shape, looking at the origin from the side.
const shapeViewProj = mat4.multiply(
  mat4.create(),
  mat4.perspectiveReverseZ(mat4.create(), Math.PI / 6, 1, 0.5, 2),
  mat4.lookAt(mat4.create(), vec3.create(2, 0.5, 0), vec3.create(0, 0, 0), vec3.create(0, 1, 0)),
);
function stageShapes(source) {
  source.line([-1.5, 0, 0], [1.5, 0, 0], [1, 0, 0]);
  source.aabb([-0.5, -0.5, -0.5], [0.5, 0.5, 0.5], [0, 1, 0]);
  source.sphere([0, 0.9, 0], 0.4, [0, 0, 1]);
  source.frustum(shapeViewProj, [1, 1, 0]);
}

// --- shapes: every smoke frame draws four shapes ---
const source = createDebugDrawSource();
host.debugDrawHost._internal_setRenderOverlay(source);
let framesObserved = 0;
let shapesFrame;
for (let i = 0; i < FRAMES; i++) {
  if (!FALSIFY) stageShapes(source);
  await frame();
  framesObserved += 1;
  if (i === FRAMES - 1) shapesFrame = await capture();
}
const shapes = overlayPixels(shapesFrame);
console.log(`[smoke] frames observed=${framesObserved} (target=${FRAMES})`);
console.log(`[smoke] shapes ${JSON.stringify(shapes)}`);
for (const colour of ['red', 'green', 'blue', 'yellow'])
  if (shapes[colour] < 8) fail(`shapes: ${colour} shape covers ${shapes[colour]} pixels`);
if (shapes.maxRed < 0.85) fail(`shapes: red line peaks at ${shapes.maxRed.toFixed(3)} < 0.85`);

// --- empty: nothing staged, nothing drawn ---
await frame();
const empty = overlayPixels(await capture());
console.log(`[smoke] empty ${JSON.stringify(empty)}`);
if (total(empty) !== 0) fail(`empty: ${total(empty)} overlay pixels with nothing staged`);

// --- cap-recovery: a source with room for one line ---
const capped = createDebugDrawSource({ initialVertexCapacity: 2, maxVertexCapacity: 2 });
host.debugDrawHost._internal_setRenderOverlay(capped);
const redLine = () => capped.line([-1.5, 0, 0], [1.5, 0, 0], [1, 0, 0]);
const greenLine = () => capped.line([-1.5, 0.8, 0], [1.5, 0.8, 0], [0, 1, 0]);
redLine();
await frame();
const one = overlayPixels(await capture());
redLine();
greenLine();
await frame();
const over = overlayPixels(await capture());
greenLine();
await frame();
const recovered = overlayPixels(await capture());
console.log(
  `[smoke] cap-recovery ${JSON.stringify({ one: one.red, overRed: over.red, overGreen: over.green, recoveredGreen: recovered.green, recoveredRed: recovered.red })}`,
);
if (one.red < 8) fail('cap-recovery: the single line was not drawn');
if (over.red !== one.red || over.green !== 0)
  fail('cap-recovery: the batch over the cap was not truncated to its first line');
if (recovered.green < 8 || recovered.red !== 0)
  fail('cap-recovery: the source did not draw in full after truncation');

if (renderer.inspect().capabilities.backendKind !== 'webgpu') {
  fail(`backend=${renderer.inspect().capabilities.backendKind}`);
}
if (errors.length > 0) fail(`renderer errors: ${errors.join(', ')}`);

const here = dirname(fileURLToPath(import.meta.url));
try {
  const out = resolve(here, '..', '__screenshots__');
  mkdirSync(out, { recursive: true });
  writeFileSync(resolve(out, 'smoke-shapes.png'), encodePng(WIDTH, HEIGHT, shapesFrame));
} catch (error) {
  console.warn(`[smoke] (non-fatal) PNG dump skipped: ${error instanceof Error ? error.message : String(error)}`);
}

console.log('[smoke] PASS - shapes, empty, cap-recovery');
emitSmokeReceipt('hello-debug-draw/smoke', framesObserved);
device.destroy?.();
process.exit(0);
