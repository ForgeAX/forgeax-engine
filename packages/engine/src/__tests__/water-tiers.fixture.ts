// One rippling water body for the execution tiers, authored from a cooked pack: the same plugin
// runs on the Host and as an Engine Worker bootstrap, so a test can ask each tier whether the
// fluid simulation ran.

import { quat } from '@forgeax/engine-math';
import type { Plugin } from '@forgeax/engine-plugin';
import { Camera, DirectionalLight, perspective } from '@forgeax/engine-render';
import {
  Transform,
  WaterBodyInstance,
  WaterFluidSimulation,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import { WATER_SYSTEM_RESOURCE, type WaterSystem } from '@forgeax/engine-water';
import { waterTiersGuid } from './water-tiers.identity';

export const waterTiersPlugin: Plugin = {
  name: 'water-tiers-fixture',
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
    const eye: [number, number, number] = [0, 9, 9];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
            clearColor: new Float32Array([0.5, 0.6, 0.8, 1]),
          },
        },
      )
      .unwrap();
    // Authored the way a game does it: catalog assets on scene components. The Water Scene
    // plugin resolves them and reconciles the fluid simulation in whichever World runs it.
    void Promise.all([
      assets.load(waterTiersGuid('zone'), 'water-zone'),
      assets.load(waterTiersGuid('body'), 'water-body'),
      assets.load(waterTiersGuid('fluid/ripple'), 'water-simulation-recipe'),
    ]).then(([zone, bodyAsset, recipe]) => {
      const origin = () => ({ component: Transform, data: { pos: new Float32Array([0, 0, 0]) } });
      world
        .spawn(origin(), { component: WaterZoneInstance, data: { zone: zone.unwrap() } })
        .unwrap();
      const body = world
        .spawn(origin(), { component: WaterBodyInstance, data: { body: bodyAsset.unwrap() } })
        .unwrap();
      const simulation = world
        .spawn(origin(), {
          component: WaterFluidSimulation,
          data: {
            recipe: recipe.unwrap(),
            body,
            waveFoamCenterM: new Float32Array([0, 0, 0]),
          },
        })
        .unwrap();
      // Gameplay asks for a restart every two seconds; the timer ends with the World.
      let resetRevision = 0;
      const timer = setInterval(() => {
        let written = false;
        try {
          written = world.set(simulation, WaterFluidSimulation, {
            resetRevision: ++resetRevision,
          }).ok;
        } catch {
          written = false;
        }
        if (!written) clearInterval(timer);
      }, 2000);
      // Gameplay drops something into the water twice a second, on its own World.
      const drops = setInterval(() => {
        try {
          if (!world.hasResource(WATER_SYSTEM_RESOURCE)) return;
          world
            .getResource<WaterSystem>(WATER_SYSTEM_RESOURCE)
            .fluid.enqueueImpulse(`scene-entity:${simulation}`, {
              kind: 'direct',
              positionM: [0, 0, 0],
              radiusM: 0.5,
              heightDeltaM: 0.05,
              lifetimeSeconds: 0,
              foamStrength: 0,
            });
        } catch {
          clearInterval(drops);
        }
      }, 500);
    });
  },
};
