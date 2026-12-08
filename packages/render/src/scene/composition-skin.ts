import { createPresentationMatrixReader } from '@forgeax/engine-scene/internal';
import type { SkeletonAsset } from '@forgeax/engine-types';
import type { GpuInputArena } from '../gpu-input-arena';
import type { RenderResourceScope } from '../publication/resource-scope';
import { slotContent } from './mesh-draw';
import type { RenderSceneApplyResult } from './render-scene-types';
import type { SceneSlotFrame } from './scene-slots';
import { SkinSceneInputs } from './skin-scene-inputs';

/** The composition facts Skin adoption reads; the Scene owns the entry. */
export interface SkinCompositionEntry {
  skin: SkinSceneInputs | undefined;
  readonly source: RenderResourceScope;
  jointMatrices?: ReturnType<typeof createPresentationMatrixReader>;
  readonly projection: { slotsSnapshot(): SceneSlotFrame };
}

export interface SkinCompositionHost {
  inputArena(): GpuInputArena;
  /** Drop the accepted composition so the next frame rebuilds from complete sources. */
  abandon(): void;
}

/**
 * Adopts Scene, joint and Skeleton changes into one composition's shared Skin
 * root. Any adoption failure retires the whole root and composition together;
 * no partially adopted pose survives.
 */
export class CompositionSkinAdoption {
  constructor(private readonly host: SkinCompositionHost) {}

  private run(entry: SkinCompositionEntry, action: () => void): void {
    try {
      action();
    } catch (cause) {
      this.fail(entry, cause);
    }
  }

  fail(entry: SkinCompositionEntry, cause: unknown): never {
    const skin = entry.skin;
    entry.skin = undefined;
    const failures = [cause];
    for (const step of [() => this.host.abandon(), () => skin?.dispose()]) {
      try {
        step();
      } catch (cleanup) {
        failures.push(cleanup);
      }
    }
    if (failures.length > 1)
      throw new AggregateError(failures, 'Skin adoption and retirement failed', { cause });
    throw cause;
  }

  apply(entry: SkinCompositionEntry, delta: RenderSceneApplyResult): void {
    this.run(entry, () => {
      if (
        entry.skin === undefined &&
        [delta.createdSlots, delta.contentUpdatedSlots, delta.recreatedSlots].some((slots) =>
          slots.some((slot) => slotContent(slot).skinBinding !== undefined),
        )
      ) {
        entry.skin = new SkinSceneInputs(this.host.inputArena(), (handle) => {
          const definition = entry.source?.resolveAsset<SkeletonAsset>(handle);
          return definition?.ok && definition.value.kind === 'skeleton'
            ? definition.value
            : undefined;
        });
      }
      entry.skin?.apply(delta);
    });
  }

  /** Reads the same presentation matrix as every other render extraction. */
  joints(entry: SkinCompositionEntry, entities: Iterable<number>): void {
    this.run(entry, () => {
      const skin = entry.skin,
        world = entry.source?.world;
      if (skin === undefined || world === undefined) return;
      entry.jointMatrices ??= createPresentationMatrixReader(world);
      entry.jointMatrices.visit(entities, skin.hasJoint, skin.joint);
    });
  }

  /** Published receiver rows: baseline/retired joints clear before known rows adopt. */
  published(
    entry: SkinCompositionEntry,
    baseline: boolean,
    retired: Iterable<number>,
    rows: Iterable<number>,
    entities: Uint32Array,
    transforms: Float32Array,
  ): void {
    this.run(entry, () => {
      const skin = entry.skin;
      if (skin === undefined) return;
      if (baseline) for (const joint of skin.firstJoints() ?? []) skin.joint(joint, undefined);
      for (const joint of retired) skin.joint(joint, undefined);
      skin.publishedJoints(rows, entities, transforms);
    });
  }

  skeleton(
    entry: SkinCompositionEntry,
    handle: number,
    definition: SkeletonAsset | undefined,
  ): void {
    this.run(entry, () => entry.skin?.skeletonChanged(handle, definition));
  }

  initializeJoints(entry: SkinCompositionEntry): void {
    const first = entry.skin?.firstJoints();
    if (first !== undefined && first.size > 0) this.joints(entry, first);
  }
}
