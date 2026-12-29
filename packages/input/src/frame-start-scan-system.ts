import { defineSystem, defineSystemSet, type System } from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import { type InputBackend, snapshotFromSample } from './input-snapshot';
import { INPUT_BACKEND_KEY, INPUT_SNAPSHOT_RESOURCE_KEY } from './resources';

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    input?: InputBackend;
  }
}

export function inputBackendPlugin(backend: InputBackend): Plugin {
  return ownedInputBackendPlugin(backend);
}

/** Provide an App-acquired input backend and release its Host listeners with the Fiber. */
export function ownedInputBackendPlugin(backend: InputBackend, dispose?: () => void): Plugin {
  return definePlugin(
    {
      id: 'forgeax:input-backend',
      displayName: 'Input Core Backend',
      realm: 'host',
      origin: 'engine',
      summary: 'Provides keyboard, mouse, and touch InputBackend access to the World.',
    },
    {
      name: 'input-backend',
      provide: 'input',
      apply(ctx) {
        ctx.provide('input', backend);
        if (dispose !== undefined) ctx.effect(() => dispose, 'input/backend');
      },
    },
  );
}

export const InputSet = /* @__PURE__ */ defineSystemSet({ name: 'input' });

/**
 * The frame-start scan system token (M2 — full resource-ification, D-4).
 *
 * Module-level `defineSystem` with the real fn body — no factory, no closure.
 * Each `world.update()` tick:
 *   1. reads the {@link InputBackend} from `INPUT_BACKEND_KEY` and calls
 *      `backend.sample()` once to atomically drain the per-frame accumulators
 *      (movement delta plus key/code/button press and release edge sets);
 *   2. derives a fresh `InputSnapshot` via `snapshotFromSample`;
 *   3. writes it under `INPUT_SNAPSHOT_RESOURCE_KEY` via
 *      `world.insertResource` -- idempotent overwrite, charter P4
 *      consistent abstraction (consumers always read the same Resource key
 *      regardless of which backend produced the sample).
 *
 * Labelled `'input'` (spec §6.2 label-anchor map).
 */
export const InputFrameStartScan: System<readonly []> = /* @__PURE__ */ defineSystem({
  name: 'input-frame-start-scan',
  queries: [],
  fn: (world) => {
    const backend = world.getResource(INPUT_BACKEND_KEY);
    const sample = backend.sample();
    backend.feedback?.acceptResults(sample.feedbackResults ?? [], sample.feedbackLostResults ?? 0);

    const previousSnapshot = world.hasResource(INPUT_SNAPSHOT_RESOURCE_KEY)
      ? world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY)
      : undefined;
    const snapshot = snapshotFromSample(sample, previousSnapshot);
    world.insertResource(INPUT_SNAPSHOT_RESOURCE_KEY, snapshot);
  },
});
