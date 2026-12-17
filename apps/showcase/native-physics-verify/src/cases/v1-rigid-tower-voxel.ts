import type { EntityHandle } from '@forgeax/engine-ecs';
import { vec3 } from '@forgeax/engine-math';
import {
  type DerivedPhysicsCandidateInput,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import { ChildOf, Transform } from '@forgeax/engine-scene';
import {
  countNonFiniteTransforms,
  createVisualCaseHarness,
  PALETTE,
  type VisualCaseHarness,
} from '../scene/visual-kit.ts';
import type { CaseCameraPose, CaseCheck } from '../types.ts';
import { check, type VerificationCaseDefinition } from './case-contract.ts';

const CAMERA_V1: CaseCameraPose = {
  eye: [7.2, 6.6, 12.2],
  target: [-0.4, 1.8, -0.4],
};

function buildTrimeshRamp(): { vertices: Float32Array; indices: Uint32Array } {
  const vertices = Float32Array.from([
    -1.2, 0.0, -0.8, 1.2, 0.0, -0.8, 1.2, 0.9, 0.8, -1.2, 0.9, 0.8, -1.2, 0.0, 0.8, 1.2, 0.0, 0.8,
  ]);
  const indices = Uint32Array.from([
    0, 2, 1, 0, 3, 2, 0, 1, 5, 0, 5, 4, 3, 4, 5, 3, 5, 2, 0, 4, 3, 1, 2, 5,
  ]);
  return { vertices, indices };
}

function admitStaticDerived(harness: VisualCaseHarness, input: DerivedPhysicsCandidateInput): void {
  const prep = harness.physics.prepareDerivedShapeCandidate?.(input);
  if (!prep?.ok) {
    throw new Error(`prepareDerivedShapeCandidate failed: ${JSON.stringify(prep?.error)}`);
  }
  const admitted = harness.physics.admitDerivedShapeCandidate?.(prep.value);
  if (!admitted?.ok) {
    throw new Error(`admitDerivedShapeCandidate failed: ${JSON.stringify(admitted?.error)}`);
  }
}

function readEntityY(world: ReturnType<typeof createVisualCaseHarness>['world'], entity: EntityHandle): number {
  return world.get(entity, Transform).unwrap().pos[1] ?? 0;
}

function measureMinEntityY(
  world: ReturnType<typeof createVisualCaseHarness>['world'],
  entities: readonly EntityHandle[],
): number {
  let minBodyY = Infinity;
  for (const e of entities) {
    const y = readEntityY(world, e);
    if (y < minBodyY) minBodyY = y;
  }
  return minBodyY;
}

function countCalmTowerBricks(
  physics: ReturnType<typeof createVisualCaseHarness>['physics'],
  bricks: readonly EntityHandle[],
): number {
  let calm = 0;
  for (const b of bricks) {
    const m = physics.getBodyMotion?.(Number(b));
    if (!m?.ok) continue;
    const [vx, vy, vz] = m.value.linearVelocity;
    if (m.value.sleeping || Math.hypot(vx, vy, vz) < 0.25) calm += 1;
  }
  return calm;
}

export const caseV1Definition: VerificationCaseDefinition = {
  id: 'V1',
  title: 'Rigid Materials/Sleep/Axis-Locks + 10-Layer Tower + Hierarchy/Scale + Voxel Live Edit',
  camera: CAMERA_V1,
  async create(session, sharedAssets) {
    const harness = createVisualCaseHarness(session.physicsWorld, CAMERA_V1, sharedAssets);
    const tracked: EntityHandle[] = [];

    // Wide bounded floor + retaining back wall so collapsed tower bricks stay on the arena floor
    harness.spawnPhysicsBox({
      pos: [0, -0.3, 0],
      halfExtents: [16.0, 0.3, 12.0],
      color: PALETTE.slateFloor,
      bodyType: RigidBodyTypeValue.static,
      colliderExtra: { friction: 0.85, restitution: 0.05 },
    });
    harness.spawnPhysicsBox({
      pos: [5.5, 1.2, 0.0],
      halfExtents: [0.3, 1.2, 3.0],
      color: PALETTE.stoneStatic,
      bodyType: RigidBodyTypeValue.static,
    });

    // 1) 10-layer tower at x = -1.6, z = 0 (isolated collapse lane z in [-1.5, +1.5])
    const towerBricks: EntityHandle[] = [];
    const layerHeight = 0.36;
    for (let layer = 0; layer < 10; layer++) {
      const y = layerHeight * 0.5 + layer * layerHeight;
      const even = layer % 2 === 0;
      for (const offset of [-0.26, 0.26]) {
        const pos: [number, number, number] = even ? [-1.6 + offset, y, 0] : [-1.6, y, offset];
        const half: [number, number, number] = even
          ? [0.22, layerHeight * 0.5, 0.48]
          : [0.48, layerHeight * 0.5, 0.22];
        const brick = harness.spawnPhysicsBox({
          pos,
          halfExtents: half,
          color: PALETTE.amberTower,
          bodyExtra: { linearDamping: 0.15, angularDamping: 0.25, canSleep: true },
          colliderExtra: { friction: 0.8, restitution: 0.02 },
        });
        towerBricks.push(brick);
        tracked.push(brick);
      }
    }

    const wreckingBall = harness.spawnPhysicsSphere({
      pos: [-5.2, 1.8, 0],
      radius: 0.42,
      color: PALETTE.coralImpact,
      bodyExtra: { gravityScale: 0, mass: 6, ccdEnabled: true },
      colliderExtra: { density: 5.0, restitution: 0.2 },
    });
    tracked.push(wreckingBall);

    // 2) Axis-locked vertical bouncer (translationAxes = 2 -> Y only) + high-restitution pad
    harness.spawnPhysicsBox({
      pos: [-5.2, 0.15, 3.6],
      halfExtents: [0.6, 0.15, 0.6],
      color: PALETTE.goldSensor,
      bodyType: RigidBodyTypeValue.static,
      colliderExtra: { restitution: 0.9, friction: 0.1 },
    });
    const axisLockedBall = harness.spawnPhysicsSphere({
      pos: [-5.2, 2.4, 3.6],
      radius: 0.25,
      color: PALETTE.azureCharacter,
      bodyExtra: { translationAxes: 2, rotationAxes: 0, canSleep: false },
      colliderExtra: { restitution: 0.9, friction: 0.1 },
    });
    tracked.push(axisLockedBall);

    // 3) Back lane (z = -4.6, completely clear of tower debris):
    //    Parent-child static platform, Negative-scale static platform, Zero-scale static platform
    const parentRoot = harness.world
      .spawn({
        component: Transform,
        data: { pos: [-3.6, 1.0, -4.6], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
      })
      .unwrap();
    const childPlatform = harness.spawnPhysicsBox({
      pos: [0, 0.4, 0],
      halfExtents: [0.9, 0.15, 0.9],
      color: PALETTE.stoneStatic,
      bodyType: RigidBodyTypeValue.static,
    });
    harness.world.addChild(parentRoot, childPlatform, ChildOf, {}).unwrap();
    const childProbeBall = harness.spawnPhysicsSphere({
      pos: [-3.6, 2.1, -4.6],
      radius: 0.24,
      color: PALETTE.tealDynamic,
    });
    tracked.push(childProbeBall);

    const negScalePlatform = harness.spawnPhysicsBox({
      pos: [-0.8, 0.9, -4.6],
      halfExtents: [0.9, 0.15, 0.9],
      color: PALETTE.stoneStatic,
      bodyType: RigidBodyTypeValue.static,
    });
    harness.world
      .set(negScalePlatform, Transform, {
        pos: [-0.8, 0.9, -4.6],
        quat: [0, 0, 0, 1],
        scale: [-1.8, 0.3, -1.8],
      })
      .unwrap();
    const negScaleBall = harness.spawnPhysicsSphere({
      pos: [-0.8, 1.75, -4.6],
      radius: 0.24,
      color: PALETTE.tealDynamic,
    });
    tracked.push(negScaleBall);

    const zeroScalePlatform = harness.spawnPhysicsBox({
      pos: [2.0, 0.9, -4.6],
      halfExtents: [0.9, 0.15, 0.9],
      color: PALETTE.stoneStatic,
      bodyType: RigidBodyTypeValue.static,
    });
    harness.world
      .set(zeroScalePlatform, Transform, {
        pos: [2.0, 0.9, -4.6],
        quat: [0, 0, 0, 1],
        scale: [0, 0, 0],
      })
      .unwrap();

    // 4) Derived Trimesh (at [4.8, 0, -4.6]) + Heightfield (at [-2.4, 0, 3.8]) + Live Voxel Bridge (at [1.2, 0, 3.8])
    const ramp = buildTrimeshRamp();
    const trimeshEntity = harness.spawnVisualIndexedMesh(
      [4.8, 0.0, -4.6],
      ramp.vertices,
      ramp.indices,
      PALETTE.stoneStatic,
    );
    harness.world
      .addComponent(trimeshEntity, {
        component: RigidBody,
        data: { type: RigidBodyTypeValue.static, mass: 0 },
      })
      .unwrap();

    const hfEntity = harness.world
      .spawn(
        {
          component: Transform,
          data: { pos: [-2.4, 0.0, 3.8], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
        },
        {
          component: RigidBody,
          data: { type: RigidBodyTypeValue.static, mass: 0 },
        },
      )
      .unwrap();

    const voxelEntity = harness.world
      .spawn(
        {
          component: Transform,
          data: { pos: [1.0, 0.0, 3.8], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
        },
        {
          component: RigidBody,
          data: { type: RigidBodyTypeValue.static, mass: 0 },
        },
      )
      .unwrap();
    const voxelVisual = harness.spawnVisualBox(
      [1.6, 0.6, 3.8],
      [1.2, 0.3, 0.6],
      PALETTE.emeraldVoxel,
    );
    const voxelCargo = harness.spawnPhysicsBox({
      pos: [1.6, 1.45, 3.8],
      halfExtents: [0.24, 0.24, 0.24],
      color: PALETTE.tealDynamic,
      bodyExtra: { canSleep: false },
    });
    tracked.push(voxelCargo);

    harness.step();
    admitStaticDerived(harness, {
      entity: Number(trimeshEntity),
      worldIdentity: harness.world,
      sourceKey: 'v1-trimesh-ramp',
      revision: 1,
      bodyType: 'static',
      shapes: [
        {
          id: 'ramp',
          revision: 1,
          kind: 'trimesh',
          vertices: ramp.vertices,
          indices: ramp.indices,
        },
      ],
    });
    admitStaticDerived(harness, {
      entity: Number(hfEntity),
      worldIdentity: harness.world,
      sourceKey: 'v1-heightfield',
      revision: 1,
      bodyType: 'static',
      shapes: [
        {
          id: 'ridge',
          revision: 1,
          kind: 'heightfield',
          rows: 2,
          columns: 2,
          heights: Float32Array.from([0.3, 0.55, 0.3, 0.55, 0.85, 0.55, 0.3, 0.55, 0.3]),
          scale: [1.8, 1.0, 1.8],
        },
      ],
    });
    admitStaticDerived(harness, {
      entity: Number(voxelEntity),
      worldIdentity: harness.world,
      sourceKey: 'v1-voxels',
      revision: 1,
      bodyType: 'static',
      shapes: [
        {
          id: 'bridge',
          revision: 1,
          kind: 'voxels',
          voxelSize: [0.6, 0.6, 0.6],
          regions: Int32Array.from([-1, 1, -1, 3, 2, 1]),
        },
      ],
    });

    const initialTopBrickY = 0.5 * layerHeight + 9 * layerHeight;
    let towerRestTopY = initialTopBrickY;
    let towerCollapsedTopY = initialTopBrickY;
    let zeroScaleInitialHit = false;
    let zeroScaleRestoredHit = false;
    let voxelPreDigY = 0;
    let voxelPostDigY = 0;
    let voxelRefillRestY = 0;
    let voxelAirHoleClear = false;
    let axisLockMaxDriftXZ = 0;
    let axisLockPeakBounceY = 0;
    let refillProbe: EntityHandle | null = null;

    return {
      id: 'V1',
      title: caseV1Definition.title,
      totalFrames: 240,
      keyframeTick: 96,
      camera: CAMERA_V1,
      world: harness.world,
      stepFrame(tick) {
        if (tick === 20) {
          const hit = harness.physics.raycast(
            vec3.create(2.0, 2.5, -4.6),
            vec3.create(0, -1, 0),
            2.2,
          );
          zeroScaleInitialHit = hit?.entity === Number(zeroScalePlatform);
          harness.world
            .set(zeroScalePlatform, Transform, {
              pos: [2.0, 0.9, -4.6],
              quat: [0, 0, 0, 1],
              scale: [1.8, 0.3, 1.8],
            })
            .unwrap();
        }
        if (tick === 35) {
          const hit = harness.physics.raycast(
            vec3.create(2.0, 2.5, -4.6),
            vec3.create(0, -1, 0),
            2.2,
          );
          zeroScaleRestoredHit = hit?.entity === Number(zeroScalePlatform);
        }
        if (tick === 60) {
          const topBrick = towerBricks[towerBricks.length - 1]!;
          towerRestTopY = harness.world.get(topBrick, Transform).unwrap().pos[1] ?? 0;
          voxelPreDigY = harness.world.get(voxelCargo, Transform).unwrap().pos[1] ?? 0;
          harness.physics.setBodyMotion?.(Number(wreckingBall), {
            position: [-4.6, 1.7, 0],
            rotation: [0, 0, 0, 1],
            linearVelocity: [12.5, 0.2, 0.1],
            angularVelocity: [0, 0, 0],
          });
          // Live voxel dig: remove middle voxels [0..2) (world x in [1.0..2.2]) so cargo at x=1.6 drops immediately
          admitStaticDerived(harness, {
            entity: Number(voxelEntity),
            worldIdentity: harness.world,
            sourceKey: 'v1-voxels',
            revision: 2,
            bodyType: 'static',
            shapes: [
              {
                id: 'bridge',
                revision: 2,
                kind: 'voxels',
                voxelSize: [0.6, 0.6, 0.6],
                regions: Int32Array.from([-1, 1, -1, 0, 2, 1, 2, 1, -1, 3, 2, 1]),
              },
            ],
          });
          harness.world
            .set(voxelVisual, Transform, {
              pos: [0.7, 0.6, 3.8],
              quat: [0, 0, 0, 1],
              scale: [0.6, 0.6, 1.2],
            })
            .unwrap();
        }
        if (tick === 115) {
          voxelPostDigY = harness.world.get(voxelCargo, Transform).unwrap().pos[1] ?? 0;
          const holeRay = harness.physics.raycast(
            vec3.create(1.6, 2.2, 3.8),
            vec3.create(0, -1, 0),
            1.4,
          );
          voxelAirHoleClear = holeRay?.entity !== Number(voxelEntity);
          // Live voxel fill: restore bridge cell [0..1) (world x in [1.0..1.6]) while keeping [1..2) (x in [1.6..2.2]) open
          admitStaticDerived(harness, {
            entity: Number(voxelEntity),
            worldIdentity: harness.world,
            sourceKey: 'v1-voxels',
            revision: 3,
            bodyType: 'static',
            shapes: [
              {
                id: 'bridge',
                revision: 3,
                kind: 'voxels',
                voxelSize: [0.6, 0.6, 0.6],
                regions: Int32Array.from([-1, 1, -1, 1, 2, 1, 2, 1, -1, 3, 2, 1]),
              },
            ],
          });
          harness.world
            .set(voxelVisual, Transform, {
              pos: [1.0, 0.6, 3.8],
              quat: [0, 0, 0, 1],
              scale: [1.2, 0.6, 1.2],
            })
            .unwrap();
          refillProbe = harness.spawnPhysicsBox({
            pos: [1.3, 1.65, 3.8],
            halfExtents: [0.2, 0.2, 0.2],
            color: PALETTE.goldSensor,
          });
          tracked.push(refillProbe);
        }

        harness.step();

        const bouncerPos = harness.world.get(axisLockedBall, Transform).unwrap().pos;
        const drift = Math.hypot((bouncerPos[0] ?? 0) - -5.2, (bouncerPos[2] ?? 0) - 3.6);
        if (drift > axisLockMaxDriftXZ) axisLockMaxDriftXZ = drift;
        if (tick > 25 && (bouncerPos[1] ?? 0) > axisLockPeakBounceY) {
          axisLockPeakBounceY = bouncerPos[1] ?? 0;
        }
      },
      async finish(durationMs) {
        const topBrick = towerBricks[towerBricks.length - 1]!;
        towerCollapsedTopY = readEntityY(harness.world, topBrick);
        const minBodyY = measureMinEntityY(harness.world, tracked);
        const calmBricks = countCalmTowerBricks(harness.physics, towerBricks);
        const childBallY = readEntityY(harness.world, childProbeBall);
        const negScaleBallY = readEntityY(harness.world, negScaleBall);
        if (refillProbe !== null) {
          voxelRefillRestY = readEntityY(harness.world, refillProbe);
        }
        const openCellHit = harness.physics.raycast(vec3.create(1.9, 2.2, 3.8), vec3.create(0, -1, 0), 1.4);
        const noGhostAfterRefill = openCellHit?.entity !== Number(voxelEntity);
        const trimeshHit = harness.physics.raycast(vec3.create(4.8, 2.0, -4.4), vec3.create(0, -1, 0), 1.9);
        const hfHit = harness.physics.raycast(vec3.create(-2.4, 2.0, 3.8), vec3.create(0, -1, 0), 1.9);
        const nanCount = countNonFiniteTransforms(harness.world, tracked);
        const tunnelingCount = minBodyY < -0.15 ? 1 : 0;

        const checks: CaseCheck[] = [
          check(
            '10-layer-tower-stable-pre-impact',
            Math.abs(towerRestTopY - initialTopBrickY) < 0.12,
            `restTopY=${towerRestTopY.toFixed(3)}m`,
            `within 0.12m of ${initialTopBrickY.toFixed(3)}m`,
          ),
          check(
            'tower-collapses-and-settles-on-impact',
            towerCollapsedTopY < initialTopBrickY - 0.8 && calmBricks >= 16,
            `collapsedTopY=${towerCollapsedTopY.toFixed(3)}m, settled=${calmBricks}/20`,
            'top brick drops >0.8m and >=16/20 bricks settle/sleep',
          ),
          check(
            'axis-lock-and-restitution',
            axisLockMaxDriftXZ < 1e-3 && axisLockPeakBounceY > 1.2,
            `driftXZ=${axisLockMaxDriftXZ.toExponential(2)}m, bounceY=${axisLockPeakBounceY.toFixed(2)}m`,
            'driftXZ < 1e-3m and bounceY > 1.2m',
          ),
          check(
            'hierarchy-and-negative-zero-scale-static',
            childBallY > 1.5 &&
              negScaleBallY > 1.0 &&
              !zeroScaleInitialHit &&
              zeroScaleRestoredHit,
            `childY=${childBallY.toFixed(2)}m, negY=${negScaleBallY.toFixed(2)}m, zero->restored=${!zeroScaleInitialHit}/${zeroScaleRestoredHit}`,
            'parented + negative-scale support bodies; zero-scale passes then restores',
          ),
          check(
            'trimesh-and-heightfield-derived-colliders',
            trimeshHit?.entity === Number(trimeshEntity) && hfHit?.entity === Number(hfEntity),
            `trimeshEntity=${trimeshHit?.entity}/${Number(trimeshEntity)}, hfEntity=${hfHit?.entity}/${Number(hfEntity)}`,
            'both derived static surfaces hit accurately above floor',
          ),
          check(
            'live-voxel-dig-and-fill-zero-ghost',
            voxelPreDigY > 1.3 &&
              voxelPostDigY < 0.6 &&
              voxelAirHoleClear &&
              voxelRefillRestY > 1.3 &&
              noGhostAfterRefill,
            `preDigY=${voxelPreDigY.toFixed(2)}m -> postDigY=${voxelPostDigY.toFixed(2)}m -> refillY=${voxelRefillRestY.toFixed(2)}m, ghostFree=${voxelAirHoleClear && noGhostAfterRefill}`,
            'dig drops cargo immediately; refill supports new block with 0 ghost collisions',
          ),
          check(
            'zero-nan-and-zero-floor-tunneling',
            nanCount === 0 && tunnelingCount === 0,
            `nan=${nanCount}, tunnel=${tunnelingCount}, minY=${minBodyY.toFixed(2)}m`,
            '0 NaN and 0 floor tunneling',
          ),
        ];

        return {
          id: 'V1',
          title: caseV1Definition.title,
          passed: checks.every((c) => c.passed),
          totalFrames: 240,
          keyframeTick: 96,
          durationMs,
          nanCount,
          tunnelingCount,
          debugLineFloatCount: harness.readDebugLineFloats(),
          metrics: {
            towerRestTopY: Number(towerRestTopY.toFixed(4)),
            towerCollapsedTopY: Number(towerCollapsedTopY.toFixed(4)),
            calmBricks,
            voxelPreDigY: Number(voxelPreDigY.toFixed(4)),
            voxelPostDigY: Number(voxelPostDigY.toFixed(4)),
            voxelRefillRestY: Number(voxelRefillRestY.toFixed(4)),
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
