import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type { MeshAsset } from '@forgeax/engine-types';

export type GlyphTextGeometryResolver = (
  world: World,
  entity: EntityHandle,
) => MeshAsset | undefined;

const GLYPH_RESOLVER_KEY = Symbol.for('forgeax.render.glyphTextGeometryResolver');

/** Register the optional `@forgeax/engine-render/glyph` geometry builder (no static font import in core). */
export function registerGlyphTextGeometryResolver(
  resolver: GlyphTextGeometryResolver | undefined,
): () => void {
  const host = globalThis as Record<symbol, GlyphTextGeometryResolver | undefined>;
  const prev = host[GLYPH_RESOLVER_KEY];
  host[GLYPH_RESOLVER_KEY] = resolver;
  return () => {
    if (host[GLYPH_RESOLVER_KEY] === resolver) host[GLYPH_RESOLVER_KEY] = prev;
  };
}

/** Resolve glyph mesh geometry when `glyphGeometryPlugin` is installed; otherwise `undefined`. */
export function glyphTextGeometry(world: World, entity: EntityHandle): MeshAsset | undefined {
  return (globalThis as Record<symbol, GlyphTextGeometryResolver | undefined>)[
    GLYPH_RESOLVER_KEY
  ]?.(world, entity);
}
