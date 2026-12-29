import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { Disabled, World } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  installPhysicsDomainHooks,
  RigidBody,
  type StaticPhysicsGroup,
  type StaticPhysicsGroupOwner,
  StaticResidencyError,
  type StaticResidencyStatus,
} from '@forgeax/engine-physics';
import type {
  SourceViewPreparation,
  StagedMeshSourceStatus,
} from '@forgeax/engine-runtime/internal/publication';
import { sceneAssetContribution } from '@forgeax/engine-scene';
import { err, ok, type SceneAsset } from '@forgeax/engine-types';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { AppLevelOwner } from '../levels/app-level-owner';
import type { CandidateRenderHost, CandidateRenderSource } from '../levels/candidate-render-source';
import { LEVEL_STREAMING_SOURCE_COMPONENTS } from '../levels/source-preflight';

function makeRenderHost(): CandidateRenderHost {
  return {
    current: () => true,
    beginStagedGroup(observation) {
      let phase: StagedMeshSourceStatus['phase'] = 'extracting';
      const status = (): StagedMeshSourceStatus => ({
        phase,
        members: observation.members.length,
        admitted: phase === 'resident-input' ? observation.members.length : 0,
        reserved: phase === 'resident-input' ? observation.members.length : 0,
      });
      const source: CandidateRenderSource = {
        hasRasterRows: false,
        step() {
          phase = 'resident-input';
          return ok(status());
        },
        acceptSource() {
          return ok(undefined);
        },
        setActive() {
          return ok(undefined);
        },
        isCurrent: () => phase !== 'retired',
        retireStep() {
          phase = 'retired';
          return ok(status());
        },
        inspect: status,
      };
      const prepareViews = (): SourceViewPreparation =>
        Object.assign((function* () {})(), {
          isCurrent: () => true,
          isObsolete: () => false,
          retire: async () => ok(undefined),
        }) as unknown as SourceViewPreparation;
      return ok({ source, prepareViews });
    },
  };
}

function makeScene(assets: AssetRegistry, withCollider: boolean) {
  const components: Record<string, unknown> = {
    Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
  };
  if (withCollider) {
    components.Collider = { shape: ColliderShapeValue.cuboid, halfExtents: [1, 1, 1] };
  }
  return assets
    .create<SceneAsset>({
      kind: 'scene',
      entities: {
        floor: { components },
      },
    } as SceneAsset)
    .unwrap();
}

function makeWorld(withCollider: boolean) {
  const assets = new AssetRegistry();
  assets.installDecoder(sceneAssetContribution.kind, sceneAssetContribution.decoder);
  const world = new World({ assets });
  for (const component of [...LEVEL_STREAMING_SOURCE_COMPONENTS, Collider, RigidBody])
    world.components.register(component).unwrap();
  const scene = makeScene(assets, withCollider);
  return { assets, world, scene };
}

function createFakeStaticPhysicsSolver(options: { failDeactivate?: boolean } = {}) {
  const beginCalls: number[] = [];
  let retiredCount = 0;
  let prepareSteps = 0;
  const dispose = vi.fn();

  const solver: StaticPhysicsGroupOwner & { dispose: ReturnType<typeof vi.fn> } = {
    dispose,
    beginStaticResidency(_world, members) {
      beginCalls.push(members.length);
      let phase: StaticResidencyStatus['phase'] = 'preparing';
      let participation: StaticResidencyStatus['participation'] = 'inactive';
      const group: StaticPhysicsGroup = {
        isCurrent: () => phase === 'prepared' || phase === 'active',
        prepareStep() {
          prepareSteps += 1;
          phase = 'prepared';
          return ok({ phase, participation, prepared: members.length, remaining: 0 });
        },
        accept(active, acceptSource) {
          if (!active && options.failDeactivate) {
            return err(
              new StaticResidencyError('static-residency-fault', { reason: 'simulated fault' }),
            );
          }
          const src = acceptSource();
          if (!src.ok) {
            return err(
              new StaticResidencyError('static-residency-invalid', { reason: 'source failed' }),
            );
          }
          participation = active ? 'active' : 'inactive';
          phase = active ? 'active' : 'prepared';
          return ok(undefined);
        },
        retireStep() {
          retiredCount += 1;
          phase = 'retired';
          participation = 'inactive';
          return ok({ phase, participation, prepared: 0, remaining: 0 });
        },
        inspect: () => ({ phase, participation, prepared: members.length, remaining: 0 }),
      };
      return ok(group);
    },
  };

  return {
    solver,
    dispose,
    get beginCalls() {
      return beginCalls;
    },
    get retiredCount() {
      return retiredCount;
    },
    get prepareSteps() {
      return prepareSteps;
    },
  };
}

