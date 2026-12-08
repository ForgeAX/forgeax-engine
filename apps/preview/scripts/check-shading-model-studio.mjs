import assert from 'node:assert/strict';
import { checkThinSheetHdr } from './check-thin-sheet-hdr.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import launch from '../../../scripts/ci/browser-launch.json' with { type: 'json' };

// Run against the local procedural studio. Optional output is captured display pixels.
const endpoint = process.argv[2] ?? 'http://127.0.0.1:5173';
const directory = process.argv[3];
if (directory) await mkdir(directory, { recursive: true });
const browser = await chromium.launch({
  channel: launch.channel,
  args: launch.args,
  headless: true,
  chromiumSandbox: true,
});
const pictures = new Map();
const original = [
  ['unlit', 'on'],
  ['unlit', 'off'],
  ['default-lit', 'off'],
  ['default-lit', 'on'],
  ['clear-coat', 'on'],
  ['clear-coat-zero', 'on'],
  ['striped-coat', 'on'],
];
const specimens = [
  ['leaf-base', 'back'],
  ['two-sided-foliage', 'back'],
  ['leaf-base', 'front'],
  ['two-sided-foliage', 'front'],
  ['two-sided-foliage', 'back', 'reverse'],
  ['cloth-base', 'left'],
  ['cloth', 'left'],
  ['cloth-zero', 'left'],
  ['cloth-black', 'left'],
  ['physical-sheen', 'left'],
  ['physical-sheen-black', 'left'],
  ['cloth-half', 'left'],
  ['cloth-base', 'right'],
  ['cloth', 'right'],
  ['cloth', 'off'],
  ['cloth-base', 'off'],
];
const solids = ['wax', 'jade'].flatMap((model) =>
  ['back', 'front', 'off'].flatMap((light) => [[model, light], [model + '-base', light]]),
);
const cabinet = ['open', 'alpha', 'volume', 'thin'].map((name) => ['glass-' + name, 'on']);
cabinet.push(['glass-thin', 'off'], ['glass-thin', 'angle'], ['glass-thin', 'reverse']);
const glassOnly = process.argv.includes('--glass');
const solidsOnly = process.argv.includes('--subsurface');
const specimensOnly = process.argv.includes('--specimens');
try {
  for (const [model, lights, side] of glassOnly ? cabinet : solidsOnly ? solids : specimensOnly ? specimens : [...original, ...specimens, ...solids, ...cabinet]) {
    const page = await browser.newPage({
      viewport: { width: 960, height: 540 },
      deviceScaleFactor: 1,
    });
    try {
      const url = new URL(endpoint);
      url.searchParams.set('shadingModel', model);
      url.searchParams.set('lights', lights);
      if (side) url.searchParams.set('side', side);
      const externalAssets = [];
      const renderErrors = [];
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (/\.(glb|gltf|obj|fbx|hdr|exr|ktx2?|dds|png|jpe?g|webp)$/i.test(path))
          externalAssets.push(path);
      });
      page.on('console', (message) => {
        if (message.type() === 'error') renderErrors.push(message.text());
      });
      const ready = page.waitForEvent('pageerror', { timeout: 0 }).then((error) => {
        throw error;
      });
      await Promise.race([
        ready,
        (async () => {
          await page.goto(url.href, { waitUntil: 'commit' });
          await page.waitForFunction(
            (sample) => document.body.dataset.shadingModel === sample,
            model,
            { timeout: 180000 },
          );
        })(),
      ]);
      const bytes = await page
        .locator('#app')
        .screenshot({ style: 'form[aria-label="Studio controls"] { visibility: hidden }' });
      assert.deepEqual(renderErrors, [], 'every specimen must draw without shader or runtime errors');
      assert.deepEqual(externalAssets, [], 'the studio must generate its own scene assets');
      const name = [model, lights, side].filter(Boolean).join('-');
      pictures.set(name, PNG.sync.read(bytes));
      if (directory) await writeFile(resolve(directory, name + '.png'), bytes);
      console.log(name);
    } finally {
      await page.close();
    }
  }
  if (!specimensOnly && !solidsOnly) await checkThinSheetHdr(browser, endpoint);
} finally {
  await browser.close();
}

