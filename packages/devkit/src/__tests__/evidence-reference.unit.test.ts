import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { EngineWorkspaceProvider } from '@forgeax/engine-app/workspace';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import { pack } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compareRetainedEvidence,
  createEvidenceReferenceFromHistoryEntry,
  formatEvidenceReference,
  type parseEvidenceReference,
  resolveEvidenceReference,
} from '../evidence-reference.js';
import { createOperationHistoryStore } from '../operation-history.js';
import { runUnifiedCli } from '../unified-cli.js';
import { devKitWorkspacePlugin } from '../workspace-plugin.js';

const cleanup: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Encode a minimal deterministic RGBA PNG using Node's built-in zlib. */
function encodeRgbaPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++)
      c = (crcTable[(c ^ (buf[i] as number)) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const header = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(header), 0);
    return Buffer.concat([len, header, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0;
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4;
      const dst = y * (1 + width * 4) + 1 + x * 4;
      raw[dst] = pixels[src] ?? 0;
      raw[dst + 1] = pixels[src + 1] ?? 0;
      raw[dst + 2] = pixels[src + 2] ?? 0;
      raw[dst + 3] = pixels[src + 3] ?? 255;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function solidRgba(
  width: number,
  height: number,
  color: readonly [number, number, number, number],
  patch?: {
    x: number;
    y: number;
    w: number;
    h: number;
    color: readonly [number, number, number, number];
  },
): Buffer {
  const bytes = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inPatch =
        patch !== undefined &&
        x >= patch.x &&
        x < patch.x + patch.w &&
        y >= patch.y &&
        y < patch.y + patch.h;
      const [r, g, b, a] = inPatch ? patch.color : color;
      const off = (y * width + x) * 4;
      bytes[off] = r;
      bytes[off + 1] = g;
      bytes[off + 2] = b;
      bytes[off + 3] = a;
    }
  }
  return encodeRgbaPng(width, height, bytes);
}

async function createProjectFixture(prefix = 'forgeax-evidence-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(root);
  const historyDir = join(root, 'history');
  vi.stubEnv('FORGEAX_HISTORY_DIR', historyDir);
  await writeFile(
    join(root, 'forge.json'),
    JSON.stringify({
      schemaVersion: '3.0.0',
      id: 'evidence-proof',
      name: 'Evidence proof',
      roots: {},
    }),
  );
  await writeFile(join(root, 'package.json'), '{}');
  return { root, historyDir };
}

describe('evidence references, generation-safe resolution, and matched comparison', () => {
  it('records workspace picks into operation history, copies a reference, and resolves it via CLI with View closed', async () => {
    const { root } = await createProjectFixture('forgeax-evidence-cli-');
    const backend = await createBackendHost({});
    const treeAHandle = pack(11, 2);
    const treeBHandle = pack(12, 2);
    const worldId = 'world-forest-1';
    const target = {
      targetId: 'scene-target',
      sessionId: 'session-1',
      worldId,
      headed: true,
      width: 640,
      height: 360,
    };
    const pickResult = (x: number, y: number, handle: number) => ({
      targetId: target.targetId,
      worldId,
      frameId: 42,
      deviceGeneration: 1,
      viewIdentity: 'main-view',
      entityId: `${target.targetId}:${worldId}:${handle}`,
      entity: {
        handle,
        index: handle & 0xffffff,
        generation: (handle >>> 24) & 0xff,
        name: 'PineTree',
      },
      granularity: 'triangle',
      objectIdentityAvailable: true,
      viewport: { width: 640, height: 360, canvasWidth: 640, canvasHeight: 360 },
      coordinates: {
        display: { x, y },
        scene: { x, y },
        normalized: { u: x / 640, v: y / 360 },
        customDisplayMapping: false,
      },
      camera: {
        projection: 'perspective',
        far: 100,
        viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1],
        projectionMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
      assetProvenance: [
        {
          component: 'MeshRenderer',
          field: 'materials',
          origin: 'component',
          guid: '11111111-1111-4111-8111-111111111111',
          kind: 'material',
          sourcePath: 'assets/foliage.pack.ts',
          sourceRevision: 'rev-tree-wind-4',
          digest: 'sha256:abc123',
          generation: 4,
        },
      ],
    });
    const provider: EngineWorkspaceProvider = {
      openProject: ({ root: projectRoot }) => ({
        project: { id: 'evidence-proof', root: projectRoot },
        status: {
          phase: 'running',
          sessionId: target.sessionId,
          generation: 1,
          document: {
            sessionId: target.sessionId,
            targetId: target.targetId,
            url: 'http://127.0.0.1:4173',
            browserGeneration: 1,
          },
          target,
          browserGeneration: 1,
        },
        subscribeStatus: () => () => {},
      }),
      closeProject() {},
      listAssets: () => [{ guid: 'scene-1', kind: 'scene', name: 'Forest' }],
      openPreview: () => ({
        target,
        getCamera: () => ({ camera: {}, version: 0 }),
        tools: {
          tree: () => ({
            targetId: target.targetId,
            worldId,
            revision: 1,
            sampledAt: 1,
            nodes: [],
            nextOffset: null,
          }),
          inspect: () => {
            throw new Error('unused');
          },
          focus: () => ({}),
          pick: ({ x, y }) => pickResult(x, y, x < 320 ? treeAHandle : treeBHandle),
        },
      }),
    };

    const fiber = await backend.context.plugin(devKitWorkspacePlugin, {
      provider,
      hostBinding: { backend },
    });
    await fiber.await();
    const viewClient = backend.transport.connect({ kind: 'frontend', sourceId: 'view-frontend' });
    let opLeft: string;
    let opRight: string;
    try {
      await viewClient.request('engine.workspace.call', {
        operation: 'engine.project.open',
        args: { root },
      });
      await viewClient.request('engine.workspace.call', {
        operation: 'engine.asset.open',
        args: { projectId: 'evidence-proof', guid: 'scene-1' },
      });
      const leftPick = (await viewClient.request('engine.workspace.call', {
        operation: 'engine.target.pick',
        args: {
          targetId: target.targetId,
          targetGeneration: 1,
          x: 160,
          y: 180,
          granularity: 'triangle',
        },
      })) as { evidenceOperationId?: string; entityId?: string };
      const rightPick = (await viewClient.request('engine.workspace.call', {
        operation: 'engine.target.pick',
        args: {
          targetId: target.targetId,
          targetGeneration: 1,
          x: 480,
          y: 180,
          granularity: 'triangle',
        },
      })) as { evidenceOperationId?: string; entityId?: string };
      expect(leftPick.evidenceOperationId).toBeTruthy();
      expect(rightPick.evidenceOperationId).toBeTruthy();
      expect(leftPick.entityId).not.toBe(rightPick.entityId);
      opLeft = leftPick.evidenceOperationId as string;
      opRight = rightPick.evidenceOperationId as string;
    } finally {
      // Close View and backend completely before CLI inspection!
      viewClient.close();
      await fiber.dispose();
      await backend.dispose();
    }

    // With View completely closed, create copyable references and resolve them through the public CLI.
    const createdLeft = await runUnifiedCli([
      'engine',
      'history',
      'evidence',
      'create',
      '--root',
      root,
      '--operation-id',
      opLeft,
      '--note',
      'this tree flickers',
      '--json',
    ]);
    expect(createdLeft.ok).toBe(true);
    const { token: leftToken, reference: leftRef } = createdLeft.value as {
      token: string;
      reference: ReturnType<typeof parseEvidenceReference>;
    };
    const createdRight = await runUnifiedCli([
      'engine',
      'history',
      'evidence',
      'create',
      '--root',
      root,
      '--operation-id',
      opRight,
      '--json',
    ]);
    expect(createdRight.ok).toBe(true);
    const { token: rightToken } = createdRight.value as { token: string };

    expect(leftRef.note).toBe('this tree flickers');
    expect(leftRef.objectIdentityAvailable).toBe(true);
    expect(leftRef.entity).toMatchObject({
      handle: treeAHandle,
      index: 11,
      generation: 2,
      worldId,
      name: 'PineTree',
    });
    expect(leftRef.sources).toEqual([
      expect.objectContaining({
        kind: 'procedural',
        sourcePath: 'assets/foliage.pack.ts',
        revision: 'rev-tree-wind-4',
      }),
    ]);

    const resolvedLeft = await runUnifiedCli([
      'engine',
      'history',
      'evidence',
      'resolve',
      '--root',
      root,
      '--reference',
      leftToken,
      '--json',
    ]);
    const resolvedRight = await runUnifiedCli([
      'engine',
      'history',
      'evidence',
      'resolve',
      '--root',
      root,
      '--reference',
      rightToken,
      '--json',
    ]);
    expect(resolvedLeft.ok).toBe(true);
    expect(resolvedRight.ok).toBe(true);
    expect(resolvedLeft.value).toMatchObject({
      status: 'resolved',
      entityResolution: {
        available: true,
        status: 'retained-only',
        entity: { index: 11, generation: 2, handle: treeAHandle, worldId },
      },
      sources: [
        expect.objectContaining({
          sourcePath: 'assets/foliage.pack.ts',
          revision: 'rev-tree-wind-4',
        }),
      ],
    });
    expect(resolvedRight.value).toMatchObject({
      status: 'resolved',
      entityResolution: {
        available: true,
        status: 'retained-only',
        entity: { index: 12, generation: 2, handle: treeBHandle, worldId },
      },
    });
  });

  it('refuses reused entity slot IDs, detects resized viewports, another active run, and cross-project references', async () => {
    const { root } = await createProjectFixture('forgeax-evidence-guards-');
    const otherRoot = await mkdtemp(join(tmpdir(), 'forgeax-evidence-other-'));
    cleanup.push(otherRoot);
    const store = await createOperationHistoryStore(root);
    const originalHandle = pack(7, 1);
    const reusedSlotHandle = pack(7, 2); // Same slot index 7, bumped generation 2!
    let opId = '';
    await store.track(
      'engine.target.pick',
      { targetId: 'scene', x: 100, y: 120 },
      async () => ({
        outcome: 'succeeded',
        artifacts: [],
        result: {
          targetId: 'scene',
          worldId: 'world-A',
          runId: 'run-original',
          frameId: 19,
          deviceGeneration: 1,
          viewIdentity: 'main',
          entityId: `scene:world-A:${originalHandle}`,
          entity: { handle: originalHandle, index: 7, generation: 1, name: 'Tree' },
          granularity: 'triangle',
          objectIdentityAvailable: true,
          viewport: { width: 640, height: 360, canvasWidth: 640, canvasHeight: 360 },
          coordinates: {
            display: { x: 100, y: 120 },
            scene: { x: 100, y: 120 },
            normalized: { u: 100 / 640, v: 120 / 360 },
            customDisplayMapping: false,
          },
        },
      }),
      (id) => {
        opId = id;
      },
    );
    const entry = await store.get(opId);
    const ref = createEvidenceReferenceFromHistoryEntry(entry);
    const token = formatEvidenceReference(ref);

    // 1. Disposal + ID reuse: slot 7 now holds generation 2 — old reference MUST NOT match it!
    const reusedResolution = await resolveEvidenceReference(
      createOperationHistoryStore,
      root,
      token,
      {
        liveWorld: {
          worldId: 'world-A',
          entities: [{ handle: reusedSlotHandle, name: 'ReplacementTree' }],
          viewport: { width: 1280, height: 720 },
        },
        activeRunProbe: async () => ({
          active: true,
          kind: 'live-run',
          pid: process.pid,
          runId: 'run-replacement',
          worldId: 'world-B',
        }),
      },
    );
    expect(reusedResolution.status).toBe('partial');
    expect(reusedResolution.entityResolution).toMatchObject({
      available: false,
      status: 'reused-slot-generation-mismatch',
      entityIndex: 7,
      expectedGeneration: 1,
      actualGeneration: 2,
    });
    expect(reusedResolution.runState.status).toBe('another-active-run');
    expect(reusedResolution.limitations.map((item) => item.code)).toEqual(
      expect.arrayContaining(['entity-reused-slot', 'viewport-resized', 'another-active-run']),
    );

    // 2. Exact match against live World succeeds cleanly.
    const exactResolution = await resolveEvidenceReference(
      createOperationHistoryStore,
      root,
      token,
      {
        liveWorld: {
          worldId: 'world-A',
          entities: [{ handle: originalHandle, name: 'Tree' }],
          viewport: { width: 640, height: 360 },
        },
        activeRunProbe: async () => ({
          active: true,
          kind: 'live-run',
          pid: process.pid,
          runId: 'run-original',
          worldId: 'world-A',
        }),
      },
    );
    expect(exactResolution.status).toBe('resolved');
    expect(exactResolution.entityResolution).toMatchObject({
      available: true,
      status: 'live-exact',
      entity: { handle: originalHandle, index: 7, generation: 1 },
    });
    expect(exactResolution.runState.status).toBe('matching-active-run');

    // 3. On-disk active run probe detects another active run without touching or stopping it.
    await mkdir(join(root, '.forgeax'), { recursive: true });
    const sessionFile = join(root, '.forgeax', 'dev-session.json');
    await writeFile(
      sessionFile,
      JSON.stringify({
        root,
        endpoint: 'http://127.0.0.1:43210',
        pid: process.pid,
        revision: 'rev-newer',
        runId: 'run-other-live',
        loadId: 'load-2',
      }),
    );
    const diskProbe = await resolveEvidenceReference(createOperationHistoryStore, root, token);
    expect(diskProbe.runState.status).toBe('another-active-run');
    expect(diskProbe.limitations.some((item) => item.code === 'another-active-run')).toBe(true);

    // 4. Cross-project access control rejects resolving a reference under another root.
    const crossProject = await resolveEvidenceReference(
      createOperationHistoryStore,
      otherRoot,
      token,
    );
    expect(crossProject.status).toBe('unavailable');
    expect(crossProject.limitations[0]?.code).toBe('history-root-mismatch');
  });

  it('returns frame/region references with objectIdentityAvailable:false for run observer streams without guessing', async () => {
    const { root } = await createProjectFixture('forgeax-evidence-observe-');
    const store = await createOperationHistoryStore(root);
    const png = solidRgba(8, 8, [30, 120, 40, 255]);
    const digest = `sha256:${createHash('sha256').update(png).digest('hex')}`;
    let opId = '';
    await store.track(
      'engine.run.observe',
      { root },
      async () => ({
        outcome: 'succeeded',
        artifacts: [
          {
            kind: 'png',
            uri: `data:image/png;base64,${png.toString('base64')}`,
            mediaType: 'image/png',
            digest,
          },
        ],
        result: {
          status: {
            runId: 'run-42',
            worldIdentity: 'world-run-42',
            phase: 'ready',
            backend: 'hardware',
          },
          image: {
            capturedAt: '2026-12-15T04:00:00.000Z',
            revision: 'rev-1',
            frameId: 88,
            runId: 'run-42',
            worldIdentity: 'world-run-42',
            viewport: { width: 8, height: 8 },
            backend: 'hardware',
            objectIdentityAvailable: false,
            objectIdentityUnavailableReason: 'observer-stream-has-no-hit-data',
            referenceKind: 'frame',
            png: `data:image/png;base64,${png.toString('base64')}`,
          },
        },
      }),
      (id) => {
        opId = id;
      },
    );

    const entry = await store.get(opId);
    const regionRef = createEvidenceReferenceFromHistoryEntry(entry, {
      region: { x: 2, y: 2, width: 4, height: 4 },
    });
    expect(regionRef.kind).toBe('region');
    expect(regionRef.objectIdentityAvailable).toBe(false);
    expect(regionRef.objectIdentityUnavailableReason).toBe('observer-stream-has-no-hit-data');
    expect(regionRef.entity).toBeUndefined();
    expect(regionRef.coordinates?.region).toEqual({ x: 2, y: 2, width: 4, height: 4 });

    // Even if a live World is passed, resolution must NEVER infer an entity from it!
    const resolved = await resolveEvidenceReference(createOperationHistoryStore, root, regionRef, {
      liveWorld: {
        worldId: 'world-run-42',
        entities: [{ handle: pack(1, 1), name: 'LiveTree' }],
      },
    });
    expect(resolved.entityResolution).toEqual({
      available: false,
      status: 'unavailable',
      reason: 'observer-stream-has-no-hit-data',
    });
    expect(resolved.limitations.some((item) => item.code === 'object-identity-unavailable')).toBe(
      true,
    );
    expect(resolved.history?.artifact).toEqual({ index: 0, available: true, digest });
  });

  it('enforces bounded retention and explicitly reports expired or tampered artifacts', async () => {
    const { root, historyDir } = await createProjectFixture('forgeax-evidence-retention-');
    const store = await createOperationHistoryStore(root, historyDir, { maxEntries: 2 });
    const png = solidRgba(4, 4, [10, 20, 30, 255]);
    const digest = `sha256:${createHash('sha256').update(png).digest('hex')}`;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 5));
      await store.track(
        'dev.capture',
        { frame: i },
        async () => ({
          outcome: 'succeeded',
          artifacts: [
            {
              kind: 'png',
              uri: `data:image/png;base64,${png.toString('base64')}`,
              mediaType: 'image/png',
              digest,
            },
          ],
          result: { frameId: i, viewport: { width: 4, height: 4 } },
        }),
        (id) => ids.push(id),
      );
    }

    // Oldest entry (ids[0]) was pruned by bounded retention.
    const listed = await store.list();
    expect(listed.items.map((item) => item.id)).toEqual([ids[2], ids[1]]);
    const pruned = await resolveEvidenceReference(
      createOperationHistoryStore,
      root,
      {
        operationId: ids[0] as string,
      },
      { store },
    );
    expect(pruned.status).toBe('unavailable');
    expect(pruned.limitations[0]?.code).toBe('history-entry-missing');

    // Deleting the PNG artifact on disk while keeping record.json reports artifact-expired.
    await rm(join(historyDir, ids[1] as string, 'artifacts', '0.png'));
    const expired = await resolveEvidenceReference(
      createOperationHistoryStore,
      root,
      {
        operationId: ids[1] as string,
      },
      { store },
    );
    expect(expired.history?.available).toBe(true);
    expect(expired.history?.artifact?.available).toBe(false);
    expect(expired.limitations.some((item) => item.code === 'artifact-expired')).toBe(true);

    // Tampering with artifact bytes reports artifact-digest-mismatch.
    await writeFile(
      join(historyDir, ids[2] as string, 'artifacts', '0.png'),
      Buffer.from('corrupt'),
    );
    const tampered = await resolveEvidenceReference(
      createOperationHistoryStore,
      root,
      {
        operationId: ids[2] as string,
      },
      { store },
    );
    expect(tampered.limitations.some((item) => item.code === 'artifact-digest-mismatch')).toBe(
      true,
    );
  });

  it('compares two retained outputs at matched camera, time, and quality and flags every input mismatch', async () => {
    const { root } = await createProjectFixture('forgeax-evidence-compare-');
    const store = await createOperationHistoryStore(root);
    const beforePng = solidRgba(8, 8, [40, 120, 40, 255]);
    const afterPng = solidRgba(8, 8, [40, 120, 40, 255], {
      x: 2,
      y: 2,
      w: 2,
      h: 2,
      color: [220, 40, 40, 255],
    });
    const mismatchedPng = solidRgba(16, 16, [40, 120, 40, 255]);
    const recordCapture = async (
      png: Buffer,
      meta: {
        revision: string;
        frameId: number;
        elapsedSeconds: number;
        width: number;
        height: number;
        backend: string;
        viewZ: number;
      },
    ) => {
      const digest = `sha256:${createHash('sha256').update(png).digest('hex')}`;
      let id = '';
      await store.track(
        'dev.capture',
        { root },
        async () => ({
          outcome: 'succeeded',
          artifacts: [
            {
              kind: 'png',
              uri: `data:image/png;base64,${png.toString('base64')}`,
              mediaType: 'image/png',
              digest,
            },
          ],
          result: {
            revision: meta.revision,
            frameId: meta.frameId,
            elapsedSeconds: meta.elapsedSeconds,
            backend: meta.backend,
            viewportOutputMode: 'lit',
            viewport: { width: meta.width, height: meta.height },
            camera: {
              projection: 'perspective',
              fov: 1.0472,
              near: 0.1,
              far: 100,
              viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, meta.viewZ, 1],
            },
          },
        }),
        (recorded) => {
          id = recorded;
        },
      );
      return id;
    };

    const beforeId = await recordCapture(beforePng, {
      revision: 'rev-before-fix',
      frameId: 120,
      elapsedSeconds: 2.0,
      width: 8,
      height: 8,
      backend: 'hardware',
      viewZ: -5,
    });
    const afterMatchedId = await recordCapture(afterPng, {
      revision: 'rev-after-fix',
      frameId: 120,
      elapsedSeconds: 2.0,
      width: 8,
      height: 8,
      backend: 'hardware',
      viewZ: -5,
    });
    const afterMismatchedId = await recordCapture(mismatchedPng, {
      revision: 'rev-after-fix',
      frameId: 185,
      elapsedSeconds: 3.1,
      width: 16,
      height: 16,
      backend: 'software',
      viewZ: -9,
    });

    // Matched before/after via public CLI with View closed!
    const matchedCli = await runUnifiedCli([
      'engine',
      'history',
      'compare',
      '--root',
      root,
      '--before',
      beforeId,
      '--after',
      afterMatchedId,
      '--region',
      JSON.stringify({ x: 2, y: 2, width: 2, height: 2 }),
      '--json',
    ]);
    expect(matchedCli.ok).toBe(true);
    expect(matchedCli.value).toMatchObject({
      matchedInputs: true,
      mismatches: [],
      pixelComparison: {
        available: true,
        width: 8,
        height: 8,
        totalPixels: 64,
        changedPixels: 4,
        identical: false,
        region: {
          x: 2,
          y: 2,
          width: 2,
          height: 2,
          totalPixels: 4,
          changedPixels: 4,
          changedRatio: 1,
        },
      },
    });

    // Mismatched camera, time, viewport, and backend must be reported explicitly!
    const mismatched = await compareRetainedEvidence(
      createOperationHistoryStore,
      root,
      beforeId,
      afterMismatchedId,
    );
    expect(mismatched.matchedInputs).toBe(false);
    expect(mismatched.mismatches.map((m) => m.field)).toEqual(
      expect.arrayContaining([
        'camera.viewMatrix',
        'time.frameId',
        'time.elapsedSeconds',
        'quality.viewport',
        'quality.backend',
      ]),
    );
    expect(mismatched.pixelComparison).toMatchObject({
      available: false,
      reason: 'dimension-mismatch',
    });
  });
});
