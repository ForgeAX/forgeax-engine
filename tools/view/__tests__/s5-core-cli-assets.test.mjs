import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createToolApi, defineTool, toolJsonSchema } from '@forgeax/engine-tool-runtime';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import { createHostTransport } from '@forgeax/engine-devkit/host/transport';
import { resolveWorkspaceOperation } from '@forgeax/view-workspace-core/api';
import { ViewWorkspaceBroker } from '@forgeax/view-workspace-core/broker';
import viewWorkspaceCoreBackendPlugin from '@forgeax/view-workspace-core/backend';
import {
  VIEW_PACK_REVEAL_ACK_SERVICE,
  VIEW_PACK_REVEAL_SINGLE_TOPIC,
  VIEW_PACK_REVEAL_TOPIC,
  VIEW_WORKSPACE_OPERATIONS,
  createWorkspaceRequest,
} from '@forgeax/view-workspace-core/contract';
import { workspaceOperationResult } from '@forgeax/view-workspace-core/tool-runtime';
import { startViewerStaticServer } from '../src/viewer-static-server.ts';
import { WorkspaceFixture, transactionPreview } from './support/workspace-owner.mjs';

describe('S5 View Core, CLI, Assets and Cross-Origin regression contracts', () => {
  it('exports real JSON schemas and summaries for workspace operations and drops duplicate view.workspace.display.*', async () => {
    const host = await createBackendHost({ pairs: [] });
    const engineSchema = {
      type: 'object',
      properties: {
        root: { type: 'string', minLength: 1 },
        before: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1 },
      },
      required: ['root'],
    };
    const provider = host.context.toolApi.registerProvider({
      providerId: 's5-engine-fixture',
      sourceId: 'engine-workspace',
      realm: 'host',
      tools: [
        defineTool({
          id: 'engine.history.list',
          path: ['engine', 'history', 'list'],
          title: 'List history',
          summary: 'List recent Engine operations.',
          realm: 'host',
          argsSchema: toolJsonSchema(engineSchema),
          resultSchema: toolJsonSchema({ type: 'object' }),
          inputSchema: engineSchema,
          outputSchema: { type: 'object' },
          evidence: [],
        }, () => ({ entries: [] })),
      ],
    });
    const fiber = await host.context.plugin(viewWorkspaceCoreBackendPlugin);
    await fiber.await();
    try {
      // Duplicate view.workspace.display.* must not be registered alongside view.display.*
      assert.equal(host.context.toolApi.describe('view.workspace.display.bind', 'view-workspace').length, 0);
      assert.equal(host.context.toolApi.describe('view.workspace.display.status', 'view-workspace').length, 0);

      // View-owned operations carry real schemas and summaries
      for (const op of ['tabs.get', 'pack.reveal', 'scene.pick', 'play.start', 'presentation.page.open']) {
        const resolved = resolveWorkspaceOperation(op, host.context.toolApi);
        assert.ok(resolved.summary && !resolved.summary.startsWith('Workspace operation '), op);
        assert.equal(resolved.inputSchema?.type, 'object', op);
        assert.ok(resolved.inputSchema?.properties && typeof resolved.inputSchema.properties === 'object', op);
      }

      // Inherited history.list strips required root and exposes cursor + connectionId
      const historyList = resolveWorkspaceOperation('history.list', host.context.toolApi);
      const props = historyList.inputSchema.properties;
      assert.ok(props.before, 'history.list retains before');
      assert.ok(props.cursor, 'history.list documents cursor alias');
      assert.ok(props.connectionId, 'history.list exposes connectionId');
      assert.equal(historyList.inputSchema.required, undefined, 'root is auto-filled from open project');
    } finally {
      await fiber.dispose();
      await provider.revoke();
      await host.dispose();
    }
  });

  it('forwards history.list cursor alias as before to Engine', async () => {
    const received = [];
    const toolApi = createToolApi();
    const schema = toolJsonSchema({ type: 'object' });
    const provider = toolApi.registerProvider({
      providerId: 'history-fixture',
      sourceId: 'engine-workspace',
      realm: 'host',
      tools: [
        defineTool({
          id: 'engine.history.list',
          path: ['engine', 'history', 'list'],
          title: 'History list',
          summary: 'List history',
          realm: 'host',
          argsSchema: schema,
          resultSchema: schema,
          inputSchema: {},
          outputSchema: {},
          evidence: [],
        }, args => {
          received.push(args);
          return { entries: [], nextCursor: null };
        }),
      ],
    });
    const broker = new ViewWorkspaceBroker({
      toolApi,
      engine: { project: { project: { id: 'p', root: '/proj', name: 'Proj' } } },
    });
    try {
      await broker.call(createWorkspaceRequest('history.list', { cursor: 'cur-42', limit: 10 }, {
        clientId: 'cli',
        token: broker.accessToken,
      }));
      assert.equal(received.length, 1);
      assert.equal(received[0].root, '/proj');
      assert.equal(received[0].before, 'cur-42');
      assert.equal(received[0].cursor, undefined);
    } finally {
      await broker.dispose();
      await provider.revoke();
      await toolApi.dispose();
    }
  });

  it('supports omitted revision, single-output pack.reveal fallback, and outer CLI failure mapping', async () => {
    const transport = createHostTransport();
    const project = { id: 'proj', root: '/proj', name: 'Proj', assetRoots: ['assets'] };
    const broker = new ViewWorkspaceBroker({
      engine: {
        project: { project },
        subscribeProjectStatus() { return () => {}; },
      },
      packSources: async () => ({
        sources: [{
          sourcePath: 'assets/tree.pack.ts',
          revision: 'sha256:disk-rev',
          outputs: [{ guid: 'guid-tree-mesh', kind: 'mesh' }],
        }],
      }),
    });
    const unregister = broker.registerTransport(transport);
    const page = transport.connect({ kind: 'frontend', sourceId: 'view-frontend' });
    broker.attachPageSession(page.caller, transport);
    const packEvents = [];
    const singleEvents = [];
    page.subscribe(VIEW_PACK_REVEAL_TOPIC, event => packEvents.push(event));
    page.subscribe(VIEW_PACK_REVEAL_SINGLE_TOPIC, event => singleEvents.push(event));
    try {
      // Omit revision: matches current source revision automatically and triggers single-output fallback on pack-card-not-visible.
      const pending = broker.revealPack({
        projectId: 'proj',
        sourcePath: 'assets/tree.pack.ts',
        connectionId: page.caller.connectionId,
      });
      for (let i = 0; i < 60 && packEvents.length === 0; i++) await new Promise(r => setTimeout(r, 10));
      assert.equal(packEvents.length, 1);
      assert.equal(packEvents[0].revision, 'sha256:disk-rev');
      // Content Browser reports pack-card-not-visible for single-output pack -> broker falls back to VIEW_PACK_REVEAL_SINGLE_TOPIC
      const fallbackAck = await page.request(VIEW_PACK_REVEAL_ACK_SERVICE, {
        ...packEvents[0],
        shown: false,
        reason: 'pack-card-not-visible',
      });
      assert.equal(fallbackAck.ok, true);
      for (let i = 0; i < 60 && singleEvents.length === 0; i++) await new Promise(r => setTimeout(r, 10));
      assert.equal(singleEvents.length, 1);
      assert.equal(singleEvents[0].guid, 'guid-tree-mesh');
      await page.request(VIEW_PACK_REVEAL_ACK_SERVICE, { ...singleEvents[0], shown: true });
      const receipt = await pending;
      assert.equal(receipt.ok, true);
      assert.equal(receipt.code, 'shown');

      // CLI ToolApi failure mapping turns { ok: false, code } into an outer { ok: false, error } result
      const failed = workspaceOperationResult('pack.reveal', { ok: false, code: 'pack-card-not-visible', sourcePath: 'assets/tree.pack.ts' });
      assert.equal(failed.ok, false);
      assert.equal(failed.error.code, 'pack-card-not-visible');
      const succeeded = workspaceOperationResult('pack.reveal', { ok: true, code: 'shown' });
      assert.equal(succeeded.ok, true);
      assert.deepEqual(succeeded.value, { ok: true, code: 'shown' });
    } finally {
      page.close();
      unregister();
      transport.close();
      await broker.dispose();
    }
  });

  it('preserves Play binding across non-scene asset opens and retains resourceOpens across hot reload', async () => {
    let browserGen = 1;
    const target = { targetId: 'editor', sessionId: 'sess', worldId: 'world', width: 1280, height: 720, headed: true };
    const playTarget = { targetId: 'play-1', sessionId: 'play-sess', worldId: 'play-world', width: 1280, height: 720, headed: true };
    const assets = [
      { guid: 'scene-1', kind: 'scene', previewable: true, name: 'MainScene' },
      { guid: 'mesh-1', kind: 'mesh', previewable: true, name: 'HeroMesh' },
    ];
    let playRunning = false;
    const broker = new WorkspaceFixture({
      engine: {
        openProject: async ({ generation }) => ({
          project: { id: 'proj', root: '/proj', name: 'Proj' },
          get status() {
            return {
              phase: 'running',
              sessionId: target.sessionId,
              generation,
              target,
              browserGeneration: browserGen,
              document: { sessionId: target.sessionId, targetId: target.targetId, url: 'http://127.0.0.1/project', browserGeneration: browserGen },
            };
          },
          subscribeStatus() { return () => {}; },
        }),
        closeProject: async () => {},
        listAssets: async () => assets,
        openPreview: async ({ asset }) =>
          transactionPreview({
            asset,
            target: {
              targetId: asset.kind === 'scene' ? 'editor' : 'preview-mesh-1',
              sessionId: 'sess',
              worldId: asset.kind === 'scene' ? 'world' : 'world-mesh',
              width: 1280,
              height: 720,
              headed: true,
            },
          }),
        startPlay: async () => {
          playRunning = true;
          return {
            phase: 'running',
            target: playTarget,
            control: 'game',
            stop: async () => { playRunning = false; },
          };
        },
        stopPlay: async () => { playRunning = false; },
      },
    });
    try {
      await broker.openProject({ root: '/proj' });
      await broker.listAssets({ projectId: 'proj' });
      await broker.openAsset({ projectId: 'proj', guid: 'scene-1' });
      await broker.openAsset({ projectId: 'proj', guid: 'mesh-1' });
      assert.equal(broker.snapshot().resourceOpens.mesh.asset.name, 'HeroMesh');

      // Start Play, then open a mesh asset: Play binding must remain intact!
      await broker.call(createWorkspaceRequest('play.start', { projectId: 'proj' }, { clientId: 'cli', token: broker.accessToken }));
      assert.equal(broker.snapshot().targetBinding, 'play');
      await broker.openAsset({ projectId: 'proj', guid: 'mesh-1' });
      assert.equal(broker.snapshot().targetBinding, 'play');
      assert.equal(playRunning, true);

      // Same-project hot reload (browserGeneration bump) preserves open asset metadata (prevents blank tab title)
      browserGen = 2;
      const afterReload = broker.snapshot();
      assert.equal(afterReload.resourceOpens.mesh?.asset.name, 'HeroMesh');
      assert.equal(afterReload.resourceOpens.mesh?.preview, undefined);
    } finally {
      await broker.dispose();
    }
  });

  it('serves COOP, COEP, and CORP headers from viewer-static-server for crossOriginIsolated', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'view-coi-static-'));
    await writeFile(join(dir, 'index.html'), '<!doctype html><title>View</title>');
    await writeFile(join(dir, 'app.js'), 'export const ok = true;\n');
    const started = await startViewerStaticServer({ staticRoot: dir, port: 0 });
    try {
      const base = started.viewerUrl.replace(/\/$/, '');
      for (const path of ['/', '/app.js']) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 200, path);
        assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin', path);
        assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp', path);
        assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin', path);
      }
    } finally {
      await started.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
