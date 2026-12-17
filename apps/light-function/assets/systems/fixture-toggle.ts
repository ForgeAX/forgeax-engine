import type { EntityHandle, World } from '@forgeax/engine/ecs';
import { Visibility, VisibilityStateValue } from '@forgeax/engine/render';
import { FIXTURE_MOUNTS } from '../shared/scene-layout.ts';
import {
  SCENE_ENTITY_KEYS,
  fixtureAccentKey,
  fixtureRootKey,
  fixtureShellKey,
  tryResolveCourtyardEntity,
} from './scene-refs.ts';

export interface FixtureToggleHandle {
  readonly isVisible: () => boolean;
  readonly setVisible: (visible: boolean) => void;
  readonly toggleVisible: () => boolean;
}

/**
 * Controls visibility of the architectural light fixture housing shells & directional
 * pointers across all 14 local light mounts without affecting the lights themselves.
 */
export function createFixtureToggle(world: World, sceneRoot: EntityHandle): FixtureToggleHandle {
  const trackedEntities: EntityHandle[] = [];

  const rootEntity = tryResolveCourtyardEntity(world, sceneRoot, SCENE_ENTITY_KEYS.fixturesRoot);
  if (rootEntity !== undefined) {
    trackedEntities.push(rootEntity);
  }

  for (const mount of FIXTURE_MOUNTS) {
    for (const key of [
      fixtureRootKey(mount.id),
      fixtureShellKey(mount.id),
      fixtureAccentKey(mount.id),
    ]) {
      const entity = tryResolveCourtyardEntity(world, sceneRoot, key);
      if (entity !== undefined) {
        trackedEntities.push(entity);
      }
    }
  }

  let visible = true;

  const applyVisibility = () => {
    const state = visible ? VisibilityStateValue.visible : VisibilityStateValue.hidden;
    for (const entity of trackedEntities) {
      if (world.get(entity, Visibility).ok) {
        world.set(entity, Visibility, { state }).unwrap();
      } else {
        world.addComponent(entity, { component: Visibility, data: { state } }).unwrap();
      }
    }
  };

  applyVisibility();

  return {
    isVisible: () => visible,
    setVisible: (next: boolean) => {
      if (visible === next) return;
      visible = next;
      applyVisibility();
    },
    toggleVisible: () => {
      visible = !visible;
      applyVisibility();
      return visible;
    },
  };
}
