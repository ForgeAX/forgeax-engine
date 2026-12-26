// Run with the showcase's play:harbor script after building the browser release.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const harbor = JSON.parse(readFileSync(new URL('../configs/harbor_life.json', import.meta.url), 'utf8')).default;
const liftEnd = harbor.boat_voyage.camera_lead_seconds + harbor.boat_voyage.raise_seconds;
const channelEntry = liftEnd + harbor.departure_route.unmoor_seconds;

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function harborDepartureRegression(play) {
  const sleep = ms => play.page.waitForTimeout(ms);
  const read = () => play.state('sea-departure');
  await play.step('Inspect clear harbor water and moored boat', async () => {
    const opening = play.page.locator('.sea-opening-skip');
    if (await opening.isVisible()) await opening.click();
    const skip = play.page.getByRole('button', { name: '跳过引导', exact: true });
    await skip.first().click({ timeout: 30000 });
    await play.mouse.click([0.5, 0.54]);
    await play.page.waitForFunction(() => Boolean(document.pointerLockElement), undefined, { timeout: 8000 });
    await sleep(250);
    await play.page.keyboard.down('KeyW');
    for (let i = 0; i < 12; i++) {
      await sleep(220);
      await play.page.keyboard.down('KeyW');
    }
    await play.page.keyboard.up('KeyW');
    await sleep(150);
    for (let i = 0; i < 5; i++) {
      await play.mouse.look(110, 35);
      await sleep(60);
    }
    await play.screenshot('harbor-clear-water');
    await play.page.evaluate(() => document.exitPointerLock());
    await play.page.waitForFunction(() => !document.pointerLockElement);
  });

  await play.step('Unmoor, avoid the T pier and sail offshore', async () => {
    const initial = await read();
    const expand = play.page.getByRole('button', { name: '展开', exact: true });
    if (await expand.count()) await expand.first().click();
    await play.page.getByRole('button', { name: 'L0 近海礁区 01 号标', exact: true }).first().click();
    const options = { read: 'sea-departure', timeoutMs: 8000 };
    const raising = await play.waitFor(s => s.phase === 'raising' && s.raised > 0, options);
    assert.ok(raising.raised < 1);
    const unmooring = await play.waitFor(s => s.phase === 'sailing' && s.elapsed > liftEnd + harbor.departure_route.unmoor_seconds / 2, options);
    assert.equal(unmooring.raised, 1);
    assert.ok(unmooring.center[0] > initial.center[0] + 0.5);
    assert.ok(unmooring.center[2] > -34);
    await play.screenshot('unmoor');
    const passing = await play.waitFor(s => s.phase === 'sailing' && s.elapsed > channelEntry + harbor.departure_route.acceleration_seconds, options);
    assert.ok(passing.center[0] > 12);
    assert.ok(passing.center[2] < -35);
    await play.screenshot('clear-of-t-pier');
    await play.waitFor(s => s.phase === 'sailing' && s.elapsed > channelEntry + harbor.boat_voyage.travel_seconds / 2, options);
    await play.screenshot('open-channel');
    const arrival = await play.waitFor(s => s.spotId === 'spot_l0_reef' && s.elapsed === null, { ...options, timeoutMs: 20000 });
    assert.equal(arrival.raised, 0);
    await sleep(1200);
    await play.screenshot('offshore-arrival');
  });
}
