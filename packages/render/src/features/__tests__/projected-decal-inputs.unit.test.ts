import { World } from '@forgeax/engine-ecs';
import { ChildOf, Transform } from '@forgeax/engine-scene';
import { type AssetReferenceOwner, ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { ProjectedDecal, Visibility, VisibilityStateValue } from '../../components/index';
import { collectProjectedDecalInputs } from '../plan';

function makeAssetOwner(): AssetReferenceOwner {
  return {
    identity: 'test-decal-assets',
    attach: () => ok(undefined),
    read: () => ok(undefined as never),
    validate: () => ok(undefined),
    retain: () => ok(undefined),
    release: () => ok(undefined),
  };
}

describe('collectProjectedDecalInputs', () => {
  it('skips Visibility resolution when there are no ProjectedDecal entities', () => {
    const world = new World();
    world.spawn({ component: Visibility, data: { state: VisibilityStateValue.visible } }).unwrap();
    world.spawn({ component: Visibility, data: { state: VisibilityStateValue.hidden } }).unwrap();
    const querySpy = vi.spyOn(world, 'query');
    const ecsSource = {
      assets: undefined,
      resolveMaterialTextureId: () => undefined,
    };
    const out1 = collectProjectedDecalInputs(world, ecsSource as never, {} as never);
    const out2 = collectProjectedDecalInputs(world, ecsSource as never, {} as never);
    expect(out1).toEqual([]);
    expect(out2).toEqual([]);
    expect(out1).not.toBe(out2);
    const queriedVisibility = querySpy.mock.calls.some((call) =>
      (call[0] as { readonly read?: readonly unknown[] }).read?.includes(Visibility),
    );
    expect(queriedVisibility).toBe(false);
  });

  it('respects inherited hidden visibility once ProjectedDecal entities exist', () => {
    const world = new World();
    world.bindAssets(makeAssetOwner()).unwrap();
    const parent = world
      .spawn(
        { component: Visibility, data: { state: VisibilityStateValue.hidden } },
        { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      )
      .unwrap();
    world
      .spawn(
        { component: ProjectedDecal, data: { material: 7, opacity: 1 } },
        { component: Transform, data: { pos: [1, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: ChildOf, data: { parent } },
      )
      .unwrap();
    world
      .spawn(
        { component: ProjectedDecal, data: { material: 7, opacity: 1 } },
        { component: Transform, data: { pos: [2, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      )
      .unwrap();
    const ecsSource = {
      assets: {
        materialCache: {
          read: () => ({ asset: { values: { baseColor: [1, 0, 0, 1] } } }),
        },
      },
      resolveMaterialTextureId: () => undefined,
    };
    expect(collectProjectedDecalInputs(world, ecsSource as never, {} as never)).toHaveLength(1);
    world.set(parent, Visibility, { state: VisibilityStateValue.visible }).unwrap();
    expect(collectProjectedDecalInputs(world, ecsSource as never, {} as never)).toHaveLength(2);
  });
});
