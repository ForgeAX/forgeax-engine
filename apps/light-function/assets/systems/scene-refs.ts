import type { EntityHandle, World } from '@forgeax/engine/ecs';
import { sceneEntity, worldResolveSceneEntity } from '@forgeax/engine/scene';
import { SCENE_KEYS } from '../shared/asset-refs.ts';
import type { FixtureId } from '../shared/scene-layout.ts';

export const SCENE_ENTITY_KEYS = Object.freeze({
  camera: 'camera',
  envFog: 'env/height-fog',
  gyroOuterRing: 'zone-b/gyro-outer-ring',
  gyroInnerRing: 'zone-b/gyro-inner-ring',
  gyroCoreHub: 'zone-b/gyro-core-hub',
  fixturesRoot: 'fixtures/root',
  lightLD1: 'light/L_D1',
  lightLA1: 'light/L_A1',
  lightLA2: 'light/L_A2',
  lightLA3: 'light/L_A3',
  lightLB1: 'light/L_B1',
  lightLC1: 'light/L_C1',
  lightLC2: 'light/L_C2',
  lightLC3: 'light/L_C3',
  lightLE1: 'light/L_E1',
  lightLE2: 'light/L_E2',
  lightLE3: 'light/L_E3',
  lightLE4: 'light/L_E4',
  lightLE5: 'light/L_E5',
  lightLE6: 'light/L_E6',
  lightLE7: 'light/L_E7',
} as const);

export function fixtureRootKey(id: FixtureId): string {
  return `fixtures/${id}`;
}

export function fixtureShellKey(id: FixtureId): string {
  return `fixtures/${id}/shell`;
}

export function fixtureAccentKey(id: FixtureId): string {
  return `fixtures/${id}/accent`;
}

export function resolveCourtyardEntity(
  world: World,
  sceneRoot: EntityHandle,
  entityKey: string,
): EntityHandle {
  const resolved = worldResolveSceneEntity(
    world,
    sceneRoot,
    sceneEntity(SCENE_KEYS.courtyard, entityKey),
  );
  if (!resolved.ok) {
    throw resolved.error;
  }
  return resolved.value;
}

export function tryResolveCourtyardEntity(
  world: World,
  sceneRoot: EntityHandle,
  entityKey: string,
): EntityHandle | undefined {
  const resolved = worldResolveSceneEntity(
    world,
    sceneRoot,
    sceneEntity(SCENE_KEYS.courtyard, entityKey),
  );
  return resolved.ok ? resolved.value : undefined;
}
