import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseImage } from '@forgeax/engine-image/parse-image';
import { chromium } from 'playwright';

const [origin, destination] = process.argv.slice(2);
if (!origin || !destination)
  throw new Error('Usage: node verify.mjs <running-preview-url> <output-directory>');
await mkdir(destination, { recursive: true });

function landmarks(image) {
  const { bytes, width, height } = image;
  assert.equal(width, 1000);
  assert.equal(height, 800);
  const pupil = [];
  let highlights = 0;
  let highlightX = 0;
  let highlightY = 0;
  // The fixed camera puts the horizontal pupil chord on y=405 and the
  // corneal catchlight inside this window. White sclera lies outside it.
  for (let x = 260; x < 780; x++) {
    const i = (405 * width + x) * 4;
    if (Math.max(bytes[i], bytes[i + 1], bytes[i + 2]) < 55) pupil.push(x);
    if (x < 330 || x >= 580) continue;
    for (let y = 280; y < 405; y++) {
      const j = (y * width + x) * 4;
      const lo = Math.min(bytes[j], bytes[j + 1], bytes[j + 2]);
      const hi = Math.max(bytes[j], bytes[j + 1], bytes[j + 2]);
      if (lo > 205 && hi - lo < 16) {
        highlights++;
        highlightX += x;
        highlightY += y;
      }
    }
  }
  assert.ok(pupil.length > 100 && highlights > 50, 'Expected a pupil and a distinct catchlight');
  return {
    pupilX: (pupil[0] + pupil.at(-1)) / 2,
    pupilRight: pupil.at(-1),
    highlightX: highlightX / highlights,
    highlightY: highlightY / highlights,
  };
}

const browser = await chromium.launch({
  channel: 'chrome',
  args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
  chromiumSandbox: true,
});
try {
  const page = await browser.newPage({
    viewport: { width: 1000, height: 800 },
    deviceScaleFactor: 1,
  });
  const measurements = {};
  for (const [light, angle] of [
    ['side', 'oblique'],
    ['front', 'front'],
  ]) {
    const view = {};
    for (const model of ['eye-study-base', 'eye-study-zero', 'eye-study']) {
      const url = new URL(origin);
      url.search = new URLSearchParams({ shadingModel: model, lights: light, angle });
      await page.goto(url.href, { waitUntil: 'commit' });
      await page.waitForFunction((name) => document.body.dataset.shadingModel === name, model, {
        timeout: 180000,
      });
      const png = await page.locator('#app').screenshot({ style: 'form{visibility:hidden}' });
      await writeFile(resolve(destination, `${model}-${light}-${angle}.png`), png);
      view[model] = landmarks(parseImage(Uint8Array.from(png), 'image/png').unwrap());
    }
    const full = view['eye-study'];
    const flat = view['eye-study-zero'];
    measurements[angle] = view;
    const drift = Math.hypot(full.highlightX - flat.highlightX, full.highlightY - flat.highlightY);
    assert.ok(drift < 2, `Corneal catchlight moved ${drift.toFixed(2)} px`);
    const displacement = Math.abs(full.pupilX - flat.pupilX);
    assert.ok(
      angle === 'oblique' ? displacement > 10 : displacement < 3,
      `Unexpected ${angle} pupil displacement: ${displacement} px`,
    );
  }
  const url = new URL(origin);
  url.search = new URLSearchParams({ shadingModel: 'eye-study', lights: 'side', angle: 'profile' });
  await page.goto(url.href, { waitUntil: 'commit' });
  const pageStart = await page.evaluate(() => performance.timeOrigin);
  const profile = {};
  for (const [sample, button] of [
    ['eye-study', undefined],
    ['eye-study-base', 'Show Default Lit'],
    ['restored', 'Show Eye'],
  ]) {
    if (button) await page.getByRole('button', { name: button, exact: true }).click();
    await page.waitForFunction(
      (name) => document.body.dataset.shadingModel === name,
      sample === 'restored' ? 'eye-study' : sample,
      { timeout: 180000 },
    );
    const png = await page.locator('#app').screenshot({ style: 'form{visibility:hidden}' });
    await writeFile(resolve(destination, `${sample}-side-profile.png`), png);
    profile[sample] = landmarks(parseImage(Uint8Array.from(png), 'image/png').unwrap());
  }
  assert.equal(
    await page.evaluate(() => performance.timeOrigin),
    pageStart,
    'A/B reloaded the scene',
  );
  const eye = profile['eye-study'];
  const base = profile['eye-study-base'];
  assert.ok(eye.pupilRight - base.pupilRight > 25, 'Expected an observable pupil edge shift');
  assert.ok(Math.hypot(eye.highlightX - base.highlightX, eye.highlightY - base.highlightY) < 2);
  assert.ok(Math.abs(profile.restored.pupilRight - eye.pupilRight) < 2, 'Eye did not restore');
  measurements.profile = profile;
  await writeFile(resolve(destination, 'landmarks.json'), JSON.stringify(measurements, null, 2));
} finally {
  await browser.close();
}
