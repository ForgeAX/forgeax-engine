import assert from 'node:assert/strict';

const inputTimeoutMs = 30_000;
const frameSequenceTimeoutMs = 120_000;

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
          reject(new Error(`Only ${completed} of ${count} cluster-lod-sanctum frames completed`));
        }, timeoutMs);
        canvas.addEventListener('forgeax:frame-completed', onFrame);
      }),
    { count, timeoutMs },
  );
}

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function smoke(play) {
  const read = 'cluster-lod-sanctum.state';
  await play.page.bringToFront();
  await waitForReadyFrames(play.page, 3, inputTimeoutMs);

  const start = await play.waitFor(
    (s) => s.clusterLodActive === true && s.submittedTriangles > 0 && s.selectedClusters > 0,
    { read, timeoutMs: inputTimeoutMs },
  );
  assert.equal(start.modeId, 'lit', 'starts in lit PBR mode');
  assert.equal(start.cameraId, 'grand-vista', 'starts on grand-vista hero camera');
  assert.equal(start.visibilityBufferRequested, true, 'Visibility Buffer enabled by default');
  assert.equal(start.visibilityBufferActive, true, 'Visibility Buffer active on WebGPU');
  assert.ok(start.totalVirtualTriangles >= 5_000_000, 'reports >= 5M virtual triangles');
  assert.equal(start.admittedInstances, 139, 'admits all 139 sanctum instances into Cluster LOD');
  assert.equal(start.fallbackCount, 0, 'zero Cluster LOD fallbacks on primary view');

  // Exercise HUD button & hotkey mode switching across Cluster LOD & Visibility Buffer views.
  await play.page.locator('[data-sanctum-mode="cluster-lod-clusters"]').click();
  await play.waitFor((s) => s.modeId === 'cluster-lod-clusters', { read, timeoutMs: inputTimeoutMs });
  await waitForReadyFrames(play.page, 2, inputTimeoutMs);

  await play.page.keyboard.press('Digit4');
  await play.waitFor((s) => s.modeId === 'cluster-lod-levels', { read, timeoutMs: inputTimeoutMs });
  await waitForReadyFrames(play.page, 2, inputTimeoutMs);

  await play.page.keyboard.press('Digit7');
  await play.waitFor((s) => s.modeId === 'visibility-triangles', { read, timeoutMs: inputTimeoutMs });
  await waitForReadyFrames(play.page, 2, inputTimeoutMs);

  // Exercise camera cycling (Key C / F3) and dolly pause toggle (Space).
  await play.page.keyboard.press('KeyC');
  await play.waitFor((s) => s.cameraId === 'monolith-closeup', { read, timeoutMs: inputTimeoutMs });
  await waitForReadyFrames(play.page, 2, inputTimeoutMs);

  await play.page.keyboard.press('Space');
  await play.waitFor((s) => s.dollyPaused === true, { read, timeoutMs: inputTimeoutMs });

  // Exercise Key 0 Visibility Buffer / Hardware Raster toggle and return to Lit hero view.
  await play.page.keyboard.press('Digit0');
  await play.waitFor((s) => s.visibilityBufferRequested === false, { read, timeoutMs: inputTimeoutMs });
  await waitForReadyFrames(play.page, 2, inputTimeoutMs);

  await play.page.keyboard.press('Digit0');
  await play.page.keyboard.press('Digit1');
  await play.page.keyboard.press('F1');
  await play.waitFor(
    (s) =>
      s.visibilityBufferRequested === true &&
      s.visibilityBufferActive === true &&
      s.modeId === 'lit' &&
      s.cameraId === 'grand-vista',
    { read, timeoutMs: inputTimeoutMs },
  );

  await waitForReadyFrames(play.page, 12, frameSequenceTimeoutMs);
}
