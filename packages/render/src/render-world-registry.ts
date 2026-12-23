import type { Component, World } from '@forgeax/engine-ecs';

const registeredExtensionComponents = new Map<string, Component>();
let sortedExtensionComponents: readonly Component[] = Object.freeze([]);
let extensionRevision = 0;

export function registerRenderWorldComponents(components: readonly Component[]): void {
  let changed = false;
  for (const component of components) {
    const existing = registeredExtensionComponents.get(component.name);
    if (existing === component) continue;
    if (existing !== undefined && existing !== component) {
      throw new Error(`Duplicate render world component registration: ${component.name}`);
    }
    registeredExtensionComponents.set(component.name, component);
    changed = true;
  }
  if (changed) {
    sortedExtensionComponents = Object.freeze(
      [...registeredExtensionComponents.values()].sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      ),
    );
    extensionRevision++;
  }
}

export function getRegisteredRenderWorldExtensionComponents(): readonly Component[] {
  return sortedExtensionComponents;
}

export function getRegisteredRenderWorldExtensionRevision(): number {
  return extensionRevision;
}

export type RenderWorldAssetDependencyCollector = (world: World, into: Set<number>) => void;

const assetDependencyCollectors = new Set<RenderWorldAssetDependencyCollector>();

export function registerRenderWorldAssetDependencyCollector(
  collector: RenderWorldAssetDependencyCollector,
): void {
  assetDependencyCollectors.add(collector);
}

export function collectRenderWorldAssetDependencies(world: World, into: Set<number>): void {
  for (const collector of assetDependencyCollectors) {
    collector(world, into);
  }
}
