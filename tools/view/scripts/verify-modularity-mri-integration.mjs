import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const root = resolve(process.env.FORGEAX_VIEW_ENGINE_SOURCE_ROOT ?? resolve(import.meta.dirname, '../../..'));
const toolRoot = resolve(process.env.FORGEAX_VIEW_TOOL_PACKAGE ?? resolve(root, 'tools/view'));
const engineRoot = resolve(process.env.FORGEAX_VIEW_ENGINE_PACKAGE ?? resolve(root, 'packages/engine'));
const output = resolve(
  process.env.FORGEAX_MRI_EVIDENCE_ROOT ??
    process.env.FORGEAX_EVIDENCE_DIR ??
    resolve(tmpdir(), 'forgeax-modularity-mri-evidence'),
);

const engineManifest = JSON.parse(await readFile(resolve(engineRoot, 'package.json'), 'utf8'));
const engineEntry = (name) => {
  const entry = engineManifest.exports[`./${name}`] ?? engineManifest.exports['./*'];
  const target = (typeof entry === 'string' ? entry : entry.import).replaceAll('*', name);
  return pathToFileURL(resolve(engineRoot, target)).href;
};
const linuxBrowserLaunch = JSON.parse(await readFile(resolve(root, 'scripts/ci/browser-launch.json'), 'utf8'));

const { runUnifiedCli } = await import(engineEntry('devkit'));
const { connectViewWorkspace } = await import(
  pathToFileURL(resolve(toolRoot, 'dist/modules/workspace/resident.mjs')).href
);

await mkdir(output, { recursive: true });
const workspaceRoot = await mkdtemp(resolve(tmpdir(), 'mri-view-workspace-'));
const gameRoot = await mkdtemp(resolve(tmpdir(), 'mri-view-game-'));
const pageErrors = [];
const checks = [];
let browser;
let client;
let backendStarted = false;

function record(name, detail) {
  checks.push({ name, ok: true, ...(detail === undefined ? {} : { detail }) });
  console.log(`[ok] ${name}`);
}

