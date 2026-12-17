import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, Disabled, type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  INPUT_SNAPSHOT_RESOURCE_KEY,
  type InputBackendSample,
  snapshotFromSample,
} from '@forgeax/engine-input';
import {
  CAMERA_PROJECTION_PERSPECTIVE,
  Camera,
  MeshFilter,
  renderComponentsPlugin,
} from '@forgeax/engine-render';
import { ChildOf, scenePlugin, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  MOUSE_POINTER_ID,
  Pickable,
  type PointerTarget,
  PointerTargets,
  pointerTargetsPlugin,
} from '../pointer-targets';
import { makeMockShaderRegistry } from './helpers/mock-shader-registry';

const SIZE = 200;
const CENTRE = SIZE / 2;

type Sample = Partial<InputBackendSample>;
const IDLE: InputBackendSample = {
  downKeys: new Set(),
  upKeys: new Set(),
  buttons: [false, false, false],
  movementX: 0,
  movementY: 0,
  wheelDelta: 0,
  focused: true,
  pointerLocked: false,
};

async function createScene() {
  const assets = new AssetRegistry({ shaderRegistry: makeMockShaderRegistry() });
  const world = new World({ assets });
  const context = await createWorldContext(world, [
    renderComponentsPlugin(),
    scenePlugin(),
    pointerTargetsPlugin(() => ({ width: SIZE, height: SIZE })),
  ]);
  const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 5] } },
      {
        component: Camera,
        data: {
          fov: Math.PI / 4,
          aspect: 1,
          near: 0.1,
          far: 100,
          projection: CAMERA_PROJECTION_PERSPECTIVE,
        },
      },
    )
    .unwrap();
  const box = (x: number, z: number, pickable = true): EntityHandle =>
    world
      .spawn(
        { component: Transform, data: { pos: [x, 0, z] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        ...(pickable ? [{ component: Pickable, data: {} }] : []),
      )
      .unwrap();
  /** Run one frame with this input and return the pointer records. */
  const frame = (sample: Sample = {}): readonly PointerTarget[] => {
    world.insertResource(INPUT_SNAPSHOT_RESOURCE_KEY, snapshotFromSample({ ...IDLE, ...sample }));
    world.update(1 / 60).unwrap();
    return world.getResource(PointerTargets).pointers;
  };
  // Transforms are read as last propagated, so the scene needs one frame before it can be hit.
  const settle = (): void => void frame();
  return { world, context, box, frame, settle };
}

const mouseAt = (x: number, y: number, extra: Sample = {}): Sample => ({
  mouseX: x,
  mouseY: y,
  ...extra,
});
const press: Sample = { buttons: [true, false, false], pressedButtons: [true, false, false] };
const hold: Sample = { buttons: [true, false, false], pressedButtons: [false, false, false] };
const release: Sample = { releasedButtons: [true, false, false] };

describe('pointer targets', () => {
  it('reports enter once, then steady hover, then leave', async () => {
    const { box, frame, settle } = await createScene();
    const target = box(0, 0);
    settle();

    const [entered] = frame(mouseAt(CENTRE, CENTRE));
    expect(entered).toMatchObject({
      pointerId: MOUSE_POINTER_ID,
      pointerType: 'mouse',
      entity: target,
      entered: target,
      left: undefined,
    });
    // The front face of a unit box at the origin, seen from z = 5.
    expect(entered?.distance).toBeCloseTo(4.4, 1);
    expect(entered?.point[2]).toBeCloseTo(0.5, 3);

    const [steady] = frame(mouseAt(CENTRE, CENTRE));
    expect(steady).toMatchObject({ entity: target, entered: undefined, left: undefined });

    const [gone] = frame(mouseAt(2, 2));
    expect(gone).toMatchObject({ entity: undefined, entered: undefined, left: target });
  });

  it('ignores meshes that did not opt in, even when they are nearer', async () => {
    const { box, frame, settle } = await createScene();
    box(0, 2, false);
    const target = box(0, 0);
    settle();
    expect(frame(mouseAt(CENTRE, CENTRE))[0]?.entity).toBe(target);
  });

  it('picks the nearest of two pickable entities', async () => {
    const { box, frame, settle } = await createScene();
    box(0, -2);
    const near = box(0, 1);
    settle();
    expect(frame(mouseAt(CENTRE, CENTRE))[0]?.entity).toBe(near);
  });

  it('clicks when the pointer comes up on the entity it went down on', async () => {
    const { box, frame, settle } = await createScene();
    const target = box(0, 0);
    settle();
    frame(mouseAt(CENTRE, CENTRE));

    const [down] = frame(mouseAt(CENTRE, CENTRE, press));
    expect(down).toMatchObject({ pressed: target, held: target, clicked: undefined });
    const [held] = frame(mouseAt(CENTRE, CENTRE, hold));
    expect(held).toMatchObject({ pressed: undefined, held: target });
    const [up] = frame(mouseAt(CENTRE, CENTRE, release));
    expect(up).toMatchObject({ released: target, clicked: target, held: undefined });
    const [after] = frame(mouseAt(CENTRE, CENTRE));
    expect(after).toMatchObject({ released: undefined, clicked: undefined, entity: target });
  });

  it('releases without a click when the pointer came up somewhere else', async () => {
    const { box, frame, settle } = await createScene();
    const target = box(0, 0);
    settle();
    frame(mouseAt(CENTRE, CENTRE, press));
    const [dragged] = frame(mouseAt(2, 2, hold));
    expect(dragged).toMatchObject({ entity: undefined, left: target, held: target });
    const [up] = frame(mouseAt(2, 2, release));
    expect(up).toMatchObject({ released: target, clicked: undefined, held: undefined });
  });

  it('does not treat other mouse buttons as a press', async () => {
    const { box, frame, settle } = await createScene();
    box(0, 0);
    settle();
    const [down] = frame(
      mouseAt(CENTRE, CENTRE, {
        buttons: [false, false, true],
        pressedButtons: [false, false, true],
      }),
    );
    expect(down).toMatchObject({ pressed: undefined, held: undefined });
  });

  it('follows a target that moves under a still pointer', async () => {
    const { world, box, frame, settle } = await createScene();
    const target = box(3, 0);
    settle();
    expect(frame(mouseAt(CENTRE, CENTRE))[0]?.entity).toBeUndefined();
    world.set(target, Transform, { pos: [0, 0, 0] }).unwrap();
    // The move is propagated at the end of this frame and seen by the next one.
    frame(mouseAt(CENTRE, CENTRE));
    expect(frame(mouseAt(CENTRE, CENTRE))[0]).toMatchObject({ entity: target, entered: target });
  });

  it('names the pickable ancestor when a descendant mesh is hit', async () => {
    const { world, box, frame, settle } = await createScene();
    const root = world
      .spawn({ component: Transform, data: {} }, { component: Pickable, data: {} })
      .unwrap();
    const part = box(0, 0, false);
    world.addComponent(part, { component: ChildOf, data: { parent: root } }).unwrap();
    settle();
    expect(frame(mouseAt(CENTRE, CENTRE))[0]?.entity).toBe(root);

    // A descendant with its own Pickable is its own target.
    world.addComponent(part, { component: Pickable, data: {} }).unwrap();
    expect(frame(mouseAt(CENTRE, CENTRE))[0]).toMatchObject({ entity: part, left: root });

    // A disabled descendant is not tested.
    world.removeComponent(part, Pickable).unwrap();
    world.addComponent(part, { component: Disabled, data: {} }).unwrap();
    expect(frame(mouseAt(CENTRE, CENTRE))[0]?.entity).toBeUndefined();
  });

  it('reports leave and drops the press when the hovered entity is despawned', async () => {
    const { world, box, frame, settle } = await createScene();
    const target = box(0, 0);
    settle();
    frame(mouseAt(CENTRE, CENTRE, press));
    world.despawn(target).unwrap();
    const [gone] = frame(mouseAt(CENTRE, CENTRE, hold));
    expect(gone).toMatchObject({ entity: undefined, left: target, held: undefined });
    const [up] = frame(mouseAt(CENTRE, CENTRE, release));
    expect(up).toMatchObject({ released: undefined, clicked: undefined });
  });

  it('cancels a held press on focus loss', async () => {
    const { box, frame, settle } = await createScene();
    const target = box(0, 0);
    settle();
    frame(mouseAt(CENTRE, CENTRE, press));
    const [reset] = frame(mouseAt(CENTRE, CENTRE, { focusReset: true }));
    expect(reset).toMatchObject({ entity: target, held: undefined, clicked: undefined });
  });

  it('points at nothing while the cursor is locked', async () => {
    const { box, frame, settle } = await createScene();
    const target = box(0, 0);
    settle();
    frame(mouseAt(CENTRE, CENTRE));
    const [locked] = frame(mouseAt(CENTRE, CENTRE, { pointerLocked: true }));
    expect(locked).toMatchObject({ entity: undefined, left: target });
    expect(frame(mouseAt(CENTRE, CENTRE, { pointerLocked: true }))).toHaveLength(0);
  });

  it('tracks each touch contact from down to up', async () => {
    const { box, frame, settle } = await createScene();
    const target = box(0, 0);
    settle();
    const contact = (id: number, x: number, y: number) => ({
      pointerId: id,
      x,
      y,
      pressure: 1,
      pointerType: 'touch' as const,
    });
    const sample = (id: number, x: number, y: number) => ({
      ...contact(id, x, y),
      active: true,
      delta: { x: 0, y: 0 },
    });

    const down = frame({
      pointers: [sample(7, CENTRE, CENTRE), sample(9, 2, 2)],
      pointerEvents: [
        { ...contact(7, CENTRE, CENTRE), phase: 'down' },
        { ...contact(9, 2, 2), phase: 'down' },
      ],
    });
    expect(down).toHaveLength(2);
    expect(down[0]).toMatchObject({ pointerId: 7, pointerType: 'touch', pressed: target });
    expect(down[1]).toMatchObject({ pointerId: 9, entity: undefined, pressed: undefined });

    const up = frame({
      pointers: [sample(9, 2, 2)],
      pointerEvents: [{ ...contact(7, CENTRE, CENTRE), phase: 'up' }],
    });
    expect(up[0]).toMatchObject({
      pointerId: 7,
      released: target,
      clicked: target,
      entity: undefined,
      left: target,
    });
    expect(up[1]).toMatchObject({ pointerId: 9, held: undefined });

    const after = frame({ pointers: [sample(9, 2, 2)] });
    expect(after.map((pointer) => pointer.pointerId)).toEqual([9]);

    const cancelled = frame({ pointerEvents: [{ ...contact(9, 2, 2), phase: 'cancel' }] });
    expect(cancelled[0]).toMatchObject({ pointerId: 9, clicked: undefined });
    expect(frame()).toHaveLength(0);
  });

  it('judges a tap that went down and up between two frames', async () => {
    const { box, frame, settle } = await createScene();
    const target = box(0, 0);
    settle();
    const event = {
      pointerId: 3,
      x: CENTRE,
      y: CENTRE,
      pressure: 1,
      pointerType: 'touch',
    } as const;
    const [tap] = frame({
      pointerEvents: [
        { ...event, phase: 'down' },
        { ...event, phase: 'up' },
      ],
    });
    expect(tap).toMatchObject({ pressed: target, released: target, clicked: target });
  });

  it('publishes nothing without input and removes its resource on disposal', async () => {
    const { world, context, box, settle } = await createScene();
    box(0, 0);
    settle();
    world.removeResource(INPUT_SNAPSHOT_RESOURCE_KEY);
    world.update(1 / 60).unwrap();
    expect(world.getResource(PointerTargets).pointers).toHaveLength(0);
    await context.fiber.dispose();
    expect(world.hasResource(PointerTargets)).toBe(false);
  });
});