// Evaluate the sphere interior only. Black background or a missing draw cannot pass the controls.
function compare(left, right) {
  const a = pictures.get(left),
    b = pictures.get(right);
  let changed = 0,
    max = 0,
    bright = 0,
    total = 0;
  for (let y = 0; y < a.height; y++)
    for (let x = 0; x < a.width; x++) {
      if (Math.hypot(x - a.width / 2, y - a.height / 2) >= a.height * 0.29) continue;
      const i = (y * a.width + x) * 4;
      const diff = Math.max(...[0, 1, 2].map((c) => Math.abs(a.data[i + c] - b.data[i + c])));
      max = Math.max(max, diff);
      if (diff > 12) changed++;
      if (a.data[i] > 40) bright++;
      total++;
    }
  return { max, changed: changed / total, bright: bright / total };
}
function checkPaint() {
  const unlit = compare('unlit-on', 'unlit-off');
  assert.ok(unlit.max <= 1 && unlit.bright > 0.95, JSON.stringify(unlit));
  const lit = compare('default-lit-on', 'default-lit-off');
  assert.ok(lit.changed > 0.8, JSON.stringify(lit));
  const coated = compare('clear-coat-on', 'default-lit-on');
  assert.ok(coated.max > 55 && coated.changed > 0.025, JSON.stringify(coated));
  // Across the pair of cards, sample the white narrow reflection, paint in the gap,
  // and the wider reflection. A general exposure or color shift cannot create this pattern.
  function cardContrast(name) {
    const image = pictures.get(name);
    const green = (x) => image.data[(240 * image.width + x) * 4 + 1];
    return Math.min(green(555), green(579)) - green(560);
  }
  assert.ok(cardContrast('clear-coat-on') > 65);
  assert.ok(cardContrast('default-lit-on') < 25);
  const zero = compare('clear-coat-zero-on', 'default-lit-on');
  assert.ok(zero.max <= 1, JSON.stringify(zero));
  const stripe = compare('striped-coat-on', 'clear-coat-on');
  assert.ok(stripe.max > 60 && stripe.changed > 0.06, JSON.stringify(stripe));
  console.log({ unlit, lit, coated, zero, stripe });
}
function cabinetPatch(key, x, y) {
  const image = pictures.get('glass-' + key);
  const sum = [0, 0, 0];
  for (let row = y - 3; row <= y + 3; row++) {
    for (let col = x - 3; col <= x + 3; col++) {
      const i = 4 * (row * image.width + col);
      for (let c = 0; c < 3; c++) sum[c] += image.data[i + c];
    }
  }
  return sum.map((v) => v / 49);
}
if (!specimensOnly && !solidsOnly) {
  const at = (key) => cabinetPatch(key, 450, 237);
  const thin = at('thin-on');
  const volume = at('volume-on');
  const alpha = at('alpha-on');
  assert.ok(thin[1] > thin[0] + 40 && thin[1] > thin[2] + 40);
  assert.ok(volume[2] > thin[2] + 80 && alpha[0] > thin[0] + 80);
  for (const mode of ['volume-on', 'thin-on', 'alpha-on']) {
    assert.deepEqual(cabinetPatch(mode, 42, 300), cabinetPatch('open-on', 42, 300));
  }
  // The highlight core clips in display RGB. Measure its unsaturated shoulder
  // over an emissive tile; only direct light changes between these captures.
  const linear = (byte) => ((byte / 255 + 0.055) / 1.055) ** 2.4;
  const dark = cabinetPatch('thin-off', 708, 200);
  const lit = cabinetPatch('thin-on', 708, 200);
  const delta = lit.map((v, i) => linear(v) - linear(dark[i]));
  assert.ok(lit.every((v) => v < 250) && Math.min(...delta) > 0.24);
  assert.ok(Math.max(...delta) - Math.min(...delta) < 0.055, JSON.stringify(delta));
  assert.ok(compare('glass-thin-angle', 'glass-thin-on').max > 70);
  // The rear reflection passes through the front sheet. Reversing the doors
  // changes that reflection from teal toward amber at the same overlap pixel.
  const tealFront = cabinetPatch('thin-on', 550, 180);
  const amberFront = cabinetPatch('thin-reverse', 550, 180);
  assert.ok(amberFront[0] > tealFront[0] + 20 && amberFront[2] < tealFront[2] - 20);
  console.log({ cabinet: { thin, volume, alpha, tealFront, amberFront, whiteHighlightDelta: delta } });
}
if (glassOnly) process.exit(0);
if (!specimensOnly) {
  for (const model of ['wax', 'jade']) {
    const back = compare(model + '-back', model + '-base-back');
    const front = compare(model + '-front', model + '-base-front');
    const dark = compare(model + '-off', model + '-base-off');
    assert.ok(back.max > 35 && back.changed > 0.08, JSON.stringify({ model, back }));
    assert.ok(front.max > 6, JSON.stringify({ model, front }));
    assert.ok(dark.max <= 1, JSON.stringify({ model, dark }));
    const gain = (x, y, c) =>
      channelPatch(model + '-back', x, y, c, 4) - channelPatch(model + '-base-back', x, y, c, 4);
    if (model === 'wax') {
      assert.ok(gain(480, 145, 0) > gain(480, 371, 0) + 28, 'transmission should reveal the lamp behind the rim');
      assert.equal(gain(480, 480, 0), 0, 'brass plinth must match');
    } else {
      assert.ok(gain(537, 335, 1) > gain(537, 335, 0) + 18, 'jade must transmit green light under the white key');
      assert.equal(gain(480, 64, 1), 0, 'brass slider must match');
    }
    console.log({ model, back, front, dark });
  }
}
if (solidsOnly) process.exit(0);
if (!specimensOnly) checkPaint();
const leaf = compare('two-sided-foliage-back', 'leaf-base-back');
const reverse = compare('two-sided-foliage-back-reverse', 'leaf-base-back');
const velvet = compare('cloth-left', 'cloth-base-left');
const velvetRight = compare('cloth-right', 'cloth-base-right');
const moved = compare('cloth-left', 'cloth-right');
const dark = compare('cloth-off', 'cloth-base-off');
assert.ok(leaf.changed > 0.2 && leaf.max > 90, JSON.stringify(leaf));
assert.ok(reverse.changed > 0.2 && reverse.max > 90, JSON.stringify(reverse));
assert.ok(
  velvet.changed > 0.12 && velvetRight.changed > 0.12,
  JSON.stringify({ velvet, velvetRight }),
);
assert.ok(moved.changed > 0.4, JSON.stringify(moved));
assert.ok(dark.max <= 1 && dark.bright === 0, JSON.stringify(dark));
console.log({ leaf, reverse, velvet, velvetRight, moved, dark });

