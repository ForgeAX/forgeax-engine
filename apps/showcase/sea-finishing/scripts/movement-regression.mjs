// Run from client: forgeax project play --script=scripts/movement-regression.mjs --viewports=1280x720
import assert from 'node:assert/strict';

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function (play) {
  const state = () => play.state('sea-movement');
  const sleep = ms => play.page.waitForTimeout(ms);
  const delta = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
  const clickGame = async () => {
    await play.mouse.click([0.5, 0.54]);
    await play.page.waitForFunction(() => Boolean(document.pointerLockElement), undefined, { timeout: 8000 });
    await sleep(300);
  };
  await play.step('Presentation worker input and pointer lock', async () => {
    console.log('start', await state());
    const skip = play.page.getByRole('button', { name: '跳过引导', exact: true });
    if (await skip.count()) await skip.first().click();
    await sleep(300);
    await clickGame();
    assert.equal((await state()).source, 'browser');
  });
  await play.step('A held movement key continues and keyup stops it', async () => {
    const start = await state();
    await play.page.keyboard.down('KeyD');
    await sleep(350);
    const moved = await state();
    console.log('right movement', start, moved);
    assert.ok(moved.x > start.x + 0.15, 'D should move right');
    await sleep(1550);
    const held = await state();
    assert.ok(held.x > moved.x + 0.2, 'the held key must continue beyond the old timeout');
    await play.page.keyboard.up('KeyD');
    await sleep(150);
    const stopped = await state();
    await sleep(350);
    assert.ok(delta(stopped, await state()) < 0.025, 'released direction must stop');
    console.log('stopped', stopped);
  });
  await play.step('Lock loss and click to re-enter clears held right key', async () => {
    await play.page.keyboard.down('KeyA');
    await sleep(450);
    await play.page.keyboard.up('KeyA');
    const start = await state();
    await play.page.keyboard.down('KeyD');
    await sleep(180);
    await play.page.evaluate(() => document.exitPointerLock());
    await play.page.waitForFunction(() => !document.pointerLockElement);
    await sleep(300);
    await clickGame();
    const stopped = await state();
    await play.page.keyboard.down('KeyD');
    await sleep(500);
    assert.ok(delta(stopped, await state()) < 0.025, 'clicking back in must not restore stale direction');
    await play.page.keyboard.up('KeyD');
    await play.page.keyboard.down('KeyA');
    await sleep(350);
    await play.page.keyboard.up('KeyA');
    const end = await state();
    assert.ok(end.x < stopped.x - 0.15, 'fresh input must still move left');
    console.log('reentry', start, stopped, end);
  });
  await play.step('Normal sustained forward movement and release', async () => {
    const start = await state();
    await play.page.keyboard.down('KeyW');
    for (let i = 0; i < 8; i++) {
      await sleep(220);
      await play.page.keyboard.down('KeyW');
    }
    await play.page.keyboard.up('KeyW');
    await sleep(150);
    const end = await state();
    console.log('forward', start, end);
    assert.ok(start.z - end.z > 1.5, 'sustained W should move forward');
    await sleep(350);
    assert.ok(delta(end, await state()) < 0.025, 'keyup must stop movement');
  });
}
