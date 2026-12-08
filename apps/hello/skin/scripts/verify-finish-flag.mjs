import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const [url, output, backend = 'webgpu'] = process.argv.slice(2);
assert.ok(['webgpu', 'webgl2'].includes(backend));
if (!url || !output) throw Error('Pass a finish-flag.html preview URL and an evidence directory');
const preview = new URL(url);
preview.searchParams.set('inspect', '');
await mkdir(output, { recursive: true });

function measure(bytes) {
  const { width, height, data } = PNG.sync.read(bytes);
  assert.deepEqual([width, height], [1280, 720]);
  const color = (x, y) => data.subarray(4 * (width * y + x), 4 * (width * y + x) + 3);
  const panel = [];
  for (let x = 370; x < 1100; x++) {
    const [r, g, b] = color(x, 275);
    if ((r < 85 && r !== b && r >= g && g >= b) || (r > 156 && r >= g && g >= b)) panel.push(x);
  }
  let shadow = 0;
  for (let y = 515; y < 680; y += 2)
    for (let x = 480; x < 990; x += 2) if (color(x, y)[0] < 20) shadow++;
  return {
    anchor: panel[0],
    tip: panel.at(-1),
    shadow,
    floor: [...color(100, 680)],
    sky: [...color(100, 10)],
  };
}

// Independent projection of the authored tip and its directional-light ray.
function checkProjectedEdges(bytes, phase) {
  const { width, data } = PNG.sync.read(bytes);
  const sub = (a, b) => a.map((x, i) => x - b[i]);
  const dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);
  const unit = (v) => v.map((x) => x / Math.hypot(...v));
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const eye = [2.9, 2.3, 3.6],
    forward = unit(sub([0, 0.9, 0], eye));
  const right = unit(cross(forward, [0, 1, 0])),
    up = cross(right, forward);
  function project(point) {
    const delta = sub(point, eye),
      depth = dot(forward, delta),
      f = 360 / Math.tan(0.46 / 2);
    return [
      Math.round(640 + (f * dot(right, delta)) / depth),
      Math.round(360 - (f * dot(up, delta)) / depth),
    ];
  }
  const tip = [1, 1.18, 0.28 * Math.sin(2 * Math.PI * (1 - phase / 2))];
  const [x, y] = project(tip);
  const floor = data.subarray((680 * width + 100) * 4, (680 * width + 100) * 4 + 3);
  // WebGL's final color conversion dithers the flat ground. Sample the local
  // ground at the same phase while retaining the two-pixel geometric tolerance.
  const floorRange = [...floor].map((v, k) => {
    if (backend === 'webgpu') return [v, v];
    const samples = [];
    for (let dx = 12; dx < 28; dx++)
      for (let dy = -3; dy <= 3; dy++) samples.push(data[((y + dy) * width + x + dx) * 4 + k]);
    const lo = Math.min(...samples),
      hi = Math.max(...samples);
    assert.ok(hi - lo <= 2, 'control region is flat ground');
    return [lo, hi];
  });
  const isFloor = (px, py) =>
    floorRange.every(([lo, hi], k) => {
      const sample = data[(py * width + px) * 4 + k];
      return sample >= lo && sample <= hi;
    });
  assert.ok(
    !isFloor(x - 2, y) && isFloor(x + 2, y),
    'tip silhouette agrees with CPU projection within 2 px',
  );
  const [sx, sy] = project([tip[0] - 0.38 * tip[1], 0, tip[2] - 0.55 * tip[1]]);
  const red = (px) => data[(sy * width + px) * 4];
  assert.ok(
    red(sx - 8) < 65 && red(sx + 8) >= floor[0] - 3,
    'shadow crosses its independent CPU projection within the filtered 8 px band',
  );
  return { tip: [x, y], shadow: [sx, sy], whiteCellLuminance: data[(y * width + x - 4) * 4] };
}

