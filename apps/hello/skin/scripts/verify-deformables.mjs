// Browser verifier for the deformables showcase: pixel and state evidence that the cape follows
// its character, the flag flies in wind, the jelly yields under the ball, and the physics debug
// overlay draws rigid and deformable state.
// usage: verify-deformables.mjs URL OUTPUT_DIR [webgpu|webgl2]
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { untilFrame, verifierLaunchOptions } from './verify-launch.mjs';
import { PNG } from 'pngjs';

const [url, output, backend = 'webgpu'] = process.argv.slice(2);
assert.ok(url && output && ['webgl2', 'webgpu'].includes(backend));
await mkdir(output, { recursive: true });

const COLOURS = {
  // Hue ratios, not brightness: a sheet turned from the sun is still the same cloth.
  flag: (r, g, b) => r > 40 && r > g * 2 && r > b * 2,
  cape: (r, g, b) => b > 40 && b > r * 1.6 && b > g * 1.3,
  jelly: (r, g, b) => g > r + 20 && g > b + 12,
  ball: (r, g, b) => r > 120 && g > 90 && b < r - 70 && Math.abs(r - g) < 80,
};

/** Pixel count, bounding box and centroid of each subject colour. */
function measure(bytes) {
  const { width, height, data } = PNG.sync.read(bytes);
  const out = {};
  for (const name of Object.keys(COLOURS))
    out[name] = { pixels: 0, left: width, right: -1, top: height, bottom: -1, cx: 0, cy: 0 };
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      for (const [name, test] of Object.entries(COLOURS)) {
        if (!test(data[i], data[i + 1], data[i + 2])) continue;
        const m = out[name];
        m.pixels++;
        m.cx += x;
        m.cy += y;
        if (x < m.left) m.left = x;
        if (x > m.right) m.right = x;
        if (y < m.top) m.top = y;
        if (y > m.bottom) m.bottom = y;
      }
    }
  for (const m of Object.values(out)) {
    m.cx = m.pixels ? Math.round(m.cx / m.pixels) : -1;
    m.cy = m.pixels ? Math.round(m.cy / m.pixels) : -1;
  }
  return out;
}

/** Number of pixels that differ by more than `threshold` in any channel inside a box. */
function differing(a, b, box, threshold = 24) {
  const first = PNG.sync.read(a);
  const second = PNG.sync.read(b);
  let count = 0;
  for (let y = Math.max(0, box.top); y <= Math.min(first.height - 1, box.bottom); y++)
    for (let x = Math.max(0, box.left); x <= Math.min(first.width - 1, box.right); x++) {
      const i = 4 * (y * first.width + x);
      if (
        Math.abs(first.data[i] - second.data[i]) > threshold ||
        Math.abs(first.data[i + 1] - second.data[i + 1]) > threshold ||
        Math.abs(first.data[i + 2] - second.data[i + 2]) > threshold
      )
        count++;
    }
  return count;
}
const grow = (m, by) => ({
  left: m.left - by,
  right: m.right + by,
  top: m.top - by,
  bottom: m.bottom + by,
});

