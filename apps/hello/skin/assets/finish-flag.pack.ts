import {
  bakeClothSurface,
  createBoxGeometry,
  createCylinderGeometry,
  createMeshBuilder,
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
import { Cloth, Name, Transform } from '@forgeax/engine/scene';
import { ok, type SceneAsset } from '@forgeax/engine/types';
import { flagGuid, flagPackage } from '../src/flag-identity';

function panel(cols: number, rows: number) {
  const positions: number[] = [],
    normals: number[] = [],
    uv: number[] = [],
    tangents: number[] = [],
    indices: number[] = [],
    black: number[] = [],
    white: number[] = [];
  for (let j = 0; j <= rows; j++)
    for (let i = 0; i <= cols; i++) {
      positions.push((2 * i) / cols, j / rows, 0);
      normals.push(0, 0, 1);
      uv.push(i / cols, j / rows);
      tangents.push(1, 0, 0, 1);
      if (i < cols && j < rows) {
        const a = j * (cols + 1) + i,
          b = a + 1,
          c = a + cols + 1,
          d = c + 1;
        const faces = [a, b, d, a, d, c];
        indices.push(...faces);
        ((Math.floor((i * 8) / cols) + Math.floor((j * 4) / rows)) % 2 ? black : white).push(
          ...faces,
        );
      }
    }
  return { positions, normals, uv, tangents, indices, black, white };
}
const solid = (gray: number) =>
  Materials.standard({ baseColor: [gray, gray, gray, 1], roughness: 0.85, metallic: 0 });
const clothSheet = (gray: number) =>
  Materials.standard({
    baseColor: [gray, gray, gray, 1],
    roughness: 0.85,
    metallic: 0,
    renderState: { cullMode: 'none' },
  });
function subject(mesh: string, materials: string[], pos: number[]) {
  return {
    Transform: { pos },
    MeshFilter: { assetHandle: flagGuid(mesh) },
    MeshRenderer: { materials: materials.map(flagGuid) },
  };
}
export default definePack({
  schemaVersion: '2.0.0',
  packageId: flagPackage,
  name: 'Chequered finish flag',
  sceneComponents: [
    Name,
    Transform,
    Cloth,
    Deformable,
    RigidBody,
    Collider,
    MeshFilter,
    MeshRenderer,
    DirectionalLight,
    Camera,
  ],
  build() {
    const grid = panel(64, 32),
      control = panel(16, 8);
    const hoistPins = Array.from({ length: 9 }, (_, row) => row * 17);
    const mesh = createMeshBuilder({
      attributes: {
        position: Float32Array.from(grid.positions),
        normal: Float32Array.from(grid.normals),
        uv: Float32Array.from(grid.uv),
        tangent: Float32Array.from(grid.tangents),
      },
      indices: Uint16Array.from([...grid.black, ...grid.white]),
      materialSlots: [{ slotName: 'Black' }, { slotName: 'White' }],
      submeshes: [grid.black, grid.white].map((indices, i) => ({
        topology: 'triangle-list' as const,
        materialSlot: i,
        indexOffset: i ? grid.black.length : 0,
        indexCount: indices.length,
        vertexCount: grid.positions.length / 3,
      })),
    })
      .build()
      .unwrap();
    const eye: [number, number, number] = [2.9, 2.3, 3.6];
    const scene: SceneAsset = {
      kind: 'scene',
      entities: {
        flag: {
          components: {
            ...subject('panel', ['black', 'white'], [-1, 0.68, 0]),
            Name: { value: 'Finish flag' },
            Cloth: { asset: flagGuid('cloth') },
            Deformable: { enabled: false },
          },
        },
        pole: { components: subject('pole', ['steel'], [-1.025, 0.91, 0]) },
        ground: {
          components: {
            ...subject('ground', ['floor'], [0, -0.04, 0]),
            RigidBody: { type: RigidBodyTypeValue.static },
            Collider: {
              shape: ColliderShapeValue.cuboid,
              halfExtents: [9, 0.04, 9],
              friction: 0.5,
              restitution: 0.02,
            },
          },
        },
        sun: {
          components: {
            DirectionalLight: {
              castShadow: true,
              direction: [-0.38, -1, -0.55],
              intensity: 3.5,
              color: [1, 0.965, 0.91],
              cascadeCount: 1,
              mapSize: 2048,
            },
          },
        },
        camera: {
          components: {
            Transform: {
              pos: eye,
              quat: Array.from(quat.fromLookAt(quat.create(), eye, [0, 0.9, 0], [0, 1, 0])),
            },
            Camera: {
              ...perspective({ fov: 0.46, aspect: 16 / 9, near: 0.1, far: 30 }),
              clearColor: [0.16, 0.21, 0.25, 1],
            },
          },
        },
      },
    };
    return ok({
      panel: mesh,
      cloth: bakeClothSurface(flagGuid('panel'), mesh, control.positions, control.indices, {
        pinnedNodes: hoistPins,
        anchors: { hoist: hoistPins },
        physics: {
          stretch: { naturalFrequency: 24, dampingRatio: 0.5 },
          bend: { naturalFrequency: 7, dampingRatio: 0.45 },
          particleMass: 0.02,
          particleRadius: 0.015,
          linearDamping: 1.1,
          friction: 0.4,
          restitution: 0.02,
          selfContacts: false,
          tensionOnly: true,
        },
      }).unwrap(),
      pole: createCylinderGeometry(0.025, 0.025, 1.82, 24).unwrap(),
      ground: createBoxGeometry(18, 0.08, 18).unwrap(),
      black: clothSheet(0.018),
      white: clothSheet(0.85),
      floor: solid(0.29),
      steel: Materials.standard({
        baseColor: [0.28, 0.32, 0.35, 1],
        metallic: 0.5,
        roughness: 0.45,
      }),
      scene,
    });
  },
});
