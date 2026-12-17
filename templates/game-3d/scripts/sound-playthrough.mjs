// Run: pnpm exec forgeax project play scripts/sound-playthrough.mjs --require-ui --json
// Jumps several times with the real keyboard and checks, through the Host's own count
// of playing sources, that the jump and land cues are heard and stay bounded.
import assert from 'node:assert/strict';

// Music (1) + jump cue (2 voices) + land cue (2) + confirm cue (1); see player-sounds.ts.
const MAX_SOURCES = 6;

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function soundPlaythrough(play) {
  const read = { read: 'game-3d.player' };
  let peak = 0;
  const watch = (done) => (state) => {
    if (typeof state.audioSources === 'number') peak = Math.max(peak, state.audioSources);
    return done(state);
  };
  await play.waitFor((state) => state.grounded, { ...read, timeoutMs: 20_000 });
  const jumps = await play.step('jump-and-land', async () => {
    let count = 0;
    for (let jump = 0; jump < 4; jump++) {
      const before = await play.state(read.read);
      await play.keyboard.hold('Space', watch((s) => s.position[1] > before.position[1] + 0.2), read);
      await play.waitFor(watch((s) => s.grounded), read);
      count++;
    }
    return count;
  });
  const settled = await play.step('settle', () =>
    play.waitFor(watch((s) => typeof s.audioSources === 'number' && s.audioSources <= 1), {
      ...read,
      timeoutMs: 10_000,
    }),
  );
  assert.ok(peak >= 2, `no cue voice was observed beside the music (peak ${peak})`);
  assert.ok(peak <= MAX_SOURCES, `cue voices are not bounded (peak ${peak})`);
  return { jumps, peakSources: peak, settledSources: settled.audioSources };
}
