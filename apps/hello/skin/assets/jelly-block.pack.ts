import { bakeFlesh, createBoxGeometry } from '@forgeax/engine/geometry';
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
import { roundedBlock, volumeCage } from '../src/deformable-shapes';
import { jellyGuid, jellyPackage } from '../src/jelly-identity';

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
