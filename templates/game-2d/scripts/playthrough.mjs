// Run: pnpm exec forgeax project play scripts/playthrough.mjs --json
// A real browser plays the level with real keys: it runs right and hops up the
// steps, collecting every coin, until the goal reports the win, then restarts.
// `project play` also applies the runtime gate to the final frame (no fatal, no
// console or page errors, a non-uniform canvas). Keep this journey in step with
// the level in assets/game/level.ts.

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function playthrough(play) {
  const start = await play.step('start', async () => {
    const state = await play.waitFor((s) => s.grounded === true);
    if (state.phase !== 'playing' || state.coins !== 0)
      throw new Error(`unexpected start state ${JSON.stringify(state)}`);
    await play.screenshot('start');
    return state;
  });
  await play.step('run right', async () => {
    const state = await play.keyboard.hold('KeyD', (s) => s.coins >= 1);
    if (state === undefined || state.x <= start.x) throw new Error('the player did not run right');
    await play.screenshot('first-coin');
  });
  const won = await play.step('hop up the steps to the goal', async () => {
    const state = await play.keyboard.hold(['KeyD', 'Space'], (s) => s.phase === 'won', {
      timeoutMs: 30_000,
    });
    if (state === undefined || state.coins !== state.totalCoins)
      throw new Error(`the level was not won: ${JSON.stringify(state)}`);
    await play.screenshot('won');
    return state;
  });
  await play.step('restart', async () => {
    await play.keyboard.press('Enter');
    const state = await play.waitFor((s) => s.phase === 'playing' && s.run === won.run + 1);
    if (state.coins !== 0) throw new Error('a new run must start with no coins');
    await play.screenshot('restarted');
  });
  return { coins: won.coins, totalCoins: won.totalCoins };
}
