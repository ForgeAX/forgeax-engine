import { createApp } from '@forgeax/engine/app/browser';
import { createWorldScope, defineResource, defineSystem, Update } from '@forgeax/engine/ecs';

// A plain union describes game rules. The Level service owns the loaded scene.
type Phase = 'loading' | 'playing' | 'paused';
const Phase = defineResource<{ current: Phase }>('ExamplePhase');
const Score = defineResource<{ value: number }>('ExampleScore');

export async function runStateMachineExample(canvas: HTMLCanvasElement, sceneGuid: string) {
  const app = (await createApp(canvas)).unwrap();
  const world = app.world;
  const phase: { current: Phase } = { current: 'loading' };
  world.insertResource(Phase, phase);
  // One owner for what this run adds; closing it removes all of it in reverse order.
  const run = createWorldScope(world);
  run.insertResource(Score, { value: 0 }).unwrap();
  run
    .addSystem(
      Update,
      defineSystem({
        name: 'example/gameplay',
        queries: [],
        runIf: (current) => current.getResource(Phase).current === 'playing',
        fn() {},
      }),
    )
    .unwrap();
  app.start().unwrap();
  const level = app.levels.create({ scene: sceneGuid }).unwrap();
  (await level.request('active').unwrap().done).unwrap();
  phase.current = 'playing';

  // A pause is a nested lifetime that owns a zero time scale.
  const pause = () => {
    const paused = createWorldScope(world);
    const lease = world.acquireTimeScale(0).unwrap();
    paused.defer(() => lease.release()).unwrap();
    phase.current = 'paused';
    return () => {
      paused.close().unwrap();
      phase.current = 'playing';
    };
  };

  const stop = async () => {
    phase.current = 'loading';
    run.close().unwrap();
    (await level.request('unloaded').unwrap().done).unwrap();
    app.stop().unwrap();
  };
  return { pause, stop };
}
