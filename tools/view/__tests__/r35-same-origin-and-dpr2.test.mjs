import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { Context } from '@forgeax/engine-plugin';
import { WebSocket, WebSocketServer } from 'ws';
import { startViewerStaticServer } from '../src/viewer-static-server.ts';
import {
  attachSameOriginEngineProxy,
  createBrokerUpstreamResolver,
  derivePreferredViewPort,
  encodeUpstreamTargetKey,
} from '../src/same-origin-proxy.ts';
import {
  createProjectDocumentFrameOwner,
  resolveSameOriginDocumentUrl,
} from '../packages/view-workspace-core/src/preview-surface.ts';
import { viewPlayPresentationPlugin } from '../packages/view-plugin-viewport/src/play-presentation.ts';
import htmlUiPlugin from '../packages/view-plugin-html/src/frontend.ts';

const viewRoot = resolve(import.meta.dirname, '..');

async function createStaticFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'view-r35-sameorigin-'));
  await mkdir(join(dir, 'assets'), { recursive: true });
  await writeFile(join(dir, 'index.html'), '<!doctype html><title>View Shell</title>');
  await writeFile(join(dir, 'assets/main-viewhash.js'), 'export const shell = true;');
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createMockViteUpstream(t) {
  const requests = [];
  const wsConnections = [];
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    requests.push({ path: `${url.pathname}${url.search}`, host: req.headers.host, origin: req.headers.origin });
    if (url.pathname === '/index.html' && url.searchParams.has('html-proxy')) {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end('export const inlineModule = true;');
      return;
    }
    if (url.pathname === '/' && url.searchParams.get('forgeaxWorkspace') === '1') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Project Workspace</title>');
      return;
    }
    if (url.pathname === '/game.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Play Game</title>');
      return;
    }
    if (url.pathname === '/preview-batch.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Preview Batch</title>');
      return;
    }
    if (url.pathname.startsWith('/.vite/deps/') || url.pathname.startsWith('/node_modules/.vite/deps/')) {
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=31536000, immutable',
        ETag: '"vite-dep-v1"',
      });
      res.end('export const dep = 1;');
      return;
    }
    if (
      url.pathname === '/@vite/client' ||
      url.pathname.startsWith('/@fs/') ||
      url.pathname.startsWith('/@id/') ||
      url.pathname.startsWith('/assets/')
    ) {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(`// served ${url.pathname}`);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('vite-not-found');
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/__forgeax/host' || req.headers['sec-websocket-protocol'] === 'vite-hmr') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wsConnections.push({ path: `${url.pathname}${url.search}`, protocol: ws.protocol, origin: req.headers.origin });
        ws.on('message', (data) => ws.send(`echo:${url.pathname}:${String(data)}`));
      });
      return;
    }
    socket.destroy();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise((done) => wss.close(() => done()));
    await new Promise((done) => server.close(() => done()));
  });
  return {
    port,
    origin: `http://localhost:${port}`,
    loopbackOrigin: `http://127.0.0.1:${port}`,
    requests,
    wsConnections,
  };
}

