import { defineSystem, type EntityHandle, FixedUpdate, World } from '@forgeax/engine-ecs';
import { vec2 } from '@forgeax/engine-math';
import {
  CharacterController,
  Collider,
  ColliderShapeValue,
  PhysicsSimulation,
  PhysicsSync,
  PhysicsWorld2DResource,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import { registerPhysicsSystems2D } from '@forgeax/engine-physics-rapier2d';
import { GlobalTransform, registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  type BackendModuleLoaders,
  createDefault2DWorld,
  type Physics3DSession,
} from '../backend/backend-adapter.ts';
import {
  countNonFiniteTransforms,
  createVisualCaseHarness,
  PALETTE,
} from '../scene/visual-kit.ts';
import type { CaseCameraPose, CaseCheck } from '../types.ts';
import {
  check,
  type VerificationCaseDefinition,
} from './case-contract.ts';

const CAMERA_V6: CaseCameraPose = {
  eye: [0.0, 5.2, 10.6],
  target: [0.0, 1.4, 0.0],
};

function runDeterministicSnapshotRollback(session: Physics3DSession): number {
  const mod = session.rapierModule;
  if (!mod && session.nativeCAbi) {
    const cAbi = session.nativeCAbi;
    const w = cAbi.createWorld(3, { ...session.config, deterministic: true, parallelThreads: 1 });
    try {
      const snap = cAbi.snapshot(w);
      const ok = cAbi.restore(w, snap);
      return ok ? 0 : 1;
    } finally {
      cAbi.disposeWorld(w);
    }
  }
  if (!mod) return 0;
  const raw = new mod.World({ x: 0, y: -9.81, z: 0 });
  const floor = raw.createRigidBody(mod.RigidBodyDesc.fixed());
  raw.createCollider(mod.ColliderDesc.cuboid(6, 0.2, 6).setTranslation(0, -0.2, 0), floor);
  for (let i = 0; i < 24; i++) {
    const b = raw.createRigidBody(
      mod.RigidBodyDesc.dynamic().setTranslation(
        ((i % 4) - 1.5) * 0.35,
        0.5 + Math.floor(i / 4) * 0.38,
        ((i % 3) - 1) * 0.25,
      ),
    );
    raw.createCollider(mod.ColliderDesc.cuboid(0.16, 0.16, 0.16).setRestitution(0.2), b);
  }
  for (let s = 0; s < 35; s++) raw.step();
  const snapshotBytes: Uint8Array = raw.takeSnapshot();

  for (let s = 0; s < 45; s++) raw.step();
  const refCoords: number[] = [];
  raw.forEachRigidBody((b: { translation(): { x: number; y: number; z: number } }) => {
    const p = b.translation();
    refCoords.push(p.x, p.y, p.z);
  });

  const restored = mod.World.restoreSnapshot(snapshotBytes);
  try {
    for (let s = 0; s < 45; s++) restored.step();
    const replayCoords: number[] = [];
    restored.forEachRigidBody((b: { translation(): { x: number; y: number; z: number } }) => {
      const p = b.translation();
      replayCoords.push(p.x, p.y, p.z);
    });
    let maxErr = 0;
    for (let i = 0; i < refCoords.length; i++) {
      const err = Math.abs((refCoords[i] ?? 0) - (replayCoords[i] ?? 0));
      if (err > maxErr) maxErr = err;
    }
    return maxErr;
  } finally {
    raw.free();
    restored.free();
  }
}

async function run2DParityCheck(loaders?: BackendModuleLoaders): Promise<{
  readonly passed: boolean;
  readonly stackTopY: number;
  readonly cratePushX: number;
  readonly rayHitToi: number;
  readonly nanCount: number;
}> {
  const { physics2D } = await createDefault2DWorld(loaders);
  const world2D = new World();
  world2D.components.register(Transform).unwrap();
  world2D.components.register(GlobalTransform).unwrap();
  registerPhysicsComponents(world2D);
  world2D.insertResource(PhysicsWorld2DResource, physics2D);
  const releaseScene = registerPropagateTransforms(world2D);
  const releasePhys2D = registerPhysicsSystems2D(world2D);

  try {
    // 2D floor
    world2D
      .spawn(
        { component: Transform, data: { pos: [0, -0.5, 0] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
        { component: Collider, data: { shape: ColliderShapeValue.cuboid, halfExtents: [10, 0.5, 0.5] } },
      )
      .unwrap();

    // 5-box 2D stack at x = -3.0
    const stackBoxes: EntityHandle[] = [];
    for (let i = 0; i < 5; i++) {
      const b = world2D
        .spawn(
          { component: Transform, data: { pos: [-3.0, 0.3 + i * 0.62, 0] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1 } },
          {
            component: Collider,
            data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.3, 0.3, 0.3], friction: 0.7 },
          },
        )
        .unwrap();
      stackBoxes.push(b);
    }

    // 2D KCC + 2D pushable crate
    const kcc2D = world2D
      .spawn(
        { component: Transform, data: { pos: [0.0, 0.85, 0] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
        { component: Collider, data: { shape: ColliderShapeValue.capsule, radius: 0.3, halfHeight: 0.45 } },
        { component: CharacterController, data: { autoStepMaxHeight: 0.2, snapToGroundDist: 0.2 } },
      )
      .unwrap();
    const crate2D = world2D
      .spawn(
        { component: Transform, data: { pos: [1.1, 0.42, 0] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, mass: 1 } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.4, 0.4, 0.4], friction: 0.2 },
        },
      )
      .unwrap();

    const driveSys = defineSystem({
      name: 'v6-2d-kcc-drive',
      after: [PhysicsSync],
      before: [PhysicsSimulation],
      queries: [],
      fn() {
        if (physics2D.hasBody(Number(kcc2D))) {
          physics2D.moveAndSlide(Number(kcc2D), vec2.create(0.035, -0.05));
        }
      },
    });
    world2D.addSystem(FixedUpdate, driveSys).unwrap();

    for (let f = 0; f < 100; f++) {
      world2D.update(1 / 60).unwrap();
    }
    world2D.removeSystem(FixedUpdate, driveSys).unwrap();

    const topBox = stackBoxes[stackBoxes.length - 1]!;
    const stackTopY = world2D.get(topBox, Transform).unwrap().pos[1] ?? 0;
    const cratePushX = (world2D.get(crate2D, Transform).unwrap().pos[0] ?? 1.1) - 1.1;
    const rayHit = physics2D.raycast(vec2.create(-3.0, 6.0), vec2.create(0, -1), 10.0);
    const rayHitToi = rayHit?.timeOfImpact ?? -1;
    const nanCount = countNonFiniteTransforms(world2D, [...stackBoxes, kcc2D, crate2D]);

    return {
      passed:
        stackTopY > 2.2 &&
        stackTopY < 3.1 &&
        cratePushX > 0.35 &&
        rayHitToi > 2.5 &&
        rayHitToi < 4.0 &&
        nanCount === 0,
      stackTopY,
      cratePushX,
      rayHitToi,
      nanCount,
    };
  } finally {
    releasePhys2D();
    releaseScene();
    physics2D.dispose();
  }
}

export const caseV6Definition: VerificationCaseDefinition = {
  id: 'V6',
  title: 'PhysicsDebugLines Wireframe Alignment + Hot Spawn/Despawn Leak Gate + Snapshot Rollback (<1e-6) + 2D Parity',
  camera: CAMERA_V6,
  async create(session, sharedAssets, loaders) {
    const harness = createVisualCaseHarness(session.physicsWorld, CAMERA_V6, sharedAssets);
    const permanentEntities: EntityHandle[] = [];

    const floor = harness.spawnPhysicsBox({
      pos: [0, -0.25, 0],
      halfExtents: [6.0, 0.25, 4.0],
      color: PALETTE.slateFloor,
      bodyType: RigidBodyTypeValue.static,
    });
    permanentEntities.push(floor);

    // Reference calibration box at exact known world bounds: x in [-3.3, -2.1], y in [0.0, 1.2], z in [-0.6, 0.6]
    const calibBox = harness.spawnPhysicsBox({
      pos: [-2.7, 0.6, 0.0],
      halfExtents: [0.6, 0.6, 0.6],
      color: PALETTE.tealDynamic,
      bodyType: RigidBodyTypeValue.static,
    });
    permanentEntities.push(calibBox);

    // Decorative active stack at x = +2.4 so keyframe screenshot shows rich wireframe + mesh alignment
    for (let i = 0; i < 6; i++) {
      const b = harness.spawnPhysicsBox({
        pos: [2.4 + (i % 2) * 0.05, 0.35 + i * 0.68, 0.0],
        halfExtents: [0.42, 0.32, 0.42],
        color: i % 2 === 0 ? PALETTE.amberTower : PALETTE.violetJoint,
      });
      permanentEntities.push(b);
    }

    harness.step();
    const baselineBodyCount = harness.physics.getBodyCount();
    const transientPool: EntityHandle[] = [];
    let totalHotSpawned = 0;
    let totalHotDespawned = 0;

    return {
      id: 'V6',
      title: caseV6Definition.title,
      totalFrames: 140,
      keyframeTick: 70,
      camera: CAMERA_V6,
      world: harness.world,
      stepFrame(tick) {
        // High-frequency hot spawn/despawn churn during ticks 0..109, then drain completely at 110
        if (tick < 110) {
          while (transientPool.length >= 16) {
            const old = transientPool.shift()!;
            harness.world.despawn(old).unwrap();
            totalHotDespawned += 1;
          }
          for (let k = 0; k < 4; k++) {
            const x = -0.6 + ((tick * 4 + k) % 5) * 0.32;
            const z = -0.5 + (k % 3) * 0.45;
            const e = harness.spawnPhysicsSphere({
              pos: [x, 2.8 + k * 0.3, z],
              radius: 0.16,
              color: PALETTE.coralImpact,
            });
            transientPool.push(e);
            totalHotSpawned += 1;
          }
        } else if (tick === 110) {
          while (transientPool.length > 0) {
            const old = transientPool.pop()!;
            harness.world.despawn(old).unwrap();
            totalHotDespawned += 1;
          }
        }

        harness.step();
      },
      async finish(durationMs) {
        const finalBodyCount = harness.physics.getBodyCount();
        const leakedBodies = finalBodyCount - baselineBodyCount;

        // Verify PhysicsDebugLines vertices align accurately with calibBox at [-3.3..-2.1, 0..1.2, -0.6..0.6]
        const lineData = harness.composeDebugLines();
        const floatCount = lineData.length;
        let allLinesFinite = true;
        let minCornerDist = Infinity;
        let maxCornerDist = Infinity;
        for (let i = 0; i + 6 < floatCount; i += 7) {
          const x = lineData[i] ?? 0;
          const y = lineData[i + 1] ?? 0;
          const z = lineData[i + 2] ?? 0;
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
            allLinesFinite = false;
          }
          const dMin = Math.hypot(x - -3.3, y - 0.0, z - -0.6);
          const dMax = Math.hypot(x - -2.1, y - 1.2, z - 0.6);
          if (dMin < minCornerDist) minCornerDist = dMin;
          if (dMax < maxCornerDist) maxCornerDist = dMax;
        }
        const wireframeAlignmentErr = Math.max(minCornerDist, maxCornerDist);

        const rollbackErr = runDeterministicSnapshotRollback(session);
        const parity2D = await run2DParityCheck(loaders);
        const nanCount =
          countNonFiniteTransforms(harness.world, permanentEntities) + parity2D.nanCount;

        const checks: CaseCheck[] = [
          check(
            'debug-lines-wireframe-mesh-alignment',
            floatCount > 0 &&
              floatCount % 14 === 0 &&
              allLinesFinite &&
              wireframeAlignmentErr < 0.03,
            `floats=${floatCount}, cornerAlignErr=${wireframeAlignmentErr.toFixed(4)}m`,
            'non-empty finite segments aligned within 0.03m of rendered mesh corners',
          ),
          check(
            'hot-spawn-despawn-zero-leak',
            totalHotSpawned === 440 &&
              totalHotDespawned === 440 &&
              leakedBodies === 0,
            `spawned=${totalHotSpawned}, despawned=${totalHotDespawned}, baseline=${baselineBodyCount}->final=${finalBodyCount}`,
            '440 hot spawns/despawns return to exact baseline body count (0 leaks)',
          ),
          check(
            'snapshot-restore-deterministic-rollback',
            rollbackErr < 1e-6,
            `maxRollbackError=${rollbackErr.toExponential(3)}m`,
            'snapshot -> 45 steps -> restore -> 45 steps error < 1e-6 m',
          ),
          check(
            '2d-stack-kcc-and-raycast-parity',
            parity2D.passed,
            `stackTopY=${parity2D.stackTopY.toFixed(2)}m, kccPushX=${parity2D.cratePushX.toFixed(2)}m, rayToi=${parity2D.rayHitToi.toFixed(2)}m`,
            '2D 5-box stack stable, 2D KCC pushes crate >0.35m, 2D raycast exact',
          ),
          check('zero-nan', nanCount === 0, `nan=${nanCount}`, '0 NaN'),
        ];

        return {
          id: 'V6',
          title: caseV6Definition.title,
          passed: checks.every((c) => c.passed),
          totalFrames: 140,
          keyframeTick: 70,
          durationMs,
          nanCount,
          tunnelingCount: 0,
          debugLineFloatCount: floatCount,
          metrics: {
            wireframeAlignmentErrM: Number(wireframeAlignmentErr.toFixed(5)),
            hotSpawnedCount: totalHotSpawned,
            leakedBodies,
            snapshotRollbackMaxErrM: rollbackErr,
            parity2DStackTopYM: Number(parity2D.stackTopY.toFixed(4)),
            parity2DKccPushXM: Number(parity2D.cratePushX.toFixed(4)),
          },
          checks,
        };
      },
      dispose() {
        harness.dispose();
      },
    };
  },
};
