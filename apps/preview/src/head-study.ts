import type { App } from '@forgeax/engine-app';
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { headStudyGuid } from './surface-standard-evidence-identity';

function configureHeadRendering(app: App, query: URLSearchParams, sample: string) {
  const { gbufferFormat: _old, ...profile } = app.renderer.inspect().profile;
  const forward = query.get('path') === 'forward';
  if (forward && sample === 'head-profile')
    throw new Error('Subsurface Profile requires Deferred.');
  document.body.dataset.renderPath = forward ? 'forward' : 'deferred';
  const configured = app.renderer.setProfile({
    ...profile,
    renderPath: forward ? 'forward' : 'deferred',
    ...(forward || query.get('gbuffer') === 'full' ? {} : { gbufferFormat: 'default' as const }),
    subsurfaceQuality: query.get('quality') === 'low' ? 'low' : 'high',
  });
  if (!configured.ok) throw configured.error;
}

export async function prepareScannedHead(
  app: App,
  assets: AssetRegistry,
  sample: string,
  lighting: string,
) {
  const loaded = await assets.load(headStudyGuid('mesh/head'), 'mesh');
  if (!loaded.ok) {
    if (loaded.error.code !== 'asset-not-found') throw loaded.error;
    throw new Error(
      `Scan mesh: ${loaded.error.code}. Initialize forgeax-engine-assets with git submodule update --init forgeax-engine-assets and restart the preview.`,
    );
  }
  const mesh = assets.read(loaded.value).unwrap();
  const material = (
    await assets.load(headStudyGuid(`material/studio-${sample}`), 'material')
  ).unwrap();
  const q = new URLSearchParams(location.search);
  configureHeadRendering(app, q, sample);
  const yaw = Number(q.get('yaw') ?? -0.22);
  const head = app.world
    .spawn(
      {
        component: Transform,
        data: {
          scale: [0.0302, 0.0302, 0.0302],
          quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
        },
      },
      { component: MeshFilter, data: { assetHandle: loaded.value } },
      { component: MeshRenderer, data: { materials: [material] } },
    )
    .unwrap();
  app.world
    .spawn({
      component: Skylight,
      data: { color: [1, 1, 1], intensity: 0.2, ambientIrradiance: [0.2, 0.2, 0.2] },
    })
    .unwrap();
  const shadowStudy = lighting === 'shadow-band';
  if (shadowStudy && q.get('blocker') !== 'off') {
    // The narrow flag stays outside the portrait and projects a band across the forehead.
    const flag = assets.create(createBoxGeometry(0.002, 0.004, 0.23).unwrap()).unwrap();
    const flagMaterial = (
      await assets.load(headStudyGuid('material/studio-head-off'), 'material')
    ).unwrap();
    app.world
      .spawn(
        { component: Transform, data: { pos: [-0.115, 0.102, 0.2] } },
        { component: MeshFilter, data: { assetHandle: flag } },
        { component: MeshRenderer, data: { materials: [flagMaterial] } },
      )
      .unwrap();
  }
  app.world
    .spawn({
      component: DirectionalLight,
      data: {
        color: [1, 1, 1],
        direction: shadowStudy
          ? [0.64, -0.24, -0.73]
          : lighting === 'rim'
            ? [0.96, -0.12, 0.25]
            : [0.97, -0.15, -0.2],
        intensity: 2.2,
        castShadow: shadowStudy,
        ...(shadowStudy ? { mapSize: 2048, cascadeCount: 1, shadowDistance: 0.45 } : {}),
      },
    })
    .unwrap();
  const portrait = q.get('distance') === 'portrait';
  const z = portrait ? 0.27 : q.get('distance') === 'far' ? 0.72 : 0.4;
  app.world
    .spawn(
      { component: Transform, data: { pos: [0, portrait ? 0.042 : 0.01, z] } },
      {
        component: Camera,
        data: {
          ...perspective({ fov: 0.72, aspect: innerWidth / innerHeight, near: 0.015, far: 4 }),
          clearColor: [0.028, 0.034, 0.043, 1],
        },
      },
    )
    .unwrap();
  const moving = q.get('motion') === '1';
  document.body.dataset.headTriangles = String((mesh.indices?.length ?? 0) / 3);
  const advance = moving
    ? (frame: number) => {
        const angle = yaw + 0.25 * Math.sin(frame * 0.07);
        app.world
          .set(head, Transform, { quat: [0, Math.sin(angle / 2), 0, Math.cos(angle / 2)] })
          .unwrap();
      }
    : undefined;
  return {
    advance,
    async select(name: string) {
      const next = (
        await assets.load(headStudyGuid(`material/studio-${name}`), 'material')
      ).unwrap();
      app.world.set(head, MeshRenderer, { materials: [next] }).unwrap();
    },
  };
}
