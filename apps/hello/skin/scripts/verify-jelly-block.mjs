import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
const [url, output, backend = 'webgpu'] = process.argv.slice(2);
assert.ok(url && output && ['webgl2', 'webgpu'].includes(backend));
await mkdir(output, { recursive: true });
const b = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-unsafe-webgpu'],
  chromiumSandbox: true,
});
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
  await p.addInitScript((backend) => {
    window.deformDraws = 0;
    window.bindingCopies = 0;
    const descriptors = Object.getOwnPropertyDescriptors;
    Object.getOwnPropertyDescriptors = function (value) {
      if (Array.isArray(value) && value.length === 3750 * 10) window.bindingCopies++;
      return descriptors(value);
    };
    if (backend === 'webgl2') {
      Object.defineProperty(navigator, 'gpu', { value: undefined });
      const proto = WebGL2RenderingContext.prototype,
        draw = proto.drawArraysInstanced;
      proto.drawArraysInstanced = function (mode, start, count, instances) {
        if (mode === this.POINTS && count === 3 && instances === 3750) window.deformDraws++;
        return draw.apply(this, arguments);
      };
    } else {
      const passes = new WeakMap(),
        buffers = new WeakMap();
      let next = 0;
      window.deformedStreams = {};
      const command = GPUCommandEncoder.prototype,
        render = GPURenderPassEncoder.prototype;
      const begin = command.beginRenderPass,
        setVertex = render.setVertexBuffer;
      command.beginRenderPass = function (desc) {
        const encoder = begin.apply(this, arguments);
        passes.set(encoder, desc.label);
        return encoder;
      };
      render.setVertexBuffer = function (slot, buffer) {
        if (buffer?.label.includes('cloth-world') && !buffer.label.includes('-nodes')) {
          if (!buffers.has(buffer)) buffers.set(buffer, ++next);
          window.deformedStreams[passes.get(this)] = buffers.get(buffer);
        }
        return setVertex.apply(this, arguments);
      };
      const proto = GPUComputePassEncoder.prototype,
        apply = proto.setPipeline,
        draw = proto.dispatchWorkgroups,
        selected = new WeakMap();
      proto.setPipeline = function (pipeline) {
        selected.set(this, pipeline.label);
        return apply.apply(this, arguments);
      };
      proto.dispatchWorkgroups = function (x) {
        if (x > 0 && selected.get(this)?.includes('deform')) window.deformDraws++;
        return draw.apply(this, arguments);
      };
    }
  }, backend);
  await p.goto(url + '?inspect');
  await p.waitForFunction(() => window.jellyInspection?.completed() > 0, undefined, {
    timeout: 120000,
  });
  await p.waitForFunction(() => window.jellyInspection.completed() >= 60, undefined, {
    timeout: 90000,
  });
  const results = { backend, vertices: 3750, nodes: 27, poses: {}, frameMs: [] };
  for (const [name, amount] of [
    ['rest', 0],
    ['squash', 0.48],
    ['rebound', -0.12],
    ['restored', 0],
  ]) {
    await p.evaluate((a) => window.jellyInspection.witness(a), amount);
    await p.waitForFunction(() => window.jellyInspection.position().length === 3);
    const observed = await p.evaluate(() => window.jellyInspection.position());
    const expected = [-1 - amount, 1 - amount, 0];
    observed.forEach((v, i) =>
      assert.ok(Math.abs(v - expected[i]) < 0.00003, JSON.stringify({ observed, expected })),
    );
    const f = await p.evaluate(() => window.jellyInspection.completed());
    console.log(name, 'frame', f, 'readback', observed);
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
    results.poses[name] = { observed, width: xmax - xmin, height: ymax - ymin, area, shadow };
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
    const streams = await p.evaluate(() => window.deformedStreams);
    assert(
      streams.main &&
        streams.main === streams.shadowCascade0 &&
        streams.main === streams['standard-scene-surface-data'],
      JSON.stringify(streams),
    );
    results.streams = streams;
  }
  const frozen = await p.evaluate(() => ({
    count: window.deformDraws,
    bindingCopies: window.bindingCopies,
    f: window.jellyInspection.completed(),
  }));
  await p.waitForFunction((f) => window.jellyInspection.completed() >= f + 10, frozen.f);
  assert.equal(await p.evaluate(() => window.deformDraws), frozen.count);
  await p.locator('#pause').click();
  results.frameMs = await p.evaluate(
    () =>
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
          if (rows.length < 61) requestAnimationFrame(stamp);
          else resolve(rows.slice(1));
        };
        requestAnimationFrame(stamp);
      }),
  );
  results.draws = await p.evaluate(() => window.deformDraws);
  results.bindingCopiesDuringPlayback =
    (await p.evaluate(() => window.bindingCopies)) - frozen.bindingCopies;
  assert.equal(
    results.bindingCopiesDuringPlayback,
    0,
    'stable rest bindings survive pose-only frames',
  );
  assert(results.draws > frozen.count, 'animated poses run GPU work');
  assert.deepEqual(errors, []);
  await writeFile(join(output, 'result.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ ...results, frameMs: results.frameMs.length }));
} finally {
  await b.close();
}
