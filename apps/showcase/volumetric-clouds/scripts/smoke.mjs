import assert from 'node:assert/strict';

const inputTimeoutMs = 60_000;
const frameSequenceTimeoutMs = 300_000;

function waitForReadyFrames(page, count, timeoutMs) {
  return page.evaluate(
    ({ count, timeoutMs }) =>
      new Promise((resolve, reject) => {
        const canvas = document.querySelector('#app');
        if (!canvas) {
          reject(new Error('Missing #app canvas'));
          return;
        }
        let completed = 0;
        let last;
        function finish() {
          clearTimeout(timer);
          canvas.removeEventListener('forgeax:frame-completed', onFrame);
        }
        function onFrame(event) {
          if (event.detail?.presentation !== 'ready') return;
          const id = canvas.forgeaxFrameProgress?.completed?.frameId;
          if (id === undefined || id === last) return;
          last = id;
          if (++completed === count) {
            finish();
            resolve();
          }
        }
        const timer = setTimeout(() => {
          finish();
          reject(new Error(`Only ${completed} of ${count} volumetric-clouds frames completed`));
        }, timeoutMs);
        canvas.addEventListener('forgeax:frame-completed', onFrame);
      }),
    { count, timeoutMs },
  );
}

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function smoke(play) {
  const read = 'volumetric-clouds.state';
  const start = await play.state(read);
  assert.equal(start.presetId, 'golden-cumulus', 'starts on golden-cumulus preset');
  assert.equal(start.cameraId, 'golden-canyon', 'starts on golden-canyon camera');
  assert.ok(
    Array.isArray(start.cameraPos) &&
      start.cameraPos.length === 3 &&
      start.cameraPos.every(Number.isFinite),
    'camera starts at a finite position',
  );

  await play.page.bringToFront();
  await waitForReadyFrames(play.page, 2, inputTimeoutMs);

  // Exercise live preset switching (including cirrus texture override) and camera switch via UI.
  await play.page.locator('[data-cloud-preset="sunrise-cirrus"]').click();
  const cirrus = await play.waitFor((s) => s.presetId === 'sunrise-cirrus', {
    read,
    timeoutMs: inputTimeoutMs,
  });
  assert.equal(cirrus.presetId, 'sunrise-cirrus');

  await play.page.locator('[data-cloud-camera="above-cloud-sea"]').click();
  const elevated = await play.waitFor((s) => s.cameraId === 'above-cloud-sea', {
    read,
    timeoutMs: inputTimeoutMs,
  });
  assert.ok(elevated.cameraPos[1] > 5000, 'above-cloud-sea camera elevates above cloud deck');

  await play.page.locator('[data-cloud-preset="golden-cumulus"]').click();
  await play.page.locator('[data-cloud-camera="golden-canyon"]').click();
  await play.waitFor((s) => s.presetId === 'golden-cumulus' && s.cameraId === 'golden-canyon', {
    read,
    timeoutMs: inputTimeoutMs,
  });

  const shadow = play.page.getByRole('button', { name: /^Shadow:/ });
  const detail = play.page.getByRole('button', { name: /^3D Detail:/ });
  await shadow.click();
  const beer = await play.waitFor(s => s.shadowMode === 1, { read });
  assert.notEqual(beer.materialGuid, start.materialGuid);
  await detail.click();
  await play.waitFor(s => !s.useDetail, { read });
  await waitForReadyFrames(play.page, 5, inputTimeoutMs);
  await detail.click();
  await shadow.click();
  await play.waitFor(s => s.useDetail && s.materialGuid === start.materialGuid, { read });
  await waitForReadyFrames(play.page, 60, frameSequenceTimeoutMs);
}
