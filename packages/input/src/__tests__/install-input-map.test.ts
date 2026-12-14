import { Update, World } from '@forgeax/engine-ecs';
import { describe, expect, it } from 'vitest';
import type { ActionConfig } from '../action-state';
import { makeCompositeBackend } from '../composite-backend';
import { InputFrameStartScan } from '../frame-start-scan-system';
import { createEmptyInputBackendSample } from '../input-snapshot';
import {
  INPUT_BACKEND_KEY,
  INPUT_MAP_KEY,
  INPUT_SNAPSHOT_RESOURCE_KEY,
  installInputMap,
} from '../resources';

const jump = (name: string): ActionConfig => ({
  action: 'jump',
  bindings: [{ type: 'virtualButton', name }],
});

describe('installInputMap', () => {
  it('declares actions the frame-start scan answers from the next sample', () => {
    const world = new World();
    const backend = makeCompositeBackend({
      sample: createEmptyInputBackendSample,
      detach() {},
    });
    world.insertResource(INPUT_BACKEND_KEY, backend);
    world.addSystem(Update, InputFrameStartScan).unwrap();
    const release = installInputMap(world, [jump('a')]);
    backend.virtualControls.setButton('a', true);
    world.update(1 / 60);
    expect(world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY).action('jump').justPressed()).toBe(true);
    release();
    world.update(1 / 60);
    expect(world.hasResource(INPUT_MAP_KEY)).toBe(false);
    expect(world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY).action('jump').isPressed()).toBe(false);
  });

  it('keeps the last config of a name, skips empty names and freezes the map', () => {
    const world = new World();
    installInputMap(world, [jump('a'), { action: '', bindings: [] }, jump('b')]);
    const map = world.getResource(INPUT_MAP_KEY);
    expect(map).toEqual([jump('b')]);
    expect(Object.isFrozen(map)).toBe(true);
  });

  it('does not remove a map installed after it', () => {
    const world = new World();
    const releaseFirst = installInputMap(world, [jump('a')]);
    installInputMap(world, [jump('b')]);
    releaseFirst();
    expect(world.getResource(INPUT_MAP_KEY)).toEqual([jump('b')]);
  });
});
