// Replay the actual demo deformer and bindings. Costs exclude uploads, publication and shading.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const [url, backend, output, count] = process.argv.slice(2);
const vertexCount =
  count === undefined ? (url?.includes('finish-flag') ? 2145 : 3750) : Number(count);
assert(Number.isSafeInteger(vertexCount) && vertexCount > 0);
assert.ok(url && output && ['webgpu', 'webgl2'].includes(backend));
const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-unsafe-webgpu'],
  chromiumSandbox: true,
});
try {
  const page = await browser.newPage();
  await page.addInitScript(
    ({ backend, vertexCount }) => {
      const stats = (window.measurements = {
        us: [],
        warmup: 4,
        iterations: 32,
        drawsPerSample: 64,
      });
      if (backend === 'webgpu') {
        let device, pipeline, group;
        const request = GPUAdapter.prototype.requestDevice;
        GPUAdapter.prototype.requestDevice = async function (options = {}) {
          if (!this.features.has('timestamp-query')) throw Error('timestamp-query unavailable');
          device = await request.call(this, {
            ...options,
            requiredFeatures: [
              ...new Set([...(options.requiredFeatures ?? []), 'timestamp-query']),
            ],
          });
          stats.adapter = this.info.description || this.info.architecture;
          return device;
        };
        const proto = GPUComputePassEncoder.prototype,
          choose = proto.setPipeline,
          bind = proto.setBindGroup,
          dispatch = proto.dispatchWorkgroups;
        const state = new WeakMap();
        proto.setPipeline = function (p) {
          state.set(this, { p });
          return choose.apply(this, arguments);
        };
        proto.setBindGroup = function (i, g) {
          const row = state.get(this);
          if (row && i === 0) row.g = g;
          return bind.apply(this, arguments);
        };
        proto.dispatchWorkgroups = function (x) {
          const row = state.get(this);
          if (x === Math.ceil(vertexCount / 64) && row?.p.label.includes('deform') && row.g) {
            pipeline = row.p;
            group = row.g;
          }
          return dispatch.apply(this, arguments);
        };
        window.replay = async () => {
          if (!pipeline) throw Error('missing deformation pipeline');
          const q = device.createQuerySet({ type: 'timestamp', count: 2 });
          const resolve = device.createBuffer({
            size: 256,
            usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
          });
          const read = device.createBuffer({
            size: 16,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });
          for (let i = 0; i < stats.warmup + stats.iterations; i++) {
            const enc = device.createCommandEncoder(),
              pass = enc.beginComputePass({
                timestampWrites: {
                  querySet: q,
                  beginningOfPassWriteIndex: 0,
                  endOfPassWriteIndex: 1,
                },
              });
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
            for (let j = 0; j < stats.drawsPerSample; j++)
              pass.dispatchWorkgroups(Math.ceil(vertexCount / 64));
            pass.end();
            enc.resolveQuerySet(q, 0, 2, resolve, 0);
            enc.copyBufferToBuffer(resolve, 0, read, 0, 16);
            device.queue.submit([enc.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            const t = new BigUint64Array(read.getMappedRange()),
              us = Number(t[1] - t[0]) / 1000 / stats.drawsPerSample;
            read.unmap();
            if (!(us > 0)) throw Error('invalid timestamps');
            if (i >= stats.warmup) stats.us.push(us);
          }
          q.destroy();
          resolve.destroy();
          read.destroy();
        };
      } else {
        Object.defineProperty(navigator, 'gpu', { value: undefined });
        const proto = WebGL2RenderingContext.prototype,
          draw = proto.drawArraysInstanced;
        let active = false,
          pending = [],
          seen = 0;
        window.replay = () => {
          active = true;
        };
        proto.drawArraysInstanced = function (mode, start, count, instances) {
          if (!active || mode !== this.POINTS || count !== 3 || instances !== vertexCount)
            return draw.apply(this, arguments);
          const ext = this.getExtension('EXT_disjoint_timer_query_webgl2');
          if (!ext) throw Error('WebGL timer query unavailable');
          const driver = this.getExtension('WEBGL_debug_renderer_info');
          stats.adapter = driver
            ? this.getParameter(driver.UNMASKED_RENDERER_WEBGL)
            : this.getParameter(this.RENDERER);
          if (this.getParameter(ext.GPU_DISJOINT_EXT)) {
            pending.forEach((q) => this.deleteQuery(q));
            pending = [];
            seen = 0;
            stats.us = [];
          }
          while (
            pending.length &&
            this.getQueryParameter(pending[0], this.QUERY_RESULT_AVAILABLE)
          ) {
            const q = pending.shift(),
              v = this.getQueryParameter(q, this.QUERY_RESULT) / 1000 / stats.drawsPerSample;
            this.deleteQuery(q);
            if (v > 0 && ++seen > stats.warmup) stats.us.push(v);
          }
          if (stats.us.length >= stats.iterations) active = false;
          if (!active || this.getQuery(ext.TIME_ELAPSED_EXT, this.CURRENT_QUERY))
            return draw.apply(this, arguments);
          const query = this.createQuery();
          this.beginQuery(ext.TIME_ELAPSED_EXT, query);
          for (let i = 0; i < stats.drawsPerSample; i++) draw.apply(this, arguments);
          this.endQuery(ext.TIME_ELAPSED_EXT);
          pending.push(query);
        };
      }
    },
    { backend, vertexCount },
  );
  await page.goto(url + '?inspect');
  await page.waitForFunction(
    () => (window.jellyInspection ?? window.flagInspection)?.completed() > 5,
    undefined,
    { timeout: 120000 },
  );
  await page.evaluate(() => window.replay());
  await page.waitForFunction(
    () => window.measurements.us.length >= window.measurements.iterations,
    undefined,
    { timeout: 120000 },
  );
  const results = await page.evaluate(() => window.measurements);
  assert.ok(results.us.every((n) => Number.isFinite(n) && n > 0));
  await writeFile(
    output,
    JSON.stringify({ ...results, backend, vertexCount, url, chrome: browser.version() }, null, 2),
  );
  const sorted = results.us.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const medianUs = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  console.log(
    JSON.stringify({ backend, medianUs, p90Us: sorted[Math.ceil(sorted.length * 0.9) - 1] }),
  );
} finally {
  await browser.close();
}
