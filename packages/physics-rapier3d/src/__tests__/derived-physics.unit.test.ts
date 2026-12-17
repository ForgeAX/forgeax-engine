import { World } from '@forgeax/engine-ecs';
import { vec3 } from '@forgeax/engine-math';
import { RigidBody, RigidBodyTypeValue, registerPhysicsComponents } from '@forgeax/engine-physics';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { type AssetHandle, err, ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { boxPoints } from '../../../../scripts/test/convex-geometry-fixture.mjs';
import { createRapier3DPhysicsWorld } from '../rapier-physics-world-3d';
import { loadRapier3D, type Rapier3DModule } from '../wasm-loader';
import { describeDualBackend } from './support/dual-backend.js';

describeDualBackend('derived-physics', () => {
  function requiredFixtureValue<T>(value: T | null | undefined): T {
    if (value === undefined || value === null) throw new Error('Required fixture value is missing');
    return value;
  }

  function compoundCandidate(entity: number, revision: number, worldIdentity?: object) {
    return {
      entity,
      revision,
      sourceKey: `body:${entity}`,
      ...(worldIdentity === undefined ? {} : { worldIdentity }),
      shapes: [
        {
          id: 'left',
          revision,
          kind: 'convex-compound' as const,
          pieces: [boxPoints([-1, 0, 0], [1, 1, 1])],
          origin: [0, 0, 0] as const,
        },
        {
          id: 'right',
          revision,
          kind: 'convex-compound' as const,
          pieces: [boxPoints([0, 0, 0], [1, 1, 1])],
          origin: [2, 0, 0] as const,
        },
      ],
      bodyType: 'dynamic' as const,
      massProperties: {
        mode: 'explicit' as const,
        mass: 2,
        centerOfMass: [0.25, 0, 0] as const,
        principalInertia: [1, 1, 1] as const,
      },
      velocityPolicy: 'preserve' as const,
    };
  }

  function addBody(
    pw: ReturnType<typeof createRapier3DPhysicsWorld>,
    entity: number,
    position: [number, number, number],
    rotation: readonly [number, number, number, number] = [0, 0, 0, 1],
  ) {
    pw.ensureBody(
      entity,
      {
        position: { x: position[0], y: position[1], z: position[2] },
        rotation: { x: rotation[0], y: rotation[1], z: rotation[2], w: rotation[3] },
        scale: { x: 1, y: 1, z: 1 },
      },
      {
        type: 1,
        mass: 1,
        linearDamping: 0,
        angularDamping: 0,
        gravityScale: 0,
        ccdEnabled: 0,
      },
      {
        shape: 0,
        mesh: 0 as AssetHandle<'mesh'>,
        halfExtents: [0.25, 0.25, 0.25],
        radius: 0.25,
        halfHeight: 0.25,
        friction: 0.5,
        restitution: 0,
        density: 1,
        isSensor: false,
        collisionGroups: 0xffffffff,
        solverGroups: 0xffffffff,
      },
    );
  }

  describe('complete derived admission projection', () => {
    it.each([
      'publish',
      'cancel',
      'dispose',
    ] as const)('copies candidate geometry only when inspected, independently of %s', async (finish) => {
      const module = await loadRapier3D();
      if ('code' in module) throw module;
      const physics = createRapier3DPhysicsWorld(module);
      const writes = vi.spyOn(Float32Array.prototype, 'set');
      try {
        addBody(physics, 7, [0, 0, 0]);
        const source = compoundCandidate(7, 1);
        const expected = source.shapes.map((shape) =>
          shape.pieces.map((piece) => Array.from(piece)),
        );
        const candidate = physics.prepareDerivedShapeCandidate(source).unwrap();
        for (const shape of source.shapes) for (const piece of shape.pieces) piece.fill(999);
        const preparedWrites = writes.mock.calls.length;
        expect(candidate.input.entity).toBe(7);
        expect(candidate.input.revision).toBe(1);
        expect(writes.mock.calls.length).toBe(preparedWrites);
        if (finish === 'publish') {
          physics.admitDerivedShapeCandidate(candidate).unwrap();
          physics.step(1 / 60);
        } else if (finish === 'cancel') physics.cancelDerivedShapeCandidate(candidate).unwrap();
        else physics.dispose();
        const beforeInspection = writes.mock.calls.length;
        const inspected = candidate.input.shapes;
        expect(writes.mock.calls.length).toBeGreaterThan(beforeInspection);
        const inspectedWrites = writes.mock.calls.length;
        expect(candidate.input.shapes).toBe(inspected);
        expect(writes.mock.calls.length).toBe(inspectedWrites);
        expect(
          inspected.map((shape) =>
            shape.kind === 'convex-compound' ? shape.pieces.map((piece) => Array.from(piece)) : [],
          ),
        ).toEqual(expected);
        for (const shape of inspected)
          if (shape.kind === 'convex-compound') for (const piece of shape.pieces) piece.fill(-999);
      } finally {
        writes.mockRestore();
        physics.dispose();
      }
    });

    async function fixture() {
      const module = await loadRapier3D();
      if ('code' in module) throw module;
      const physics = createRapier3DPhysicsWorld(module);
      for (const entity of [1, 2, 3]) addBody(physics, entity, [entity * 10, 0, 0]);
      const initial = physics
        .prepareDerivedShapeCandidates([1, 2, 3].map((entity) => compoundCandidate(entity, 1)))
        .unwrap();
      physics.admitDerivedShapeCandidates(initial).unwrap();
      physics.step(1 / 60);
      return physics;
    }

    it('retains a newer queued revision when a complete batch submits an older member', async () => {
      const physics = await fixture();
      try {
        const incoming = physics
          .prepareDerivedShapeCandidates([compoundCandidate(1, 2), compoundCandidate(2, 2)])
          .unwrap();
        const newer = physics.prepareDerivedShapeCandidate(compoundCandidate(2, 3)).unwrap();
        physics.admitDerivedShapeCandidate(newer).unwrap();
        const commit = vi.fn(() => ok(undefined));
        expect(physics.admitDerivedShapeCandidates(incoming, commit)).toMatchObject({
          ok: false,
          error: { code: 'derived-candidate-stale' },
        });
        physics.step(1 / 60);
        expect(commit).not.toHaveBeenCalled();
        expect(physics.getDerivedPublication(1)?.revision).toBe(1);
        expect(physics.getDerivedPublication(2)?.revision).toBe(3);
      } finally {
        physics.dispose();
      }
    });
  });

  /** Public-module fixture: inject a failure only after native mass mutation. */
  function rapierWithMassFailure(RAPIER: Rapier3DModule): Rapier3DModule {
    const OriginalWorld = RAPIER.World;
    function FaultWorld(gravity: unknown) {
      const world = new OriginalWorld(gravity);
      const createRigidBody = world.createRigidBody.bind(world);
      world.createRigidBody = (descriptor: unknown) => {
        const body = createRigidBody(descriptor);
        const setAdditionalMassProperties = body.setAdditionalMassProperties.bind(body);
        let inject = true;
        body.setAdditionalMassProperties = (...args: unknown[]) => {
          setAdditionalMassProperties(...args);
          if (inject) {
            inject = false;
            throw new Error('injected failure after native mass mutation');
          }
        };
        return body;
      };
      return world;
    }
    return { ...RAPIER, World: FaultWorld };
  }

  function rapierWithCreationCounter(RAPIER: Rapier3DModule) {
    const counts = { rigidBodies: 0, colliders: 0 };
    const OriginalWorld = RAPIER.World;
    function CountingWorld(gravity: unknown) {
      const world = new OriginalWorld(gravity);
      const createRigidBody = world.createRigidBody.bind(world);
      world.createRigidBody = (descriptor: unknown) => {
        counts.rigidBodies += 1;
        return createRigidBody(descriptor);
      };
      const createCollider = world.createCollider.bind(world);
      world.createCollider = (descriptor: unknown, parent?: unknown) => {
        counts.colliders += 1;
        return createCollider(descriptor, parent);
      };
      return world;
    }
    return { module: { ...RAPIER, World: CountingWorld }, counts };
  }

  describe('Rapier 3D derived convex candidates', () => {
    it('retires exact derived source resources immediately while preserving its ordinary native body and collider', async () => {
      const module = await loadRapier3D();
      if ('code' in module) throw module;
      const physics = createRapier3DPhysicsWorld(module);
      try {
        addBody(physics, 7, [0, 0, 0]);
        const ordinary = physics.raw.getRigidBody(0);
        const ordinaryHandle = ordinary.collider(0).handle;
        const ordinaryMass = ordinary.mass();
        const token = physics.prepareDerivedShapeCandidate(compoundCandidate(7, 1)).unwrap();
        physics.admitDerivedShapeCandidate(token).unwrap();
        physics.step(1 / 60);
        const publication = requiredFixtureValue(physics.getDerivedPublication(7));
        expect(physics.raw.colliders.len()).toBeGreaterThan(1);
        const replacement = physics.prepareDerivedShapeCandidate(compoundCandidate(7, 2)).unwrap();
        physics.admitDerivedShapeCandidate(replacement).unwrap();
        expect((await physics.retireDerivedSource({ ...publication })).ok).toBe(false);
        (await physics.retireDerivedSource(publication)).unwrap();
        expect(physics.getDerivedPublication(7)).toBeUndefined();
        expect(physics.getDerivedCollisionReceipt(7)).toBeUndefined();
        expect(physics.hasBody(7)).toBe(true);
        expect(physics.raw.getRigidBody(ordinary.handle)).toBe(ordinary);
        expect(physics.raw.colliders.contains(ordinaryHandle)).toBe(true);
        expect(physics.raw.colliders.len()).toBe(1);
        expect(ordinary.mass()).toBeCloseTo(ordinaryMass, 6);
        physics.step(1 / 60);
        expect(physics.getDerivedPublication(7)).toBeUndefined();
        expect((await physics.retireDerivedSource(publication)).ok).toBe(false);
      } finally {
        physics.dispose();
      }
    });

    it('cancels the first uncommitted candidate without a native tick, and refuses a replaced credential', async () => {
      const module = await loadRapier3D();
      if ('code' in module) throw module;
      const physics = createRapier3DPhysicsWorld(module);
      try {
        addBody(physics, 7, [0, 0, 0]);
        const first = physics.prepareDerivedShapeCandidate(compoundCandidate(7, 1)).unwrap();
        physics.admitDerivedShapeCandidate(first).unwrap();
        (await physics.retireDerivedSource(first)).unwrap();
        expect(physics.raw.colliders.len()).toBe(1);
        physics.step(1 / 60);
        expect(physics.getDerivedPublication(7)).toBeUndefined();
        const second = physics.prepareDerivedShapeCandidate(compoundCandidate(7, 2)).unwrap();
        physics.admitDerivedShapeCandidate(second).unwrap();
        physics.step(1 / 60);
        const old = requiredFixtureValue(physics.getDerivedPublication(7));
        const third = physics.prepareDerivedShapeCandidate(compoundCandidate(7, 3)).unwrap();
        physics.admitDerivedShapeCandidate(third).unwrap();
        physics.step(1 / 60);
        const current = requiredFixtureValue(physics.getDerivedPublication(7));
        expect((await physics.retireDerivedSource(old)).ok).toBe(false);
        expect(physics.getDerivedPublication(7)).toBe(current);
        (await physics.retireDerivedSource(current)).unwrap();
      } finally {
        physics.dispose();
      }
    });

    it('reports incomplete native retirement as a backend failure and blocks mixed state', async () => {
      const module = await loadRapier3D();
      if ('code' in module) throw module;
      const physics = createRapier3DPhysicsWorld(module);
      try {
        addBody(physics, 7, [0, 0, 0]);
        const token = physics.prepareDerivedShapeCandidate(compoundCandidate(7, 1)).unwrap();
        physics.admitDerivedShapeCandidate(token).unwrap();
        physics.step(1 / 60);
        const remove = vi.spyOn(physics.raw, 'removeCollider').mockImplementation(() => undefined);
        const result = await physics.retireDerivedSource(
          requiredFixtureValue(physics.getDerivedPublication(7)),
        );
        expect(result).toMatchObject({ ok: false, error: { code: 'derived-backend-failed' } });
        expect(physics.getDerivedPublication(7)).toBeUndefined();
        remove.mockRestore();
      } finally {
        physics.dispose();
      }
    });

    it.each([
      false,
      true,
    ])('does not inspect unrelated derived publications during terrain retirement (resolved pose: %s)', async (resolvedPose) => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      const world = new World();
      world.components.register(Transform).unwrap();
      if (resolvedPose) world.components.register(GlobalTransform).unwrap();
      const releaseComponents = registerPhysicsComponents(world);
      const entities: number[] = [];
      try {
        for (let index = 0; index < 64; index++) {
          const entity = world
            .spawn(
              { component: Transform, data: { pos: [index * 5, 0, 0] } },
              { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic } },
            )
            .unwrap();
          entities.push(entity);
          addBody(pw, entity, [index * 5, 0, 0]);
          const candidate = pw.prepareDerivedShapeCandidate(compoundCandidate(entity, 1)).unwrap();
          pw.admitDerivedShapeCandidate(candidate).unwrap();
          if (index % 16 === 15) pw.step(1 / 60);
        }
        pw.step(1 / 60);
        const publications = vi.spyOn(pw, 'getDerivedPublication');
        try {
          pw._syncFromEcs(world, Transform);
          expect(publications).not.toHaveBeenCalled();
        } finally {
          publications.mockRestore();
        }
        for (const entity of entities)
          expect(pw.getDerivedPublication(entity)?.shapeIds).toEqual(['left', 'right']);
      } finally {
        pw.dispose();
        releaseComponents();
      }
    });

    it('explicit derived sources retain their own lifecycle even when named terrain', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      const world = new World();
      world.components.register(Transform).unwrap();
      try {
        addBody(pw, 7, [0, 0, 0]);
        const input = compoundCandidate(7, 1);
        const shape = input.shapes[0];
        if (shape === undefined) throw new Error('missing fixture shape');
        const candidate = pw
          .prepareDerivedShapeCandidate({
            ...input,
            sourceKey: 'terrain:7',
            bodyType: 'static',
            shapes: [{ ...shape, id: 'terrain:7' }],
          })
          .unwrap();
        pw.admitDerivedShapeCandidate(candidate).unwrap();
        pw.step(1 / 60);
        expect(pw.getDerivedPublication(7)?.shapeIds).toEqual(['terrain:7']);
        pw._syncFromEcs(world, Transform);
        pw.step(1 / 60);
        expect(pw.getDerivedPublication(7)?.shapeIds).toEqual(['terrain:7']);
        const retirement = pw
          .prepareDerivedShapeCandidate({
            entity: 7,
            sourceKey: 'terrain:7',
            revision: 2,
            bodyType: 'static',
            shapes: [],
          })
          .unwrap();
        pw.admitDerivedShapeCandidate(retirement).unwrap();
        pw.step(1 / 60);
        expect(pw.getDerivedPublication(7)).toMatchObject({ revision: 2, shapeIds: [] });
      } finally {
        pw.dispose();
      }
    });

    it('retains immutable publication identity until a new fixed-step revision replaces it', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      try {
        pw.setGravity(vec3.create(0, 0, 0));
        addBody(pw, 7, [0, 0, 0]);
        expect(pw.getDerivedPublication(7)).toBeUndefined();
        const firstCandidate = pw.prepareDerivedShapeCandidate(compoundCandidate(7, 1)).unwrap();
        pw.admitDerivedShapeCandidate(firstCandidate).unwrap();
        pw.step(1 / 60);
        const first = pw.getDerivedPublication(7);
        if (first === undefined) throw new Error('missing first native publication');
        expect(Object.isFrozen(first)).toBe(true);
        expect(Object.isFrozen(first.shapeIds)).toBe(true);
        expect(Reflect.set(first, 'revision', 99)).toBe(false);
        expect(Reflect.set(first.shapeIds, 0, 'changed')).toBe(false);
        for (let frame = 0; frame < 60; frame += 1) {
          pw.step(1 / 60);
          expect(pw.getDerivedPublication(7)).toBe(first);
          expect(pw.getDerivedPublication(7)?.shapeIds).toBe(first.shapeIds);
        }
        const next = compoundCandidate(7, 2);
        const replacement = pw
          .prepareDerivedShapeCandidate({ ...next, shapes: next.shapes.slice(0, 1) })
          .unwrap();
        pw.admitDerivedShapeCandidate(replacement, () => {
          expect(() => pw.getDerivedPublication(7)).toThrow('derived-candidate-pending');
          return ok(undefined);
        }).unwrap();
        expect(pw.getDerivedPublication(7)).toBe(first);
        pw.step(1 / 60);
        const second = pw.getDerivedPublication(7);
        if (second === undefined) throw new Error('missing replacement native publication');
        expect(second).not.toBe(first);
        expect(second).toMatchObject({
          candidateId: replacement.candidateId,
          revision: 2,
          shapeIds: ['left'],
        });
        expect(second.fixedStep).toBeGreaterThan(first.fixedStep);
        expect(Object.isFrozen(second)).toBe(true);
        expect(Object.isFrozen(second.shapeIds)).toBe(true);
        expect(pw.getDerivedPublication(7)).toBe(second);
        expect(first).toMatchObject({
          candidateId: firstCandidate.candidateId,
          revision: 1,
          fixedStep: 1,
          shapeIds: ['left', 'right'],
        });
      } finally {
        pw.dispose();
      }
      expect(() => pw.getDerivedPublication(7)).toThrow('cannot run on a disposed instance');
    });

    it('does not expose a retained publication while native recovery is required', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      try {
        addBody(pw, 7, [0, 0, 0]);
        const firstCandidate = pw.prepareDerivedShapeCandidate(compoundCandidate(7, 1)).unwrap();
        pw.admitDerivedShapeCandidate(firstCandidate).unwrap();
        pw.step(1 / 60);
        const first = pw.getDerivedPublication(7);
        if (first === undefined) throw new Error('missing first native publication');
        pw.admitDerivedShapeCandidate(
          pw.prepareDerivedShapeCandidate(compoundCandidate(7, 2)).unwrap(),
          () => {
            throw new Error('uncertain geometry commit');
          },
        ).unwrap();
        pw.step(1 / 60);
        expect(pw.getDerivedRecoveryState()).toBe('rebuild-required');
        expect(pw.getDerivedPublication(7)).toBeUndefined();
        expect(first).toMatchObject({
          candidateId: firstCandidate.candidateId,
          revision: 1,
          shapeIds: ['left', 'right'],
        });
        expect(Object.isFrozen(first)).toBe(true);
        expect(Object.isFrozen(first.shapeIds)).toBe(true);
      } finally {
        pw.dispose();
      }
    });

    it('rejects nonfinite geometry before creating candidate resources', async () => {
      const source = await loadRapier3D();
      if ('code' in source) throw source;
      const instrumented = rapierWithCreationCounter(source);
      const pw = createRapier3DPhysicsWorld(instrumented.module);
      try {
        pw.setGravity(vec3.create(0, 0, 0));
        addBody(pw, 7, [0, 0, 0]);
        const before = { ...instrumented.counts };
        const result = pw.prepareDerivedShapeCandidate({
          entity: 7,
          revision: 1,
          sourceKey: 'body:7',
          shapes: [
            {
              kind: 'convex-compound',
              id: 'body:7',
              revision: 1,
              pieces: [boxPoints([Number.NaN, 0, 0], [1, 1, 1])],
            },
          ],
        });
        expect(result).toMatchObject({
          ok: false,
          error: {
            code: 'derived-shape-invalid',
            detail: { shapeId: 'body:7' },
          },
        });
        expect(instrumented.counts).toEqual(before);
      } finally {
        pw.dispose();
      }
    });

    it('clears one derived shape set in the same group that replaces its successor', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      try {
        pw.setGravity(vec3.create(0, 0, 0));
        for (const entity of [7, 8]) {
          addBody(pw, entity, [(entity - 7) * 10, 0, 0]);
          pw.admitDerivedShapeCandidate(
            pw.prepareDerivedShapeCandidate(compoundCandidate(entity, 1)).unwrap(),
          ).unwrap();
        }
        pw.step(1 / 60);
        const ray = () => pw.raycast(vec3.create(-0.5, 0.5, 3), vec3.create(0, 0, -1), 5);
        expect(ray()?.entity).toBe(7);
        const removed = pw
          .prepareDerivedShapeCandidate({ entity: 7, revision: 2, sourceKey: 'body:7', shapes: [] })
          .unwrap();
        const successor = pw.prepareDerivedShapeCandidate(compoundCandidate(8, 2)).unwrap();
        pw.admitDerivedShapeCandidates([removed, successor]).unwrap();
        expect(ray()?.entity).toBe(7);
        pw.step(1 / 60);
        expect(ray()).toBeUndefined();
        expect(pw.getDerivedPublication(7)).toMatchObject({ revision: 2, shapeIds: [] });
        expect(pw.getDerivedPublication(8)?.revision).toBe(2);
        expect(pw.hasBody(7)).toBe(true); // ECS still owns body removal.
      } finally {
        pw.dispose();
      }
    });

    it.each([
      'cancel',
      'despawn',
    ] as const)('releases the whole queued group after one member %s', async (action) => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      try {
        for (const entity of [7, 8]) addBody(pw, entity, [(entity - 7) * 10, 0, 0]);
        const candidates = [7, 8].map((entity) =>
          pw.prepareDerivedShapeCandidate(compoundCandidate(entity, 1)).unwrap(),
        );
        pw.admitDerivedShapeCandidates(candidates).unwrap();
        const first = candidates[0];
        if (first === undefined) throw new Error('missing first fixture candidate');
        if (action === 'cancel') pw.cancelDerivedShapeCandidate(first).unwrap();
        else pw.removeEntity(7);
        pw.step(1 / 60);
        expect(pw.getDerivedPublication(8)).toBeUndefined();
        // A stranded member would retain the per-body pending lock here.
        const retry = pw.prepareDerivedShapeCandidate(compoundCandidate(8, 2)).unwrap();
        pw.admitDerivedShapeCandidate(retry).unwrap();
        pw.step(1 / 60);
        expect(pw.getDerivedPublication(8)?.revision).toBe(2);
      } finally {
        pw.dispose();
      }
    });

    it.each([
      'refuse',
      'throw',
    ] as const)('treats a batch geometry %s as a group-wide outcome', async (action) => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      try {
        for (const entity of [7, 8]) {
          addBody(pw, entity, [(entity - 7) * 10, 0, 0]);
          pw.admitDerivedShapeCandidate(
            pw.prepareDerivedShapeCandidate(compoundCandidate(entity, 1)).unwrap(),
          ).unwrap();
        }
        pw.step(1 / 60);
        const candidates = [7, 8].map((entity) =>
          pw.prepareDerivedShapeCandidate(compoundCandidate(entity, 2)).unwrap(),
        );
        pw.admitDerivedShapeCandidates(candidates, () => {
          if (action === 'throw') throw new Error('uncertain consumer write');
          return err(new Error('consumer refused without writes'));
        }).unwrap();
        pw.step(1 / 60);
        for (const entity of [7, 8]) {
          expect(pw.getDerivedFailure(entity)?.recovery).toBe(
            action === 'throw' ? 'rebuild-required' : 'old-state-retained',
          );
          expect(pw.getDerivedPublication(entity)?.revision).toBe(
            action === 'throw' ? undefined : 1,
          );
        }
        expect(pw.getDerivedRecoveryState()).toBe(
          action === 'throw' ? 'rebuild-required' : 'ready',
        );
      } finally {
        pw.dispose();
      }
    });

    it('stops publication and queries if native step throws after the geometry commit', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      addBody(pw, 7, [0, 0, 0]);
      pw.admitDerivedShapeCandidate(
        pw.prepareDerivedShapeCandidate(compoundCandidate(7, 1)).unwrap(),
      ).unwrap();
      pw.step(1 / 60);
      let geometryRevision = 1;
      pw.admitDerivedShapeCandidate(
        pw.prepareDerivedShapeCandidate(compoundCandidate(7, 2)).unwrap(),
        () => {
          geometryRevision = 2;
          return ok(undefined);
        },
      ).unwrap();
      const nativeStep = pw.raw.step.bind(pw.raw);
      const failure = new Error('injected failure after native advancement');
      pw.raw.step = (...args: unknown[]) => {
        nativeStep(...args);
        throw failure;
      };
      expect(() => pw.step(1 / 60)).toThrow('derived-backend-failed');
      expect(geometryRevision).toBe(2);
      expect(pw.getDerivedRecoveryState()).toBe('rebuild-required');
      expect(pw.getDerivedFailure(7)?.recovery).toBe('rebuild-required');
      expect(pw.getDerivedFailure(7)?.error.cause).toBe(failure);
      expect(pw.getDerivedPublication(7)).toBeUndefined();
      expect(pw.getDerivedShapes(7)).toEqual([]);
      expect(() => pw.raycast(vec3.create(0, 0, 4), vec3.create(0, 0, -1), 10)).toThrow(
        'derived-recovery-invalid',
      );
      pw.raw.step = nativeStep;
      pw.dispose();
    });

    it('keeps staged and retired shapes out of automatic mass and restores a refused replacement', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      addBody(pw, 7, [0, 0, 0]);
      const automatic = (revision: number) => ({
        ...compoundCandidate(7, revision),
        massProperties: { mode: 'automatic' as const },
      });
      pw.admitDerivedShapeCandidate(
        pw.prepareDerivedShapeCandidate(automatic(1)).unwrap(),
      ).unwrap();
      pw.step(1 / 60);
      const mass = pw.getDerivedBodyMass(7);
      const pending = pw.prepareDerivedShapeCandidate(automatic(2)).unwrap();
      expect(pw.getDerivedBodyMass(7)).toBeCloseTo(mass ?? NaN, 6);
      pw.admitDerivedShapeCandidate(pending, () => err(new Error('binding refused'))).unwrap();
      pw.step(1 / 60);
      expect(pw.getDerivedFailure(7)?.recovery).toBe('old-state-retained');
      expect(pw.getDerivedPublication(7)?.revision).toBe(1);
      expect(pw.getDerivedBodyMass(7)).toBeCloseTo(mass ?? NaN, 6);
      const otherPending = pw.prepareDerivedShapeCandidate(automatic(3)).unwrap();
      pw.admitDerivedShapeCandidate(
        pw.prepareDerivedShapeCandidate(automatic(4)).unwrap(),
      ).unwrap();
      pw.step(1 / 60);
      expect(pw.getDerivedBodyMass(7)).toBeCloseTo(mass ?? NaN, 6);
      pw.cancelDerivedShapeCandidate(otherPending).unwrap();
      expect(pw.getDerivedBodyMass(7)).toBeCloseTo(mass ?? NaN, 6);
      pw.dispose();
    });

    it('requires rebuild if a geometry callback throws after an unknown ECS write', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      addBody(pw, 7, [0, 0, 0]);
      pw.admitDerivedShapeCandidate(
        pw.prepareDerivedShapeCandidate(compoundCandidate(7, 1)).unwrap(),
        () => {
          throw new Error('unknown failure after a possible geometry write');
        },
      ).unwrap();
      pw.step(1 / 60);
      expect(pw.getDerivedFailure(7)?.recovery).toBe('rebuild-required');
      expect(pw.getDerivedRecoveryState()).toBe('rebuild-required');
      expect(pw.getDerivedPublication(7)).toBeUndefined();
      expect(() => pw.raycast(vec3.create(0, 0, 4), vec3.create(0, 0, -1), 10)).toThrow(
        'derived-recovery-invalid',
      );
      pw.dispose();
    });

    it('keeps the old physics publication when the paired geometry commit refuses', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      addBody(pw, 7, [0, 0, 0]);
      pw.admitDerivedShapeCandidate(
        pw.prepareDerivedShapeCandidate(compoundCandidate(7, 1)).unwrap(),
      ).unwrap();
      pw.step(1 / 60);
      let commits = 0;
      const replacement = pw
        .prepareDerivedShapeCandidate({
          ...compoundCandidate(7, 2),
          massProperties: {
            mode: 'explicit',
            mass: 9,
            centerOfMass: [0, 0, 0],
            principalInertia: [1, 1, 1],
          },
        })
        .unwrap();
      pw.admitDerivedShapeCandidate(replacement, () => {
        commits += 1;
        expect(() => pw.raycast(vec3.create(0, 0, 4), vec3.create(0, 0, -1), 10)).toThrow();
        return err(new Error('geometry admission refused'));
      }).unwrap();
      pw.step(1 / 60);
      expect(commits).toBe(1);
      expect(pw.getDerivedPublication(7)?.revision).toBe(1);
      expect(pw.getDerivedBodyMass(7)).toBeCloseTo(2);
      expect(pw.getDerivedFailure(7)?.recovery).toBe('old-state-retained');
      expect(pw.getDerivedRecoveryState()).toBe('ready');
      pw.admitDerivedShapeCandidate(
        pw.prepareDerivedShapeCandidate(compoundCandidate(7, 3)).unwrap(),
        () => {
          expect(pw.getDerivedAdmission(7)).toMatchObject({ revision: 3, fixedStep: 3 });
          return ok(undefined);
        },
      ).unwrap();
      pw.step(1 / 60);
      expect(pw.getDerivedPublication(7)?.revision).toBe(3);
      expect(pw.getDerivedAdmission(7)).toBeUndefined();
      pw.dispose();
    });

    it('stages multiple native convex shapes and publishes them after one fixed step', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) {
        expect(RAPIER.code).toBe('wasm-load-failed');
        return;
      }
      const pw = createRapier3DPhysicsWorld(RAPIER);
      pw.setGravity(vec3.create(0, 0, 0));
      addBody(pw, 7, [0, 0, 0]);
      const prepared = pw.prepareDerivedShapeCandidate(compoundCandidate(7, 1));
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) return;
      expect(pw.getDerivedShapes(7)).toHaveLength(0);
      const admitted = pw.admitDerivedShapeCandidate(prepared.value);
      expect(admitted.ok).toBe(true);
      expect(pw.getDerivedPublication(7)).toBeUndefined();

      pw.step(1 / 60);

      expect(pw.getDerivedPublication(7)).toMatchObject({
        entity: 7,
        revision: 1,
        fixedStep: 1,
        shapeIds: ['left', 'right'],
      });
      expect(pw.getDerivedShapes(7).map((entry) => entry.id)).toEqual(['left', 'right']);
      expect(pw.getDerivedBodyMass(7)).toBeCloseTo(2, 5);
    });

    it('retains a newly created colliderless body when its first paired admission is refused', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      const pw = createRapier3DPhysicsWorld(RAPIER);
      pw.ensureBody(
        7,
        {
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
        },
        { type: 1, mass: 1, linearDamping: 0, angularDamping: 0, gravityScale: 0, ccdEnabled: 0 },
        undefined,
      );
      expect(pw.getDerivedBodyMass(7)).toBeCloseTo(1);
      const candidate = pw.prepareDerivedShapeCandidate(compoundCandidate(7, 1)).unwrap();
      pw.admitDerivedShapeCandidates([candidate], () =>
        err(new Error('reject new fragment')),
      ).unwrap();
      pw.step(1 / 60);
      expect(pw.getDerivedRecoveryState()).toBe('ready');
      expect(pw.getDerivedFailure(7)?.recovery).toBe('old-state-retained');
      expect(pw.getDerivedBodyMass(7)).toBeCloseTo(1);
      expect(pw.getDerivedPublication(7)).toBeUndefined();
      expect(pw.raycast(vec3.create(0.5, 0.5, 3), vec3.create(0, 0, -1), 5)).toBeUndefined();
      pw.dispose();
    });

    it('keeps the committed shape set on cancellation and rejects stale revisions', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) {
        expect(RAPIER.code).toBe('wasm-load-failed');
        return;
      }
      const pw = createRapier3DPhysicsWorld(RAPIER);
      addBody(pw, 8, [0, 0, 0]);
      const first = pw.prepareDerivedShapeCandidate(compoundCandidate(8, 1));
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(pw.admitDerivedShapeCandidate(first.value).ok).toBe(true);
      pw.step(1 / 60);
      const stale = pw.prepareDerivedShapeCandidate(compoundCandidate(8, 1));
      expect(stale.ok).toBe(false);
      if (!stale.ok) expect(stale.error.code).toBe('derived-candidate-stale');

      const next = pw.prepareDerivedShapeCandidate(compoundCandidate(8, 2));
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      expect(pw.cancelDerivedShapeCandidate(next.value).ok).toBe(true);
      expect(pw.getDerivedPublication(8)?.revision).toBe(1);
      expect(pw.getDerivedShapes(8)).toHaveLength(2);
    });

    it('restores native mass policy after a public-entry failure injected after mutation', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) {
        expect(RAPIER.code).toBe('wasm-load-failed');
        return;
      }
      const pw = createRapier3DPhysicsWorld(rapierWithMassFailure(RAPIER));
      addBody(pw, 15, [0, 0, 0]);
      const before = pw.getDerivedBodyMass(15);
      const prepared = pw.prepareDerivedShapeCandidate({
        ...compoundCandidate(15, 1),
        massProperties: {
          mode: 'explicit',
          mass: 10,
          centerOfMass: [0, 0, 0],
          principalInertia: [1, 1, 1],
        },
      });
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) return;
      expect(pw.admitDerivedShapeCandidate(prepared.value).ok).toBe(true);
      pw.step(1 / 60);

      expect(pw.getDerivedBodyMass(15)).toBeCloseTo(before ?? Number.NaN, 6);
      expect(pw.getDerivedRecoveryState()).toBe('ready');
      expect(pw.getDerivedPublication(15)).toBeUndefined();
      expect(pw.getDerivedFailure(15)).toMatchObject({
        entity: 15,
        recovery: 'old-state-retained',
        error: { code: 'derived-backend-failed' },
      });
    });

    it('keeps the newest prepared revision and rejects a descending admission', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) {
        expect(RAPIER.code).toBe('wasm-load-failed');
        return;
      }
      const pw = createRapier3DPhysicsWorld(RAPIER);
      addBody(pw, 22, [0, 0, 0]);
      const revision4 = pw.prepareDerivedShapeCandidate(compoundCandidate(22, 4));
      const revision3 = pw.prepareDerivedShapeCandidate(compoundCandidate(22, 3));
      expect(revision4.ok).toBe(true);
      expect(revision3.ok).toBe(true);
      if (!revision4.ok || !revision3.ok) return;
      expect(pw.admitDerivedShapeCandidate(revision4.value).ok).toBe(true);
      expect(pw.admitDerivedShapeCandidate(revision3.value)).toMatchObject({
        ok: false,
        error: { code: 'derived-candidate-stale' },
      });
      pw.step(1 / 60);
      expect(pw.getDerivedPublication(22)).toMatchObject({ revision: 4 });
    });

    it('clears explicit mass residue when switching to automatic density policy', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) {
        expect(RAPIER.code).toBe('wasm-load-failed');
        return;
      }
      const pw = createRapier3DPhysicsWorld(RAPIER);
      addBody(pw, 40, [0, 0, 0]);
      const explicit = pw.prepareDerivedShapeCandidate({
        ...compoundCandidate(40, 1),
        massProperties: {
          mode: 'explicit',
          mass: 10,
          centerOfMass: [0, 0, 0],
          principalInertia: [1, 1, 1],
        },
      });
      expect(explicit.ok).toBe(true);
      if (!explicit.ok) return;
      expect(pw.admitDerivedShapeCandidate(explicit.value).ok).toBe(true);
      pw.step(1 / 60);
      const automatic = pw.prepareDerivedShapeCandidate({
        ...compoundCandidate(40, 2),
        massProperties: { mode: 'automatic' },
      });
      expect(automatic.ok).toBe(true);
      if (!automatic.ok) return;
      expect(pw.admitDerivedShapeCandidate(automatic.value).ok).toBe(true);
      pw.step(1 / 60);
      const switchedMass = pw.getDerivedBodyMass(40);

      const fresh = createRapier3DPhysicsWorld(RAPIER);
      addBody(fresh, 41, [0, 0, 0]);
      const freshAutomatic = fresh.prepareDerivedShapeCandidate({
        ...compoundCandidate(41, 1),
        massProperties: { mode: 'automatic' },
      });
      expect(freshAutomatic.ok).toBe(true);
      if (!freshAutomatic.ok) return;
      expect(fresh.admitDerivedShapeCandidate(freshAutomatic.value).ok).toBe(true);
      fresh.step(1 / 60);
      expect(switchedMass).toBeCloseTo(fresh.getDerivedBodyMass(41) ?? Number.NaN, 6);
      pw.dispose();
      fresh.dispose();
    });
  });

  describe('declared derived-physics preparation groups', () => {
    function member<T>(value: T | undefined): T {
      if (value === undefined) throw new Error('expected fixture group member');
      return value;
    }
    async function fixture(count = 65) {
      const module = await loadRapier3D();
      if ('code' in module) throw module;
      const physics = createRapier3DPhysicsWorld(module);
      physics.setGravity(vec3.create());
      for (let entity = 1; entity <= count; entity++) addBody(physics, entity, [entity * 5, 0, 0]);
      const inputs = Array.from({ length: 33 }, (_, i) => compoundCandidate(i + 1, 1));
      return { physics, inputs };
    }

    it('prepares 33 disabled members and publishes the complete group with one geometry commit', async () => {
      const { physics, inputs } = await fixture();
      try {
        const ray = () => physics.raycast(vec3.create(4.25, 0.5, 3), vec3.create(0, 0, -1), 5);
        const prepared = physics.prepareDerivedShapeCandidates(inputs).unwrap();
        expect(prepared).toHaveLength(33);
        expect(ray()).toBeUndefined();
        for (const input of inputs)
          expect(physics.getDerivedPublication(input.entity)).toBeUndefined();
        let commits = 0;
        physics
          .admitDerivedShapeCandidates(prepared, () => {
            commits++;
            for (const input of inputs)
              expect(physics.getDerivedAdmission(input.entity)?.revision).toBe(1);
            return ok(undefined);
          })
          .unwrap();
        expect(ray()).toBeUndefined();
        physics.step(1 / 60);
        expect(commits).toBe(1);
        expect(ray()?.entity).toBe(1);
        for (const input of inputs)
          expect(physics.getDerivedPublication(input.entity)?.revision).toBe(1);
      } finally {
        physics.dispose();
      }
    });

    it('counts the complete group as one of 32 in-flight preparations', async () => {
      const { physics, inputs } = await fixture();
      try {
        const group = physics.prepareDerivedShapeCandidates(inputs).unwrap();
        const singles = Array.from({ length: 31 }, (_, i) =>
          physics.prepareDerivedShapeCandidate(compoundCandidate(i + 34, 1)).unwrap(),
        );
        expect(physics.prepareDerivedShapeCandidate(compoundCandidate(65, 1))).toMatchObject({
          ok: false,
          error: { code: 'derived-candidate-budget-exceeded' },
        });
        expect(physics.prepareDerivedShapeCandidates([compoundCandidate(65, 1)])).toMatchObject({
          ok: false,
          error: { code: 'derived-candidate-budget-exceeded' },
        });
        physics.cancelDerivedShapeCandidate(member(group[16])).unwrap();
        const replacement = physics.prepareDerivedShapeCandidate(compoundCandidate(65, 1)).unwrap();
        for (const input of inputs)
          expect(physics.getDerivedPublication(input.entity)).toBeUndefined();
        for (const single of [...singles, replacement])
          physics.cancelDerivedShapeCandidate(single).unwrap();
      } finally {
        physics.dispose();
      }
    });

    it.each([
      1, 8, 33, 128,
    ])('counts preparation credits once for a %i-member group at the last available slot', async (count) => {
      const { physics } = await fixture(31 + count);
      const candidates = (physics as unknown as { derivedCandidates: Map<string, unknown> })
        .derivedCandidates;
      const values = candidates.values.bind(candidates);
      let scans = 0;
      let visits = 0;
      let enumeration: ReturnType<typeof vi.spyOn> | undefined;
      try {
        for (let entity = 1; entity <= 31; entity++)
          physics.prepareDerivedShapeCandidate(compoundCandidate(entity, 1)).unwrap();
        enumeration = vi.spyOn(candidates, 'values').mockImplementation(function* (): Generator<
          unknown,
          undefined,
          unknown
        > {
          scans++;
          for (const record of values()) {
            visits++;
            yield record;
          }
        });
        const inputs = Array.from({ length: count }, (_, index) =>
          compoundCandidate(index + 32, 1),
        );
        const prepared = physics.prepareDerivedShapeCandidates(inputs).unwrap();
        enumeration.mockRestore();
        physics.admitDerivedShapeCandidates(prepared).unwrap();
        physics.step(1 / 60);
        for (const input of inputs)
          expect(physics.getDerivedPublication(input.entity)?.revision).toBe(1);
        expect({ scans, visits }).toEqual({ scans: 1, visits: 31 });
      } finally {
        enumeration?.mockRestore();
        physics.dispose();
      }
    });

    it.each([
      'single',
      'subset',
      'mixed',
      'duplicate',
    ] as const)('refuses %s admission of a declared group without losing the complete preparation', async (kind) => {
      const { physics, inputs } = await fixture();
      try {
        const group = physics.prepareDerivedShapeCandidates(inputs).unwrap();
        const other = physics.prepareDerivedShapeCandidate(compoundCandidate(34, 1)).unwrap();
        const result =
          kind === 'single'
            ? physics.admitDerivedShapeCandidate(member(group[0]))
            : physics.admitDerivedShapeCandidates(
                kind === 'subset'
                  ? group.slice(1)
                  : kind === 'mixed'
                    ? [...group, other]
                    : [...group.slice(0, -1), member(group[0])],
              );
        expect(result).toMatchObject({ ok: false, error: { code: 'derived-candidate-invalid' } });
        physics.admitDerivedShapeCandidates(group).unwrap();
        physics.step(1 / 60);
        for (const input of inputs)
          expect(physics.getDerivedPublication(input.entity)?.revision).toBe(1);
        expect(physics.getDerivedPublication(34)).toBeUndefined();
        physics.cancelDerivedShapeCandidate(other).unwrap();
      } finally {
        physics.dispose();
      }
    });

    it.each([
      'missing-body',
      'duplicate-body',
      'invalid-shape',
    ] as const)('cleans all disabled members after a late %s preparation refusal', async (kind) => {
      const { physics, inputs } = await fixture();
      try {
        const count = physics.raw.colliders.len();
        const invalid =
          kind === 'missing-body'
            ? compoundCandidate(99, 1)
            : kind === 'duplicate-body'
              ? member(inputs[0])
              : {
                  ...compoundCandidate(34, 1),
                  shapes: [
                    {
                      id: 'bad',
                      revision: 1,
                      kind: 'convex-compound' as const,
                      pieces: [new Float32Array([NaN, 0, 0])],
                    },
                  ],
                };
        expect(physics.prepareDerivedShapeCandidates([...inputs, invalid]).ok).toBe(false);
        expect(physics.raw.colliders.len()).toBe(count);
        const retry = physics.prepareDerivedShapeCandidates(inputs).unwrap();
        physics.cancelDerivedShapeCandidate(member(retry[0])).unwrap();
        expect(physics.raw.colliders.len()).toBe(count);
      } finally {
        physics.dispose();
      }
    });

    it('keeps the 8 MiB aggregate byte bound for declared preparation groups', async () => {
      const { physics, inputs } = await fixture();
      try {
        const count = physics.raw.colliders.len();
        const heavy = inputs.map((input) => ({
          ...input,
          bodyType: 'static' as const,
          shapes: [
            {
              kind: 'heightfield' as const,
              id: 'surface',
              revision: 1,
              rows: 256,
              columns: 256,
              heights: new Float32Array(257 * 257),
              scale: [1, 1, 1] as const,
              origin: [0, 0, 0] as const,
            },
          ],
        }));
        expect(physics.prepareDerivedShapeCandidates(heavy)).toMatchObject({
          ok: false,
          error: { code: 'derived-candidate-budget-exceeded', detail: { reason: 'in-flight' } },
        });
        expect(physics.raw.colliders.len()).toBe(count);
        const retry = physics.prepareDerivedShapeCandidates(inputs).unwrap();
        physics.cancelDerivedShapeCandidate(member(retry[0])).unwrap();
        expect(physics.raw.colliders.len()).toBe(count);
      } finally {
        physics.dispose();
      }
    });

    it('refuses a roster above 4096 before allocating any native geometry', async () => {
      const { physics, inputs } = await fixture();
      try {
        const count = physics.raw.colliders.len();
        expect(
          physics.prepareDerivedShapeCandidates(
            Array.from({ length: 4097 }, () => member(inputs[0])),
          ),
        ).toMatchObject({ ok: false, error: { code: 'derived-candidate-invalid' } });
        expect(physics.raw.colliders.len()).toBe(count);
      } finally {
        physics.dispose();
      }
    });

    it('unwinds prior disabled members when a later input attempts native reentry', async () => {
      const { physics, inputs } = await fixture();
      try {
        const count = physics.raw.colliders.len();
        const reentrant = {
          ...compoundCandidate(34, 1),
          get sourceKey() {
            physics.step(1 / 60);
            return 'body:34';
          },
        };
        expect(() => physics.prepareDerivedShapeCandidates([...inputs, reentrant])).toThrow(
          'cannot reenter',
        );
        expect(physics.raw.colliders.len()).toBe(count);
        const retry = physics.prepareDerivedShapeCandidates(inputs).unwrap();
        physics.cancelDerivedShapeCandidate(member(retry[0])).unwrap();
      } finally {
        physics.dispose();
      }
    });

    it('releases earlier disabled colliders after a native failure in member 33', async () => {
      const { physics, inputs } = await fixture();
      const create = physics.raw.createCollider.bind(physics.raw);
      try {
        const count = physics.raw.colliders.len();
        let creations = 0;
        physics.raw.createCollider = (...args: unknown[]) => {
          if (++creations === 65) throw new Error('late native preparation failure');
          return create(...args);
        };
        expect(physics.prepareDerivedShapeCandidates(inputs)).toMatchObject({
          ok: false,
          error: { code: 'derived-backend-failed' },
        });
        expect(physics.raw.colliders.len()).toBe(count);
        physics.raw.createCollider = create;
        const retry = physics.prepareDerivedShapeCandidates(inputs).unwrap();
        physics.cancelDerivedShapeCandidate(member(retry[0])).unwrap();
        expect(physics.raw.colliders.len()).toBe(count);
      } finally {
        physics.raw.createCollider = create;
        physics.dispose();
      }
    });

    it('rolls back the first 32 members after member 33 fails following native mass mutation', async () => {
      const { physics, inputs } = await fixture();
      try {
        for (const input of inputs) {
          physics
            .admitDerivedShapeCandidate(physics.prepareDerivedShapeCandidate(input).unwrap())
            .unwrap();
          physics.step(1 / 60);
        }
        const before = inputs.map((input) => physics.getDerivedPublication(input.entity));
        const count = physics.raw.colliders.len();
        physics.raw.bodies.forEach(
          (body: {
            userData?: number;
            setAdditionalMassProperties: (...args: unknown[]) => void;
          }) => {
            if (body.userData !== 33) return;
            const setMass = body.setAdditionalMassProperties.bind(body);
            let once = true;
            body.setAdditionalMassProperties = (...args) => {
              setMass(...args);
              if (once) {
                once = false;
                throw new Error('late native mass failure');
              }
            };
          },
        );
        const next = physics
          .prepareDerivedShapeCandidates(inputs.map((input) => ({ ...input, revision: 2 })))
          .unwrap();
        let geometryCalled = false;
        physics
          .admitDerivedShapeCandidates(next, () => {
            geometryCalled = true;
            return ok(undefined);
          })
          .unwrap();
        physics.step(1 / 60);
        expect(geometryCalled).toBe(false);
        expect(inputs.map((input) => physics.getDerivedPublication(input.entity))).toEqual(before);
        expect(physics.raw.colliders.len()).toBe(count);
        for (const input of inputs)
          expect(physics.getDerivedFailure(input.entity)?.recovery).toBe('old-state-retained');
      } finally {
        physics.dispose();
      }
    });

    it('rolls back all 33 native members when paired geometry refuses', async () => {
      const { physics, inputs } = await fixture();
      try {
        for (const input of inputs) {
          physics
            .admitDerivedShapeCandidate(physics.prepareDerivedShapeCandidate(input).unwrap())
            .unwrap();
          physics.step(1 / 60);
        }
        const before = inputs.map((input) => physics.getDerivedPublication(input.entity));
        const count = physics.raw.colliders.len();
        const next = physics
          .prepareDerivedShapeCandidates(
            inputs.map((input) => ({ ...input, revision: 2, shapes: [] })),
          )
          .unwrap();
        physics
          .admitDerivedShapeCandidates(next, () => err(new Error('geometry refused')))
          .unwrap();
        physics.step(1 / 60);
        expect(inputs.map((input) => physics.getDerivedPublication(input.entity))).toEqual(before);
        expect(physics.raw.colliders.len()).toBe(count);
        for (const input of inputs)
          expect(physics.getDerivedFailure(input.entity)?.recovery).toBe('old-state-retained');
      } finally {
        physics.dispose();
      }
    });
  });

  describe('empty derived retirements', () => {
    it('leave the same native mass properties as a body that never had derived shapes', async () => {
      const RAPIER = await loadRapier3D();
      if ('code' in RAPIER) throw RAPIER;
      let seed = 12345;
      const rnd = () => {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return seed / 2 ** 32;
      };
      const massState = (body: {
        mass(): number;
        localCom(): unknown;
        principalInertia(): unknown;
        principalInertiaLocalFrame(): unknown;
        numColliders(): number;
      }) => [
        body.mass(),
        body.localCom(),
        body.principalInertia(),
        body.principalInertiaLocalFrame(),
        body.numColliders(),
      ];
      for (let trial = 0; trial < 24; trial += 1) {
        const pw = createRapier3DPhysicsWorld(RAPIER);
        try {
          pw.setGravity(vec3.create(0, 0, 0));
          const additionalMass = rnd() < 0.5 ? 0 : 0.5 + rnd() * 3;
          const density = rnd() < 0.3 ? 0 : 0.5 + rnd() * 2;
          for (const entity of [7, 8])
            pw.ensureBody(
              entity,
              {
                position: { x: entity * 4, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
                scale: { x: 1, y: 1, z: 1 },
              },
              {
                type: 1,
                mass: additionalMass,
                linearDamping: 0,
                angularDamping: 0,
                gravityScale: 0,
                ccdEnabled: 0,
              },
              {
                shape: 0,
                mesh: 0 as AssetHandle<'mesh'>,
                halfExtents: [0.25, 0.5, 0.75],
                radius: 0.25,
                halfHeight: 0.25,
                friction: 0.5,
                restitution: 0,
                density,
                isSensor: false,
                collisionGroups: 0xffffffff,
                solverGroups: 0xffffffff,
              },
            );
          const shapes = Array.from({ length: 1 + Math.floor(rnd() * 3) }, (_, index) => {
            const lower = [rnd() - 1, rnd() - 1, rnd() - 1];
            return rnd() < 0.5
              ? {
                  id: `compound-${index}`,
                  revision: 1,
                  kind: 'convex-compound' as const,
                  pieces: [
                    boxPoints(
                      lower,
                      lower.map((value) => value + 0.2 + rnd()),
                    ),
                  ],
                  origin: [rnd(), rnd(), rnd()] as const,
                }
              : {
                  id: `voxels-${index}`,
                  revision: 1,
                  kind: 'voxels' as const,
                  regions: Int32Array.from([0, 0, 0, 1 + Math.floor(rnd() * 3), 1, 2]),
                  voxelSize: [0.25, 0.25, 0.25] as const,
                  origin: [rnd(), rnd(), rnd()] as const,
                };
          });
          const automatic = rnd() < 0.5;
          pw.admitDerivedShapeCandidate(
            pw
              .prepareDerivedShapeCandidate({
                entity: 7,
                sourceKey: 'body:7',
                revision: 1,
                bodyType: 'dynamic',
                shapes,
                ...(automatic
                  ? {}
                  : {
                      massProperties: {
                        mode: 'explicit' as const,
                        mass: 0.5 + rnd() * 3,
                        centerOfMass: [rnd(), rnd(), rnd()] as const,
                        principalInertia: [0.5 + rnd(), 0.5 + rnd(), 0.5 + rnd()] as const,
                      },
                    }),
                velocityPolicy: 'preserve',
              })
              .unwrap(),
          ).unwrap();
          pw.step(1 / 60);
          pw.admitDerivedShapeCandidate(
            pw
              .prepareDerivedShapeCandidate({
                entity: 7,
                sourceKey: 'body:7',
                revision: 2,
                bodyType: 'dynamic',
                shapes: [],
                velocityPolicy: 'reset',
              })
              .unwrap(),
          ).unwrap();
          pw.step(1 / 60);
          const bodies = pw as unknown as {
            bodyForEntity(entity: number): Parameters<typeof massState>[0];
          };
          expect(pw.getDerivedPublication(7)).toMatchObject({ revision: 2, shapeIds: [] });
          expect(massState(bodies.bodyForEntity(7))).toEqual(massState(bodies.bodyForEntity(8)));
        } finally {
          pw.dispose();
        }
      }
    });
  });
});
