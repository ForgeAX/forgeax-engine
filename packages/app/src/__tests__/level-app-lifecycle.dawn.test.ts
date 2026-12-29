import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { Disabled, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { vec3 } from '@forgeax/engine-math';
import {
  Collider,
  ColliderShapeValue,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import physics3d, { RapierPhysicsWorld3D } from '@forgeax/engine-physics-rapier3d';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
import { Transform } from '@forgeax/engine-scene';
import type { AssetHandle, SceneAsset } from '@forgeax/engine-types';
import { assert, expect, it, vi } from 'vitest';
import { createAppFromAssemble as createApp } from '../app-assembly';
import { type AppLevelCandidate, appLevelOwner } from '../levels/app-level-owner';
import { LEVEL_STREAMING_SOURCE_COMPONENTS } from '../levels/source-preflight';
import { testPlatform } from './platform-fixture';

vi.mock('@forgeax/engine-render', () => import('../../../render/src/index'));
vi.mock('@forgeax/engine-render/internal', () => import('../../../render/src/internal'));
vi.mock('@forgeax/engine-physics-rapier3d', () => import('../../../physics-rapier3d/src/index'));

function levelScene(
  colliderOnly: boolean,
  mesh: AssetHandle<'mesh'>,
  material: AssetHandle<'material'>,
): SceneAsset {
  return {
    kind: 'scene',
    entities: {
      member: {
        components: {
          Transform: {},
          ...(colliderOnly
            ? {}
            : {
                MeshFilter: { assetHandle: mesh },
                MeshRenderer: { materials: [material] },
              }),
          Collider: { shape: ColliderShapeValue.cuboid, halfExtents: [1, 1, 1] },
        },
      },
      disabled: {
        components: {
          Transform: { pos: [5, 0, 0] },
          Disabled: {},
          Collider: { shape: ColliderShapeValue.sphere, radius: 1 },
        },
      },
    },
  };
}

async function prepareBesideDormantLevel(
  physics: RapierPhysicsWorld3D,
  prepare: (levels: readonly AppLevelCandidate[]) => Promise<void>,
  frame: () => Promise<void>,
  first: AppLevelCandidate,
  createSecond: () => AppLevelCandidate,
): Promise<AppLevelCandidate> {
  const beginResidency = vi.spyOn(physics, 'beginStaticResidency');
  try {
    await prepare([first]);
    const result = beginResidency.mock.results[0];
    assert(result?.type === 'return' && result.value.ok);
    const second = createSecond();
    const readiness = vi.spyOn(result.value.value, 'isCurrent');
    try {
      expect(second.inspect().phase).not.toBe('prepared');
      await frame();
      expect(readiness).not.toHaveBeenCalled();
    } finally {
      readiness.mockRestore();
    }
    await prepare([first, second]);
    return second;
  } finally {
    beginResidency.mockRestore();
  }
}

async function appLifecycle(mode: 'cycle' | 'two' | 'cancel' | 'interleave' | 'collider-only') {
  let native: GPUDevice | undefined;
  let texture: GPUTexture | undefined;
  const errors: unknown[] = [];
  const context = {
    configure(config: GPUCanvasConfiguration) {
      native = config.device;
      native.addEventListener('uncapturederror', (event) => errors.push(event.error));
      texture?.destroy();
      texture = native.createTexture({
        size: [64, 64],
        format: config.format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        viewFormats: config.viewFormats ?? [],
      });
    },
    getCurrentTexture() {
      assert(texture);
      return texture;
    },
    unconfigure() {
      texture?.destroy();
      texture = undefined;
    },
  };
  const compat = (
    await createKernelCompatRenderer(
      { width: 64, height: 64, getContext: () => context } as never,
      { width: 64, height: 64, renderPlugins: [standard3dBrowserPlugin()] },
    )
  ).unwrap();
  const { renderer, assets } = compat;
  const world = new World({ assets });
  for (const component of LEVEL_STREAMING_SOURCE_COMPONENTS)
    world.components.register(component).unwrap();
  world.components.register(Collider).unwrap();
  world.components.register(RigidBody).unwrap();
  world.components.register(MeshFilter).unwrap();
  world.components.register(MeshRenderer).unwrap();
  const meshHandle = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  const materialHandle = assets
    .create(Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1] }))
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 5] } },
      {
        component: Camera,
        data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
      },
    )
    .unwrap();
  assert(native);
  const receipts: Promise<unknown>[] = [];
  const original = renderer.draw.bind(renderer);
  const draws = vi.spyOn(renderer, 'draw').mockImplementation((...args) => {
    const result = original(...args);
    if (result.ok) receipts.push(result.value.completed.then((done) => done.unwrap()));
    return result;
  });
  const app = (
    await createApp({
      world,
      renderer,
      assets,
      platform: testPlatform(),
      plugins: [physics3d],
    })
  ).unwrap();
  const run = async () => {
    world
      .spawn({ component: DirectionalLight, data: { direction: [0, 0, -1], intensity: 10000 } })
      .unwrap();
    app.start().unwrap();
    app.pause().unwrap();
    const frame = async () => {
      app.stepFrame(1 / 60).unwrap();
      await Promise.all(receipts.splice(0));
    };
    await frame();
    const owner = appLevelOwner(app);
    const scene = assets
      .create<SceneAsset>(levelScene(mode === 'collider-only', meshHandle, materialHandle))
      .unwrap();
    const level = owner.create(scene).unwrap();
    const prepare = async (targets: readonly (typeof level)[]) => {
      for (
        let step = 0;
        step < 1000 &&
        !targets.every(
          (target) => target.inspect().phase === 'prepared' && target.inspect().current,
        );
        step++
      ) {
        await frame();
        for (const target of targets) {
          const status = target.inspect();
          if (status.failure !== undefined) throw status.failure;
          if (status.pending !== undefined) await status.pending;
        }
      }
      for (const target of targets)
        expect(target.inspect()).toMatchObject({ phase: 'prepared', current: true });
    };
    if (mode === 'cancel') {
      // Dispose the App while a freshly queued level is still preparing.
      expect(level.inspect().phase).not.toBe('prepared');
      (await app.dispose()).unwrap();
      expect(level.inspect().phase).toBe('retired');
      expect(runtimeAssets(assets).inspect().snapshots).toBe(0);
      return;
    }
    assert(app.physics instanceof RapierPhysicsWorld3D);
    const physics = app.physics;
    let second: typeof level | undefined;
    if (mode === 'two')
      second = await prepareBesideDormantLevel(physics, prepare, frame, level, () =>
        owner.create(scene).unwrap(),
      );
    else await prepare([level]);
    if (mode === 'interleave') {
      level.target('active').unwrap();
      await frame();
      expect(level.inspect().phase).toBe('active');
      second = owner.create(scene).unwrap();
      expect(second.inspect().phase).not.toBe('prepared');
      level.target('prepared').unwrap();
      await frame();
      expect(level.inspect().phase).toBe('prepared');
      await prepare([level, second]);
    }
    expect(level.inspect()).toMatchObject({ phase: 'prepared', current: true, members: 3 });
    const hit = (x = 0) =>
      physics.raycast(vec3.create(x + 0.7, 5, 0), vec3.create(0, -1, 0), 10)?.entity;
    expect(hit()).toBeUndefined();
    expect(hit(5)).toBeUndefined();
    const colliders = level.members.filter((entity) => world.hasComponent(entity, Collider));
    expect(colliders).toHaveLength(2);
    const solid = colliders.find(
      (entity) => world.get(entity, Collider).unwrap().shape === ColliderShapeValue.cuboid,
    );
    const authored = colliders.find(
      (entity) => world.get(entity, Collider).unwrap().shape === ColliderShapeValue.sphere,
    );
    assert(solid !== undefined && authored !== undefined);
    const bodies = colliders.map((entity) => physics.getBodyHandle(entity));
    expect(bodies.every((body) => body !== undefined)).toBe(true);
    const dynamic = world
      .spawn(
        { component: Transform, data: { pos: [0, 1.2, 0] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic } },
        { component: Collider, data: { shape: ColliderShapeValue.sphere, radius: 0.3 } },
      )
      .unwrap();
    await frame();
    expect(physics.hasBody(dynamic)).toBe(true);
    expect(physics.getCollisionPairs().get(solid)?.has(dynamic) ?? false).toBe(false);
    for (const target of ['active', 'prepared', 'active'] as const) {
      level.target(target).unwrap();
      await frame();
      expect(level.inspect()).toMatchObject({ phase: target, current: true });
      expect(hit()).toBe(target === 'active' ? solid : undefined);
      expect(hit(5)).toBeUndefined();
      expect(physics.getCollisionPairs().get(solid)?.has(dynamic) ?? false).toBe(
        target === 'active',
      );
      expect(colliders.map((entity) => physics.getBodyHandle(entity))).toEqual(bodies);
    }
    if (second !== undefined) {
      level.target('prepared').unwrap();
      second.target('active').unwrap();
      await frame();
      expect(level.inspect()).toMatchObject({ phase: 'prepared', current: true });
      expect(second.inspect()).toMatchObject({ phase: 'prepared', current: true });
      expect(hit()).toBeUndefined();
      await frame();
      expect(second.inspect()).toMatchObject({ phase: 'active', current: true });
      const secondSolid = second.members.find(
        (entity) =>
          world.hasComponent(entity, Collider) &&
          world.get(entity, Collider).unwrap().shape === ColliderShapeValue.cuboid,
      );
      assert(secondSolid !== undefined);
      expect(hit()).toBe(secondSolid);
      level.target('unloaded').unwrap();
      for (let step = 0; step < 1000 && level.inspect().phase !== 'retired'; step++) {
        await frame();
        const status = level.inspect();
        if (status.cleanupFailure !== undefined) throw status.cleanupFailure;
        if (status.pending !== undefined) await status.pending;
      }
      expect(level.inspect().phase).toBe('retired');
      expect(hit()).toBe(secondSolid);
    }
    if (second === undefined) expect(world.hasComponent(authored, Disabled)).toBe(true);
    // A real stopped App boundary; disposal drains these owners without another update/draw.
    (await app.dispose()).unwrap();
    expect(level.inspect().phase).toBe('retired');
    expect(physics.getBodyCount()).toBe(0);
    expect(runtimeAssets(assets).inspect().snapshots).toBe(0);
    expect(errors).toEqual([]);
  };
  const failures: unknown[] = [];
  const attempt = async (work: () => unknown | Promise<unknown>) => {
    try {
      await work();
    } catch (cause) {
      failures.push(cause);
    }
  };
  try {
    await run();
  } catch (cause) {
    failures.push(cause);
  } finally {
    draws.mockRestore();
    if (app.execution.report().engine.health !== 'stopped')
      await attempt(async () => (await app.dispose()).unwrap());
    await attempt(async () => (await renderer.dispose()).unwrap());
    await attempt(() => assets.dispose());
    await attempt(() => texture?.destroy());
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Actual App Level lifecycle failed');
}

it.each(['cycle', 'two', 'cancel', 'interleave', 'collider-only'] as const)(
  'runs the actual App Level lifecycle (%s)',
  appLifecycle,
  30000,
);
