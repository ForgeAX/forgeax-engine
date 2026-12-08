import type { App } from '@forgeax/engine-app';
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import {
  createBoxGeometry,
  createPlaneGeometry,
  createSphereGeometry,
} from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { studioGrid } from './studio-specimens';
import { studioMaterialGuid } from './surface-standard-evidence-identity';

type Vector = [number, number, number];
type Shape = ReturnType<typeof studioGrid>;

export async function prepareGlassCabinet(
  app: App,
  assets: AssetRegistry,
  sample: string,
  light: string,
) {
  const box = createBoxGeometry(1, 1, 1).unwrap();
  const pane = createPlaneGeometry(1, 1).unwrap();
  const ball = createSphereGeometry(1, 36, 24).unwrap();
  const cup = studioGrid((u, v) => {
    const a = u * 2 * Math.PI;
    const r = (0.24 + 0.12 * Math.sin(v * Math.PI * 0.55)) * Math.min(1, (1 - v) * 25 + 0.89);
    return [r * Math.cos(a), v * 0.5, -r * Math.sin(a)];
  });
  const handle = studioGrid((u, v) => {
    const a = (u - 0.5) * Math.PI * 1.62;
    const b = v * Math.PI * 2;
    return [
      (0.19 + 0.027 * Math.cos(b)) * Math.cos(a),
      (0.145 + 0.027 * Math.cos(b)) * Math.sin(a),
      0.027 * Math.sin(b),
    ];
  });
  const meshes = new Map(
    [box, pane, ball, cup, handle].map((s) => [s, assets.create(s).unwrap()] as const),
  );
  const finishes = new Map<string, Awaited<ReturnType<typeof load>>>();
  async function load(key: string) {
    return (await assets.load(studioMaterialGuid(`pane-${key}`), 'material')).unwrap();
  }
  async function add(mesh: Shape, finish: string, pos: Vector, scale: Vector, yaw = 0) {
    const handle = meshes.get(mesh);
    if (handle === undefined) throw new Error('Cabinet mesh was not registered');
    const id = finishes.get(finish) ?? (await load(finish));
    finishes.set(finish, id);
    app.world
      .spawn(
        {
          component: Transform,
          data: { pos, scale, quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] },
        },
        { component: MeshFilter, data: { assetHandle: handle } },
        { component: MeshRenderer, data: { materials: [id] } },
      )
      .unwrap();
  }
  // Subway tiles, a shelf, ceramic cups and their handles are visible behind the sliding doors.
  await add(box, 'grout', [0, 0, -0.95], [5.4, 3.0, 0.07]);
  for (let j = -3; j <= 3; j++)
    for (let i = -4; i <= 4; i++) {
      await add(box, 'tile', [(i + (j % 2) * 0.5) * 0.68, j * 0.39, -0.88], [0.656, 0.367, 0.035]);
    }
  for (const x of [-1.22, -0.1, 1.02]) {
    const finish = x < 0 && x > -1 ? 'cobalt' : 'ceramic';
    await add(ball, finish, [x, -0.66, -0.4], [0.44, 0.055, 0.3]);
    await add(cup, finish, [x, -0.62, -0.4], [1, 1, 1]);
    await add(handle, finish, [x + 0.31, -0.34, -0.41], [1, 1, 1]);
    await add(ball, 'grout', [x, -0.136, -0.4], [0.3, 0.012, 0.3]);
  }
  await add(box, 'frame', [0, -0.74, -0.3], [4.55, 0.11, 0.77]);
  for (const [x, y, sx, sy] of [
    [0, -1.11, 4.62, 0.14],
    [0, 1.11, 4.62, 0.12],
    [-2.24, 0, 0.12, 2.28],
    [2.24, 0, 0.12, 2.28],
  ] as const)
    await add(box, 'frame', [x, y, 0.23], [sx, sy, 0.15]);
  const angle = light === 'angle' ? 0.62 : 0;
  for (const [name, x, z, yaw] of [
    ['amber', -0.69, light === 'reverse' ? 0.15 : 0.02, 0],
    ['teal', 0.68, light === 'reverse' ? 0.02 : 0.15, angle],
  ] as const) {
    const width = 2.67,
      height = 2.1;
    if (sample !== 'glass-open') {
      const model = sample.slice('glass-'.length);
      await add(pane, `${name}-${model}`, [x, 0, z], [width, height, 1], yaw);
    }
    for (const sign of [-1, 1]) {
      await add(
        box,
        'frame',
        [x + sign * width * 0.5 * Math.cos(yaw), 0, z - sign * width * 0.5 * Math.sin(yaw)],
        [0.038, height, 0.043],
        yaw,
      );
    }
  }
  const world = app.world;
  world
    .spawn({
      component: Skylight,
      data: { intensity: 0.36, ambientIrradiance: [0.29, 0.29, 0.29], color: [1, 1, 1] },
    })
    .unwrap();
  if (light !== 'off')
    world
      .spawn({
        component: DirectionalLight,
        data: {
          color: [1, 1, 1],
          intensity: 2.8,
          direction: [-0.23, -0.12, -0.96],
          castShadow: false,
        },
      })
      .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0.18, 3.58] } },
      {
        component: Camera,
        data: {
          ...perspective({
            fov: Math.PI / 4,
            aspect: innerWidth / innerHeight,
            near: 0.05,
            far: 20,
          }),
          clearColor: [0.03, 0.034, 0.039, 1],
        },
      },
    )
    .unwrap();
}
