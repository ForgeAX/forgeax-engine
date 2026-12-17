// Run:
//   FORGEAX_HISTORY_DIR=.forgeax/history ./node_modules/.bin/forgeax project play scripts/smoke-browser.mjs --release --require-ui --viewports 1280x720 --backend auto --headless true --json

import assert from 'node:assert/strict';

const READ_ID = 'courtyard.state';

async function waitFrames(play, deltaFrames, timeoutMs = 25_000) {
  const before = await play.state(READ_ID);
  const target = before.frameCount + deltaFrames;
  return play.waitFor((s) => s.frameCount >= target, { read: READ_ID, timeoutMs });
}

async function setCamera(play, preset) {
  await play.page.evaluate((id) => {
    const bridge = window.__lightFunctionDemo;
    if (!bridge) throw new Error('window.__lightFunctionDemo not mounted');
    bridge.setCamera(id, { instant: true });
  }, preset);
  await play.waitFor((s) => s.activeCamera === preset, { read: READ_ID, timeoutMs: 10_000 });
  return waitFrames(play, 8);
}

async function setAtlas(play, patch) {
  await play.page.evaluate((p) => {
    window.__lightFunctionDemo.setAtlasSettings(p);
  }, patch);
  return waitFrames(play, 8);
}

async function setHero(play, patch) {
  await play.page.evaluate((p) => {
    window.__lightFunctionDemo.setHeroParams(p);
  }, patch);
  return waitFrames(play, 8);
}

async function setLane(play, renderPath) {
  await play.page.evaluate((lane) => {
    window.__lightFunctionDemo.setRenderPath(lane);
  }, renderPath);
  return waitFrames(play, 10);
}

