import assert from 'node:assert/strict';

const inputTimeoutMs = 60_000;
const frameSequenceTimeoutMs = 300_000;

// Count distinct completions on the real app canvas, including worker publication.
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
          reject(new Error(`Only ${completed} of ${count} vault frames completed`));
        }, timeoutMs);
        canvas.addEventListener('forgeax:frame-completed', onFrame);
      }),
    { count, timeoutMs },
  );
}

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function smoke(play) {
  const read = 'game-3d.player';
  const start = await play.state(read);
  assert.ok(
    Array.isArray(start.position) &&
      start.position.length === 3 &&
      start.position.every(Number.isFinite),
    'player spawns with a finite world position',
  );
  assert.equal(start.mode, 'robot', 'player starts in robot mode');
  assert.ok(
    Math.hypot(start.position[0] - 5.5, start.position[2] - 28.6) < 0.5,
    'player starts near the turbine hall entrance',
  );

  // Wait for the player-facing render loop to advance after startup before sending input.
  await play.page.bringToFront();
  await waitForReadyFrames(play.page, 1, inputTimeoutMs);

  // Moving releases the opening Shot 3 photo-mode camera into third-person follow and advances physics.
  const moved = await play.keyboard.hold(
    'KeyW',
    (state) =>
      Math.hypot(state.position[0] - start.position[0], state.position[2] - start.position[2]) >
        0.3 && state.simulation.fixedTick > start.simulation.fixedTick,
    { read, timeoutMs: inputTimeoutMs },
  );
  assert.ok(
    Math.hypot(moved.position[0] - start.position[0], moved.position[2] - start.position[2]) > 0.3,
    'player advances down the turbine hall aisle on input',
  );

  await waitForReadyFrames(play.page, 60, frameSequenceTimeoutMs);
}