describe('R35-1 Goal 1: same-origin HTTP/WS reverse proxy and deterministic preferred port', () => {
  it('proxies Vite HTTP routes, explicit engine-proxy prefix, and Host/HMR WebSockets with COI headers and immutable cache preservation', async (t) => {
    const staticRoot = await createStaticFixture(t);
    const vite = await createMockViteUpstream(t);

    // Middle host server simulating startViewHostServer (S3) with attached broker proxy.
    const broker = {
      projectStatus: {
        phase: 'running',
        document: {
          sessionId: 'sess-1',
          targetId: 'scene-target',
          url: `${vite.origin}/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-1&forgeaxWorkspaceTarget=scene-target`,
        },
        target: {
          targetId: 'scene-target',
          url: `${vite.origin}/?forgeaxWorkspace=1`,
        },
      },
      engine: {
        play: {
          phase: 'running',
          target: {
            targetId: 'play-target',
            url: `${vite.origin}/game.html?forgeaxWorkspace=game&forgeaxWorkspaceSession=play-1&forgeaxWorkspaceTarget=play-target`,
          },
        },
      },
      pageSessions: new Map(),
      snapshot() { return {}; },
    };

    const hostServer = createServer((req, res) => {
      if (req.url === '/__forgeax/view/bootstrap') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({ configured: true, token: 'tok-1', frontendEndpoint: 'ws://127.0.0.1:9999/__forgeax/view-workspace' }));
        return;
      }
      res.statusCode = 404;
      res.end('host-only');
    });
    await new Promise((done) => hostServer.listen(0, '127.0.0.1', done));
    const hostPort = hostServer.address().port;
    const detachProxy = attachSameOriginEngineProxy(hostServer, {
      resolveUpstream: createBrokerUpstreamResolver(() => broker),
      selfOrigin: () => `http://127.0.0.1:${hostPort}`,
    });
    t.after(async () => {
      detachProxy();
      await new Promise((done) => hostServer.close(() => done()));
    });

    // Outer View static server (S1) configured with bootstrapSource -> S3.
    const viewServer = await startViewerStaticServer({ staticRoot, waitForBootstrap: true });
    t.after(() => viewServer.close());
    viewServer.setBootstrapSource(`http://127.0.0.1:${hostPort}/__forgeax/view/bootstrap`);

    // 1. Bootstrap succeeds without mutating payload or leaking internal hop header.
    const bootstrapRes = await fetch(viewServer.bootstrapUrl);
    assert.equal(bootstrapRes.status, 200);
    assert.equal(bootstrapRes.headers.get('x-forgeax-proxy-host'), null);
    assert.equal((await bootstrapRes.json()).token, 'tok-1');

    // 2. View Shell root & static assets stay served by View itself.
    const shellHtml = await fetch(viewServer.viewerUrl);
    assert.equal(shellHtml.status, 200);
    assert.match(await shellHtml.text(), /View Shell/);
    const shellAsset = await fetch(`${viewServer.viewerUrl}assets/main-viewhash.js`);
    assert.equal(shellAsset.status, 200);
    assert.match(await shellAsset.text(), /shell = true/);

    // 3. Project/Play/Vite HTTP routes proxy under View's exact origin with strict COOP/COEP/CORP.
    for (const [path, expectedPattern] of [
      ['/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-1', /Project Workspace/],
      ['/index.html?html-proxy&index=0.js', /inlineModule = true/],
      ['/game.html?forgeaxWorkspace=game', /Play Game/],
      ['/preview-batch.html', /Preview Batch/],
      ['/@vite/client', /served \/@vite\/client/],
      ['/@fs/tmp/module.ts', /served \/@fs\/tmp\/module\.ts/],
      ['/@id/__x00__virtual', /served \/@id\/__x00__virtual/],
      ['/assets/ui/hud.ui.html', /served \/assets\/ui\/hud\.ui\.html/],
      [`/__forgeax/engine-proxy/${encodeUpstreamTargetKey(new URL(vite.origin))}/game.html?forgeaxWorkspace=game`, /Play Game/],
      ['/__forgeax/engine-proxy/play/game.html?forgeaxWorkspace=game', /Play Game/],
    ]) {
      const res = await fetch(`${viewServer.viewerUrl.replace(/\/$/, '')}${path}`);
      assert.equal(res.status, 200, `expected 200 for ${path}`);
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
      assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
      assert.match(await res.text(), expectedPattern);
    }

    // 4. Vite immutable Cache-Control & ETag headers are preserved verbatim.
    for (const depPath of ['/.vite/deps/chunk.js?v=abc', '/node_modules/.vite/deps/three.js?v=def']) {
      const depRes = await fetch(`${viewServer.viewerUrl.replace(/\/$/, '')}${depPath}`);
      assert.equal(depRes.status, 200);
      assert.equal(depRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(depRes.headers.get('etag'), '"vite-dep-v1"');
      assert.equal(depRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    }

    // 5. Both Engine Host Transport WS (/ __forgeax/host) and Vite HMR WS upgrade through same origin.
    const wsRoundTrip = (wsUrl, protocols, payload) =>
      new Promise((resolveWs, rejectWs) => {
        const ws = new WebSocket(wsUrl, protocols, { headers: { Origin: viewServer.viewerUrl.replace(/\/$/, '') } });
        ws.once('error', rejectWs);
        ws.once('open', () => ws.send(payload));
        ws.once('message', (data) => {
          const text = String(data);
          ws.close();
          resolveWs(text);
        });
      });

    const hostWsReply = await wsRoundTrip(
      `ws://127.0.0.1:${viewServer.port}/__forgeax/host?forgeaxWorkspaceSession=sess-1&forgeaxWorkspaceTarget=scene-target`,
      undefined,
      'hello-host',
    );
    assert.equal(hostWsReply, 'echo:/__forgeax/host:hello-host');

    const hmrWsReply = await wsRoundTrip(
      `ws://127.0.0.1:${viewServer.port}/?token=hmr123`,
      'vite-hmr',
      'hello-hmr',
    );
    assert.equal(hmrWsReply, 'echo:/:hello-hmr');

    // Upstream saw rewritten loopback Origin matching Vite's origin.
    assert.ok(vite.wsConnections.every((entry) => entry.origin === vite.origin));

    // 6. Reject non-loopback proxy upstream configurations.
    assert.throws(() => viewServer.setProxyUpstream('https://evil.example.com'), TypeError);
    assert.throws(() => viewServer.registerProxyTarget('bad', 'http://non-loopback.example.invalid:5173'), TypeError);
  });

  it('R6-1 P0-01 never loops (0 HTTP 508) in a 3-hop topology when status.target.url points to the outer View proxy', async (t) => {
    const staticRoot = await createStaticFixture(t);
    const vite = await createMockViteUpstream(t);
    const originalRequests = vite.requests.length;

    let outerOrigin = '';
    let hostOrigin = '';
    const broker = {
      projectStatus: {
        phase: 'running',
        document: {
          sessionId: 'sess-loop',
          targetId: 'scene-loop',
          url: `${vite.origin}/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-loop&forgeaxWorkspaceTarget=scene-loop`,
        },
        target: {
          sessionId: 'sess-loop',
          targetId: 'scene-loop',
          // Simulates R6-A/R6-C where iframe reported location.href (outer proxy) as target.url.
          get url() {
            return `${outerOrigin}/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-loop&forgeaxWorkspaceTarget=scene-loop`;
          },
        },
      },
      engine: {
        play: {
          phase: 'running',
          target: {
            sessionId: 'play-loop',
            targetId: 'play-loop-target',
            get url() {
              return `${outerOrigin}/game.html?forgeaxWorkspace=game&forgeaxWorkspaceSession=play-loop&forgeaxWorkspaceTarget=play-loop-target`;
            },
          },
        },
      },
      pageSessions: new Map(),
      snapshot() { return {}; },
    };

    const hostServer = createServer((req, res) => {
      if (req.url === '/__forgeax/view/bootstrap') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ configured: true, token: 'tok-loop', frontendEndpoint: 'ws://127.0.0.1:9999/__forgeax/view-workspace' }));
        return;
      }
      res.writeHead(404);
      res.end('host-only');
    });
    await new Promise((done) => hostServer.listen(0, '127.0.0.1', done));
    hostOrigin = `http://127.0.0.1:${hostServer.address().port}`;

    const viewServer = await startViewerStaticServer({ staticRoot, waitForBootstrap: true });
    t.after(() => viewServer.close());
    outerOrigin = `http://127.0.0.1:${viewServer.port}`;
    viewServer.setBootstrapSource(`${hostOrigin}/__forgeax/view/bootstrap`);

    const detachProxy = attachSameOriginEngineProxy(hostServer, {
      resolveUpstream: createBrokerUpstreamResolver(() => broker, {
        excludedOrigins: [() => hostOrigin, () => outerOrigin],
      }),
      selfOrigin: () => hostOrigin,
      excludedOrigins: [() => hostOrigin, () => outerOrigin],
    });
    t.after(async () => {
      detachProxy();
      await new Promise((done) => hostServer.close(() => done()));
    });

    // Warm bootstrap so outer viewer learns resolvedProxyHost = hostOrigin.
    assert.equal((await fetch(viewServer.bootstrapUrl)).status, 200);

    // Reload carrying forgeaxWorkspaceTarget & forgeaxWorkspaceSession must reach Vite with 200, never 508.
    const reloadRes = await fetch(
      `${outerOrigin}/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-loop&forgeaxWorkspaceTarget=scene-loop`,
    );
    assert.equal(reloadRes.status, 200, `expected 200 for reload, got ${reloadRes.status}`);
    assert.match(await reloadRes.text(), /Project Workspace/);

    // Sub-asset request carrying Referer with forgeaxWorkspaceTarget must reach Vite with 200, never 508.
    const assetRes = await fetch(`${outerOrigin}/assets/runtime-pack.json`, {
      headers: {
        Referer: `${outerOrigin}/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-loop&forgeaxWorkspaceTarget=scene-loop`,
      },
    });
    assert.equal(assetRes.status, 200, `expected 200 for asset with referer, got ${assetRes.status}`);
    assert.match(await assetRes.text(), /served \/assets\/runtime-pack\.json/);

    // Direct inner ViewHostServer request carrying session/target must also reach Vite without looping back to outerOrigin.
    const directInnerRes = await fetch(
      `${hostOrigin}/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-loop&forgeaxWorkspaceTarget=scene-loop`,
    );
    assert.equal(directInnerRes.status, 200, `expected 200 for direct inner request, got ${directInnerRes.status}`);
    assert.ok(vite.requests.length > originalRequests);

    // Poisoned Play target pointing at outerOrigin must never be cached or looped to.
    const playAttempt = await fetch(
      `${outerOrigin}/game.html?forgeaxWorkspace=game&forgeaxWorkspaceSession=play-loop&forgeaxWorkspaceTarget=play-loop-target`,
    );
    assert.notEqual(playAttempt.status, 508, 'must never return HTTP 508 view-engine-proxy-loop');
  });

  it('derives a deterministic preferred port from the project path and falls back cleanly when occupied', async (t) => {
    const staticRoot = await createStaticFixture(t);
    const seed = join(staticRoot, 'demo-project');
    await mkdir(seed, { recursive: true });
    const preferred = derivePreferredViewPort(seed);
    assert.ok(preferred >= 41_000 && preferred < 49_000);
    assert.equal(derivePreferredViewPort(seed), preferred);

    // Occupy the deterministic preferred port to force fallback.
    const blocker = createServer();
    let occupied = false;
    try {
      await new Promise((done, fail) => {
        blocker.once('error', fail);
        blocker.once('listening', done);
        blocker.listen(preferred, '127.0.0.1');
      });
      occupied = true;
      t.after(() => new Promise((done) => blocker.close(() => done())));
    } catch {
      // If the port is already occupied externally, fallback is still exercised.
    }

    const fallbackServer = await startViewerStaticServer({ staticRoot, preferredPortSeed: seed });
    t.after(() => fallbackServer.close());
    assert.notEqual(fallbackServer.port, preferred, 'Occupied preferred port must fall back to another open port');
    assert.ok(fallbackServer.port > 0);

    if (occupied) {
      await new Promise((done) => blocker.close(() => done()));
      const primaryServer = await startViewerStaticServer({ staticRoot, preferredPortSeed: seed });
      t.after(() => primaryServer.close());
      assert.equal(primaryServer.port, preferred, 'Freed deterministic preferred port must be reused across restarts');
    }
  });

  it('rewrites loopback Engine workspace URLs to the View Shell origin at DPR>1 while preserving process-isolated loopback origins at DPR=1', async () => {
    const shellWin = { location: { href: 'http://127.0.0.1:43210/' }, devicePixelRatio: 2 };
    const shellWin1x = { location: { href: 'http://127.0.0.1:43210/' }, devicePixelRatio: 1 };
    assert.equal(
      resolveSameOriginDocumentUrl('http://localhost:51799/?forgeaxWorkspace=1&forgeaxWorkspaceTarget=scene', shellWin),
      'http://127.0.0.1:43210/?forgeaxWorkspace=1&forgeaxWorkspaceTarget=scene',
    );
    assert.equal(
      resolveSameOriginDocumentUrl('http://localhost:51799/game.html?forgeaxWorkspace=game&forgeaxWorkspaceTarget=play', shellWin),
      'http://127.0.0.1:43210/game.html?forgeaxWorkspace=game&forgeaxWorkspaceTarget=play',
    );
    assert.equal(
      resolveSameOriginDocumentUrl('http://localhost:51799/?forgeaxWorkspace=1&forgeaxWorkspaceTarget=scene', shellWin1x),
      'http://localhost:51799/?forgeaxWorkspace=1&forgeaxWorkspaceTarget=scene',
    );
    assert.equal(
      resolveSameOriginDocumentUrl('http://localhost:51799/game.html?forgeaxWorkspace=game&forgeaxWorkspaceTarget=play', shellWin1x),
      'http://localhost:51799/game.html?forgeaxWorkspace=game&forgeaxWorkspaceTarget=play',
    );
    // Non-loopback and non-workspace URLs remain untouched.
    assert.equal(
      resolveSameOriginDocumentUrl('http://game.test/?forgeaxWorkspace=1', shellWin),
      'http://game.test/?forgeaxWorkspace=1',
    );
    assert.equal(
      resolveSameOriginDocumentUrl('http://localhost:51799/plain', shellWin),
      'http://localhost:51799/plain',
    );

    const createdUrls = [];
    const state = {
      projectDocumentPresentation: 'presenter',
      projectDocument: {
        sessionId: 's1',
        targetId: 't1',
        url: 'http://localhost:51799/?forgeaxWorkspace=1&forgeaxWorkspaceTarget=t1',
      },
    };
    const owner = createProjectDocumentFrameOwner({
      client: {
        subscribe(fn) { fn(state); return () => {}; },
        getState: async () => state,
      },
      platform: {
        window: shellWin,
        document: { body: { append() {} }, defaultView: shellWin },
        createFrame(url) {
          createdUrls.push(url);
          return {
            element: { title: '', dataset: {}, parentNode: null, remove() {} },
            ready: Promise.resolve(),
            async dispose() {},
          };
        },
      },
    });
    await Promise.resolve();
    assert.deepEqual(createdUrls, ['http://127.0.0.1:43210/?forgeaxWorkspace=1&forgeaxWorkspaceTarget=t1']);
    await owner.dispose();
  });
});

