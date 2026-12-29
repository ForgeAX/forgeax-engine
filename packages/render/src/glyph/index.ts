import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { buildGlyphMeshAsset, layoutGlyphText } from '@forgeax/engine-font';
import { type DescribedPlugin, definePlugin } from '@forgeax/engine-plugin/core';
import { type FontAsset, type MeshAsset, TextError } from '@forgeax/engine-types';
import { GlyphText } from '../components/glyph-text';
import { registerGlyphTextGeometryResolver } from '../glyph-geometry';

export function glyphTextGeometry(world: World, entity: EntityHandle): MeshAsset | undefined {
  const glyph = world.get(entity, GlyphText);
  if (!glyph.ok || glyph.value.fontHandle === 0 || glyph.value.text.length === 0) return undefined;
  if (!Number.isFinite(glyph.value.fontSize) || glyph.value.fontSize <= 0)
    throw new TextError({
      code: 'glyph-layout-failed',
      expected: 'a positive finite fontSize',
      hint: 'repair the GlyphText size before querying',
    });
  const font = runtimeAssets(world.assets).resolveAsset<FontAsset>(glyph.value.fontHandle);
  if (!font.ok || font.value.kind !== 'font') return undefined;
  return buildGlyphMeshAsset(layoutGlyphText(font.value, glyph.value.text, glyph.value.fontSize));
}

export interface GlyphGeometryPluginHandle {
  readonly name: string;
  install(): () => void;
  apply(ctx?: { effect?(cleanup: () => void, label?: string): void }): void;
}

/** Pure-ESM Cordis plugin enabling `glyphTextGeometry` backed by `@forgeax/engine-font`. */
export const glyphGeometryPlugin: DescribedPlugin<GlyphGeometryPluginHandle> =
  /*#__PURE__*/ definePlugin(
    {
      origin: 'engine',
      id: 'forgeax.render.glyph-geometry',
      displayName: 'Glyph Text Mesh Geometry',
      realm: 'render',
      tier: 'domain',
      capabilities: [],
    },
    {
      name: 'forgeax.render.glyph-geometry',
      install() {
        return registerGlyphTextGeometryResolver(glyphTextGeometry);
      },
      apply(ctx) {
        const dispose = this.install();
        ctx?.effect?.(dispose, 'render/glyph-geometry');
      },
    },
  );
