import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { untilFrame, verifierLaunchOptions } from './verify-launch.mjs';
import { PNG } from 'pngjs';
const [url, output, backend = 'webgpu'] = process.argv.slice(2);
assert.ok(url && output && ['webgl2', 'webgpu'].includes(backend));
await mkdir(output, { recursive: true });
const b = await chromium.launch(verifierLaunchOptions());
try {
  const p = await b.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  p.on('pageerror', (e) => {
    errors.push(String(e));
    console.error(e);
  });
  p.on('console', (msg) => {
    if (msg.type() === 'error') {
      console.error(msg.text());
      errors.push(msg.text());
    }
  });
  // The deformed stream is the vertex buffer rewritten in place with 3,750 vertices of 48 bytes.
  await p.addInitScript((backend) => {
    const VERTEX_BYTES = 3750 * 48;
    const trace = { passes: {}, uploads: 0, backend };
    window.deformTrace = trace;
    if (backend === 'webgl2') {
      Object.defineProperty(navigator, 'gpu', { value: undefined });
      const gl = WebGL2RenderingContext.prototype;
      const count = (target, data, length) => {
        const bytes = length ? length * (data.BYTES_PER_ELEMENT ?? 1) : data?.byteLength;
        if (bytes === VERTEX_BYTES) trace.uploads++;
      };
      const sub = gl.bufferSubData;
      gl.bufferSubData = function (target, offset, data, srcOffset, length) {
        count(target, data, length);
        return sub.apply(this, arguments);
      };
      const full = gl.bufferData;
      gl.bufferData = function (target, data, usage, srcOffset, length) {
        if (data && typeof data === 'object') count(target, data, length);
        return full.apply(this, arguments);
      };
      return;
    }
    const ids = new WeakMap();
    let next = 0;
    const passNames = new WeakMap();
    const begin = GPUCommandEncoder.prototype.beginRenderPass;
    GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
      const pass = begin.call(this, descriptor);
      passNames.set(pass, descriptor.label ?? '');
      return pass;
    };
    const write = GPUQueue.prototype.writeBuffer;
    GPUQueue.prototype.writeBuffer = function (buffer, offset, data, dataOffset, size) {
      const bytes = size ?? data.byteLength - (dataOffset ?? 0) * (data.BYTES_PER_ELEMENT ?? 1);
      if (buffer.usage & GPUBufferUsage.VERTEX && bytes === VERTEX_BYTES) {
        if (!ids.has(buffer)) ids.set(buffer, ++next);
        trace.uploads++;
      }
      return write.apply(this, arguments);
    };
    const bind = GPURenderPassEncoder.prototype.setVertexBuffer;
    GPURenderPassEncoder.prototype.setVertexBuffer = function (slot, buffer) {
      if (buffer && ids.has(buffer)) (trace.passes[passNames.get(this)] ??= {})[ids.get(buffer)] = true;
      return bind.apply(this, arguments);
    };
  }, backend);
  const isCi = process.env.CI === 'true';
  await p.goto(url + '?inspect');
  await untilFrame(p, 'jellyInspection', isCi ? 10 : 60, 'start', 180000);
  const results = { backend, vertices: 3750, nodes: 27, poses: {}, frameMs: [] };
  for (const [name, amount] of [
    ['rest', 0],
    ['squash', 0.48],
    ['rebound', -0.12],
    ['restored', 0],
  ]) {
    const f = await p.evaluate((a) => {
      window.jellyInspection.freeze(a);
      return window.jellyInspection.completed();
    }, amount);
    await p.waitForFunction((f) => window.jellyInspection.completed() >= f + 4, f);
    const bytes = await p.screenshot({
      clip: await p.locator('canvas').boundingBox(),
      path: join(output, name + '.png'),
    });
    const img = PNG.sync.read(bytes);
    let xmin = img.width,
      xmax = 0,
      ymin = img.height,
      ymax = 0,
      area = 0,
      shadow = 0;
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) {
        const i = (y * img.width + x) * 4;
        const [r, g, b] = img.data.subarray(i, i + 3);
        if (Math.max(r, g, b) < 16) shadow++;
        if (g > r + 20 && g > b + 12) {
          xmin = Math.min(x, xmin);
          xmax = Math.max(x, xmax);
          ymin = Math.min(y, ymin);
          ymax = Math.max(y, ymax);
          area++;
        }
      }
    assert(area > 12000, 'visible green surface');
    results.poses[name] = { width: xmax - xmin, height: ymax - ymin, area, shadow };
  }
  await writeFile(join(output, 'poses.json'), JSON.stringify(results, null, 2));
  const { rest, squash, rebound, restored } = results.poses;
  assert(
    squash.width > rest.width * 1.1 && squash.height < rest.height * 0.95,
    'wider and lower compressed silhouette',
  );
  assert(rebound.height > rest.height, 'rebound stretches above rest');
  assert(
    rest.shadow > 100 && Math.abs(squash.shadow - rest.shadow) > 100,
    'projected shadow changes',
  );
  assert.deepEqual(rest, restored);
  if (backend === 'webgpu') {
    const streams = await p.evaluate(() => window.deformTrace.passes);
    const main = Object.keys(streams['standard-forward-opaque'] ?? {});
    assert.equal(main.length, 1, JSON.stringify(streams));
    const shadowPasses = Object.keys(streams).filter(
      (pass) => pass === 'standard-shadow-depth' || pass.startsWith('standard-shadow-csm-'),
    );
    assert(shadowPasses.length >= 1, JSON.stringify(streams));
    for (const pass of shadowPasses)
      assert.deepEqual(Object.keys(streams[pass] ?? {}), main, JSON.stringify(streams));
    results.streams = streams;
  }
  const observe = () =>
    p.evaluate(() => ({
      engine: window.jellyInspection.deformation(),
      device: window.deformTrace.uploads,
      f: window.jellyInspection.completed(),
    }));
  const frozen = await observe();
  assert.equal(frozen.engine?.posed, 1, 'the jelly is drawn from its control pose: ' + JSON.stringify(frozen));
  assert.deepEqual(frozen.engine.rejected, []);
  await p.waitForFunction(
    ([f, count]) => window.jellyInspection.completed() >= f + count,
    [frozen.f, isCi ? 5 : 10],
  );
  const held = await observe();
  assert.deepEqual(
    [held.engine.uploads, held.device],
    [frozen.engine.uploads, frozen.device],
    'a held pose uploads nothing',
  );
  await p.locator('#pause').click();
  const sampleCount = isCi ? 38 : 61;
  results.frameMs = await p.evaluate(
    (limit) =>
      new Promise((resolve) => {
        const rows = [];
        let last = performance.now(),
          frame = window.jellyInspection.completed();
        const stamp = (t) => {
          const f = window.jellyInspection.completed();
          if (f > frame) {
            rows.push((t - last) / (f - frame));
            last = t;
            frame = f;
          }
          if (rows.length < limit) requestAnimationFrame(stamp);
          else resolve(rows.slice(1));
        };
        requestAnimationFrame(stamp);
      }),
    sampleCount,
  );
  const playing = await observe();
  results.deformation = playing.engine;
  results.deviceUploads = playing.device;
  assert(
    playing.engine.uploads > held.engine.uploads + 30 && playing.device > held.device + 30,
    'playback uploads a new vertex stream for each new pose',
  );
  assert.deepEqual(errors, []);
  await writeFile(join(output, 'result.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ ...results, frameMs: results.frameMs.length }));
} finally {
  await b.close();
}
