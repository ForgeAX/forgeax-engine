// Run from any directory after pnpm build:engine. Output is one JSON record per workload.
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { executionWorkerEntries } from '@forgeax/engine/devkit/plugin-build';
import rhiDebug from '@forgeax/engine/vite-plugin-rhi-debug';
import { forgeaxShader } from '@forgeax/engine/vite-plugin-shader';
import { createServer } from 'vite';
const root = fileURLToPath(new URL('..', import.meta.url));
// Optional RHI Debug tapes of each ForgeaX lane's capture frame, kept outside the checkout.
// The recorder perturbs timing, so a tape run is for pass attribution, not for intervals.
const tapeDir = process.env.FORGEAX_RENDER_TAPE_DIR;
const server = await createServer({
  root,
  configFile: false,
  logLevel: 'error',
  optimizeDeps: { noDiscovery: true, include: [] },
  server: {
    host: '127.0.0.1',
    port: 0,
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  plugins: [
    executionWorkerEntries(),
    forgeaxShader(),
    ...(tapeDir ? [rhiDebug()] : []),
    {
      name: 'comparison-entry',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url !== '/') return next();
          res.setHeader('Content-Type', 'text/html');
          res.end('<!doctype html><body></body>');
        });
      },
    },
  ],
});
await server.listen();
let browser;
try {
  browser = await chromium.launch({
    channel: process.env.FORGEAX_BROWSER_CHANNEL ?? 'chrome',
    // The ECS lanes run on the App frame loop; an uncapped frame rate lets every lane report
    // its own completed-frame interval instead of the display refresh.
    args: ['--enable-unsafe-webgpu', '--disable-frame-rate-limit', '--disable-gpu-vsync'],
    chromiumSandbox: true,
  });
  const objects = Number(process.argv[2] ?? 256),
    frames = Number(process.argv[3] ?? 120);
  if (![objects, frames].every((v) => Number.isSafeInteger(v) && v > 0))
    throw Error('Expected positive object and frame counts');
  const materialKind = process.argv[4] ?? 'basic';
  if (!['basic', 'physical'].includes(materialKind)) throw Error('Expected basic or physical material');
  // Optional workload variety: geometries=N materials=N pointLights=N shadows=1 churn=N
  const variety = {};
  for (const arg of process.argv.slice(5)) {
    const [key, value] = arg.split('=');
    if (
      !['geometries', 'materials', 'pointLights', 'shadows', 'churn'].includes(key) ||
      !/^\d+$/.test(value ?? '')
    )
      throw Error('Expected geometries=N, materials=N, pointLights=N, churn=N or shadows=0|1');
    variety[key] = key === 'shadows' ? value !== '0' : Number(value);
  }
  // The ECS lanes build the unlit workload with its geometry, material and churn variety.
  const homogeneous =
    materialKind === 'basic' &&
    Object.keys(variety).every((key) => ['geometries', 'materials', 'churn'].includes(key));
  const lanes = process.env.FORGEAX_RENDER_LANES?.split(',') ?? [
    'three',
    'forgeax',
    ...(homogeneous ? ['ecs-local', 'ecs-worker'] : []),
  ];
  const url = server.resolvedUrls.local[0];
  // FORGEAX_RENDER_RUNS repeats the whole matrix and reports how far each lane's p50
  // completed-frame interval strays from its mean across runs.
  const runs = Number(process.env.FORGEAX_RENDER_RUNS ?? 1);
  if (!Number.isSafeInteger(runs) || runs < 1) throw Error('Expected a positive run count');
  const medians = new Map();
  for (let run = 0; run < runs; run++)
  for (const changed of [1, Math.ceil(objects / 10), objects]) {
    let reference, referenceColor;
    for (const lane of lanes) {
      const page = await browser.newPage();
      try {
        const profileDir = process.env.FORGEAX_RENDER_PROFILE_DIR;
        let memory;
        if (profileDir) {
          await mkdir(profileDir, { recursive: true });
          const cdp = await page.context().newCDPSession(page);
          await cdp.send('Profiler.enable');
          const events = [];
          cdp.on('Tracing.dataCollected', ({ value }) => events.push(...value));
          await page.exposeFunction('beginRendererProfile', async () => {
            memory = { before: await cdp.send('Runtime.getHeapUsage') };
            await cdp.send('Tracing.start', {
              categories: 'devtools.timeline,blink.user_timing,v8',
              transferMode: 'ReportEvents',
            });
            await cdp.send('Profiler.start');
          });
          await page.exposeFunction('endRendererProfile', async () => {
            const { profile } = await cdp.send('Profiler.stop');
            memory.after = await cdp.send('Runtime.getHeapUsage');
            const stopped = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
            await cdp.send('Tracing.end');
            await stopped;
            const marker = events.find((e) => e.name === 'renderer-benchmark-start');
            if (!marker) throw Error('Missing measured renderer thread in trace');
            const finish = events.find(
              (e) =>
                e.name === 'renderer-benchmark-end' && e.pid === marker.pid && e.tid === marker.tid,
            );
            if (!finish) throw Error('Missing renderer end marker in trace');
            memory.collections = events
              .filter(
                (e) =>
                  e.pid === marker.pid &&
                  e.tid === marker.tid &&
                  e.ts >= marker.ts &&
                  e.ts <= finish.ts &&
                  e.ph === 'X' &&
                  (e.name === 'MinorGC' || e.name === 'MajorGC'),
              )
              .map((e) => ({ kind: e.name, ms: e.dur / 1000 }));
            const name = join(profileDir, `${lane}-${objects}-${changed}`);
            await writeFile(name + '.cpuprofile', JSON.stringify(profile));
            await writeFile(name + '.trace.json', JSON.stringify({ traceEvents: events }));
          });
        }
        await page.goto(url);
        if (tapeDir) await page.evaluate(() => void (globalThis.forgeaxRenderTape = true));
        await page.evaluate((input) => {
          const [lane] = input;
          globalThis.comparisonResult = lane.startsWith('ecs-')
            ? import('/bench/ecs-lanes.mjs').then((mod) => mod.runEcsComparison(...input))
            : import('/bench/renderer-comparison.mjs').then((mod) => mod.runComparison(...input));
        }, [lane, changed, objects, frames, materialKind, variety]);
        const result = await page
          .waitForFunction(() => globalThis.comparisonResult, undefined, { timeout: 150_000 })
          .then((handle) => handle.jsonValue());
        const { coverageMask, rgba, tape, ...timings } = result;
        if (tapeDir && tape) {
          await mkdir(tapeDir, { recursive: true });
          await writeFile(
            join(tapeDir, `${lane}-${objects}-${changed}.rhitape`),
            Buffer.from(tape, 'base64'),
          );
        }
        const mask = Buffer.from(coverageMask, 'base64');
        const color = Buffer.from(rgba, 'base64');
        // Optional raw RGBA8 dumps of each lane's final frame, kept outside the checkout.
        const imageDir = process.env.FORGEAX_RENDER_IMAGE_DIR;
        if (imageDir) {
          await mkdir(imageDir, { recursive: true });
          await writeFile(join(imageDir, `${lane}-${objects}-${changed}.rgba`), color);
        }
        let mismatchedPixels = 0;
        // Shading difference against the reference lane over 8-bit RGB: the mean absolute
        // channel error and the share of pixels whose worst channel differs by more than 16.
        let colorDifference;
        if (lane === 'three') {
          reference = mask;
          referenceColor = color;
        } else {
          if (reference === undefined) throw Error('The three lane must run first');
          if (reference.length !== mask.length) throw Error('Render extents differ');
          for (let i = 0; i < mask.length; i++) {
            for (let bits = reference[i] ^ mask[i]; bits; bits &= bits - 1) mismatchedPixels++;
          }
          let sum = 0,
            outliers = 0;
          for (let i = 0; i < color.length; i += 4) {
            const dr = Math.abs(color[i] - referenceColor[i]),
              dg = Math.abs(color[i + 1] - referenceColor[i + 1]),
              db = Math.abs(color[i + 2] - referenceColor[i + 2]);
            sum += dr + dg + db;
            if (Math.max(dr, dg, db) > 16) outliers++;
          }
          const pixels = color.length / 4;
          colorDifference = { meanAbsolute: sum / (3 * pixels), outlierShare: outliers / pixels };
        }
        const percentiles = (xs) => {
          const sorted = [...xs].sort((a, b) => a - b);
          return [0.5, 0.95, 0.99].map((q) => sorted[Math.ceil(q * sorted.length) - 1]);
        };
        const intervalMs = percentiles(result.intervals);
        const key = `${lane} changed=${changed}`;
        medians.set(key, [...(medians.get(key) ?? []), intervalMs[0]]);
        console.log(
          JSON.stringify({
            ...timings,
            run,
            browser: browser.version(),
            mismatchedPixels,
            colorDifference,
            memory,
            submitMs: percentiles(result.submit),
            completeMs: percentiles(result.complete),
            completedFrameIntervalMs: intervalMs,
          }),
        );
        if (mismatchedPixels > result.foreground * 0.05)
          throw Error('Raster silhouettes diverged between renderers');
      } finally {
        await page.close();
      }
    }
  }
  if (runs > 1) {
    const repeatability = [...medians].map(([key, p50]) => {
      const mean = p50.reduce((a, b) => a + b, 0) / p50.length;
      const spread = Math.max(...p50.map((value) => Math.abs(value - mean))) / mean;
      return { key, p50Ms: p50, meanMs: mean, maxDeviation: spread };
    });
    console.log(JSON.stringify({ repeatability }));
    // The reference lane anchors every comparison; an unstable reference voids the run.
    const unstable = repeatability.filter((r) => r.key.startsWith('three ') && r.maxDeviation > 0.1);
    if (unstable.length > 0)
      throw Error(`Reference p50 strayed more than 10%: ${unstable.map((r) => r.key).join(', ')}`);
  }
} finally {
  await browser?.close();
  await server.close();
}
