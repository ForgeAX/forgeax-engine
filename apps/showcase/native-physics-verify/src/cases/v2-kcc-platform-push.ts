import { defineSystem, type EntityHandle, FixedUpdate } from '@forgeax/engine-ecs';
import { vec3 } from '@forgeax/engine-math';
import {
  CharacterController,
  Collider,
  ColliderShapeValue,
  PhysicsSimulation,
  PhysicsSync,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import { MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { PropagateTransformsFixed, Transform } from '@forgeax/engine-scene';
import {
  countNonFiniteTransforms,
  createVisualCaseHarness,
  PALETTE,
} from '../scene/visual-kit.ts';
import type { CaseCameraPose, CaseCheck } from '../types.ts';
import { check, type VerificationCaseDefinition } from './case-contract.ts';

const CAMERA_V2: CaseCameraPose = {
  eye: [0.5, 5.8, 11.8],
  target: [0.2, 1.1, 0.0],
};

const quatZDeg = (deg: number): [number, number, number, number] => {
  const half = (deg * Math.PI) / 360;
  return [0, 0, Math.sin(half), Math.cos(half)];
};
const quatYRad = (rad: number): [number, number, number, number] => [
  0,
  Math.sin(rad * 0.5),
  0,
  Math.cos(rad * 0.5),
];

export const caseV2Definition: VerificationCaseDefinition = {
  id: 'V2',
  title: 'KCC Slopes/Autostep/Snap/Crouch Resize + Moving/Rotating Platform Carry + Box Pushing',
  camera: CAMERA_V2,
  async create(session, sharedAssets) {
    const harness = createVisualCaseHarness(session.physicsWorld, CAMERA_V2, sharedAssets);
    const tracked: EntityHandle[] = [];

    // Ground slab (top y = 0.0)
    harness.spawnPhysicsBox({
      pos: [0, -0.25, 0],
      halfExtents: [11.0, 0.25, 6.5],
      color: PALETTE.slateFloor,
      bodyType: RigidBodyTypeValue.static,
    });

    // Lane 1 (z = -2.4): Continuous uphill ramp (18 deg) -> flat crest -> continuous downhill ramp (-16 deg)
    // Uphill center (-3.0, 0.35), halfExtents [1.6, 0.12, 0.7] at +18 deg -> top runs from (-4.5, 0.0) to (-1.5, 0.96)
    harness.spawnPhysicsBox({
      pos: [-3.0, 0.36, -2.4],
      halfExtents: [1.6, 0.12, 0.7],
      rotation: quatZDeg(18),
      color: PALETTE.stoneStatic,
      bodyType: RigidBodyTypeValue.static,
    });
    // Crest slab from x = -1.6 to x = -0.2, top y = 0.95
    harness.spawnPhysicsBox({
      pos: [-0.9, 0.83, -2.4],
      halfExtents: [0.75, 0.12, 0.7],
      color: PALETTE.stoneStatic,
      bodyType: RigidBodyTypeValue.static,
    });
    // Downhill center (+1.25, 0.39), halfExtents [1.65, 0.12, 0.7] at -16 deg -> top runs smoothly from (-0.3, 0.96) down to (+2.8, 0.05)
    harness.spawnPhysicsBox({
      pos: [1.25, 0.39, -2.4],
      halfExtents: [1.65, 0.12, 0.7],
      rotation: quatZDeg(-16),
      color: PALETTE.stoneStatic,
      bodyType: RigidBodyTypeValue.static,
    });

    // Lane 2 (z = 0.0): 4 wide-tread stairs (0.80m tread, 0.20m risers -> top y = 0.80m) + crouch lintel + dynamic crate
    for (let s = 0; s < 4; s++) {
      const top = (s + 1) * 0.2;
      harness.spawnPhysicsBox({
        pos: [-4.6 + s * 0.8, top * 0.5, 0.0],
        halfExtents: [0.42, top * 0.5, 0.75],
        color: PALETTE.stoneStatic,
        bodyType: RigidBodyTypeValue.static,
      });
    }
    // Extended top platform from x = -1.8 to x = +4.6 at top y = 0.80
    harness.spawnPhysicsBox({
      pos: [1.4, 0.4, 0.0],
      halfExtents: [3.2, 0.4, 0.8],
      color: PALETTE.stoneStatic,
      bodyType: RigidBodyTypeValue.static,
    });
    // Low overhead lintel at x = 0.2: bottom at y = 0.80 + 0.92 = 1.72m
    // Standing character height = 1.20m (blocked); crouched character height = 0.68m (passes cleanly!)
    harness.spawnPhysicsBox({
      pos: [0.2, 1.97, 0.0],
      halfExtents: [0.45, 0.25, 0.8],
      color: PALETTE.coralImpact,
      bodyType: RigidBodyTypeValue.static,
    });
    const crateInitialX = 1.8;
    const pushCrate = harness.spawnPhysicsBox({
      pos: [crateInitialX, 1.15, 0.0],
      halfExtents: [0.32, 0.32, 0.32],
      color: PALETTE.amberTower,
      bodyExtra: { mass: 1.0, linearDamping: 0.25 },
      colliderExtra: { friction: 0.25 },
    });
    tracked.push(pushCrate);

    // Lane 3 (z = +2.4): Moving + rotating kinematic platform carrying an idle KCC rider
    const movingPlatform = harness.spawnPhysicsBox({
      pos: [-2.0, 0.35, 2.4],
      halfExtents: [1.3, 0.15, 1.3],
      color: PALETTE.emeraldVoxel,
      bodyType: RigidBodyTypeValue.kinematic,
      colliderExtra: { friction: 1.0 },
    });
    tracked.push(movingPlatform);

    // Keep Transform.scale = [1, 1, 1] on KCC entities so Collider radius/halfHeight are direct SI metres!
    const spawnKcc = (pos: [number, number, number], color = PALETTE.azureCharacter) => {
      const mat = harness.material(color);
      const e = harness.world
        .spawn(
          {
            component: Transform,
            data: { pos, quat: [0, 0, 0, 1], scale: [1, 1, 1] },
          },
          { component: MeshFilter, data: { assetHandle: harness.cylinderMesh as never } },
          { component: MeshRenderer, data: { materials: [mat as never] } },
          { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
          {
            component: Collider,
            data: {
              shape: ColliderShapeValue.capsule,
              radius: 0.24,
              halfHeight: 0.36, // total height = 2*(0.36 + 0.24) = 1.20m > 0.92m lintel clearance!
              friction: 0.6,
            },
          },
          {
            component: CharacterController,
            data: {
              offset: 0.02,
              maxSlopeClimbDeg: 45,
              minSlopeSlideDeg: 50,
              autoStepMaxHeight: 0.32,
              autoStepMinWidth: 0.12,
              snapToGroundDist: 0.28,
            },
          },
        )
        .unwrap();
      tracked.push(e);
      return e;
    };

    const slopeWalker = spawnKcc([-5.2, 0.64, -2.4]);
    const stairCrouchPusher = spawnKcc([-5.6, 0.64, 0.0]);
    const platformRider = spawnKcc([-1.4, 1.14, 2.4], PALETTE.violetJoint);

    let simTick = 0;
    let slopePeakY = 0;
    let downhillGroundedTicks = 0;
    let downhillSampledTicks = 0;
    let stairReachedTop = false;
    let blockedBeforeCrouchX = -5.6;
    let crouched = false;
    let riderStartRelRadius = 0.6;

    // 1) Update kinematic platform BEFORE PropagateTransformsFixed so PhysicsSync computes platform velocity
    const platformMotionSys = defineSystem({
      name: 'v2-platform-motion',
      before: [PropagateTransformsFixed],
      queries: [],
      fn() {
        const platX = -2.0 + 2.8 * Math.sin((simTick / 220) * Math.PI * 0.5);
        const platYaw = (simTick / 220) * 1.05;
        harness.world
          .set(movingPlatform, Transform, {
            pos: [platX, 0.35, 2.4],
            quat: quatYRad(platYaw),
            scale: [2.6, 0.3, 2.6],
          })
          .unwrap();
      },
    });

    // 2) Execute KCC moveAndSlide AFTER PhysicsSync and BEFORE PhysicsSimulation
    const kccDriveSys = defineSystem({
      name: 'v2-kcc-drive',
      after: [PhysicsSync],
      before: [PhysicsSimulation],
      queries: [],
      fn() {
        const pw = harness.physics;
        if (pw.hasBody(Number(slopeWalker))) {
          // Pure horizontal intent + modest gravity while airborne; ground-snap handles downhill adherence
          const grounded = harness.world.get(slopeWalker, CharacterController).unwrap().grounded;
          const dy = grounded ? -0.005 : -0.06;
          pw.moveAndSlide(Number(slopeWalker), vec3.create(0.042, dy, 0));
          const sp = harness.world.get(slopeWalker, Transform).unwrap().pos;
          if ((sp[1] ?? 0) > slopePeakY) slopePeakY = sp[1] ?? 0;
          if ((sp[0] ?? 0) > 0.0 && (sp[0] ?? 0) < 2.2) {
            downhillSampledTicks += 1;
            if (harness.world.get(slopeWalker, CharacterController).unwrap().grounded) {
              downhillGroundedTicks += 1;
            }
          }
        }

        if (pw.hasBody(Number(stairCrouchPusher))) {
          const grounded = harness.world
            .get(stairCrouchPusher, CharacterController)
            .unwrap().grounded;
          pw.moveAndSlide(
            Number(stairCrouchPusher),
            vec3.create(0.048, grounded ? -0.01 : -0.07, 0),
            { applyImpulsesToDynamicBodies: true },
          );
          const cp = harness.world.get(stairCrouchPusher, Transform).unwrap().pos;
          if ((cp[0] ?? 0) > -1.8 && (cp[1] ?? 0) > 1.32) {
            stairReachedTop = true;
          }
        }

        if (pw.hasBody(Number(platformRider))) {
          const grounded = harness.world.get(platformRider, CharacterController).unwrap().grounded;
          pw.moveAndSlide(Number(platformRider), vec3.create(0, grounded ? -0.005 : -0.06, 0));
        }
      },
    });

    harness.world.addSystem(FixedUpdate, platformMotionSys).unwrap();
    harness.world.addSystem(FixedUpdate, kccDriveSys).unwrap();

    return {
      id: 'V2',
      title: caseV2Definition.title,
      totalFrames: 220,
      keyframeTick: 135,
      camera: CAMERA_V2,
      world: harness.world,
      stepFrame(tick) {
        simTick = tick;
        if (tick === 4) {
          const pp = harness.world.get(movingPlatform, Transform).unwrap().pos;
          const rp = harness.world.get(platformRider, Transform).unwrap().pos;
          riderStartRelRadius = Math.hypot(
            (rp[0] ?? 0) - (pp[0] ?? 0),
            (rp[2] ?? 0) - (pp[2] ?? 0),
          );
        }
        // At tick 125, standing character has reached the overhead lintel at x = 0.2 and stalled around x ~ -0.5
        if (tick === 125 && !crouched) {
          crouched = true;
          const curPos = harness.world.get(stairCrouchPusher, Transform).unwrap().pos;
          blockedBeforeCrouchX = curPos[0] ?? -5.6;
          // Live crouch capsule resize: shrink halfHeight 0.36 -> 0.10 (total height 0.68m < 0.92m lintel!)
          harness.world
            .set(stairCrouchPusher, Transform, {
              pos: [curPos[0] ?? 0, (curPos[1] ?? 1.42) - 0.25, curPos[2] ?? 0],
              quat: [0, 0, 0, 1],
              scale: [1, 0.65, 1],
            })
            .unwrap();
          harness.world
            .set(stairCrouchPusher, Collider, {
              shape: ColliderShapeValue.capsule,
              radius: 0.24,
              halfHeight: 0.1,
              friction: 0.6,
            })
            .unwrap();
        }
        harness.step();
      },
      async finish(durationMs) {
        const pusherPos = harness.world.get(stairCrouchPusher, Transform).unwrap().pos;
        const crateFinalX = harness.world.get(pushCrate, Transform).unwrap().pos[0] ?? crateInitialX;
        const cratePushDist = crateFinalX - crateInitialX;

        const platPos = harness.world.get(movingPlatform, Transform).unwrap().pos;
        const riderPos = harness.world.get(platformRider, Transform).unwrap().pos;
        const riderGrounded = harness.world.get(platformRider, CharacterController).unwrap().grounded;
        const riderFinalRelRadius = Math.hypot(
          (riderPos[0] ?? 0) - (platPos[0] ?? 0),
          (riderPos[2] ?? 0) - (platPos[2] ?? 0),
        );
        const platformCarryDrift = Math.abs(riderFinalRelRadius - riderStartRelRadius);

        const downhillGroundedRatio =
          downhillSampledTicks > 0 ? downhillGroundedTicks / downhillSampledTicks : 0;
        const nanCount = countNonFiniteTransforms(harness.world, tracked);

        const checks: CaseCheck[] = [
          check(
            'kcc-slope-climb-and-downhill-snap',
            slopePeakY > 1.48 && downhillGroundedRatio >= 0.85,
            `peakY=${slopePeakY.toFixed(2)}m, downhillGrounded=${(downhillGroundedRatio * 100).toFixed(0)}% (${downhillGroundedTicks}/${downhillSampledTicks})`,
            'climbs >1.48m and stays grounded >=85% descending slope via snapToGroundDist',
          ),
          check(
            'kcc-stair-autostep',
            stairReachedTop,
            `reachedStairTop=${stairReachedTop}`,
            'climbs 4x 0.20m risers cleanly via autoStepMaxHeight',
          ),
          check(
            'kcc-live-crouch-capsule-resize',
            blockedBeforeCrouchX > -1.2 &&
              blockedBeforeCrouchX < -0.2 &&
              (pusherPos[0] ?? 0) > 1.2,
            `preCrouchX=${blockedBeforeCrouchX.toFixed(2)}m -> postCrouchX=${(pusherPos[0] ?? 0).toFixed(2)}m`,
            'standing capsule blocked at lintel (~ -0.5m); live crouch resize passes underneath (>1.2m)',
          ),
          check(
            'kcc-moving-rotating-platform-carry',
            riderGrounded && (riderPos[0] ?? -2) > 0.8 && platformCarryDrift < 0.12,
            `riderX=${(riderPos[0] ?? 0).toFixed(2)}m, radialDrift=${platformCarryDrift.toFixed(3)}m, grounded=${riderGrounded}`,
            'carried >2.2m along translating+rotating platform with grounded=true and radial drift <0.12m',
          ),
          check(
            'kcc-dynamic-box-push',
            cratePushDist > 0.35,
            `cratePushDist=${cratePushDist.toFixed(3)}m`,
            'pushes dynamic crate > 0.35m naturally',
          ),
          check('zero-nan', nanCount === 0, `nan=${nanCount}`, '0 NaN'),
        ];

        return {
          id: 'V2',
          title: caseV2Definition.title,
          passed: checks.every((c) => c.passed),
          totalFrames: 220,
          keyframeTick: 135,
          durationMs,
          nanCount,
          tunnelingCount: 0,
          debugLineFloatCount: harness.readDebugLineFloats(),
          metrics: {
            slopePeakY: Number(slopePeakY.toFixed(4)),
            downhillGroundedRatio: Number(downhillGroundedRatio.toFixed(4)),
            blockedBeforeCrouchX: Number(blockedBeforeCrouchX.toFixed(4)),
            postCrouchX: Number((pusherPos[0] ?? 0).toFixed(4)),
            cratePushDistM: Number(cratePushDist.toFixed(4)),
            platformCarryDriftM: Number(platformCarryDrift.toFixed(4)),
          },
          checks,
        };
      },
      dispose() {
        harness.world.removeSystem(FixedUpdate, kccDriveSys);
        harness.world.removeSystem(FixedUpdate, platformMotionSys);
        harness.dispose();
      },
    };
  },
};
