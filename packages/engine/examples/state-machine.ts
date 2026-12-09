import { createApp } from '@forgeax/engine/app/browser';
import { defineSystem, Update, type World } from '@forgeax/engine/ecs';
import { createBoxGeometry } from '@forgeax/engine/geometry';
import { MeshFilter } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import {
  addOnEnter,
  defineState,
  despawnOnExit,
  getState,
  inState,
  setNextState,
  setNextStateForce,
} from '@forgeax/engine/state';

export const LevelId = defineState('ExampleLevelId', ['main-menu', 'tutorial', 'street-a'] as const);
export const GamePhase = defineState('ExampleGamePhase', ['loading', 'playing', 'paused'] as const);

export async function runStateMachineExample(canvas: HTMLCanvasElement) {
  const app = (await createApp(canvas)).unwrap();
  const { world, assets } = app;
  if (!assets) throw new Error('AssetRegistry unavailable');
  const cube = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();

  function spawnTutorial(w: World): void {
    const entity = w
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: cube } },
      )
      .unwrap();
    despawnOnExit(w, entity, LevelId, 'tutorial');
  }

  const unsubscribeEnter = addOnEnter(LevelId, 'tutorial', (w) => {
    spawnTutorial(w);
  });

  setNextState(world, LevelId, 'tutorial').unwrap();
  setNextStateForce(world, LevelId, 'tutorial').unwrap();

  const current = getState(world, LevelId);
  if (current.ok) void current.value;

  const gameplaySystem = defineSystem({
    name: 'example/state-gated-gameplay',
    queries: [{ with: [Transform] }],
    runIf: inState(GamePhase, 'playing'),
    fn: () => {},
  });
  world.addSystem(Update, gameplaySystem).unwrap();

  return () => {
    unsubscribeEnter();
    world.removeSystem(Update, gameplaySystem).unwrap();
  };
}
