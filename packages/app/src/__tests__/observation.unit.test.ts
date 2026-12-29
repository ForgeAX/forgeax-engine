import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import {
  Camera,
  CameraView,
  DynamicResolution,
  getActiveCamera,
  MeshFilter,
  type Renderer,
  setActiveCamera,
} from '@forgeax/engine-render';
import { ChildOf, GlobalTransform, Name, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createAppObservation } from '../observation';

describe('createAppObservation', () => {
  it('borrows a declared view for the transient camera and clears that selection on release', () => {
    const world = new World();
    const source = world
      .spawn(
        { component: Transform, data: { pos: [1, 2, 3] } },
        { component: Camera, data: {} },
        { component: CameraView, data: { resolutionScale: 0.5 } },
      )
      .unwrap();
    const before = world.get(source, CameraView).unwrap();
    const observation = createAppObservation(
      world,
      { bounds: () => undefined },
      { report: () => ({}) },
    );
    const selected = observation.camera.set({ position: [8, 6, 8] }) as { entity: number };
    observation.prepareFrame();
    expect(getActiveCamera(world)).toEqual({ entity: selected.entity, viewEntity: source });
    expect(world.get(source, CameraView).unwrap()).toEqual(before);
    expect(world.get(source, Transform).unwrap().pos).toEqual(new Float32Array([1, 2, 3]));
    observation.release();
    expect(getActiveCamera(world)).toEqual({ entity: source });
    expect(world.get(source, CameraView).unwrap()).toEqual(before);
  });
  it('restores a game camera selected during observation, including immediately before release', () => {
    const world = new World();
    const spawn = () =>
      world.spawn({ component: Transform, data: {} }, { component: Camera, data: {} }).unwrap();
    const first = spawn();
    const second = spawn();
    setActiveCamera(world, first);
    const observation = createAppObservation(
      world,
      { bounds: () => undefined } as unknown as Renderer,
      { report: () => ({}) },
    );
    observation.camera.set({ position: [3, 4, 5] });
    setActiveCamera(world, second);
    observation.prepareFrame();
    observation.release();
    expect(observation.camera.get()).toMatchObject({ entity: second, control: 'game' });
    observation.camera.set({ position: [3, 4, 5] });
    setActiveCamera(world, first);
    observation.release();
    expect(observation.camera.get()).toMatchObject({ entity: first, control: 'game' });
  });
  it('uses the first authored camera when ActiveCamera is absent', () => {
    const world = new World();
    const camera = world
      .spawn({ component: Transform, data: { pos: [1, 2, 3] } }, { component: Camera, data: {} })
      .unwrap();

    const observation = createAppObservation(
      world,
      { bounds: () => undefined } as unknown as Renderer,
      { report: () => ({}) },
    );
    expect(observation.camera.get()).toMatchObject({ entity: camera });
  });

  it('controls the active camera without a raw handle and releases without editing it', () => {
    const world = new World();
    const camera = world
      .spawn({ component: Transform, data: { pos: [1, 2, 3] } }, { component: Camera, data: {} })
      .unwrap();
    const observation = createAppObservation(
      world,
      { bounds: () => undefined } as unknown as Renderer,
      { report: () => ({}) },
    );
    const controlled = observation.camera.set({ position: [8, 6, 8], target: [0, 0, 0] });
    expect(controlled).toMatchObject({ control: 'observer', transform: { pos: [8, 6, 8] } });
    expect(world.get(camera, Transform).unwrap().pos).toEqual(new Float32Array([1, 2, 3]));
    observation.release();
    expect(observation.camera.get()).toMatchObject({ entity: camera, control: 'game' });
    observation.camera.set({ position: [3, 4, 5] });
    observation.release();
    expect(observation.camera.get()).toMatchObject({ entity: camera, control: 'game' });
  });

  it('sets lens and exposure on the transient observer and restores authored camera state', () => {
    const world = new World();
    const camera = world
      .spawn(
        { component: Transform, data: { pos: [1, 2, 3] } },
        { component: Camera, data: { fov: Math.PI / 3, aspect: 1.5, exposure: 1 } },
      )
      .unwrap();
    const observation = createAppObservation(
      world,
      { bounds: () => undefined } as unknown as Renderer,
      { report: () => ({}) },
    );
    const state = observation.camera.set({
      lens: { projection: 'orthographic', left: -4, right: 4, bottom: -3, top: 3 },
      exposure: { kind: 'manual', multiplier: 2 },
    }) as {
      control: string;
      lens: { projection: string; left: number };
      exposure: { kind: string; multiplier: number };
    };
    expect(state.control).toBe('observer');
    expect(state.lens).toMatchObject({ projection: 'orthographic', left: -4, right: 4 });
    expect(state.exposure).toEqual({ kind: 'manual', multiplier: 2 });
    expect(world.get(camera, Camera).unwrap().projection).toBe(0);
    expect(world.get(camera, Camera).unwrap().exposure).toBe(1);
    observation.release();
  });

  it('rejects out-of-range radians lens.fov (such as degrees) and inverted near/far clip planes', () => {
    const world = new World();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 5] } },
        { component: Camera, data: { fov: Math.PI / 3, near: 0.1, far: 100 } },
      )
      .unwrap();
    const observation = createAppObservation(
      world,
      { bounds: () => undefined } as unknown as Renderer,
      { report: () => ({}) },
    );
    expect(() => observation.camera.set({ lens: { fov: 44 } })).toThrow(/radians/);
    expect(() => observation.camera.set({ lens: { fov: 0 } })).toThrow(/radians/);
    expect(() => observation.camera.set({ lens: { fov: Math.PI } })).toThrow(/radians/);
    expect(() => observation.camera.set({ lens: { near: 10, far: 5 } })).toThrow(/far/);
    expect(() => observation.camera.set({ lens: 'bad' })).toThrow(/object/);
    const okState = observation.camera.set({
      lens: { fov: (44 * Math.PI) / 180, near: 0.2, far: 500 },
    }) as { lens: { fov: number; near: number; far: number } };
    expect(okState.lens.fov).toBeCloseTo((44 * Math.PI) / 180, 5);
    observation.release();
  });

  it('restores the camera active at acquisition, rather than at observation creation', () => {
    const world = new World();
    world.spawn({ component: Transform, data: {} }, { component: Camera, data: {} }).unwrap();
    const observation = createAppObservation(
      world,
      { bounds: () => undefined } as unknown as Renderer,
      { report: () => ({}) },
    );
    const latest = world
      .spawn({ component: Transform, data: {} }, { component: Camera, data: {} })
      .unwrap();
    setActiveCamera(world, latest);
    observation.camera.set({ position: [3, 4, 5] });
    observation.release();
    expect(observation.camera.get()).toMatchObject({ entity: latest });
  });

  it('focuses an exact name using its world position and rejects ambiguous names before mutation', async () => {
    const world = new World();
    const camera = world
      .spawn({ component: Transform, data: {} }, { component: Camera, data: {} })
      .unwrap();
    world
      .spawn(
        { component: Name, data: { value: 'Target' } },
        { component: Transform, data: { pos: [1, 2, 3] } },
        {
          component: GlobalTransform,
          data: { world: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 20, 30, 1] },
        },
      )
      .unwrap();
    const observation = createAppObservation(
      world,
      { bounds: () => undefined } as unknown as Renderer,
      { report: () => ({}) },
    );
    expect(await observation.focus({ name: 'Target', distance: 6 })).toMatchObject({
      transform: { pos: [10, 20, 36] },
    });
    observation.release();
    world
      .spawn({ component: Name, data: { value: 'Target' } }, { component: Transform, data: {} })
      .unwrap();
    await expect(observation.focus({ name: 'Target' })).rejects.toThrow(/ambiguous/);
    expect(observation.camera.get()).toMatchObject({ entity: camera, control: 'game' });
    await expect(observation.focus({ name: 'Missing' })).rejects.toThrow(/not-found/);
  });
});

