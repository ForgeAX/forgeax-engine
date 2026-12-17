import type { World } from '@forgeax/engine-ecs';
import { Tilemap } from './components/tilemap';
import { derivedRenderableSnapshot, visitDerivedSourceEntities } from './glyph-source';
import type { RenderableSnapshot } from './render-system-extract';
import { tilemapSource } from './tilemap-geometry';

/** Copy only selected changed author rows. No registry lookup, layout or derived World writes. */
export function extractTilemapSources(
  world: World,
  renderables: RenderableSnapshot[],
  selected?: ReadonlySet<number>,
  visibility?: { effective(entity: number): string },
  retainHidden = false,
  hidden?: Set<number>,
): void {
  visitDerivedSourceEntities(
    world,
    Tilemap,
    selected,
    visibility,
    retainHidden,
    hidden,
    (entity, matrix, visible) => {
      const source = tilemapSource(world, entity);
      if (source === undefined) return;
      renderables.push(
        derivedRenderableSnapshot(entity, matrix, visible, source.layerOrder << 20, {
          tilemap: source,
        }),
      );
    },
  );
}
