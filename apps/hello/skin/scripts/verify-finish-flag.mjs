import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { untilFrame, verifierLaunchOptions } from './verify-launch.mjs';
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

// Horizontal reach of the flag's cloth colours anywhere above the ground.
function reach(bytes) {
  const { width, data } = PNG.sync.read(bytes);
  let right = -1,
    pixels = 0;
  for (let y = 60; y < 500; y++)
    for (let x = 370; x < 1200; x++) {
      const i = 4 * (width * y + x);
      const r = data[i],
        g = data[i + 1],
        b = data[i + 2];
      if ((r < 85 && r !== b && r >= g && g >= b) || (r > 156 && r >= g && g >= b)) {
        pixels++;
        if (x > right) right = x;
      }
    }
  return { right, pixels };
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
  // Ground shading varies by a level across the frame and WebGL dithers it. Sample the
  // local ground at the same phase while retaining the two-pixel geometric tolerance.
  const floorRange = [...floor].map((_, k) => {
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
    red(sx - 16) < floor[0] / 2 && red(sx + 16) >= floor[0] - 3,
    'shadow edge crosses its independent CPU projection within the 16 px penumbra',
  );
  return { tip: [x, y], shadow: [sx, sy], whiteCellLuminance: data[(y * width + x - 4) * 4] };
}

const browser = await chromium.launch(verifierLaunchOptions());
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  // The deformed stream is the vertex buffer rewritten in place with 2,145 vertices of 48 bytes.
  await page.addInitScript((backend) => {
    const VERTEX_BYTES = 2145 * 48;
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
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
    if (
      /used in submit while mapped|Error while parsing WGSL|GPUValidationError/.test(message.text())
    )
      errors.push(message.text());
  });
  const isCi = process.env.CI === 'true';
  await page.goto(preview.href, { waitUntil: 'domcontentloaded' });
  await untilFrame(page, 'flagInspection', isCi ? 10 : 60, 'start', 180000);
  const states = {};
  const images = {};
  const canvas = page.locator('canvas');
  const poseWait = isCi ? 4 : 15;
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
    await untilFrame(page, 'flagInspection', start + poseWait, `pose ${key}`);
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
  const observe = () =>
    page.evaluate(() => ({
      n: window.flagInspection.completed(),
      engine: window.flagInspection.deformation(),
      device: window.deformTrace.uploads,
    }));
  const held = await observe();
  assert.equal(held.engine?.posed, 1, 'the flag is drawn from its control pose: ' + JSON.stringify(held));
  assert.deepEqual(held.engine.rejected, []);
  assert.ok(held.device >= 4, 'each new pose rewrote the vertex stream on the device: ' + JSON.stringify(held));
  await untilFrame(page, 'flagInspection', held.n + (isCi ? 5 : 15), 'held pose');
  const later = await observe();
  assert.deepEqual(
    [later.engine.uploads, later.device],
    [held.engine.uploads, held.device],
    'a held pose uploads nothing',
  );
  await page.getByRole('button', { name: 'Rest pose' }).click();
  await page.getByRole('button', { name: 'Step phase' }).click();
  assert.match(await page.locator('#status').innerText(), /0\.25/);
  await page.getByRole('button', { name: 'Rest pose' }).click();
  await page.getByRole('button', { name: 'Play' }).click();
  const playStart = await observe();
  if (!isCi) {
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
  }
  assert.deepEqual(errors, []);
  if (backend === 'webgpu') {
    const frameOwners = await page.evaluate(() => window.deformTrace.passes);
    const stream = Object.keys(frameOwners['standard-forward-opaque'] ?? {});
    assert.equal(stream.length, 1, 'one visible flag stream ' + JSON.stringify(frameOwners));
    const shadowPasses = Object.keys(frameOwners).filter(
      (pass) => pass === 'standard-shadow-depth' || pass.startsWith('standard-shadow-csm-'),
    );
    assert(
      shadowPasses.length >= 1,
      'at least one directional shadow pass recorded ' + JSON.stringify(frameOwners),
    );
    for (const pass of shadowPasses)
      assert.deepEqual(
        Object.keys(frameOwners[pass] ?? {}),
        stream,
        pass + ' uses the same physical vertex buffer',
      );
  }
  // Playback holds the rest pose for 1s of elapsed time (`elapsed < 1`) before ramping the wave.
  // Wait for wave uploads to actually start (+2 skips at most one pending Rest pose upload), then
  // count rendered frames so both fast hardware GPUs and slow software renderers upload >30 poses.
  await page.waitForFunction(
    (threshold) => window.flagInspection.deformation().uploads >= threshold,
    playStart.engine.uploads + 2,
    { timeout: 60_000 },
  );
  const waveFrom = await page.evaluate(() => window.flagInspection.completed());
  await untilFrame(page, 'flagInspection', waveFrom + (isCi ? 34 : 40), 'playback');
  const completed = await page.evaluate(() => window.flagInspection.completed());
  const gpu = await page.evaluate(() => window.deformTrace);
  const playing = await observe();
  assert.ok(
    playing.engine.uploads > later.engine.uploads + 30 && playing.device > later.device + 30,
    `playback uploads a new vertex stream for each new pose (engine +${playing.engine.uploads - later.engine.uploads}, device +${playing.device - later.device})`,
  );
  // Wind phase: the cloth is simulated and only the engine's Wind resource moves it.
  // Step physics deterministically without burning hundreds of intermediate software-GPU frames.
  const wind = {};
  for (const [name, velocity, ticks] of [
    ['physics-calm', [0, 0, 0], 300],
    ['physics-wind', [6, 0, 1.5], 300],
  ]) {
    const t0 = Date.now();
    const started = await page.evaluate(
      ([v, count]) => {
        const status = window.flagInspection.simulate(v, 0.3);
        window.flagInspection.advance(count);
        return { status, n: window.flagInspection.completed() };
      },
      [velocity, ticks],
    );
    console.log(`[sim] ${name}: ${ticks} ticks in ${((Date.now() - t0) / 1000).toFixed(2)} s`);
    await untilFrame(page, 'flagInspection', started.n + 3, name);
    const image = await page.screenshot({ clip: await canvas.boundingBox() });
    await writeFile(join(output, name + '.png'), image);
    wind[name] = reach(image);
  }
  const simulated = await page.evaluate(() => window.flagInspection.simulate([6, 0, 1.5], 0.3));
  assert.deepEqual(simulated, { state: 'simulating' }, 'the flag is simulated by the engine');
  assert.ok(
    // In still air a tension-only flag hangs limp along its pole, so only the flying flag is sized.
    wind['physics-wind'].pixels > 2000,
    'the flying flag is visible: ' + JSON.stringify(wind),
  );
  assert.ok(
    wind['physics-wind'].right - wind['physics-calm'].right >= 40,
    'wind must carry the free edge at least 40 px beyond where it hangs: ' + JSON.stringify(wind),
  );
  await page.evaluate(() => window.flagInspection.script());
  await page.evaluate(() => window.flagInspection.pair());
  const pairWait = isCi ? 4 : 20;
  for (const [name, phase] of [
    ['pair-rest', null],
    ['pair-crest', 0.5],
  ]) {
    const frame = await page.evaluate((t) => {
      if (t !== null) window.flagInspection.phase(t);
      return window.flagInspection.completed();
    }, phase);
    await untilFrame(page, 'flagInspection', frame + pairWait, name);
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
  const result = { completed, states, deformation: playing.engine, gpu, projected, pair, wind };
  await writeFile(join(output, 'verification.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
