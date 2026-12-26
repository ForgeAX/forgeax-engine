import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { MeshRenderer, ReflectionProbe } from '@forgeax/engine-render';
import { describe, expect, it, vi } from 'vitest';
import {
  validateCompactGbufferScene,
  validateDeferredSubsurfaceScene,
} from '../kernel-compat-surface-helpers';

const material = (opacity = 0, tint = 1, radius = 1) =>
  ({
    kind: 'material',
    passes: [{ name: 'main', program: { module: 'forgeax::unlit' } }],
    values: {
      subsurfaceOpacity: opacity,
      profileShapeMm: [radius, radius, radius],
      specularColor: [1, tint, 1],
    },
  }) as const;

describe('deferred material validation', () => {
  it('checks current World materials without detached copies, including same-handle edits', () => {
    const assets = new AssetRegistry();
    const fallback = new AssetRegistry();
    const world = new World({ assets });
    const handle = assets.create(material()).unwrap();
    world.spawn({ component: MeshRenderer, data: { materials: [handle] } }).unwrap();
    world
      .spawn({ component: ReflectionProbe, data: { resolution: 128, halfExtents: [4, 4, 4] } })
      .unwrap();
    const checked = () => [
      validateDeferredSubsurfaceScene(world, fallback, 'deferred').ok,
      validateCompactGbufferScene(world, fallback, 'deferred', 'default').ok,
    ];
    const read = vi.spyOn(assets, 'read');
    expect(checked()).toEqual([true, true]);
    assets.replace(handle, material(1)).unwrap();
    expect(checked()).toEqual([true, true]);
    assets.replace(handle, material(0, 0.5)).unwrap();
    expect(checked()).toEqual([true, false]);
    assets.replace(handle, material()).unwrap();
    expect(checked()).toEqual([true, true]);
    expect(read).not.toHaveBeenCalled();
  });

  it('ignores colored subsurface without diffusion profileShapeMm when counting 16 diffusion slots', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    for (let i = 0; i < 20; i++) {
      const handle = assets
        .create({
          kind: 'material',
          passes: [{ name: 'main', program: { module: 'forgeax::unlit' } }],
          values: { subsurfaceOpacity: 0.7 },
        })
        .unwrap();
      world.spawn({ component: MeshRenderer, data: { materials: [handle] } }).unwrap();
    }
    expect(validateDeferredSubsurfaceScene(world, assets, 'deferred').ok).toBe(true);
  });

  it('uses the declared reader when a proxy supplies its own material handles', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const handle = assets.create(material()).unwrap();
    const other = assets.create(material(0, 0.5)).unwrap();
    world.spawn({ component: MeshRenderer, data: { materials: [handle] } }).unwrap();
    const alias = new Proxy(assets, {
      get: (target, key) => (key === 'read' ? () => target.read(other) : Reflect.get(target, key)),
    });
    const scene = new Proxy(world, {
      get: (target, key) => {
        if (key === 'assets') return alias;
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    expect(validateCompactGbufferScene(world, assets, 'deferred', 'default').ok).toBe(true);
    expect(validateCompactGbufferScene(scene, assets, 'deferred', 'default').ok).toBe(false);
  });

  it('counts all distinct active profiles and leaves forward scenes alone', () => {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    for (let radius = 1; radius <= 17; radius++) {
      const handle = assets.create(material(1, 1, radius)).unwrap();
      world.spawn({ component: MeshRenderer, data: { materials: [handle] } }).unwrap();
      expect(validateDeferredSubsurfaceScene(world, assets, 'deferred').ok).toBe(radius <= 16);
    }
    expect(validateDeferredSubsurfaceScene(world, assets, 'forward').ok).toBe(true);
  });
});
