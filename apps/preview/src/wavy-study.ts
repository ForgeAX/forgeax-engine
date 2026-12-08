import type { App } from '@forgeax/engine-app';
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { hairStudyGuid } from './surface-standard-evidence-identity';

export async function prepareWavyStudy(
  app: App,
  assets: AssetRegistry,
  sample: string,
  light: string,
) {
  const rear = new URLSearchParams(location.search).get('portrait') === 'rear';
  for (const name of ['head', 'eyes', 'lashes', 'hair']) {
    const mesh = await assets.load(hairStudyGuid(`mesh/${name}`), 'mesh');
    if (!mesh.ok) {
      if (mesh.error.code !== 'asset-not-found') throw mesh.error;
      const message =
        'Prepare the research model with python3 apps/preview/research-hair/prepare.py and restart the preview.';
      const alert = document.createElement('p');
      alert.setAttribute('role', 'alert');
      alert.textContent = message;
      document.body.append(alert);
      throw new Error(message);
    }
    const material = (
      await assets.load(hairStudyGuid(`material/${name === 'hair' ? sample : name}`), 'material')
    ).unwrap();
    app.world
      .spawn(
        {
          component: Transform,
          data: { scale: [0.02, 0.02, 0.02], quat: [0, rear ? 1 : 0, 0, rear ? 0 : 1] },
        },
        { component: MeshFilter, data: { assetHandle: mesh.value } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
  }
  app.world
    .spawn(
      { component: Transform, data: { pos: [0, 0.24, 3.95] } },
      {
        component: Camera,
        data: {
          ...perspective({ fov: 0.7, aspect: innerWidth / innerHeight, near: 0.1, far: 20 }),
          clearColor: [0.028, 0.037, 0.053, 1],
        },
      },
    )
    .unwrap();
  app.world
    .spawn({
      component: Skylight,
      data: { intensity: 0.38, ambientIrradiance: [0.21, 0.19, 0.17] },
    })
    .unwrap();
  const lamps: [number, number, number, number][] =
    light === 'back'
      ? [
          [-0.62, -0.28, 0.73, 0.85],
          [0.14, -0.3, -0.94, 0.75],
        ]
      : light === 'front'
        ? [
            [-0.16, -0.38, -0.91, 1.4],
            [0.65, -0.25, 0.72, 0.35],
          ]
        : [
            [-0.65, -0.4, -0.65, 1.15],
            [0.72, -0.25, 0.65, 0.32],
          ];
  for (const [index, [x, y, z, intensity]] of lamps.entries()) {
    app.world
      .spawn({
        component: DirectionalLight,
        data: {
          color: [1, 1, 1],
          direction: [x, y, z],
          intensity,
          castShadow: index === 0,
          mapSize: 2048,
          cascadeCount: 1,
          shadowDistance: 7,
        },
      })
      .unwrap();
  }
  const credit = document.createElement('a');
  credit.href = 'https://www.cemyuksel.com/research/hairmodels/';
  credit.textContent = 'wWavy · Cem Yuksel   /   Head · Murat Afshar';
  credit.style.cssText = 'position:fixed;top:12px;left:12px;color:#ddd;font:13px system-ui';
  document.body.append(credit);
}
