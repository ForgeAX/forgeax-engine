import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, defineSystem, Update, World } from '@forgeax/engine-ecs';
import {
  Camera,
  Materials,
  MeshRenderer,
  SceneInstance,
  samplerContribution,
} from '@forgeax/engine-render';
import { ChildOf, Children, GlobalTransform, Name, Transform } from '@forgeax/engine-scene';
import type { Asset, AssetHandle, MaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  publishBrowserFrameCompleted,
  publishBrowserFrameSubmitted,
} from '../browser-frame-signal';
import { levelServicePlugin } from '../levels/level-service';
import { createAppObservation } from '../observation';
import type { App } from '../types';
import { formatRuntimeAssetGuid } from '../workspace-asset-references';
import { engineWorkspaceBrowserPlugin } from '../workspace-browser';
import { publishWorkspaceAssets } from './workspace-asset-fixture';

const guid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('workspace browser plugin lifecycle', () => {
  it('forwards optional UV channel reads to the exact live resource owner', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const app = {
      world,
      assets,
      renderer: { inspect: () => ({ state: 'alive', frame: { frameId: 1 } }) },
      execution: { report: () => ({ world: { identity: world.identity } }) },
      observation: createAppObservation(world, {} as never, { report: () => ({}) }),
      start: () => ({ unwrap() {} }),
      resume: () => ({ unwrap() {} }),
      pause: () => ({ unwrap() {} }),
      onError: () => () => {},
    } as unknown as App;
    const events = new EventTarget();
    const document = {
      documentElement: { dataset: {}, removeAttribute() {} },
      defaultView: { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} },
    };
    const canvas = {
      dataset: {},
      style: {},
      width: 400,
      height: 300,
      clientWidth: 400,
      clientHeight: 300,
      ownerDocument: document,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
    } as unknown as HTMLCanvasElement;
    const listeners = new Set<(value: unknown) => void>();
    const replies = new Map<string, (value: Record<string, unknown>) => void>();
    const get = vi.fn(() => ({
      mode: 'material' as const,
      collision: false,
      bounds: false,
      capabilities: { wireframe: false, collision: false, bounds: false },
      uv: { channels: [0, 3] },
    }));
    const context = await createWorldContext(world);
    let id = 0;
    const command = (operation: string, input: unknown) => {
      const requestId = String(++id);
      const response = new Promise<Record<string, unknown>>((resolve) =>
        replies.set(requestId, resolve),
      );
      for (const listener of listeners)
        listener({ kind: 'command', id: requestId, sessionId: 'session', operation, input });
      return response;
    };
    try {
      const fiber = context.plugin(engineWorkspaceBrowserPlugin, {
        app,
        canvas,
        project: { id: 'project', root: '/project' },
        target: {
          targetId: 'target',
          sessionId: 'session',
          worldId: world.identity,
          headed: true,
          width: 400,
          height: 300,
          url: 'http://localhost/',
        },
        initialAsset: { guid, kind: 'mesh' },
        transport: {
          request: async (_service, payload) => {
            const value = payload as Record<string, unknown>;
            replies.get(String(value.id))?.(value);
            return {};
          },
          subscribe: (_topic, listener) => {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
        },
        openResourcePreview: async () => ({ close: async () => {}, display: { get, set: get } }),
      });
      await fiber.await();
      expect(
        await command('preview.display.get', {
          targetId: 'target',
          previewOwner: 'target',
          uvChannel: 3,
        }),
      ).toMatchObject({ kind: 'result', value: { uv: { channels: [0, 3] } } });
      expect(get).toHaveBeenLastCalledWith({ uvChannel: 3 });
      await command('preview.display.get', { targetId: 'target', previewOwner: 'target' });
      expect(get).toHaveBeenLastCalledWith(undefined);
      const before = get.mock.calls.length;
      await command('preview.display.get', {
        targetId: 'target',
        previewOwner: 'retired',
        uvChannel: 0,
      });
      expect(get).toHaveBeenCalledTimes(before);
      await fiber.dispose();
      expect(listeners.size).toBe(0);
    } finally {
      await context.fiber.dispose();
      assets.dispose();
    }
  });

  it('dispatches actual World tools and revokes its handler and borrowed preview through the Fiber', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    for (const component of [Camera, SceneInstance, ChildOf, Children, GlobalTransform, Transform])
      world.components.register(component).unwrap();
    const entity = world.spawn({ component: Name, data: { value: 'Persistent' } }).unwrap();
    publishWorkspaceAssets(assets, [
      { guid, asset: { kind: 'scene', entities: { root: { components: {} } } } },
    ]);
    const setInputAllowed = vi.fn();
    const app = {
      world,
      assets,
      renderer: {
        inspect: () => ({
          state: 'alive',
          frame: { frameId: 3 },
          environment: { status: 'candidate' },
        }),
      },
      execution: { report: () => ({ world: { identity: world.identity } }) },
      input: { setInputAllowed },
      observation: createAppObservation(world, {} as never, { report: () => ({}) }),
      start: vi.fn(() => ({ unwrap() {} })),
      resume: vi.fn(() => ({ unwrap() {} })),
      pause: vi.fn(() => ({ unwrap() {} })),
      onError: vi.fn(() => () => {}),
    } as unknown as App;
    const dataset: Record<string, string> = {};
    const canvasAttributes = new Map<string, string>();
    let canvasHidden = false;
    const frameEvents = new EventTarget();
    const capturePixels = vi.fn(() => 'data:image/png;base64,new-size');
    const canvas = {
      dataset,
      getAttribute: (name: string) => canvasAttributes.get(name) ?? null,
      removeAttribute() {},
      addEventListener: frameEvents.addEventListener.bind(frameEvents),
      removeEventListener: frameEvents.removeEventListener.bind(frameEvents),
      dispatchEvent: frameEvents.dispatchEvent.bind(frameEvents),
      toDataURL: capturePixels,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
      ownerDocument: {
        documentElement: {
          dataset,
          removeAttribute: () => {
            delete dataset.forgeaxWorkspaceReady;
          },
        },
        defaultView: { devicePixelRatio: 2, addEventListener() {}, removeEventListener() {} },
      },
      style: {},
      width: 0,
      height: 0,
    } as unknown as HTMLCanvasElement;
    Object.defineProperties(canvas, {
      clientWidth: { get: () => (canvasHidden ? 0 : Number.parseFloat(canvas.style.width) || 0) },
      clientHeight: { get: () => (canvasHidden ? 0 : Number.parseFloat(canvas.style.height) || 0) },
    });
    vi.stubGlobal('devicePixelRatio', canvas.ownerDocument.defaultView?.devicePixelRatio);
    Object.assign(canvas.ownerDocument, {
      body: { append() {} },
      createElement: () => ({
        ownerDocument: canvas.ownerDocument,
        style: {},
        append() {},
        remove() {},
      }),
    });
    const editingLevels = { create: vi.fn(), exchangeVisual: vi.fn() };
    const context = await createWorldContext(world, [levelServicePlugin(editingLevels)]);
    const listeners = new Set<(value: unknown) => void>();
    let releaseFrame = () => {};
    let childCreation: { entered: () => void; resume: Promise<void> } | undefined;
    let draining = false;
    const destroyed: string[] = [];
    let childWorldIdentity: string | undefined;
    const unknownFailure: Record<string, unknown> = { opaqueCounter: 1n };
    unknownFailure.self = unknownFailure;
    const childInspection = {
      state: 'alive',
      surface: 'available',
      frame: {
        frameId: 17,
        deviceGeneration: 7,
        pendingCompletionCount: 1,
        pendingCompletions: [
          {
            frameId: 17,
            deviceGeneration: 7,
            presentation: 'ready',
            queue: 'pending',
            reflection: 'not-required',
          },
        ],
      },
      environment: {
        status: 'candidate',
        source: 'image',
        candidate: { signature: 'child-cubemap', generation: 7 },
      },
      recovery: { lastOutcome: 'none', candidateGeneration: 7 },
      iblBinding: {
        status: 'binding-chain-consistent',
        frameId: 17,
        deviceGeneration: 7,
        active: 'fallback',
        resources: { prefilter: { viewIdentity: 701, samplerIdentity: 702, deviceGeneration: 7 } },
      },
      meshMaterialBindings: [
        {
          worldIdentity: 'child',
          entityKey: 42,
          bindings: [{ handle: 4, source: 'mesh-default' }],
          diagnostics: [
            {
              code: 'mesh-renderer-material-override-invalid',
              slotIndex: 0,
              handle: 4,
              detail: unknownFailure,
            },
          ],
          residency: [
            {
              readiness: 'pending',
              samplers: [],
              textures: [],
              preparationFailure: {
                code: 'pipeline-pending',
                expected: 'A prepared material',
                hint: 'Inspect material preparation',
                detail: unknownFailure,
                cause: unknownFailure,
              },
            },
          ],
        },
      ],
      featureGraph: { compileAttempts: 1, compileFailures: 1, accepted: 0 },
      featureDiagnostics: [
        {
          identity: 'child-feature',
          status: 'failed',
          latestError: {
            code: 'render-feature-preparation-failed',
            expected: 'A prepared graphics pipeline',
            hint: 'Inspect the preparation owner',
            detail: { stage: 'prepare', reason: 'pipeline-pending', opaque: unknownFailure },
            cause: unknownFailure,
          },
          inspection: { unsafeProducerDetail: 'not-copied' },
        },
      ],
    };
    const childStepFrame = vi.fn(() => ({
      ok: false,
      error: { code: 'app-frame-step-invalid', detail: { reason: 'credit' } },
    }));
    const replies = new Map<string, (value: Record<string, unknown>) => void>();
    let responseGate: { ids: string[]; entered: () => void; resume: Promise<void> } | undefined;
    const failures: Record<string, unknown>[] = [];
    const pickErrors: Record<string, unknown>[] = [];
    const picked: Record<string, unknown>[] = [];
    const transport = {
      async request(_service: string, payload: unknown) {
        const value = payload as Record<string, unknown>;
        if (value.kind === 'failed') failures.push(value);
        if (value.kind === 'pick-error') pickErrors.push(value);
        if (value.kind === 'picked') picked.push(value);
        replies.get(String(value.id))?.(value);
        if (responseGate?.ids.includes(String(value.id))) {
          responseGate.entered();
          await responseGate.resume;
        }
        return {};
      },
      subscribe(_topic: string, onValue: (value: unknown) => void) {
        listeners.add(onValue);
        return () => {
          listeners.delete(onValue);
        };
      },
    };
    let counter = 0;
    const command = (operation: string, input: unknown) => {
      const id = String(++counter);
      const result = new Promise<Record<string, unknown>>((resolve) => replies.set(id, resolve));
      for (const listener of [...listeners])
        listener({ kind: 'command', id, sessionId: 'session', operation, input });
      return result;
    };
    try {
      for (let cycle = 0; cycle < 10; cycle++) {
        const fiber = await context.plugin(engineWorkspaceBrowserPlugin, {
          app,
          canvas,
          transport,
          async createPreviewApp({ context: scope, targetId }) {
            expect(targetId).toBe('child');
            if (childCreation) {
              childCreation.entered();
              await childCreation.resume;
            }
            expect(scope.get('levels')).toBeUndefined();
            const previewLevels = { create: vi.fn(), exchangeVisual: vi.fn() };
            const levels = await scope.plugin(levelServicePlugin(previewLevels));
            expect(scope.get('levels')).toBe(previewLevels);
            expect(context.get('levels')).toBe(editingLevels);
            const childAssets = new AssetRegistry();
            publishWorkspaceAssets(childAssets, [
              { guid, asset: { kind: 'scene', entities: { root: { components: {} } } } },
            ]);
            const childWorld = new World({ assets: childAssets });
            childWorldIdentity = childWorld.identity;
            for (const binding of childInspection.meshMaterialBindings)
              binding.worldIdentity = childWorld.identity;
            for (const component of [
              Camera,
              SceneInstance,
              ChildOf,
              Children,
              GlobalTransform,
              Transform,
            ])
              childWorld.components.register(component).unwrap();
            const owner = await scope.plugin({
              name: 'test-preview-renderer-and-world',
              provide: ['world'],
              apply(ctx) {
                ctx.provide('world', childWorld);
                ctx.effect(() => () => {
                  destroyed.push(childWorld.identity);
                });
              },
            });
            const frame = new Promise<void>((resolve) => {
              releaseFrame = resolve;
            });
            return {
              ...app,
              world: childWorld,
              assets: childAssets,
              renderer: { inspect: () => childInspection },
              execution: { report: () => ({ world: { identity: childWorld.identity } }) },
              stepFrame: childStepFrame,
              observation: createAppObservation(childWorld, {} as never, { report: () => ({}) }),
              async dispose() {
                draining = true;
                await frame;
                await owner.dispose();
                await levels.dispose();
                childAssets.dispose();
                return { ok: true, value: undefined };
              },
            } as unknown as App;
          },
          surface: canvas as unknown as HTMLElement,
          project: { id: 'project', root: '/project' },
          target: {
            targetId: 'target',
            sessionId: 'session',
            worldId: world.identity,
            width: 320,
            height: 240,
            headed: true,
          },
        });
        await fiber.await();
        expect(dataset.forgeaxWorkspaceReady).toBe('true');
        const tools = context.engineWorkspaceTargetTools;
        expect(tools?.pick).toBeTypeOf('function');
        if (!tools?.pick) throw new Error('Expected the actual target tools');
        const pickSpy = vi.spyOn(tools, 'pick');
        if (cycle === 0) {
          const missing = await command('openPreview', {
            asset: { guid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', kind: 'scene' },
            width: 320,
            height: 240,
          });
          expect(missing).toMatchObject({
            ok: false,
            error: {
              code: expect.not.stringContaining('browser-failure'),
              hint: expect.not.stringContaining('[object Object]'),
            },
          });
        }
        const opened = await command('openPreview', {
          asset: { guid, kind: 'scene' },
          width: 320,
          height: 240,
        });
        expect(opened, JSON.stringify(opened)).toMatchObject({ ok: true });
        const previewOwner = (opened.value as { previewOwner: string }).previewOwner;
        const presentation = context.engineWorkspacePresentation;
        if (!presentation) throw new Error('Workspace presentation must be installed');
        const ownedTarget = presentation.resolveTarget?.('target');
        expect(ownedTarget?.target.targetId).toBe('target');
        expect(presentation.resolveTarget?.('missing')).toBeUndefined();
        if (cycle === 0) {
          const click = Object.assign(new Event('click'), { button: 0, clientX: 10, clientY: 10 });
          expect(() => frameEvents.dispatchEvent(click)).not.toThrow();
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(pickSpy).not.toHaveBeenCalled();
          expect(
            await command('target.pick', { x: 10, y: 10, targetId: 'target', previewOwner }),
          ).toMatchObject({
            ok: false,
            error: {
              code: 'engine-workspace-frame-unavailable',
              detail: { reason: 'missing-frame' },
            },
          });
          expect(failures).toEqual([]);
          pickSpy.mockRejectedValueOnce(new Error('async-pick-failure'));
          expect(
            await command('target.pick', {
              x: 10,
              y: 10,
              granularity: 'triangle',
              targetId: 'target',
              previewOwner,
            }),
          ).toMatchObject({
            ok: false,
            error: { code: 'engine-workspace-browser-failure', hint: 'async-pick-failure' },
          });
          expect(pickSpy).toHaveBeenLastCalledWith({ x: 10, y: 10, granularity: 'triangle' });
          expect(failures).toEqual([]);
          expect(pickErrors).toEqual([]);
          expect(picked).toEqual([]);
        }
        expect(
          await command('target.control', { targetId: 'target', previewOwner, mode: 'player' }),
        ).toMatchObject({ ok: false, error: { code: 'engine-workspace-capability-unavailable' } });
        if (cycle === 0) publishBrowserFrameSubmitted(canvas, { frameId: 1, deviceGeneration: 0 });
        canvasHidden = true;
        const resized = await command('resize', {
          targetId: 'target',
          previewOwner,
          width: 400,
          height: 300,
        });
        expect(resized).toMatchObject({
          ok: true,
          value: { target: { width: 400, height: 300, worldId: world.identity } },
        });
        expect([canvas.width, canvas.height]).toEqual([400, 300]);
        canvasHidden = false;
        if (cycle === 0) {
          canvasAttributes.set('data-forgeax-render-width-limit', '160');
          canvasAttributes.set('data-forgeax-render-height-limit', '90');
          await command('resize', { targetId: 'target', previewOwner, width: 1204, height: 658 });
          expect([canvas.width, canvas.height]).toEqual([160, 87]);
          canvasAttributes.clear();
          await command('resize', { targetId: 'target', previewOwner, width: 400, height: 300 });
          const capture = command('capture', { targetId: 'target', previewOwner });
          publishBrowserFrameCompleted(canvas, {
            frameId: 1,
            deviceGeneration: 0,
            presentation: 'ready',
          });
          publishBrowserFrameSubmitted(canvas, { frameId: 2, deviceGeneration: 0 });
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(capturePixels).not.toHaveBeenCalled();
          publishBrowserFrameCompleted(canvas, {
            frameId: 2,
            deviceGeneration: 0,
            presentation: 'pending',
          });
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(
            capturePixels,
            'pending GPU completion cannot qualify capture',
          ).not.toHaveBeenCalled();
          publishBrowserFrameCompleted(canvas, {
            frameId: 2,
            deviceGeneration: 0,
            presentation: 'ready',
            displayMapping: { width: 200, height: 150 },
          });
          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(
            capturePixels,
            'old-size completion cannot qualify the resized canvas',
          ).not.toHaveBeenCalled();
          publishBrowserFrameSubmitted(canvas, { frameId: 3, deviceGeneration: 0 });
          publishBrowserFrameCompleted(canvas, {
            frameId: 3,
            deviceGeneration: 0,
            presentation: 'ready',
            displayMapping: { width: 400, height: 300 },
          });
          expect(await capture).toMatchObject({
            ok: true,
            value: { frameId: 3, width: 400, height: 300 },
          });
          expect(capturePixels).toHaveBeenCalledOnce();
          const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
          try {
            dataset.forgeaxPreviewRhiWindow = JSON.stringify({
              targetId: 'target',
              worldIdentity: world.identity,
              status: 'recording',
              frames: [{ frameId: 3 }],
            });
            const stalled = command('capture', { targetId: 'target', previewOwner });
            await new Promise((resolve) => setTimeout(resolve, 40));
            clock.mockReturnValue(11_001);
            expect(await stalled).toMatchObject({
              ok: false,
              error: {
                code: 'engine-workspace-browser-failure',
                detail: {
                  targetId: 'target',
                  worldIdentity: world.identity,
                  rhiCapture: {
                    targetId: 'target',
                    worldIdentity: world.identity,
                    status: 'recording',
                    frames: [{ frameId: 3 }],
                  },
                  frameFloor: 3,
                  submittedFrame: 3,
                  readyCompletedFrame: 3,
                  renderer: { state: 'alive', environment: { status: 'candidate' } },
                },
              },
            });
            expect(capturePixels).toHaveBeenCalledOnce();
            dataset.forgeaxPreviewRhiWindow = JSON.stringify({
              targetId: 'target',
              worldIdentity: 'another-world',
              status: 'uploaded',
            });
            const wrongWorld = command('capture', { targetId: 'target', previewOwner });
            await new Promise((resolve) => setTimeout(resolve, 40));
            clock.mockReturnValue(22_002);
            const rejected = await wrongWorld;
            expect(rejected).toMatchObject({ ok: false });
            expect((rejected.error as { detail: unknown }).detail).not.toHaveProperty('rhiCapture');
          } finally {
            delete dataset.forgeaxPreviewRhiWindow;
            clock.mockRestore();
          }
        }
        expect([canvas.style.width, canvas.style.height]).toEqual(['200px', '150px']);
        expect(
          await command('resize', { targetId: 'target', previewOwner, width: 0, height: 300 }),
        ).toMatchObject({ ok: false });
        expect(canvas.width).toBe(400);
        const selected = await command('entity.inspect', {
          targetId: 'target',
          previewOwner,
          entityId: `target:${world.identity}:${entity}`,
        });
        expect(selected).toMatchObject({
          ok: true,
          value: { name: 'Persistent', worldId: world.identity },
        });
        const stale = await command('entity.inspect', {
          targetId: 'target',
          previewOwner: 'stale',
          entityId: `target:${world.identity}:${entity}`,
        });
        expect(stale).toMatchObject({
          ok: false,
          error: { code: 'engine-workspace-target-stale' },
        });
        if (cycle === 0) {
          let resumeCreation = () => {};
          const creationEntered = new Promise<void>((resolve) => {
            childCreation = {
              entered: resolve,
              resume: new Promise<void>((resume) => {
                resumeCreation = resume;
              }),
            };
          });
          const childOpening = command('openPreview', {
            targetId: 'target',
            previewTargetId: 'child',
            asset: { guid, kind: 'scene' },
          });
          await creationEntered;
          let tree: Record<string, unknown> | undefined;
          let inspected: Record<string, unknown> | undefined;
          let staleQuery: Record<string, unknown> | undefined;
          let cancelledQuery: Record<string, unknown> | undefined;
          const inspectSpy = vi.spyOn(tools, 'inspect');
          void command('scene.tree.get', { targetId: 'target', previewOwner }).then((value) => {
            tree = value;
          });
          void command('entity.inspect', {
            targetId: 'target',
            previewOwner,
            entityId: `target:${world.identity}:${entity}`,
          }).then((value) => {
            inspected = value;
          });
          void command('entity.inspect', {
            targetId: 'target',
            previewOwner: 'stale',
            entityId: `target:${world.identity}:${entity}`,
          }).then((value) => {
            staleQuery = value;
          });
          void command('entity.inspect', {
            targetId: 'target',
            previewOwner,
            entityId: `target:${world.identity}:${entity}`,
          }).then((value) => {
            cancelledQuery = value;
          });
          for (const listener of [...listeners])
            listener({ kind: 'cancel', id: String(counter), sessionId: 'session' });
          const queuedResize = command('resize', {
            targetId: 'target',
            previewOwner,
            width: 401,
            height: 300,
          });
          let queriesAvailable = false;
          try {
            await vi.waitFor(() => {
              expect(tree).toMatchObject({
                ok: true,
                value: {
                  nodes: expect.arrayContaining([
                    expect.objectContaining({ name: 'Persistent', entity }),
                  ]),
                },
              });
              expect(inspected).toMatchObject({
                ok: true,
                value: { name: 'Persistent', worldId: world.identity },
              });
              expect(staleQuery).toMatchObject({
                ok: false,
                error: { code: 'engine-workspace-target-stale' },
              });
              expect(cancelledQuery).toMatchObject({ ok: false });
            });
            expect(inspectSpy).toHaveBeenCalledOnce();
            expect(canvas.width).toBe(400);
            queriesAvailable = true;
          } finally {
            childCreation = undefined;
            resumeCreation();
            await childOpening;
            if (!queriesAvailable) releaseFrame();
          }
          const child = await childOpening;
          expect(await queuedResize).toMatchObject({ ok: true });
          expect(canvas.width).toBe(401);
          await command('resize', { targetId: 'target', previewOwner, width: 400, height: 300 });
          expect(child).toMatchObject({ ok: true, value: { target: { targetId: 'child' } } });
          const childOwner = (child.value as { previewOwner: string }).previewOwner;
          const childClock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
          try {
            const stalledChild = command('capture', {
              targetId: 'child',
              previewOwner: childOwner,
            });
            await new Promise((resolve) => setTimeout(resolve, 40));
            // Cold-start captures (readyCompleted === undefined) allow a 30s budget.
            childClock.mockReturnValue(31_001);
            const rejectedChild = await stalledChild;
            expect(rejectedChild).toMatchObject({
              ok: false,
              error: {
                code: 'engine-workspace-browser-failure',
                detail: {
                  targetId: 'child',
                  worldIdentity: childWorldIdentity,
                  renderer: {
                    ...childInspection,
                    meshMaterialBindings: [
                      {
                        worldIdentity: childWorldIdentity,
                        entityKey: 42,
                        bindings: [{ handle: 4, source: 'mesh-default' }],
                        diagnostics: [
                          {
                            code: 'mesh-renderer-material-override-invalid',
                            slotIndex: 0,
                            handle: 4,
                          },
                        ],
                        residency: [
                          {
                            readiness: 'pending',
                            samplers: [],
                            textures: [],
                            preparationFailure: {
                              code: 'pipeline-pending',
                              expected: 'A prepared material',
                              hint: 'Inspect material preparation',
                            },
                          },
                        ],
                      },
                    ],
                    featureDiagnostics: [
                      {
                        identity: 'child-feature',
                        status: 'failed',
                        latestError: {
                          code: 'render-feature-preparation-failed',
                          expected: 'A prepared graphics pipeline',
                          hint: 'Inspect the preparation owner',
                        },
                      },
                    ],
                  },
                  execution: { world: { identity: childWorldIdentity } },
                },
              },
            });
            expect(
              (rejectedChild.error as { detail: { renderer: { featureDiagnostics: unknown[] } } })
                .detail.renderer.featureDiagnostics[0],
            ).not.toHaveProperty('inspection');
            expect(() =>
              JSON.stringify((rejectedChild.error as { detail: unknown }).detail),
            ).not.toThrow();
            const serialized = JSON.stringify(rejectedChild.error);
            expect(serialized).not.toContain('opaqueCounter');
            expect(serialized).not.toContain('unsafeProducerDetail');
            expect(serialized).not.toContain('"cause"');
            expect(childWorldIdentity).not.toBe(world.identity);
            expect(capturePixels).toHaveBeenCalledOnce();
          } finally {
            childClock.mockRestore();
          }
          const closing = command('closePreview', { targetId: 'child' });
          try {
            await vi.waitFor(() => expect(draining).toBe(true));
            expect(destroyed).toEqual([]);
          } finally {
            releaseFrame();
          }
          expect(await closing).toMatchObject({ ok: true });
          expect(destroyed).toHaveLength(1);
          expect(context.world).toBe(world);
          expect(await command('closePreview', { targetId: 'target', previewOwner })).toMatchObject(
            { ok: true },
          );
          expect(presentation.resolveTarget?.('target')).toBeUndefined();
          expect(() => ownedTarget?.getCamera({ targetId: 'target' })).toThrow('closed');
          expect(
            await command('target.pick', { x: 10, y: 10, targetId: 'target', previewOwner }),
          ).toMatchObject({ ok: false });
          expect(picked).toEqual([]);
          expect(pickErrors).toEqual([]);
        }
        if (cycle === 9) {
          const systemToken1 = defineSystem({
            name: 'broken-game',
            queries: [],
            fn() {
              throw new Error('broken game');
            },
          });
          world.addSystem(Update, systemToken1).unwrap();
          const update = world.update();
          expect(update.ok).toBe(false);
          const notify = vi.mocked(app.onError).mock.calls.at(-1)?.[0];
          if (!notify) throw new Error('The error listener must be installed');
          const error = {
            code: 'app-system-update-failed',
            expected: 'A healthy World',
            hint: 'Stop the failed run.',
          } as never;
          notify(error);
          notify(error);
          expect(failures).toEqual([
            expect.objectContaining({ kind: 'failed', targetId: 'target', error }),
          ]);
          world.removeSystem(Update, systemToken1).unwrap();
        }
        expect(setInputAllowed).toHaveBeenCalledWith(false);
        await fiber.dispose();
        expect(setInputAllowed).toHaveBeenLastCalledWith(true);
        expect(listeners.size).toBe(0);
        expect(context.engineWorkspaceTargetTools).toBeUndefined();
        expect(dataset.forgeaxWorkspaceReady).toBeUndefined();
        expect(world.get(entity, Name).unwrap().value).toBe('Persistent');
        if (cycle < 9) expect([...world.query({}).unwrap()].length).toBe(1);
      }
      setInputAllowed.mockClear();
      const gameRead = vi.fn(() => ({ weatherCatalog: { version: 1, entries: ['clear'] } }));
      const game = await context.plugin(engineWorkspaceBrowserPlugin, {
        app,
        canvas,
        transport,
        input: { owner: () => 'game', grantGame() {}, revokeGame() {} } as never,
        gameReads: () => [
          {
            id: 'fixture.weather',
            title: 'Fixture weather',
            read: () => null,
            workspace: { entity: () => entity, read: gameRead },
          },
        ],
        project: { id: 'project', root: '/project' },
        target: {
          targetId: 'game',
          sessionId: 'session',
          worldId: world.identity,
          width: 320,
          height: 240,
          headed: true,
        },
      });
      await game.await();
      expect(
        await command('resize', {
          targetId: 'game',
          previewOwner: 'session',
          width: 640,
          height: 360,
        }),
      ).toMatchObject({ ok: true, value: { target: { width: 640, height: 360 } } });
      expect([canvas.width, canvas.height]).toEqual([640, 360]);
      let releaseResponses = () => {};
      let responsesEntered = 0;
      responseGate = {
        ids: [String(counter + 1), String(counter + 2)],
        entered: () => responsesEntered++,
        resume: new Promise<void>((resolve) => {
          releaseResponses = resolve;
        }),
      };
      const reads = Promise.all([
        command('describe', { targetId: 'game' }),
        command('entity.inspect', {
          targetId: 'game',
          previewOwner: 'session',
          entityId: `game:${world.identity}:${entity}`,
        }),
      ]);
      await vi.waitFor(() => expect(responsesEntered).toBe(2));
      expect(await reads).toEqual([
        expect.objectContaining({ ok: true }),
        expect.objectContaining({
          ok: true,
          value: expect.objectContaining({
            gameObservations: [
              {
                id: 'fixture.weather',
                targetId: 'game',
                worldId: world.identity,
                value: { weatherCatalog: { version: 1, entries: ['clear'] } },
              },
            ],
          }),
        }),
      ]);
      expect(gameRead).toHaveBeenCalledOnce();
      let contextDisposed = false;
      const disposing = context.fiber.dispose().then(() => {
        contextDisposed = true;
      });
      try {
        await vi.waitFor(() => expect(listeners.size).toBe(0));
        expect(contextDisposed).toBe(false);
      } finally {
        responseGate = undefined;
        releaseResponses();
        await disposing;
      }
      expect(contextDisposed).toBe(true);
      expect(setInputAllowed).not.toHaveBeenCalled();
    } finally {
      releaseFrame();
      vi.unstubAllGlobals();
      await context.fiber.dispose();
    }
  });

  it('fails fast on fatal render-backend-error during inline preview without waiting 30s for capture', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    for (const component of [
      Camera,
      SceneInstance,
      ChildOf,
      Children,
      GlobalTransform,
      Transform,
    ]) {
      world.components.register(component).unwrap();
    }
    const context = await createWorldContext(world);
    const dataset: Record<string, string> = {};
    const events = new EventTarget();
    const canvas = {
      width: 128,
      height: 128,
      style: { width: '', height: '' },
      clientWidth: 128,
      clientHeight: 128,
      dataset,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 128, height: 128, left: 0, top: 0 }),
      toDataURL: () => 'data:image/png;base64,AA==',
      ownerDocument: {
        documentElement: {
          dataset,
          removeAttribute: (name: string) => {
            if (name === 'data-forgeax-workspace-ready') delete dataset.forgeaxWorkspaceReady;
          },
        },
        defaultView: { devicePixelRatio: 1 },
      },
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    } as unknown as HTMLCanvasElement;
    const errorListeners = new Set<(error: Record<string, unknown>) => void>();
    const pause = vi.fn(() => ({ ok: true, value: undefined, unwrap() {} }));
    const app = {
      world,
      assets,
      renderer: { inspect: () => ({ state: 'alive', frame: { frameId: 0 } }) },
      execution: { report: () => ({ world: { identity: world.identity } }) },
      observation: createAppObservation(world, {} as never, { report: () => ({}) }),
      start: vi.fn(() => ({ ok: true, value: undefined, unwrap() {} })),
      pause,
      resume: vi.fn(() => ({ ok: true, value: undefined, unwrap() {} })),
      stepFrame: vi.fn(() => ({ ok: true, value: undefined })),
      onError: vi.fn((listener: (error: Record<string, unknown>) => void) => {
        errorListeners.add(listener);
        return () => errorListeners.delete(listener);
      }),
    } as unknown as App;
    const listeners = new Set<(value: unknown) => void>();
    const failures: Record<string, unknown>[] = [];
    const replies = new Map<string, (value: Record<string, unknown>) => void>();
    const transport = {
      async request(_service: string, payload: unknown) {
        const value = payload as Record<string, unknown>;
        if (value.kind === 'failed') failures.push(value);
        if (value.id !== undefined) replies.get(String(value.id))?.(value);
        return {};
      },
      subscribe(_topic: string, listener: (value: unknown) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    let seq = 0;
    const command = (operation: string, input: unknown) => {
      const id = String(++seq);
      const pending = new Promise<Record<string, unknown>>((resolve) => replies.set(id, resolve));
      for (const listener of [...listeners]) {
        listener({ kind: 'command', id, sessionId: 'session', operation, input });
      }
      return pending;
    };
    const matGuid = '019fc0e7-1000-7000-8000-000000000099';
    try {
      const fiber = await context.plugin(engineWorkspaceBrowserPlugin, {
        app,
        canvas,
        transport,
        project: { id: 'project', root: '/project' },
        target: {
          targetId: 'preview-water',
          sessionId: 'session',
          worldId: world.identity,
          width: 128,
          height: 128,
          headed: true,
        },
        initialAsset: { guid: matGuid, kind: 'material', name: 'water/lake' },
        openResourcePreview: async () => ({ close: () => {} }),
      });
      await fiber.await();
      const startedAt = Date.now();
      const capturePromise = command('capture', {
        targetId: 'preview-water',
        previewOwner: 'preview-water',
      });
      // Simulate fatal render-backend-error arriving on frame 1 while ECS health remains healthy.
      const fatal = {
        code: 'render-backend-error',
        expected: 'Unified RenderKernel host operation to succeed',
        hint: 'shader-module-not-found: every referenced module exists in the source catalog',
        detail: { reason: 'shader-module-not-found' },
      };
      for (const listener of errorListeners) listener(fatal);
      const captureResult = await capturePromise;
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(2_000);
      expect(captureResult).toMatchObject({
        ok: false,
        error: {
          code: 'render-backend-error',
          hint: expect.stringContaining('shader-module-not-found'),
        },
      });
      expect(pause).toHaveBeenCalled();
      expect(failures).toEqual([
        expect.objectContaining({
          kind: 'failed',
          targetId: 'preview-water',
          error: expect.objectContaining({
            code: 'render-backend-error',
            hint: expect.stringContaining('shader-module-not-found'),
          }),
        }),
      ]);
      await fiber.dispose();
    } finally {
      await context.fiber.dispose();
    }
  });

  it('exports and adopts cross-scope runtime material with { texture, sampler } bindings and parent into a fresh preview AssetRegistry with zero leaks', async () => {
    const sourceAssets = new AssetRegistry();
    sourceAssets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const sourceWorld = new World({ assets: sourceAssets });
    for (const component of [
      Camera,
      SceneInstance,
      ChildOf,
      Children,
      GlobalTransform,
      Transform,
    ]) {
      sourceWorld.components.register(component).unwrap();
    }
    const albedoTex = sourceAssets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        format: 'rgba8unorm',
        colorSpace: 'srgb',
        mips: { kind: 'none' },
        data: new Uint8Array(16).fill(200),
      } as Asset)
      .unwrap() as AssetHandle<'texture'>;
    const normalTex = sourceAssets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'none' },
        data: new Uint8Array([
          128, 128, 255, 255, 128, 128, 255, 255, 128, 128, 255, 255, 128, 128, 255, 255,
        ]),
      } as Asset)
      .unwrap() as AssetHandle<'texture'>;
    const sampler = sourceAssets
      .create({
        kind: 'sampler',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
      } as Asset)
      .unwrap() as AssetHandle<'sampler'>;
    const sourceMat = sourceAssets
      .create(
        Materials.standard({
          baseColor: [0.8, 0.4, 0.2, 1],
          baseColorTexture: { texture: albedoTex, sampler },
          normalTexture: { texture: normalTex, sampler },
          roughness: 0.4,
        }) as unknown as Asset,
      )
      .unwrap();

    const makeMockCanvas = () => {
      const dataset: Record<string, string> = {};
      const events = new EventTarget();
      return {
        width: 128,
        height: 128,
        style: { width: '', height: '' },
        clientWidth: 128,
        clientHeight: 128,
        dataset,
        getAttribute: () => null,
        getBoundingClientRect: () => ({ width: 128, height: 128, left: 0, top: 0 }),
        ownerDocument: {
          documentElement: {
            dataset,
            removeAttribute: (name: string) => {
              if (name === 'data-forgeax-workspace-ready') delete dataset.forgeaxWorkspaceReady;
            },
          },
          defaultView: { devicePixelRatio: 1 },
        },
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        dispatchEvent: events.dispatchEvent.bind(events),
      } as unknown as HTMLCanvasElement;
    };
    const makeMockApp = (w: World, a: AssetRegistry) =>
      ({
        world: w,
        assets: a,
        renderer: { inspect: () => ({ state: 'alive', frame: { frameId: 0 } }) },
        execution: { report: () => ({ world: { identity: w.identity } }) },
        observation: createAppObservation(w, {} as never, { report: () => ({}) }),
        start: () => ({ ok: true, value: undefined, unwrap() {} }),
        pause: () => ({ ok: true, value: undefined, unwrap() {} }),
        resume: () => ({ ok: true, value: undefined, unwrap() {} }),
        onError: () => () => {},
      }) as unknown as App;

    const sourceCtx = await createWorldContext(sourceWorld);
    const sourceListeners = new Set<(v: unknown) => void>();
    const sourceReplies = new Map<string, (v: Record<string, unknown>) => void>();
    const sourceTransport = {
      async request(_service: string, payload: unknown) {
        const value = payload as Record<string, unknown>;
        if (value.id !== undefined) sourceReplies.get(String(value.id))?.(value);
        return {};
      },
      subscribe(_topic: string, listener: (v: unknown) => void) {
        sourceListeners.add(listener);
        return () => sourceListeners.delete(listener);
      },
    };
    let exportedSnapshot: {
      readonly rootHandle: number;
      readonly entries: readonly {
        readonly handle: number;
        readonly kind: string;
        readonly payload: unknown;
      }[];
    };
    const matGuid = formatRuntimeAssetGuid(sourceWorld.identity, 'material', Number(sourceMat));
    try {
      const sourceFiber = await sourceCtx.plugin(engineWorkspaceBrowserPlugin, {
        app: makeMockApp(sourceWorld, sourceAssets),
        canvas: makeMockCanvas(),
        transport: sourceTransport,
        project: { id: 'p', root: '/p' },
        target: {
          targetId: 'play',
          sessionId: 's-play',
          worldId: sourceWorld.identity,
          width: 128,
          height: 128,
          headed: true,
        },
      });
      await sourceFiber.await();
      const pending = new Promise<Record<string, unknown>>((resolve) =>
        sourceReplies.set('1', resolve),
      );
      for (const listener of [...sourceListeners]) {
        listener({
          kind: 'command',
          id: '1',
          sessionId: 's-play',
          operation: 'exportRuntimeAsset',
          input: { guid: matGuid },
        });
      }
      const reply = await pending;
      expect(reply).toMatchObject({ ok: true });
      exportedSnapshot = reply.value as typeof exportedSnapshot;
      expect(exportedSnapshot.entries.map((e) => e.kind)).toEqual(
        expect.arrayContaining(['texture', 'sampler', 'material']),
      );
      expect(exportedSnapshot.entries.filter((e) => e.kind === 'texture').length).toBe(2);
      await sourceFiber.dispose();
    } finally {
      await sourceCtx.fiber.dispose();
    }

    // Now open that snapshot in an isolated preview AssetRegistry with shifted handle indices!
    const previewAssets = new AssetRegistry();
    previewAssets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    // Allocate dummy handles so preview handle numbers intentionally differ from source handle numbers.
    const dummyHandles: AssetHandle[] = [];
    for (let i = 0; i < 5; i++) {
      dummyHandles.push(
        previewAssets
          .create({
            kind: 'sampler',
            magFilter: 'nearest',
            minFilter: 'nearest',
          } as Asset)
          .unwrap(),
      );
    }
    const previewWorld = new World({ assets: previewAssets });
    for (const component of [
      Camera,
      SceneInstance,
      ChildOf,
      Children,
      GlobalTransform,
      Transform,
    ]) {
      previewWorld.components.register(component).unwrap();
    }
    const previewCtx = await createWorldContext(previewWorld);
    let createdRootHandle: AssetHandle | undefined;
    try {
      const previewFiber = await previewCtx.plugin(engineWorkspaceBrowserPlugin, {
        app: makeMockApp(previewWorld, previewAssets),
        canvas: makeMockCanvas(),
        transport: {
          request: async () => ({}),
          subscribe: () => () => {},
        },
        project: { id: 'p', root: '/p' },
        target: {
          targetId: 'preview-mat',
          sessionId: 's-preview',
          worldId: previewWorld.identity,
          width: 128,
          height: 128,
          headed: true,
        },
        initialAsset: { guid: matGuid, kind: 'material', name: 'Runtime material' },
        initialRuntimeSnapshot: exportedSnapshot,
        openResourcePreview: async ({ assets: targetAssets, runtimeSnapshot }) => {
          // Reproduce resource-presentation-source.ts: adopt root entry directly into targetAssets.
          const snap = runtimeSnapshot as typeof exportedSnapshot;
          expect(snap.entries).toHaveLength(1);
          const rootEntry = snap.entries[0];
          if (rootEntry === undefined) throw new Error('Expected single root snapshot entry');
          const created = targetAssets.create(rootEntry.payload as Asset).unwrap();
          createdRootHandle = created;
          const readMat = targetAssets.read(created).unwrap() as MaterialAsset;
          const bcBinding = readMat.values?.baseColorTexture as {
            texture: number;
            sampler: number;
          };
          const nBinding = readMat.values?.normalTexture as { texture: number; sampler: number };
          expect(targetAssets.validate(bcBinding.texture as AssetHandle, 'texture').ok).toBe(true);
          expect(targetAssets.validate(bcBinding.sampler as AssetHandle, 'sampler').ok).toBe(true);
          expect(targetAssets.validate(nBinding.texture as AssetHandle, 'texture').ok).toBe(true);
          expect(nBinding.sampler).toBe(bcBinding.sampler);
          expect(bcBinding.texture).not.toBe(Number(albedoTex));
          return {
            close() {
              targetAssets.release(created);
            },
          };
        },
      });
      await previewFiber.await();
      expect(createdRootHandle).toBeDefined();
      await previewFiber.dispose();
      // Every adopted dependency and root handle must be cleanly released (only the 5 dummy handles remain).
      const liveAfterClose = previewAssets.liveHandles?.() ?? [];
      expect(liveAfterClose.length).toBeLessThanOrEqual(dummyHandles.length);
    } finally {
      for (const h of dummyHandles) previewAssets.release(h);
      await previewCtx.fiber.dispose();
      previewAssets.dispose();
      sourceAssets.dispose();
    }
  });

  it('bounds and fast-exports runtime materials with 4 large procedural PBR textures in <500ms', async () => {
    const sourceAssets = new AssetRegistry();
    sourceAssets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const sourceWorld = new World({ assets: sourceAssets });
    for (const component of [
      Camera,
      SceneInstance,
      ChildOf,
      Children,
      GlobalTransform,
      Transform,
    ]) {
      sourceWorld.components.register(component).unwrap();
    }

    const makeFilledRgba = (
      width: number,
      height: number,
      rgba: readonly [number, number, number, number],
    ) => {
      const data = new Uint8Array(width * height * 4);
      for (let i = 0; i < data.length; i += 4) {
        data[i] = rgba[0];
        data[i + 1] = rgba[1];
        data[i + 2] = rgba[2];
        data[i + 3] = rgba[3];
      }
      return data;
    };

    // Match Concourse's 4-texture PBR runtime material: 3x 2048x2048 + 1x 1024x1024 = 52 MiB raw.
    const albedoTex = sourceAssets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 2048, height: 2048 } },
        format: 'rgba8unorm-srgb',
        colorSpace: 'srgb',
        mips: { kind: 'generate' },
        data: makeFilledRgba(2048, 2048, [212, 180, 120, 255]),
      } as Asset)
      .unwrap() as AssetHandle<'texture'>;
    const mrTex = sourceAssets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 2048, height: 2048 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'generate' },
        data: makeFilledRgba(2048, 2048, [240, 64, 220, 255]),
      } as Asset)
      .unwrap() as AssetHandle<'texture'>;
    const normalTex = sourceAssets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 2048, height: 2048 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'generate' },
        data: makeFilledRgba(2048, 2048, [128, 128, 255, 255]),
      } as Asset)
      .unwrap() as AssetHandle<'texture'>;
    const clearcoatNormalTex = sourceAssets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 1024, height: 1024 } },
        format: 'rgba8unorm',
        colorSpace: 'linear',
        mips: { kind: 'generate' },
        data: makeFilledRgba(1024, 1024, [130, 126, 255, 255]),
      } as Asset)
      .unwrap() as AssetHandle<'texture'>;
    const sampler = sourceAssets
      .create({
        kind: 'sampler',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
      } as Asset)
      .unwrap() as AssetHandle<'sampler'>;
    const sourceMat = sourceAssets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: { texture: albedoTex, sampler },
          metallicRoughnessTexture: { texture: mrTex, sampler },
          normalTexture: { texture: normalTex, sampler },
          clearcoatNormalTexture: { texture: clearcoatNormalTex, sampler },
          roughness: 0.3,
        }) as unknown as Asset,
      )
      .unwrap();

    const makeMockCanvas = () => {
      const dataset: Record<string, string> = {};
      const events = new EventTarget();
      return {
        width: 128,
        height: 128,
        style: { width: '', height: '' },
        clientWidth: 128,
        clientHeight: 128,
        dataset,
        getAttribute: () => null,
        getBoundingClientRect: () => ({ width: 128, height: 128, left: 0, top: 0 }),
        ownerDocument: {
          documentElement: {
            dataset,
            removeAttribute: (name: string) => {
              if (name === 'data-forgeax-workspace-ready') delete dataset.forgeaxWorkspaceReady;
            },
          },
          defaultView: { devicePixelRatio: 1 },
        },
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        dispatchEvent: events.dispatchEvent.bind(events),
      } as unknown as HTMLCanvasElement;
    };
    const makeMockApp = (w: World, a: AssetRegistry) =>
      ({
        world: w,
        assets: a,
        renderer: { inspect: () => ({ state: 'alive', frame: { frameId: 0 } }) },
        execution: { report: () => ({ world: { identity: w.identity } }) },
        observation: createAppObservation(w, {} as never, { report: () => ({}) }),
        start: () => ({ ok: true, value: undefined, unwrap() {} }),
        pause: () => ({ ok: true, value: undefined, unwrap() {} }),
        resume: () => ({ ok: true, value: undefined, unwrap() {} }),
        onError: () => () => {},
      }) as unknown as App;

    const sourceCtx = await createWorldContext(sourceWorld);
    const sourceListeners = new Set<(v: unknown) => void>();
    const sourceReplies = new Map<string, (v: Record<string, unknown>) => void>();
    const sourceTransport = {
      async request(_service: string, payload: unknown) {
        const value = payload as Record<string, unknown>;
        if (value.id !== undefined) sourceReplies.get(String(value.id))?.(value);
        return {};
      },
      subscribe(_topic: string, listener: (v: unknown) => void) {
        sourceListeners.add(listener);
        return () => sourceListeners.delete(listener);
      },
    };
    const matGuid = formatRuntimeAssetGuid(sourceWorld.identity, 'material', Number(sourceMat));
    let exportedSnapshot: {
      readonly rootHandle: number;
      readonly entries: readonly {
        readonly handle: number;
        readonly kind: string;
        readonly payload: unknown;
      }[];
    };
    try {
      const sourceFiber = await sourceCtx.plugin(engineWorkspaceBrowserPlugin, {
        app: makeMockApp(sourceWorld, sourceAssets),
        canvas: makeMockCanvas(),
        transport: sourceTransport,
        project: { id: 'p', root: '/p' },
        target: {
          targetId: 'play',
          sessionId: 's-play',
          worldId: sourceWorld.identity,
          width: 128,
          height: 128,
          headed: true,
        },
      });
      await sourceFiber.await();

      const started = performance.now();
      const pending = new Promise<Record<string, unknown>>((resolve) =>
        sourceReplies.set('large-1', resolve),
      );
      for (const listener of [...sourceListeners]) {
        listener({
          kind: 'command',
          id: 'large-1',
          sessionId: 's-play',
          operation: 'exportRuntimeAsset',
          input: { guid: matGuid },
        });
      }
      const reply = await pending;
      const elapsedMs = performance.now() - started;

      expect(reply).toMatchObject({ ok: true });
      expect(elapsedMs).toBeLessThan(500);
      const wireBytes = Buffer.byteLength(JSON.stringify(reply), 'utf8');
      expect(wireBytes).toBeLessThan(8 * 1024 * 1024);

      exportedSnapshot = reply.value as typeof exportedSnapshot;
      const textureEntries = exportedSnapshot.entries.filter((e) => e.kind === 'texture');
      expect(textureEntries).toHaveLength(4);
      for (const texEntry of textureEntries) {
        const payload = texEntry.payload as {
          shape: { extent: { width: number; height: number } };
          format: string;
        };
        expect(payload.shape.extent.width).toBeLessThanOrEqual(512);
        expect(payload.shape.extent.height).toBeLessThanOrEqual(512);
      }
      await sourceFiber.dispose();
    } finally {
      await sourceCtx.fiber.dispose();
    }

    // Re-adopt into an isolated preview registry and verify intact texture metadata & pixel bytes.
    const previewAssets = new AssetRegistry();
    previewAssets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const previewWorld = new World({ assets: previewAssets });
    for (const component of [
      Camera,
      SceneInstance,
      ChildOf,
      Children,
      GlobalTransform,
      Transform,
    ]) {
      previewWorld.components.register(component).unwrap();
    }
    const previewCtx = await createWorldContext(previewWorld);
    try {
      const previewFiber = await previewCtx.plugin(engineWorkspaceBrowserPlugin, {
        app: makeMockApp(previewWorld, previewAssets),
        canvas: makeMockCanvas(),
        transport: {
          request: async () => ({}),
          subscribe: () => () => {},
        },
        project: { id: 'p', root: '/p' },
        target: {
          targetId: 'preview-large-mat',
          sessionId: 's-preview-large',
          worldId: previewWorld.identity,
          width: 128,
          height: 128,
          headed: true,
        },
        initialAsset: { guid: matGuid, kind: 'material', name: 'Concourse Runtime Material' },
        initialRuntimeSnapshot: exportedSnapshot,
        openResourcePreview: async ({ assets: targetAssets, runtimeSnapshot }) => {
          const snap = runtimeSnapshot as typeof exportedSnapshot;
          expect(snap.entries).toHaveLength(1);
          const created = targetAssets.create(snap.entries[0]?.payload as Asset).unwrap();
          const readMat = targetAssets.read(created).unwrap() as MaterialAsset;
          const albedoBinding = readMat.values?.baseColorTexture as { texture: number };
          const albedo = targetAssets.read(albedoBinding.texture as AssetHandle).unwrap() as {
            kind: 'texture';
            format: string;
            colorSpace: string;
            shape: { extent: { width: number; height: number } };
            data: Uint8Array;
          };
          expect(albedo.format).toBe('rgba8unorm-srgb');
          expect(albedo.colorSpace).toBe('srgb');
          expect(albedo.shape.extent.width).toBeLessThanOrEqual(512);
          expect(albedo.shape.extent.height).toBeLessThanOrEqual(512);
          expect(albedo.data.byteLength).toBe(
            albedo.shape.extent.width * albedo.shape.extent.height * 4,
          );
          expect(Array.from(albedo.data.subarray(0, 4))).toEqual([212, 180, 120, 255]);
          return {
            close() {
              targetAssets.release(created);
            },
          };
        },
      });
      await previewFiber.await();
      await previewFiber.dispose();
    } finally {
      await previewCtx.fiber.dispose();
      previewAssets.dispose();
      sourceAssets.dispose();
    }
  });

  it('serves diagnostics.status, diagnostics.profile.capture, and diagnostics.rhi.capture with capability checks and relative upload endpoint', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const events = new EventTarget();
    const canvas = {
      dataset: {},
      style: {},
      width: 320,
      height: 240,
      clientWidth: 320,
      clientHeight: 240,
      ownerDocument: {
        documentElement: { dataset: {}, removeAttribute() {} },
        defaultView: {
          devicePixelRatio: 1,
          location: {
            href: 'http://127.0.0.1:4123/__forgeax/engine-proxy/play/game.html?forgeaxWorkspace=game',
          },
          addEventListener() {},
          removeEventListener() {},
        },
      },
      getAttribute: () => null,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 240 }),
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    } as unknown as HTMLCanvasElement;

    const bareApp = {
      world,
      assets,
      renderer: { inspect: () => ({ state: 'alive', frame: { frameId: 1 } }) },
      execution: { report: () => ({ world: { identity: world.identity } }) },
      start: () => ({ unwrap() {} }),
      resume: () => ({ unwrap() {} }),
      pause: () => ({ unwrap() {} }),
      onError: () => () => {},
    } as unknown as App;

    const listeners = new Set<(value: unknown) => void>();
    const replies = new Map<string, (value: Record<string, unknown>) => void>();
    let seq = 0;
    const sendCommand = (operation: string, input: Record<string, unknown> = {}) => {
      const id = `diag-${++seq}`;
      const response = new Promise<Record<string, unknown>>((resolve) => replies.set(id, resolve));
      for (const listener of listeners) {
        listener({ kind: 'command', id, sessionId: 'diag-session', operation, input });
      }
      return response;
    };

    const bareCtx = await createWorldContext(world);
    try {
      const fiber = await bareCtx.plugin(engineWorkspaceBrowserPlugin, {
        app: bareApp,
        canvas,
        project: { id: 'p', root: '/p' },
        target: {
          targetId: 'play-target',
          sessionId: 'diag-session',
          worldId: world.identity,
          headed: true,
          width: 320,
          height: 240,
        },
        transport: {
          request: async (_service, payload) => {
            const value = payload as Record<string, unknown>;
            replies.get(String(value.id))?.(value);
            return {};
          },
          subscribe: (_topic, listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      });
      await fiber.await();

      publishBrowserFrameSubmitted(canvas, {
        frameId: 12,
        deviceGeneration: 1,
        worldIdentity: world.identity,
      });

      expect(await sendCommand('diagnostics.status')).toMatchObject({
        kind: 'result',
        ok: true,
        value: { profilerAvailable: false, rhiCaptureAvailable: false, frameId: 12 },
      });
      expect(await sendCommand('diagnostics.profile.capture', { frameLimit: 10 })).toMatchObject({
        kind: 'result',
        ok: false,
        error: { code: 'profile-capture-unavailable' },
      });
      expect(await sendCommand('diagnostics.rhi.capture', {})).toMatchObject({
        kind: 'result',
        ok: false,
        error: { code: 'capture-unavailable' },
      });
      await fiber.dispose();
    } finally {
      await bareCtx.fiber.dispose();
    }

    let activeSession: { captureId: string; finish: () => unknown } | undefined;
    const sampleCapture = { schemaVersion: '1.0', captureId: 'capture-0001', records: [] };
    const fakeProfiler = {
      startCapture: vi.fn((limits: { frameLimit: number; eventLimit: number; detail?: string }) => {
        expect(limits).toEqual({ frameLimit: 120, eventLimit: 64, detail: 'nested' });
        activeSession = {
          captureId: 'capture-0001',
          finish: () => {
            activeSession = undefined;
            return { ok: true, value: sampleCapture };
          },
        };
        return { ok: true, value: activeSession };
      }),
      activeCaptureId: () => activeSession?.captureId,
      activeSession: () => activeSession,
      latestCapture: () => sampleCapture,
    };
    const captureFrame = vi.fn(async () => ({
      ok: true as const,
      value: {
        kind: 'rhi-tape' as const,
        byteLength: 8,
        submittedFrame: {
          status: 'complete' as const,
          receipt: { frameId: 44, deviceGeneration: 1 },
          captureGeneration: 1,
        },
      },
    }));
    const upload = vi.fn(
      async (_artifact: unknown, opts: { endpoint?: string; runId?: string }) => ({
        ok: true as const,
        value: {
          kind: 'rhi-tape' as const,
          path: '/p/.forgeax-debug/run-1/frame.rhitape',
          digest: 'sha256:deadbeef',
          bytes: 8,
          endpointEcho: opts.endpoint,
        },
      }),
    );

    const armedCtx = await createWorldContext(world);
    armedCtx.provide('profiler', fakeProfiler);
    try {
      const armedApp = {
        ...bareApp,
        rhiCapture: { captureFrame, upload },
      } as unknown as App;
      const fiber = await armedCtx.plugin(engineWorkspaceBrowserPlugin, {
        app: armedApp,
        canvas,
        project: { id: 'p', root: '/p' },
        target: {
          targetId: 'play-target',
          sessionId: 'diag-session',
          worldId: world.identity,
          headed: true,
          width: 320,
          height: 240,
        },
        transport: {
          request: async (_service, payload) => {
            const value = payload as Record<string, unknown>;
            replies.get(String(value.id))?.(value);
            return {};
          },
          subscribe: (_topic, listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      });
      await fiber.await();

      expect(await sendCommand('diagnostics.status')).toMatchObject({
        kind: 'result',
        ok: true,
        value: { profilerAvailable: true, rhiCaptureAvailable: true },
      });

      const profPromise = sendCommand('diagnostics.profile.capture', {
        frameLimit: 999,
        eventLimit: 1,
      });
      await Promise.resolve();
      activeSession?.finish();
      publishBrowserFrameSubmitted(canvas, {
        frameId: 13,
        deviceGeneration: 1,
        worldIdentity: world.identity,
      });
      expect(await profPromise).toMatchObject({
        kind: 'result',
        ok: true,
        value: { captureId: 'capture-0001', capture: sampleCapture },
      });

      const rhiReply = await sendCommand('diagnostics.rhi.capture', { runId: 'view_play_rhi_1' });
      expect(upload).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          runId: 'view_play_rhi_1',
          endpoint: 'http://127.0.0.1:4123/__forgeax/engine-proxy/play/__forgeax-debug/tape',
        }),
      );
      expect(rhiReply).toMatchObject({
        kind: 'result',
        ok: true,
        value: {
          path: '/p/.forgeax-debug/run-1/frame.rhitape',
          digest: 'sha256:deadbeef',
          bytes: 8,
          runId: 'view_play_rhi_1',
          frameId: 44,
        },
      });
      await fiber.dispose();
    } finally {
      await armedCtx.fiber.dispose();
      assets.dispose();
    }
  });

  it('isolates foreign custom-shader WGSL validation errors on unrelated previews and forwards hot-reload assetBinding updates', async () => {
    const assets = new AssetRegistry({});
    const texGuid = '019fc0e7-1000-7000-8000-000000000101';
    publishWorkspaceAssets(assets, [
      {
        guid: texGuid,
        asset: {
          kind: 'equirect',
          width: 2,
          height: 1,
          data: new Float32Array(8),
        },
      },
    ]);
    const world = new World({ assets });
    const ctx = await createWorldContext(world);
    const errorListeners = new Set<(error: Record<string, unknown>) => void>();
    const reloadListeners = new Set<(guid: string) => void>();
    const refreshContent = vi.fn();
    let bindingVersion = 1;
    const canvas = {
      width: 128,
      height: 128,
      style: {},
      ownerDocument: {
        documentElement: { dataset: {}, removeAttribute() {} },
        defaultView: { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} },
      },
    } as unknown as HTMLCanvasElement;
    const app = {
      world,
      assets,
      renderer: { inspect: () => ({ state: 'alive', frame: { frameId: 0 } }) },
      execution: { report: () => ({ world: { identity: world.identity } }) },
      observation: createAppObservation(world, {} as never, { report: () => ({}) }),
      start: vi.fn(() => ({ ok: true, value: undefined, unwrap() {} })),
      pause: vi.fn(() => ({ ok: true, value: undefined, unwrap() {} })),
      resume: vi.fn(() => ({ ok: true, value: undefined, unwrap() {} })),
      stepFrame: vi.fn(() => ({ ok: true, value: undefined })),
      onError: vi.fn((listener: (error: Record<string, unknown>) => void) => {
        errorListeners.add(listener);
        return () => errorListeners.delete(listener);
      }),
    } as unknown as App;
    const sent: Record<string, unknown>[] = [];
    const transportListeners = new Set<(value: unknown) => void>();
    const replies = new Map<string, (value: Record<string, unknown>) => void>();
    const transport = {
      async request(_service: string, payload: unknown) {
        const value = payload as Record<string, unknown>;
        sent.push(value);
        if (value.id !== undefined) replies.get(String(value.id))?.(value);
        return {};
      },
      subscribe(_topic: string, listener: (value: unknown) => void) {
        transportListeners.add(listener);
        return () => transportListeners.delete(listener);
      },
    };
    const sendCommand = (operation: string, input: unknown) => {
      const id = `iso-${sent.length + 1}`;
      const pending = new Promise<Record<string, unknown>>((resolve) => replies.set(id, resolve));
      for (const listener of [...transportListeners]) {
        listener({ kind: 'command', id, sessionId: 's-iso', operation, input });
      }
      return pending;
    };
    try {
      const fiber = await ctx.plugin(engineWorkspaceBrowserPlugin, {
        app,
        canvas,
        transport,
        project: { id: 'p', root: '/p' },
        target: {
          targetId: 'preview-equirect',
          sessionId: 's-iso',
          worldId: world.identity,
          width: 128,
          height: 128,
          headed: true,
        },
        initialAsset: { guid: texGuid, kind: 'equirect', name: 'equirect/env' },
        subscribeAssetReload: (_targetApp, listener) => {
          reloadListeners.add(listener);
          return () => reloadListeners.delete(listener);
        },
        openResourcePreview: async () => ({
          texture: {
            get: () => ({ width: 2, height: 1 }),
            set: () => ({ width: 2, height: 1 }),
          } as never,
          refreshContent: () => {
            refreshContent();
            bindingVersion += 1;
          },
          get assetBinding() {
            return { meta: { kind: 'equirect' as const, width: bindingVersion, height: 1 } };
          },
          close: () => {},
        }),
      });
      await fiber.await();

      // Foreign custom-shader validation error leaked via shared WASM slot must NOT poison equirect preview.
      for (const listener of errorListeners) {
        listener({
          code: 'shader-compile-failed',
          expected: 'every submitted frame to pass GPU validation',
          hint: 'GPU validation error: CreateShaderModule([ShaderModuleDescriptor "standard.custom.ecs_ecs.surface_r7_audit__probe|h:e8472eae409610ff|d"])',
        });
      }
      expect(sent.some((m) => m.kind === 'failed')).toBe(false);
      expect(
        await sendCommand('preview.texture.get', {
          targetId: 'preview-equirect',
          previewOwner: 'preview-equirect',
        }),
      ).toMatchObject({ kind: 'result', ok: true, value: { width: 2, height: 1 } });

      // Hot-reload notifies refreshContent and publishes preview-updated.
      for (const listener of reloadListeners) listener(texGuid);
      expect(refreshContent).toHaveBeenCalledTimes(1);
      expect(
        sent.some((m) => m.kind === 'preview-updated' && m.targetId === 'preview-equirect'),
      ).toBe(true);

      await fiber.dispose();

      // Own custom-shader validation error MUST still fail the owning material preview.
      const probeMatGuid = '019fc0e7-1000-7000-8000-000000000202';
      publishWorkspaceAssets(assets, [
        {
          guid: probeMatGuid,
          asset: {
            kind: 'material',
            surface: { model: 'default-lit', module: 'r7_audit::probe' },
            passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
          } as unknown as Asset,
        },
      ]);
      const probeMatHandle = (await assets.load(probeMatGuid, 'material')).unwrap();
      const probeEntity = world
        .spawn({
          component: MeshRenderer,
          data: { materials: [probeMatHandle] },
        })
        .unwrap();
      const sentProbe: Array<Record<string, unknown>> = [];
      const probeErrors = new Set<(error: Record<string, unknown>) => void>();
      const probeApp = {
        ...app,
        onError: (listener: (error: Record<string, unknown>) => void) => {
          probeErrors.add(listener);
          return () => probeErrors.delete(listener);
        },
      } as unknown as App;
      const probeTransport = {
        ...transport,
        request: async (_service: string, payload: Record<string, unknown>) => {
          sentProbe.push(payload);
          return { ok: true };
        },
      };
      const probeFiber = await ctx.plugin(engineWorkspaceBrowserPlugin, {
        app: probeApp,
        canvas,
        transport: probeTransport,
        project: { id: 'p', root: '/p' },
        target: {
          targetId: 'preview-probe',
          sessionId: 's-probe',
          worldId: world.identity,
          width: 128,
          height: 128,
          headed: true,
        },
        initialAsset: { guid: probeMatGuid, kind: 'material', name: 'material/custom-wgsl-probe' },
        openResourcePreview: async () => ({
          close: () => {},
        }),
      });
      await probeFiber.await();
      for (const listener of probeErrors) {
        listener({
          code: 'shader-compile-failed',
          expected: 'every submitted frame to pass GPU validation',
          hint: 'GPU validation error: CreateShaderModule([ShaderModuleDescriptor "standard.custom.ecs_ecs.surface_r7_audit__probe|h:e8472eae409610ff|d"])',
        });
      }
      expect(sentProbe.some((m) => m.kind === 'failed')).toBe(true);
      await probeFiber.dispose();
      world.despawn(probeEntity).unwrap();
      assets.release(probeMatHandle).unwrap();
    } finally {
      await ctx.fiber.dispose();
      assets.dispose();
    }
  });
});
