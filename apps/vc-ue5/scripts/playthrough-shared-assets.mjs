import assert from 'node:assert/strict';
import { ueCloudRefs } from '@forgeax-assets/ue-volumetric-clouds/references';
import { CLOUD_PRESETS } from '@forgeax-assets/ue-volumetric-clouds/demo/presets';
import { TIME_KEYFRAMES } from '@forgeax-assets/ue-volumetric-clouds/demo/time-of-day';

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function verify(play) {
  const { page } = play;
  const read = () =>
    page.evaluate(() => {
      const c = globalThis.__vcUeController;
      return { state: c.state(), view: c.details().view };
    });
  const click = (key) => page.locator('[data-ui-part="' + key + '"]').click({ timeout: 5000 });
  await page.waitForFunction(
    () => {
      const view = globalThis.__vcUeController?.details().view;
      return view?.historyUsed && view.preExposure > 0 && view.preExposure < 1;
    },
    null,
    {
      timeout: 30000,
    },
  );
  const start = await read();
  assert.equal(start.state.activePresetIndex, 2);
  assert.equal(start.state.timeOfDay, 12);
  assert.equal(start.state.cameraMode, 'free-fly');
  assert.ok(
    start.view.preExposure > 0 && start.view.preExposure < 1,
    'Expected active auto exposure at noon',
  );
  assert.equal(start.view.materialGuid, ueCloudRefs.material.$asset);
  assert.equal(start.view.materialValues.Noise_Texture3D, ueCloudRefs.noiseCompressed.$asset);
  const completedFrames = (count) =>
    page.evaluate(
      (count) =>
        new Promise((done) => {
          const canvas = document.querySelector('canvas');
          const observe = ({ detail }) => {
            if (detail.presentation !== 'ready' || --count > 0) return;
            canvas.removeEventListener('forgeax:frame-submitted', observe);
            detail.receipt.completed.then((result) => done(result.ok));
          };
          canvas.addEventListener('forgeax:frame-submitted', observe);
        }),
      count,
    );
  const waitForUpdate = async (preset, time) => {
    assert.ok(await completedFrames(8), 'Frame did not complete');
    await page.waitForFunction(
      ([index, t]) => {
        const c = globalThis.__vcUeController;
        const s = c.state();
        const v = c.details().view;
        return (
          s.activePresetIndex === index &&
          s.nearestTimePresetIndex === t &&
          (s.preset.cloudEnabled
            ? v?.historyUsed &&
              v.layer.bottomMeters === Math.fround(s.activeCloudShape.layerBottom * 1000)
            : !v)
        );
      },
      [preset, time],
      { timeout: 20000 },
    );
  };
  await play.step(
    'UE Details: 24 component rows, 29 material rows and live overrides',
    async () => {
      const panel = (key) => page.locator('[data-ui-part="' + key + '"]');
      const field = (id) => page.locator('[data-field="' + id + '"]');
      const details = () => page.evaluate(() => globalThis.__vcUeController.details());
      const waitInput = (id, value) =>
        page.waitForFunction(
          ([key, expected]) => globalThis.__vcUeController.details().inputs[key] === expected,
          [id, value],
          { timeout: 6000 },
        );
      assert.equal(await panel('tab-panel-cloud-component').locator('.property-row').count(), 24);
      assert.equal(await panel('tab-panel-cloud-material').locator('.property-row').count(), 29);
      const bottom = field('layer.bottomMeters').locator('input');
      await bottom.fill('6.25');
      await bottom.press('Tab');
      await page.waitForFunction(
        () => globalThis.__vcUeController.details().view?.layer.bottomMeters === 6250,
        null,
        { timeout: 6000 },
      );
      await field('layer.bottomMeters').locator('.reset').click();
      await waitInput('layer.bottomMeters', 5);
      await click('tab-btn-cloud-material');
      await panel('detail-search').fill('云覆盖率');
      assert.equal(
        await panel('tab-panel-cloud-material').locator('.property-row:visible').count(),
        1,
      );
      const coverage = field('material.Cloud_GlobalCoverage');
      const number = coverage.locator('input[type="number"]');
      await number.fill('0.17');
      await number.press('Tab');
      await waitInput('material.Cloud_GlobalCoverage', 0.17);
      await page.waitForFunction(
        () =>
          Math.abs(
            globalThis.__vcUeController.details().view.materialValues.Cloud_GlobalCoverage - 0.17,
          ) < 0.00001,
        null,
        { timeout: 5000 },
      );
      await click('tod-btn-3');
      await completedFrames(8);
      assert.equal((await details()).inputs['material.Cloud_GlobalCoverage'], 0.17);
      await coverage.locator('.override').uncheck();
      await click('tod-btn-1');
      await panel('detail-search').fill('');
      await field('material.Layout_CloudType').locator('.vector-toggle').click();
      const vector = field('material.Layout_CloudType').locator('.vec-cell input').first();
      await vector.fill('1.25');
      await vector.press('Tab');
      await page.waitForFunction(
        () => globalThis.__vcUeController.details().inputs['material.Layout_CloudType'][0] === 1.25,
        null,
        { timeout: 5000 },
      );
      await field('material.Noise_Texture3D')
        .locator('select')
        .selectOption(ueCloudRefs.noise.$asset);
      await waitInput('material.Noise_Texture3D', ueCloudRefs.noise.$asset);
      await panel('show-inactive').uncheck();
      assert.ok(await field('material.Noise3_Coordinates').isHidden());
      await field('material.UseNoise3').locator('input:not(.override)').check();
      await waitInput('material.UseNoise3', true);
      await field('material.Noise3_Coordinates').waitFor({ state: 'visible', timeout: 5000 });
      await panel('show-inactive').check();
      await click('cloud-reset');
      await waitInput('material.Noise_Texture3D', ueCloudRefs.noiseCompressed.$asset);
      await completedFrames(10);
      assert.deepEqual((await details()).modified, []);
      await click('tab-btn-cloud-component');
      await click('time-speed-2');
      await click('time-play-btn');
      await page.waitForFunction(
        () => globalThis.__vcUeController.state().timeOfDay > 12.05,
        null,
        { timeout: 5000 },
      );
      await click('time-play-btn');
      await click('time-speed-1');
      await click('tod-btn-1');
      await click('hud-collapse-toggle');
      assert.ok(await panel('workbench-panel').isHidden());
      await click('hud-collapse-toggle');
      await completedFrames(10);
      assert.equal((await read()).state.timeOfDay, 12);
    },
  );
  await play.step('All quality tiers use the UE master, including off and restore', async () => {
    for (const spec of CLOUD_PRESETS) {
      await click('preset-btn-' + spec.index);
      await waitForUpdate(spec.index, 1);
      const { view } = await read();
      if (!spec.cloudEnabled) {
        assert.ok(!view);
        continue;
      }
      assert.equal(view.materialGuid, ueCloudRefs.material.$asset);
      assert.equal(
        view.materialValues.Noise_Texture3D,
        (spec.useOptimizedMaterial ? ueCloudRefs.noiseCompressed : ueCloudRefs.noise).$asset,
      );
      assert.equal(view.mode, 0);
      assert.equal(view.upsamplingMode, 4);
      assert.ok(view.blueNoise);
    }
    await click('preset-btn-2');
    await waitForUpdate(2, 1);
  });
  await play.step('All solar keyframes update the same volume', async () => {
    for (const [i, key] of TIME_KEYFRAMES.entries()) {
      await click('tod-btn-' + i);
      await waitForUpdate(2, i);
      const { view, state } = await read();
      assert.equal(view.materialGuid, ueCloudRefs.material.$asset);
      assert.equal(state.timeOfDay, key.hour);
      assert.equal(view.layer.thicknessMeters, Math.fround(key.layerHeight * 1000));
      assert.ok(
        Math.abs(view.materialValues.Cloud_GlobalCoverage - key.values.Cloud_GlobalCoverage) <
          0.00001,
      );
    }
    await click('tod-btn-1');
    await waitForUpdate(2, 1);
  });
  await play.step('Check the restored lake, glass, spire and overview cameras', async () => {
    const views = page.locator('[data-ui-part="scene-controls"]');
    for (const [label, height] of [
      ['全景', 9],
      ['水面', -0.35],
      ['水下', -4.2],
      ['玻璃', 36],
      ['尖塔', 32],
      ['俯瞰', 3200],
      ['夜景', 760],
      ['风暴', 45],
      ['远景', 0.35069365],
      ['倒影', 4],
      ['墙体', start.state.cameraPose.y],
    ]) {
      await views.getByRole('button', { name: label, exact: true }).click({ timeout: 5000 });
      await page.waitForFunction(
        (y) => globalThis.__vcUeController.state().cameraPose.y === y,
        height,
        { timeout: 5000 },
      );
      assert.ok(await completedFrames(12), label);
      assert.equal((await read()).view.materialGuid, ueCloudRefs.material.$asset, label);
    }
    assert.ok(await completedFrames(60), 'Ground view did not complete');
    const restored = await read();
    assert.deepEqual(restored.state.cameraPose, start.state.cameraPose);
    assert.equal(restored.view.programIdentity, start.view.programIdentity);
    assert.deepEqual(restored.view.materialValues, start.view.materialValues);
  });
}
