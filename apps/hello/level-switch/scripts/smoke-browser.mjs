#!/usr/bin/env node
// smoke-browser.mjs -- feat-20260616 M7 / m7w5 (verify round 1 rewrite)
//
// Playwright e2e smoke for apps/hello/level-switch. Spawns a local vite dev
// server, drives headless Chrome with WebGPU, switches level via keys, and
// asserts the WebGPU CANVAS actually rendered -- not just that the DOM HUD
// text updated. This is the gate that catches the verify round-1 black-screen
// regression (B1): the demo previously threw before app.start() yet the HUD
// div still showed state names, so a HUD-text-only gate passed while the
// canvas stayed black.
//
// Pixel readback uses page.screenshot() (compositor-level, correctly captures
// the WebGPU canvas) decoded with a self-contained zlib PNG reader. A 2d
// drawImage(webgpuCanvas) readback does NOT work (returns black) and must not
// be reintroduced.
//
// Load-bearing visual assertions (each gates exit 1):
//   GATE B: tutorial frame is NOT a near-uniform dark frame -> something rendered
//   GATE C: street-a frame is NOT a near-uniform dark frame
//   GATE D: tutorial and street-a frames DIFFER in mean color (orange unlit
//           floor vs blue standard-PBR floor) -> the switch changed the scene,
//           not just the HUD div
//
// ** visualSSOT ** -- the PNGs written to ../screenshots are the human-review
// visual SSOT (charter F2); the decoded stats below are the machine gate.
//
// Exit codes:
//   0 = green (all gates passed)
//   1 = red (regression)

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { inflateSync } from 'node:zlib';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(HERE, '..');
const SCREENSHOT_DIR = resolve(HERE, '..', 'screenshots');

mkdirSync(SCREENSHOT_DIR, { recursive: true });

// --- Minimal PNG decoder (truecolor/truecolor-alpha, 8-bit, no interlace) ---
// Sufficient for playwright screenshots. Returns { width, height, channels,
// stats: { meanR, meanG, meanB, stddevLuma } } over a strided sample.
function decodePngStats(buf) {
  // PNG signature + chunk walk to collect IHDR + IDAT.
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataStart + len + 4; // skip data + CRC
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`unsupported PNG: bitDepth=${bitDepth} colorType=${colorType}`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  // Undo PNG row filters (each row prefixed by 1 filter-type byte).
  const out = Buffer.alloc(height * stride);
  let rawPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rawPos++];
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const r = raw[rawPos++];
      const a = x >= channels ? out[rowStart + x - channels] : 0;
      const b = y > 0 ? out[prevStart + x] : 0;
      const c = x >= channels && y > 0 ? out[prevStart + x - channels] : 0;
      let v;
      switch (filter) {
        case 0: v = r; break;
        case 1: v = r + a; break;
        case 2: v = r + b; break;
        case 3: v = r + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          v = r + pred;
          break;
        }
        default: throw new Error(`bad PNG filter ${filter}`);
      }
      out[rowStart + x] = v & 0xff;
    }
  }
  // Strided color + luma stats.
  let n = 0, rAcc = 0, gAcc = 0, bAcc = 0, sum = 0, sumSq = 0;
  const sampleStep = channels * 53; // prime-ish stride
  for (let i = 0; i + channels <= out.length; i += sampleStep) {
    const rr = out[i], gg = out[i + 1], bb = out[i + 2];
    const luma = 0.299 * rr + 0.587 * gg + 0.114 * bb;
    rAcc += rr; gAcc += gg; bAcc += bb; sum += luma; sumSq += luma * luma; n++;
  }
  const mean = sum / n;
  const variance = sumSq / n - mean * mean;
  return {
    width, height, channels,
    stats: {
      meanR: rAcc / n, meanG: gAcc / n, meanB: bAcc / n,
      meanLuma: mean, stddevLuma: Math.sqrt(Math.max(0, variance)),
    },
  };
}

