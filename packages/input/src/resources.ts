import { defineResource, type World } from '@forgeax/engine-ecs';
import type { ActionConfig } from './action-state';
import type { GamepadFeedback } from './gamepad-feedback';
import type { InputBackend, InputSnapshot } from './input-snapshot';

export const INPUT_SNAPSHOT_RESOURCE_KEY = defineResource<InputSnapshot>('InputSnapshot');

export const INPUT_MAP_KEY = defineResource<readonly ActionConfig[]>('InputMap');

/**
 * Declare this World's actions and return the release. A later config for the
 * same action name replaces the earlier one; an empty name is skipped. The frame-start scan reads the map
 * each frame, so actions answer from the next sample on.
 */
export function installInputMap(world: World, map: readonly ActionConfig[]): () => void {
  const actions = new Map<string, ActionConfig>();
  for (const config of map) if (config.action.length > 0) actions.set(config.action, config);
  const installed = Object.freeze([...actions.values()]);
  world.insertResource(INPUT_MAP_KEY, installed);
  return () => {
    if (world.hasResource(INPUT_MAP_KEY) && world.getResource(INPUT_MAP_KEY) === installed)
      world.removeResource(INPUT_MAP_KEY);
  };
}

export const INPUT_BACKEND_KEY = defineResource<InputBackend>('InputBackend');

export const GAMEPAD_FEEDBACK_KEY = defineResource<GamepadFeedback>('GamepadFeedback');
