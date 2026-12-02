import assert from 'node:assert/strict';
import { openingView, views } from '../assets/harbor/route.ts';

const inputTimeoutMs = 60_000;
const frameSequenceTimeoutMs = 300_000;

// Count distinct completions on the real app canvas, including worker publication.
function waitForReadyFrames(page, count, timeoutMs) {
  return page.evaluate(
    ({ count, timeoutMs }) =>
      new Promise((resolve, reject) => {
        const canvas = document.querySelector('#app');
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
          reject(new Error(`Only ${completed} of ${count} harbor frames completed`));
        }, timeoutMs);
        canvas.addEventListener('forgeax:frame-completed', onFrame);
      }),
    { count, timeoutMs },
  );
}

export default async function smoke(play) {
  const read = 'harbor.state';
  const at = (state, view) => Math.hypot(state.x - view[0], state.z - view[1]) < 0.05;
  assert.ok(at(await play.state(read), openingView), 'player starts on the northeast quay');
  // Wait for the player-facing render loop to advance after startup before sending input.
  await play.page.bringToFront();
  await waitForReadyFrames(play.page, 1, inputTimeoutMs);
  const action = { read, timeoutMs: inputTimeoutMs };
  await play.keyboard.hold('Digit1', (state) => at(state, views['01-landmark']), action);
  const start = await play.state(read);
  await play.keyboard.hold(
    'KeyW',
    (state) => Math.hypot(state.x - start.x, state.z - start.z) > 0.3,
    action,
  );
  await play.keyboard.hold('Backspace', (state) => at(state, openingView) && !state.tour, action);
  await waitForReadyFrames(play.page, 60, frameSequenceTimeoutMs);
}
