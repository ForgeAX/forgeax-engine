import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import { WaterRenderSource } from '@forgeax/engine-scene/internal';

const NONE: readonly number[] = Object.freeze([]);
export class WaterPublicationDependencies {
  private generation = -1;
  private unresolved = false;
  private held: readonly number[] = NONE;
  constructor(
    private readonly world: World,
    private readonly assets: AssetRegistry,
  ) {}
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
