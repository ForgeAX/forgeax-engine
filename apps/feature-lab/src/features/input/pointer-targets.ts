import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { createWorldContext, type EntityHandle, World } from '@forgeax/engine/ecs';
import { createBoxGeometry } from '@forgeax/engine/geometry';
import {
  INPUT_SNAPSHOT_RESOURCE_KEY,
  type InputBackendSample,
  snapshotFromSample,
} from '@forgeax/engine/input';
import { Camera, MeshFilter, renderComponentsPlugin } from '@forgeax/engine/render';
import { Pickable, PointerTargets, pointerTargetsPlugin } from '@forgeax/engine/runtime/picking';
import { ChildOf, scenePlugin, Transform } from '@forgeax/engine/scene';
import { defineFeature } from '../../lab/feature';

const SIZE = 400;
const CENTRE = SIZE / 2;
const IDLE: InputBackendSample = {
  downKeys: new Set(),
  upKeys: new Set(),
  buttons: [false, false, false],
  pressedButtons: [false, false, false],
  releasedButtons: [false, false, false],
  movementX: 0,
  movementY: 0,
  wheelDelta: 0,
  focused: true,
  pointerLocked: false,
};

export default defineFeature({
  title: 'Pointer targets on world entities',
  catalog: 'Pointer targets',
  kind: 'headless',
  summary:
    'Pickable marks an entity as a pointer target. Each Update the PointerTargets resource names the pickable entity under every pointer and the enter, leave, press, release and click facts of that frame, so hover and click need no per-game pointer memory.',
  expect:
    'All checks pass: the pointer enters a pickable box and ignores a nearer box that did not opt in, a descendant mesh names its pickable ancestor, press then release on the same entity is one click, releasing elsewhere is not, and a target that moves away under a still pointer is left.',
  async run(checks) {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const context = await createWorldContext(world, [
      renderComponentsPlugin(),
      scenePlugin(),
      pointerTargetsPlugin(() => ({ width: SIZE, height: SIZE })),
    ]);
    try {
      const mesh = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 5] } },
          { component: Camera, data: { fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 } },
        )
        .unwrap();
      const box = (z: number, parent?: EntityHandle): EntityHandle =>
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, z] } },
            { component: MeshFilter, data: { assetHandle: mesh } },
            ...(parent === undefined ? [] : [{ component: ChildOf, data: { parent } }]),
          )
          .unwrap();
      const target = world
        .spawn({ component: Transform, data: {} }, { component: Pickable, data: {} })
        .unwrap();
      box(0, target);
      box(2);
      const frame = (sample: Partial<InputBackendSample> = {}) => {
        world.insertResource(
          INPUT_SNAPSHOT_RESOURCE_KEY,
          snapshotFromSample({ ...IDLE, ...sample }),
        );
        world.update(1 / 60).unwrap();
        return world.getResource(PointerTargets).pointers[0];
      };
      const at = (x: number, y: number) => ({ mouseX: x, mouseY: y });
      // Transforms are read as last propagated; give the scene one frame.
      frame();

      const entered = frame(at(CENTRE, CENTRE));
      checks.ok(
        'pointer enters the pickable ancestor of the mesh it is over',
        entered?.entity === target && entered.entered === target,
        `entity=${entered?.entity} distance=${entered?.distance.toFixed(2)}`,
      );
      checks.ok(
        'the nearer box that did not opt in does not block it',
        entered !== undefined && Math.abs(entered.distance - 4.4) < 0.05,
        String(entered?.distance),
      );
      const steady = frame(at(CENTRE, CENTRE));
      checks.ok(
        'enter is a one-frame fact',
        steady?.entered === undefined && steady?.entity === target,
      );

      // Records are reused between frames, so a fact is read in the frame it happens.
      const pressed = frame({
        ...at(CENTRE, CENTRE),
        buttons: [true, false, false],
        pressedButtons: [true, false, false],
      })?.pressed;
      const up = frame({ ...at(CENTRE, CENTRE), releasedButtons: [true, false, false] });
      checks.ok(
        'press then release on the same entity is one click',
        pressed === target && up?.released === target && up.clicked === target,
        `pressed=${pressed} clicked=${up?.clicked}`,
      );

      frame({
        ...at(CENTRE, CENTRE),
        buttons: [true, false, false],
        pressedButtons: [true, false, false],
      });
      const away = frame({ ...at(5, 5), releasedButtons: [true, false, false] });
      checks.ok(
        'releasing somewhere else reports the release without a click',
        away?.released === target && away.clicked === undefined && away.left === target,
        `released=${away?.released} clicked=${away?.clicked}`,
      );

      frame(at(CENTRE, CENTRE));
      world.set(target, Transform, { pos: [3, 0, 0] }).unwrap();
      frame(at(CENTRE, CENTRE));
      const moved = frame(at(CENTRE, CENTRE));
      checks.ok(
        'a target that moves away under a still pointer is left',
        moved?.entity === undefined,
        `entity=${moved?.entity}`,
      );
    } finally {
      await context.fiber.dispose();
    }
  },
});