async function sampleCanvasColors(page, probes) {
  const png = (await page.locator('#app').screenshot()).toString('base64');
  return page.evaluate(async ({ png, probes }) => {
    const bytes = Uint8Array.from(atob(png), (letter) => letter.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const { width, height } = image;
    const ctx = new OffscreenCanvas(width, height).getContext('2d');
    ctx.drawImage(image, 0, 0);
    const sample = ({ box: [left, top, right, bottom], weights: [red, green, blue], threshold }) => {
      const pixels = ctx.getImageData(
        Math.round(left * width),
        Math.round(top * height),
        Math.round((right - left) * width),
        Math.round((bottom - top) * height),
      ).data;
      let total = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const value = red * pixels[i] + green * pixels[i + 1] + blue * pixels[i + 2];
        total += threshold === undefined ? value : Number(value > threshold);
      }
      return (4 * total) / pixels.length;
    };
    return Object.fromEntries(Object.entries(probes).map(([name, probe]) => [name, sample(probe)]));
  }, { png, probes });
}

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function smokeBrowser(play) {
  await play.page.waitForFunction(() => Boolean(window.__lightFunctionDemo), { timeout: 20_000 });

  // 1. 60+ completed frames warmup + 5-zone / 15-light MIC dedup assertion
  const startup = await play.step('warmup-60-frames-and-dedup', async () => {
    const first = await play.state(READ_ID);
    const targetFrame = Math.max(65, first.frameCount + 60);
    const after60 = await play.waitFor(
      (s) => s.frameCount >= targetFrame && s.atlas.activeLights === 15,
      { read: READ_ID, timeoutMs: 35_000 },
    );

    assert.equal(after60.atlas.enabled, true, 'Expected LF Atlas enabled');
    assert.equal(after60.atlas.format, 'rgba8unorm', 'Expected default format rgba8unorm');
    assert.equal(after60.atlas.activeLights, 15, `Expected 15 active LF lights, got ${after60.atlas.activeLights}`);
    assert.equal(after60.atlas.uniqueSlots, 10, `Expected 10 unique slots (6 MIC sconces -> 1), got ${after60.atlas.uniqueSlots}`);
    assert.equal(after60.atlas.deduplicatedCount, 5, `Expected deduplicatedCount=5, got ${after60.atlas.deduplicatedCount}`);
    assert.equal(after60.atlas.evictedCount, 0, `Expected evictedCount=0 initially, got ${after60.atlas.evictedCount}`);

    const outerDelta = Math.abs(after60.gyroOuterDeg - first.gyroOuterDeg);
    assert.ok(outerDelta > 0.5, `Expected gyro sculpture to animate, delta=${outerDelta}`);

    return {
      frameCount: after60.frameCount,
      renderPath: after60.renderPath,
      atlas: after60.atlas,
    };
  });

  await play.step('verify-generated-courtyard-textures', async () => {
    const colors = await sampleCanvasColors(play.page, {
      brickRed: { box: [0.41, 0.16, 0.55, 0.24], weights: [1, 0, -1] },
      slateGreen: { box: [0.45, 0.61, 0.51, 0.76], weights: [0, 1, 0] },
      poolBlue: { box: [0.15, 0.65, 0.24, 0.73], weights: [-1, 0, 1] },
    });
    const detail = JSON.stringify(colors);
    assert.ok(colors.brickRed > 18, 'Expected red brick at the projection wall: ' + detail);
    assert.ok(colors.slateGreen < 45, 'Expected dark slate paving: ' + detail);
    assert.ok(colors.poolBlue > 26, 'Expected blue pool tiles: ' + detail);
  });

  const shots = {};

  // 2. Cam 1 with top-right 4x4 Atlas PiP enabled (Hero Figure 1 view)
  await play.step('capture-cam1-pip', async () => {
    await setCamera(play, 'cam1');
    await setAtlas(play, { enabled: true, format: 'rgba8unorm', debugPreview: true });
    shots.cam1Pip = await play.screenshot('cam1-hero-pip');
  });

  // 3. Cam 2 (Pool & Brick Wall Video Reflection close-up)
  await play.step('capture-cam2', async () => {
    await setAtlas(play, { debugPreview: false });
    await setCamera(play, 'cam2');
    shots.cam2 = await play.screenshot('cam2-pool-brick');
  });

  // 4. Cam 3 (West 360-deg Stained-Glass Lantern Pavilion + Gyro Sculpture)
  await play.step('capture-cam3', async () => {
    await setCamera(play, 'cam3');
    const { lanternRed } = await sampleCanvasColors(play.page, {
      lanternRed: { box: [0.27, 0.63, 0.59, 0.76], weights: [1, 0, -1], threshold: 44 },
    });
    assert.ok(lanternRed > 0.08, 'Expected colored lantern projection on the pavilion floor');
    shots.cam3 = await play.screenshot('cam3-lantern-cube');
  });

  // 5. Cam 4 (East Gallery: Rect Blinds + Translucent Glass + Jade Medium + RT2D + 3D Noise)
  await play.step('capture-cam4-and-rect-cone', async () => {
    await setCamera(play, 'cam4');
    await play.wait(1200);
    await waitFrames(play, 10);
    const { auroraBlue } = await sampleCanvasColors(play.page, {
      auroraBlue: { box: [0.43, 0.125, 0.73, 0.24], weights: [-1, 0, 1], threshold: 35 },
    });
    assert.ok(auroraBlue > 0.02, 'Expected blue volume projection along the gallery ceiling');
    shots.cam4Ortho = await play.screenshot('cam4-gallery-ortho');

    // Switch L_C1 rectConeAngleDeg 0 -> 45 deg
    const sCone = await setHero(play, { rectConeAngleDeg: 45 });
    assert.equal(sCone.hero.rectConeAngleDeg, 45);
    shots.cam4Cone45 = await play.screenshot('cam4-gallery-cone45');

    // Switch Atlas format to rgba16float HDR for L_C3 >1.0 aurora peak
    const sHdr = await setAtlas(play, { format: 'rgba16float', debugPreview: true });
    assert.equal(sHdr.atlas.format, 'rgba16float');
    shots.cam4Hdr16f = await play.screenshot('cam4-gallery-hdr16f');

    // Restore
    await setHero(play, { rectConeAngleDeg: 0 });
    await setAtlas(play, { format: 'rgba8unorm', debugPreview: false });
  });

  // 6. Cam 5 (South Corridor: 6 shared MIC sconces + L_E7 IES x Cookie x LF orthogonal stack)
  await play.step('capture-cam5-and-orthogonal-stack', async () => {
    await setCamera(play, 'cam5');
    shots.cam5All = await play.screenshot('cam5-corridor-e7-all');

    // Toggle LF off independently on L_E7 -> activeLights drops 15 -> 14, uniqueSlots drops 10 -> 9
    const sLfOff = await setHero(play, { e7LfEnabled: false });
    assert.equal(sLfOff.hero.e7LfEnabled, false);
    assert.equal(sLfOff.atlas.activeLights, 14, `Expected 14 active lights with E7 LF off, got ${sLfOff.atlas.activeLights}`);
    assert.equal(sLfOff.atlas.uniqueSlots, 9, `Expected 9 unique slots with E7 LF off, got ${sLfOff.atlas.uniqueSlots}`);

    // Toggle IES off & Cookie off independently, then restore all three
    const sIesOff = await setHero(play, { e7IesEnabled: false, e7CookieEnabled: false });
    assert.equal(sIesOff.hero.e7IesEnabled, false);
    assert.equal(sIesOff.hero.e7CookieEnabled, false);

    const sRestored = await setHero(play, { e7IesEnabled: true, e7CookieEnabled: true, e7LfEnabled: true });
    assert.equal(sRestored.atlas.activeLights, 15);
    assert.equal(sRestored.atlas.uniqueSlots, 10);
  });

  // 7. Cam 6 (Overview & 40m FadeDistance Ruler Array)
  await play.step('capture-cam6-and-fade', async () => {
    await setCamera(play, 'cam6');
    shots.cam6 = await play.screenshot('cam6-overview-ruler');

    const sFade = await setHero(play, { moonFadeDistance: 12, moonDisabledBrightness: 0.1 });
    assert.equal(sFade.hero.moonFadeDistance, 12);
    await setHero(play, { moonFadeDistance: 32, moonDisabledBrightness: 0.45 });
  });

  // 8. Format switch (r8unorm grayscale), L_A3 clamp vs repeat, Deferred vs Forward, and +10 eviction stress test
  const matrix = await play.step('verify-formats-lanes-and-eviction', async () => {
    await setCamera(play, 'cam1');

    // r8unorm grayscale mode (UE5 Figure 1 monochrome contrast comparison)
    const sR8 = await setAtlas(play, { format: 'r8unorm', debugPreview: true });
    assert.equal(sR8.atlas.format, 'r8unorm');
    shots.cam1R8 = await play.screenshot('cam1-r8-grayscale');

    // Restore rgba8unorm & test L_A3 repeat mode
    await setAtlas(play, { format: 'rgba8unorm', debugPreview: false });
    const sRepeat = await setHero(play, { logoUvMode: 'repeat', logoScale: 0.36 });
    assert.equal(sRepeat.hero.logoUvMode, 'repeat');
    await setHero(play, { logoUvMode: 'clamp', logoScale: 0.58 });

    // Forward vs Deferred live parity check
    const sForward = await setLane(play, 'forward');
    assert.equal(sForward.renderPath, 'forward', `Expected renderPath=forward, got ${sForward.renderPath}`);
    shots.cam1Forward = await play.screenshot('cam1-forward');

    const sDeferred = await setLane(play, 'deferred');
    assert.equal(sDeferred.renderPath, 'deferred', `Expected renderPath=deferred, got ${sDeferred.renderPath}`);

    // +10 unique-material over-slot eviction stress test (15 + 10 = 25 active lights, 20 unique -> capped at 16 slots, 4 evicted!)
    await setAtlas(play, { debugPreview: true });
    await setHero(play, { stressTestEnabled: true });
    const sStress = await play.waitFor(
      (s) => s.atlas.activeLights === 25 && s.atlas.evictedCount === 4,
      { read: READ_ID, timeoutMs: 15_000 },
    );
    assert.equal(sStress.atlas.uniqueSlots, 16, `Expected Atlas capped at 16 slots, got ${sStress.atlas.uniqueSlots}`);
    assert.equal(sStress.atlas.evictedCount, 4, `Expected 4 evicted lights, got ${sStress.atlas.evictedCount}`);
    shots.cam1Stress = await play.screenshot('cam1-stress-eviction');

    // Cleanly disable stress test and confirm recovery to 15L -> 10S, 0 evicted
    await setHero(play, { stressTestEnabled: false });
    const sAfterStress = await play.waitFor(
      (s) => s.atlas.activeLights === 15 && s.atlas.evictedCount === 0,
      { read: READ_ID, timeoutMs: 10_000 },
    );
    assert.equal(sAfterStress.atlas.uniqueSlots, 10);

    // Master LF OFF -> 0 active lights / 0 bake draws
    const sDisabled = await setAtlas(play, { enabled: false, debugPreview: false });
    assert.equal(sDisabled.atlas.enabled, false);
    assert.equal(sDisabled.atlas.uniqueSlots, 0);

    // Restore clean default
    await setAtlas(play, { enabled: true, format: 'rgba8unorm', debugPreview: false });

    return {
      r8Format: sR8.atlas.format,
      forwardPath: sForward.renderPath,
      deferredPath: sDeferred.renderPath,
      stressActive: sStress.atlas.activeLights,
      stressUnique: sStress.atlas.uniqueSlots,
      stressEvicted: sStress.atlas.evictedCount,
    };
  });

  await play.step('verify-large-viewport-budget', async () => {
    const viewport = play.page.viewportSize();
    assert.ok(viewport);
    try {
      await play.page.setViewportSize({ width: 2552, height: 1272 });
      await play.page.waitForFunction(() => {
        const canvas = document.querySelector('#app');
        return canvas?.width === 1920 && canvas.height === 956 && canvas.clientWidth === 2552;
      });
      await waitFrames(play, 10);
    } finally {
      await play.page.setViewportSize(viewport);
    }
  });

  const end = await play.state(READ_ID);
  return {
    release: play.release,
    startup,
    matrix,
    endFrameCount: end.frameCount,
    screenshots: Object.fromEntries(Object.entries(shots).map(([k, v]) => [k, v.path])),
  };
}
