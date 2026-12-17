import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { renderComponentsPlugin, samplerContribution } from '@forgeax/engine-render';
import { GlyphText } from '@forgeax/engine-render/authoring';
import { scenePlugin, Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createWorldScoreText } from '../assets/plugins/world-score-text';

async function createLabel() {
  const assets = new AssetRegistry();
  const world = new World({ assets, time: { maxDeltaSeconds: 10 } });
  await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);
  assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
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
      common: { lineHeight: 1, base: 0, distanceRange: 1, pxRange: 1, atlasWidth: 1, atlasHeight: 1 },
    })
    .unwrap();
  // Both font GUIDs resolve to this one asset; the catalog is not under test.
  const catalog = { load: async () => ok(font), release: () => ok(undefined) };
  const label = await createWorldScoreText(world, catalog as unknown as AssetRegistry);
  if (label === undefined) throw new Error('label unavailable');
  const glyph = () => {
    for (const row of world.query({ read: [GlyphText, Transform] }).unwrap())
      return { color: [...row.get(GlyphText).color], pos: [...row.get(Transform).pos] };
    throw new Error('label entity missing');
  };
  return { world, label, glyph };
}

describe('world score label', () => {
  it('rests parked and invisible to the snapshot until it is shown', async () => {
    const { world, label, glyph } = await createLabel();
    world.update(0.5).unwrap();
    expect(label.snapshot()).toMatchObject({ available: true, active: false, text: '', age: 0 });
    expect(glyph().pos[1]).toBe(-100);
    expect(glyph().color[3]).toBe(1);
  });

  it('rises and fades on the World clock, then rests where it ended', async () => {
    const { world, label, glyph } = await createLabel();
    label.show('+50', [2, 1, 3]);
    expect(label.snapshot()).toMatchObject({ active: true, text: '+50', age: 0, position: [2, 1, 3] });

    world.update(0.45).unwrap();
    const mid = label.snapshot();
    expect(mid.active).toBe(true);
    expect(mid.age).toBeCloseTo(0.45, 5);
    expect(mid.position[0]).toBe(2);
    expect(mid.position[1]).toBeGreaterThan(1.3);
    expect(mid.position[1]).toBeLessThan(1.63);
    expect(glyph().color[3]).toBeGreaterThan(0.5);
    expect(glyph().color[3]).toBeLessThan(1);
    // The snapshot reports the authored colour, not the fade.
    expect(mid.color[3]).toBe(1);

    world.update(0.5).unwrap();
    expect(label.snapshot()).toMatchObject({ active: false, text: '', age: 0 });
    expect(glyph().color[3]).toBe(0);
    expect(glyph().pos[1]).toBeCloseTo(1.63, 5);
    world.update(0.5).unwrap();
    expect(glyph().pos[1]).toBeCloseTo(1.63, 5);
  });

  it('restarts from full colour when shown again mid-fade', async () => {
    const { world, label, glyph } = await createLabel();
    label.show('+10', [0, 0, 0]);
    world.update(0.6).unwrap();
    label.show('+20', [5, 0, 0]);
    expect(label.snapshot()).toMatchObject({ active: true, text: '+20', age: 0, position: [5, 0, 0] });
    expect(glyph().color[3]).toBe(1);
    world.update(0.1).unwrap();
    expect(label.snapshot().position[0]).toBe(5);
    expect(label.snapshot().age).toBeCloseTo(0.1, 5);
  });

  it('keeps the fade on the active font colour and parks on reset', async () => {
    const { world, label, glyph } = await createLabel();
    // Both GUIDs resolve here, so the toggle has a second source to move to.
    expect(label.toggleFontSource()).toBe('ttf-plugin');
    label.show('+5', [0, 0, 0]);
    world.update(0.3).unwrap();
    const ttf = label.snapshot();
    expect(ttf.fontSource).toBe('ttf-plugin');
    expect(glyph().color.slice(0, 3)).toEqual([...ttf.color].slice(0, 3).map(Math.fround));

    label.reset();
    world.update(0.3).unwrap();
    expect(label.snapshot()).toMatchObject({ active: false, fontSource: 'baked-pack', toggles: 0 });
    expect(glyph().pos[1]).toBe(-100);
    expect(glyph().color[3]).toBe(1);
  });
});
