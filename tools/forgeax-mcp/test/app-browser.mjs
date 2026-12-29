import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { collectViewBackendDiagnostics, streamViewBackendTimings } from '../../../scripts/ci/view-backend-diagnostics.mjs';
import { installTestCanvasBudget } from '../../../scripts/test/browser-canvas-budget.mjs';
import { reduceTestProject } from '../../../scripts/test/reduce-test-project.mjs';
import testQuality from '../../../scripts/test/render-quality.json' with { type: 'json' };
import { assertNoRuntimeFailure, assertRenderBudget, assertScenePixels, readReadyCompletedFrame, waitForViewProjectReady } from './app/acceptance.mjs';
import { probeRuntimeVase } from '../../../scripts/template-probes/game-3d/runtime-vase-probe.mjs';
import { installRuntimeVase } from '../../../scripts/template-probes/game-3d/runtime-vase/install.mjs';
const sourceProject = resolve(process.argv[2]);
const engine = resolve(import.meta.dirname, '../../..');
const evidence = resolve(process.argv[3] ?? '/tmp/forgeax-mcp-app-browser');
const renderBudget = process.env.FORGEAX_BROWSER_CI_LIGHTWEIGHT === '1' ? testQuality.viewport : undefined;
await mkdir(evidence, { recursive: true });
const temp = await mkdtemp(join(tmpdir(), 'forgeax-app-consumer-'));
const project = join(temp, 'game-3d');
await cp(sourceProject, project, {
  recursive: true,
  filter: (path) => !['node_modules', '.forgeax', '.git'].includes(path.split('/').at(-1)),
});
if (process.env.FORGEAX_BROWSER_CI_LIGHTWEIGHT === '1') {
  // Drops the Engine Content library unless the project's sources import it.
  await reduceTestProject(project, { omitEngineContent: true });
}
// The starter template no longer ships the runtime-pack demo; install the engine-owned one.
if (!existsSync(join(project, 'assets/runtime-vase'))) await installRuntimeVase(project);
await symlink(join(engine, 'node_modules'), join(project, 'node_modules'), 'dir');
const execute = promisify(execFile);
const records = [],
  errors = [],
  consoleErrors = [];
