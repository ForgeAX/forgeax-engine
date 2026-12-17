import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { EntityHandle, System, World } from '@forgeax/engine-ecs';
import { defineSystem } from '@forgeax/engine-ecs';
import { MeshRenderer } from '@forgeax/engine-render';
import { PortalState } from '../components';
import { allCollected, GAME_PROGRESS_KEY, type GameProgress } from '../resources';
import { activePortalMaterial } from '../spawn/spawn-portal';
import { CoreCollectOrder, PortalActivateOrder } from '../system-order';

/** Activate the Portal iff every Core is collected (the win gate). */
export function shouldActivatePortal(progress: GameProgress): boolean {
  return allCollected(progress);
}

/** Win iff the Portal is active AND the player has arrived at it. */
export function shouldWin(portalActive: boolean, playerOnPortal: boolean): boolean {
  return portalActive && playerOnPortal;
}

export function createPortalSystem(portal: EntityHandle): System<readonly []> {
  return defineSystem({
    sets: [PortalActivateOrder],
    name: 'portal-activate',
    after: [CoreCollectOrder],
    queries: [],
    fn: (world: World) => {
      if (!world.hasResource(GAME_PROGRESS_KEY)) return;
      const stateRes = world.get(portal, PortalState);
      if (!stateRes.ok) return; // Portal despawned (e.g. mid-transition).

      const active = stateRes.value.active === true;

      if (!active) {
        const progress = world.getResource(GAME_PROGRESS_KEY);
        if (shouldActivatePortal(progress)) {
          activatePortal(world, portal);
        }
      }
    },
  });
}

// Flip PortalState.active and swap to the bright active material.
function activatePortal(world: World, portal: EntityHandle): void {
  const sceneAssets = world.assets;
  if (!(sceneAssets instanceof AssetRegistry))
    throw new Error('Scene requires its runtime asset owner');

  world.set(portal, PortalState, { active: true });
  const renderer = world.get(portal, MeshRenderer);
  if (!renderer.ok) return;
  const activeMat = sceneAssets.create(activePortalMaterial()).unwrap();
  world.set(portal, MeshRenderer, { materials: [activeMat] });
}