it.each([
  0, 1,
])('frames projected subtree bounds in camera projection %s without editing the game camera', async (projection) => {
  const world = new World();
  const original = {
    fov: Math.PI / 3,
    aspect: 0.5,
    near: 0.1,
    far: 20,
    projection,
    left: -1,
    right: 1,
    bottom: -1,
    top: 1,
  };
  const camera = world
    .spawn({ component: Transform, data: {} }, { component: Camera, data: original })
    .unwrap();
  const parent = world
    .spawn({ component: Transform, data: {} }, { component: Name, data: { value: 'Palace' } })
    .unwrap();
  const child = world
    .spawn({ component: Transform, data: {} }, { component: ChildOf, data: { parent } })
    .unwrap();
  const min = [360, 12, 420] as const,
    max = [392, 28, 450] as const;
  const requested: number[] = [];
  const renderer = {
    bounds: async (w: World, entity: number) => {
      expect(w).toBe(world);
      requested.push(entity);
      return entity === child ? { min, max } : undefined;
    },
  } as unknown as Renderer;
  const observation = createAppObservation(world, renderer, { report: () => ({}) });
  const result = (await observation.focus({ name: 'Palace' })) as {
    entity: number;
    camera: typeof original;
    transform: { pos: [number, number, number] };
  };
  expect(requested).toContain(parent);
  expect(requested).toContain(child);
  expect(result.transform.pos[0]).toBeCloseTo(376);
  expect(result.transform.pos[1]).toBeCloseTo(20);
  const c = world.get(result.entity as never, Camera).unwrap(),
    p = result.transform.pos;
  for (const x of [min[0], max[0]])
    for (const y of [min[1], max[1]])
      for (const z of [min[2], max[2]]) {
        const depth = p[2] - z;
        expect(depth).toBeGreaterThan(c.near);
        expect(depth).toBeLessThan(c.far);
        if (projection === 0) {
          expect(Math.abs((x - p[0]) / (depth * Math.tan(c.fov / 2) * c.aspect))).toBeLessThan(1);
          expect(Math.abs((y - p[1]) / (depth * Math.tan(c.fov / 2)))).toBeLessThan(1);
        } else {
          expect(x - p[0]).toBeGreaterThan(c.left);
          expect(x - p[0]).toBeLessThan(c.right);
          expect(y - p[1]).toBeGreaterThan(c.bottom);
          expect(y - p[1]).toBeLessThan(c.top);
        }
      }
  observation.release();
  expect(world.get(camera, Camera).unwrap().far).toBe(20);
  expect(world.get(camera, Transform).unwrap().pos).toEqual(new Float32Array([0, 0, 0]));
});

