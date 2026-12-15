import type { AssetChange } from '@forgeax/engine-assets-runtime/internal';
import type { Component, EntityHandle, World } from '@forgeax/engine-ecs';
import { GlobalTransform, readPresentationWorldMatrix, Transform } from '@forgeax/engine-scene';
import { type AssetHandle, TextError } from '@forgeax/engine-types';
import { GlyphText } from './components/glyph-text';
import { Layer } from './components/layer';
import { MaterialResource } from './material-resource';
import type { RenderResourceScope } from './publication/resource-scope';
import { defaultMaterialSnapshot, type RenderableSnapshot } from './render-system-extract';

/** Shared placeholder material for derived sources whose concrete materials resolve per view. */
export const EMPTY_ROOT_MATERIAL = MaterialResource.from({
  ...defaultMaterialSnapshot(),
  passes: [],
});

/** Shared placeholder RenderableSnapshot fields for derived render sources (glyph, tilemap, terrain). */
export function derivedRenderableSnapshot(
  entityKey: number,
  matrix: ArrayLike<number>,
  visible: boolean,
  layer: number,
  extra: Partial<RenderableSnapshot>,
  shadowCaster = false,
): RenderableSnapshot {
  return {
    transform: { world: new Float32Array(matrix) },
    entityKey,
    material: EMPTY_ROOT_MATERIAL,
    materials: [EMPTY_ROOT_MATERIAL],
    materialBindingSources: ['mesh-default'],
    ...(shadowCaster ? {} : { shadowCaster: false as const }),
    layer,
    ...(visible ? {} : { authorVisible: false }),
    ...extra,
  };
}

/** Per-scope root map shared by derived render sources (glyphs, tilemaps, terrain). */
export class ScopedRootCache<T> {
  private source: RenderResourceScope | undefined;
  protected readonly roots = new Map<number, T>();
  protected rootsFor(source: RenderResourceScope): Map<number, T> {
    if (this.source !== source) {
      this.clear();
      this.source = source;
    }
    return this.roots;
  }
  adopt(world: RenderResourceScope, changes: readonly AssetChange[]): void {
    const roots = this.rootsFor(world);
    for (const change of changes) roots.delete(change.handle);
  }
  detach(world: RenderResourceScope): void {
    if (this.source === world) this.clear();
  }
  clear(): void {
    this.roots.clear();
    this.source = undefined;
  }
}

/** Walk selected or queried entities carrying `component` + transforms, handling visibility. */
export function visitDerivedSourceEntities(
  world: World,
  component: Component,
  selected: ReadonlySet<number> | undefined,
  visibility: { effective(entity: number): string } | undefined,
  retainHidden: boolean,
  hidden: Set<number> | undefined,
  visit: (entity: EntityHandle, matrix: ArrayLike<number>, visible: boolean) => void,
): void {
  const step = (entity: EntityHandle) => {
    const matrix = readPresentationWorldMatrix(world, entity);
    if (matrix === undefined) return;
    const visible = visibility?.effective(entity) !== 'hidden';
    if (!visible) {
      hidden?.add(entity);
      if (!retainHidden) return;
    }
    visit(entity, matrix, visible);
  };
  if (selected !== undefined) {
    // The changed set spans every renderable kind; a component miss would allocate an error per entity.
    for (const entity of selected)
      if (world.hasComponent(entity as EntityHandle, component)) step(entity as EntityHandle);
  } else
    for (const span of world
      .query({ read: [component, Transform, GlobalTransform] })
      .unwrap()
      .spans()
      .unwrap()) {
      for (let i = 0; i < span.length; i++) step(span.entities[i] as EntityHandle);
    }
}

/** Retained author facts; Font content and generated geometry remain shared owners. */
export interface GlyphRenderSource {
  readonly font: AssetHandle<'font'>;
  readonly text: string;
  readonly size: number;
  readonly worldOriented: boolean;
  readonly color: readonly [number, number, number, number];
}

/** Snapshot changed component rows; layout is deferred until actual view consumption. */
export function extractGlyphSources(
  world: World,
  renderables: RenderableSnapshot[],
  selected?: ReadonlySet<number>,
  visibility?: { effective(entity: number): string },
  retainHidden = false,
  hidden?: Set<number>,
): void {
  visitDerivedSourceEntities(
    world,
    GlyphText,
    selected,
    visibility,
    retainHidden,
    hidden,
    (entity, matrix, visible) => {
      const data = world.get(entity, GlyphText);
      if (!data.ok || data.value.fontHandle === 0) return;
      const glyph = data.value;
      if (
        !Number.isFinite(glyph.fontSize) ||
        glyph.fontSize <= 0 ||
        !Array.from(glyph.color).every(Number.isFinite)
      )
        throw new TextError({
          code: 'glyph-layout-failed',
          expected: 'a positive finite fontSize and finite RGBA color',
          hint: 'repair the GlyphText component values',
        });
      const layer = world.get(entity, Layer);
      renderables.push(
        derivedRenderableSnapshot(entity, matrix, visible, layer.ok ? layer.value.value : 0, {
          glyph: {
            font: glyph.fontHandle,
            text: glyph.text,
            size: glyph.fontSize,
            worldOriented: glyph.worldOriented,
            color: [
              glyph.color[0] ?? 1,
              glyph.color[1] ?? 1,
              glyph.color[2] ?? 1,
              glyph.color[3] ?? 1,
            ],
          },
        }),
      );
    },
  );
}
