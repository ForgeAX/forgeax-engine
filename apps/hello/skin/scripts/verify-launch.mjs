// Chrome launch options shared by the deformable verifiers.
import launch from '../../../../scripts/ci/browser-launch.json' with { type: 'json' };

/**
 * Linux runners have no GPU, so they take the repository's software WebGPU carrier; other hosts
 * use their own adapter unless FORGEAX_BROWSER_GPU=software asks for the same carrier.
 */
export function verifierLaunchOptions(env = process.env, platform = process.platform) {
  const software = platform === 'linux' || env.FORGEAX_BROWSER_GPU === 'software';
  return {
    channel: env.FORGEAX_CHROME_CHANNEL || launch.channel,
    headless: env.FORGEAX_BROWSER_HEADLESS !== '0',
    args: software ? [...launch.args, '--use-angle=swiftshader'] : ['--enable-unsafe-webgpu'],
    chromiumSandbox: true,
  };
}

/**
 * Waits until `window[inspection].completed()` reaches `target`. Software rendering is slow, so
 * the limit follows the work: `stallMs` without a new frame fails, and so does averaging under
 * one frame a second over the whole wait. The count is printed with its time, so a slow run and a
 * stopped one read differently in the log.
 */
export async function untilFrame(page, inspection, target, label, stallMs = 60000) {
  const read = () => page.evaluate((name) => window[name]?.completed() ?? -1, inspection);
  const startedAt = Date.now();
  const first = await read();
  let last = first;
  let lastRise = startedAt;
  let lastPrint = startedAt;
  const budgetMs = stallMs + Math.max(0, target - Math.max(first, 0)) * 1000;
  for (;;) {
    const now = Date.now();
    const count = await read();
    if (count >= target) {
      const seconds = (now - startedAt) / 1000;
      const rate = seconds > 0 ? ((count - Math.max(first, 0)) / seconds).toFixed(1) : 'n/a';
      console.log(`[frames] ${label}: ${first} -> ${count} in ${seconds.toFixed(1)} s (${rate} fps)`);
      return count;
    }
    if (now - startedAt > budgetMs)
      throw new Error(
        `${label}: too slow, frame ${count} of ${target} after ${((now - startedAt) / 1000).toFixed(1)} s ` +
          `(began at frame ${first}; budget ${budgetMs / 1000} s)`,
      );
    if (count > last) {
      last = count;
      lastRise = now;
    } else if (now - lastRise > stallMs) {
      throw new Error(
        `${label}: stalled at frame ${count} of ${target}; no new frame for ${stallMs} ms, ` +
          `${((now - startedAt) / 1000).toFixed(1)} s after the wait began at frame ${first}`,
      );
    }
    if (now - lastPrint >= 15000) {
      lastPrint = now;
      console.log(`[frames] ${label}: frame ${count} of ${target} at +${((now - startedAt) / 1000).toFixed(1)} s`);
    }
    await new Promise((done) => setTimeout(done, 250));
  }
}