async function cli(args, cwd = workspaceRoot) {
  const result = await runUnifiedCli([...args, '--root', cwd, '--json']);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  if (Math.abs(bytes) < 1024) return `${Math.round(bytes)} B`;
  if (Math.abs(bytes) < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function setTheme(page, theme) {
  await page.evaluate((next) => {
    document.documentElement.dataset.theme = next;
    localStorage.setItem('forgeax-view-theme', next);
  }, theme);
  await page.waitForTimeout(300);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function setLocale(page, locale) {
  await page.getByRole('button', { name: /^(Language|语言)$/ }).click();
  await page.getByRole('menuitem', { name: locale === 'en' ? 'English' : '简体中文', exact: true }).click();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function openMriTab(page) {
  await page.locator('[role="tab"][data-page-id="page-modularity-mri"]').click();
  await page.locator('.fx-mri').waitFor({ state: 'visible', timeout: 20_000 });
}

try {
  for (const directory of [workspaceRoot, gameRoot]) {
    await mkdir(resolve(directory, 'node_modules/@forgeax'), { recursive: true });
    await symlink(engineRoot, resolve(directory, 'node_modules/@forgeax/engine'));
    await writeFile(
      resolve(directory, 'package.json'),
      JSON.stringify({
        name: 'mri-view-integration-proof',
        type: 'module',
        dependencies: { '@forgeax/engine': '*' },
      }),
    );
  }
  const template = resolve(root, 'templates/game-3d');
  await cp(resolve(template, 'assets'), resolve(gameRoot, 'assets'), { recursive: true });
  await cp(resolve(template, 'forge.json'), resolve(gameRoot, 'forge.json'));
  await cli(['project', 'engine', 'use-local', root], gameRoot);

  await cli(['backend', 'start', '--host-pack', resolve(toolRoot, 'host.pack.json')]);
  backendStarted = true;
  const state = await cli(['view', 'start']);
  const bootstrap = await fetch(new URL('/__forgeax/view/bootstrap', state.url)).then((r) => r.json());
  client = await connectViewWorkspace({
    endpoint: bootstrap.endpoint,
    token: bootstrap.token,
    clientId: 'mri-view-integration',
  });
  await client.transport.request('engine.workspace.call', {
    operation: 'engine.project.open',
    args: { root: gameRoot },
  });

  browser = await chromium.launch({
    ...(process.env.FORGEAX_BROWSER_EXECUTABLE
      ? { executablePath: process.env.FORGEAX_BROWSER_EXECUTABLE }
      : { channel: process.env.FORGEAX_CHROME_CHANNEL ?? linuxBrowserLaunch.channel }),
    headless: true,
    args: [
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      '--disable-features=MacAppCodeSignClone',
      ...(process.platform === 'linux' ? [...linuxBrowserLaunch.args, '--use-angle=swiftshader'] : []),
    ],
    chromiumSandbox: true,
  });

  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const wsAnalyzeReadsBeforeOpen = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('websocket', (ws) => {
    ws.on('framesent', (frame) => {
      if (typeof frame.payload === 'string' && frame.payload.includes('engine.diagnostics.analyze.read')) {
        wsAnalyzeReadsBeforeOpen.push(frame.payload);
      }
    });
  });
  await page.addInitScript(() => {
    localStorage.setItem('forgeax.view.locale', 'en');
    localStorage.setItem('forgeax-view-theme', 'dark');
  });

  await page.goto(state.url, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => globalThis.__forgeaxViewReady?.mounted, undefined, { timeout: 30_000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const mountedBeforeClick = await page.evaluate(() => Boolean(document.querySelector('.fx-mri')));
  assert.equal(mountedBeforeClick, false, 'MRI panel must stay unmounted before its tab is opened');
  assert.equal(wsAnalyzeReadsBeforeOpen.length, 0, 'Cold start must send zero analyze.read requests before opening MRI');
  record('lazy-cold-start-zero-analyze-read');
  await openMriTab(page);

  const mri = page.locator('.fx-mri');
  await mri.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('.fx-mri')?.dataset.mriStatus === 'empty');
  record('cold-empty-state');

  // Verify target switch disables runtime probe for non-browser targets.
  const targetSelect = mri.locator('header select');
  const runtimeCheckbox = mri.locator('header input[type="checkbox"]');
  assert.equal(await runtimeCheckbox.isDisabled(), false);
  await targetSelect.selectOption('wechat');
  assert.equal(await runtimeCheckbox.isDisabled(), true);
  await targetSelect.selectOption('native');
  assert.equal(await runtimeCheckbox.isDisabled(), true);
  await targetSelect.selectOption('browser');
  assert.equal(await runtimeCheckbox.isDisabled(), false);
  record('target-runtime-toggle-gating');

  // Start real backend analysis, test busy guard + non-blocking tab switch + completion.
  await mri.locator('[data-mri-run="true"]').click();
  await mri.getByRole('button', { name: 'Cancel', exact: true }).waitFor({ state: 'visible', timeout: 10_000 });

  let busyErr;
  try {
    await client.transport.request('engine.workspace.call', {
      operation: 'engine.diagnostics.analyze.run',
      args: { target: 'browser', runtime: false },
    });
  } catch (err) {
    busyErr = err;
  }
  const busyText = JSON.stringify(busyErr ?? {}, (_k, v) =>
    v instanceof Error ? { name: v.name, message: v.message, ...v } : v,
  );
  const busyCode =
    busyErr?.detail?.failure?.detail?.payload?.code ??
    busyErr?.detail?.failure?.detail?.code ??
    busyErr?.detail?.code ??
    busyErr?.code;
  assert.ok(
    busyCode === 'analyze-busy' || /analyze-busy/.test(busyText),
    `Expected analyze-busy while analysis is running, got: ${busyText}`,
  );
  record('single-flight-analyze-busy', { busyCode, outerCode: busyErr?.code });

  // Switch to Scene tab while analysis runs to confirm UI stays responsive.
  await page.locator('[role="tab"][data-page-id="page-scene"]').click();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await openMriTab(page);
  record('non-blocking-tab-switch');

  await page.waitForFunction(
    () => document.querySelector('.fx-mri')?.dataset.mriStatus === 'loaded',
    undefined,
    { timeout: 180_000 },
  );
  const browserCachePath = resolve(gameRoot, '.forgeax', 'modularity-mri', 'browser.json');
  const cacheStat = await stat(browserCachePath);
  assert.ok(cacheStat.size > 100);
  const report = JSON.parse(await readFile(browserCachePath, 'utf8'));
  assert.equal(report.schemaVersion, 'forgeax-modularity-mri/1');
  const renderedTotalRaw = await mri.locator('[data-mri-kpi="total-raw"]').innerText();
  assert.equal(renderedTotalRaw.trim(), formatBytes(report.summary.totalRawBytes));
  record('real-backend-analyze-and-cache', {
    bytes: cacheStat.size,
    totalRawBytes: report.summary.totalRawBytes,
    totalPlugins: report.architecture?.coverage?.totalPlugins,
  });

  // Reload to verify automatic cache restoration.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => globalThis.__forgeaxViewReady?.mounted, undefined, { timeout: 30_000 });
  await openMriTab(page);
  await page.waitForFunction(() => document.querySelector('.fx-mri')?.dataset.mriStatus === 'loaded');
  record('cache-restored-on-reload');

  // Switching to an uncached target must immediately clear the previous report (no stale browser data).
  await mri.locator('header select').selectOption('wechat');
  await page.waitForFunction(() => document.querySelector('.fx-mri')?.dataset.mriStatus === 'empty');
  assert.equal(await mri.locator('[data-mri-kpi="total-raw"]').count(), 0);
  await mri.locator('header select').selectOption('browser');
  await page.waitForFunction(() => document.querySelector('.fx-mri')?.dataset.mriStatus === 'loaded');
  record('target-switch-clears-stale-report');

  // Verify Plugins KPI breakdown sums strictly to totalPlugins.
  const pluginsNote = await mri.locator('[data-mri-kpi="plugins-note"]').innerText();
  const noteSum = [...pluginsNote.matchAll(/\d+/g)].reduce((sum, match) => sum + Number(match[0]), 0);
  assert.equal(noteSum, report.architecture.coverage.totalPlugins, `Expected KPI note "${pluginsNote}" to sum to ${report.architecture.coverage.totalPlugins}`);
  record('plugins-kpi-sum-matches-total', { pluginsNote, totalPlugins: report.architecture.coverage.totalPlugins });

  // Toggle Treemap Files <-> Packages.
  await mri.locator('[data-mri-treemap="files"]').waitFor({ state: 'visible' });
  await mri.locator('[data-mri-treemap-toggle="packages"]').click();
  await mri.locator('[data-mri-treemap="packages"]').waitFor({ state: 'visible' });
  await mri.locator('[data-mri-treemap-toggle="files"]').click();
  await mri.locator('[data-mri-treemap="files"]').waitFor({ state: 'visible' });
  record('treemap-toggle');

  // Capture Overview dark & light desktop screenshots.
  await setTheme(page, 'dark');
  await page.screenshot({ path: resolve(output, 'mri-overview-dark-1440.png') });
  await setTheme(page, 'light');
  await page.screenshot({ path: resolve(output, 'mri-overview-light-1440.png') });

  // Topology checks + focused edges + screenshots.
  await mri.locator('[data-mri-tab="topology"]').click();
  await mri.locator('[data-mri-view="topology"]').waitFor({ state: 'visible' });
  const coverageAttr = await mri.locator('[data-mri-coverage-total]').getAttribute('data-mri-coverage-total');
  assert.equal(Number(coverageAttr), report.architecture.coverage.totalPlugins);
  const activeMatrixTarget = await mri.locator('[data-mri-matrix-active="true"]').getAttribute('data-mri-matrix-target');
  assert.equal(activeMatrixTarget, 'browser-webgpu');

  const pluginWithRelations = report.architecture.plugins.find(
    (p) => (p.dependsOn?.length ?? 0) > 0 || Boolean(p.fallbackGroup),
  );
  assert.ok(pluginWithRelations, 'expected at least one plugin with dependsOn or fallbackGroup');
  await mri.locator(`[data-mri-plugin="${pluginWithRelations.id}"]`).click();
  await mri.locator('[data-mri-inspector="plugin"]').waitFor({ state: 'visible' });
  const edgeCount = Number(await mri.locator('[data-mri-edge-count]').getAttribute('data-mri-edge-count'));
  assert.ok(edgeCount > 0, `expected focused edges for ${pluginWithRelations.id}, got ${edgeCount}`);
  record('topology-dynamic-count-and-focused-edges', {
    totalPlugins: report.architecture.coverage.totalPlugins,
    selectedPlugin: pluginWithRelations.id,
    edgeCount,
  });

  // Bilingual retention test (search input + selected plugin preserved).
  const topoSearch = mri.locator('[data-mri-view="topology"] input[type="search"]');
  await topoSearch.fill(pluginWithRelations.id.slice(0, 10));
  await page.evaluate(() => {
    globalThis.__mriSearchRef = document.querySelector('[data-mri-view="topology"] input[type="search"]');
  });
  await setLocale(page, 'zh');
  await mri.getByRole('tab', { name: '插件拓扑', exact: true }).waitFor({ state: 'visible' });
  const retained = await page.evaluate(() => {
    const input = document.querySelector('[data-mri-view="topology"] input[type="search"]');
    return input === globalThis.__mriSearchRef;
  });
  assert.equal(retained, true, 'locale change must retain search DOM node and report state');
  assert.equal(await topoSearch.inputValue(), pluginWithRelations.id.slice(0, 10));
  record('locale-switch-state-retention');

  await setTheme(page, 'dark');
  await page.screenshot({ path: resolve(output, 'mri-topology-zh-dark-1440.png') });
  await setLocale(page, 'en');
  await topoSearch.fill('');
  await mri.locator('[data-mri-plugin="' + pluginWithRelations.id + '"]').click();
  await page.screenshot({ path: resolve(output, 'mri-topology-dark-1440.png') });
  await setTheme(page, 'light');
  await page.screenshot({ path: resolve(output, 'mri-topology-light-1440.png') });

  // Attribution & Pull Chain checks + screenshots.
  await mri.locator('[data-mri-tab="attribution"]').click();
  await mri.locator('[data-mri-view="attribution"]').waitFor({ state: 'visible' });
  const bundledCap = report.capabilities.find((c) => c.status === 'bundled' && (c.pullChain?.hops?.length ?? 0) > 0);
  if (bundledCap) {
    await mri.locator(`[data-mri-row="cap:${bundledCap.id}"]`).click();
    await mri.locator('[data-mri-inspector="capability"] [data-mri-pull-chain="true"]').waitFor({ state: 'visible' });
  }
  await mri.locator('[data-mri-attr-tab="packages"]').click();
  const usedPkg = report.packages.find((p) => p.used && (p.pullChain?.hops?.length ?? 0) > 0);
  if (usedPkg) {
    await mri.locator(`[data-mri-row="pkg:${usedPkg.name}"]`).click();
    await mri.locator('[data-mri-inspector="package"] [data-mri-pull-chain="true"]').waitFor({ state: 'visible' });
  }
  await setTheme(page, 'dark');
  await page.screenshot({ path: resolve(output, 'mri-attribution-dark-1440.png') });
  await setTheme(page, 'light');
  await page.screenshot({ path: resolve(output, 'mri-attribution-light-1440.png') });
  await mri.locator('[data-mri-attr-tab="files"]').click();
  const fileWithTopMods = report.files.find((f) => (f.topModules?.length ?? 0) > 0);
  if (fileWithTopMods) {
    await mri.locator(`[data-mri-row="file:${fileWithTopMods.path}"]`).click();
    await mri.locator('[data-mri-inspector="file"] [data-mri-top-modules="true"]').waitFor({ state: 'visible' });
  }
  record('attribution-pull-chains-and-top-modules', {
    cap: bundledCap?.id,
    pkg: usedPkg?.name,
    file: fileWithTopMods?.path,
  });

  // Corrupt JSON import must show structured error and retain previous report.
  await mri.locator('input[type="file"]').setInputFiles({
    name: 'bad.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"schemaVersion":"invalid/0"}'),
  });
  await mri.locator('[data-mri-error="analyze-invalid-report"]').waitFor({ state: 'visible' });
  assert.equal(await mri.getAttribute('data-mri-status'), 'loaded');
  await mri.getByRole('button', { name: 'Dismiss', exact: true }).click();
  record('corrupt-json-rejected-retains-report');

  // Verify duplicate warnings vs fallback peers + custom (name) WASM badge via deterministic offline import.
  const synthetic = structuredClone(report);
  synthetic.summary.duplicateModuleWarnings = ['duplicate: example-heavy-lib (2 copies)'];
  synthetic.summary.fallbackPeers = [
    {
      fallbackGroup: 'render-backend',
      stem: 'render_wasm_bg.wasm',
      peers: [{ path: 'webgpu/render_wasm_bg.wasm', rawBytes: 1024 }],
      reason: 'fallback-peer',
    },
  ];
  synthetic.wasm = [
    {
      path: 'assets/debug-sample.wasm',
      rawBytes: 1024,
      gzipBytes: 512,
      debugNameBytes: 128,
      sections: [
        { id: 10, name: 'code', rawBytes: 896, sharePct: 87.5 },
        { id: 0, name: 'custom (name)', rawBytes: 128, sharePct: 12.5 },
      ],
    },
  ];
  await mri.locator('input[type="file"]').setInputFiles({
    name: 'synthetic-warnings.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(synthetic)),
  });
  await mri.locator('[data-mri-tab="overview"]').click();
  await mri.locator('[data-mri-duplicates="true"]').waitFor({ state: 'visible' });
  await mri.locator('[data-mri-fallback-peers="true"]').waitFor({ state: 'visible' });
  assert.match(await mri.locator('[data-mri-wasm="true"]').innerText(), /custom \(name\): 128 B/);
  record('warnings-fallback-peers-and-wasm-debug-badge');

  // Cancel real in-flight analysis and confirm previous report survives.
  await mri.locator('[data-mri-run="true"]').click();
  const cancelBtn = mri.getByRole('button', { name: 'Cancel', exact: true });
  await cancelBtn.waitFor({ state: 'visible', timeout: 10_000 });
  await cancelBtn.click();
  await mri.locator('[data-mri-error="analyze-aborted"]').waitFor({ state: 'visible', timeout: 15_000 });
  assert.equal(await mri.getAttribute('data-mri-status'), 'loaded');
  await mri.getByRole('button', { name: 'Dismiss', exact: true }).click();
  record('cancel-preserves-previous-report');

  // Restore real report before narrow screenshots so screenshots reflect real game-3d data.
  await mri.locator('input[type="file"]').setInputFiles(browserCachePath);
  await page.waitForFunction(
    () => !document.querySelector('[data-mri-duplicates]')?.textContent?.includes('example-heavy-lib'),
  );
  await setTheme(page, 'dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.screenshot({ path: resolve(output, 'mri-narrow-390.png') });
  await mri.locator('[data-mri-tab="topology"]').click();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.screenshot({ path: resolve(output, 'mri-topology-narrow-390.png') });
  record('narrow-screenshots');

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  await writeFile(
    resolve(output, 'verification.json'),
    JSON.stringify({ ok: true, chromiumSandbox: true, pageErrors, checks }, null, 2),
  );
  console.log(JSON.stringify({ ok: true, output, checkCount: checks.length }));
} catch (error) {
  for (const p of browser?.contexts().flatMap((c) => c.pages()) ?? []) {
    await p.screenshot({ path: resolve(output, 'failure.png') }).catch(() => undefined);
  }
  await writeFile(
    resolve(output, 'verification.json'),
    JSON.stringify({ ok: false, error: String(error), pageErrors, checks }, null, 2),
  );
  throw error;
} finally {
  await browser?.close().catch(() => undefined);
  await client?.dispose?.().catch?.(() => undefined);
  if (backendStarted) {
    await runUnifiedCli(['backend', 'stop', '--root', workspaceRoot, '--json']).catch(() => undefined);
  }
  await rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined);
  await rm(gameRoot, { recursive: true, force: true }).catch(() => undefined);
}
