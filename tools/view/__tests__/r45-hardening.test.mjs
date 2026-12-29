import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { createHostAssembly } from '@forgeax/engine-devkit/host';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import {
  attachSameOriginEngineProxy,
  createBrokerUpstreamResolver,
  PROXY_HOP_HEADER,
  resolveBrokerUpstreamOrigins,
} from '../src/same-origin-proxy.ts';
import { startViewHostServer } from '../packages/view-workspace-core/src/resident.ts';
import { ViewWorkspaceBroker } from '../packages/view-workspace-core/src/broker.ts';
import { packDiagnosticTitleKey } from '../packages/viewer/src/shell/host-connection-detail.ts';

const viewRoot = resolve(import.meta.dirname, '..');

async function listenServer(server) {
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  return address.port;
}

describe('R4.5 hardening regressions', () => {
  it('never self-loops same-origin proxy when broker target.url echoes proxy origin, and serves /favicon.ico cleanly', async (t) => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'view-r45-static-'));
    await mkdir(join(staticRoot, 'assets'), { recursive: true });
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html><title>ForgeAX View</title>');
    t.after(() => rm(staticRoot, { recursive: true, force: true }));

    let upstreamHits = 0;
    const upstream = createServer((req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Vite Workspace OK</title>');
    });
    const upstreamPort = await listenServer(upstream);
    t.after(() => new Promise((done) => upstream.close(() => done())));

    const backendHost = await createBackendHost({ assembly: createHostAssembly() });
    t.after(() => backendHost.dispose());
    const resident = await startViewHostServer({
      backendHost,
      accessToken: 'test-r45-token',
      host: '127.0.0.1',
      port: 0,
      staticRoot,
    });
    t.after(() => resident.close());

    const selfOrigin = `http://127.0.0.1:${resident.port}`;
    // Simulate the exact R4 bug: status.document.url points to Vite upstream, while
    // status.target.url was reported back from iframe location.href as the View proxy itself!
    const fakeBroker = {
      projectStatus: {
        phase: 'running',
        document: {
          sessionId: 'sess-1',
          targetId: 'target-1',
          url: `http://127.0.0.1:${upstreamPort}/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-1&forgeaxWorkspaceTarget=target-1`,
        },
        target: {
          sessionId: 'sess-1',
          targetId: 'target-1',
          url: `${selfOrigin}/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-1&forgeaxWorkspaceTarget=target-1`,
        },
      },
      snapshot() {
        return { projectStatus: this.projectStatus };
      },
    };

    const resolved = resolveBrokerUpstreamOrigins(fakeBroker, () => selfOrigin);
    assert.equal(resolved.targets.get('target-1')?.origin, `http://127.0.0.1:${upstreamPort}`);
    assert.equal(resolved.defaultOrigin?.origin, `http://127.0.0.1:${upstreamPort}`);

    const detach = attachSameOriginEngineProxy(resident.server, {
      resolveUpstream: createBrokerUpstreamResolver(() => fakeBroker, { selfOrigin: () => selfOrigin }),
      staticRoot,
      selfOrigin: () => selfOrigin,
      workspaceWsPath: resident.path,
    });
    t.after(() => detach());

    // Reopen workspace document multiple times — must reach Vite upstream cleanly, never hang!
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await fetch(
        `${selfOrigin}/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-1&forgeaxWorkspaceTarget=target-1`,
        { signal: AbortSignal.timeout(3000) },
      );
      assert.equal(res.status, 200);
      assert.match(await res.text(), /Vite Workspace OK/);
    }
    assert.equal(upstreamHits, 3);

    // Hop guard must reject recursive loops immediately with 508.
    const loopRes = await fetch(
      `${selfOrigin}/?forgeaxWorkspace=1&forgeaxWorkspaceSession=sess-1&forgeaxWorkspaceTarget=target-1`,
      { headers: { [PROXY_HOP_HEADER]: '2' }, signal: AbortSignal.timeout(3000) },
    );
    assert.equal(loopRes.status, 508);

    // /favicon.ico returns 200 SVG instead of 404 console error.
    const faviconRes = await fetch(`${selfOrigin}/favicon.ico`, { signal: AbortSignal.timeout(3000) });
    assert.equal(faviconRes.status, 200);
    assert.match(faviconRes.headers.get('content-type') ?? '', /image\/svg\+xml/);
    assert.match(await faviconRes.text(), /<svg/);
  });

  it('admits Play-originated asset.open for runtime assets onto projectTarget and keeps play.stop idempotent', async () => {
    const openedCalls = [];
    const projectTarget = {
      sessionId: 'sess-proj',
      targetId: 'proj-target-1',
      generation: 1,
      url: 'http://127.0.0.1:41234/?forgeaxWorkspace=1',
    };
    const playTarget = {
      sessionId: 'sess-play',
      targetId: 'play-target-1',
      generation: 3,
      worldId: 'world-play-1',
      url: 'http://127.0.0.1:41234/game.html?forgeaxWorkspace=game',
    };
    const runtimeMat = {
      guid: 'runtime:material:world-play-1:58',
      kind: 'material',
      name: 'Runtime material #58',
      path: 'runtime/material/58',
      source: 'runtime',
      previewable: true,
    };
    const runningStatus = { phase: 'running', sessionId: 'sess-proj', document: projectTarget, target: projectTarget };
    const fakeEngine = {
      project: {
        project: { id: 'concourse', name: 'Concourse', root: '/tmp/concourse' },
        status: runningStatus,
      },
      projectStatus: runningStatus,
      play: { phase: 'running', target: playTarget },
      previews: [],
    };
    const broker = new ViewWorkspaceBroker({
      engine: fakeEngine,
      toolApi: {
        describe(id) {
          if (id === 'engine.asset.open' || id === 'engine.play.stop') {
            return [{ id, callable: true, owner: { providerId: 'engine', generation: 1 } }];
          }
          return [];
        },
        run(id, input) {
          if (id === 'engine.asset.open') {
            openedCalls.push(input);
            return {
              terminal: Promise.resolve({
                outcome: 'completed',
                result: {
                  preview: {
                    target: {
                      sessionId: 'sess-proj',
                      targetId: 'proj-target-1:preview:mat58',
                      generation: 1,
                      url: 'http://127.0.0.1:41234/?forgeaxWorkspace=preview',
                    },
                    asset: runtimeMat,
                  },
                },
              }),
            };
          }
          return { terminal: Promise.resolve({ outcome: 'completed', result: {} }) };
        },
      },
    });
    broker.assets = [runtimeMat];

    // Calling asset.open with Play's targetId/generation must NOT fail with view-workspace-target-mismatch!
    await broker.invoke('asset.open', {
      projectId: 'concourse',
      guid: runtimeMat.guid,
      targetId: playTarget.targetId,
      targetGeneration: playTarget.generation,
    });
    assert.equal(openedCalls.length, 1);
    assert.equal(openedCalls[0].targetId, projectTarget.targetId);
    assert.equal(openedCalls[0].targetGeneration, projectTarget.generation);
    assert.equal(openedCalls[0].guid, runtimeMat.guid);

    // When Play is stopped, play.stop with empty args succeeds idempotently instead of failing $.targetId required.
    fakeEngine.play = undefined;
    const stopSnapshot = await broker.invoke('play.stop', {});
    assert.equal(stopSnapshot.play, null);
  });

  it('distinguishes pack-guid-collision titles and wires locale/panel/search UI hardening contracts', () => {
    assert.equal(packDiagnosticTitleKey({ code: 'pack-guid-collision' }), 'view.preparation.packGuidCollision');
    assert.equal(packDiagnosticTitleKey({ code: 'pack-source-syntax-error' }), 'view.preparation.packSyntaxError');

    const errorNoticeSrc = readFileSync(resolve(viewRoot, 'packages/view-components/src/ErrorNotice.tsx'), 'utf8');
    assert.match(errorNoticeSrc, /export function updateErrorNotice\(/);
    const errorHostSrc = readFileSync(
      resolve(viewRoot, 'packages/viewer/src/shell/WorkspaceCommandErrorHost.tsx'),
      'utf8',
    );
    assert.match(errorHostSrc, /updateErrorNotice\(id, localize\(t\)\)/);
    const componentsSrc = readFileSync(resolve(viewRoot, 'packages/view-components/src/components.tsx'), 'utf8');
    assert.match(componentsSrc, /const panelVisible = usePanelVisible\(\)/);
    const cssSrc = readFileSync(resolve(viewRoot, 'packages/view-components/src/styles/components.css'), 'utf8');
    assert.match(cssSrc, /-webkit-search-cancel-button/);
    const inspectorSrc = readFileSync(
      resolve(viewRoot, 'packages/view-plugin-inspector/src/ui/InspectorPanel.tsx'),
      'utf8',
    );
    assert.match(inspectorSrc, /const openTarget = workspace\?\.projectTarget \?\? null/);
  });

  it('routes Play sub-resources on a separate Vite port via Referer and Play entry paths', () => {
    const broker = {
      projectStatus: {
        phase: 'running',
        document: {
          sessionId: 'scene-sess',
          targetId: 'scene-target',
          url: 'http://localhost:51701/?forgeaxWorkspace=1&forgeaxWorkspaceTarget=scene-target',
        },
        target: {
          targetId: 'scene-target',
          url: 'http://localhost:51701/?forgeaxWorkspace=1',
        },
      },
      engine: {
        play: {
          phase: 'running',
          target: {
            sessionId: 'play-sess',
            targetId: 'play-target',
            url: 'http://localhost:51702/game.html?forgeaxWorkspace=game&forgeaxWorkspaceTarget=play-target',
          },
        },
      },
      pageSessions: new Map(),
      snapshot() { return {}; },
    };
    const resolver = createBrokerUpstreamResolver(() => broker, {
      selfOrigin: () => 'http://127.0.0.1:45232',
    });

    const playSubResource = resolver({
      request: {
        headers: {
          host: '127.0.0.1:45232',
          referer: 'http://127.0.0.1:45232/game.html?forgeaxWorkspace=game&forgeaxWorkspaceTarget=play-target',
        },
      },
      url: new URL('http://127.0.0.1:45232/assets/world.bin'),
      upstreamPathname: '/assets/world.bin',
    });
    assert.equal(playSubResource?.origin.origin, 'http://localhost:51702');

    const playMain = resolver({
      request: { headers: { host: '127.0.0.1:45232' } },
      url: new URL('http://127.0.0.1:45232/game-main.ts'),
      upstreamPathname: '/game-main.ts',
    });
    assert.equal(playMain?.origin.origin, 'http://localhost:51702');

    const sceneSubResource = resolver({
      request: {
        headers: {
          host: '127.0.0.1:45232',
          referer: 'http://127.0.0.1:45232/?forgeaxWorkspace=1&forgeaxWorkspaceTarget=scene-target',
        },
      },
      url: new URL('http://127.0.0.1:45232/assets/world.bin'),
      upstreamPathname: '/assets/world.bin',
    });
    assert.equal(sceneSubResource?.origin.origin, 'http://localhost:51701');
  });

  it('avoids block-in-p hydration warnings in EmptyState and moves hidden same-origin iframes offscreen', () => {
    const componentsSrc = readFileSync(
      resolve(viewRoot, 'packages/view-components/src/components.tsx'),
      'utf8',
    );
    assert.match(componentsSrc, /fx-empty__description/);
    const previewSrc = readFileSync(
      resolve(viewRoot, 'packages/view-workspace-core/src/preview-surface.ts'),
      'utf8',
    );
    assert.match(previewSrc, /left:\s*'-100000px',\s*top:\s*'-100000px'/);
  });
});
