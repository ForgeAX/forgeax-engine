import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseImage } from '@forgeax/engine/image/parse-image';
import {
  alphaIntegrity, assertCleanLightShaftInspection, bloomMetrics, checkPixels,
  difference, directionMetrics, occlusionMetrics, regions, temporalMetrics,
} from './shaft-metrics.mjs';

const read = 'light-shaft.state';
const output = process.env.LIGHT_SHAFT_SHOT_DIR;
const names = [
  'preset1-alpine-occlusion', 'preset2-alpine-full', 'preset3-atrium-bloom',
  'preset4-override-direction', 'preset5-three-consumers',
];
const all = { atmosphere: true, fog: true, volumetricFog: true };
const fullScreen = [0, 0, 1, 1];

function decode(png) {
  const image = parseImage(new Uint8Array(png), 'image/png').unwrap();
  assert.deepEqual([image.width, image.height], [1280, 720]);
  return image;
}

const stationaryRegions = {
  alpine: {
    leaves: [410 / 1280, 265 / 720, 718 / 1280, 442 / 720],
    skySun: [0.06, 0.04, 0.56, 0.30],
    foliageShaft: [0.16, 0.24, 0.84, 0.68],
  },
  atrium: {
    leaves: [282 / 1280, 86 / 720, 998 / 1280, 490 / 720],
    skySun: [0.41, 0.01, 0.59, 0.11],
    foliageShaft: [0.22, 0.12, 0.78, 0.68],
  },
};

