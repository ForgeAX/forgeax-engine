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
import { eyeStudyGuid } from './surface-standard-evidence-identity';

export async function prepareEyeStudy(
  app: App,
  assets: AssetRegistry,
  sample: string,
  lighting: string,
) {
  async function loadMaterial(name: string) {
    return (await assets.load(eyeStudyGuid(`material/${name}`), 'material')).unwrap();
  }

  async function spawnPart(part: 'eye' | 'lids', materialName: string) {
    const mesh = await assets.load(eyeStudyGuid(`mesh/${part}`), 'mesh');
    if (!mesh.ok)
      throw new Error(
        'Prepare U2Eyes with python3 apps/preview/research-eye/prepare.py and restart the preview.',
      );
    const material = await loadMaterial(materialName);
    return app.world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh.value } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
  }

  const eye = await spawnPart('eye', sample);
  await spawnPart('lids', 'lids');
  const view = new URLSearchParams(location.search).get('angle');
  const angle = view === 'front' ? 0 : view === 'oblique' ? 0.55 : 0.91;
  const grazing = lighting === 'grazing';
  const distance = 4;
  app.world
    .spawn(
      {
        component: Transform,
        data: {
          pos: [Math.sin(angle) * distance, 0, 1.0 + Math.cos(angle) * distance],
          quat: [0, Math.sin(angle / 2), 0, Math.cos(angle / 2)],
        },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: 0.42, aspect: innerWidth / innerHeight, near: 0.05, far: 20 }),
          clearColor: [0.038, 0.031, 0.029, 1],
        },
      },
    )
    .unwrap();
  app.world
    .spawn({
      component: Skylight,
      data: {
        color: grazing ? [0.38186, 0.37868, 0.37549] : [0.68186, 0.67868, 0.67549],
        intensity: 1,
      },
    })
    .unwrap();
  app.world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: grazing
          ? [-0.963, -0.12, -0.24]
          : lighting === 'front'
            ? [-0.12, -0.18, -0.976]
            : [0.72, -0.32, -0.615],
        color: [1, 1, 1],
        intensity: grazing ? 3.2 : 2.3,
        castShadow: false,
      },
    })
    .unwrap();
  const credit = document.createElement('a');
  credit.href = 'https://github.com/benoit-bossavit/U2Eyes';
  credit.textContent = 'U2Eyes · Porta et al. · ICCV Workshops 2019 · CC BY-NC-SA 4.0';
  credit.style.cssText =
    'position:fixed;top:12px;left:12px;background:#211c1c;color:white;padding:5px;font:13px system-ui';
  document.body.append(credit);
  return async (name: string) => {
    const material = await loadMaterial(name);
    app.world.set(eye, MeshRenderer, { materials: [material] }).unwrap();
  };
}
