import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { sceneFieldWritable, scenePlugin, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { samplerContribution } from '../assets/asset-decoders';
import { GlyphText } from '../components/glyph-text';
import { renderComponentsPlugin } from '../plugin';

describe('GlyphText in the render vocabulary', () => {
  it('is leased by name with the render component plugin', async () => {
    const world = new World();
    const context = await createWorldContext(world, [renderComponentsPlugin()]);
    expect(world.components.resolve('GlyphText')).toBe(GlyphText);
    await context.fiber.dispose();
    expect(world.components.resolve('GlyphText')).toBeUndefined();
  });

  // Name-based consumers (such as scene field overrides and property writers) resolve GlyphText by name.
  it('lets name-based field writes update GlyphText.color without disturbing text', async () => {
    const assets = new AssetRegistry();
    assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
    const world = new World({ assets, time: { maxDeltaSeconds: 10 } });
    await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);
    const atlas = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'linear',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        mips: { kind: 'none' },
        data: new Uint8Array([255, 255, 255, 255]),
      })
      .unwrap();
    const font = assets
      .create({
        kind: 'font',
        atlas,
        sampler: assets.create({ kind: 'sampler' }).unwrap(),
        glyphs: {},
        common: {
          lineHeight: 1,
          base: 0,
          distanceRange: 1,
          pxRange: 1,
          atlasWidth: 1,
          atlasHeight: 1,
        },
      })
      .unwrap();
    const label = world
      .spawn(
        { component: Transform, data: {} },
        { component: GlyphText, data: { fontHandle: font, text: '+50', color: [1, 0.5, 0, 1] } },
      )
      .unwrap();
    const resolved = world.components.resolve('GlyphText');
    expect(resolved).toBe(GlyphText);
    if (resolved === undefined) throw new Error('expected GlyphText to resolve by name');
    expect(sceneFieldWritable(resolved, 'color')).toBe(true);
    world.set(label, resolved, { color: [1, 0.5, 0, 0.75] } as never).unwrap();
    expect([...world.get(label, GlyphText).unwrap().color]).toEqual([1, 0.5, 0, 0.75]);
    world.set(label, resolved, { color: [1, 0.5, 0, 0] } as never).unwrap();
    expect(world.get(label, GlyphText).unwrap().color[3]).toBe(0);
    expect(world.get(label, GlyphText).unwrap().text).toBe('+50');
  });
});