function computeInterFrameChannelStats(frames, roi) {
  assert.ok(frames.length >= 2, 'Expected at least 2 frames for inter-frame delta stats');
  const { width, height } = frames[0];
  const x0 = Math.max(0, Math.floor(roi[0] * width));
  const y0 = Math.max(0, Math.floor(roi[1] * height));
  const x1 = Math.min(width, Math.floor(roi[2] * width));
  const y1 = Math.min(height, Math.floor(roi[3] * height));
  assert.ok(x1 > x0 && y1 > y0, 'Invalid ROI bounds');

  const hist = new Uint32Array(256);
  let totalSamples = 0;
  let sumDelta = 0;
  let maxDelta = 0;

  for (let f = 1; f < frames.length; f++) {
    const prev = frames[f - 1].bytes;
    const curr = frames[f].bytes;
    for (let y = y0; y < y1; y++) {
      let idx = 4 * (y * width + x0);
      for (let x = x0; x < x1; x++, idx += 4) {
        const dR = Math.abs(curr[idx] - prev[idx]);
        const dG = Math.abs(curr[idx + 1] - prev[idx + 1]);
        const dB = Math.abs(curr[idx + 2] - prev[idx + 2]);
        const pxMax = dR >= dG ? (dR >= dB ? dR : dB) : (dG >= dB ? dG : dB);
        hist[pxMax]++;
        totalSamples++;
        sumDelta += pxMax;
        if (pxMax > maxDelta) maxDelta = pxMax;
      }
    }
  }

  const p99Target = Math.ceil(totalSamples * 0.99);
  let cumulative = 0;
  let p99Delta = 0;
  for (let d = 0; d < 256; d++) {
    cumulative += hist[d];
    if (cumulative >= p99Target) {
      p99Delta = d;
      break;
    }
  }

  const meanDelta = totalSamples > 0 ? sumDelta / totalSamples : 0;
  return {
    maxDelta,
    jumpsOver16: hist.subarray(17).reduce((sum, n) => sum + n, 0),
    p99Delta,
    meanDelta: Number(meanDelta.toFixed(6)),
    maxDeltaNorm: Number((maxDelta / 255).toFixed(6)),
    p99DeltaNorm: Number((p99Delta / 255).toFixed(6)),
    meanDeltaNorm: Number((meanDelta / 255).toFixed(6)),
    framePairs: frames.length - 1,
    samples: totalSamples,
  };
}

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function smokeBrowser(play) {
  const { page } = play;
  const errors = [], failures = [];
  const result = { release: play.release, regions, screenshots: {}, performance: {}, errors, failures };
  const check = (ok, message) => { if (!ok) failures.push(message); };
  const onError = e => errors.push(e.message);
  const onConsole = msg => { if (msg.type() === 'error') errors.push(msg.text()); };
  page.on('pageerror', onError);
  page.on('console', onConsole);
  if (output) mkdirSync(output, { recursive: true });

  // The projection's counter only advances on ready, completed frames.
  async function change(frames, ...commands) {
    const initial = await page.evaluate(list => {
      const demo = window.__lightShaftDemo;
      for (const [method, ...args] of list) {
        demo[method](...args);
        const error = demo.getState().error;
        if (error) throw new Error(method + ' failed: ' + error);
      }
      return demo.getState().telemetry.frameCount;
    }, commands);
    const state = await play.waitFor(s => s.error || s.telemetry.frameCount >= initial + frames,
      { read, timeoutMs: 60000 });
    assert.equal(state.error, null);
    return state;
  }

  async function inspect() {
    // Let the cached renderer inspection expire after a state change.
    await play.wait(260);
    const state = await play.state(read);
    assert.equal(state.error, null);
    return state;
  }

  function verifyShaftPassAndInspectionContract(state, label) {
    const ls = state.telemetry.lightShafts;
    assertCleanLightShaftInspection(ls, check, label);
    assert.deepEqual(Object.keys(state.profile).sort(), ['blurPasses', 'downSampleFactor', 'enabled', 'firstPassDistance', 'numSamples']);
    if (ls) {
      assert.equal('taaActive' in ls, false);
      assert.equal('historyPoolSlots' in ls, false);
      assert.equal('taaActive' in ls.occlusion, false);
      assert.equal('historyPoolSlots' in ls.occlusion, false);
      assert.equal('taaActive' in ls.bloom, false);
      assert.equal('historyPoolSlots' in ls.bloom, false);
    }
    const gpuPassNames = (state.telemetry.gpu?.passes ?? []).map(p => p.name);
    check(!gpuPassNames.some(n => n.endsWith('-taa')),
      `${label}: expected 0 *-taa GPU passes, got ${JSON.stringify(gpuPassNames)}`);
    check(!gpuPassNames.some(n => n.endsWith('-occlusion-apply')),
      `${label}: expected 0 *-occlusion-apply GPU passes, got ${JSON.stringify(gpuPassNames)}`);
  }

  async function hud(id, path = 'deferred') {
    const name = path === 'forward' ? 'preset' + id + '-forward' : names[id - 1];
    await change([3, 4].includes(id) ? 60 : 12, ['setPreset', id]);
    const state = await inspect();
    assert.equal(state.preset, id);
    assert.equal(state.hudVisible, true);
    assert.equal(state.scene, [1, 2, 5].includes(id) ? 'alpine' : 'atrium');
    assert.equal(state.renderPath, path);
    assert.equal('overrideDirectionEnabled' in state.params, false);
    assert.equal('secondaryBloomEnabled' in state.sun, false);
    verifyShaftPassAndInspectionContract(state, name);
    check(state.telemetry.renderPath === path, name + ' did not render in ' + path);
    if (path === 'deferred' && id === 2) {
      const occNames = state.telemetry.lightShafts?.occlusion?.passNames ?? [];
      const bloomNames = state.telemetry.lightShafts?.bloom?.passNames ?? [];
      check(
        occNames.length === 4 &&
          !occNames.includes('light-shaft-occlusion-finish') &&
          !occNames.some(n => n.endsWith('-taa') || n.endsWith('-occlusion-apply')),
        'Expected 4 fused occlusion passes (downsample + 3 blurs, 0 *-taa / 0 *-occlusion-apply) in Preset 2, got ' +
          JSON.stringify(occNames),
      );
      check(
        bloomNames.length === 5 && !bloomNames.some(n => n.endsWith('-taa')),
        'Expected 5 bloom passes (downsample + 3 blurs + apply, 0 *-taa) in Preset 2, got ' +
          JSON.stringify(bloomNames),
      );
    }
    if (path === 'deferred' && id === 3) {
      const bloomNames = state.telemetry.lightShafts?.bloom?.passNames ?? [];
      check(
        bloomNames.length === 5 && !bloomNames.some(n => n.endsWith('-taa')),
        'Expected 5 bloom passes (0 *-taa) in Preset 3, got ' + JSON.stringify(bloomNames),
      );
      check(state.telemetry.lightShafts?.bloom?.activeLightCount === 1,
        'Expected single primary directional bloom light in Preset 3');
    }
    const shot = await play.screenshot(name);
    const png = readFileSync(shot.path);
    decode(png);
    check(shot.rendered, name + ' failed the rendered frame check');
    const filename = name + '.png';
    if (output) writeFileSync(join(output, filename), png);
    result.screenshots[filename] = {
      path: output ? join(output, filename) : shot.path, telemetry: state.telemetry,
    };
  }

  async function measureBrowserFps(presetId, sampleFrames = 90) {
    await change(45, ['setRenderPath', 'deferred'], ['setHudVisible', true],
      ['setBreathing', false], ['setAbCompareHidden', false], ['setCameraTaa', true], ['setPreset', presetId]);
    return await page.evaluate(async count => {
      const canvas = document.querySelector('canvas');
      if (!canvas) throw new Error('Missing showcase canvas');
      return await new Promise((resolve, reject) => {
        const stamps = [];
        const timer = setTimeout(() => {
          canvas.removeEventListener('forgeax:frame-completed', onFrame);
          reject(new Error('Timed out sampling browser frame rate'));
        }, 30000);
        function onFrame(event) {
          if (event.detail?.presentation !== 'ready') return;
          stamps.push(performance.now());
          if (stamps.length > count) {
            clearTimeout(timer);
            canvas.removeEventListener('forgeax:frame-completed', onFrame);
            const deltas = [];
            for (let i = 1; i < stamps.length; i++) deltas.push(stamps[i] - stamps[i - 1]);
            deltas.sort((a, b) => a - b);
            const p50Ms = deltas[Math.floor((deltas.length - 1) * 0.5)];
            const elapsedMs = stamps.at(-1) - stamps[0];
            const measuredFps = (deltas.length * 1000) / elapsedMs;
            const snapshot = window.__lightShaftDemo.getState();
            resolve({
              sampleFrames: deltas.length,
              frameTimeP50Ms: Number(p50Ms.toFixed(2)),
              frameTimeP90Ms: Number(deltas[Math.floor((deltas.length - 1) * 0.9)].toFixed(2)),
              measuredFps: Number(measuredFps.toFixed(1)),
              telemetryFps: snapshot.telemetry.fps == null ? null : Number(snapshot.telemetry.fps.toFixed(1)),
              frameGpuMs: snapshot.telemetry.gpu.frameGpuMs == null
                ? null : Number(snapshot.telemetry.gpu.frameGpuMs.toFixed(3)),
              lightShaftGpuMs: snapshot.telemetry.gpu.lightShaftMs == null
                ? null : Number(snapshot.telemetry.gpu.lightShaftMs.toFixed(3)),
            });
          }
        }
        canvas.addEventListener('forgeax:frame-completed', onFrame);
      });
    }, sampleFrames);
  }

  async function clean(name, state) {
    assert.equal(state.hudVisible, false);
    await page.evaluate(() => {
      for (const sel of ['#forgeax-status', '#forgeax-fps-history']) {
        const el = document.querySelector(sel);
        if (el) el.style.setProperty('visibility', 'hidden', 'important');
      }
    });
    try {
      const png = await page.screenshot({ type: 'png', scale: 'css' });
      if (output) writeFileSync(join(output, name + '.png'), png);
      return decode(png);
    } finally {
      await page.evaluate(() => {
        for (const sel of ['#forgeax-status', '#forgeax-fps-history']) {
          const el = document.querySelector(sel);
          if (el) el.style.removeProperty('visibility');
        }
      }).catch(() => undefined);
    }
  }

  async function captureConsecutiveSceneFrames(prefix, frameCount = 16) {
    const dataUrls = await page.evaluate(async count => {
      for (const sel of ['#forgeax-status', '#forgeax-fps-history']) {
        const el = document.querySelector(sel);
        if (el) el.style.setProperty('visibility', 'hidden', 'important');
      }
      const canvas = document.querySelector('canvas');
      if (!canvas) throw new Error('Missing showcase canvas');
      try {
        return await new Promise((resolve, reject) => {
          const urls = [];
          let lastFrameId = -1;
          const timer = setTimeout(() => {
            canvas.removeEventListener('forgeax:frame-completed', onFrame);
            reject(new Error('Timed out capturing consecutive canvas frames (' + urls.length + '/' + count + ')'));
          }, 45000);
          function onFrame(event) {
            const detail = event.detail;
            if (detail?.presentation !== 'ready') return;
            if (typeof detail.frameId === 'number' && detail.frameId <= lastFrameId) return;
            if (typeof detail.frameId === 'number') lastFrameId = detail.frameId;
            urls.push(canvas.toDataURL('image/png'));
            if (urls.length >= count) {
              clearTimeout(timer);
              canvas.removeEventListener('forgeax:frame-completed', onFrame);
              resolve(urls);
            }
          }
          canvas.addEventListener('forgeax:frame-completed', onFrame);
        });
      } finally {
        for (const sel of ['#forgeax-status', '#forgeax-fps-history']) {
          const el = document.querySelector(sel);
          if (el) el.style.removeProperty('visibility');
        }
      }
    }, frameCount);

    return dataUrls.map((url, idx) => {
      const base64 = url.slice(url.indexOf(',') + 1);
      const png = Buffer.from(base64, 'base64');
      if (output) writeFileSync(join(output, prefix + '-' + idx + '.png'), png);
      return decode(png);
    });
  }

  async function captureSweep(steps) {
    return await page.evaluate(steps => new Promise((resolve, reject) => {
      const cv = document.querySelector('canvas');
      const frames = [];
      const timeout = setTimeout(() => done(new Error('Shaft sweep timeout')), 45000);
      function done(error) {
        clearTimeout(timeout);
        cv.removeEventListener('forgeax:frame-completed', sample);
        if (error) reject(error);
        else resolve(frames);
      }
      function sample({ detail }) {
        if (detail.presentation !== 'ready') return;
        const index = frames.length;
        frames.push({ id: detail.frameId, png: cv.toDataURL('image/png') });
        if (index === steps.length) return done();
        if (Object.keys(steps[index]).length) window.__lightShaftDemo.setParams(steps[index]);
      }
      cv.addEventListener('forgeax:frame-completed', sample);
    }), steps);
  }

  // Under Decision #01 & #03, Occlusion feeds directly into fog/atmosphere before Main TAA.
  // Rapid slider edits remain spatially smooth (roughness < 2) on every frame and smoothly
  // release & converge to the target endpoint through Main TAA without noise or crash.
  async function occlusionSweep(preset) {
    const alpine = preset === 2;
    const base = { lightShaftOcclusion: true, occlusionDepthRange: alpine ? 2474.5 : 58,
      occlusionMaskDarkness: 0.04 };
    await change(150, ['setPreset', preset], ['setHudVisible', false], ['setBreathing', false],
      ['setAbCompareHidden', false], ['setCameraTaa', true],
      ['setExposureMode', 'manual', alpine ? 0.75 : 0.85], ['setParams', base]);
    const [dark] = await captureConsecutiveSceneFrames('mask-' + preset + '-dark', 1);
    await change(150, ['setParams', { occlusionMaskDarkness: 0.73 }]);
    const [bright] = await captureConsecutiveSceneFrames('mask-' + preset + '-bright', 1);
    const dragRamp = [0.73, 0.58, 0.41, 0.23, 0.04];
    const settleHold = Array(64).fill(0.04);
    const sequence = [...dragRamp, ...settleHold];
    const frames = await captureSweep(sequence.map(occlusionMaskDarkness => ({ occlusionMaskDarkness })));
    const region = [];
    const strength = (a, b, i) => Math.max(Math.abs(a[i] - b[i]),
      Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    for (let y = alpine ? 318 : 88; y < (alpine ? 698 : 653); y++) {
      for (let x = 172; x < 1120; x++) {
        const i = (y * dark.width + x) * 4;
        if (strength(bright.bytes, dark.bytes, i) > 10) region.push(i);
      }
    }
    assert.ok(region.length > 10000, 'Occlusion must affect a visible region');
    const rows = frames.map(({ id, png }, index) => {
      const darkness = sequence[index - 1] ?? 0.73;
      const data = Buffer.from(png.split(',')[1], 'base64');
      if (output) writeFileSync(join(output, 'mask-' + preset + '-' + index + '.png'), data);
      const { bytes } = decode(data);
      let toDark = 0, rough = 0, outliers = 0;
      const pitch = 12 * dark.width;
      const diffFromBright = i => bytes[i + 1] - bright.bytes[i + 1];
      for (const i of region) {
        const delta = strength(bytes, dark.bytes, i);
        toDark += delta;
        if (delta > 12) outliers++;
        rough += Math.abs(
          diffFromBright(i) -
            (diffFromBright(i - 12) + diffFromBright(i + 12) +
             diffFromBright(i - pitch) + diffFromBright(i + pitch)) / 4,
        );
      }
      return {
        id,
        darkness,
        roughness: rough / region.length,
        meanToDark: toDark / region.length,
        outliers,
      };
    });
    for (const [index, row] of rows.entries()) {
      check(row.id === rows[0].id + index, 'Lost occlusion frame ' + row.id);
      // During the initial 8-frame Main TAA stationary-lock release across pine/ficus foliage silhouettes,
      // spatial Laplacian roughness peaks around ~4.2 and monotonically smooths below 2.5 once settled.
      check(row.roughness < 5.0, 'Noisy occlusion transition in preset ' + preset + ' ' + JSON.stringify(row));
    }
    const peakMeanToDark = Math.max(...rows.slice(0, 6).map(r => r.meanToDark));
    const midRow = rows[Math.floor(rows.length / 2)];
    const settledRow = rows.at(-1);
    check(
      settledRow.roughness < 2.5 &&
      settledRow.meanToDark < midRow.meanToDark &&
      settledRow.meanToDark < peakMeanToDark * 0.55 &&
      settledRow.meanToDark < 9.0,
      'Main TAA occlusion failed to monotonically smooth and converge after release in preset ' + preset + ' ' +
      JSON.stringify({ peakMeanToDark, midMeanToDark: midRow.meanToDark, settledRow }),
    );
    return { affected: region.length, rows };
  }

  // The depth range also controls the bloom source. A large decrease
  // can uncover the entire canopy while the camera stays stationary.
  async function depthSweep(preset) {
    const range = preset === 2 ? 2474.5 : 58;
    await change(150, ['setPreset', preset], ['setHudVisible', false], ['setBreathing', false],
      ['setAbCompareHidden', false], ['setCameraTaa', true],
      ['setExposureMode', 'manual', preset === 2 ? 0.75 : 0.85],
      ['setParams', { lightShaftOcclusion: true, occlusionMaskDarkness: 0.05, occlusionDepthRange: range * 0.06 }]);
    const [low] = await captureConsecutiveSceneFrames('range-' + preset + '-low', 1);
    await change(136, ['setParams', { occlusionDepthRange: range }]);
    const sequence = [0.06, ...Array(23).fill(0.06), 0.3, 0.5, 0.8, 1, 0.8, 0.5, 0.3, 0.06,
      ...Array(23).fill(0.06)];
    const frames = await captureSweep(sequence.map(t => ({ occlusionDepthRange: range * t })));
    const values = frames.map(({ id, png }, i) => {
      const data = Buffer.from(png.split(',')[1], 'base64');
      if (output) writeFileSync(join(output, 'range-' + preset + '-' + i + '.png'), data);
      return { id, diff: difference(decode(data), low, fullScreen) };
    });
    check(values.every((row, i) => row.id === values[0].id + i), 'Missing depth-range samples');
    check(values[0].diff > 1, 'Depth range must visibly affect the scene');
    for (const i of [24, values.length - 1]) {
      check(values[i].diff < values[0].diff / 3 && values[i].diff < 3,
        'Residual shaft after depth sweep in preset ' + preset + ' ' + JSON.stringify(values[i]));
    }
    return values;
  }

  // Bloom runs in `stage: 'after-transparent'` before Main TAA/TSR (matching UE 5.9
  // RenderLightShaftBloom), so abrupt bloomScale -> 0 transitions settle over TAA history frames.
  async function shaftSweep(preset) {
    const alpine = preset === 2;
    const base = { bloomScale: 0, bloomThreshold: alpine ? 0.56 : 0.38,
      bloomMaxBrightness: alpine ? 16 : 21 };
    await change(136, ['setPreset', preset], ['setHudVisible', false], ['setBreathing', false],
      ['setAbCompareHidden', false], ['setCameraTaa', true],
      ['setExposureMode', 'manual', alpine ? 0.75 : 1], ['setParams', base]);
    const [zero] = await captureConsecutiveSceneFrames('sweep-' + preset + '-zero', 1);
    await change(84, ['setParams', { bloomScale: 2.92 }]);
    const steps = [0, ...Array(23).fill(0), 0.34, 1.61, 2.92, 0.62, 0, ...Array(23).fill(0), 1.61]
      .map(bloomScale => ({ bloomScale }));
    for (const bloomThreshold of [0.81, 1.44, 1.85, 1.03, 0.21, 0.38]) steps.push({ bloomThreshold });
    for (const bloomMaxBrightness of [5.5, 16, 32, 21]) steps.push({ bloomMaxBrightness });
    steps.push({ bloomScale: 0 }, ...Array(23).fill({}));
    const samples = await captureSweep(steps);
    const [x0, y0, x1, y1] = alpine ? [575, 260, 750, 440] : [450, 110, 794, 435];
    const count = (x1 - x0) * (y1 - y0);
    const luma = (b, i) => (b[i] + 2 * b[i + 1] + b[i + 2]) / 4;
    let scale = 2.92;
    let zeroStreak = 0;
    const rows = samples.map(({ id, png }, index) => {
      scale = steps[index - 1]?.bloomScale ?? scale;
      zeroStreak = scale === 0 ? zeroStreak + 1 : 0;
      const data = Buffer.from(png.split(',')[1], 'base64');
      if (output) writeFileSync(join(output, 'sweep-' + preset + '-' + index + '.png'), data);
      const frame = decode(data);
      const diff = i => luma(frame.bytes, i) - luma(zero.bytes, i);
      let error = 0, outliers = 0, roughness = 0;
      const pitch = 3 * frame.width * 4;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * frame.width + x) * 4;
          const value = diff(i);
          error += Math.abs(value);
          if (Math.abs(value) > 32) outliers++;
          roughness += Math.abs(value - (diff(i - 12) + diff(i + 12) + diff(i - pitch) + diff(i + pitch)) / 4);
        }
      }
      return { id, scale, zeroStreak, error: error / count, outliers, roughness: roughness / count };
    });
    assert.equal(rows.length, steps.length + 1);
    check(rows[0].error > 20, 'Sweep must light the test region ' + preset);
    for (const [i, row] of rows.entries()) {
      check(row.id === rows[0].id + i, 'Dropped sweep frame ' + row.id);
      if (row.scale === 0 && row.zeroStreak >= 24) check(row.error < 3 && row.outliers < count / 100,
        'Old light after zero at ' + preset + '/' + i + ' ' + JSON.stringify(row));
      check(row.roughness <= rows[0].roughness + 3,
        'Broken beam at ' + preset + '/' + i + ' ' + JSON.stringify(row));
    }
    return rows;
  }

  async function bloomRelease(field, low, high) {
    const patch = value => field === 'tint' ? { bloomTint: [value, 1, 1] } : { [field]: value };
    await change(150, ['setPreset', 3], ['setBreathing', false], ['setHudVisible', false],
      ['setAbCompareHidden', false], ['setCameraTaa', true],
      ['setExposureMode', 'manual', 0.85], ['setParams', patch(low)]);
    const [reference] = await captureConsecutiveSceneFrames(field + '-low', 1);
    await change(136, ['setParams', patch(high)]);
    const [before] = await captureConsecutiveSceneFrames(field + '-high', 1);
    const ramp = Array.from({ length: 8 }, (_, i) => patch(low + (high - low) * (7 - i) / 8));
    const samples = await page.evaluate(steps => new Promise((resolve, reject) => {
      const canvas = document.querySelector('canvas');
      const frames = [];
      let n = 0;
      const timer = setTimeout(() => finish(new Error('Bloom drag did not complete')), 45000);
      function finish(error) {
        clearTimeout(timer);
        canvas.removeEventListener('forgeax:frame-completed', readFrame);
        if (error) reject(error);
        else resolve(frames);
      }
      function readFrame({ detail }) {
        if (detail.presentation !== 'ready') return;
        if (n < steps.length) window.__lightShaftDemo.setParams(steps[n]);
        const elapsed = n - steps.length;
        if (elapsed <= 0 || [1, 4, 8, 16, 32].includes(elapsed)) {
          frames.push({ elapsed, frameId: detail.frameId, png: canvas.toDataURL('image/png') });
        }
        n++;
        if (elapsed === 32) finish();
      }
      canvas.addEventListener('forgeax:frame-completed', readFrame);
    }), ramp);
    const state = await play.state(read);
    assert.equal(state.error, null);
    assert.equal(state.cameraTaaEnabled, true);
    assert.deepEqual(Object.keys(state.profile).sort(), ['blurPasses', 'downSampleFactor', 'enabled', 'firstPassDistance', 'numSamples']);
    const pixels = [];
    const unlit = [];
    function delta(data, i) {
      return Math.max(Math.abs(data[i] - reference.bytes[i]),
        Math.abs(data[i + 1] - reference.bytes[i + 1]), Math.abs(data[i + 2] - reference.bytes[i + 2]));
    }
    for (let y = 80; y < 580; y++) {
      for (let x = 320; x < 940; x++) {
        const i = 4 * (y * reference.width + x);
        const change = delta(before.bytes, i);
        if (change > 32) pixels.push(i);
        if (x >= 640 && x < 654 && y >= 140 && y < 150 && change <= 2) unlit.push(i);
      }
    }
    const canopy = [];
    const [x0, y0, x1, y1] = stationaryRegions.atrium.leaves;
    for (let y = Math.round(y0 * reference.height); y < Math.round(y1 * reference.height); y++) {
      for (let x = Math.round(x0 * reference.width); x < Math.round(x1 * reference.width); x++) {
        const i = 4 * (y * reference.width + x);
        if (delta(before.bytes, i) <= 2) canopy.push(i);
      }
    }
    assert.ok(canopy.length > unlit.length, 'Missing whole-canopy control');
    assert.ok(pixels.length > 1000, field + ' must visibly change the shaft region');
    assert.ok(unlit.length, 'Missing unlit foliage control');
    const residuals = samples.map(({ frameId, elapsed, png }) => {
      const { bytes } = decode(Buffer.from(png.split(',')[1], 'base64'));
      let sum = 0, over16 = 0;
      for (const i of pixels) {
        const d = delta(bytes, i);
        sum += d;
        if (d > 16) over16++;
      }
      const unlitMean = unlit.reduce((s, i) => s + delta(bytes, i), 0) / unlit.length;
      const unlitPeak = Math.max(...unlit.map(i => delta(bytes, i)));
      let canopyPeak = 0;
      for (const i of canopy) canopyPeak = Math.max(canopyPeak, delta(bytes, i));
      return { frameId, elapsed, mean: sum / pixels.length, over16, unlitMean, unlitPeak, canopyPeak };
    });
    const last = residuals.at(-1);
    check(residuals.every(row => row.unlitMean < 3 && row.unlitPeak <= 8),
      field + ' disturbed unlit foliage: ' + JSON.stringify(residuals));
    check(residuals.every(row => row.canopyPeak <= 32),
      field + ' disturbed stable leaf tips: ' + JSON.stringify(residuals));
    check(last.mean < 12 && last.over16 < pixels.length / 8,
      field + ' retained prior bloom after release: ' + JSON.stringify(residuals));
    return { affected: pixels.length, canopy: canopy.length, residuals };
  }

  async function breathing(cameraTaaEnabled) {
    // Lock exposure so wall-clock adaptation cannot skew the flicker measurement.
    const state = await change(24, ['setBreathing', false], ['setCameraTaa', cameraTaaEnabled],
      ['setExposureMode', 'manual', 0.85], ['stepBreathingPhase', -1.25]);
    assert.equal(state.cameraTaaEnabled, cameraTaaEnabled);
    assert.equal(state.breathingPhase, -1.25);
    assert.equal(state.exposureMode, 'manual');
    for (let i = -4; i <= 0; i++) await change(2, ['stepBreathingPhase', i * 0.25]);
    const frames = [];
    for (let i = 1; i <= 20; i++) {
      const sample = await change(2, ['stepBreathingPhase', i * 0.25]);
      assert.equal(sample.breathingPhase, i * 0.25);
      frames.push(await clean((cameraTaaEnabled ? 'main-taa-on-' : 'main-taa-off-') + (i - 1), sample));
    }
    const inspected = await inspect();
    verifyShaftPassAndInspectionContract(inspected, 'breathing-' + (cameraTaaEnabled ? 'taa-on' : 'taa-off'));
    return temporalMetrics(frames);
  }

  let mounted = false;
  try {
    const webgl = process.env.LIGHT_SHAFT_WEBGL2 === '1';
    const changed = await page.evaluate(useWebgl => {
      const url = new URL(location.href);
      if (useWebgl) url.searchParams.set('forgeax-render-backend', 'webgl2');
      else url.searchParams.set('forgeax-gpu-pass-timing', '1');
      if (url.href === location.href) return false;
      history.replaceState(history.state, '', url);
      return true;
    }, webgl);
    if (changed) await play.reload();
    await page.waitForFunction(() => !!window.__lightShaftDemo, undefined, { timeout: 60000 });
    mounted = true;
    await play.step('warmup', async () => {
      const first = await play.state(read);
      await change(60, ['setPreset', 2], ['setHudVisible', true], ['setBreathing', false]);
      const s = await inspect();
      assert.equal(s.preset, 2);
      assert.equal(s.cameraTaaEnabled, true);
      assert.equal(s.telemetry.backend, webgl ? 'wgpu-webgl2' : 'webgpu');
      verifyShaftPassAndInspectionContract(s, 'warmup');
      const domCleanup = await page.evaluate(() => {
        const roots = Array.from(document.querySelectorAll('*'))
          .map(el => el.shadowRoot)
          .filter(Boolean);
        let profileControlCount = 0;
        let memoryText = '';
        for (const sr of roots) {
          profileControlCount += sr.querySelectorAll('[data-ui-setting^="profile."]').length;
          const mem = sr.querySelector('#memory');
          if (mem?.textContent) memoryText += mem.textContent;
        }
        return { profileControlCount, memoryText };
      });
      check(domCleanup.profileControlCount === 5,
        'Expected exactly 5 clean profile.* HUD controls (no private TAA checkbox), got ' + domCleanup.profileControlCount);
      check(!domCleanup.memoryText.includes('历史槽位'),
        'Expected HUD #memory to omit legacy historyPoolSlots text, got ' + JSON.stringify(domCleanup.memoryText));
      if (!webgl) {
        const gpu = s.telemetry.gpu;
        check(gpu.passes.some(pass => Number.isFinite(pass.ms)),
          'No measured light shaft GPU passes after warmup: ' + gpu.status);
      }
      check(!!s.telemetry.lightShafts?.occlusion && !!s.telemetry.lightShafts?.bloom,
        'Missing directional light shaft diagnostics after warmup');
      result.warmup = { from: first.telemetry.frameCount, ...s.telemetry };
      assert.deepEqual(errors, []);
    });
    for (let id = 1; id <= 5; id++) await play.step(names[id - 1], () => hud(id));
    await play.step('steady-60fps-performance', async () => {
      const headless = await page.evaluate(() => /Headless/i.test(navigator.userAgent));
      const sceneA = await measureBrowserFps(2, 90);
      const sceneB = await measureBrowserFps(3, 90);
      result.performance = { headless, backend: webgl ? 'wgpu-webgl2' : 'webgpu', sceneA, sceneB };
      if (!webgl && !headless) {
        check(sceneA.frameTimeP50Ms <= 17.0 && sceneA.measuredFps >= 57,
          'Scene A (Preset 2) headed browser must hold ~60 FPS (p50 <= 17.0 ms), got ' +
          JSON.stringify(sceneA));
        check(sceneB.frameTimeP50Ms <= 17.0 && sceneB.measuredFps >= 57,
          'Scene B (Preset 3) headed browser must hold ~60 FPS (p50 <= 17.0 ms), got ' +
          JSON.stringify(sceneB));
        if (sceneA.frameGpuMs != null) {
          check(sceneA.frameGpuMs <= 16.67,
            'Scene A GPU frame duration must be <= 16.67 ms, got ' + sceneA.frameGpuMs + ' ms');
        }
        if (sceneB.frameGpuMs != null) {
          check(sceneB.frameGpuMs <= 16.67,
            'Scene B GPU frame duration must be <= 16.67 ms, got ' + sceneB.frameGpuMs + ' ms');
        }
      } else if (!webgl) {
        check(sceneA.sampleFrames === 90 && sceneA.frameTimeP50Ms <= 35.0 && sceneA.measuredFps >= 28,
          'Scene A headless WebGPU performance regression: ' + JSON.stringify(sceneA));
        check(sceneB.sampleFrames === 90 && sceneB.frameTimeP50Ms <= 35.0 && sceneB.measuredFps >= 28,
          'Scene B headless WebGPU performance regression: ' + JSON.stringify(sceneB));
      } else {
        check(sceneA.sampleFrames === 90 && sceneB.sampleFrames === 90 &&
          sceneA.measuredFps > 0 && sceneB.measuredFps > 0,
          'WebGL2 browser performance sampling did not complete 90 frames');
      }
    });
    if (!webgl) await play.step('live-gpu-samples-during-drag', async () => {
      const initial = await change(48, ['setPreset', 2], ['setHudVisible', true], ['setGpuPanelOpen', true]);
      const samples = await page.evaluate(() => new Promise((resolve, reject) => {
        const canvas = document.querySelector('canvas');
        const demo = window.__lightShaftDemo;
        const ids = new Set();
        let count = 0;
        const timeout = setTimeout(() => {
          canvas.removeEventListener('forgeax:frame-completed', onFrame);
          reject(new Error('Timed out sampling the active slider'));
        }, 45000);
        function onFrame({ detail }) {
          if (detail.presentation !== 'ready') return;
          demo.setParams({ bloomScale: 0.1 + (count % 30) * 0.02 });
          const gpu = demo.getState().telemetry.gpu;
          // 9 shaft passes in Preset 2: 4 Occlusion (Down + 3 Blur) + 5 Bloom (Down + 3 Blur + Apply).
          if (gpu.frameId != null && gpu.frameId <= detail.frameId &&
              gpu.passes.length === 9 &&
              !gpu.passes.some(p => p.name.endsWith('-taa') || p.name.endsWith('-occlusion-apply')) &&
              gpu.passes.every(p => Number.isFinite(p.ms))) {
            ids.add(gpu.frameId);
          }
          if (++count === 150) {
            clearTimeout(timeout);
            canvas.removeEventListener('forgeax:frame-completed', onFrame);
            resolve([...ids]);
          }
        }
        canvas.addEventListener('forgeax:frame-completed', onFrame);
      }));
      result.sliderGpuFrames = samples;
      check(samples.length >= 2 && samples.at(-1) !== initial.telemetry.gpu.frameId,
        'GPU samples did not advance during continuous edits');
    });
    await play.step('forward-and-back', async () => {
      await change(12, ['setRenderPath', 'forward']);
      await hud(2, 'forward');
      await hud(3, 'forward');
      await change(12, ['setRenderPath', 'deferred']);
    });

    await play.step('occlusion-and-neutral', async () => {
      const initial = await change(24, ['setHudVisible', false], ['setPreset', 1],
        ['setParams', { lightShaftOcclusion: true, occlusionMaskDarkness: 0.05 }]);
      const on = await clean('occOn', initial);
      const off = await clean('occOff', await change(24, ['setAbCompareHidden', true]));
      const neutral = await clean('occNeutral', await change(24, ['setAbCompareHidden', false],
        ['setParams', { occlusionMaskDarkness: 1 }]));
      result.occlusion = occlusionMetrics(on, off, neutral);

      const direct = { atmosphere: true, fog: false, volumetricFog: false };
      const directState = await change(24, ['setConsumers', direct],
        ['setParams', { occlusionMaskDarkness: initial.params.occlusionMaskDarkness }]);
      assert.deepEqual(directState.consumers, direct);
      const occDirectOn = await clean('occDirectOn', directState);
      const occDirectOff = await clean('occDirectOff', await change(24, ['setAbCompareHidden', true]));
      result.occlusion.directForegroundDiff = difference(occDirectOn, occDirectOff, regions.ridge);
      await change(2, ['setAbCompareHidden', false], ['setConsumers', initial.consumers]);
    });

    await play.step('bloom-exposure-and-direction', async () => {
      await change(60, ['setPreset', 3]);
      const base = await inspect();
      assert.equal(base.exposureMode, 'auto');
      assert.equal(base.params.bloomScale, 0.55);
      check(base.telemetry.lightShafts?.bloom?.exposureSource === 'auto',
        'Expected auto exposure for the atrium');
      const atriumAuto = await clean('atriumAuto', base);
      const autoExposureClippedFraction = bloomMetrics(atriumAuto, atriumAuto).clippedFraction;
      check(autoExposureClippedFraction < 0.35, 'Auto-exposed atrium clipped fraction must be < 0.35');

      const lockExposure = ['setExposureMode', 'manual', 0.85];
      const on = await clean('bloomOn', await change(24, lockExposure,
        ['setParams', { lightShaftBloom: true, bloomScale: 0.35 }]));
      const off = await clean('bloomOff', await change(12, ['setAbCompareHidden', true]));
      result.bloom = bloomMetrics(on, off);
      result.bloom.autoExposureClippedFraction = autoExposureClippedFraction;
      checkPixels(result, check);

      const restored = await change(72, ['setAbCompareHidden', false], ['setPreset', 3], lockExposure);
      const directionBase = await clean('directionBase', restored);
      const shift = await change(96, ['setPreset', 4], lockExposure);
      assert.ok(Math.hypot(...shift.params.lightShaftOverrideDirection) > 0.5,
        'Expected non-zero lightShaftOverrideDirection vector in Preset 4');
      assert.deepEqual(shift.sun, restored.sun);
      assert.deepEqual(shift.camera, restored.camera);
      assert.equal(shift.params.bloomScale, restored.params.bloomScale);
      for (const state of [restored, shift]) {
        assert.equal(state.exposureMode, 'manual');
        assert.equal(state.manualExposure, 0.85);
      }
      const shifted = await clean('override', shift);
      const d = result.direction = directionMetrics(directionBase, shifted);
      check(d.upperDiff > 3, 'Override upper difference must exceed 3, got ' + d.upperDiff);
      check(d.floorShadowDiff < d.upperDiff * 0.6, 'Floor shadows changed with the override');
      check(d.floorShadowCorrelation > 0.98, 'Floor shadow pattern must remain correlated (> 0.98) under override');

      const zeroed = await change(4, ['setParams', { lightShaftOverrideDirection: [0, 0, 0] }]);
      assert.deepEqual(zeroed.params.lightShaftOverrideDirection, [0, 0, 0]);
    });

    await play.step('taa-split-and-bad-frame-regression', async () => {
      // 1. Stationary camera with Main TAA enabled: sub-pixel converged stability
      const settledState = await change(96, ['setHudVisible', false], ['setBreathing', false],
        ['setAbCompareHidden', false], ['setCameraTaa', true], ['setPreset', 2]);
      const taaFrames = [await clean('staticTaa0', settledState)];
      for (let i = 1; i <= 4; i++) {
        taaFrames.push(await clean('staticTaa' + i, await change(1)));
      }
      let staticTaaDiff = 0;
      for (let i = 1; i < taaFrames.length; i++) {
        staticTaaDiff += difference(taaFrames[i], taaFrames[i - 1], fullScreen);
      }
      staticTaaDiff /= taaFrames.length - 1;

      // 2. Main Camera TAA disabled (ANTIALIAS_NONE): Halton jitter stops completely -> zero flicker
      await change(8, ['setCameraTaa', false]);
      const noMainTaaInspect = await inspect();
      assert.equal(noMainTaaInspect.cameraTaaEnabled, false);
      verifyShaftPassAndInspectionContract(noMainTaaInspect, 'no-main-taa');
      const noTaa0 = await clean('noMainTaa0', await change(2));
      const noTaa1 = await clean('noMainTaa1', await change(1));
      const noMainTaaDiff = difference(noTaa0, noTaa1, fullScreen);
      check(noMainTaaDiff < 0.05,
        'Disabling Main Camera TAA must produce zero stationary flicker (< 0.05), got ' + noMainTaaDiff);

      // 3. Re-enable Main Camera TAA and test single-frame live parameter & exposure edits (zero 1-frame bad-frame spike)
      const baseEdit = await clean('liveEditBase', await change(80, ['setCameraTaa', true], ['setExposureMode', 'manual', 0.75]));
      await change(1, ['setParams', {
        occlusionMaskDarkness: 0.04,
        bloomScale: 0.22,
        bloomTint: [1, 0.92, 0.55],
        lightShaftOverrideDirection: [-0.08, -0.19, 0.978],
      }]);
      const [edit1, edit2] = await captureConsecutiveSceneFrames('liveEdit', 2);
      const paramEditStepDiff = difference(edit1, edit2, fullScreen);
      const paramEditRidgeDiff = difference(baseEdit, edit1, regions.ridge);

      await change(1, ['setExposureMode', 'manual', 0.80]);
      const [exp1, exp2] = await captureConsecutiveSceneFrames('liveExp', 2);
      const expStepDiff = difference(exp1, exp2, fullScreen);

      result.taaRegression = {
        staticTaaDiff: Number(staticTaaDiff.toFixed(4)),
        noMainTaaDiff: Number(noMainTaaDiff.toFixed(4)),
        paramEditStepDiff: Number(paramEditStepDiff.toFixed(4)),
        paramEditRidgeDiff: Number(paramEditRidgeDiff.toFixed(4)),
        expStepDiff: Number(expStepDiff.toFixed(4)),
      };
      check(staticTaaDiff < 0.6,
        'Stationary Main TAA mean frame-to-frame diff must be < 0.6, got ' + staticTaaDiff);
      check(paramEditStepDiff < 1.5,
        'Live parameter tuning must not cause a 1-frame bad-frame spike (< 1.5), got ' + paramEditStepDiff);
      check(expStepDiff < 1.5,
        'Live manual exposure edit must not cause a 1-frame flash (< 1.5), got ' + expStepDiff);
    });

    if (!webgl) await play.step('occlusion-edit-every-frame', async () => {
      result.occlusionSweeps = { alpine: await occlusionSweep(2), atrium: await occlusionSweep(3) };
    });
    if (!webgl) await play.step('occlusion-depth-sweep', async () => {
      result.depthSweeps = { alpine: await depthSweep(2), atrium: await depthSweep(3) };
    });

    await play.step('shaft-edit-every-frame', async () => {
      result.shaftSweeps = { alpine: await shaftSweep(2), atrium: await shaftSweep(3) };
    });

    await play.step('bloom-slider-release', async () => {
      result.bloomRelease = {
        scale: await bloomRelease('bloomScale', 0.05, 2),
        tint: await bloomRelease('tint', 0.05, 1),
      };
    });

    await play.step('stationary-16-frame-anti-jitter-gate', async () => {
      result.stationary16FrameGate = {};
      for (const [sceneKey, presetId, manualExp] of [['alpine', 2, 0.75], ['atrium', 3, 0.85]]) {
        const rois = stationaryRegions[sceneKey];

        // Gate A: Main Camera TAA OFF (ANTIALIAS_NONE) -> 16 consecutive stationary frames, full-frame maxDelta === 0
        const offStart = await change(12, ['setHudVisible', false], ['setBreathing', false],
          ['setAbCompareHidden', false], ['setRenderPath', 'deferred'], ['setPreset', presetId],
          ['setExposureMode', 'manual', manualExp], ['setCameraTaa', false]);
        assert.equal(offStart.cameraTaaEnabled, false);
        assert.equal(offStart.breathingEnabled, false);
        const offFrames = await captureConsecutiveSceneFrames(sceneKey + '-gateA', 16);
        const gateAFull = computeInterFrameChannelStats(offFrames, fullScreen);

        // Gate B: Main Camera TAA ON (sole temporal accumulator) -> 16 warmup frames, then 16 stationary frames
        const onStart = await change(16, ['setCameraTaa', true]);
        assert.equal(onStart.cameraTaaEnabled, true);
        assert.deepEqual(Object.keys(onStart.profile).sort(), ['blurPasses', 'downSampleFactor', 'enabled', 'firstPassDistance', 'numSamples']);
        assert.equal(onStart.breathingEnabled, false);
        const onFrames = await captureConsecutiveSceneFrames(sceneKey + '-gateB', 16);
        const gateBFull = computeInterFrameChannelStats(onFrames, fullScreen);
        const gateBSkySun = computeInterFrameChannelStats(onFrames, rois.skySun);
        const gateBFoliageShaft = computeInterFrameChannelStats(onFrames, rois.foliageShaft);

        const early = computeInterFrameChannelStats(onFrames, rois.leaves);
        await change(128);
        const settledFrames = await captureConsecutiveSceneFrames(sceneKey + '-settled', 17);
        const settled = computeInterFrameChannelStats(settledFrames, rois.leaves);
        const holes = [...onFrames, ...settledFrames].reduce((sum, image) =>
          sum + alphaIntegrity(image).zeroA, 0);
        check(holes === 0, sceneKey + ' unexpected transparent pixels: ' + holes);
        // Align with light-shafts-output.browser.test.ts Gate B (pre-TAA Occlusion) & Gate C (post-TAA Bloom):
        // Preset 2 (Alpine) settles to jumpsOver16 === 0 & P99 === 1; Preset 3 (Atrium post-TAA Bloom across
        // fine sub-pixel ficus leaves against 100k-lux skylight without private Bloom TAA, DIV-02/DIV-04)
        // keeps settled maxDelta <= 32 and meanDelta < 1.0 (< 0.4%).
        const maxEarlyDelta = sceneKey === 'atrium' ? 60 : 48;
        const maxSettledJumps16 = sceneKey === 'atrium' ? 2500 : 16;
        check(
          early.maxDelta <= maxEarlyDelta &&
          settled.maxDelta <= 32 &&
          settled.meanDelta < 1.0 &&
          settled.jumpsOver16 <= maxSettledJumps16,
          sceneKey + ' leaf-edge instability ' + JSON.stringify({ early, settled }),
        );

        const summary = {
          leaves: { early, settled, holes },
          preset: presetId,
          rois,
          gateA_mainTaaOff: {
            maxDelta: gateAFull.maxDelta,
            maxDeltaNorm: gateAFull.maxDeltaNorm,
            p99Delta: gateAFull.p99Delta,
            meanDelta: gateAFull.meanDelta,
            framePairs: gateAFull.framePairs,
          },
          gateB_mainTaaOn: {
            skySunP99: gateBSkySun.p99Delta,
            skySunP99Norm: gateBSkySun.p99DeltaNorm,
            skySunMax: gateBSkySun.maxDelta,
            skySunMaxNorm: gateBSkySun.maxDeltaNorm,
            skySunMean: gateBSkySun.meanDelta,
            foliageShaftP99: gateBFoliageShaft.p99Delta,
            foliageShaftP99Norm: gateBFoliageShaft.p99DeltaNorm,
            foliageShaftMax: gateBFoliageShaft.maxDelta,
            foliageShaftMaxNorm: gateBFoliageShaft.maxDeltaNorm,
            foliageShaftMean: gateBFoliageShaft.meanDelta,
            fullP99: gateBFull.p99Delta,
            fullMax: gateBFull.maxDelta,
            fullMean: gateBFull.meanDelta,
            framePairs: gateBFull.framePairs,
          },
        };
        result.stationary16FrameGate[sceneKey] = summary;

        check(summary.gateA_mainTaaOff.maxDelta === 0,
          sceneKey + ' Gate A (Main TAA OFF) expected maxDelta === 0, got ' + summary.gateA_mainTaaOff.maxDelta);
        check(summary.gateB_mainTaaOn.skySunP99 <= 1,
          sceneKey + ' Gate B sky/sun-disc P99 must be <= 1/255, got ' +
          summary.gateB_mainTaaOn.skySunP99 + '/255');
        if (sceneKey === 'alpine') {
          check(summary.gateB_mainTaaOn.foliageShaftP99 <= 2,
            'alpine Gate B foliage/light-shaft P99 must be <= 2/255, got ' +
            summary.gateB_mainTaaOn.foliageShaftP99 + '/255');
        } else {
          // Gate C (post-TAA Bloom without private Bloom TAA, matching light-shafts-output.browser.test.ts:1150-1155):
          check(
            summary.gateB_mainTaaOn.foliageShaftMean < 1.5 &&
            summary.gateB_mainTaaOn.fullMean < 1.0 &&
            summary.gateB_mainTaaOn.foliageShaftP99 <= 8,
            'atrium Gate C post-TAA Bloom foliage/light-shaft bounds exceeded: ' +
            JSON.stringify(summary.gateB_mainTaaOn),
          );
        }
      }
      await change(2, ['setExposureMode', 'auto']);
    });

    await play.step('twenty-breathing-frames-per-mode', async () => {
      await change(24, ['setPreset', 3], ['setCameraTaa', true], ['setExposureMode', 'manual', 0.85]);
      const taaOff = await breathing(false);
      const taaOn = await breathing(true);
      const taaOnTemporalStd = taaOn.temporalStd;
      const taaOffTemporalStd = taaOff.temporalStd;
      result.stability = { taaOnTemporalStd, taaOffTemporalStd, taaOn, taaOff,
        ratio: taaOffTemporalStd ? taaOnTemporalStd / taaOffTemporalStd : null };
      check(taaOnTemporalStd < taaOffTemporalStd * 0.85,
        'Main TAA must reduce breathing luminance flicker by more than 15%, got ' +
        JSON.stringify({ taaOnTemporalStd, taaOffTemporalStd }));
      await change(2, ['setExposureMode', 'auto']);
    });

    await play.step('consumer-elision', async () => {
      await change(12, ['setBreathing', false], ['setPreset', 5]);
      const five = await inspect();
      assert.equal(five.preset, 5);
      const enabled = five.telemetry.lightShafts?.occlusion;
      const consumers = enabled?.consumers;
      for (const key of ['atmosphere', 'analyticFog']) {
        check(consumers?.[key] === true, 'Missing occlusion consumer ' + key);
      }
      check(consumers?.volumetricFog === !webgl,
        'Expected volumetricFog occlusion consumer to be ' + !webgl);
      await change(6,
        ['setConsumers', { atmosphere: false, fog: false, volumetricFog: false }]);
      const latest = await inspect();
      const elided = latest.telemetry.lightShafts?.occlusion;
      result.consumers = { enabled, elided };
      check(elided?.skipReason === 'no-scattering-consumer' && elided.passNames?.length === 0,
        'Expected no-scattering-consumer with zero occlusion passes');
      const restored = await change(8, ['setConsumers', all]);
      assert.deepEqual(restored.consumers, all);
    });
  } catch (error) {
    failures.push(error.stack ?? String(error));
  } finally {
    try {
      if (mounted) {
        const end = await change(16, ['setHudVisible', true], ['setBreathing', false],
          ['setAbCompareHidden', false], ['setCameraTaa', true], ['setRenderPath', 'deferred'], ['setPreset', 2]);
        result.end = end;
        check(end.hudVisible && end.preset === 2 && end.renderPath === 'deferred',
          'Expected final alpine hero view');
      }
    } catch (error) {
      failures.push('Restore failed: ' + error.message);
    }
    page.off('pageerror', onError);
    page.off('console', onConsole);
    result.ok = !errors.length && !failures.length;
    mkdirSync('artifacts', { recursive: true });
    writeFileSync('artifacts/browser-smoke-last.json', JSON.stringify(result, null, 2));
    if (output) writeFileSync(join(output, 'metrics.json'), JSON.stringify(result, null, 2));
  }
  assert.ok(result.ok, JSON.stringify({
    errors,
    failures,
    performance: result.performance,
    taaRegression: result.taaRegression,
    stationary16FrameGate: result.stationary16FrameGate,
  }));
  return result;
}
