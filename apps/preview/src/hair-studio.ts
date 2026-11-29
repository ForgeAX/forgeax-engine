import type { App } from '@forgeax/engine-app';
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createMeshBuilder, createSphereGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  PointLight,
  perspective,
  Skylight,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { studioMaterialGuid } from './surface-standard-evidence-identity';

type Vec = [number, number, number];
const tau = Math.PI * 2;
function unit(x: number, y: number, z: number): Vec {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

// Each strip runs along U from root to tip, including the wrapped scalp strips.
// Radial layers and phase offsets are repeatable for identical A/B coverage.
function fiberPosition(card: number, u: number, v: number): Vec {
  if (card < 86) {
    const a = card * 2.399963 + 0.12 * Math.sin(3 * u + card) * Math.sin(u * Math.PI) + 0.15 * v;
    const theta = (1 - u) * (1.58 + 0.32 * Math.sin(a)) + 0.14;
    const r = Math.sin(theta) * (1.025 + 0.014 * Math.sin(card));
    return [
      -0.38 + 0.645 * r * Math.cos(a),
      0.46 + 0.815 * r * Math.sin(a),
      0.1 + 0.7 * Math.cos(theta),
    ];
  }
  const i = card - 86;
  const layer = (i % 7) / 6;
  const loose = i % 23 === 0;
  const t = u * (0.85 + 0.15 * (0.5 + 0.5 * Math.sin(7.13 * i)));
  const a = i * 2.399963 + 0.84 * t + 0.15 * Math.sin(8 * t + i) + v * (loose ? 0.11 : 0.27);
  const radius =
    (0.08 * (1 - t) + (loose ? 0.365 : 0.32) * Math.sin(Math.PI * t) ** 0.72 + 0.013) *
    (0.36 + layer * 0.64);
  const centerX = -0.38 + 1.05 * (1 - Math.exp(-3 * t)) + 0.12 * Math.sin(Math.PI * 2 * t);
  const centerY = 0.46 + 0.27 * Math.sin(Math.PI * t) - 1.62 * t;
  const dx = 3.15 * Math.exp(-3 * t) + 0.24 * Math.PI * Math.cos(Math.PI * 2 * t);
  const dy = 0.27 * Math.PI * Math.cos(Math.PI * t) - 1.62;
  const cross = unit(-dy, dx, 0);
  return [
    centerX + cross[0] * radius * Math.cos(a),
    centerY + cross[1] * radius * Math.cos(a),
    0.81 + 0.39 * Math.sin(1.7 * t) + radius * Math.sin(a),
  ];
}

function ponytailMesh() {
  const position: number[] = [],
    normal: number[] = [],
    tangent: number[] = [],
    uv: number[] = [],
    indices: number[] = [];
  const length = 35,
    width = 3;
  for (let card = 0; card < 270; card++) {
    const base = position.length / 3;
    for (let j = 0; j <= length; j++)
      for (let k = 0; k <= width; k++) {
        const u = j / length,
          v = (2 * k) / width - 1;
        const p = fiberPosition(card, u, v);
        const lo = fiberPosition(card, Math.max(u - 0.0001, 0), v),
          hi = fiberPosition(card, Math.min(u + 0.0001, 1), v);
        const t = unit(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
        const across = fiberPosition(card, u, v + 0.0001);
        const x = across[0] - p[0],
          y = across[1] - p[1],
          z = across[2] - p[2];
        position.push(...p);
        normal.push(...unit(t[1] * z - t[2] * y, t[2] * x - t[0] * z, t[0] * y - t[1] * x));
        tangent.push(...t, 1);
        uv.push(u, k / width);
        if (j < length && k < width) {
          const a = base + j * (width + 1) + k,
            b = a + width + 1;
          indices.push(a, b, a + 1, a + 1, b, b + 1);
        }
      }
  }
  return createMeshBuilder({
    attributes: {
      position: new Float32Array(position),
      normal: new Float32Array(normal),
      tangent: new Float32Array(tangent),
      uv: new Float32Array(uv),
    },
    indices: new Uint16Array(indices),
  })
    .build()
    .unwrap();
}

export async function prepareHairStudio(
  app: App,
  assets: AssetRegistry,
  sample: string,
  lights: string,
) {
  const world = app.world;
  const sphere = assets.create(createSphereGeometry(1, 44, 36).unwrap()).unwrap();
  const hair = assets.create(ponytailMesh()).unwrap();
  async function place(mesh: typeof sphere, finish: string, pos: Vec, scale: Vec) {
    const material = (await assets.load(studioMaterialGuid(finish), 'material')).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos, scale } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
  }
  await place(sphere, 'hair-bust', [-0.38, 0.46, 0.09], [0.585, 0.74, 0.6]);
  await place(sphere, 'hair-bust', [-0.38, -0.39, -0.02], [0.235, 0.57, 0.27]);
  await place(sphere, 'hair-bust', [-0.38, -1.16, -0.08], [0.91, 0.48, 0.44]);
  await place(sphere, 'hair-tie', [-0.38, 0.46, 0.81], [0.116, 0.108, 0.116]);
  await place(hair, sample, [0, 0, 0], [1, 1, 1]);
  world.spawn({ component: Skylight, data: { color: [1, 1, 1], intensity: 0.22 } }).unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, -0.04, 4.7] } },
      {
        component: Camera,
        data: {
          ...perspective({ fov: 0.78, aspect: innerWidth / innerHeight, near: 0.05, far: 20 }),
          clearColor: [0.075, 0.075, 0.075, 1],
        },
      },
    )
    .unwrap();
  const angle = lights === 'back' ? 2.88 : lights === 'front' ? 0.2 : 1.11;
  const direction = (a: number): Vec => unit(-Math.sin(a), -0.13, -Math.cos(a));
  if (lights === 'point') {
    world
      .spawn(
        { component: Transform, data: { pos: [1.8, 0.75, 2.4] } },
        { component: PointLight, data: { color: [1, 1, 1], intensity: 8, range: 6 } },
      )
      .unwrap();
    return undefined;
  }
  const light = world
    .spawn({
      component: DirectionalLight,
      data: { color: [1, 1, 1], intensity: 0.8, direction: direction(angle), castShadow: false },
    })
    .unwrap();
  if (lights === 'orbit') {
    const fixedAngle = new URLSearchParams(location.search).get('azimuth');
    return (frame: number) => {
      const phase = fixedAngle === null ? (tau * frame) / 60 : (Number(fixedAngle) * Math.PI) / 180;
      world.set(light, DirectionalLight, { direction: direction(phase) }).unwrap();
    };
  }
  return undefined;
}
