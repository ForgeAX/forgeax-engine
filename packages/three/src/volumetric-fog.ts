import type { EntityHandle } from '@forgeax/engine-ecs';
import { VolumetricFog, VolumetricFogSamplingValue } from '@forgeax/engine-render';
import type { Scene } from 'three/src/Three.Core.js';
import type { SceneProjection } from './scene';
import {
  copyAndValidateThreeVolumetricFog,
  type ThreeVolumetricFogOptions,
} from './volumetric-fog-validate';

export { copyAndValidateThreeVolumetricFog, type ThreeVolumetricFogOptions };

export class ThreeVolumetricFogProjection {
  private readonly settings = new WeakMap<Scene, readonly ThreeVolumetricFogOptions[]>();
  private scene: Scene | undefined;
  private epoch = -1;
  private readonly owners = new Map<
    ThreeVolumetricFogOptions,
    {
      readonly light: EntityHandle;
      readonly entity: EntityHandle;
    }
  >();

  constructor(private readonly projection: SceneProjection) {}

  configure(scene: Scene, settings: readonly ThreeVolumetricFogOptions[]): void {
    const copied = copyAndValidateThreeVolumetricFog(settings);
    if (this.scene === scene) this.clear();
    if (copied.length === 0) this.settings.delete(scene);
    else this.settings.set(scene, copied);
  }

  /** After source sync; moving an existing light requires no medium writes. */
  sync(scene: Scene | undefined): void {
    if (this.scene !== scene) {
      this.clear();
      this.scene = scene;
    }
    const settings = scene === undefined ? undefined : this.settings.get(scene);
    if (settings === undefined) return;
    const { world } = this.projection;
    if (this.epoch === world.getStructureEpoch()) return;
    for (const medium of settings) {
      const light = this.projection.entityFor(medium.light);
      const previous = this.owners.get(medium);
      if (previous !== undefined && previous.light === light) continue;
      if (previous !== undefined) {
        world.despawn(previous.entity).unwrap();
        this.owners.delete(medium);
      }
      if (light === undefined) continue;
      const entity = world
        .spawn({
          component: VolumetricFog,
          data: {
            light,
            boundsMin: medium.bounds.min,
            boundsMax: medium.bounds.max,
            extinction: medium.extinction,
            albedo: medium.albedo,
            emission: medium.emission,
            anisotropy: medium.anisotropy,
            maxDistance: medium.maxDistance,
            sampling: VolumetricFogSamplingValue.uniform,
          },
        })
        .unwrap();
      this.owners.set(medium, { light, entity });
    }
    this.epoch = world.getStructureEpoch();
  }

  clear(): void {
    for (const { entity } of this.owners.values()) this.projection.world.despawn(entity).unwrap();
    this.owners.clear();
    this.scene = undefined;
    this.epoch = -1;
  }
}
