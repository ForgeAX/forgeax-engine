#!/usr/bin/env node
// Measure the actual Play button path independently from the unpaced geometry harness.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { computePercentiles, startStaticSiteServer } from './lib/alpine-s01-harness.mjs';

const [root, out, thread = 'main'] = process.argv.slice(2);
assert(
  root && out && ['main', 'worker'].includes(thread),
  'Usage: node scripts/bench/alpine-playback.mjs SITE OUTPUT.json [main|worker]',
);

async function sampleTour(page) {
  await page.waitForFunction(() => window.alpine?.ready || window.alpine?.failure, undefined, {
    timeout: 45000,
  });
  return page.evaluate(async () => {
    const app = window.alpine;
    if (app.failure) throw Error(app.failure);
    const settled = await app.s05FullScene.settleCurrentView(16);
    if (!settled.lastStep?.isRefinementComplete) throw Error('Initial view did not settle');
    const label = document.getElementById('frame');
    const prop = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
    const frames = [];
    const refresh = [];
    const begin = performance.now();
    // The HUD receives exactly one setter per ready, successful receipt while playing.
    // A MutationObserver can merge multiple completions into one notification.
    Object.defineProperty(label, 'textContent', {
      configurable: true,
      get: prop.get,
      set(id) {
        frames.push([Number(id), performance.now() - begin]);
        prop.set.call(this, id);
      },
    });
    let raf;
    function tick(now) {
      refresh.push([now - begin, frames.length]);
      raf = requestAnimationFrame(tick);
    }
    try {
      raf = requestAnimationFrame(tick);
      app.play(true);
      await new Promise((done) => setTimeout(done, 40000));
    } finally {
      app.play(false);
      cancelAnimationFrame(raf);
      delete label.textContent;
    }
    const elapsedMs = performance.now() - begin;
    const s = await app.summaryAsync();
    return {
      elapsedMs,
      frames,
      refresh,
      build: s.buildId,
      thread: s.executionThread,
      backend: s.backend,
      size: [s.width, s.height],
      streaming: s.streaming,
      preset: s.settings.effectiveQualityPreset,
      px: s.settings.px,
      temporal: s.temporal?.mode,
      ssr: s.ssr?.status,
      active: s.clusterLod?.active,
      failure: app.failure,
      errors: s.errors,
      hidden: document.hidden,
    };
  });
}

function summarize(data) {
  const { frames, refresh, elapsedMs } = data;
  const intervals = frames.slice(1).map(([, t], i) => t - frames[i][1]);
  const withNewCompletion = refresh.slice(1).filter(([, n], i) => n !== refresh[i][1]).length;
  const perSecond = (n) => Number(((1000 * n) / elapsedMs).toFixed(3));
  return {
    completedFps: perSecond(frames.length),
    refreshHz: perSecond(refresh.length),
    // Completion can lag presentation. This sample cannot prove scanout or dropped frames.
    refreshesWithNewCompletionPerSecond: perSecond(withNewCompletion),
    intervalMs: computePercentiles(intervals),
    over25ms: intervals.filter((ms) => ms > 25).length,
    nonConsecutiveIds: frames.slice(1).filter(([id], i) => id !== frames[i][0] + 1).length,
  };
}

async function run(browser, site) {
  const page = await browser.newPage({
    viewport: { width: 1600, height: 900 },
    deviceScaleFactor: 1,
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${site.url}/?t=0&px=1.5&worker=${Number(thread === 'worker')}`, {
    waitUntil: 'domcontentloaded',
  });
  const data = await sampleTour(page);
  const summary = summarize(data);
  const adapter = await page.evaluate(async () => {
    const a = await navigator.gpu.requestAdapter();
    return [a?.info.vendor, a?.info.architecture, a?.info.isFallbackAdapter];
  });
  writeFileSync(
    out,
    JSON.stringify({ browser: browser.version(), adapter, errors, summary, data }),
  );
  assert.deepEqual(errors, []);
  assert.equal(data.hidden, false);
  assert.equal(data.failure, '');
  assert.deepEqual(data.errors, []);
  assert.equal(data.thread, thread);
  assert.deepEqual(data.size, [1600, 900]);
  assert.deepEqual(
    [data.streaming, data.active, data.px, data.temporal, data.ssr],
    [true, true, 1.5, 'taa', 'admitted'],
  );
  assert.notEqual(adapter[2], true);
  assert(data.frames.length > 1 && data.refresh.length > 1);
  assert.equal(summary.nonConsecutiveIds, 0);
  console.log(JSON.stringify(summary));
}

const timeout = setTimeout(() => {
  throw Error('Timed out measuring Alpine Crossing');
}, 150000);
const site = await startStaticSiteServer(root);
try {
  const browser = await chromium.launch({
    channel: 'chrome',
    chromiumSandbox: true,
    headless: false,
  });
  try {
    await run(browser, site);
  } finally {
    await browser.close();
  }
} finally {
  clearTimeout(timeout);
  await site.close();
}