it('rejects unknown mesh bounds before acquiring an observer camera', async () => {
  const world = new World();
  const camera = world
    .spawn({ component: Transform, data: {} }, { component: Camera, data: {} })
    .unwrap();
  world
    .spawn(
      { component: Transform, data: {} },
      { component: Name, data: { value: 'Pending' } },
      { component: MeshFilter, data: {} },
    )
    .unwrap();
  const observation = createAppObservation(
    world,
    { bounds: () => undefined } as unknown as Renderer,
    { report: () => ({}) },
  );
  await expect(observation.focus({ name: 'Pending' })).rejects.toThrow(/bounds-unavailable/);
  expect(observation.camera.get()).toMatchObject({ entity: camera, control: 'game' });
});

it('increments Camera.historyVersion on every observation camera cut without mutating the game camera', () => {
  const world = new World();
  const camera = world
    .spawn({ component: Transform, data: { pos: [0, 2, 5] } }, { component: Camera, data: {} })
    .unwrap();
  const observation = createAppObservation(
    world,
    { bounds: () => undefined } as unknown as Renderer,
    { report: () => ({}) },
  );
  const first = observation.camera.set({ position: [10, 4, 10], target: [0, 0, 0] }) as {
    camera: { historyVersion: number };
  };
  const second = observation.camera.set({ position: [-10, 4, 10], target: [0, 0, 0] }) as {
    camera: { historyVersion: number };
  };
  expect(first.camera.historyVersion).toBe(1);
  expect(second.camera.historyVersion).toBe(2);
  expect(world.get(camera, Camera).unwrap().historyVersion).toBe(0);
  observation.release();
});

it('preserves world pose, copies DynamicResolution, and skips historyVersion bump on seamless in-place Eject', () => {
  const world = new World();
  const parent = world.spawn({ component: Transform, data: { pos: [10, 5, 20] } }).unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 2, 0] } },
      {
        component: GlobalTransform,
        data: {
          world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 7, 20, 1]),
        },
      },
      { component: ChildOf, data: { parent } },
      { component: Camera, data: { historyVersion: 3 } },
      { component: DynamicResolution, data: { minScale: 0.5, maxScale: 1.0, targetGpuMs: 12 } },
    )
    .unwrap();
  const observation = createAppObservation(
    world,
    { bounds: () => undefined } as unknown as Renderer,
    { report: () => ({}) },
  );
  // Seamless Eject: camera.set({}) adopts active camera world pose without cutting history.
  const ejected = observation.camera.set({}) as {
    entity: number;
    camera: { historyVersion: number };
    transform: { pos: [number, number, number] };
  };
  expect(ejected.transform.pos[0]).toBeCloseTo(10);
  expect(ejected.transform.pos[1]).toBeCloseTo(7);
  expect(ejected.transform.pos[2]).toBeCloseTo(20);
  expect(ejected.camera.historyVersion).toBe(3);
  expect(world.get(ejected.entity as never, DynamicResolution).ok).toBe(true);
  // Explicit camera cut still increments historyVersion.
  const cut = observation.camera.set({ position: [25, 10, 25], target: [10, 7, 20] }) as {
    camera: { historyVersion: number };
  };
  expect(cut.camera.historyVersion).toBe(4);
  observation.release();
});