describe('R35-1 Goal 2: play-presentation 1:1 CSS sizing and drawer geometry sync', () => {
  it('places Play iframe at exact 1:1 CSS anchor bounds with transform:none at DPR=2 and tracks ancestor/drawer resizes', async () => {
    const prevRO = globalThis.ResizeObserver;
    const prevMO = globalThis.MutationObserver;
    const observed = [];
    const roCallbacks = [];
    let moCallback;
    globalThis.ResizeObserver = class {
      constructor(cb) { this.cb = cb; roCallbacks.push(cb); }
      observe(el) { observed.push(el); }
      unobserve(el) { const i = observed.indexOf(el); if (i >= 0) observed.splice(i, 1); }
      disconnect() {}
    };
    globalThis.MutationObserver = class {
      constructor(cb) { moCallback = cb; }
      observe() {}
      disconnect() {}
    };

    try {
      const bodyChildren = [];
      const shellRoot = { tagName: 'DIV', parentElement: null };
      const dockParent = { tagName: 'DIV', parentElement: shellRoot };
      let rect = { left: 48, top: 72, width: 788, height: 792 };
      const anchor = {
        tagName: 'DIV',
        parentElement: dockParent,
        get clientWidth() { return rect.width; },
        get clientHeight() { return rect.height; },
        getBoundingClientRect: () => rect,
      };
      const fakeWindow = {
        devicePixelRatio: 2,
        location: { href: 'http://127.0.0.1:43210/' },
        addEventListener() {},
        removeEventListener() {},
      };
      const fakeDocument = {
        body: { append(node) { bodyChildren.push(node); } },
        defaultView: fakeWindow,
        getElementById: (id) => (id === 'root' ? shellRoot : null),
        createElement: () => ({ tagName: 'IFRAME', style: {}, dataset: {}, isConnected: false, remove() {} }),
      };

      const state = {
        projectPhase: 'running',
        targetBinding: 'play',
        play: {
          phase: 'running',
          target: {
            targetId: 'play-1',
            generation: 1,
            width: 394,
            height: 396,
            url: 'http://localhost:51799/game.html?forgeaxWorkspace=game&forgeaxWorkspaceTarget=play-1',
          },
        },
      };
      const created = [];
      const context = new Context();
      context.provide('viewOperationClient', {
        subscribe(fn) { fn(state); return () => {}; },
        getState: async () => state,
        resizePreview: async () => ({}),
      });
      context.provide('frontendPlatform', {
        createFrame(url) {
          created.push(url);
          const element = fakeDocument.createElement('iframe');
          element.src = url;
          fakeDocument.body.append(element);
          return { element, ready: Promise.resolve(), async dispose() { element.remove(); } };
        },
      });

      await context.plugin(viewPlayPresentationPlugin, { document: fakeDocument });
      const detach = context.get('viewPlayPresentation').attach(anchor);
      const frame = bodyChildren[0];

      assert.equal(created[0], 'http://127.0.0.1:43210/game.html?forgeaxWorkspace=game&forgeaxWorkspaceTarget=play-1');
      assert.equal(frame.style.left, '48px');
      assert.equal(frame.style.top, '72px');
      assert.equal(frame.style.width, '788px');
      assert.equal(frame.style.height, '792px');
      assert.equal(frame.style.transform, 'none');

      // Anchor AND ancestor layout containers are observed so drawer pin/drag resizes trigger immediately.
      assert.ok(observed.includes(anchor));
      assert.ok(observed.includes(dockParent));
      assert.ok(observed.includes(shellRoot));

      // Simulate pinning Content Browser bottom drawer as a portaled overlay and dragging its top edge up.
      let pinned = true;
      let flyoutTop = 520;
      fakeDocument.querySelector = (selector) => {
        if (selector === '.fx-view-shell-bottom .fx-edge-pin--on') return pinned ? {} : null;
        if (selector === '.fx-view-shell-bottom > .fx-edge-drawer-portal-host > .fx-edge-drawer-flyout') {
          return pinned ? { getBoundingClientRect: () => ({ top: flyoutTop, bottom: 868, height: 868 - flyoutTop, left: 0, width: 1440 }) } : null;
        }
        return null;
      };
      rect = { left: 48, top: 72, bottom: 864, width: 788, height: 792 };
      moCallback?.();
      assert.equal(frame.style.height, '448px', 'Pinning the bottom drawer shrinks Play height above the pinned flyout');
      assert.equal(frame.style.width, '788px');
      assert.equal(frame.style.transform, 'none');

      // Dragging the pinned bottom drawer grip upward by 120px shrinks Play further in lockstep.
      flyoutTop = 400;
      moCallback?.();
      assert.equal(frame.style.height, '328px');
      assert.equal(frame.style.transform, 'none');

      // Unpinning restores Play to full anchor height.
      pinned = false;
      moCallback?.();
      assert.equal(frame.style.height, '792px');

      // Dragging a Dockview splitter directly changing anchor height also syncs via ResizeObserver.
      rect = { left: 48, top: 72, bottom: 772, width: 788, height: 700 };
      for (const cb of roCallbacks) cb();
      assert.equal(frame.style.height, '700px');
      assert.equal(frame.style.transform, 'none');

      detach();
      await context.fiber.dispose();
    } finally {
      globalThis.ResizeObserver = prevRO;
      globalThis.MutationObserver = prevMO;
    }
  });
});

