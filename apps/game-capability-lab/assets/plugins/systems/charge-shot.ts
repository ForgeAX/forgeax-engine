import { GameProjectileSimulationOrder, GameChargeShotOrder } from "../../../src/system-order";
import { defineSystem } from "@forgeax/engine-ecs";
import { FixedTime, FixedUpdate, type EntityHandle, type World } from '@forgeax/engine-ecs';
import type { InputSnapshot } from '@forgeax/engine-input';
import type { HudHandle } from '../hud';
import { ChargeShot } from '../components/gameplay';
import { isPlaying } from '../gameplay-state';
import { isGameActionJustPressed, isGameActionJustReleased, isGameActionPressed } from '../resources/input';

const MAX_CHARGE_SECONDS = 0.9;
const MAX_POWER = 2.5;

export type ChargeShotSystemContext = {
  readonly world: World;
  readonly root: EntityHandle;
  readonly readInput: () => InputSnapshot;
  readonly hud: HudHandle;
};

function powerFor(seconds: number): number {
  return 1 + Math.min(1, seconds / MAX_CHARGE_SECONDS) * (MAX_POWER - 1);
}

/** Turns a held InputSnapshot action into ECS charge intent. */
export function installChargeShotSystem(ctx: ChargeShotSystemContext): void {
  const systemToken1 = defineSystem({ sets: [GameChargeShotOrder],
    name: 'game-charge-shot',
    runIf: isPlaying,
    before: [GameProjectileSimulationOrder],
    queries: [],
    fn: () => {
      const state = ctx.world.get(ctx.root, ChargeShot);
      if (!state.ok) return;
      const snap = ctx.readInput();
      const dt = ctx.world.getResource(FixedTime).delta;

      if (isGameActionJustPressed(snap, 'charge')) {
        ctx.world.set(ctx.root, ChargeShot, { active: 1, release: 0, elapsed: 0, power: 1 });
        ctx.hud.setChargeStatus('Charging · 0% · release to fire', 'charging', 0);
        return;
      }

      if (state.value.active !== 0) {
        const held = isGameActionPressed(snap, 'charge');
        const elapsed = Math.min(MAX_CHARGE_SECONDS, state.value.elapsed + (held ? dt : 0));
        const power = powerFor(elapsed);
        const progress = elapsed / MAX_CHARGE_SECONDS;
        if (held && !isGameActionJustReleased(snap, 'charge')) {
          ctx.world.set(ctx.root, ChargeShot, { elapsed, power });
          ctx.hud.setChargeStatus(`Charging · ${Math.round(progress * 100)}% · release to fire`, 'charging', progress);
          return;
        }
        ctx.world.set(ctx.root, ChargeShot, { active: 0, release: 1, elapsed, power });
        ctx.hud.setChargeStatus(`Charged shot released · impact x${power.toFixed(1)}`, 'released', progress);
        return;
      }

      if (state.value.release === 0) ctx.hud.setChargeStatus('Hold C to charge · release to fire', 'ready', 0);
    },
  });
ctx.world.addSystem(FixedUpdate, systemToken1).unwrap();
}