const browser = await chromium.launch(verifierLaunchOptions());
const result = {};
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  // Printed as they happen: a page that never starts leaves no other trace of why.
  const report = (text) => {
    errors.push(text);
    console.error(`[deformables] page: ${text}`);
  };
  page.on('pageerror', (error) => report(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') report(message.text());
  });
  if (backend === 'webgl2')
    await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined }));
  const isCi = process.env.CI === 'true';
  await page.goto(url + '?inspect&calm');
  // The page publishes its inspection only once the scene is loaded, so allow the cook its time.
  await untilFrame(page, 'showcase', isCi ? 10 : 60, 'start', 180000);
  const canvas = page.locator('canvas');
  const frames = async (count) => {
    const from = await page.evaluate(() => window.showcase.completed());
    await untilFrame(page, 'showcase', from + count, `${count} frames`);
  };
  // Advance simulation deterministically at 60 Hz without burning hundreds of redundant software-GPU
  // renders, then draw real GPU frames to verify the deformed vertex stream and pixels.
  const sim = async (ticks, label = `${ticks} ticks`, renderFrames = 2) => {
    const t0 = Date.now();
    await page.evaluate((n) => window.showcase.advance(n), ticks);
    console.log(`[sim] ${label}: ${ticks} ticks in ${((Date.now() - t0) / 1000).toFixed(2)} s`);
    if (renderFrames > 0) await frames(renderFrames);
  };
  const shot = async (name) => {
    const bytes = await page.screenshot({ clip: await canvas.boundingBox() });
    await writeFile(join(output, name + '.png'), bytes);
    return bytes;
  };
  const state = () => page.evaluate(() => window.showcase.state());
  result.backend = backend;

  // 1. All three deformables are simulated with engine defaults and drawn from their poses.
  await sim(120, 'settle', 2);
  const begun = await state();
  assert.deepEqual(
    begun.status,
    { cape: { state: 'simulating' }, flag: { state: 'simulating' }, jelly: { state: 'simulating' } },
    JSON.stringify(begun),
  );
  assert.deepEqual(begun.errors, []);
  const drawn = await page.evaluate(() => window.showcase.deformation());
  assert.equal(drawn?.posed, 3, 'three deformables are drawn from control poses: ' + JSON.stringify(drawn));
  assert.deepEqual(drawn.rejected, []);

  // 2. Flag: hangs in the still air it started in, streams downwind in the breeze.
  await page.evaluate(() => {
    window.showcase.gait('stop');
    window.showcase.wind(false);
  });
  await sim(360, 'flag-calm', 2);
  const calm = measure(await shot('flag-calm'));
  await page.evaluate(() => window.showcase.wind(true));
  await sim(300, 'flag-wind', 2);
  const windy = measure(await shot('flag-wind'));
  result.flag = { calm: calm.flag, windy: windy.flag };
  assert.ok(calm.flag.pixels > 800 && windy.flag.pixels > 800, 'flag visible: ' + JSON.stringify(result.flag));
  assert.ok(
    // A flapping flag's far edge moves from frame to frame; its lift off the hang is steady.
    calm.flag.bottom - windy.flag.bottom >= 30 && calm.flag.cy - windy.flag.cy >= 20,
    'wind lifts the flag at least 30 px off where it hangs: ' + JSON.stringify(result.flag),
  );
  // Recorded, not asserted: shear stiffness holds a flag partly up once wind has spread it.
  if (!isCi) {
    await page.evaluate(() => window.showcase.wind(false));
    await sim(360, 'flag-after-wind', 2);
    result.flag.afterWind = measure(await shot('flag-after-wind')).flag;
    await page.evaluate(() => window.showcase.wind(true));
  }

  // 3. Cape: stays on the character through a walk, a dash and a stop, never inside the body.
  await page.evaluate(() => {
    window.showcase.resetMeasures();
    window.showcase.gait('walk');
  });
  const cape = { samples: [] };
  for (let i = 0; i < 5; i++) {
    await sim(45, `cape-walk-${i}`, 2);
    const m = measure(await shot('cape-walk-' + i));
    cape.samples.push({ cape: m.cape, character: (await state()).character });
  }
  // The cape hangs on the character's back, so the body hides it for part of the circle.
  const seen = cape.samples.filter((s) => s.cape.pixels > 300);
  assert.ok(seen.length >= 2, 'cape visible while walking: ' + JSON.stringify(cape.samples.map((s) => s.cape.pixels)));
  const xs = seen.map((s) => s.cape.cx);
  assert.ok(Math.max(...xs) - Math.min(...xs) >= 60, 'the cape travels with the character: ' + xs);
  await page.evaluate(() => window.showcase.gait('dash'));
  await sim(45, 'cape-dash', 2);
  await shot('cape-dash');
  await page.evaluate(() => window.showcase.gait('stop'));
  await sim(150, 'cape-stop', 2);
  const stopped = measure(await shot('cape-stop'));
  const worn = await state();
  cape.inside = worn.capeInside;
  cape.farthest = worn.capeFarthest;
  result.cape = cape;
  cape.stoppedPixels = stopped.cape.pixels;
  assert.equal(worn.capeInside, 0, 'no cape node inside the body on any frame of walk, dash and stop');
  assert.ok(worn.capeFarthest < 2, 'the cape stayed attached: ' + worn.capeFarthest);

  // 4. Jelly: the dropped ball lands on it and the block yields. Where the ball ends up is
  // recorded only: it may stay on top or bounce off and roll away.
  const settled = await state();
  const before = measure(await shot('jelly-before'));
  await page.evaluate(() => window.showcase.dropBall());
  let impact;
  for (let i = 0; i < 60 && !impact; i++) {
    await page.evaluate(() => window.showcase.advance(2));
    const now = await state();
    if (now.ball[1] < 3.2 - 1.4) impact = now;
  }
  assert.ok(impact, 'the ball reaches the jelly');
  await sim(4, 'jelly-impact', 2);
  const squashed = measure(await shot('jelly-impact'));
  await sim(600, 'jelly-rest', 2);
  const after = await state();
  const rested = measure(await shot('jelly-after'));
  result.jelly = {
    topBefore: settled.jellyLowest,
    lowestTop: after.jellyLowest,
    ballRest: after.ball,
    before: before.jelly,
    squashed: squashed.jelly,
    ball: { before: before.ball, impact: squashed.ball, after: rested.ball },
  };
  assert.ok(before.jelly.pixels > 3000 && squashed.ball.pixels > 100, JSON.stringify(result.jelly));
  assert.ok(
    after.jellyLowest < settled.jellyLowest - 0.01,
    'the middle of the block top dipped at least 1 cm under the ball: ' +
      JSON.stringify([settled.jellyLowest, after.jellyLowest]),
  );
  const restDiff = differing(
    await shot('jelly-after-2'),
    await shot('jelly-after-3'),
    grow(before.jelly, 8),
  );
  assert.ok(restDiff < 400, `the jelly comes to rest (diff=${restDiff})`);

  // 5. Debug draw: one switch overlays rigid colliders and deformables, and removes them again.
  // Bring the ball back into view and stop the world with it in mid-air.
  await page.evaluate(() => window.showcase.dropBall());
  for (let i = 0; i < 60 && (await state()).ball[1] > 2.4; i++)
    await page.evaluate(() => window.showcase.advance(1));
  await page.evaluate(() => window.showcase.pause(true));
  const debugFrames = isCi ? 3 : 20;
  await frames(debugFrames);
  const plain = await shot('debug-off');
  const plainAgain = await shot('debug-off-again');
  const subjects = measure(plain);
  await page.evaluate(() => window.showcase.debug(true));
  // The overlay is published by the next physics sync; a paused world still syncs.
  await frames(debugFrames);
  const overlay = await shot('debug-on');
  const overlayState = await state();
  await page.evaluate(() => window.showcase.debug(false));
  await frames(debugFrames);
  const removed = await shot('debug-removed');
  const whole = { left: 0, right: 1279, top: 0, bottom: 719 };
  result.debug = {
    floats: overlayState.debugFloats,
    noise: differing(plain, plainAgain, whole),
    overlay: differing(plain, overlay, whole),
    removed: differing(plain, removed, whole),
    onFlag: differing(plain, overlay, grow(subjects.flag, 6)),
    onCape: differing(plain, overlay, grow(subjects.cape, 6)),
    onJelly: differing(plain, overlay, grow(subjects.jelly, 6)),
    onBall: differing(plain, overlay, grow(subjects.ball, 6)),
  };
  const d = result.debug;
  assert.ok(d.floats > 0 && d.floats % 14 === 0, 'the physics layer holds whole lines: ' + d.floats);
  assert.ok(d.overlay > d.noise + 1500, 'the overlay is visible: ' + JSON.stringify(d));
  for (const key of ['onFlag', 'onCape', 'onJelly', 'onBall'])
    assert.ok(d[key] > 60, key + ': debug lines drawn over this subject: ' + JSON.stringify(d));
  assert.ok(d.removed <= d.noise + 200, 'switching it off removes every line: ' + JSON.stringify(d));

  assert.deepEqual((await state()).errors, []);
  assert.deepEqual(errors, []);
  await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} catch (error) {
  // Keep what was measured before the failing check.
  await writeFile(join(output, 'result-partial.json'), JSON.stringify(result, null, 2));
  throw error;
} finally {
  await browser.close();
}