let browser, server, targetId;
let startupProfile;
const stopStartupProfile = async () => {
  if (!startupProfile) return;
  const session = startupProfile;
  startupProfile = undefined;
  try {
    const { profile } = await session.send('Profiler.stop');
    await writeFile(join(evidence, 'play-startup.cpuprofile'), JSON.stringify(profile));
  } finally {
    await session.detach();
  }
};
let hostAdmissions = 0;
let documentRequests = 0;
let replacingBackend = false;
let retiringSessionTransport = false;
const backendStarts = [];
const backendTimingLines = new Map();
let replacementStartedAt;
function recordBackendReplacement(stage) {
  const record = { stage, at: new Date().toISOString(), elapsedMs: Math.round(performance.now() - replacementStartedAt) };
  records.push({ backendReplacement: record });
  console.error('[forgeax.view-backend-replacement]', JSON.stringify(record));
}
function emitBackendTimings() {
  for (const owner of backendStarts) {
    try {
      const files = collectViewBackendDiagnostics({ ...owner, outputDirectory: join(evidence, 'backend') });
      for (const file of files)
        backendTimingLines.set(file, streamViewBackendTimings(file, backendTimingLines.get(file)));
    } catch (error) { console.error('Workspace timing diagnostics:', String(error)); }
  }
}
async function cli(command, args = {}) {
  const startedAt = Date.now();
  const execution = execute(
    process.execPath,
    [
      join(engine, 'packages/engine/dist/bin/forgeax.mjs'),
      ...command.split(' '),
      '--root',
      project,
      '--json',
      ...(command === 'backend start'
        ? ['--host-pack', args.hostPack]
        : ['--input', JSON.stringify(args)]),
    ],
    {
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, FORGEAX_WORKSPACE_TIMING: '1' },
    },
  );
  if (command === 'backend start') backendStarts.push({ probePid: execution.child.pid, startedAt });
  let stdout;
  try {
    ({ stdout } = await execution);
  } catch (error) {
    records.push({ cli: command, ms: Date.now() - startedAt, failed: true,
      code: error.code, signal: error.signal, killed: error.killed,
      stdout: String(error.stdout ?? '').replace(/([?&](?:token|frontendTicket|forgeaxWorkspaceToken)=)[^&\s"'<>]+/g, '$1[redacted]').slice(-8000),
      stderr: String(error.stderr ?? '').replace(/([?&](?:token|frontendTicket|forgeaxWorkspaceToken)=)[^&\s"'<>]+/g, '$1[redacted]').slice(-8000) });
    throw error;
  }
  records.push({ cli: command, ms: Date.now() - startedAt });
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.value;
}
const client = new Client({ name: 'portable-view-acceptance', version: '1' });
try {
  await cli('backend start', { hostPack: resolve(import.meta.dirname, '../host.app.pack.json') });
  const marketplace = join(temp, 'marketplace');
  await execute(process.execPath, [
    resolve(import.meta.dirname, '../codex/create-local-plugin.mjs'),
    project,
    marketplace,
    '--root',
    project,
  ]);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(marketplace, 'plugins/forgeax-view-codex/src/codex-app-server.mjs'), project],
      cwd: temp,
    }),
  );
  await client.callTool({ name: 'forgeax_view_start', arguments: {} });
  const openingTool = (await client.listTools()).tools.find(tool => tool.name === 'forgeax_view_start');
  const carrier = (await client.readResource({ uri: openingTool._meta.ui.resourceUri })).contents[0].text;
  const result = await build({
    entryPoints: [resolve(import.meta.dirname, 'app/reference-host.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
  });
  const html = `<!doctype html><html><style>html,body{height:100%;margin:0}body{display:flex;flex-direction:column}iframe{flex:1;width:100%;border:0;min-height:0}pre{margin:0;max-height:80px;overflow:auto}</style><body><header>Browser reference host <button id="light">Light</button><button id="dark">Dark</button><button id="reopen">Reopen View</button><button id="restart">Restart backend</button><button id="close">Close App</button><output id="closed"></output></header><output id="opened"></output><pre id="draft"></pre><iframe id="app" sandbox="allow-scripts" allow="clipboard-write *"></iframe><script type="module">${result.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script></body></html>`;
  server = createServer(async (request, response) => {
    try {
      if (request.url === '/restart' && request.method === 'POST') {
        await cli('backend stop');
        recordBackendReplacement('backend-stopped');
        await cli('backend start', { hostPack: resolve(import.meta.dirname, '../host.app.pack.json') });
        recordBackendReplacement('backend-started');
        const opened = await client.callTool({ name: 'forgeax_view_start', arguments: {} });
        recordBackendReplacement('view-open-result');
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(opened));
        return;
      }
      if (request.url === '/tool' && request.method === 'POST') {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const params = JSON.parse(Buffer.concat(chunks));
        // Admit the real Preview after the View's first catalog observation.
        // Native hosts can schedule these realms at different speeds.
        if (params.arguments.action === 'host-open' && ++hostAdmissions === 2)
          await new Promise(resolve => setTimeout(resolve, 2000));
        if (params.arguments.action === 'document' && ++documentRequests === 4)
          await new Promise(resolve => setTimeout(resolve, 2000));
        const controller = new AbortController();
        response.once('close', () => {
          if (!response.writableEnded) controller.abort();
        });
        const started = performance.now();
        let value;
        try {
          value = await client.callTool(params, undefined, {
            signal: controller.signal,
            timeout: 30000,
          });
        } catch (error) {
          records.push({ action: params.arguments.action, at: new Date().toISOString(),
            connectionId: params.arguments.connectionId, generation: params.arguments.generation,
            service: params.arguments.service, operation: params.arguments.payload?.operation,
            failed: true, code: error?.code, causeCode: error?.cause?.code,
            message: String(error?.message ?? error).replace(/([?&](?:token|frontendTicket|forgeaxWorkspaceToken)=)[^&\s"'<>]+/g, '$1[redacted]'),
            ms: Math.round(performance.now() - started) });
          throw error;
        }
        if (params.arguments.action !== 'host-read')
          records.push({
            action: params.arguments.action,
            at: new Date().toISOString(),
            connectionId: params.arguments.connectionId ?? value.structuredContent?.connectionId,
            generation: params.arguments.generation ?? value.structuredContent?.generation,
            targetId: params.arguments.payload?.targetId,
            wireBytes: value.structuredContent?.bytes,
            decodedBytes: value.structuredContent?.decodedBytes,
            requestCount: params.arguments.requests?.length,
            url: params.arguments.url
              ? new URL(params.arguments.url).origin + new URL(params.arguments.url).pathname
              : undefined,
            service: params.arguments.service,
            operation: params.arguments.payload?.operation,
            resultError: value.isError ? value.content : undefined,
            ms: Math.round(performance.now() - started),
          });
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(value));
        return;
      }
      response.setHeader('content-type', 'text/html');
      if (request.url === '/carrier.html') response.setHeader('content-security-policy', "frame-src 'none'");
      response.end(request.url === '/carrier.html' ? carrier : html);
    } catch (error) {
      response.writeHead(500);
      response.end(String(error));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  browser = await chromium.launch({
    ...(process.env.FORGEAX_BROWSER_EXECUTABLE
      ? { executablePath: process.env.FORGEAX_BROWSER_EXECUTABLE }
      : { channel: process.env.FORGEAX_CHROME_CHANNEL ?? 'chrome' }),
    headless: false,
    args: [
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      // Linux software rendering shares the GPU process across View and Play.
      // Let this test's frame deadlines judge completion on the CI carrier.
      ...(process.platform === 'linux' &&
      process.env.CI === 'true' &&
      process.env.FORGEAX_BROWSER_GPU !== 'native'
        ? ['--disable-gpu-watchdog']
        : []),
    ],
    chromiumSandbox: true,
  });
  const native = await browser.newBrowserCDPSession();
  await native.send('Target.setDiscoverTargets', { discover: true });
  native.on('Target.targetCrashed', failure => {
    errors.push(`Native browser target crashed: ${failure.status} (${failure.errorCode})`);
    records.push({ nativeCrash: failure });
    console.error('MCP App native crash: ' + JSON.stringify(failure));
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  if (renderBudget) await installTestCanvasBudget(page.context(), renderBudget);
  records.push({ browserWorkload: { viewport: page.viewportSize(), renderBudget } });
  page.setDefaultTimeout(30000);
  // Each Play opens its own game session (Vite server, Pack production); on
  // Lavapipe runners that alone can exceed the 30 s UI default.
  const playSessionTimeout = { timeout: 120000 };
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('framedetached', frame => records.push({ frameDetached: frame.url().split('?')[0], at: Date.now() }));
  page.on('console', (message) => {
    if (message.type() === 'error' && !((replacingBackend || retiringSessionTransport) && message.text().includes('Host connection failed:')))
      consoleErrors.push(message.text());
    if (message.type() === 'error' || message.text().includes('stage:') || message.text().includes('[forgeax.play]'))
      records.push({ console: message.text().slice(0, 16000) });
  });
  console.error('MCP App stage: browser ready');
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const view = page.frameLocator('#app').frameLocator('#view');
  const initialPreviewDeadline = performance.now() + 180000;
  const hostDeadline = performance.now() + 60000;
  try {
    const iframe = await view.owner().elementHandle({ timeout: 60000 });
    const document = await iframe.contentFrame();
    assert.ok(document);
    await document.waitForFunction(
      () => globalThis.__forgeaxViewReady?.mounted?.transport?.connected === true,
      undefined, { timeout: Math.max(1, hostDeadline - performance.now()) });
    await iframe.dispose();
  } catch (error) {
    for (const frame of page.frames())
      records.push({
        frame: frame.url(),
        body: await frame
          .locator('body')
          .innerText()
          .catch(() => '?'),
        diagnostics: await frame
          .locator('pre')
          .allTextContents()
          .catch(() => []),
      });
    throw error;
  }
  console.error('MCP App stage: View connected');
  const hostDocument = await (await view.owner().elementHandle()).contentFrame();
  const initialHostState = await hostDocument.evaluate(() => {
    const mounted = globalThis.__forgeaxViewReady?.mounted;
    const client = mounted?.frontendHost?.context.get('viewOperationClient', false);
    const state = client?.projectSession?.getSnapshot();
    return { connected: mounted?.transport?.connected,
      project: state && { busy: state.busy, restoring: state.restoring, failed: state.error !== null,
        projectId: state.snapshot.project?.id, hasTarget: !!state.snapshot.projectTarget?.targetId },
      statuses: [...document.querySelectorAll('[role="status"]')].map(element => ({
        label: element.getAttribute('aria-label'), text: element.textContent,
        width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height,
      })) };
  });
  records.push({ initialHostState });
  console.error('MCP App initial Host state: ' + JSON.stringify(initialHostState));
  // Project service production publishes a target before its browser is running.
  // Keep those bounded phases separate and use the retained native owner, not
  // the header that also presents restoration.
  await waitForViewProjectReady(view, 'template-game-3d', initialPreviewDeadline, {
    startupTimeoutMs: 120000,
    onStage: state => records.push({ projectReadiness: state }),
  });
  const playCycle = async (cycle) => {
    const playStarted = performance.now();
    await view.locator('button[data-action="scene.play"]').click();
    const play = view.locator('iframe[data-forgeax-scene-play]');
    // Presentation stays transparent until native readiness; observe startup while attached.
    await play.waitFor({ state: 'attached', ...playSessionTimeout });
    const playDocument = await (await play.elementHandle()).contentFrame();
    assert.ok(playDocument, 'Play must expose its actual document');
    if (cycle === 0 && process.env.FORGEAX_MCP_PROFILE === '1') {
      let owner = playDocument;
      for (;;) {
        try {
          startupProfile = await browser.contexts()[0].newCDPSession(owner);
          break;
        } catch (error) {
          if (!String(error).includes('part of the parent frame')) throw error;
          const parent = owner.parentFrame();
          if (parent) owner = parent;
          else {
            startupProfile = await browser.contexts()[0].newCDPSession(page);
            break;
          }
        }
      }
      await startupProfile.send('Profiler.enable');
      await startupProfile.send('Profiler.start');
    }
    assert.ok((await play.getAttribute('src')) === null, 'Hosted Play must not navigate loopback');
    // Keep the exact admitted frame. Re-resolving the nested iframe every poll
    // makes Playwright preview its multi-megabyte srcdoc on the browser thread.
    const playFrame = playDocument;
    const playCanvas = playFrame.locator('canvas#app');
    const readCompletedFrame = () => playCanvas.evaluate(readReadyCompletedFrame);
    const deadline = performance.now() + 180000;
    while (Number(await readCompletedFrame()) < 60) {
      await assertNoRuntimeFailure(playFrame, `Play ${cycle}`, errors, consoleErrors);
      assert.ok(performance.now() < deadline, 'The real Play Renderer must complete 60 frames');
      await page.waitForTimeout(50);
    }
    await play.waitFor({ state: 'visible' });
    const drawingBuffer = await playCanvas.evaluate(canvas => ({ width: canvas.width, height: canvas.height }));
    assertRenderBudget(drawingBuffer, `Play ${cycle}`, renderBudget);
    await stopStartupProfile();
    const readyMs = Math.round(performance.now() - playStarted);
    if (cycle === 0) {
      const read = () => playDocument.evaluate(() => globalThis.__forgeaxGameInspection?.read('game-3d.runtime-vase'));
      records.push({ runtimeVase: await read() });
      records.push({ runtimeVaseProbe: await probeRuntimeVase(playDocument, read,
        join(evidence, 'runtime-vase'), options => page.screenshot(options)) });
    }
    const placement = await play.evaluate(element => ({
      hidden: element.hidden, previewTarget: element.dataset.forgeaxProjectDocument,
      width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height,
    }));
    assert.equal(placement.hidden, false);
    assert.equal(placement.previewTarget, undefined, 'Preview must not acquire the Play document');
    assert.ok(placement.width > 0 && placement.height > 0);
    let completedFrames = 0;
    let captureAttempts = 0;
    do {
      const png = await page.screenshot({ path: join(evidence, `play-${cycle}.png`) });
      await assertNoRuntimeFailure(playFrame, `Play ${cycle}`, errors, consoleErrors);
      completedFrames = Number(await readCompletedFrame());
      captureAttempts++;
      if (completedFrames >= 60) break;
      if (captureAttempts === 1)
        await writeFile(join(evidence, `play-${cycle}-preparing.png`), png);
      assert.ok(performance.now() < deadline,
        'The real Play Renderer must retain 60 ready completed frames within its original deadline');
      await page.waitForTimeout(50);
    } while (completedFrames < 60);
    const progress = await playCanvas.evaluate(canvas => {
      const summarize = frame => frame === undefined ? undefined : ({
        frameId: frame.frameId, worldIdentity: frame.worldIdentity,
        deviceGeneration: frame.deviceGeneration, presentation: frame.presentation,
        presentationPendingReason: frame.presentationPendingReason,
      });
      return { submitted: summarize(canvas.forgeaxFrameProgress?.submitted),
        completed: summarize(canvas.forgeaxFrameProgress?.completed) };
    });
    records.push({ playCycle: cycle, captureAttempts, progressAfterCapture: progress });
    assert.ok(completedFrames >= 60, 'The current Play document must retain 60 completed frames after capture');
    records.push({ playCycle: cycle, frameId: completedFrames, drawingBuffer,
      readyMs, placement });
    const stopStarted = performance.now();
    await view.locator('button[data-action="scene.stop"]').click();
    await play.waitFor({ state: 'detached' });
    await view.locator('button[data-action="scene.play"]').waitFor(playSessionTimeout);
    records.push({ stopCycle: cycle, ms: Math.round(performance.now() - stopStarted) });
  };
  // The first retained cycle covers Play before any scene is opened.
  await playCycle(0);
  // Scene readiness has its own budget; the preceding Play journey is independent.
  const sceneDeadline = performance.now() + 180000;
  targetId = await view
    .locator('iframe[data-forgeax-project-document]')
    .getAttribute('data-forgeax-project-document');
  if (!(await view.getByTestId('panel-content-browser').isVisible()))
    await view.getByText(/^(内容浏览器|Content Browser)$/).click();
  await view.getByRole('button', { name: 'assets', exact: true }).first().click();
  const sceneCard = view.getByRole('button', { name: /^scene\/showcase (场景|Scene)$/ });
  await sceneCard.click({ button: 'right' });
  await view.getByRole('menuitem', { name: /^(引用到会话|Reference in conversation)$/ }).click();
  await page.locator('#draft').filter({ hasText: 'scene/showcase' }).waitFor();
  const draft = JSON.parse(await page.locator('#draft').innerText());
  assert.equal(draft._meta['openai/message'].send, false);
  assert.equal(draft._meta['openai/message'].target, 'active');
  assert.ok(draft.content[0]._meta['openai/title']);
  records.push({ draft });
  if (!(await sceneCard.isVisible()))
    await view.getByText(/^(内容浏览器|Content Browser)$/).click();
  await sceneCard.dblclick();
  await view.getByRole('treeitem', { name: /Rusted Iron Sphere (网格|Mesh)/ }).waitFor();
  targetId = await view
    .locator('iframe[data-forgeax-project-document]')
    .getAttribute('data-forgeax-project-document');
  assert.ok(targetId);
  const completeFrames = async (frameDeadline = performance.now() + 180000) => {
    // Keep one admitted document for the entire readiness observation. Resolving
    // the nested srcdoc locator on every poll repeats its large DOM preview.
    const previewElement = await view.locator('iframe[data-forgeax-project-document]').elementHandle();
    const preview = await previewElement.contentFrame();
    assert.ok(preview, 'Preview must expose its actual document');
    await previewElement.dispose();
    const previewCanvas = preview.locator('canvas#app');
    // Match the maintained game-3d gate: observe completed frames without adding
    // GPU readbacks and multi-megabyte transport to every progress sample.
    while (Number(await previewCanvas.evaluate(readReadyCompletedFrame)) < 60) {
      await assertNoRuntimeFailure(preview, 'Preview', errors, consoleErrors);
      assert.ok(performance.now() < frameDeadline, 'The real Renderer must complete at least 60 frames');
      await page.waitForTimeout(50);
    }
    assert.ok(performance.now() < frameDeadline, 'Preview readiness must remain within its 180-second budget');
    await assertNoRuntimeFailure(preview, 'Preview', errors, consoleErrors);
  };
  await completeFrames(sceneDeadline);
  const capture = await cli('view workspace preview capture', {
    targetId,
    targetGeneration: 1,
    includeImage: true,
  });
  assert.ok(capture.frameId >= 60, 'The real Renderer must complete at least 60 frames');
  assert.ok(capture.png?.startsWith('data:image/png;base64,'));
  await writeFile(join(evidence, 'scene.png'), Buffer.from(capture.png.split(',')[1], 'base64'));
  records.push({ scenePixels: await assertScenePixels(page, capture.png, 'Preview scene', renderBudget) });
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await view.locator('html[data-theme="dark"]').waitFor();
  if (!(await view.getByTestId('panel-content-browser').isVisible()))
    await view.getByText(/^(内容浏览器|Content Browser)$/).click();
  await view.getByRole('button', { name: 'ui', exact: true }).first().dblclick();
  await view
    .getByRole('button', { name: /^guide\.ui\.html/i })
    .first()
    .dblclick();
  const htmlPreview = view.getByTestId('html-ui-preview');
  await htmlPreview.waitFor({ state: 'visible' });
  const htmlFrame = htmlPreview.locator('iframe[title="assets/ui/guide.ui.html"]');
  await htmlFrame.waitFor();
  assert.equal(await htmlFrame.getAttribute('sandbox'), 'allow-scripts');
  // Qualify the authored UI in its actual sandboxed document. Inspector chrome
  // can change without changing preview readiness or the authored content.
  const guideTitle = view.frameLocator('iframe[title="assets/ui/guide.ui.html"]').getByText('3C starter', { exact: true });
  await guideTitle.waitFor({ state: 'visible' });
  assert.equal(await guideTitle.textContent(), '3C starter');
  assert.equal(await guideTitle.locator('..').evaluate(element => getComputedStyle(element).display), 'grid',
    'The isolated HTML preview must render its companion stylesheet');
  assert.equal(await view.getByTestId('html-ui-inspector').locator('[role="alert"]').count(), 0);
  await page.screenshot({ path: join(evidence, 'html.png') });
  await view.locator('[role="tab"][data-page-id="page-scene"]').click();
  await view.getByRole('treeitem', { name: /Rusted Iron Sphere (网格|Mesh)/ }).waitFor();
  await page.screenshot({ path: join(evidence, 'view.png') });
  await playCycle(1);
  await view.getByRole('treeitem', { name: /Rusted Iron Sphere (网格|Mesh)/ }).waitFor();
  await view.locator('button[data-action="scene.play"]').click();
  const preparingPlay = view.locator('iframe[data-forgeax-scene-play]');
  await preparingPlay.waitFor({ state: 'attached', ...playSessionTimeout });
  assert.equal(await preparingPlay.getAttribute('srcdoc'), null, 'The adopted Stop probe holds document delivery');
  // The published target is adopted: its owner retains presentation through
  // initial readiness before native cleanup, within the existing workspace bound.
  await assertNoRuntimeFailure(view.frameLocator('iframe[data-forgeax-project-document]'), 'Preview before adopted Play cancellation', errors, consoleErrors);
  const preparingStopStarted = performance.now();
  retiringSessionTransport = true;
  try {
    await view.locator('button[data-action="scene.stop"]').click();
    await view.locator('button[data-action="scene.game"]').waitFor();
    assert.equal(await view.locator('iframe[data-forgeax-project-document]').isVisible(), false,
      'Preview rendering must stay paused while adopted Play startup is draining');
    await preparingPlay.waitFor({ state: 'detached', ...playSessionTimeout });
    records.push({ adoptedStopMs: Math.round(performance.now() - preparingStopStarted) });
    await view.locator('button[data-action="scene.play"]').waitFor(playSessionTimeout);
    await page.getByRole('button', { name: 'Reopen View', exact: true }).click();
    await page.locator('#opened').filter({ hasText: 'http' }).waitFor();
  } finally {
    retiringSessionTransport = false;
  }
  assert.equal(await view.locator('iframe[data-forgeax-project-document]').getAttribute('data-forgeax-project-document'), targetId,
    'reopening the same View must retain the existing document and Engine target');
  const previousTargetId = targetId;
  console.error('MCP App stage: initial scene and reopening passed');
  await assertNoRuntimeFailure(view.frameLocator('iframe[data-forgeax-project-document]'), 'Preview before backend replacement', errors, consoleErrors);
  // Backend retirement deliberately produces connection failures. Observe the
  // replacement independently once its native Host has connected.
  replacingBackend = true;
  replacementStartedAt = performance.now();
  recordBackendReplacement('restart-request');
  const restartResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/restart', { timeout: 60000 });
  await page.getByRole('button', { name: 'Restart backend', exact: true }).click();
  assert.equal((await restartResponse).status(), 200, 'Backend restart request must succeed; inspect failed CLI records');
  recordBackendReplacement('restart-response');
  // The View service can reopen at the same URL. The project document target
  // identifies the newly started Engine and fences out the previous scene.
  await view.locator(`iframe[data-forgeax-project-document]:not([data-forgeax-project-document="${previousTargetId}"])`).waitFor({ state: 'attached', timeout: 60000 });
  recordBackendReplacement('preview-iframe-attached');
  await waitForViewProjectReady(view, 'template-game-3d', performance.now() + 60000);
  targetId = await view.locator('iframe[data-forgeax-project-document]').getAttribute('data-forgeax-project-document');
  assert.notEqual(targetId, previousTargetId, 'a backend replacement must admit a fresh Engine target');
  replacingBackend = false;
  if (!(await view.getByTestId('panel-content-browser').isVisible()))
    await view.getByText(/^(内容浏览器|Content Browser)$/).click();
  await view.getByRole('button', { name: 'assets', exact: true }).first().click();
  await view.getByRole('button', { name: /^scene\/showcase (场景|Scene)$/ }).dblclick();
  await view.getByRole('treeitem', { name: /Rusted Iron Sphere (网格|Mesh)/ }).waitFor();
  console.error('MCP App stage: recovered scene ready');
  await completeFrames();
  const recoveredCapture = await cli('view workspace preview capture', {
    targetId,
    targetGeneration: 1,
    includeImage: true,
  });
  assert.ok(recoveredCapture.frameId >= 60);
  await writeFile(join(evidence, 'scene-after-restart.png'), Buffer.from(recoveredCapture.png.split(',')[1], 'base64'));
  records.push({ scenePixels: await assertScenePixels(page, recoveredCapture.png, 'Recovered Preview scene', renderBudget) });
  await view.locator('html[data-theme="dark"]').waitFor();
  records.push({ backendRestart: { previousTargetId, targetId, frameId: recoveredCapture.frameId } });
  replacementStartedAt = undefined;
  await page.getByRole('button', { name: 'Close App', exact: true }).click();
  await page.getByText('closed', { exact: true }).waitFor();
  assert.equal(await page.locator('#app').count(), 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(records.filter(record => record.action === 'document-cancel' && record.resultError), [],
    'Document retirement must acknowledge its remote task cleanup');
  console.log(
    JSON.stringify({
      targetId,
      errors,
      frameId: capture.frameId,
      boundary:
        'portable stdio package + real SDK nested iframes + game-3d; browser reference host, not native Codex',
    }),
  );
} catch (error) {
  if (replacementStartedAt !== undefined) recordBackendReplacement('failed');
  records.push({ failure: { name: error?.name, message: String(error?.message ?? error) } });
  await browser?.contexts()[0]?.pages()[0]?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  for (const frame of browser?.contexts()[0]?.pages()[0]?.frames() ?? [])
    records.push({ failureDocument: frame.url().split('?')[0], body: await frame.locator('body').innerText().catch(() => '?'),
      startup: await frame.locator('#forgeax-fatal-message, #forgeax-fatal-details').allTextContents().catch(() => []),
      startupState: await frame.evaluate(() => ({
        attributes: Object.fromEntries([...document.documentElement.attributes].filter(a => a.name.startsWith('data-forgeax-')).map(a => [a.name, a.value])),
        fatalVisible: !!document.querySelector('#forgeax-fatal')?.getClientRects().length,
        visibility: document.visibilityState,
        nativeViewConnected: globalThis.__forgeaxViewReady?.mounted?.transport?.connected,
        nativeViewError: globalThis.__forgeaxViewReady?.error,
        projectReadiness: (() => {
          const mounted = globalThis.__forgeaxViewReady?.mounted;
          const state = mounted?.frontendHost?.context?.get('viewOperationClient', false)
            ?.projectSession?.getSnapshot();
          const snapshot = state?.snapshot;
          return state && { busy: state.busy, restoring: state.restoring, hasError: state.error !== null,
            projectId: snapshot?.project?.id, targetId: snapshot?.projectTarget?.targetId,
            hasUrl: !!snapshot?.projectTarget?.url, projectPhase: snapshot?.projectPhase,
            browserGeneration: snapshot?.browserGeneration, workspaceTargetLost: snapshot?.workspaceTargetLost };
        })(),
        statusNodes: [...document.querySelectorAll('[role="status"]')].map(element => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return { label: element.getAttribute('aria-label'), text: element.textContent,
            classes: element.className, childClasses: element.firstElementChild?.className,
            width: rect.width, height: rect.height, display: style.display, visibility: style.visibility,
            hiddenAncestor: element.closest('[hidden], [inert], [aria-hidden="true"]')?.outerHTML.slice(0, 500) };
        }),
      })).catch(() => undefined) });
  throw error;
} finally {
  await stopStartupProfile().catch(error => records.push({ profileError: String(error) }));
  emitBackendTimings();
  if (targetId)
    await cli('view workspace project close', {
      projectId: 'template-game-3d',
      expectedTargetId: targetId,
      targetId,
    }).catch((error) => records.push({ cleanup: String(error) }));
  await browser?.close();
  await client.close();
  await cli('backend stop').catch((error) => records.push({ backendCleanup: String(error) }));
  // backend start runs in a CLI child, which owns the daemon spawn record.
  emitBackendTimings();
  if (server) await new Promise((resolve) => server.close(resolve));
  await writeFile(
    join(evidence, 'result.json'),
    JSON.stringify({ targetId, errors, consoleErrors, records }, null, 2),
  );
  await rm(temp, { recursive: true, force: true });
}
