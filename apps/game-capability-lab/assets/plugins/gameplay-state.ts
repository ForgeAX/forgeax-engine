import { defineResource, defineSystemSet } from '@forgeax/engine-ecs';
import { defineSystem } from "@forgeax/engine-ecs";
import {
  FixedTime,
  FixedUpdate,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import type { Context } from '@forgeax/engine-plugin';

export const GameplayPhaseUpdate = defineSystemSet({ name: 'gameplay-phase-update' });
export const isPlaying = (world: World): boolean => world.getResource(GAMEPLAY_STATE_WITNESS_KEY).phase === 'Play';
export const GAMEPLAY_STATE_WITNESS_KEY = defineResource<GameplayStateWitness>("gameDefaultStateWitness");

export type GameplayPhase = 'Play' | 'Victory' | 'Defeat' | 'Reset';

export interface GameplayStateWitness {
  phase: GameplayPhase;
  updateTicks: number;
  fixedTicks: number;
  simulationSeconds: number;
  victoryTransitions: number;
  defeatTransitions: number;
  resetTransitions: number;
  lastErrorCode?: 'invalid-variant';
}

export interface GameplayStateHandle {
  requestVictory(): void;
  requestDefeat(): void;
  requestReset(): void;
  requestInvalid(): 'invalid-variant' | undefined;
  snapshot(): GameplayStateWitness;
}

export interface GameplayStateContext {
  context: Context;
  world: World;
  reset: () => void;
  onTerminal?: () => void;
  onPhaseChange?: (phase: GameplayPhase) => void;
}

export function installGameplayState(ctx: GameplayStateContext): GameplayStateHandle {
  const initialWitness: GameplayStateWitness = {
    phase: 'Play',
    updateTicks: 0,
    fixedTicks: 0,
    simulationSeconds: 0,
    victoryTransitions: 0,
    defeatTransitions: 0,
    resetTransitions: 0,
  };
  ctx.context.effect(() => {
    ctx.world.insertResource(GAMEPLAY_STATE_WITNESS_KEY, initialWitness);
    return () => {
      ctx.world.removeResource(GAMEPLAY_STATE_WITNESS_KEY);
    };
  }, 'game-default/state-witness');

  const witness = (): GameplayStateWitness => ctx.world.getResource(GAMEPLAY_STATE_WITNESS_KEY);
  const patchWitness = (patch: Partial<GameplayStateWitness>): void => {
    ctx.world.insertResource(GAMEPLAY_STATE_WITNESS_KEY, { ...witness(), ...patch });
  };

  let pending: GameplayPhase | undefined;
  const request = (variant: string): 'invalid-variant' | undefined => {
    switch (variant) {
      case 'Play': case 'Victory': case 'Defeat': case 'Reset':
        pending = variant;
        return;
      default:
        patchWitness({ lastErrorCode: 'invalid-variant' });
        return 'invalid-variant';
    }
  };
  ctx.onPhaseChange?.('Play');
  ctx.context.effect(() => {
    const systemToken1 = defineSystem({
      name: 'game-state-witness',
      queries: [],
      sets: [GameplayPhaseUpdate],
      before: [FixedUpdate],
      fn: () => {
        const current = witness();
        current.updateTicks++;
        const next = pending;
        pending = undefined;
        if (next === undefined || next === current.phase) return;
        current.phase = next;
        switch (next) {
          case 'Victory': current.victoryTransitions++; ctx.onTerminal?.(); break;
          case 'Defeat': current.defeatTransitions++; ctx.onTerminal?.(); break;
          case 'Reset': current.resetTransitions++; break;
        }
        ctx.onPhaseChange?.(next);
        if (next === 'Reset') {
          ctx.reset();
          pending = 'Play';
        }
      },
    });
ctx.world.addSystem(Update, systemToken1).unwrap();
    const systemToken2 = defineSystem({
      name: 'game-fixed-simulation',
      queries: [],
      runIf: isPlaying,
      fn: (world) => {
        const fixed = world.getResource(FixedTime);
        const current = witness();
        patchWitness({ fixedTicks: fixed.tick, simulationSeconds: current.simulationSeconds + fixed.delta });
      },
    });
ctx.world.addSystem(FixedUpdate, systemToken2).unwrap();
    return () => {
      ctx.world.removeSystem(FixedUpdate, systemToken2);
      ctx.world.removeSystem(Update, systemToken1);
    };
  }, 'game-default/state-systems');

  return {
    requestVictory() { request('Victory'); },
    requestDefeat() { request('Defeat'); },
    requestReset() { request('Reset'); },
    requestInvalid() {
      return request('NotARealPhase');
    },
    snapshot() { return { ...witness() }; },
  };
}
