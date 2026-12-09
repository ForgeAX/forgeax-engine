import assert from 'node:assert/strict';
import { createBrowserCapture, type PlayContext } from '@forgeax/engine/devkit';

interface GameReadState {
  readonly phase: string;
  readonly speed: number;
  readonly elapsed: number;
}

export default async function playthrough(play: PlayContext) {
  await play.step('start', () => play.mouse.click([0.5, 0.8]));
  const running = await play.waitFor<GameReadState>((s) => s.phase === 'playing');
  await play.keyboard.hold('KeyW', (s) => (s as GameReadState).speed > 12);
  await play.screenshot('running');
  await play.reload();
  const afterReload = (await play.state()) as GameReadState;
  assert.equal(afterReload.phase, 'menu');
  return { elapsed: running.elapsed };
}

export async function runCustomCaptureSession(projectRoot: string) {
  const browser = createBrowserCapture(projectRoot);
  const session = await browser.open({
    backend: 'auto',
    deterministic: true,
    requireUi: true,
    outputDir: 'artifacts/playthrough/boss-flow',
  });
  try {
    const { page } = session;
    await page.getByRole('button', { name: 'Start' }).click();
    const spawn = await session.capture('spawn');
    await page.keyboard.press('KeyW');
    const arena = await session.capture('arena');
    return { report: session.reportPath, captures: [spawn, arena] };
  } finally {
    await session.close();
    await browser.close();
  }
}
