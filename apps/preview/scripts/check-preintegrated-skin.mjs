import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const endpoint = process.argv[2] ?? 'http://localhost:5173';
const output = process.argv[3];
if (output) await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
  chromiumSandbox: true,
});

function compare(baseline, skin, zero) {
  assert.deepEqual([skin.width, skin.height], [baseline.width, baseline.height]);
  assert.deepEqual(zero.data, baseline.data, 'Zero scatter must reproduce Default Lit');
  let warmPixels = 0;
  let peakRed = 0;
  for (let i = 0; i < baseline.data.length; i += 4) {
    const red = skin.data[i] - baseline.data[i];
    const green = skin.data[i + 1] - baseline.data[i + 1];
    peakRed = Math.max(red, peakRed);
    if (red >= 8 && red > green + 4) warmPixels++;
  }
  assert(warmPixels > 5000, 'Missing colored light at the terminator');
  assert(peakRed < 90, 'Excessively bright scattered light');
  return { warmPixels, peakRed };
}

async function capture(page, models, prefix) {
  const images = new Map();
  for (const model of models) {
    const value = `head-${model}`;
    if (model !== models[0]) await page.getByLabel('Head shading model').selectOption(value);
    await page.waitForFunction((name) => document.body.dataset.shadingModel === name || document.body.dataset.scanError, value, {timeout: 120000});
    assert.equal(await page.locator('body').getAttribute('data-scan-error'), null);
    const bytes = await page.locator('canvas').first().screenshot({style: 'nav { visibility:hidden }'});
    if (output) await writeFile(join(output, `${prefix}-${model}.png`), bytes);
    images.set(model, PNG.sync.read(bytes));
  }
  return images;
}

async function compareShadowBand(page) {
  const captures = [];
  for (const blocker of ['off', 'on']) {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      shadingModel: 'head-preintegrated', distance: 'portrait', lights: 'shadow-band', blocker,
    });
    await page.goto(url.href, { waitUntil: 'commit' });
    captures.push(await capture(page, ['preintegrated', 'profile'], `band-${blocker}`));
  }
  const [clear, shadow] = captures;
  const pre = clear.get('preintegrated');
  let count = 0;
  let redLoss = 0;
  let profileRedLoss = 0;
  for (let y = 210; y < 310; y++) {
    for (let x = 330; x < 430; x++) {
      const i = 4 * (y * pre.width + x);
      const loss = pre.data[i] - shadow.get('preintegrated').data[i];
      if (loss <= 65) continue;
      count++;
      redLoss += loss;
      profileRedLoss += clear.get('profile').data[i] - shadow.get('profile').data[i];
    }
  }
  assert(count > 500, 'The flag must cast a visible shadow across the forehead');
  assert((redLoss - profileRedLoss) / count > 15, 'Profile must retain more red inside the narrow shadow');
  console.log('Forehead shadow', {
    pixels: count,
    preintegratedRedLoss: redLoss / count,
    profileRedLoss: profileRedLoss / count,
  });
}

try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  for (const [layout, light] of [
    ['compact', 'side'], ['compact', 'rim'], ['forward', 'side'], ['full', 'side'],
  ]) {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      shadingModel: 'head-off', distance: 'portrait', lights: light,
      path: layout === 'forward' ? 'forward' : 'deferred', gbuffer: layout,
    }).toString();
    await page.goto(url.href, { waitUntil: 'commit' });
    const models = ['off', 'preintegrated', 'zero'];
    if (layout !== 'forward') models.push('profile');
    const images = await capture(page, models, `${layout}-${light}`);
    const baseline = images.get('off');
    const result = compare(baseline, images.get('preintegrated'), images.get('zero'));
    if (images.has('profile')) assert(!baseline.data.equals(images.get('profile').data));
    assert.deepEqual(errors, []);
    console.log(layout, light, result);
  }
  await compareShadowBand(page);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
