import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createBrowserCapture } from '@forgeax/engine/devkit';
import { parseImage } from '@forgeax/engine/image/parse-image';

const root = resolve(import.meta.dirname, '..');
const output = resolve(root, 'artifacts/browser-smoke');
const backend = process.env.FORGEAX_BROWSER_BACKEND ?? 'auto';
assert.ok(['auto', 'hardware', 'software'].includes(backend));
await mkdir(output, { recursive: true });
const browser = createBrowserCapture(root);
const evidence = { backendRequested: backend, captures: [], failedResponses: [] };
let activeSession;
const diagnostics = [];
try {
  const session = await browser.open({ backend, width: 1280, height: 720, outputDir: output });
  activeSession = session;
  const page = session.page;
  page.on('response', (response) => {
    if (response.status() < 400) return;
    diagnostics.push(response.text().then((body) => {
      evidence.failedResponses.push({ url: response.url(), status: response.status(), body: body.slice(0, 16000) });
    }).catch((error) => { evidence.failedResponses.push({ url: response.url(), error: String(error) }); }));
  });
  const frames = async (count) => {
    const start = await page.evaluate(
      () => document.querySelector('canvas')?.forgeaxFrameProgress?.submitted?.frameId ?? 0,
    );
    await page.waitForFunction(
      (end) => (document.querySelector('canvas')?.forgeaxFrameProgress?.submitted?.frameId ?? 0) >= end,
      start + count,
      { timeout: 90_000 },
    );
    const end = await page.evaluate(
      () => document.querySelector('canvas')?.forgeaxFrameProgress?.submitted?.frameId ?? 0,
    );
    return { start, end };
  };
  const capture = async (name) => {
    const file = resolve(output, `${name}.png`);
    evidence.captures.push(await session.capture(undefined, { output: file }));
    return parseImage(await readFile(file), 'image/png', { mipmap: false }).unwrap();
  };
  evidence.warmup = await frames(120);
  await capture('after-warmup');
  evidence.sustained = await frames(60);
  await capture('after-60-frames');
  evidence.run = session.report();
  assert.equal(evidence.run.pageErrors.length, 0);
  assert.equal(evidence.run.consoleErrors.length, 0);
  evidence.ok = true;
} catch (error) {
  evidence.ok = false;
  evidence.error = String(error);
  process.exitCode = 1;
} finally {
  if (activeSession) evidence.run = activeSession.report();
  await browser.close();
  await Promise.allSettled(diagnostics);
  evidence.closedAt = new Date().toISOString();
  evidence.boundary = 'Project browser smoke, not visual acceptance.';
  await writeFile(resolve(output, 'result.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: evidence.ok, output, error: evidence.error }));
}
