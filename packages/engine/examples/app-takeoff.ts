import { createApp } from '@forgeax/engine/app/browser';
import { defineSystem, FixedUpdate, Time, Update } from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY, type InputSnapshot } from '@forgeax/engine/input';
import type { Plugin } from '@forgeax/engine/plugin';
import { createProfiler } from '@forgeax/engine/profiler';

export async function startBrowserApp(canvas: HTMLCanvasElement) {
  const result = await createApp(canvas, {
    time: { fixedDeltaSeconds: 1 / 60, maxDeltaSeconds: 0.1, maxStepsPerUpdate: 4 },
    profiler: createProfiler(),
  });
  if (!result.ok) {
    if ('code' in result.error) {
      console.error(result.error.code, result.error.hint);
    } else {
      console.error(result.error.message);
    }
    throw result.error;
  }

  const app = result.value;
  const stopListening = app.onError((error) => {
    console.error(error.code, error.hint);
  });

  app.world
    .addSystem(
      Update,
      defineSystem({
        name: 'move-player',
        queries: [],
        fn: (world) => {
          const delta = world.getResource(Time).delta;
          const input: InputSnapshot | undefined = world.hasResource(INPUT_SNAPSHOT_RESOURCE_KEY)
            ? world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY)
            : undefined;
          if (input?.keyboard.downCode('KeyW')) void delta;
        },
      }),
    )
    .unwrap();

  app.world
    .addSystem(
      FixedUpdate,
      defineSystem({
        name: 'fixed-step-logic',
        queries: [],
        fn: () => {},
      }),
    )
    .unwrap();

  app.start().unwrap();
  return () => {
    stopListening();
    app.stop();
  };
}

export async function startWorkerApp(canvas: HTMLCanvasElement, bootstrapUrl: string | URL) {
  const result = await createApp(canvas, {
    execution: {
      bootstrap: bootstrapUrl,
      workers: { engine: 'auto', render: 'auto', kernels: 'auto' },
    },
    time: { fixedDeltaSeconds: 1 / 60, maxDeltaSeconds: 0.1, maxStepsPerUpdate: 4 },
  });
  if (!result.ok) throw result.error;
  result.value.start().unwrap();
  return result.value;
}

export const examplePlugin: Plugin.Object<Record<string, never>> = {
  name: 'example/plugin',
  inject: ['world'],
  apply(ctx) {
    const sys = defineSystem({
      name: 'example/tick',
      queries: [],
      fn: () => {},
    });
    ctx.effect(function* () {
      ctx.world.addSystem(Update, sys).unwrap();
      yield () => ctx.world.removeSystem(Update, sys).unwrap();
    });
  },
};
