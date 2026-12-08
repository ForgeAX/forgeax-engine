// Deformables showcase: a caped character, a flag in wind and a jelly block under a ball.
// Every deformable relies on engine defaults: no solver numbers are authored here.
import {
  bakeClothSurface,
  bakeFlesh,
  createBoxGeometry,
  createCapsuleGeometry,
  createCylinderGeometry,
  createMeshBuilder,
  createSphereGeometry,
} from '@forgeax/engine/geometry';
import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import {
  Collider,
  ColliderShapeValue,
  Deformable,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine/physics';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '@forgeax/engine/render';
import { ChildOf, Cloth, Flesh, Name, Transform } from '@forgeax/engine/scene';
import { ok, type SceneAsset } from '@forgeax/engine/types';
import { roundedBlock, volumeCage } from '../src/deformable-shapes';
import { CHARACTER, showcaseGuid, showcasePackage, WALK } from '../src/deformables-identity';

type Vec3 = [number, number, number];

/** A sheet from `origin` spanning `u` then `v`, with `cols` x `rows` cells. */
function sheet(origin: Vec3, u: Vec3, v: Vec3, cols: number, rows: number) {
  const positions: number[] = [];
  const uv: number[] = [];
  const indices: number[] = [];
  const cross: Vec3 = [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
  ];
  const normal = cross.map((c) => c / Math.hypot(...cross));
  const tangent = u.map((c) => c / Math.hypot(...u));
  for (let j = 0; j <= rows; j++)
    for (let i = 0; i <= cols; i++) {
      const s = i / cols;
      const t = j / rows;
      positions.push(...origin.map((o, a) => o + (u[a] as number) * s + (v[a] as number) * t));
      uv.push(s, t);
      if (i < cols && j < rows) {
        const a = j * (cols + 1) + i;
        indices.push(a, a + 1, a + cols + 2, a, a + cols + 2, a + cols + 1);
      }
    }
  const count = positions.length / 3;
  return {
    positions,
    indices,
    /** Node indices of column 0 (the `v` edge at the origin) and of row 0 (the `u` edge). */
    firstColumn: Array.from({ length: rows + 1 }, (_, j) => j * (cols + 1)),
    firstRow: Array.from({ length: cols + 1 }, (_, i) => i),
    mesh: () =>
      createMeshBuilder({
        attributes: {
          position: Float32Array.from(positions),
          normal: Float32Array.from({ length: count * 3 }, (_, k) => normal[k % 3] as number),
          tangent: Float32Array.from({ length: count * 4 }, (_, k) =>
            k % 4 === 3 ? 1 : (tangent[k % 4] as number),
          ),
          uv: Float32Array.from(uv),
        },
        indices: Uint16Array.from(indices),
      })
        .build()
        .unwrap(),
  };
}

const paint = (color: Vec3, roughness = 0.8) =>
  Materials.standard({ baseColor: [...color, 1], roughness, metallic: 0 });
const fabric = (color: Vec3) =>
  Materials.standard({
    baseColor: [...color, 1],
    roughness: 0.9,
    metallic: 0,
    // The standard material lights one face; a little self-colour keeps the far face readable.
    emissive: color,
    emissiveIntensity: 0.35,
    renderState: { cullMode: 'none' },
  });

export default definePack({
  schemaVersion: '2.0.0',
  packageId: showcasePackage,
  name: 'Deformables showcase',
  sceneComponents: [
    Name,
    Transform,
    ChildOf,
    Cloth,
    Flesh,
    Deformable,
    RigidBody,
    Collider,
    MeshFilter,
    MeshRenderer,
    DirectionalLight,
    Camera,
  ],
  build() {
    const object = (mesh: string, material: string) => ({
      MeshFilter: { assetHandle: showcaseGuid(mesh) },
      MeshRenderer: { materials: [showcaseGuid(material)] },
    });
    // Flag: 1.2 m x 0.8 m, hoist edge on the pole, drawn at four times its control resolution.
    const flagDraw = sheet([0, 0, 0], [1.2, 0, 0], [0, -0.8, 0], 48, 32);
    const flagControl = sheet([0, 0, 0], [1.2, 0, 0], [0, -0.8, 0], 12, 8);
    // Cape: collar along Z at the origin, hanging down the character's back.
    const capeDraw = sheet([0, 0, -0.25], [0, 0, 0.5], [0, -0.9, 0], 32, 48);
    const capeControl = sheet([0, 0, -0.25], [0, 0, 0.5], [0, -0.9, 0], 8, 12);
    const flagMesh = flagDraw.mesh();
    const capeMesh = capeDraw.mesh();
    const jellyMesh = roundedBlock(24);
    const cage = volumeCage();
    const eye: Vec3 = [0, 2.7, 8.2];
    const start: Vec3 = [WALK.centre[0] + WALK.radius, CHARACTER.centreY, WALK.centre[1]];
    const scene: SceneAsset = {
      kind: 'scene',
      entities: {
        character: {
          components: {
            Name: { value: 'character' },
            Transform: { pos: start },
            ...object('body', 'skin'),
            RigidBody: { type: RigidBodyTypeValue.kinematic },
            Collider: {
              shape: ColliderShapeValue.capsule,
              radius: CHARACTER.radius,
              halfHeight: CHARACTER.halfHeight,
            },
          },
        },
        head: {
          components: {
            Transform: { pos: [0, CHARACTER.halfHeight + CHARACTER.radius + 0.14, 0] },
            ChildOf: { parent: 'character' },
            ...object('head', 'skin'),
          },
        },
        cape: {
          components: {
            Name: { value: 'cape' },
            // Collar 4 cm behind the back at shoulder height; the character faces its local +X.
            Transform: { pos: [-(CHARACTER.radius + 0.04), 0.45, 0] },
            ChildOf: { parent: 'character' },
            ...object('cape-surface', 'cape-fabric'),
            Cloth: { asset: showcaseGuid('cape-cloth') },
            Deformable: { enabled: true, windScale: 0.25 },
          },
        },
        flag: {
          components: {
            Name: { value: 'flag' },
            Transform: { pos: [-3.3, 2.6, -0.4] },
            ...object('flag-surface', 'flag-fabric'),
            Cloth: { asset: showcaseGuid('flag-cloth') },
            Deformable: { enabled: true },
          },
        },
        pole: {
          components: { Transform: { pos: [-3.32, 1.35, -0.4] }, ...object('pole', 'steel') },
        },
        jelly: {
          components: {
            Name: { value: 'jelly' },
            Transform: { pos: [2.9, 0, -0.2], scale: [0.6, 0.6, 0.6] },
            ...object('jelly-surface', 'gel'),
            Flesh: { asset: showcaseGuid('jelly-volume') },
            Deformable: { enabled: true },
          },
        },
        ball: {
          components: {
            Name: { value: 'ball' },
            Transform: { pos: [2.9, 3.2, -0.2] },
            ...object('ball', 'ball-paint'),
            RigidBody: { type: RigidBodyTypeValue.dynamic, mass: 1.5 },
            Collider: { shape: ColliderShapeValue.sphere, radius: 0.25, restitution: 0.1 },
          },
        },
        ground: {
          components: {
            Transform: { pos: [0, -0.04, 0] },
            ...object('ground', 'floor'),
            RigidBody: { type: RigidBodyTypeValue.static },
            Collider: { shape: ColliderShapeValue.cuboid, halfExtents: [12, 0.04, 12] },
          },
        },
        sun: {
          components: {
            DirectionalLight: {
              castShadow: true,
              direction: [-0.4, -1, -0.5],
              intensity: 3.3,
              color: [1, 0.97, 0.92],
              cascadeCount: 1,
              mapSize: 2048,
            },
          },
        },
        camera: {
          components: {
            Transform: {
              pos: eye,
              quat: Array.from(quat.fromLookAt(quat.create(), eye, [0, 1.1, 0], [0, 1, 0])),
            },
            Camera: {
              ...perspective({ fov: 0.6, aspect: 16 / 9, near: 0.1, far: 40 }),
              clearColor: [0.17, 0.21, 0.25, 1],
            },
          },
        },
      },
    };
    return ok({
      'flag-surface': flagMesh,
      'flag-cloth': bakeClothSurface(
        showcaseGuid('flag-surface'),
        flagMesh,
        flagControl.positions,
        flagControl.indices,
        { pinnedNodes: flagControl.firstColumn },
      ).unwrap(),
      'cape-surface': capeMesh,
      'cape-cloth': bakeClothSurface(
        showcaseGuid('cape-surface'),
        capeMesh,
        capeControl.positions,
        capeControl.indices,
        { pinnedNodes: capeControl.firstRow, physics: { preset: 'denim' } },
      ).unwrap(),
      'jelly-surface': jellyMesh,
      'jelly-volume': bakeFlesh(
        showcaseGuid('jelly-surface'),
        jellyMesh,
        cage.rest,
        cage.tetrahedra,
      ).unwrap(),
      body: createCapsuleGeometry(CHARACTER.radius, CHARACTER.halfHeight * 2, 8, 24).unwrap(),
      head: createSphereGeometry(0.2, 24, 16).unwrap(),
      ball: createSphereGeometry(0.25, 24, 16).unwrap(),
      pole: createCylinderGeometry(0.025, 0.025, 2.7, 16).unwrap(),
      ground: createBoxGeometry(24, 0.08, 24).unwrap(),
      skin: paint([0.72, 0.7, 0.66]),
      'cape-fabric': fabric([0.05, 0.18, 0.9]),
      'flag-fabric': fabric([0.8, 0.04, 0.04]),
      gel: paint([0.075, 0.65, 0.4], 0.24),
      'ball-paint': paint([0.9, 0.72, 0.03], 0.5),
      steel: paint([0.3, 0.33, 0.36], 0.45),
      floor: paint([0.3, 0.3, 0.29], 0.9),
      scene,
    });
  },
});
