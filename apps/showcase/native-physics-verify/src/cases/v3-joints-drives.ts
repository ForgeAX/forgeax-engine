import type { EntityHandle } from '@forgeax/engine-ecs';
import {
  Joint,
  JointDriveValue,
  JointKindValue,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import { Transform } from '@forgeax/engine-scene';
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

const CAMERA_V3: CaseCameraPose = {
  eye: [0.0, 4.6, 11.4],
  target: [0.0, 2.2, 0.0],
};

function yawRadians(quatArr: ArrayLike<number>): number {
  const qy = quatArr[1] ?? 0;
  const qw = quatArr[3] ?? 1;
  return 2 * Math.atan2(qy, qw);
}

function areAllJointsActive(
  physics: ReturnType<typeof createVisualCaseHarness>['physics'],
  entities: readonly EntityHandle[],
): { allSixActive: boolean; errorCount: number; finalCount: number } {
  const errorCount = (physics.getJointErrors?.() ?? []).length;
  const allSixActive = entities.every((e) => physics.getJointStatus?.(Number(e))?.state === 'active');
  const finalCount = physics.getJointCount?.() ?? entities.length;
  return { allSixActive, errorCount, finalCount };
}

function readEntityYOr(
  world: ReturnType<typeof createVisualCaseHarness>['world'],
  entity: EntityHandle,
  fallback: number,
): number {
  return world.get(entity, Transform).unwrap().pos[1] ?? fallback;
}

export const caseV3Definition: VerificationCaseDefinition = {
  id: 'V3',
  title: 'All 6 Joint Kinds (Fixed/Hinge/Slider/Ball/Distance/Spring) + Limits & In-Place Drive Retargeting',
  camera: CAMERA_V3,
  async create(session, sharedAssets) {
    const harness = createVisualCaseHarness(session.physicsWorld, CAMERA_V3, sharedAssets);
    const tracked: EntityHandle[] = [];

    harness.spawnPhysicsBox({
      pos: [0, -0.25, 0],
      halfExtents: [9.0, 0.25, 4.5],
      color: PALETTE.slateFloor,
      bodyType: RigidBodyTypeValue.static,
    });

    const spawnAnchor = (x: number, y = 3.4) =>
      harness.spawnPhysicsBox({
        pos: [x, y, 0],
        halfExtents: [0.22, 0.22, 0.22],
        color: PALETTE.stoneStatic,
        bodyType: RigidBodyTypeValue.static,
      });

    // 1) Fixed joint at x = -5.0
    const fixedAnchor = spawnAnchor(-5.0, 2.8);
    const fixedArm = harness.spawnPhysicsBox({
      pos: [-4.25, 2.8, 0],
      halfExtents: [0.45, 0.14, 0.18],
      color: PALETTE.violetJoint,
      bodyExtra: { canSleep: false },
    });
    harness.world
      .addComponent(fixedArm, {
        component: Joint,
        data: { kind: JointKindValue.fixed, connectedTo: fixedAnchor },
      })
      .unwrap();
    tracked.push(fixedArm);

    // 2) Hinge joint with limits [-0.65, 0.65] rad & position drive at x = -3.0
    const hingeAnchor = spawnAnchor(-3.0, 2.4);
    const hingeDoor = harness.spawnPhysicsBox({
      pos: [-2.35, 2.4, 0],
      halfExtents: [0.55, 0.28, 0.08],
      color: PALETTE.amberTower,
      bodyExtra: { gravityScale: 0, canSleep: false, angularDamping: 0.3 },
    });
    harness.world
      .addComponent(hingeDoor, {
        component: Joint,
        data: {
          kind: JointKindValue.hinge,
          connectedTo: hingeAnchor,
          anchor: [-0.65, 0, 0],
          axis: [0, 1, 0],
          limited: true,
          limitMin: -0.65,
          limitMax: 0.65,
          drive: JointDriveValue.position,
          driveTarget: 0.5,
          driveStiffness: 180,
          driveDamping: 22,
        },
      })
      .unwrap();
    tracked.push(hingeDoor);

    // 3) Slider joint with limits [-0.75, 0.75] m & position drive along Y at x = -1.0
    const sliderAnchor = spawnAnchor(-1.0, 2.6);
    const sliderPiston = harness.spawnPhysicsBox({
      pos: [-1.0, 2.6, 0],
      halfExtents: [0.26, 0.26, 0.26],
      color: PALETTE.tealDynamic,
      bodyExtra: { gravityScale: 0, canSleep: false, linearDamping: 0.2 },
    });
    harness.world
      .addComponent(sliderPiston, {
        component: Joint,
        data: {
          kind: JointKindValue.slider,
          connectedTo: sliderAnchor,
          axis: [0, 1, 0],
          limited: true,
          limitMin: -0.75,
          limitMax: 0.75,
          drive: JointDriveValue.position,
          driveTarget: 0.55,
          driveStiffness: 200,
          driveDamping: 26,
        },
      })
      .unwrap();
    tracked.push(sliderPiston);

    // 4) Ball joint pendulum at x = +1.0
    const ballAnchor = spawnAnchor(1.0, 3.4);
    const ballBob = harness.spawnPhysicsSphere({
      pos: [1.85, 3.0, 0.2],
      radius: 0.26,
      color: PALETTE.coralImpact,
      bodyExtra: { canSleep: false, linearDamping: 0.05 },
    });
    harness.world
      .addComponent(ballBob, {
        component: Joint,
        data: {
          kind: JointKindValue.ball,
          connectedTo: ballAnchor,
          anchor: [-0.85, 0.4, -0.2],
        },
      })
      .unwrap();
    tracked.push(ballBob);

    // 5) Distance rope tether at x = +3.0 (max distance 1.15 m)
    const distAnchor = spawnAnchor(3.0, 3.4);
    const distBob = harness.spawnPhysicsSphere({
      pos: [3.4, 2.8, 0],
      radius: 0.24,
      color: PALETTE.azureCharacter,
      bodyExtra: { canSleep: false, linearDamping: 0.1 },
    });
    harness.world
      .addComponent(distBob, {
        component: Joint,
        data: {
          kind: JointKindValue.distance,
          connectedTo: distAnchor,
          length: 1.15,
        },
      })
      .unwrap();
    tracked.push(distBob);

    // 6) Spring joint oscillator at x = +5.0 (rest length 1.1 m, released from 0.45 m)
    const springAnchor = spawnAnchor(5.0, 3.4);
    const springBob = harness.spawnPhysicsSphere({
      pos: [5.0, 2.95, 0],
      radius: 0.25,
      color: PALETTE.goldSensor,
      bodyExtra: { canSleep: false, linearDamping: 0.15, translationAxes: 2 },
    });
    harness.world
      .addComponent(springBob, {
        component: Joint,
        data: {
          kind: JointKindValue.spring,
          connectedTo: springAnchor,
          length: 1.1,
          stiffness: 85,
          damping: 7,
        },
      })
      .unwrap();
    tracked.push(springBob);

    harness.step();

    // Inspect underlying raw Rapier joint handle if exposed, plus public constraint count
    const rawWorld = (harness.physics as unknown as { raw?: { impulseJoints?: { len(): number; forEach(cb: (j: { handle: number }) => void): void } } }).raw;
    const captureJointHandles = (): string => {
      if (!rawWorld?.impulseJoints) return 'opaque-native';
      const ids: number[] = [];
      rawWorld.impulseJoints.forEach((j) => ids.push(j.handle));
      return ids.sort((a, b) => a - b).join(',');
    };
    const initialJointHandleSignature = captureJointHandles();
    const initialJointCount = harness.physics.getJointCount?.() ?? 6;

    let hingePositiveYaw = 0;
    let hingeNegativeYaw = 0;
    let hingeMaxAbsYaw = 0;
    let sliderPositiveDeltaY = 0;
    let sliderNegativeDeltaY = 0;
    let sliderMaxAbsDeltaY = 0;
    let maxDistanceLen = 0;
    let jointHandlePreservedAcrossRetarget = true;

    return {
      id: 'V3',
      title: caseV3Definition.title,
      totalFrames: 210,
      keyframeTick: 105,
      camera: CAMERA_V3,
      world: harness.world,
      stepFrame(tick) {
        if (tick === 85) {
          hingePositiveYaw = yawRadians(harness.world.get(hingeDoor, Transform).unwrap().quat);
          sliderPositiveDeltaY =
            (harness.world.get(sliderPiston, Transform).unwrap().pos[1] ?? 2.6) - 2.6;

          // Live retarget ONLY driveTarget (without rebuilding joint!)
          const curHinge = harness.world.get(hingeDoor, Joint).unwrap();
          harness.world
            .set(hingeDoor, Joint, {
              ...curHinge,
              driveTarget: -0.5,
            })
            .unwrap();
          const curSlider = harness.world.get(sliderPiston, Joint).unwrap();
          harness.world
            .set(sliderPiston, Joint, {
              ...curSlider,
              driveTarget: -0.55,
            })
            .unwrap();
        }

        harness.step();

        if (tick === 90) {
          const afterRetargetHandles = captureJointHandles();
          jointHandlePreservedAcrossRetarget =
            afterRetargetHandles === initialJointHandleSignature;
        }

        const yaw = Math.abs(yawRadians(harness.world.get(hingeDoor, Transform).unwrap().quat));
        if (yaw > hingeMaxAbsYaw) hingeMaxAbsYaw = yaw;

        const dy = Math.abs(
          (harness.world.get(sliderPiston, Transform).unwrap().pos[1] ?? 2.6) - 2.6,
        );
        if (dy > sliderMaxAbsDeltaY) sliderMaxAbsDeltaY = dy;

        const dp = harness.world.get(distBob, Transform).unwrap().pos;
        const dLen = Math.hypot((dp[0] ?? 3) - 3.0, (dp[1] ?? 3.4) - 3.4, dp[2] ?? 0);
        if (dLen > maxDistanceLen) maxDistanceLen = dLen;
      },
      async finish(durationMs) {
        hingeNegativeYaw = yawRadians(harness.world.get(hingeDoor, Transform).unwrap().quat);
        sliderNegativeDeltaY = readEntityYOr(harness.world, sliderPiston, 2.6) - 2.6;
        const fixedY = readEntityYOr(harness.world, fixedArm, 0);
        const ballPos = harness.world.get(ballBob, Transform).unwrap().pos;
        const ballDist = Math.hypot((ballPos[0] ?? 1) - 1.0, (ballPos[1] ?? 3.4) - 3.4, ballPos[2] ?? 0);
        const springFinalLen = 3.4 - readEntityYOr(harness.world, springBob, 3.4);
        const jointStatus = areAllJointsActive(harness.physics, [
          fixedArm,
          hingeDoor,
          sliderPiston,
          ballBob,
          distBob,
          springBob,
        ]);
        const allSixActive = jointStatus.allSixActive;
        const jointErrors = { length: jointStatus.errorCount };
        const finalJointCount = jointStatus.finalCount;
        const nanCount = countNonFiniteTransforms(harness.world, tracked);

        const checks: CaseCheck[] = [
          check(
            'all-six-joints-active-zero-errors',
            allSixActive && jointErrors.length === 0 && finalJointCount === initialJointCount,
            `active=${allSixActive}, errors=${jointErrors.length}, count=${finalJointCount}`,
            'all 6 joints active with 0 sync errors',
          ),
          check(
            'fixed-ball-distance-spring-constraints',
            Math.abs(fixedY - 2.8) < 0.06 &&
              ballDist > 0.7 &&
              ballDist < 1.15 &&
              maxDistanceLen <= 1.24 &&
              springFinalLen > 0.85 &&
              springFinalLen < 1.55,
            `fixedY=${fixedY.toFixed(2)}m, ballR=${ballDist.toFixed(2)}m, maxDist=${maxDistanceLen.toFixed(2)}m, springL=${springFinalLen.toFixed(2)}m`,
            'fixed welded, ball tethered, distance <= limit, spring settles near rest+gravity',
          ),
          check(
            'hinge-and-slider-limits-respected',
            hingeMaxAbsYaw <= 0.72 && sliderMaxAbsDeltaY <= 0.8,
            `maxHingeYaw=${hingeMaxAbsYaw.toFixed(3)}rad, maxSliderDY=${sliderMaxAbsDeltaY.toFixed(3)}m`,
            'hinge <= 0.72rad (limit 0.65) and slider <= 0.80m (limit 0.75)',
          ),
          check(
            'live-drive-retarget-without-joint-rebuild',
            hingePositiveYaw > 0.25 &&
              hingeNegativeYaw < -0.25 &&
              sliderPositiveDeltaY > 0.3 &&
              sliderNegativeDeltaY < -0.3 &&
              jointHandlePreservedAcrossRetarget,
            `hinge:${hingePositiveYaw.toFixed(2)}->${hingeNegativeYaw.toFixed(2)}rad, slider:${sliderPositiveDeltaY.toFixed(2)}->${sliderNegativeDeltaY.toFixed(2)}m, handlePreserved=${jointHandlePreservedAcrossRetarget}`,
            'both drives reverse smoothly to new target with unchanged joint handles',
          ),
          check('zero-nan', nanCount === 0, `nan=${nanCount}`, '0 NaN'),
        ];

        return {
          id: 'V3',
          title: caseV3Definition.title,
          passed: checks.every((c) => c.passed),
          totalFrames: 210,
          keyframeTick: 105,
          durationMs,
          nanCount,
          tunnelingCount: 0,
          debugLineFloatCount: harness.readDebugLineFloats(),
          metrics: {
            hingePositiveYaw: Number(hingePositiveYaw.toFixed(4)),
            hingeNegativeYaw: Number(hingeNegativeYaw.toFixed(4)),
            sliderPositiveDeltaY: Number(sliderPositiveDeltaY.toFixed(4)),
            sliderNegativeDeltaY: Number(sliderNegativeDeltaY.toFixed(4)),
            jointHandlePreservedAcrossRetarget,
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
