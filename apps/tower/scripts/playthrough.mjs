// Run: pnpm exec forgeax project play scripts/playthrough.mjs --json
// Verifies the Astral Clocktower clean `01_master` launch (HUD hidden), all 8 camera presets
// (`1`-`8`) with automatic cutaway toggling, deterministic `clockTime` jumps (`0`, `35`, `75`),
// RGB LightFunction / PlanarReflection / Fog / HUD (`H`) toggles, and zero console/page errors.

const READ_ID = 'sanctuary.viewer';

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function playthrough(play) {
  const pageErrors = [];
  const consoleErrors = [];
  play.page.on('pageerror', (err) => {
    pageErrors.push(String(err?.message ?? err));
  });
  play.page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  // 1. Wait for the master view and its first complete moonlight atlas bake.
  const initial = await play.step('initial-master', async () => {
    let lastAtlas;
    const state = await play.waitFor(
      (s) => {
        if (s?.viewId !== 'master' || s?.clockwork?.resolvedEntities !== 7) return false;
        lastAtlas = s.lightFunction;
        return (
          lastAtlas?.activeLights === 4 &&
          lastAtlas.uniqueSlots === 2 &&
          lastAtlas.deduplicatedCount === 2 &&
          lastAtlas.atlasFormat === 'rgba8unorm'
        );
      },
      { read: READ_ID, timeoutMs: 20_000 },
    ).catch((cause) => {
      throw new Error(
        'Expected master with 7 clockwork parts and the V2 east-only LightFunction atlas ' +
          '(activeLights=4, uniqueSlots=2, deduplicatedCount=2, atlasFormat=rgba8unorm); ' +
          `last atlas: ${JSON.stringify(lastAtlas) ?? 'unavailable'}`,
        { cause },
      );
    });
    if (state.hudVisible !== false) {
      throw new Error(`Expected HUD hidden by default, got hudVisible=${String(state.hudVisible)}`);
    }
    if (state.cutaway?.hideRoof !== false || state.cutaway?.hideEastUpper !== false) {
      throw new Error(`Expected enclosed hall on master, got cutaway=${JSON.stringify(state.cutaway)}`);
    }
    if (state.lightFunction?.enabled !== true) {
      throw new Error(`Expected RGB LightFunction enabled by default`);
    }
    if (state.water?.visible !== true || state.water?.planarEnabled !== true) {
      throw new Error(`Expected shallow water & PlanarReflection enabled by default`);
    }
    if (state.atmosphere?.fogEnabled !== true) {
      throw new Error(`Expected Fog enabled by default`);
    }
    await play.screenshot('01-master');
    return state;
  });

  // 2. Switch across all 8 canonical verification views (`1`-`8`) and verify cutaway state.
  const viewSequence = [
    { key: 'Digit2', expected: 'overhead', hideRoof: true, hideEastUpper: false },
    { key: 'Digit3', expected: 'player', hideRoof: false, hideEastUpper: false },
    { key: 'Digit4', expected: 'cutaway', hideRoof: true, hideEastUpper: true },
    { key: 'Digit5', expected: 'glass-closeup', hideRoof: false, hideEastUpper: false },
    { key: 'Digit6', expected: 'rgb-projection', hideRoof: false, hideEastUpper: false },
    { key: 'Digit7', expected: 'clockwork-shadow', hideRoof: false, hideEastUpper: false },
    { key: 'Digit8', expected: 'water-reflection', hideRoof: false, hideEastUpper: false },
    { key: 'Digit1', expected: 'master', hideRoof: false, hideEastUpper: false },
  ];

  const visitedViews = [];
  await play.step('switch-8-cameras', async () => {
    for (const item of viewSequence) {
      await play.keyboard.press(item.key);
      const state = await play.waitFor((s) => s?.viewId === item.expected, {
        read: READ_ID,
        timeoutMs: 10_000,
      });
      if (
        state.cutaway?.hideRoof !== item.hideRoof ||
        state.cutaway?.hideEastUpper !== item.hideEastUpper
      ) {
        throw new Error(
          `Cutaway mismatch on ${item.expected}: got ${JSON.stringify(state.cutaway)}, expected hideRoof=${item.hideRoof} hideEastUpper=${item.hideEastUpper}`,
        );
      }
      visitedViews.push(state.viewId);
    }
  });

  // 3. Deterministic `clockTime` jumps (`0`, `35`, `75`) on `07_clockwork_shadow`.
  const clockSamples = [];
  await play.step('verify-clockwork-timestamps', async () => {
    await play.keyboard.press('Digit7');
    await play.waitFor((s) => s?.viewId === 'clockwork-shadow', {
      read: READ_ID,
      timeoutMs: 10_000,
    });

    for (const t of [0, 35, 75]) {
      await play.page.evaluate((timeSec) => {
        window.__astralClocktower?.setClockworkTime(timeSec, true);
      }, t);
      const state = await play.waitFor(
        (s) =>
          s?.clockwork?.playing === false &&
          Math.abs((s?.clockwork?.timeSec ?? -1) - t) < 0.05,
        { read: READ_ID, timeoutMs: 10_000 },
      );
      clockSamples.push({
        timeSec: state.clockwork.timeSec,
        hourAngleRad: state.clockwork.hourAngleRad,
        minuteAngleRad: state.clockwork.minuteAngleRad,
        gearAnglesRad: state.clockwork.gearAnglesRad,
      });
    }

    if (
      clockSamples[0].minuteAngleRad === clockSamples[1].minuteAngleRad ||
      clockSamples[1].minuteAngleRad === clockSamples[2].minuteAngleRad
    ) {
      throw new Error(`Expected distinct clockwork angles across t=0,35,75: ${JSON.stringify(clockSamples)}`);
    }

    // Resume playback and return to master.
    await play.page.evaluate(() => {
      window.__astralClocktower?.setClockworkPlaying(true);
    });
    await play.keyboard.press('Digit1');
    await play.waitFor((s) => s?.viewId === 'master', { read: READ_ID, timeoutMs: 10_000 });
  });

  // 4. Toggle RGB LightFunction, PlanarReflection, Fog, and Debug HUD (`H`).
  const toggles = await play.step('verify-runtime-toggles', async () => {
    // RGB LightFunction off -> on
    await play.page.evaluate(() => window.__astralClocktower?.setLightFunctionEnabled(false));
    const lfOff = await play.waitFor((s) => s?.lightFunction?.enabled === false, {
      read: READ_ID,
      timeoutMs: 10_000,
    });
    await play.page.evaluate(() => window.__astralClocktower?.setLightFunctionEnabled(true));
    const lfOn = await play.waitFor((s) => s?.lightFunction?.enabled === true, {
      read: READ_ID,
      timeoutMs: 10_000,
    });

    // PlanarReflection off -> on
    await play.page.evaluate(() => window.__astralClocktower?.setPlanarReflection({ enabled: false }));
    const planarOff = await play.waitFor((s) => s?.water?.planarEnabled === false, {
      read: READ_ID,
      timeoutMs: 10_000,
    });
    await play.page.evaluate(() => window.__astralClocktower?.setPlanarReflection({ enabled: true }));
    const planarOn = await play.waitFor((s) => s?.water?.planarEnabled === true, {
      read: READ_ID,
      timeoutMs: 10_000,
    });

    // Fog / God-rays off -> on
    await play.page.evaluate(() => window.__astralClocktower?.setFogEnabled(false));
    const fogOff = await play.waitFor((s) => s?.atmosphere?.fogEnabled === false, {
      read: READ_ID,
      timeoutMs: 10_000,
    });
    await play.page.evaluate(() => window.__astralClocktower?.setFogEnabled(true));
    const fogOn = await play.waitFor((s) => s?.atmosphere?.fogEnabled === true, {
      read: READ_ID,
      timeoutMs: 10_000,
    });

    // Debug HUD hotkey `H` show -> hide
    await play.keyboard.press('KeyH');
    const hudOpen = await play.waitFor((s) => s?.hudVisible === true, {
      read: READ_ID,
      timeoutMs: 10_000,
    });
    await play.keyboard.press('KeyH');
    const hudClosed = await play.waitFor((s) => s?.hudVisible === false, {
      read: READ_ID,
      timeoutMs: 10_000,
    });

    return {
      lightFunction: [lfOff.lightFunction.enabled, lfOn.lightFunction.enabled],
      planarReflection: [planarOff.water.planarEnabled, planarOn.water.planarEnabled],
      fog: [fogOff.atmosphere.fogEnabled, fogOn.atmosphere.fogEnabled],
      hud: [hudOpen.hudVisible, hudClosed.hudVisible],
    };
  });

  if (pageErrors.length > 0 || consoleErrors.length > 0) {
    throw new Error(
      `Runtime errors detected: pageErrors=${JSON.stringify(pageErrors)} consoleErrors=${JSON.stringify(consoleErrors)}`,
    );
  }

  await play.screenshot('final-master');
  return {
    initialView: initial.viewId,
    resolvedClockworkEntities: initial.clockwork.resolvedEntities,
    lightFunctionAtlas: {
      format: initial.lightFunction.atlasFormat,
      activeLights: initial.lightFunction.activeLights,
      uniqueSlots: initial.lightFunction.uniqueSlots,
      deduplicatedCount: initial.lightFunction.deduplicatedCount,
    },
    visitedViews,
    clockSamples,
    toggles,
    pageErrorCount: pageErrors.length,
    consoleErrorCount: consoleErrors.length,
  };
}
