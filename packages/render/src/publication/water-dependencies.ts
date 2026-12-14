import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import { WaterRenderSource } from '@forgeax/engine-scene/internal';

const NONE: readonly number[] = Object.freeze([]);

/**
 * The assets a World's water bodies resolved by GUID: cooked mesh outputs, materials and
 * textures. The Water Scene plugin loads them itself, so the registry does not record them as
 * dependencies of the body asset and no replicated row names them; publication holds them here
 * so a receiver's own water reconcile finds them.
 */
export class WaterPublicationDependencies {
  private generation = -1;
  private unresolved = false;
  private held: readonly number[] = NONE;

  constructor(
    private readonly world: World,
    private readonly assets: AssetRegistry,
  ) {}

  /** Rebuilt when the water scene changes, or while a named dependency is still loading. */
  handles(): readonly number[] {
    if (!this.world.hasResource(WaterRenderSource)) {
      this.generation = -1;
      this.held = NONE;
      return NONE;
    }
    const water = this.world.getResource(WaterRenderSource);
    if (water.sceneGeneration === this.generation && !this.unresolved) return this.held;
    const handles = new Set<number>();
    let unresolved = false;
    for (const guid of water.dependencyGuids()) {
      const handle = runtimeAssetReference(this.assets, guid);
      if (handle !== undefined && this.assets.validate(handle).ok) handles.add(handle as number);
      else unresolved = true;
    }
    this.generation = water.sceneGeneration;
    this.unresolved = unresolved;
    this.held = [...handles];
    return this.held;
  }
}
