// One authored scene for the execution-mode equivalence gate. Every execution mode runs this
// same entry; the picture must not depend on which threads simulate and render it.

import { defineSystem, Update } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  Atmosphere,
  CAMERA_EXPOSURE_MODE_MANUAL,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  perspective,
  Skylight,
  setActiveCamera,
  VolumetricFog,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { TextureAsset } from '@forgeax/engine-types';
import type { ExecutionBootstrapEntry } from '../execution/bootstrap-entry';

function checkerTexture(): TextureAsset {
  const size = 8;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const value = (x + y) % 2 === 0 ? 235 : 40;
      data.set([value, value, value, 255], (y * size + x) * 4);
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm',
    data,
    colorSpace: 'linear',
    mips: { kind: 'none' },
  };
}

const entry: ExecutionBootstrapEntry = () => ({
  plugins: [
    {
      name: 'execution-mode-equivalence-fixture',
      inject: ['assets', 'world'],
      apply({ assets, world }) {
        if (assets === undefined) throw new Error('Equivalence fixture needs the asset registry');
        const eye = [0, 3.2, 9] as const;
        const rotation = quat.fromLookAt(quat.create(), eye, [0, 0.6, 0], [0, 1, 0]);
        const camera = {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 200 }),
            antialias: 0,
            exposureMode: CAMERA_EXPOSURE_MODE_MANUAL,
            exposure: 0.25,
            clearColor: [0.08, 0.12, 0.2, 1],
          },
        };
        // The authored camera faces away from the scene. A few updates in, a second camera is
        // spawned and named active, borrowing the first camera's view: the picture is its view.
        const away = world
          .spawn({ component: Transform, data: { pos: eye, quat: [0, 1, 0, 0] } }, camera)
          .unwrap();
        let updates = 0;
        world
          .addSystem(
            Update,
            defineSystem({
              name: 'equivalence-activate-viewpoint',
              queries: [],
              fn() {
                if (++updates !== 5) return;
                const viewpoint = world
                  .spawn(
                    {
                      component: Transform,
                      data: {
                        pos: eye,
                        quat: [rotation[0], rotation[1], rotation[2], rotation[3]],
                      },
                    },
                    camera,
                  )
                  .unwrap();
                setActiveCamera(world, viewpoint, away);
              },
            }),
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: [-0.45, -1, -0.35],
              color: [1, 0.95, 0.87],
              intensity: 3,
              castShadow: true,
              shadowDistance: 30,
            },
          })
          .unwrap();
        world.spawn({ component: Skylight, data: {} }).unwrap();
        world.spawn({ component: Atmosphere, data: {} }).unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [2.2, 1.2, 1.5] } },
            { component: PointLight, data: { color: [1, 0.45, 0.15], intensity: 12 } },
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 1, 0] } },
            { component: VolumetricFog, data: { extinction: [0.04, 0.04, 0.04] } },
          )
          .unwrap();
        const ground = assets.create(createBoxGeometry(24, 0.2, 24).unwrap()).unwrap();
        const groundMaterial = assets
          .create(
            Materials.standard({
              baseColor: [1, 1, 1, 1],
              baseColorTexture: assets.create(checkerTexture()).unwrap(),
              metallic: 0,
              roughness: 0.8,
            }),
          )
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, -0.1, 0] } },
            { component: MeshFilter, data: { assetHandle: ground } },
            { component: MeshRenderer, data: { materials: [groundMaterial] } },
          )
          .unwrap();
        const block = assets.create(createBoxGeometry(1.4, 2, 1.4).unwrap()).unwrap();
        const blockMaterial = assets
          .create(Materials.standard({ baseColor: [0.85, 0.12, 0.08, 1], roughness: 0.5 }))
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 1, 0] } },
            { component: MeshFilter, data: { assetHandle: block } },
            { component: MeshRenderer, data: { materials: [blockMaterial] } },
          )
          .unwrap();
      },
    },
  ],
});
export default entry;
