// One uniform cloud layer over an atmosphere for the execution tiers: the same plugin runs on
// the Host and as an Engine Worker bootstrap, so a test can ask each tier whether the layer
// rendered.

import { quat } from '@forgeax/engine-math';
import type { Plugin } from '@forgeax/engine-plugin';
import {
  Atmosphere,
  Camera,
  DirectionalLight,
  perspective,
  VolumetricCloudLayer,
} from '@forgeax/engine-render';
import {
  cloudMaterialDecoder,
  cloudMaterialKind,
  createCloudCookers,
} from '@forgeax/engine-render/authoring';
import { Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';

export const cloudTiersPlugin: Plugin = {
  name: 'cloud-tiers-fixture',
  inject: ['world', 'assets'],
  apply(ctx) {
    const world = ctx.world;
    const assets = ctx.assets;
    if (assets === undefined) throw Error('Missing runtime asset owner');
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([-0.3, -0.85, -0.4]),
          color: new Float32Array([1, 0.98, 0.92]),
          intensity: 2.5,
        },
      })
      .unwrap();
    const eye: [number, number, number] = [0, 2, 0];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, [0, 6, -10], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100_000 }),
        },
      )
      .unwrap();
    const atmosphere = world.spawn({ component: Atmosphere, data: {} as never }).unwrap();
    // A uniform medium needs no shader compile; its cook runs in whichever thread owns the World.
    const refuseCompile = async (): Promise<never> => {
      throw new Error('A uniform cloud material does not compile shaders');
    };
    const [cooker] = createCloudCookers({
      loadSource: refuseCompile,
      compilerIdentity: refuseCompile,
      compile: refuseCompile,
    });
    if (cooker === undefined) throw Error('Missing cloud material cooker');
    void (async () => {
      const draft = await cooker.cook({
        guid: '019a50a5-0000-7000-8000-000000000724',
        sourcePath: 'cloud-tiers.pack.ts',
        source: {
          version: 1,
          model: {
            kind: 'uniform',
            sample: {
              extinctionPerMeter: 0.00012,
              albedo: [1, 1, 1],
              emissivePerMeter: [0, 0, 0],
              materialAO: 1,
            },
          },
          parameters: {},
        },
      });
      const material = (
        await cloudMaterialDecoder.decoder.decode({
          envelope: {
            guid: draft.guid,
            kind: draft.payload.kind,
            payload: draft.payload,
            refs: draft.refs,
            artifacts: {},
          },
          artifacts: { read: async () => ok(new Uint8Array()) },
          signal: new AbortController().signal,
        })
      ).unwrap();
      assets.installDecoder(cloudMaterialKind, cloudMaterialDecoder.decoder);
      world
        .addComponent(atmosphere, {
          component: VolumetricCloudLayer,
          data: {
            material: assets.create(cloudMaterialKind, material).unwrap(),
            bottomMeters: 1200,
            thicknessMeters: 800,
          },
        })
        .unwrap();
    })();
  },
};
