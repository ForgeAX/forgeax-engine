// Start the official local preview and a private hardware browser using the
// workspace renderer benchmark's presentation policy. No game clock overrides.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const manifest = require.resolve('@forgeax/engine/package.json');
const cli = resolve(dirname(manifest), require(manifest).bin.forgeax);
const root = fileURLToPath(new URL('../', import.meta.url));

export async function previewPerformance(size = '1920x1080') {
  const match = /^(\d+)x(\d+)$/.exec(size);
  if (!match) throw Error('Expected a viewport such as 1920x1080.');
  const width = Number(match[1]),
    height = Number(match[2]);
  if (width < 960 || height < 540 || width > 7680 || height > 4320)
    throw Error('Viewport must be between 960x540 and 7680x4320.');

  const server = spawn(process.execPath, [cli, 'project', 'preview', '--port', '0', '--json'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: server.stdout });
  let browser;
  const close = async () => {
    if (server.exitCode === null && !server.killed) server.kill('SIGTERM');
    await browser?.close();
  };
  try {
    const next = await lines[Symbol.asyncIterator]().next();
    if (next.done) throw Error('The ForgeAX preview exited before reporting a URL.');
    const result = JSON.parse(next.value);
    if (!result.ok) throw Error(JSON.stringify(result.error));
    const url = new URL(result.value.urls.local[0]);
    url.searchParams.set('forgeax-gpu-pass-timing', '1');
    const channel =
      process.env.FORGEAX_BROWSER_CHANNEL ??
      (process.platform === 'darwin' && existsSync('/Applications/Google Chrome Beta.app')
        ? 'chrome-beta'
        : undefined);
    browser = await chromium.launch({
      headless: false,
      chromiumSandbox: true,
      channel,
      args: ['--disable-frame-rate-limit', '--disable-gpu-vsync'],
    });
    const page = await browser.newPage({
      viewport: { width, height },
      deviceScaleFactor: 1,
    });
    page.once('close', close);
    browser.once('disconnected', () => {
      if (!server.killed) server.kill('SIGTERM');
    });
    server.once('exit', () => void browser.close());
    await page.goto(url.href);
    await page.waitForFunction(
      () => globalThis.__vcUeController?.details().view?.historyUsed,
      null,
      { timeout: 60000 },
    );
    return { page, close };
  } catch (error) {
    await close();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { page, close } = await previewPerformance(process.argv[2]);
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
  console.log('VC UE5 · ' + (process.argv[2] ?? '1920x1080') + ' · ' + page.url());
  if (!page.isClosed()) await once(page, 'close');
}
