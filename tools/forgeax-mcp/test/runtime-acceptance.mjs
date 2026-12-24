import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { Context, startNativePlugin } from '@forgeax/engine/plugin';
import { assertNoRuntimeFailure, assertScenePixels } from './app/acceptance.mjs';

const evidence = resolve(process.argv[2] ?? 'artifacts/view-integration/runtime-acceptance');
const source = await build({
  entryPoints: [resolve(import.meta.dirname, '../../../packages/devkit/src/host/startup-source.ts')],
  bundle: true, write: false, format: 'esm', platform: 'node', loader: { '.svg': 'text' },
});
const { hostStartupDocument, hostStartupScript } = await import(
  `data:text/javascript;base64,${Buffer.from(source.outputFiles[0].text).toString('base64')}`
);
// Bootstrap modules also run from data URLs; vector bytes must travel with the code.
const loadingDoc = hostStartupDocument('Logo transport');
assert.match(loadingDoc, /id="forgeax-loading"/, 'the default Host document must carry its loading shell');
assert.match(loadingDoc, /id="forgeax-loading-title">Logo transport</, 'the default Host document must carry its title');
const logo = loadingDoc.match(/id="forgeax-loading-logo" src="data:image\/svg\+xml;base64,([^"]+)"/)?.[1];
assert.ok(logo, 'the default Host document must carry its SVG logo');
assert.equal(Buffer.from(logo, 'base64').toString('utf8'), await readFile(
  resolve(import.meta.dirname, '../../../packages/app/src/forgeax-logo.svg'), 'utf8'));
const context = new Context();
const server = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end('<!doctype html><title>Runtime acceptance Host</title>');
});
let browser;
let phase = 'native-plugin-startup';
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const hostOrigin = `http://127.0.0.1:${server.address().port}`;
  const result = await startNativePlugin(context, {
    name: 'project-root',
    apply(ctx) {
      ctx.plugin({ name: 'gomoku/ui', apply() {
        throw new Error('Call initialize() before using vag-platform-sdk');
      } });
    },
  });
  assert.equal(result.ok, false);
  const failure = JSON.stringify(result.error, (_key, value) =>
    value instanceof Error ? { message: value.message, cause: value.cause } : value);
  browser = await chromium.launch({
    ...(process.env.FORGEAX_BROWSER_EXECUTABLE
      ? { executablePath: process.env.FORGEAX_BROWSER_EXECUTABLE }
      : { channel: process.env.FORGEAX_CHROME_CHANNEL ?? 'chrome' }),
    headless: true, args: ['--disable-gpu'], chromiumSandbox: true,
  });
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  const errors = [], consoleErrors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  // A native Host has an assigned site; about:blank cannot host an isolated
  // srcdoc in Chromium 158 without failing its SiteInstance invariant.
  await page.goto(hostOrigin);
  assert.equal(await page.evaluate(() => globalThis.origin), hostOrigin);
  const document = hostStartupDocument('Runtime acceptance').replace('</body>', `<script>
    ${hostStartupScript(false)};
    const canvas = document.querySelector('#app'); canvas.width = 128; canvas.height = 128;
    canvas.forgeaxFrameProgress = { completed: { frameId: 60, deviceGeneration: 1, presentation: 'ready' } };
    const draw = canvas.getContext('2d');
    draw.fillStyle = '#123456'; draw.fillRect(0, 0, 128, 128);
    draw.fillStyle = '#ffee44'; draw.fillRect(16, 16, 96, 96);
    globalThis.triggerFailure = () => globalThis.__forgeaxStartup.fail(${failure});
    </script></body>`);
  const pendingFrame = page.frameLocator('iframe');
  await assertNoRuntimeFailure(pendingFrame, 'Pending native document', errors, consoleErrors);
  await page.setContent('<iframe sandbox="allow-scripts" style="width:620px;height:460px;border:0"></iframe>');
  await page.locator('iframe').evaluate((element, html) => { element.srcdoc = html; }, document);
  const frameLocator = page.frameLocator('iframe');
  await frameLocator.locator('canvas#app').waitFor({ state: 'attached' });
  const frame = page.frames().find(candidate => candidate.parentFrame() === page.mainFrame());
  assert.ok(frame, 'the sandboxed Engine document must have a Playwright Frame');
  assert.equal(await page.locator('iframe').getAttribute('sandbox'), 'allow-scripts');
  const documentOrigin = await frame.evaluate(() => globalThis.origin);
  assert.equal(documentOrigin, 'null', 'the sandboxed document must retain its opaque origin');
  assert.equal(await frame.evaluate(() => {
    try { void parent.document; return false; } catch { return true; }
  }), true, 'the opaque document must not read its host DOM');
  phase = 'runtime-acceptance';
  await frame.waitForFunction(() => document.querySelector('canvas#app')?.forgeaxFrameProgress?.completed?.frameId >= 60);
  await assertNoRuntimeFailure(frame, 'Healthy native document', errors, consoleErrors);
  const positivePng = await frame.locator('canvas#app').evaluate(canvas => canvas.toDataURL());
  const positive = await assertScenePixels(page, positivePng, 'Positive canvas');
  for (const color of ['#000000', '#ffffff']) {
    const png = await frame.locator('canvas#app').evaluate((canvas, color) => {
      const draw = canvas.getContext('2d'); draw.fillStyle = color;
      draw.fillRect(0, 0, canvas.width, canvas.height); return canvas.toDataURL();
    }, color);
    await assert.rejects(() => assertScenePixels(page, png, color), /flat canvas/);
  }
  await frame.locator('html').evaluate(() => globalThis.triggerFailure());
  assert.equal(await frame.evaluate(() => document.querySelector('canvas#app')?.forgeaxFrameProgress?.completed?.frameId ?? null), 60);
  assert.equal(await frame.locator('html').getAttribute('data-forgeax-frame-completed'), null,
    'the legacy HTML frame attribute must not carry progress');
  assert.deepEqual(errors, []);
  assert.deepEqual(consoleErrors, []);
  await assert.rejects(() => assertNoRuntimeFailure(frame, 'Failed native document', errors, consoleErrors),
    /Call initialize\(\) before using vag-platform-sdk/);
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: resolve(evidence, 'fatal-after-60-frames.png') });
  await frame.locator('#forgeax-fatal').evaluate(node => { node.style.display = 'none'; });
  await assert.rejects(() => assertNoRuntimeFailure(frame, 'Hidden retained failure', errors, consoleErrors),
    /Call initialize\(\) before using vag-platform-sdk/);
  await frame.locator('html').evaluate(() => console.error('RendererOperationError: device-operation-failed'));
  await page.waitForFunction(() => true);
  assert.equal(consoleErrors.length, 1);
  await assert.rejects(() => assertNoRuntimeFailure(frame, 'Console failure', errors, consoleErrors),
    /no browser console errors/);
  const summary = { ok: true, browser: browser.version(), positive, retainedFrameCount: 60, hostOrigin, documentOrigin,
    rejected: ['visible native fatal with empty browser errors', 'hidden retained startup failure', 'black PNG', 'white PNG', 'runtime console error'],
    boundary: 'Actual native child failure in a sandboxed iframe, generated startup DOM and decoded 2D pixels; no GPU qualification' };
  await writeFile(resolve(evidence, 'result.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
} catch (error) {
  await mkdir(evidence, { recursive: true });
  await writeFile(resolve(evidence, 'failure.json'), JSON.stringify({
    ok: false, phase, error: String(error?.stack ?? error).slice(0, 65536),
  }, null, 2));
  throw error;
} finally {
  try {
    await browser?.close();
    await context.fiber.dispose();
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
}