describe('AppLevelOwner static physics group ownership protocol (03 + 10)', () => {
  beforeAll(() => {
    installPhysicsDomainHooks();
  });
  it('creates no static physics group when a level has no colliders, even with an unsupported solver', async () => {
    const { assets, world, scene } = makeWorld(false);
    const unsupportedSolver = { dispose: vi.fn() };
    let stopped = false;
    const owner = new AppLevelOwner({
      world,
      assets,
      render: makeRenderHost,
      now: () => 0,
      physics: () => unsupportedSolver,
      stopped: () => stopped,
    });

    const candidate = owner.create(scene).unwrap();
    for (let i = 0; i < 32 && candidate.phase !== 'prepared'; i++) owner.step(100);
    expect(candidate.phase).toBe('prepared');

    candidate.target('active').unwrap();
    owner.beginFrame(true);
    world.update(1 / 60).unwrap();
    expect(candidate.phase).toBe('active');

    stopped = true;
    await owner.closeStopped();
    expect(unsupportedSolver.dispose).not.toHaveBeenCalled();
    assets.dispose();
  });

  it('fails before mutating level participation when colliders require an unsupported solver', async () => {
    const { assets, world, scene } = makeWorld(true);
    const unsupportedSolver = { dispose: vi.fn() };
    let stopped = false;
    const owner = new AppLevelOwner({
      world,
      assets,
      render: makeRenderHost,
      now: () => 0,
      physics: () => unsupportedSolver,
      stopped: () => stopped,
    });

    const observedPhases: string[] = [];
    const candidate = owner
      .create(scene, (status) => {
        if (status.ok) observedPhases.push(status.value.phase);
        else observedPhases.push(`err:${status.error.detail.phase}`);
      })
      .unwrap();
    for (
      let i = 0;
      i < 32 && candidate.phase !== 'retired' && candidate.phase !== 'prepared';
      i++
    ) {
      owner.step(100);
    }
    expect(candidate.phase).toBe('retired');
    expect(observedPhases).not.toContain('prepared');
    expect(observedPhases).not.toContain('active');
    expect(owner.inspect().failure?.cause).toBeInstanceOf(StaticResidencyError);
    expect(candidate.inspect().needsStop).toBe(false);
    // Zero level entities remain active or alive in the world.
    for (const member of candidate.members) {
      expect(world.hasComponent(member, Disabled)).toBe(false);
    }

    stopped = true;
    await owner.closeStopped();
    expect(unsupportedSolver.dispose).not.toHaveBeenCalled();
    assets.dispose();
  });

  it('uses StaticPhysicsGroupOwner capability without Rapier class identity and retires cleanly on cancel', async () => {
    const { assets, world, scene } = makeWorld(true);
    const custom = createFakeStaticPhysicsSolver();
    let stopped = false;
    const owner = new AppLevelOwner({
      world,
      assets,
      render: makeRenderHost,
      now: () => 0,
      physics: () => custom.solver,
      stopped: () => stopped,
    });

    const candidate = owner.create(scene).unwrap();
    for (let i = 0; i < 32 && candidate.phase !== 'prepared'; i++) owner.step(100);
    expect(candidate.phase).toBe('prepared');
    expect(custom.beginCalls).toEqual([1]);
    expect(custom.prepareSteps).toBe(1);

    // Cancel before activation: staged static group retires cleanly without disposing solver.
    candidate.target('unloaded').unwrap();
    for (let i = 0; i < 32 && candidate.phase !== 'retired'; i++) owner.step(100);
    expect(candidate.phase).toBe('retired');
    expect(custom.retiredCount).toBe(1);
    expect(custom.dispose).not.toHaveBeenCalled();

    stopped = true;
    await owner.closeStopped();
    expect(custom.dispose).not.toHaveBeenCalled();
    assets.dispose();
  });

  it('never disposes a borrowed solver when deactivation fails during closeStopped', async () => {
    const { assets, world, scene } = makeWorld(true);
    const borrowed = createFakeStaticPhysicsSolver({ failDeactivate: true });
    let stopped = false;
    const owner = new AppLevelOwner({
      world,
      assets,
      render: makeRenderHost,
      now: () => 0,
      physics: () => borrowed.solver,
      stopped: () => stopped,
    });

    const candidate = owner.create(scene).unwrap();
    for (let i = 0; i < 32 && candidate.phase !== 'prepared'; i++) owner.step(100);
    candidate.target('active').unwrap();
    owner.beginFrame(true);
    world.update(1 / 60).unwrap();
    expect(candidate.phase).toBe('active');

    stopped = true;
    // Deactivation fails, leaving candidate unable to retire cleanly; borrowed solver MUST NOT be disposed!
    await expect(owner.closeStopped()).rejects.toThrow();
    expect(borrowed.dispose).not.toHaveBeenCalled();
    assets.dispose();
  });
});
