import { AssetGuid } from '@forgeax/engine-pack/guid';
import type { FontAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  buildGlyphMeshAsset,
  fontContribution,
  layoutGlyphFamilyText,
  layoutGlyphText,
} from '../index.js';

const ATLAS_A = '019d0000-0000-7000-8000-000000000101';
const ATLAS_B = '019d0000-0000-7000-8000-000000000102';
const SAMPLER = '019d0000-0000-7000-8000-000000000103';
const FONT_GUID = '019d0000-0000-7000-8000-000000000104';

function parseGuid(value: string) {
  const parsed = AssetGuid.parse(value);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
}

function makeFont(atlasGuid: string, atlasScale: number): FontAsset {
  return {
    kind: 'font',
    atlas: parseGuid(atlasGuid),
    sampler: parseGuid(SAMPLER),
    common: {
      lineHeight: 1.2,
      base: 0.9,
      distanceRange: 4,
      pxRange: 4,
      atlasWidth: 256 * atlasScale,
      atlasHeight: 256 * atlasScale,
    },
    glyphs: {
      65: {
        advance: 0.6,
        bearingX: 0.05,
        bearingY: 0.1,
        size: { w: 0.5, h: 0.7 },
        region: { x: 16 * atlasScale, y: 32 * atlasScale, w: 32 * atlasScale, h: 48 * atlasScale },
      },
      66: {
        advance: 0.55,
        bearingX: 0.04,
        bearingY: 0.1,
        size: { w: 0.45, h: 0.7 },
        region: { x: 64 * atlasScale, y: 32 * atlasScale, w: 32 * atlasScale, h: 48 * atlasScale },
      },
    },
  };
}

describe('font runtime boundary and MSDF atlas replacement stability', () => {
  it('keeps build-time atlas baking and CLI out of the main runtime entry', async () => {
    const main = (await import('../index.js')) as Record<string, unknown>;
    expect(main.fontImporter).toBeUndefined();
    expect(main.generateFontAtlas).toBeUndefined();
    expect(main.runCliFont).toBeUndefined();
    expect(typeof main.layoutGlyphText).toBe('function');
    expect(typeof main.layoutGlyphFamilyText).toBe('function');
    expect(main.fontContribution).toBeDefined();
  });

  it('keeps glyph geometry positions and family metrics stable across MSDF atlas replacement', () => {
    const first = makeFont(ATLAS_A, 1);
    const replaced = makeFont(ATLAS_B, 2);

    const layoutA = layoutGlyphText(first, 'AB', 16);
    const layoutB = layoutGlyphText(replaced, 'AB', 16);
    expect(Array.from(layoutB.attributes.position)).toEqual(
      Array.from(layoutA.attributes.position),
    );
    expect(Array.from(layoutB.attributes.uv)).toEqual(Array.from(layoutA.attributes.uv));
    expect(layoutB.radius).toBe(layoutA.radius);

    const mesh = buildGlyphMeshAsset(layoutB);
    expect(mesh.kind).toBe('mesh');
    expect(mesh.submeshes[0]?.indexCount).toBe(12);

    const familyA = layoutGlyphFamilyText([first], 'AB', { scale: 16 }).unwrap();
    const familyB = layoutGlyphFamilyText([replaced], 'AB', { scale: 16 }).unwrap();
    expect(familyB.advance).toBe(familyA.advance);
    expect(familyB.ascent).toBe(familyA.ascent);
    expect(familyB.descent).toBe(familyA.descent);
    expect(Array.from(familyB.attributes.position)).toEqual(
      Array.from(familyA.attributes.position),
    );
  });

  it('decodes valid MSDF font envelopes and rejects malformed payloads', async () => {
    const valid = await fontContribution.decoder.decode({
      envelope: {
        guid: FONT_GUID,
        kind: 'font',
        payload: {
          kind: 'font',
          atlasGuid: ATLAS_A,
          samplerGuid: SAMPLER,
          common: makeFont(ATLAS_A, 1).common,
          glyphs: makeFont(ATLAS_A, 1).glyphs,
        },
        refs: [ATLAS_A, SAMPLER],
        artifacts: {},
      },
      artifacts: {
        read: async () => {
          throw new Error('unused');
        },
      },
    } as never);
    expect(valid.ok).toBe(true);

    const malformed = await fontContribution.decoder.decode({
      envelope: {
        guid: FONT_GUID,
        kind: 'font',
        payload: {
          kind: 'font',
          atlasGuid: ATLAS_A,
          samplerGuid: SAMPLER,
          common: {
            lineHeight: Number.NaN,
            base: 0,
            distanceRange: 4,
            pxRange: 4,
            atlasWidth: 64,
            atlasHeight: 64,
          },
          glyphs: {},
        },
        refs: [ATLAS_A, SAMPLER],
        artifacts: {},
      },
      artifacts: {
        read: async () => {
          throw new Error('unused');
        },
      },
    } as never);
    expect(malformed.ok).toBe(false);
  });
});
