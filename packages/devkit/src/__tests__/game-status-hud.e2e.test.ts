// @perf-budget-skip: generated Host DOM/layout contract; no GPU qualification.
import { existsSync } from 'node:fs';
import { resolveLoadProgressLabels } from '@forgeax/engine-types';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { hostStartupDocument, hostStartupScript } from '../host/startup-source.js';

it('shows English version and completed-frame diagnostics without intercepting game input', async () => {
  const executablePath = [
    process.env.FORGEAX_BROWSER_EXECUTABLE,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    chromium.executablePath(),
  ].find((path): path is string => path !== undefined && existsSync(path));
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    chromiumSandbox: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setContent(
      hostStartupDocument('Game', undefined, {
        game: '123456abcdef',
        engine: 'abcdef123456',
      }),
    );
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 720 });
      const title = await page.getByRole('heading', { name: 'Game' }).boundingBox();
      const brand = await page.getByText('ForgeAX', { exact: true }).boundingBox();
      const bar = await page.getByRole('progressbar').boundingBox();
      if (!title || !brand || !bar) throw new Error('Missing startup cover');
      // A centered box can have an odd number of Chromium layout units.
      const layoutUnit = 1 / 64;
      expect(Math.abs(title.x + title.width / 2 - width / 2)).toBeLessThanOrEqual(layoutUnit);
      expect(Math.abs(title.y + title.height / 2 - 360)).toBeLessThanOrEqual(layoutUnit);
      expect(brand.y).toBeGreaterThan(title.y + title.height);
      expect(bar.y).toBeGreaterThan(brand.y + brand.height);
      expect(
        await page
          .locator('#forgeax-loading-logo')
          .evaluate((img: HTMLImageElement) => img.naturalWidth),
      ).toBeGreaterThan(0);
    }
    await page.addScriptTag({
      content: `
      const startup = ${hostStartupScript()};
      startup.bindSession('game', 'webgpu');
      startup.prepare();
      const canvas = document.querySelector('#app');
      const detail = { frameId: 1, deviceGeneration: 1, presentation: 'ready', worldIdentity: 'game' };
      canvas.dispatchEvent(new CustomEvent('forgeax:frame-submitted', { detail }));
      canvas.dispatchEvent(new CustomEvent('forgeax:frame-completed', { detail }));
    `,
    });
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 720 });
      const hud = page.locator('#forgeax-status');
      await hud.waitFor({ state: 'visible' });
      expect(await hud.textContent()).toMatch(
        /^Game 123456abcdef \| Engine abcdef123456 \| WebGPU \| Render FPS /,
      );
      const layout = await hud.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
          left: bounds.left,
          bottom: innerHeight - bounds.bottom,
          right: bounds.right,
          border: style.borderTopWidth,
          background: style.backgroundColor,
          padding: style.padding,
          font: style.fontSize,
          opacity: style.opacity,
          input: document.elementFromPoint(bounds.left + 1, bounds.top + 1)?.id,
        };
      });
      expect(layout).toMatchObject({
        left: 4,
        bottom: 4,
        border: '0px',
        background: 'rgba(0, 0, 0, 0)',
        padding: '0px',
        font: '10px',
        opacity: '0.5',
        input: 'app',
      });
      expect(layout.right).toBeLessThanOrEqual(width - 4);
    }
  } finally {
    await browser.close();
  }
});

it('keeps the bottom progress bar pinned while showing slow Reload under the title after 60s', async () => {
  const executablePath = [
    process.env.FORGEAX_BROWSER_EXECUTABLE,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    chromium.executablePath(),
  ].find((path): path is string => path !== undefined && existsSync(path));
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    chromiumSandbox: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T00:00:01Z'));
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setContent(hostStartupDocument('Forest Quest'));
    await page.addScriptTag({
      content: `
      const startup = ${hostStartupScript()};
      startup.bindSession('game');
      startup.progress({ percent: 42, activity: 'Loading assets', detail: 'world.pack' });
    `,
    });

    const readGeometry = () =>
      page.evaluate(() => {
        const rect = (selector: string) => {
          const el = document.querySelector<HTMLElement>(selector);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            top: Math.round(r.top),
            bottom: Math.round(r.bottom),
            left: Math.round(r.left),
            right: Math.round(r.right),
            width: Math.round(r.width),
            height: Math.round(r.height),
            display: getComputedStyle(el).display,
          };
        };
        return {
          title: rect('#forgeax-loading-title'),
          slow: rect('#forgeax-loading-slow'),
          reload: rect('#forgeax-loading-reload'),
          brand: rect('#forgeax-loading-brand'),
          logo: rect('#forgeax-loading-logo'),
          summary: rect('#forgeax-loading-summary'),
          progress: rect('#forgeax-loading-progress'),
        };
      });

    const before = await readGeometry();
    expect(before.brand?.width).toBeGreaterThan(0);
    expect(before.logo?.width).toBeGreaterThan(0);
    expect(before.summary?.width).toBeGreaterThan(0);
    expect(before.progress?.width).toBeGreaterThan(0);
    expect(before.slow?.display).toBe('none');
    expect(before.reload?.display).toBe('none');

    await page.clock.fastForward(59_999);
    const almostSlow = await readGeometry();
    expect(almostSlow.slow?.display).toBe('none');
    expect(almostSlow.reload?.display).toBe('none');

    await page.clock.fastForward(1);
    const after = await readGeometry();
    expect(after.slow?.display).toBe('block');
    expect(after.reload?.display).not.toBe('none');
    expect(after.reload?.width).toBeGreaterThan(0);
    expect(after.reload?.height).toBeGreaterThan(0);
    expect(after.title?.top).toBe(before.title?.top);
    expect(after.progress?.top).toBe(before.progress?.top);
    expect(after.progress?.bottom).toBe(before.progress?.bottom);
    expect(after.slow?.top).toBeGreaterThanOrEqual(after.title?.bottom ?? 0);
    expect(after.reload?.top).toBeGreaterThanOrEqual(after.slow?.bottom ?? 0);
    expect(after.reload?.bottom).toBeLessThanOrEqual(after.progress?.top ?? 0);
  } finally {
    await browser.close();
  }
});