const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-unsafe-webgpu'],
  chromiumSandbox: true,
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  if (backend === 'webgl2') {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'gpu', { value: undefined });
      const trace = {
        passes: {},
        dispatches: 0,
        uploads: 0,
        paletteBytes: 0,
        copies: 0,
        backend: 'webgl2',
      };
      window.clothGpuTrace = trace;
      const gl = WebGL2RenderingContext.prototype;
      const draw = gl.drawArraysInstanced;
      gl.drawArraysInstanced = function (mode, start, count, instances) {
        if (mode === this.POINTS && count === 3 && instances === 2145) {
          trace.dispatches++;
          const program = this.getParameter(this.CURRENT_PROGRAM);
          for (let i = 0; i < this.getProgramParameter(program, this.ACTIVE_UNIFORMS); i++) {
            const u = this.getActiveUniform(program, i);
            if (u.type === this.UNSIGNED_INT_SAMPLER_2D) trace.integerTexture = true;
          }
        }
        return draw.apply(this, arguments);
      };
      const copy = gl.readPixels;
      gl.readPixels = function (x, y, width, height, format, type, dst) {
        if (format === this.RGBA_INTEGER && type === this.UNSIGNED_INT && typeof dst === 'number')
          trace.copies++;
        return copy.apply(this, arguments);
      };
      const write = gl.texSubImage2D;
      gl.texSubImage2D = function (...args) {
        if (
          args[4] === 306 &&
          args[5] === 1 &&
          args[6] === this.RGBA_INTEGER &&
          args[7] === this.UNSIGNED_INT
        ) {
          trace.paletteBytes = args[4] * 16;
          trace.uploads++;
        }
        return write.apply(this, args);
      };
    });
  } else
    await page.addInitScript(() => {
      const trace = { passes: {}, dispatches: 0, uploads: 0, paletteBytes: 0, backend: 'webgpu' };
      const buffers = new WeakMap();
      let next = 0;
      const identity = (buffer) => {
        if (!buffers.has(buffer)) buffers.set(buffer, ++next);
        return buffers.get(buffer);
      };
      const render = GPURenderPassEncoder.prototype;
      const compute = GPUComputePassEncoder.prototype;
      const finish = GPUCommandEncoder.prototype.beginRenderPass;
      const passNames = new WeakMap();
      GPUCommandEncoder.prototype.beginRenderPass = function (descriptor) {
        const pass = finish.call(this, descriptor);
        passNames.set(pass, descriptor.label ?? '');
        return pass;
      };
      const bind = render.setVertexBuffer;
      render.setVertexBuffer = function (slot, buffer, ...rest) {
        if (buffer && /cloth-world/.test(buffer.label) && !buffer.label.includes('-nodes')) {
          const name = passNames.get(this);
          (trace.passes[name] ??= {})[identity(buffer)] = true;
        }
        return bind.call(this, slot, buffer, ...rest);
      };
      const pipelines = new WeakMap();
      const select = compute.setPipeline;
      compute.setPipeline = function (pipeline) {
        pipelines.set(this, pipeline.label);
        return select.call(this, pipeline);
      };
      const run = compute.dispatchWorkgroups;
      compute.dispatchWorkgroups = function (...dimensions) {
        if (String(pipelines.get(this)).includes('deform') && dimensions[0] > 0) trace.dispatches++;
        return run.apply(this, dimensions);
      };
      const write = GPUQueue.prototype.writeBuffer;
      GPUQueue.prototype.writeBuffer = function (buffer, ...args) {
        if (buffer.label.includes('cloth-world') && buffer.label.includes('-nodes')) {
          if (!(buffer.usage & GPUBufferUsage.STORAGE))
            throw Error('Flag pose must use a storage buffer');
          trace.paletteBytes = buffer.size;
          trace.uploads++;
        }
        return write.call(this, buffer, ...args);
      };
      window.clothGpuTrace = trace;
    });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
    if (
      /used in submit while mapped|Error while parsing WGSL|GPUValidationError/.test(message.text())
    )
      errors.push(message.text());
  });
  await page.goto(preview.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.flagInspection?.completed() >= 60, undefined, {
    timeout: 120000,
  });
  const states = {};
  const images = {};
  const canvas = page.locator('canvas');
  for (const [key, phase] of [
    ['rest', null],
    ['crest', 0.5],
    ['trough', 1.5],
    ['repeat', 0.5],
  ]) {
    const start = await page.evaluate((t) => {
      const flag = window.flagInspection;
      if (t === null) flag.rest();
      else flag.phase(t);
      return flag.completed();
    }, phase);
    await page.waitForFunction((n) => window.flagInspection.completed() >= n + 15, start);
    images[key] = await page.screenshot({ clip: await canvas.boundingBox() });
    states[key] = measure(images[key]);
    assert.ok(
      Number.isFinite(states[key].tip) && states[key].shadow > 0,
      key + ' flag and floor shadow',
    );
    assert.notDeepEqual(states[key].floor, states[key].sky, key + ' visible ground');
    await writeFile(join(output, key + '.png'), images[key]);
  }
  assert.ok(
    Math.abs(states.crest.tip - states.trough.tip) >= 20,
    'free edge must move at least 20 px',
  );
  assert.ok(
    Math.abs(states.crest.anchor - states.trough.anchor) <= 1,
    'attached edge must stay within 1 px',
  );
  assert.ok(
    Math.abs(states.crest.shadow - states.trough.shadow) > 100,
    'ground shadow must follow cloth',
  );
  assert.deepEqual(images.crest, images.repeat, 'revisiting a phase must reproduce its pixels');
  const held = await page.evaluate(() => ({
    n: window.flagInspection.completed(),
    uploads: window.clothGpuTrace.uploads,
    dispatches: window.clothGpuTrace.dispatches,
  }));
  await page.waitForFunction((n) => window.flagInspection.completed() >= n + 15, held.n);
  assert.deepEqual(
    await page.evaluate(() => [window.clothGpuTrace.uploads, window.clothGpuTrace.dispatches]),
    [held.uploads, held.dispatches],
    'held pose reuses GPU output',
  );
  await page.evaluate(() => window.flagInspection.witness());
  await page.waitForFunction(
    () => Math.abs((window.flagInspection.position()[2] ?? 1) - 0.09375) < 0.00005,
  );
  const witness = await page.evaluate(() => window.flagInspection.position());
  await page.getByRole('button', { name: 'Rest pose' }).click();
  await page.getByRole('button', { name: 'Step phase' }).click();
  assert.match(await page.locator('#status').innerText(), /0\.25/);
  await page.getByRole('button', { name: 'Rest pose' }).click();
  await page.getByRole('button', { name: 'Play' }).click();
  const recording = await page.evaluate(async () => {
    const stream = document.querySelector('canvas').captureStream(30);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp9' });
    const chunks = [];
    recorder.ondataavailable = (event) => chunks.push(event.data);
    const stopped = new Promise((resolve) => (recorder.onstop = resolve));
    recorder.start();
    await new Promise((resolve) => setTimeout(resolve, 6500));
    recorder.stop();
    await stopped;
    for (const track of stream.getTracks()) track.stop();
    const blob = new Blob(chunks, { type: recorder.mimeType });
    const reader = new FileReader();
    const done = new Promise(
      (resolve) => (reader.onload = () => resolve(reader.result.split(',')[1])),
    );
    reader.readAsDataURL(blob);
    return done;
  });
  await writeFile(join(output, 'finish-flag.webm'), Buffer.from(recording, 'base64'));
  assert.deepEqual(errors, []);
  if (backend === 'webgpu') {
    const frameOwners = await page.evaluate(() => window.clothGpuTrace.passes);
    const stream = Object.keys(frameOwners.main ?? {});
    assert.equal(stream.length, 1, 'one visible flag stream');
    for (const pass of ['shadowCascade0', 'standard-scene-surface-data'])
      assert.deepEqual(
        Object.keys(frameOwners[pass] ?? {}),
        stream,
        pass + ' uses the same physical vertex buffer',
      );
  }
  const completed = await page.evaluate(() => window.flagInspection.completed());
  const gpu = await page.evaluate(() => window.clothGpuTrace);
  assert.equal(gpu.paletteBytes, backend === 'webgpu' ? 3672 : 4896);
  if (backend === 'webgl2') assert.equal(gpu.integerTexture, true);
  assert.ok(gpu.dispatches > 0 && gpu.uploads > 0, 'cloth runs from uploaded GPU control poses');
  if (backend === 'webgl2') assert.ok(gpu.copies > 0, 'GPU vertex output published');
  await page.evaluate(() => window.flagInspection.pair());
  for (const [name, phase] of [
    ['pair-rest', null],
    ['pair-crest', 0.5],
  ]) {
    const frame = await page.evaluate((t) => {
      if (t !== null) window.flagInspection.phase(t);
      return window.flagInspection.completed();
    }, phase);
    await page.waitForFunction((n) => window.flagInspection.completed() >= n + 20, frame);
    await page.screenshot({ clip: await canvas.boundingBox(), path: join(output, name + '.png') });
  }
  const before = PNG.sync.read(await readFile(join(output, 'pair-rest.png')));
  const after = PNG.sync.read(await readFile(join(output, 'pair-crest.png')));
  function changed(x0, x1) {
    let count = 0;
    for (let y = 130; y < 650; y++)
      for (let x = x0; x < x1; x++) {
        const i = 4 * (y * before.width + x);
        if (!before.data.subarray(i, i + 3).equals(after.data.subarray(i, i + 3))) count++;
      }
    return count;
  }
  const pair = { driven: changed(300, 620), held: changed(650, 1030) };
  assert.ok(
    pair.driven > 1000 && pair.held === 0,
    'shared asset has independent surface and shadow poses',
  );
  const projected = {
    crest: checkProjectedEdges(images.crest, 0.5),
    trough: checkProjectedEdges(images.trough, 1.5),
  };
  assert.ok(
    Math.abs(projected.crest.whiteCellLuminance - projected.trough.whiteCellLuminance) > 10,
    'the same outer white cell responds to the changing tangent frame',
  );
  const result = { completed, states, witness, gpu, projected, pair };
  await writeFile(join(output, 'verification.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