// Sample the same features on the fixed 960x540 frame. Compare fiber gains
// against the ordinary material under each lamp direction to isolate the lobe.
function channelPatch(name, x, y, channel, radius) {
  const image = pictures.get(name);
  let sum = 0;
  for (let dy = -radius; dy <= radius; dy++)
    for (let dx = -radius; dx <= radius; dx++) {
      sum += image.data[((y + dy) * image.width + x + dx) * 4 + channel];
    }
  return sum / (2 * radius + 1) ** 2;
}
const blade = channelPatch('two-sided-foliage-back', 492, 269, 1, 1);
const midrib = channelPatch('two-sided-foliage-back', 480, 269, 1, 1);
assert.ok(blade - midrib > 65, JSON.stringify({ blade, midrib }));
function fiberGain(lights, x) {
  return (
    channelPatch('cloth-' + lights, x, 280, 0, 3) -
    channelPatch('cloth-base-' + lights, x, 280, 0, 3)
  );
}
assert.ok(fiberGain('left', 640) - fiberGain('right', 640) > 12);
assert.ok(fiberGain('right', 360) - fiberGain('left', 360) > 12);

// Under the front lamp the wrapped backside term vanishes across the central leaf.
const front = compare('two-sided-foliage-front', 'leaf-base-front');
assert.ok(front.max <= 1, JSON.stringify(front));
const zeroCloth = compare('cloth-zero-left', 'cloth-base-left');
assert.ok(zeroCloth.max <= 1, JSON.stringify(zeroCloth));
const fiberRed = (sample) => channelPatch(sample, 640, 280, 0, 3);
const zeroRed = fiberRed('cloth-zero-left');
const halfRed = fiberRed('cloth-half-left');
const fullRed = fiberRed('cloth-left');
assert.ok(
  halfRed > zeroRed + 3 && fullRed > halfRed + 3,
  JSON.stringify({ zeroRed, halfRed, fullRed }),
);
console.log({ front, zeroCloth, zeroRed, halfRed, fullRed });

// Black physical sheen contributes no fiber light and leaves the substrate intact.
// Full-coverage black Cloth removes the base specular even with the same zero tint.
const blackSheen = compare('physical-sheen-black-left', 'cloth-base-left');
const blackCloth = compare('cloth-black-left', 'cloth-base-left');
const coloredSheen = compare('physical-sheen-left', 'physical-sheen-black-left');
const modelDifference = compare('physical-sheen-left', 'cloth-left');
assert.ok(modelDifference.max > 12, JSON.stringify(modelDifference));
assert.equal(blackSheen.max, 0, JSON.stringify(blackSheen));
assert.ok(
  blackCloth.max > 12 && coloredSheen.max > 12,
  JSON.stringify({ blackCloth, coloredSheen }),
);
console.log({ blackSheen, blackCloth, coloredSheen, modelDifference });
