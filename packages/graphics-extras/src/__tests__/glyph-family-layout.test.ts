import type { AssetHandle, FontAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { layoutGlyphFamilyText } from '../glyph-family-layout';

it('keeps the widest line across a long multiline fallback layout', () => {
  const font: FontAsset = {
    kind: 'font',
    atlas: 1 as AssetHandle<'texture'>,
    sampler: 2 as AssetHandle<'sampler'>,
    common: {
      base: 8,
      lineHeight: 10,
      distanceRange: 4,
      pxRange: 4,
      atlasWidth: 1,
      atlasHeight: 1,
    },
    glyphs: {
      65: {
        advance: 3,
        bearingX: 0,
        bearingY: 1,
        size: { w: 1, h: 1 },
        region: { x: 0, y: 0, w: 1, h: 1 },
      },
    },
  };
  const layout = layoutGlyphFamilyText([font], `AA${'\n'.repeat(150_000)}A`, { scale: 2 }).unwrap();
  expect(layout.advance).toBe(12);
  expect(layout.indices).toHaveLength(18);
});