it.each([
  'en',
  'zh-CN',
])('keeps startup diagnostics expanded and copies the structured failure (%s)', async (lang) => {
  const labels = resolveLoadProgressLabels({ lang });
  const executablePath = [
    process.env.FORGEAX_BROWSER_EXECUTABLE,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    chromium.executablePath(),
  ].find((path): path is string => path !== undefined && existsSync(path));
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    chromiumSandbox: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 720 } });
    await page.setContent(hostStartupDocument('Game', labels));
    await page.addScriptTag({
      content: `
        const host = {
          document, events: window, reducedMotion: true,
          surface: () => document.querySelector('#app'),
          now: () => performance.now(), visible: () => true, reload: () => {},
          clipboard: {
            writeText: text => document.documentElement.dataset.copiedDiagnostics = text,
          },
        };
        const startup = ${hostStartupScript(true, 'host', labels)};
        startup.bindSession('game');
        startup.prepare();
        startup.fail({
          name: 'Error', code: 'game-bundle-load-failed',
          message: 'engine code download failed',
          detail: { phase: 'engine-code' },
        });
      `,
    });

    const fatal = page.locator('#forgeax-fatal');
    expect(await fatal.isVisible()).toBe(true);
    expect(await fatal.locator('details').count()).toBe(0);
    expect(await page.locator('#forgeax-fatal-details').textContent()).toContain(
      'detail.phase: engine-code',
    );
    expect(await page.locator('#forgeax-fatal-message').textContent()).toBe(
      labels.host.startupFailed,
    );
    expect(await page.locator('#forgeax-fatal-copy').textContent()).toBe(
      labels.host.copyDiagnostics,
    );
    await page.locator('#forgeax-fatal-copy').click();
    await page.waitForFunction(
      (expected) => document.querySelector('#forgeax-fatal-copy-status')?.textContent === expected,
      labels.host.diagnosticsCopied,
    );
    const copied = await page.evaluate(
      () => document.documentElement.dataset.copiedDiagnostics ?? '',
    );
    expect(copied).toContain('game-bundle-load-failed');
    expect(copied).toContain('engine code download failed');
    expect(copied).toContain('detail.phase: engine-code');
  } finally {
    await browser.close();
  }
});

it('admits gameplay when submitted and completed frame receipts cross an open shadow root', async () => {
  const executablePath = [
    process.env.FORGEAX_BROWSER_EXECUTABLE,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    chromium.executablePath(),
  ].find((path): path is string => path !== undefined && existsSync(path));
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    chromiumSandbox: true,
  });
  try {
    const page = await browser.newPage();
    await page.setContent(hostStartupDocument('Game'));
    await page.addScriptTag({
      content: `
        const state = globalThis.__shadowStartupState = { inputEnabled: false };
        const host = { document, events: window, surface: () => undefined,
          now: () => performance.now(), visible: () => true, reducedMotion: true,
          reload: () => {} };
        const startup = globalThis.__shadowStartup = ${hostStartupScript(true, 'host')};
        startup.bindInput(enabled => { state.inputEnabled = enabled; });
        startup.bindSession('shadow-game');
        startup.prepare();
        const rootHost = document.createElement('div');
        const shadow = rootHost.attachShadow({ mode: 'open' });
        const canvas = document.querySelector('#app');
        shadow.append(canvas);
        document.body.append(rootHost);
        const detail = { frameId: 1, deviceGeneration: 1,
          presentation: 'ready', worldIdentity: 'shadow-game' };
        canvas.dispatchEvent(new CustomEvent('forgeax:frame-submitted', {
          detail, composed: true,
        }));
        canvas.dispatchEvent(new CustomEvent('forgeax:frame-completed', {
          detail, composed: true,
        }));
      `,
    });

    await expect
      .poll(() => page.evaluate(() => Reflect.get(globalThis, '__shadowStartupState').inputEnabled))
      .toBe(true);
    await page.evaluate(() => Reflect.get(globalThis, '__shadowStartup').destroy());
  } finally {
    await browser.close();
  }
});
