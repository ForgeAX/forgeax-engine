import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import launch from '../../../scripts/ci/browser-launch.json' with { type: 'json' };
import { checkHairScattering } from './check-hair-scattering.mjs';

const endpoint = process.argv[2] ?? 'http://localhost:5173';
const output = process.argv[3];
if (output) await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  channel: launch.channel,
  args: launch.args,
  chromiumSandbox: true,
});
const captures = new Map();
try {
  console.log('HDR reference', JSON.stringify(await checkHairScattering(browser, endpoint)));
  for (const lighting of ['side', 'back', 'front', 'point', 'orbit']) {
    for (const model of lighting === 'back'
      ? ['hair', 'hair-base', 'hair-no-backlit', 'hair-blond', 'hair-blond-base']
      : ['hair', 'hair-base']) {
      const page = await browser.newPage({
        viewport: { width: 960, height: 720 },
        deviceScaleFactor: 1,
      });
      try {
        const errors = [];
        page.on('console', (m) => {
          if (m.type() === 'error') errors.push(m.text());
        });
        const url = new URL(endpoint);
        url.searchParams.set('shadingModel', model);
        url.searchParams.set('lights', lighting);
        await Promise.race([
          page.waitForEvent('pageerror', { timeout: 0 }).then((e) => {
            throw e;
          }),
          (async () => {
            await page.goto(url.href, { waitUntil: 'commit' });
            await page.waitForFunction((m) => document.body.dataset.shadingModel === m, model, {
              timeout: 180000,
            });
          })(),
        ]);
        assert.deepEqual(errors, []);
        const key = `${model}-${lighting}`;
        const bytes = await page
          .locator('#app')
          .screenshot({ style: 'form[aria-label="Studio controls"] { visibility:hidden }' });
        if (output) await writeFile(resolve(output, `${key}.png`), bytes);
        captures.set(key, PNG.sync.read(bytes));
        console.log(key);
      } finally {
        await page.close();
      }
    }
  }
  const comparisons = ['side', 'back', 'front', 'point', 'orbit'].map((light) => [
    'hair-' + light,
    'hair-base-' + light,
  ]);
  comparisons.push(
    ['hair-back', 'hair-no-backlit-back'],
    ['hair-blond-back', 'hair-blond-base-back'],
  );
  for (const [name, baseline] of comparisons) {
    const hair = captures.get(name);
    const other = captures.get(baseline);
    let changed = 0,
      max = 0;
    for (let i = 0; i < hair.data.length; i += 4) {
      const delta = Math.max(
        ...[0, 1, 2].map((c) => Math.abs(hair.data[i + c] - other.data[i + c])),
      );
      if (delta > 12) changed++;
      max = Math.max(max, delta);
    }
    console.log(name, baseline, { changed, max });
    assert.ok(changed > 3000 && max > 40);
  }
} finally {
  await browser.close();
}
