// Completed-frame intervals for a game, from the same `forgeax:frame-completed` receipts the
// host HUD counts (presentation === 'ready').
//
// Copy into the game's scripts/ and run it headed, on the real GPU, next to a control project:
//   pnpm exec forgeax project play scripts/frame-intervals.mjs --headless false --viewports 1280x720 --json
// The numbers are in artifacts/play/scripts/frame-intervals/play.json under `returned`.
// A headless run is paced by the browser, not by the scene: never quote its frame rate.
// The canvas extent is part of every result: a frame rate without its resolution is not evidence.

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function perf(play) {
  const measure = (seconds) =>
      play.page.evaluate(
        (ms) =>
          new Promise((resolve) => {
            const stamps = [];
            let last = -1;
            const onFrame = (event) => {
              const detail = event.detail;
              if (detail?.presentation !== 'ready' || detail.frameId <= last) return;
              last = detail.frameId;
              stamps.push(performance.now());
            };
            window.addEventListener('forgeax:frame-completed', onFrame, { capture: true });
            setTimeout(() => {
              window.removeEventListener('forgeax:frame-completed', onFrame, { capture: true });
              const gaps = stamps.slice(1).map((t, i) => t - stamps[i]).sort((a, b) => a - b);
              const at = (q) => Number((gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))] ?? 0).toFixed(2));
              const canvas = document.querySelector('canvas');
              resolve({
                frames: stamps.length,
                fps: Number(((stamps.length - 1) / ((stamps.at(-1) - stamps[0]) / 1000 || 1)).toFixed(1)),
                p50Ms: at(0.5),
                p95Ms: at(0.95),
                maxMs: at(1),
                canvas: canvas ? [canvas.width, canvas.height] : null,
                dpr: window.devicePixelRatio,
              });
            }, ms);
          }),
        seconds * 1000,
      );
  await play.wait(4000);
  const idle = await play.step('idle', () => measure(6));
  // Sustained motion keeps culling, LOD and shadows changing. Replace the key with the
  // game's own movement input, or drive the camera through its read projection.
  const moving = await play.step('moving', async () => {
    const pending = measure(6);
    await play.keyboard.hold('KeyW', 6000);
    return pending;
  });
  return { idle, moving };
}
