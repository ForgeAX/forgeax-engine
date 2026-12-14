import { defineResource, defineSystem, Update, type World } from '@forgeax/engine-ecs';

type Phase = 'Title' | 'Play' | 'Win' | 'Lose';
interface GamePhase {
  current: Phase;
  pending?: Phase;
}
export const GameState = defineResource<GamePhase>('CollectathonPhase');

/** A run owns its gameplay objects and systems. Title prepares the next run one update later. */
export function installGamePhases(
  world: World,
  title: () => void,
  enterPlay: () => () => void,
): void {
  const phase: GamePhase = { current: 'Title', pending: 'Title' };
  world.insertResource(GameState, phase);
  let exitPlay: (() => void) | undefined;
  const transitions = defineSystem({
    name: 'collectathon-phase',
    queries: [],
    fn() {
      const next = phase.pending;
      if (next === undefined) return;
      delete phase.pending;
      if (phase.current === 'Play' && next !== 'Play') {
        exitPlay?.();
        exitPlay = undefined;
      }
      phase.current = next;
      switch (next) {
        case 'Title':
          title();
          phase.pending = 'Play';
          break;
        case 'Play':
          exitPlay ??= enterPlay();
          break;
        case 'Win':
        case 'Lose':
          phase.pending = 'Title';
          break;
      }
    },
  });
  world.addSystem(Update, transitions).unwrap();
}
