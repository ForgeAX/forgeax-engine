import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { AssetContentLease } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import { PhysicsWorldResource } from '@forgeax/engine-physics';
import { MeshFilter, MeshRenderer, type Renderer } from '@forgeax/engine-render';
import type { SourceViewPreparation } from '@forgeax/engine-render/internal';
import {
  StagedMeshSourceError,
  type StagedMeshSourceStatus,
} from '@forgeax/engine-runtime/internal/publication';
import type { SceneRosterObservation } from '@forgeax/engine-scene/internal';
import { err, ok } from '@forgeax/engine-types';
import { AppLevelOwner } from './app-level-owner';
import {
  type CandidateRenderHost,
  type CandidateRenderSource,
  PREPARED_MEMBERS_PER_STEP,
} from './candidate-render-source';

function createKernelLocalLevelRenderHost(renderer: Renderer, world: World): CandidateRenderHost {
  const isAlive = () => renderer.state() === 'alive';
  return {
    current: isAlive,
    beginStagedGroup(initialObservation: SceneRosterObservation, content: AssetContentLease) {
      if (!isAlive()) return err(new StagedMeshSourceError({ reason: 'session' }));
      let observation = initialObservation;
      let phase: StagedMeshSourceStatus['phase'] = 'extracting';
      let retired = false;
      const memberCount = observation.members.length;
      const hasRasterRows = observation.members.some(
        (entity) =>
          !observation.isAuthorDisabled(entity) &&
          world.hasComponent(entity, MeshFilter) &&
          world.hasComponent(entity, MeshRenderer),
      );
      const isSourceCurrent = () =>
        !retired && isAlive() && observation.isCurrent() && content.matchesCurrent();
      const status = (): StagedMeshSourceStatus => ({
        phase,
        members: memberCount,
        admitted: phase === 'resident-input' ? memberCount : 0,
        reserved: phase === 'resident-input' ? memberCount : 0,
      });
      const source: CandidateRenderSource = {
        hasRasterRows,
        step() {
          if (retired || !isSourceCurrent()) {
            phase = 'failed';
            return err(new StagedMeshSourceError({ reason: 'source' }));
          }
          phase = 'resident-input';
          return ok(status());
        },
        acceptSource(next: SceneRosterObservation) {
          if (retired || !isAlive()) return err(new StagedMeshSourceError({ reason: 'closed' }));
          observation = next;
          return ok(undefined);
        },
        setActive() {
          if (retired || !isAlive()) return err(new StagedMeshSourceError({ reason: 'closed' }));
          return ok(undefined);
        },
        isCurrent: isSourceCurrent,
        retireStep() {
          retired = true;
          phase = 'retired';
          return ok(status());
        },
        inspect: status,
      };
      const prepareViews = (current: () => boolean): SourceViewPreparation => {
        // Upload what the members draw with before activation, so their first frame only
        // selects resident meshes, materials and textures.
        const generator = (function* () {
          let prepared = 0;
          for (const entity of observation.members) {
            if (
              observation.isAuthorDisabled(entity) ||
              !world.hasComponent(entity, MeshFilter) ||
              !world.hasComponent(entity, MeshRenderer)
            )
              continue;
            renderer.prepareEntityResidency(world, entity);
            if (++prepared % PREPARED_MEMBERS_PER_STEP === 0) yield;
          }
        })();
        return Object.assign(generator, {
          isCurrent: () => !retired && isAlive() && current(),
          isObsolete: () => false,
          retire: async () => ok(undefined),
        }) as unknown as SourceViewPreparation;
      };
      return ok({ source, prepareViews });
    },
  };
}

export function createLocalLevelOwner(
  world: World,
  assets: AssetRegistry | undefined,
  renderer: Renderer,
  now: () => number,
  stopped: () => boolean,
): AppLevelOwner {
  let kernelHost: CandidateRenderHost | undefined;
  return new AppLevelOwner({
    world,
    assets,
    now,
    stopped,
    render: () => {
      if (kernelHost !== undefined) return kernelHost;
      kernelHost = createKernelLocalLevelRenderHost(renderer, world);
      return kernelHost;
    },
    physics: () =>
      world.hasResource(PhysicsWorldResource) ? world.getResource(PhysicsWorldResource) : undefined,
    disposeOwnedPhysics: () => {
      if (!world.hasResource(PhysicsWorldResource)) return;
      const physics = world.getResource(PhysicsWorldResource);
      if (
        physics !== undefined &&
        physics !== null &&
        typeof (physics as { dispose?: unknown }).dispose === 'function'
      )
        (physics as { dispose(): void }).dispose();
    },
  });
}

/** Bootstraps the same owner before game plugins start and binds its App clock afterward. */
export function stageLocalAppLevels(
  world: World,
  assets: AssetRegistry | undefined,
  renderer: Renderer,
) {
  let clock: () => number;
  let stopped = () => false;
  return {
    owner: createLocalLevelOwner(
      world,
      assets,
      renderer,
      () => clock(),
      () => stopped(),
    ),
    bind(now: () => number, isStopped: () => boolean): void {
      clock = now;
      stopped = isStopped;
    },
  };
}
