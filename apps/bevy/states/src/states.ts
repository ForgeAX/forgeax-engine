import { defineResource, defineSystem, Time, Update, type World } from '@forgeax/engine-ecs';

type Phase = 'menu' | 'in-game';
const AppState = defineResource<{ current: Phase }>('BevyStatesPhase');
export interface StatesResult {
  enterCalls: string[];
  exitCalls: string[];
  currentState: string;
}
export function buildStatesWorld(world: World): { getState: () => StatesResult } {
  const phase = { current: 'menu' } as { current: Phase };
  world.insertResource(AppState, phase);
  const enterCalls: string[] = [];
  const exitCalls: string[] = [];
  let elapsed = 0;
  const transition = defineSystem({
    name: 'state-transition', queries: [],
    fn(world) {
      elapsed += world.getResource(Time).delta;
      if (elapsed <= 0.5 || phase.current !== 'menu') return;
      exitCalls.push(phase.current);
      phase.current = 'in-game';
      enterCalls.push(phase.current);
    },
  });
  world.addSystem(Update, transition).unwrap();
  return { getState: () => ({ currentState: phase.current, enterCalls: [...enterCalls], exitCalls: [...exitCalls] }) };
}
