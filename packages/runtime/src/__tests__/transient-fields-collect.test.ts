import { VideoPlayer } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import * as SceneOwner from '@forgeax/engine-scene';
import type { SceneEntity } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { rootsToSceneAsset } from '../collect-scene-asset';
import { registerRuntimeComponents } from './helpers/register-runtime-components';
import { testAssets } from './helpers/runtime-assets';

function compField(entity: SceneEntity, compName: string, fieldName: string): unknown {
  const comp = (entity.components as Record<string, Record<string, unknown>>)[compName];
  return comp?.[fieldName];
}

function hasComp(entity: SceneEntity, compName: string): boolean {
  return (entity.components as Record<string, Record<string, unknown>>)[compName] !== undefined;
}

describe('w1 — AC-07 transient exclusion (VideoPlayer)', () => {
  it('VideoPlayer: currentTime is absent from collect output', () => {
    const world = new World();
    registerRuntimeComponents(world);
    const e = world.spawn({
      component: VideoPlayer,
      data: { playing: true, loop: false, currentTime: 5.5 },
    });
    if (!e.ok) return expect(e.ok).toBe(true);

    const reg = testAssets(world);
    const collected = rootsToSceneAsset(reg, world, [e.value]);
    expect(collected.ok).toBe(true);
    if (!collected.ok) return;

    const entity = Object.values(collected.value.entities)[0];
    expect(entity).toBeDefined();
    if (!entity) return;

    expect(hasComp(entity, 'VideoPlayer')).toBe(true);
    expect(compField(entity, 'VideoPlayer', 'currentTime')).toBeUndefined();
    expect(compField(entity, 'VideoPlayer', 'playing')).toBe(true);
    expect(compField(entity, 'VideoPlayer', 'loop')).toBe(false);
  });
});

describe('w2 — AC-08 round-trip tests (VideoPlayer)', () => {
  it('VideoPlayer: currentTime excluded, round-trip defaults to 0 (D-R2: no system rebuild)', () => {
    const world = new World();
    registerRuntimeComponents(world);
    const e = world.spawn({
      component: VideoPlayer,
      data: { playing: true, loop: true, currentTime: 42.0 },
    });
    if (!e.ok) return expect(e.ok).toBe(true);

    const reg = testAssets(world);
    const collected = rootsToSceneAsset(reg, world, [e.value]);
    expect(collected.ok).toBe(true);
    if (!collected.ok) return;

    const entity = Object.values(collected.value.entities)[0];
    expect(entity).toBeDefined();
    if (!entity) return;

    expect(compField(entity, 'VideoPlayer', 'currentTime')).toBeUndefined();

    const handle = reg.create(collected.value).unwrap();
    const inst = SceneOwner.worldInstantiateScene(
      world,
      handle as Parameters<typeof SceneOwner.worldInstantiateScene>[1],
    );
    expect(inst.ok).toBe(true);
    if (!inst.ok) return;

    let vpEnt: EntityHandle | undefined;
    for (const desc of world.iterDescendants(inst.value.root)) {
      const v = world.get(desc, VideoPlayer);
      if (v.ok) {
        vpEnt = desc;
        break;
      }
    }
    expect(vpEnt).toBeDefined();
    if (!vpEnt) return;
    const vpVal = world.get(vpEnt, VideoPlayer);
    expect(vpVal.ok).toBe(true);
    if (!vpVal.ok) return;
    expect(vpVal.value.currentTime).toBe(0);
    expect(vpVal.value.playing).toBe(true);
    expect(vpVal.value.loop).toBe(true);
  });
});
