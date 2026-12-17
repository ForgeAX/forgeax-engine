import { createWorldContext, FixedTime, World } from '@forgeax/engine-ecs';
import {
  type CompositeInputBackend,
  type InputBackend,
  inputBackendPlugin,
  makeCompositeBackend,
} from '@forgeax/engine-input';
import type { Context, Plugin } from '@forgeax/engine-plugin';
import { SceneInstance } from '@forgeax/engine-render';
import { scenePlugin } from '@forgeax/engine-scene';
import { inputPlugin } from './input-plugin';

export interface GameTestOptions {
  /**
   * Addon and game plugins, activated in order after scene and input: a physics
   * backend, then the game's own plugin objects or systems.
   */
  readonly plugins?: readonly Plugin[];
}

/**
 * A World that runs game logic without a renderer, window or browser. It uses the
 * same World, schedules, scene hierarchy, input scan and plugins as a running game,
 * so a passing test is evidence about gameplay rules and simulation only. Pixels,
 * GPU work, asset loading and browser behaviour still need the real playthrough.
 */
export interface GameTest {
  readonly world: World;
  /** The plugin realm: `context.plugin(...)` adds more, services are readable from it. */
  readonly context: Context;
  /** Scripted input: `press`, `release`, `setButton`, `addMovement`, `addWheel`. */
  readonly input: CompositeInputBackend;
  /**
   * Advance by `frames` World updates of exactly one fixed step each, so a run
   * is the same on every machine. A failed update throws its error.
   */
  step(frames?: number): void;
  /** Dispose every plugin in reverse order. */
  dispose(): Promise<void>;
}

/** Authored prefabs spawn in a test World too: the instance root component is registered here. */
const sceneInstancesPlugin: Plugin = {
  name: 'game-test/scene-instances',
  inject: ['world'],
  apply(ctx) {
    ctx.effect(() => {
      const lease = ctx.world.components.register(SceneInstance).unwrap();
      return () => lease.dispose();
    }, 'game-test/scene-instance');
  },
};

/** No device: nothing is held, the window is focused, and scripted input is the only source. */
const noDeviceInput: InputBackend = {
  sample: () => ({
    downKeys: new Set(),
    upKeys: new Set(),
    buttons: [false, false, false],
    movementX: 0,
    movementY: 0,
    wheelDelta: 0,
    focused: true,
    pointerLocked: false,
  }),
  detach() {},
};

export async function createGameTest(options: GameTestOptions = {}): Promise<GameTest> {
  const world = new World();
  const input = makeCompositeBackend(noDeviceInput);
  const context = await createWorldContext(world, [
    scenePlugin(),
    sceneInstancesPlugin,
    inputBackendPlugin(input),
    inputPlugin(),
    ...(options.plugins ?? []),
  ]);
  return {
    world,
    context,
    input,
    step(frames = 1) {
      const delta = world.getResource(FixedTime).delta;
      for (let frame = 0; frame < frames; frame++) {
        const updated = world.update(delta);
        if (!updated.ok) throw updated.error;
      }
    },
    dispose: () => context.fiber.dispose(),
  };
}
