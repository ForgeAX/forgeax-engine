import type { Component, World } from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin/core';
import {
  WaterBodyInstance,
  WaterContactProbeSet,
  WaterExclusionVolume,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  WaterPontoonSet,
  WaterShallowCollider,
  WaterTerrainProvider,
  WaterZoneInstance,
} from './components/water';
import { registerCoreSceneComponents, registerMobilityStaticMoved } from './hierarchy-plugin';
import { registerPropagateTransforms } from './systems/propagate-transforms';

export const WATER_SCENE_COMPONENTS: readonly Component[] = [
  WaterBodyInstance,
  WaterZoneInstance,
  WaterTerrainProvider,
  WaterExclusionVolume,
  WaterPontoonSet,
  WaterFluidSimulation,
  WaterFluidImpulseStream,
  WaterContactProbeSet,
  WaterShallowCollider,
];

export function registerWaterSceneComponents(world: World): () => void {
  const leases = WATER_SCENE_COMPONENTS.map((component) =>
    world.components.register(component).unwrap(),
  );
  return () => {
    for (let index = leases.length - 1; index >= 0; index -= 1) leases[index]?.dispose();
  };
}

export interface ScenePluginOptions {
  /** Register water-domain component schemas alongside core scene components. Defaults to true. */
  readonly water?: boolean;
}

export function scenePlugin(options: ScenePluginOptions = {}): Plugin {
  const includeWater = options.water ?? true;
  return {
    name: 'scene',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => registerCoreSceneComponents(ctx.world), 'scene/components');
      if (includeWater) {
        ctx.effect(() => registerWaterSceneComponents(ctx.world), 'scene/water-components');
      }
      ctx.effect(() => registerPropagateTransforms(ctx.world), 'scene/propagate-transforms');
      ctx.effect(() => registerMobilityStaticMoved(ctx.world), 'scene/mobility-static-moved');
    },
  };
}
