// Hottest functions by self time, with their callers, for a running game.
//
// Copy into the game's scripts/ and run single-threaded, so the page main thread owns
// Engine and Render work and one V8 profile covers both:
//   FORGEAX_EXECUTION_WORKERS='{"engine":false,"render":false,"kernels":false}' \
//   pnpm exec forgeax project play scripts/cpu-profile.mjs --headless false --json
// Read `returned.top` in artifacts/play/scripts/cpu-profile/play.json. Use it after
// `forgeax profile capture` names a slow phase and before editing anything.

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function cpuprofile(play) {
  await play.wait(5000);
  return play.step('profile', async () => {
    const cdp = await play.page.context().newCDPSession(play.page);
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
    await cdp.send('Profiler.start');
    await play.wait(5000);
    const { profile } = await cdp.send('Profiler.stop');
    const byId = new Map(profile.nodes.map((node) => [node.id, node]));
    const parent = new Map();
    for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
    const self = new Map();
    const deltas = profile.timeDeltas ?? [];
    profile.samples.forEach((id, index) => self.set(id, (self.get(id) ?? 0) + (deltas[index] ?? 0)));
    const total = [...self.values()].reduce((a, b) => a + b, 0);
    const name = (node) => {
      const frame = node.callFrame;
      const file = (frame.url || '').split('/').slice(-2).join('/').split('?')[0];
      return `${frame.functionName || '(anonymous)'} ${file}:${frame.lineNumber + 1}`;
    };
    const rows = new Map();
    for (const [id, micros] of self) {
      const node = byId.get(id);
      const key = name(node);
      const row = rows.get(key) ?? { micros: 0, callers: new Map() };
      row.micros += micros;
      const up = byId.get(parent.get(id));
      if (up) row.callers.set(name(up), (row.callers.get(name(up)) ?? 0) + micros);
      rows.set(key, row);
    }
    return {
      seconds: total / 1e6,
      top: [...rows]
        .sort((a, b) => b[1].micros - a[1].micros)
        .slice(0, 22)
        .map(([key, row]) => ({
          pct: Number(((row.micros / total) * 100).toFixed(1)),
          fn: key,
          caller: [...row.callers].sort((a, b) => b[1] - a[1])[0]?.[0],
        })),
    };
  });
}
