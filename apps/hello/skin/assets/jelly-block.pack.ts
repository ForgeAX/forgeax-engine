import { bakeFlesh, createBoxGeometry, createMeshBuilder } from '@forgeax/engine/geometry';
import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import { Collider, ColliderShapeValue, Deformable } from '@forgeax/engine/physics';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '@forgeax/engine/render';
import { Flesh, Transform } from '@forgeax/engine/scene';
import { ok, type SceneAsset } from '@forgeax/engine/types';
import { jellyGuid, jellyPackage } from '../src/jelly-identity';

function roundedBlock(segments: number) {
  const p: number[] = [],
    n: number[] = [],
    t: number[] = [],
    uv: number[] = [],
    indices: number[] = [];
  // Each cyclic face basis points outward. A rounded cuboid retains flat panels and curved edges.
  for (let axis = 0; axis < 3; axis++)
    for (const side of [-1, 1]) {
      const u = (axis + 1) % 3,
        v = (axis + 2) % 3,
        base = p.length / 3;
      for (let y = 0; y <= segments; y++)
        for (let x = 0; x <= segments; x++) {
          const box = [0, 0, 0];
          box[axis] = side;
          box[u] = side * ((2 * x) / segments - 1);
          box[v] = (2 * y) / segments - 1;
          const core = box.map((q) => Math.max(-0.68, Math.min(0.68, q))),
            d = box.map((q, i) => q - core[i]!);
          const len = Math.hypot(...d);
          const normal = d.map((q) => q / len);
          const tangent = normal.map((q, i) => (i === u ? side : 0) - q * normal[u]! * side);
          p.push(...core.map((q, i) => q + 0.32 * normal[i]! + (i === 1 ? 1 : 0)));
          n.push(...normal);
          t.push(...tangent.map((q) => q / Math.hypot(...tangent)), 1);
          uv.push(x / segments, y / segments);
          if (x < segments && y < segments) {
            const a = base + y * (segments + 1) + x,
              b = a + segments + 1;
            indices.push(a, a + 1, b + 1, a, b + 1, b);
          }
        }
    }
  return createMeshBuilder({
    attributes: {
      position: Float32Array.from(p),
      normal: Float32Array.from(n),
      tangent: Float32Array.from(t),
      uv: Float32Array.from(uv),
    },
    indices: Uint16Array.from(indices),
  })
    .build()
    .unwrap();
}
function volumeCage() {
  const rest: number[] = [],
    tetrahedra: number[] = [];
  for (let z = 0; z < 3; z++)
    for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) rest.push(x - 1, y, z - 1);
  for (let z = 0; z < 2; z++)
    for (let y = 0; y < 2; y++)
      for (let x = 0; x < 2; x++) {
        const a = x + 3 * y + 9 * z;
        for (const [i, j, positive] of [
          [1, 3, 1],
          [3, 9, 1],
          [9, 1, 1],
          [3, 1, 0],
          [9, 3, 0],
          [1, 9, 0],
        ] as const) {
          const b = a + i,
            c = b + j;
          tetrahedra.push(a, positive ? b : c, positive ? c : b, a + 13);
        }
      }
  return { rest, tetrahedra };
}
export default definePack({
  schemaVersion: '2.0.0',
  packageId: jellyPackage,
  name: 'Jelly block',
  sceneComponents: [
    Transform,
    Flesh,
    Deformable,
    Collider,
    MeshFilter,
    MeshRenderer,
    DirectionalLight,
    Camera,
  ],
  build() {
    const mesh = roundedBlock(24),
      cage = volumeCage(),
      eye: [number, number, number] = [3.8, 3.15, 5.1];
    const object = (key: string, material: string) => ({
      MeshFilter: { assetHandle: jellyGuid(key) },
      MeshRenderer: { materials: [jellyGuid(material)] },
    });
    const scene: SceneAsset = {
      kind: 'scene',
      entities: {
        jelly: {
          components: {
            Transform: { pos: [0, 0, 0] },
            ...object('surface', 'gel'),
            Flesh: { asset: jellyGuid('volume') },
            Deformable: { enabled: false },
          },
        },
        floor: {
          components: {
            Transform: { pos: [0, -0.06, 0] },
            ...object('floor', 'ceramic'),
            Collider: {
              shape: ColliderShapeValue.cuboid,
              halfExtents: [9, 0.06, 9],
              friction: 0.8,
              restitution: 0.05,
            },
          },
        },
        sun: {
          components: {
            DirectionalLight: {
              castShadow: true,
              direction: [-0.55, -1, -0.32],
              intensity: 3.1,
              color: [1, 0.97, 0.93],
              cascadeCount: 1,
              mapSize: 1024,
            },
          },
        },
        camera: {
          components: {
            Transform: {
              pos: eye,
              quat: Array.from(quat.fromLookAt(quat.create(), eye, [0, 0.93, 0], [0, 1, 0])),
            },
            Camera: {
              ...perspective({ fov: 0.6, aspect: 16 / 9, near: 0.1, far: 35 }),
              clearColor: [0.19, 0.24, 0.27, 1],
            },
          },
        },
      },
    };
    return ok({
      surface: mesh,
      volume: bakeFlesh(jellyGuid('surface'), mesh, cage.rest, cage.tetrahedra, {
        physics: {
          solver: 'constraints',
          cellModel: 'neohookean',
          stretch: { naturalFrequency: 6, dampingRatio: 0.45 },
          youngModulus: 180,
          poissonRatio: 0.4,
          elasticDampingRatio: 0.25,
          deformationDamping: 0.15,
          volumePreservation: true,
          volumeFactor: 1,
          particleMass: 0.12,
          particleRadius: 0.04,
          linearDamping: 0.45,
          friction: 0.85,
          restitution: 0.15,
          selfContacts: false,
        },
      }).unwrap(),
      floor: createBoxGeometry(18, 0.12, 18).unwrap(),
      gel: Materials.standard({
        baseColor: [0.075, 0.65, 0.4, 1],
        roughness: 0.24,
        metallic: 0.08,
      }),
      ceramic: Materials.standard({ baseColor: [0.45, 0.44, 0.4, 1], roughness: 0.9 }),
      scene,
    });
  },
});