describe('R35-1 Goal 3: HTML UI DPR=2 isolation, valid footer spacing, and empty-state action', () => {
  it('wires onOpenContentBrowser to panelHost.reveal("content-browser") and keeps CSS spacing tokens valid', async () => {
    const css = readFileSync(resolve(viewRoot, 'packages/view-plugin-html/src/ui/html.css'), 'utf8');
    const tokens = readFileSync(resolve(viewRoot, 'packages/view-components/src/styles/tokens.css'), 'utf8');
    const mountSrc = readFileSync(resolve(viewRoot, 'packages/view-plugin-html/src/ui/mount.tsx'), 'utf8');

    // Every --fx-ref-space-* token referenced in html.css must actually exist in tokens.css.
    const referencedSpaces = [...css.matchAll(/--fx-ref-space-\d+/g)].map((m) => m[0]);
    assert.ok(referencedSpaces.length > 0);
    for (const token of new Set(referencedSpaces)) {
      assert.ok(tokens.includes(`${token}:`), `Undefined spacing token in html.css: ${token}`);
    }
    assert.match(css, /\.html-preview-footer\s*\{[^}]*padding:\s*var\(--fx-ref-space-6\)\s+var\(--fx-ref-space-16\)/);
    assert.match(mountSrc, /data-testid="html-ui-open-file-button"/);

    // Frontend plugin wires onOpenContentBrowser -> panelHost.reveal('content-browser').
    const revealed = [];
    const mountedPanels = [];
    const context = new Context();
    context.provide('viewOperationClient', { subscribe: () => () => {}, getState: async () => ({}) });
    const panelHost = {
      reveal: async (slot) => { revealed.push(slot); return true; },
      mountPanel: async (panel) => { mountedPanels.push(panel); return () => {}; },
    };
    const pageHost = {
      registerType: () => () => {},
      subscribeResourceOpen: () => () => {},
    };
    await context.plugin(htmlUiPlugin, { panelHost, pageHost });
    const previewPanel = mountedPanels.find((p) => p.id === 'html-ui-preview');
    assert.ok(previewPanel?.props?.onOpenContentBrowser);
    assert.equal(await previewPanel.props.onOpenContentBrowser(), true);
    assert.deepEqual(revealed, ['content-browser']);
    await context.fiber.dispose();
  });
});