const server = await createServer({
  root: APP_ROOT,
  configFile: resolve(APP_ROOT, 'vite.config.ts'),
  server: { host: '127.0.0.1', port: 0 },
});
let browser;
try {
  await server.listen();
  const portUrl = server.resolvedUrls?.local[0];
  if (!portUrl) throw new Error('Vite did not publish its local server URL');
  console.log(`[smoke-browser] using ${portUrl}`);
  browser = await chromium.launch({
    headless: true,
    channel: 'chrome',
    args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
    chromiumSandbox: true,
  });
  const ctx = await browser.newContext({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  // Fatal page errors (uncaught throws) fail the gate; benign sub-resource 404s
  // (e.g. favicon) do NOT -- they also appear on known-good demos like hello/cube.
  const pageErrors = [];
  page.on('pageerror', (error) => {
    console.error(error);
    pageErrors.push(error.message);
  });
  page.on('console', (message) => {
    if (message.type() === 'error') console.error(`[browser] ${message.text()}`);
  });

  function fail(msg) {
    console.error(`[smoke-browser] RED - ${msg}`);
    throw new Error(`SMOKE_FAIL: ${msg}`);
  }

  async function shootAndDecode(name) {
    const path = resolve(SCREENSHOT_DIR, `${name}.png`);
    const png = await page.screenshot({ path });
    const decoded = decodePngStats(png);
    console.log(`[smoke-browser] ${name}: ${decoded.width}x${decoded.height} ` +
      `meanRGB=(${decoded.stats.meanR.toFixed(1)},${decoded.stats.meanG.toFixed(1)},${decoded.stats.meanB.toFixed(1)}) ` +
      `luma=${decoded.stats.meanLuma.toFixed(1)} stddev=${decoded.stats.stddevLuma.toFixed(1)}`);
    return decoded.stats;
  }

  await page.goto(portUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#level-switch-hud', { timeout: 30000 });

  // --- tutorial ---
  await page.keyboard.press('1');
  await page.waitForFunction(() => document.getElementById('level-switch-hud')?.textContent?.includes('tutorial'));
  let hud = await page.evaluate(() => document.getElementById('level-switch-hud')?.innerText ?? '');
  console.log(`[smoke-browser] after key '1': ${hud}`);
  if (!hud.includes('tutorial')) fail(`HUD expected 'tutorial', got: ${hud}`);
  const tutorialStats = await shootAndDecode('tutorial');

  // --- street-a ---
  await page.keyboard.press('2');
  await page.waitForFunction(() => document.getElementById('level-switch-hud')?.textContent?.includes('street-a'));
  hud = await page.evaluate(() => document.getElementById('level-switch-hud')?.innerText ?? '');
  console.log(`[smoke-browser] after key '2': ${hud}`);
  if (!hud.includes('street-a')) fail(`HUD expected 'street-a', got: ${hud}`);
  const streetStats = await shootAndDecode('street-a');

  // --- main-menu ---
  await page.keyboard.press('3');
  await page.waitForFunction(() => document.getElementById('level-switch-hud')?.textContent?.includes('main-menu'));
  hud = await page.evaluate(() => document.getElementById('level-switch-hud')?.innerText ?? '');
  console.log(`[smoke-browser] after key '3': ${hud}`);
  if (!hud.includes('main-menu')) fail(`HUD expected 'main-menu', got: ${hud}`);

  const MIN_STDDEV = 6.0;
  const MIN_LUMA = 8.0;

  // An unrelated key keeps the current selection. Switching back activates the retained Level.
  await page.keyboard.press('9');
  if (!(await page.locator('#level-switch-hud').innerText()).includes('main-menu')) fail('Unexpected selection');
  await page.keyboard.press('1');
  await page.waitForFunction(() => document.getElementById('level-switch-hud')?.textContent?.includes('tutorial'));
  const restored = await shootAndDecode('tutorial-restored');
  if (Math.abs(restored.meanLuma - tutorialStats.meanLuma) > 4) fail('Restored tutorial pixels differ');

  // Fatal page errors only.
  if (pageErrors.length > 0) {
    pageErrors.forEach((e) => console.error(`  ${e}`));
    fail(`${pageErrors.length} uncaught page error(s)`);
  }

  // GATE B/C: each level frame must have rendered geometry (the floor plane fills
  // roughly the top half of the frame). A black/empty frame is near-uniform with
  // near-zero luma. The orange/blue floor gives clear luma + spatial variance.
  for (const [name, st] of [['tutorial', tutorialStats], ['street-a', streetStats]]) {
    if (st.stddevLuma < MIN_STDDEV && st.meanLuma < MIN_LUMA) {
      fail(
        `${name} frame is near-uniform dark (stddev=${st.stddevLuma.toFixed(2)}, ` +
          `luma=${st.meanLuma.toFixed(2)}) -- nothing rendered (B1 black-screen regression).`,
      );
    }
  }

  // GATE D: tutorial vs street-a frames must differ (orange unlit vs blue PBR
  // floor). Identical mean color means the scene swap changed nothing on screen.
  const dR = Math.abs(tutorialStats.meanR - streetStats.meanR);
  const dG = Math.abs(tutorialStats.meanG - streetStats.meanG);
  const dB = Math.abs(tutorialStats.meanB - streetStats.meanB);
  const colorDelta = dR + dG + dB;
  console.log(`[smoke-browser] tutorial-vs-street-a mean color delta = ${colorDelta.toFixed(2)} (R${dR.toFixed(1)} G${dG.toFixed(1)} B${dB.toFixed(1)})`);
  const MIN_COLOR_DELTA = 20.0;
  if (colorDelta < MIN_COLOR_DELTA) {
    fail(
      `tutorial and street-a frames are too similar (colorDelta=${colorDelta.toFixed(2)} < ${MIN_COLOR_DELTA}) -- ` +
        `the state switch did not change the rendered scene (only the HUD).`,
    );
  }

  // Record machine-readable stats next to the PNGs for the verify visual gate.
  writeFileSync(
    resolve(SCREENSHOT_DIR, 'stats.json'),
    JSON.stringify(
      {
        tutorial: tutorialStats,
        streetA: streetStats,
      restored,
        colorDelta,
      },
      null,
      2,
    ),
  );

  console.log('\n[smoke-browser] GREEN - canvas rendered per level + frames differ across switch.');
  console.log(`  GATE B/C: tutorial luma=${tutorialStats.meanLuma.toFixed(1)} stddev=${tutorialStats.stddevLuma.toFixed(1)}; street-a luma=${streetStats.meanLuma.toFixed(1)} stddev=${streetStats.stddevLuma.toFixed(1)}`);
  console.log(`  GATE D: cross-switch color delta=${colorDelta.toFixed(2)}`);
  console.log(`  visualSSOT: ${SCREENSHOT_DIR}/tutorial.png, ${SCREENSHOT_DIR}/street-a.png`);

} finally {
  await browser?.close();
  await server.close();
}
