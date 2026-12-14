// A single verdict chooses Win before Lose and requests the next game phase.

import type { EntityHandle, System, World } from '@forgeax/engine-ecs';
import { defineSystem } from '@forgeax/engine-ecs';
import { CollidingEntities } from '@forgeax/engine-physics';
import { Portal, PortalState } from '../components';
import { GameState } from '../game-phase';
import { GAME_PROGRESS_KEY } from '../resources';
import { GuardianHitOrder, PortalActivateOrder } from '../system-order';

export interface ArbiterInput {
  readonly health: number;
  readonly score: number;
  readonly total: number;
  /** True when the player is overlapping a Portal whose PortalState is active. */
  readonly playerOnActivePortal: boolean;
}

/**
 * Pure single-verdict decision. Returns 'Win', 'Lose', or null (run ongoing).
 *
 * Win > Lose: the objective-complete branch (all Cores collected AND on the
 * active Portal) is evaluated first, so completing the objective the same frame
 * health reaches 0 is a Win. Otherwise health <= 0 is a Lose. Exactly one verdict
 * (or none) is returned, giving the run one pending outcome.
 */
export function arbitrate(input: ArbiterInput): 'Win' | 'Lose' | null {
  const objectiveComplete = input.score >= input.total && input.playerOnActivePortal;
  if (objectiveComplete) return 'Win';
  if (input.health <= 0) return 'Lose';
  return null;
}

/**
 * Build the win-lose-arbiter system bound to the player parent + the Portal
 * entity. Factory form mirrors the other gameplay systems
 * (captured handles unreachable from the descriptor fn).
 *
 * Guarded for the early-frame window: a missing GameProgress resource no-ops. The
 * Portal handle going stale (mid-transition despawn) reads playerOnActivePortal
 * as false, so a Lose can still fire while a Win cannot mis-trigger on a dead
 * Portal.
 */
export function createArbiterSystem(
  player: EntityHandle,
  portal: EntityHandle,
): System<readonly []> {
  return defineSystem({
    name: 'win-lose-arbiter',
    after: [PortalActivateOrder, GuardianHitOrder],
    queries: [],
    fn: (world: World) => {
      if (!world.hasResource(GAME_PROGRESS_KEY)) return;
      const progress = world.getResource(GAME_PROGRESS_KEY);

      const verdict = arbitrate({
        health: progress.health,
        score: progress.score,
        total: progress.total,
        playerOnActivePortal: playerOnActivePortal(world, player, portal),
      });
      if (verdict === null) return;

      world.getResource(GameState).pending = verdict;
    },
  });
}

// True when the Portal is active AND the player parent's CollidingEntities lists
// it. A stale/despawned Portal reads false.
function playerOnActivePortal(world: World, player: EntityHandle, portal: EntityHandle): boolean {
  const stateRes = world.get(portal, PortalState);
  if (!stateRes.ok || stateRes.value.active !== true) return false;
  const colliding = world.get(player, CollidingEntities);
  if (!colliding.ok) return false;
  const entities = colliding.value.entities;
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    if (e !== undefined && world.get(e as EntityHandle, Portal).ok) return true;
  }
  return false;
}