it('preserves elevated camera viewing direction and keeps pivot at World AABB center on focus', async () => {
  const world = new World();
  const initialEye: [number, number, number] = [14, 10, 14];
  const initialLookAt: [number, number, number] = [0, 0, 0];
  const initialQuat = quat.fromLookAt(quat.create(), initialEye, initialLookAt, [0, 1, 0]);
  world
    .spawn(
      { component: Transform, data: { pos: initialEye, quat: initialQuat } },
      { component: Camera, data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 } },
    )
    .unwrap();
  const target = world
    .spawn(
      { component: Transform, data: { pos: [20, 4, -10] } },
      { component: Name, data: { value: 'Pavilion' } },
    )
    .unwrap();
  const min = [18, 2, -12] as const;
  const max = [22, 6, -8] as const;
  const renderer = {
    bounds: async (_w: World, entity: number) => (entity === target ? { min, max } : undefined),
  } as unknown as Renderer;
  const observation = createAppObservation(world, renderer, { report: () => ({}) });
  const result = (await observation.focus({ entity: target, distance: 10 })) as {
    pivot: [number, number, number];
    transform: { pos: [number, number, number]; quat: [number, number, number, number] };
  };
  // Pivot must stay at exact World AABB center.
  expect(result.pivot[0]).toBeCloseTo(20, 4);
  expect(result.pivot[1]).toBeCloseTo(4, 4);
  expect(result.pivot[2]).toBeCloseTo(-10, 4);

  // Camera must back out along the preserved northeast elevated direction (not reset along +Z).
  const dx = result.transform.pos[0] - 20;
  const dy = result.transform.pos[1] - 4;
  const dz = result.transform.pos[2] - -10;
  const dist = Math.hypot(dx, dy, dz);
  expect(dist).toBeCloseTo(10, 3);
  const expectedLen = Math.hypot(14, 10, 14);
  expect(dx / dist).toBeCloseTo(14 / expectedLen, 3);
  expect(dy / dist).toBeCloseTo(10 / expectedLen, 3);
  expect(dz / dist).toBeCloseTo(14 / expectedLen, 3);
  observation.release();
});

it('preserves horizontal azimuth with gentle fallback elevation when focusing from a level camera', async () => {
  const world = new World();
  // Level camera looking along -X (back vector = +X = [1, 0, 0]).
  const levelQuat = quat.fromLookAt(quat.create(), [10, 2, 0], [0, 2, 0], [0, 1, 0]);
  world
    .spawn(
      { component: Transform, data: { pos: [10, 2, 0], quat: levelQuat } },
      { component: Camera, data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 } },
    )
    .unwrap();
  const target = world
    .spawn(
      { component: Transform, data: { pos: [0, 2, 0] } },
      { component: Name, data: { value: 'Courtyard' } },
    )
    .unwrap();
  const observation = createAppObservation(
    world,
    {
      bounds: async (_w: World, entity: number) =>
        entity === target ? { min: [-2, 0, -2], max: [2, 4, 2] } : undefined,
    } as unknown as Renderer,
    { report: () => ({}) },
  );
  const result = (await observation.focus({ entity: target, distance: 10 })) as {
    pivot: [number, number, number];
    transform: { pos: [number, number, number] };
  };
  expect(result.pivot).toEqual([0, 2, 0]);
  // Horizontal azimuth must stay along +X (not snapped to +Z).
  expect(result.transform.pos[0]).toBeGreaterThan(8.5);
  expect(Math.abs(result.transform.pos[2])).toBeLessThan(0.1);
  // Gentle fallback elevation above horizon (~15–25 deg).
  const pitchDeg =
    (Math.atan2(
      result.transform.pos[1] - 2,
      Math.hypot(result.transform.pos[0], result.transform.pos[2]),
    ) *
      180) /
    Math.PI;
  expect(pitchDeg).toBeGreaterThanOrEqual(14);
  expect(pitchDeg).toBeLessThanOrEqual(25);
  observation.release();
});
