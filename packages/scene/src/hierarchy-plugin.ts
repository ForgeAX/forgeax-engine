import {
  type Component,
  defineSystem,
  type EntityHandle,
  type Query,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin/core';
import { ChildOf, Children } from './components/children';
import { Cloth, Flesh } from './components/deformation';
import { Mobility, MobilityKindValue } from './components/mobility';
import { MorphWeights, Name } from './components/name';
import { GlobalTransform, Transform } from './components/transform';
import { emitMobilityDiagnostic } from './mobility-diagnostics';
import { TransformInterpolation } from './presentation';
import { registerPropagateTransforms } from './systems/propagate-transforms';

const STATIC_MOVED_QUERIES = new WeakMap<
  World,
  { readonly declared: Query; readonly moved: Query }
>();

function detectMobilityStaticMoved(world: World): void {
  let queries = STATIC_MOVED_QUERIES.get(world);
  if (queries === undefined) {
    queries = {
      declared: world.query({ with: [Transform], added: [Mobility] }).unwrap(),
      moved: world.query({ read: [Mobility], with: [Transform], changed: [Transform] }).unwrap(),
    };
    STATIC_MOVED_QUERIES.set(world, queries);
  }
  const placed = new Set<number>();
  for (const span of queries.declared.spans().unwrap()) {
    for (let row = 0; row < span.length; row += 1) placed.add(span.entities[row] as number);
  }
  const violations: EntityHandle[] = [];
  for (const span of queries.moved.spans().unwrap()) {
    const kinds = span.get(Mobility).kind;
    for (let row = 0; row < span.length; row += 1) {
      if (kinds[row] !== MobilityKindValue.static) continue;
      const entity = span.entities[row] as number;
      if (!placed.has(entity)) violations.push(entity as EntityHandle);
    }
  }
  for (const entity of violations)
    emitMobilityDiagnostic(world, entity, { code: 'mobility-static-moved' });
}

export function registerMobilityStaticMoved(world: World): () => void {
  const systemToken = defineSystem({
    name: 'mobilityStaticMoved',
    queries: [],
    fn: detectMobilityStaticMoved,
  });
  world.addSystem(Update, systemToken).unwrap();
  return () => {
    world.removeSystem(Update, systemToken);
    STATIC_MOVED_QUERIES.delete(world);
  };
}

export const CORE_SCENE_COMPONENTS: readonly Component[] = [
  ChildOf,
  Children,
  Cloth,
  Flesh,
  Mobility,
  MorphWeights,
  Name,
  Transform,
  GlobalTransform,
  TransformInterpolation,
];

export function registerCoreSceneComponents(world: World): () => void {
  const leases = CORE_SCENE_COMPONENTS.map((component) =>
    world.components.register(component).unwrap(),
  );
  return () => {
    for (let index = leases.length - 1; index >= 0; index -= 1) leases[index]?.dispose();
  };
}

/**
 * Core scene hierarchy and transform propagation plugin without water-domain component registration.
 */
export function sceneHierarchyPlugin(): Plugin {
  return {
    name: 'scene-hierarchy',
    inject: ['world'],
    apply(ctx) {
      ctx.effect(() => registerCoreSceneComponents(ctx.world), 'scene/components');
      ctx.effect(() => registerPropagateTransforms(ctx.world), 'scene/propagate-transforms');
      ctx.effect(() => registerMobilityStaticMoved(ctx.world), 'scene/mobility-static-moved');
    },
  };
}
