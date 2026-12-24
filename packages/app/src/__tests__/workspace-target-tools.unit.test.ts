import assert from 'node:assert/strict';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, Disabled, defineComponent, World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createTorusGeometry } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { mat4 } from '@forgeax/engine-math';
import type { Context } from '@forgeax/engine-plugin';
import {
  Camera,
  MeshFilter,
  MeshRenderer,
  readEditorAssistance,
  setActiveCamera,
  type ViewportHitResult,
  VolumetricCloudLayer,
} from '@forgeax/engine-render';
import { ChildOf, Name, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { publishBrowserFrameSubmitted, resetBrowserFrameProgress } from '../browser-frame-signal';
import { engineWorkspaceTargetToolsPlugin } from '../workspace-target-tools';

const contexts: Context[] = [];
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.fiber.dispose();
});

async function fixture() {
  const world = new World();
  world.spawn().unwrap();
  const context = await createWorldContext(world);
  await context.plugin(engineWorkspaceTargetToolsPlugin, { targetId: 'target' });
  contexts.push(context);
  const observation = context.engineWorkspaceTargetTools;
  assert(observation);
  return { world, observation, context };
}

describe('workspace target tools plugin', () => {
  it('returns detached, explicitly registered game observations for only the selected live entity', async () => {
    const world = new World();
    const cloud = world.spawn().unwrap();
    const plain = world.spawn().unwrap();
    const context = await createWorldContext(world);
    contexts.push(context);
    const snapshot = { density: 0.4 };
    const value = { snapshotHistory: { version: 1, entries: [snapshot] } };
    const read = vi.fn(() => value);
    const cliRead = vi.fn(() => null);
    let registered = true;
    const fiber = context.plugin(engineWorkspaceTargetToolsPlugin, {
      targetId: 'play',
      display: { canvas: {} as HTMLCanvasElement, app: { world } as never },
      gameReads: () => [
        { id: 'cli-only', title: 'CLI', read: cliRead },
        {
          id: 'oversized',
          title: 'Oversized',
          read: cliRead,
          workspace: { entity: () => cloud, read: () => 'x'.repeat(128 * 1024) },
        },
        {
          id: 'invalid',
          title: 'Invalid',
          read: cliRead,
          workspace: { entity: () => cloud, read: () => ({ density: Number.NaN }) },
        },
        ...(registered
          ? [
              {
                id: 'vc-ue5.cloud',
                title: 'Cloud',
                read: cliRead,
                workspace: { entity: () => cloud, read },
              },
            ]
          : []),
      ],
    });
    await fiber.await();
    const tools = context.engineWorkspaceTargetTools;
    assert(tools);
    const entityId = `play:${world.identity}:${cloud}`;
    expect(await tools.inspect({ entityId: `play:${world.identity}:${plain}` })).not.toHaveProperty(
      'gameObservations',
    );
    expect(() => tools.inspect({ entityId: `other:${world.identity}:${cloud}` })).toThrow();
    expect(() => tools.inspect({ entityId: `play:${new World().identity}:${cloud}` })).toThrow();
    const aborted = AbortSignal.abort();
    expect(() => tools.inspect({ entityId, signal: aborted })).toThrow();
    expect(read).not.toHaveBeenCalled();
    const first = await tools.inspect({ entityId });
    snapshot.density = 0.9;
    expect(first.gameObservations).toEqual([
      {
        id: 'vc-ue5.cloud',
        targetId: 'play',
        worldId: world.identity,
        value: { snapshotHistory: { version: 1, entries: [{ density: 0.4 }] } },
      },
    ]);
    expect((await tools.inspect({ entityId })).gameObservations?.[0]?.value).toEqual(value);
    registered = false;
    expect(await tools.inspect({ entityId })).not.toHaveProperty('gameObservations');
    expect(cliRead).not.toHaveBeenCalled();
    await fiber.dispose();
    expect(() => tools.inspect({ entityId })).toThrow(/unavailable/);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('projects only the real matching World renderer and revokes the target inspection on disposal', async () => {
    const world = new World();
    const cloud = world
      .spawn({ component: VolumetricCloudLayer, data: { material: 0 as never } })
      .unwrap();
    const plain = world.spawn().unwrap();
    const context = await createWorldContext(world);
    contexts.push(context);
    const facts = {
      frame: { frameId: 12, deviceGeneration: 3 },
      cloudLayer: { view: { acceptedFrame: 11 } },
    };
    const inspect = vi.fn(() => facts);
    const app = { world, renderer: { inspect } } as never;
    const fiber = await context.plugin(engineWorkspaceTargetToolsPlugin, {
      targetId: 'target',
      display: { canvas: {} as HTMLCanvasElement, app },
    });
    await fiber.await();
    const tools = context.engineWorkspaceTargetTools;
    assert(tools);
    expect(
      await tools.inspect({ entityId: `target:${world.identity}:${plain}` }),
    ).not.toHaveProperty('rendererObservation');
    expect(inspect).not.toHaveBeenCalled();
    expect(
      (await tools.inspect({ entityId: `target:${world.identity}:${cloud}` })).rendererObservation,
    ).toEqual({ targetId: 'target', worldId: world.identity, ...facts });
    expect(inspect).toHaveBeenCalledExactlyOnceWith({ fields: ['frame', 'cloudLayer'] });
    await fiber.dispose();
    expect(() => tools.inspect({ entityId: `target:${world.identity}:${cloud}` })).toThrow(
      /unavailable/,
    );
    expect(inspect).toHaveBeenCalledTimes(1);
    const mismatch = await context.plugin(engineWorkspaceTargetToolsPlugin, {
      targetId: 'replacement',
      display: {
        canvas: {} as HTMLCanvasElement,
        app: { world: new World(), renderer: { inspect } } as never,
      },
    });
    await mismatch.await();
    expect(
      await context.engineWorkspaceTargetTools?.inspect({
        entityId: `replacement:${world.identity}:${cloud}`,
      }),
    ).not.toHaveProperty('rendererObservation');
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it('clears editor selection cleanly on reset and disposal without mutating authored hierarchy', async () => {
    const world = new World();
    const camera = world
      .spawn({ component: Camera, data: {} }, { component: Transform, data: {} })
      .unwrap();
    const secondCamera = world
      .spawn({ component: Camera, data: {} }, { component: Transform, data: {} })
      .unwrap();
    const parent = world.spawn({ component: Name, data: { value: 'Group' } }).unwrap();
    const child = world.spawn({ component: ChildOf, data: { parent } }).unwrap();
    propagateTransforms(world);
    setActiveCamera(world, camera);
    const context = await createWorldContext(world);
    contexts.push(context);
    const fiber = await context.plugin(engineWorkspaceTargetToolsPlugin, {
      targetId: 'target',
      display: { canvas: { width: 100, height: 100 } as HTMLCanvasElement, app: {} as never },
    });
    await fiber.await();
    const tools = context.engineWorkspaceTargetTools;
    assert(tools?.highlight);
    tools.highlight({ entityId: `target:${world.identity}:${parent}` });
    const assistance = readEditorAssistance(world);
    assert(assistance);
    expect(assistance.snapshot()?.selected).toEqual([parent]);
    setActiveCamera(world, secondCamera);
    world.update().unwrap();
    tools.highlight({});
    expect(assistance.snapshot()?.selected).toEqual([]);
    tools.highlight({ entityId: `target:${world.identity}:${parent}` });
    await fiber.dispose();
    expect(assistance.snapshot()?.selected).toEqual([]);
    expect(world.componentsOf(child).ok).toBe(true);
    expect(world.get(parent, Name).unwrap().value).toBe('Group');
  });
  it('picks submitted frames without ActiveCamera and rejects reset, old World and resized extents', async () => {
    const world = new World();
    const entity = world.spawn().unwrap();
    const canvas = Object.assign(new EventTarget(), {
      width: 100,
      height: 100,
    }) as HTMLCanvasElement;
    const mapping = {
      width: 100,
      height: 100,
      camera: {
        projection: 'perspective' as const,
        far: 100,
        viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
        projectionMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      },
    };
    const publish = (worldIdentity = world.identity, deviceGeneration = 1) =>
      publishBrowserFrameSubmitted(canvas, {
        frameId: 1,
        deviceGeneration,
        worldIdentity,
        displayMapping: mapping,
      });
    publish();
    const context = await createWorldContext(world);
    contexts.push(context);
    let resolveHit: ((result: ViewportHitResult) => void) | undefined;
    const requestViewportHit = vi.fn(
      () =>
        new Promise<ViewportHitResult>((resolve) => {
          resolveHit = resolve;
        }),
    );
    await context.plugin(engineWorkspaceTargetToolsPlugin, {
      targetId: 'target',
      display: { canvas, app: { renderer: { requestViewportHit } } as never },
    });
    const pick = () => context.engineWorkspaceTargetTools?.pick?.({ x: 50, y: 50 });
    expect(pick()).toMatchObject({ frameId: 1, entityId: null });

    const controller = new AbortController();
    const pickVisible = () =>
      context.engineWorkspaceTargetTools?.pick?.({
        x: 50,
        y: 50,
        granularity: 'visible-entity',
        signal: controller.signal,
      });
    const current = pickVisible();
    expect(requestViewportHit).toHaveBeenLastCalledWith(
      {
        x: 50,
        y: 50,
        width: 100,
        height: 100,
        afterFrameId: 1,
        deviceGeneration: 1,
        worldIdentity: world.identity,
      },
      controller.signal,
    );
    resolveHit?.({ kind: 'hit', entity, frameId: 2 });
    await expect(current).resolves.toMatchObject({
      frameId: 2,
      entityId: `target:${world.identity}:${entity}`,
      granularity: 'visible-entity',
    });
    const stale = pickVisible();
    publish(world.identity, 2);
    resolveHit?.({ kind: 'miss', entity: null, frameId: 2 });
    await expect(stale).rejects.toMatchObject({ code: 'engine-workspace-frame-unavailable' });
    publish();
    canvas.width = 200;
    expect(pick).toThrow(
      expect.objectContaining({ detail: expect.objectContaining({ reason: 'extent-mismatch' }) }),
    );
    canvas.width = 100;
    publish('retired-world');
    expect(pick).toThrow(
      expect.objectContaining({ detail: expect.objectContaining({ reason: 'world-mismatch' }) }),
    );
    resetBrowserFrameProgress(canvas);
    expect(pick).toThrow(
      expect.objectContaining({ detail: expect.objectContaining({ reason: 'missing-frame' }) }),
    );
  });
  it('keeps bounds as the default and picks the rear cube through the submitted-frame triangle path', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const ring = assets.create(createTorusGeometry(1, 0.25, 24, 12).unwrap()).unwrap();
    const box = assets.create(createBoxGeometry(0.8, 0.8, 0.8).unwrap()).unwrap();
    const ringEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: ring } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();
    const cubeEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, -2] } },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();
    propagateTransforms(world);

    const canvas = Object.assign(new EventTarget(), {
      width: 100,
      height: 100,
    }) as HTMLCanvasElement;
    const viewMatrix = mat4.identity(mat4.create());
    viewMatrix[14] = -5;
    const mapping = {
      width: 100,
      height: 100,
      camera: {
        projection: 'perspective' as const,
        far: 100,
        viewMatrix,
        projectionMatrix: mat4.perspectiveReverseZ(mat4.create(), Math.PI / 4, 1, 0.1, 100),
      },
    };
    publishBrowserFrameSubmitted(canvas, {
      frameId: 7,
      deviceGeneration: 3,
      worldIdentity: world.identity,
      displayMapping: mapping,
    });

    const context = await createWorldContext(world);
    contexts.push(context);
    const fiber = await context.plugin(engineWorkspaceTargetToolsPlugin, {
      targetId: 'target',
      display: { canvas, app: {} as never },
    });
    await fiber.await();
    const pick = context.engineWorkspaceTargetTools?.pick;
    assert(pick);
    expect(pick({ x: 50, y: 50 })).toMatchObject({
      targetId: 'target',
      frameId: 7,
      granularity: 'bounds',
      entityId: `target:${world.identity}:${ringEntity}`,
    });
    expect(pick({ x: 50, y: 50, granularity: 'triangle' })).toMatchObject({
      targetId: 'target',
      frameId: 7,
      granularity: 'triangle',
      entityId: `target:${world.identity}:${cubeEntity}`,
    });
    expect(pick({ x: 74, y: 51, granularity: 'triangle' })).toMatchObject({
      entityId: `target:${world.identity}:${ringEntity}`,
    });
    expect(pick({ x: 0, y: 0, granularity: 'triangle' })).toMatchObject({ entityId: null });

    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: ring } },
        { component: MeshRenderer, data: { materials: [] } },
        { component: Skin, data: { joints: [] } },
      )
      .unwrap();
    propagateTransforms(world);
    expect(() => pick({ x: 50, y: 50, granularity: 'triangle' })).toThrowError(
      expect.objectContaining({
        code: 'engine-workspace-capability-unavailable',
        detail: expect.objectContaining({ reason: 'skinned-pose-unavailable' }),
      }),
    );
  });
  it('projects unnamed and dynamic entities, their hierarchy and actual component fields', async () => {
    const { world, observation } = await fixture();
    const Health = defineComponent('InspectionHealth', { value: 'f32' });
    const parent = world.spawn({ component: Name, data: { value: 'Parent' } }).unwrap();
    const child = world
      .spawn({ component: ChildOf, data: { parent } }, { component: Health, data: { value: 7 } })
      .unwrap();
    const tree = await observation.tree({ limit: 100 });
    const node = tree.nodes.find((entry) => entry.entity === child);
    assert(node);
    expect(node.parentId).toBe(`target:${world.identity}:${parent}`);
    expect(node.name).toBeNull();
    expect(node.componentNames).toEqual(expect.arrayContaining(['ChildOf', 'InspectionHealth']));
    expect((await observation.inspect({ entityId: node.entityId })).components).toContainEqual(
      expect.objectContaining({
        name: 'InspectionHealth',
        values: { value: 7 },
      }),
    );
    world.set(child, Health, { value: 12 }).unwrap();
    expect(
      (await observation.inspect({ entityId: node.entityId })).components.find(
        (entry) => entry.name === 'InspectionHealth',
      )?.values,
    ).toEqual({ value: 12 });
    world.despawn(child).unwrap();
    world.spawn({ component: Health, data: { value: 99 } }).unwrap();
    expect(() => observation.inspect({ entityId: node.entityId })).toThrow(/stale/);
    const other = await fixture();
    expect(() =>
      other.observation.inspect({ entityId: `target:${world.identity}:${parent}` }),
    ).toThrow(/World/);
  });

  it('bounds hierarchy pages without losing the continuation', async () => {
    const { world, observation } = await fixture();
    for (let i = 0; i < 4; i++)
      world.spawn({ component: Name, data: { value: String(i) } }).unwrap();
    const first = await observation.tree({ limit: 2 });
    assert(first.nextOffset !== null);
    const second = await observation.tree({
      limit: 2,
      offset: first.nextOffset,
      revision: first.revision,
    });
    assert(second.nextOffset !== null);
    const third = await observation.tree({
      limit: 2,
      offset: second.nextOffset,
      revision: second.revision,
    });
    expect(
      new Set([...first.nodes, ...second.nodes, ...third.nodes].map((node) => node.entityId)).size,
    ).toBe(5);
    expect(third.nextOffset).toBeNull();
  });

  it('includes disabled entities and rejects pagination across structural changes', async () => {
    const { world, observation } = await fixture();
    const disabled = world.spawn({ component: Disabled, data: {} }).unwrap();
    const first = await observation.tree({ limit: 1 });
    assert(first.nextOffset !== null);
    const second = await observation.tree({
      limit: 1,
      offset: first.nextOffset,
      revision: first.revision,
    });
    expect(second.nodes[0]?.entity).toBe(disabled);
    world.despawn(disabled).unwrap();
    expect(() => observation.tree({ limit: 1, offset: 1, revision: first.revision })).toThrow(
      /changed/,
    );
  });

  it('installs and revokes through Cordis without owning the game World', async () => {
    const world = new World();
    const entity = world
      .spawn({ component: Name, data: { value: 'Persistent game entity' } })
      .unwrap();
    const context = await createWorldContext(world);
    contexts.push(context);
    expect(context.engineWorkspaceTargetTools).toBeUndefined();
    for (let i = 0; i < 10; i++) {
      const fiber = await context.plugin(engineWorkspaceTargetToolsPlugin, { targetId: 'target' });
      await fiber.await();
      const tools = context.engineWorkspaceTargetTools;
      assert(tools);
      expect((await tools.tree()).nodes.some((node) => node.entity === entity)).toBe(true);
      await fiber.dispose();
      expect(context.engineWorkspaceTargetTools).toBeUndefined();
      expect(() => tools.tree()).toThrow(/unavailable/);
      expect(world.get(entity, Name).unwrap().value).toBe('Persistent game entity');
    }
    await context.fiber.dispose();
  });

  it('distinguishes two visually identical entities, preserves coordinate mapping, and refuses reused-slot generation aliasing', async () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const treeMesh = assets.create(createBoxGeometry(0.8, 1.4, 0.8).unwrap()).unwrap();
    const leftTree = world
      .spawn(
        { component: Name, data: { value: 'PineTree' } },
        { component: Transform, data: { pos: [-1.2, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: treeMesh } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();
    const rightTree = world
      .spawn(
        { component: Name, data: { value: 'PineTree' } },
        { component: Transform, data: { pos: [1.2, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: treeMesh } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();
    propagateTransforms(world);

    const canvas = Object.assign(new EventTarget(), {
      width: 200,
      height: 100,
    }) as HTMLCanvasElement;
    const viewMatrix = mat4.identity(mat4.create());
    viewMatrix[14] = -5;
    const projectionMatrix = mat4.perspectiveReverseZ(mat4.create(), Math.PI / 3, 2, 0.1, 100);
    const mapping = {
      width: 200,
      height: 100,
      camera: {
        projection: 'perspective' as const,
        far: 100,
        viewMatrix,
        projectionMatrix,
      },
      mapDisplayToScene(out: { x: number; y: number }, displayX: number, displayY: number) {
        out.x = displayX;
        out.y = displayY;
        return true;
      },
    };
    publishBrowserFrameSubmitted(canvas, {
      frameId: 14,
      deviceGeneration: 2,
      worldIdentity: world.identity,
      configurationRevision: 5,
      displayMapping: mapping,
    });

    const context = await createWorldContext(world);
    contexts.push(context);
    await context.plugin(engineWorkspaceTargetToolsPlugin, {
      targetId: 'scene-target',
      display: { canvas, app: {} as never },
    });
    const tools = context.engineWorkspaceTargetTools;
    assert(tools?.pick);

    const pickedLeft = (await tools.pick({
      x: 79,
      y: 50,
      granularity: 'triangle',
      viewIdentity: 'main-view',
    })) as import('../workspace-target-tools').EngineWorkspacePickResult;
    const pickedRight = (await tools.pick({
      x: 121,
      y: 50,
      granularity: 'triangle',
      viewIdentity: 'main-view',
    })) as import('../workspace-target-tools').EngineWorkspacePickResult;

    expect(pickedLeft.entityId).toBe(`scene-target:${world.identity}:${leftTree}`);
    expect(pickedRight.entityId).toBe(`scene-target:${world.identity}:${rightTree}`);
    expect(pickedLeft.entityId).not.toBe(pickedRight.entityId);
    expect(pickedLeft.objectIdentityAvailable).toBe(true);
    expect(pickedLeft.worldId).toBe(world.identity);
    expect(pickedLeft.frameId).toBe(14);
    expect(pickedLeft.deviceGeneration).toBe(2);
    expect(pickedLeft.viewIdentity).toBe('main-view');
    expect(pickedLeft.configurationRevision).toBe(5);
    expect(pickedLeft.viewport).toEqual({
      width: 200,
      height: 100,
      canvasWidth: 200,
      canvasHeight: 100,
    });
    expect(pickedLeft.coordinates).toEqual({
      display: { x: 79, y: 50 },
      scene: { x: 79, y: 50 },
      normalized: { u: 79 / 200, v: 0.5 },
      customDisplayMapping: true,
    });
    expect(pickedLeft.entity?.name).toBe('PineTree');
    expect(pickedRight.entity?.name).toBe('PineTree');
    expect(pickedLeft.entity?.index).not.toBe(pickedRight.entity?.index);
    expect(pickedLeft.camera?.projection).toBe('perspective');
    expect(pickedLeft.camera?.viewMatrix).toHaveLength(16);

    // Dispose leftTree and spawn a replacement that reuses the exact same slot index.
    const oldLeftId = pickedLeft.entityId;
    assert(oldLeftId);
    const oldIndex = pickedLeft.entity?.index;
    const oldGen = pickedLeft.entity?.generation;
    world.despawn(leftTree).unwrap();
    const replacementTree = world
      .spawn(
        { component: Name, data: { value: 'PineTree' } },
        { component: Transform, data: { pos: [-1.2, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: treeMesh } },
        { component: MeshRenderer, data: { materials: [] } },
      )
      .unwrap();
    propagateTransforms(world);

    // Old reference must NEVER jump to replacementTree even though index matches.
    let staleError: unknown;
    try {
      await tools.inspect({ entityId: oldLeftId });
    } catch (error) {
      staleError = error;
    }
    expect(staleError).toMatchObject({
      code: 'engine-workspace-reference-stale',
      detail: {
        reason: 'reused-slot-generation-mismatch',
        entityIndex: oldIndex,
        requestedGeneration: oldGen,
        liveGeneration: (oldGen ?? 0) + 1,
      },
    });
    expect(() => tools.highlight?.({ entityId: oldLeftId })).toThrow(/stale/);

    // Re-picking the same pixel now returns the replacement entity with bumped generation.
    const pickedReplacement = (await tools.pick({
      x: 79,
      y: 50,
      granularity: 'triangle',
    })) as import('../workspace-target-tools').EngineWorkspacePickResult;
    expect(pickedReplacement.entityId).toBe(`scene-target:${world.identity}:${replacementTree}`);
    expect(pickedReplacement.entity?.index).toBe(oldIndex);
    expect(pickedReplacement.entity?.generation).toBe((oldGen ?? 0) + 1);
    assets.dispose();
  });
});
