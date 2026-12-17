import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { MeshRenderer } from '@forgeax/engine-render';
import { describe, expect, it, vi } from 'vitest';
import {
  materialReadsDestinationAlpha,
  worldReadsDestinationAlpha,
} from '../scene-destination-alpha';

const pass = { name: 'main', program: { module: 'forgeax::unlit' } };
const opaque = { kind: 'material', passes: [pass], values: { baseColor: [1, 1, 1, 1] } } as const;
const blend = (dstFactor: string) => ({
  color: { srcFactor: 'src-alpha', dstFactor, operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
});

describe('materialReadsDestinationAlpha', () => {
  it.each([
    ['an opaque material', opaque, false],
    ['a translucent base colour', { ...opaque, values: { baseColor: [1, 1, 1, 0.5] } }, true],
    [
      'a translucent base colour that is alpha-tested',
      { ...opaque, values: { baseColor: [1, 1, 1, 0.5], alphaCutoff: 0.5 } },
      false,
    ],
    [
      'a translucent base colour in mask mode',
      { ...opaque, values: { baseColor: [1, 1, 1, 0.5], alphaMode: 1 } },
      false,
    ],
    [
      'a source-alpha blend',
      {
        ...opaque,
        values: { baseColor: [1, 1, 1, 0.5] },
        renderState: { blend: blend('one-minus-src-alpha') },
      },
      false,
    ],
    [
      'a destination-alpha blend on the material',
      { ...opaque, renderState: { blend: blend('one-minus-dst-alpha') } },
      true,
    ],
    [
      'a destination-alpha blend on a pass',
      { ...opaque, passes: [{ ...pass, renderState: { blend: blend('dst-alpha') } }] },
      true,
    ],
    ['a mesh', { kind: 'mesh' }, false],
    ['nothing', undefined, false],
  ])('%s', (_name, material, expected) => {
    expect(materialReadsDestinationAlpha(material)).toBe(expected);
  });
});

describe('worldReadsDestinationAlpha', () => {
  function fixture(count: number) {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const material = assets.create(opaque).unwrap();
    for (let i = 0; i < count; i++)
      world.spawn({ component: MeshRenderer, data: { materials: [material] } }).unwrap();
    return { assets, world, material };
  }

  it('answers from the materials the World draws with', () => {
    const { assets, world } = fixture(3);
    expect(worldReadsDestinationAlpha(world, assets)).toBe(false);
    const glass = assets.create({ ...opaque, values: { baseColor: [1, 1, 1, 0.25] } }).unwrap();
    // A material no MeshRenderer names does not change the answer.
    expect(worldReadsDestinationAlpha(world, assets)).toBe(false);
    world.spawn({ component: MeshRenderer, data: { materials: [glass] } }).unwrap();
    expect(worldReadsDestinationAlpha(world, assets)).toBe(true);
  });

  it('follows an edit to a material it has already examined', () => {
    const { assets, world, material } = fixture(2);
    expect(worldReadsDestinationAlpha(world, assets)).toBe(false);
    assets.replace(material, { ...opaque, values: { baseColor: [1, 1, 1, 0.25] } }).unwrap();
    expect(worldReadsDestinationAlpha(world, assets)).toBe(true);
    assets.replace(material, opaque).unwrap();
    expect(worldReadsDestinationAlpha(world, assets)).toBe(false);
  });

  it('never takes an owned copy of a material', () => {
    const { assets, world } = fixture(64);
    const read = vi.spyOn(assets, 'read');
    for (let frame = 0; frame < 3; frame++) worldReadsDestinationAlpha(world, assets);
    expect(read).not.toHaveBeenCalled();
  });

  it('uses the World owner before the fallback', () => {
    const { world } = fixture(1);
    expect(worldReadsDestinationAlpha(world, new AssetRegistry())).toBe(false);
  });
});
