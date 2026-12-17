import type { EntityHandle } from '@forgeax/engine-ecs';
import { vec3 } from '@forgeax/engine-math';
import {
  CollidingEntities,
  collisionLayers,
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

const CAMERA_V4: CaseCameraPose = {
  eye: [0.4, 5.4, 11.2],
  target: [0.2, 1.3, 0.0],
};

const LAYERS = collisionLayers(['world', 'targetA', 'decoyB', 'sensor']);

function runV4SpatialAudit(physics: ReturnType<typeof createVisualCaseHarness>['physics']) {
  const nearest = physics.raycast(vec3.create(-5.0, 1.2, -2.2), vec3.create(1, 0, 0), 12.0);
  const allUnfiltered = physics.raycastAll?.([-5.0, 1.2, -2.2], [1, 0, 0], 12.0);
  const allFilteredTargetA = physics.raycastAll?.([-5.0, 1.2, -2.2], [1, 0, 0], 12.0, {
    groups: LAYERS.query(['targetA']),
  });
  const swept = physics.castShape?.(
    { kind: 'sphere', radius: 0.3 },
    { position: [-4.5, 1.2, -2.2] },
    [1, 0, 0],
    10.0,
    { groups: LAYERS.query(['targetA']) },
  );
  const overlapped = physics.overlapShape?.(
    { kind: 'box', halfExtents: [2.5, 0.5, 0.5] },
    { position: [0.0, 1.2, -2.2] },
    { groups: LAYERS.query(['targetA', 'decoyB']) },
  );
  return {
    nearest,
    allHits: allUnfiltered?.ok ? allUnfiltered.value : [],
    maskedHits: allFilteredTargetA?.ok ? allFilteredTargetA.value : [],
    sweptHit: swept?.ok ? swept.value : undefined,
    overlapIds: overlapped?.ok ? overlapped.value : [],
  };
}

export const caseV4Definition: VerificationCaseDefinition = {
  id: 'V4',
  title: 'Spatial Queries (Raycast/RaycastAll/CastShape/OverlapShape + Layer Masks) + Paired Sensor Events + High-Speed CCD',
  camera: CAMERA_V4,
  async create(session, sharedAssets) {
    const harness = createVisualCaseHarness(session.physicsWorld, CAMERA_V4, sharedAssets);
    const tracked: EntityHandle[] = [];

    harness.spawnPhysicsBox({
      pos: [0, -0.25, 0],
      halfExtents: [9.0, 0.25, 6.0],
      color: PALETTE.slateFloor,
      bodyType: RigidBodyTypeValue.static,
      colliderExtra: { collisionGroups: LAYERS.groups('world') },
    });

    // Lane 1 (z = -2.2): 3 aligned laser targets + layer-masked decoy
    const laserBeamVisual = harness.spawnVisualBox(
      [-1.0, 1.2, -2.2],
      [4.2, 0.04, 0.04],
      PALETTE.crimsonLaser,
    );
    tracked.push(laserBeamVisual);

    const target1 = harness.spawnPhysicsBox({
      pos: [-2.0, 1.2, -2.2],
      halfExtents: [0.25, 0.6, 0.45],
      color: PALETTE.tealDynamic,
      bodyType: RigidBodyTypeValue.static,
      colliderExtra: { collisionGroups: LAYERS.groups('targetA') },
    });
    const decoyMid = harness.spawnPhysicsBox({
      pos: [0.0, 1.2, -2.2],
      halfExtents: [0.25, 0.6, 0.45],
      color: PALETTE.stoneStatic,
      bodyType: RigidBodyTypeValue.static,
      colliderExtra: { collisionGroups: LAYERS.groups('decoyB') },
    });
    const target3 = harness.spawnPhysicsBox({
      pos: [2.0, 1.2, -2.2],
      halfExtents: [0.25, 0.6, 0.45],
      color: PALETTE.tealDynamic,
      bodyType: RigidBodyTypeValue.static,
      colliderExtra: { collisionGroups: LAYERS.groups('targetA') },
    });

    // Lane 2 (z = 0.0): Gold Sensor Gate + traversing dynamic/kinematic courier
    const sensorGate = harness.spawnPhysicsBox({
      pos: [0.0, 1.1, 0.0],
      halfExtents: [0.55, 0.9, 0.65],
      color: PALETTE.goldSensor,
      bodyType: RigidBodyTypeValue.static,
      colliderExtra: { isSensor: true },
    });
    harness.world.addComponent(sensorGate, { component: CollidingEntities, data: {} }).unwrap();

    const courier = harness.spawnPhysicsSphere({
      pos: [-3.6, 1.1, 0.0],
      radius: 0.28,
      color: PALETTE.azureCharacter,
      bodyType: RigidBodyTypeValue.kinematic,
    });
    harness.world.addComponent(courier, { component: CollidingEntities, data: {} }).unwrap();
    tracked.push(courier);

    // Lane 3 (z = +2.3): High-speed CCD bullet vs thin 8cm steel plate + witness block behind plate
    const thinArmorPlate = harness.spawnPhysicsBox({
      pos: [1.8, 1.3, 2.3],
      halfExtents: [0.04, 1.1, 0.9],
      color: PALETTE.silverPlate,
      bodyType: RigidBodyTypeValue.static,
      colliderExtra: { restitution: 0.25, friction: 0.4 },
    });
    const witnessBlock = harness.spawnPhysicsBox({
      pos: [2.55, 0.55, 2.3],
      halfExtents: [0.25, 0.55, 0.4],
      color: PALETTE.amberTower,
      bodyExtra: { mass: 0.5 },
    });
    tracked.push(witnessBlock);

    const ccdBullet = harness.spawnPhysicsSphere({
      pos: [-4.2, 1.3, 2.3],
      radius: 0.14,
      color: PALETTE.coralImpact,
      bodyExtra: { ccdEnabled: true, gravityScale: 0, canSleep: false, mass: 0.4 },
      colliderExtra: { restitution: 0.2 },
    });
    tracked.push(ccdBullet);

    harness.step();
    // Fire CCD bullet at 96 m/s (1.60 m/frame -> 20x thicker than the 0.08m plate!)
    harness.physics.setBodyMotion?.(Number(ccdBullet), {
      position: [-4.2, 1.3, 2.3],
      rotation: [0, 0, 0, 1],
      linearVelocity: [96.0, 0, 0],
      angularVelocity: [0, 0, 0],
    });

    let wasInsideSensor = false;
    let sensorEnterCount = 0;
    let sensorExitCount = 0;
    let sensorOverlapConfirmed = false;
    let bulletMaxX = -4.2;

    return {
      id: 'V4',
      title: caseV4Definition.title,
      totalFrames: 150,
      keyframeTick: 72,
      camera: CAMERA_V4,
      world: harness.world,
      stepFrame(tick) {
        // Move courier smoothly from x = -3.6 to x = +3.6 across sensor gate at x = 0
        const courierX = -3.6 + (7.2 * (tick + 1)) / 150;
        harness.world
          .set(courier, Transform, {
            pos: [courierX, 1.1, 0.0],
            quat: [0, 0, 0, 1],
            scale: [0.28, 0.28, 0.28],
          })
          .unwrap();

        harness.step();

        const colliding = harness.world.get(sensorGate, CollidingEntities).unwrap().entities;
        const nowInside = colliding.includes(Number(courier));
        if (nowInside && !wasInsideSensor) sensorEnterCount += 1;
        if (!nowInside && wasInsideSensor) sensorExitCount += 1;
        wasInsideSensor = nowInside;

        if (nowInside) {
          const overlaps = harness.physics.getSensorOverlaps?.(Number(sensorGate));
          if (overlaps?.ok && overlaps.value.current.some((o) => o.entity === Number(courier))) {
            sensorOverlapConfirmed = true;
          }
        }

        const bx = harness.world.get(ccdBullet, Transform).unwrap().pos[0] ?? -4.2;
        if (bx > bulletMaxX) bulletMaxX = bx;
      },
      async finish(durationMs) {
        const { nearest, allHits, maskedHits, sweptHit, overlapIds } = runV4SpatialAudit(harness.physics);
        const witnessX = harness.world.get(witnessBlock, Transform).unwrap().pos[0] ?? 2.55;
        const ccdPenetrated = bulletMaxX > 1.82 || Math.abs(witnessX - 2.55) > 0.05;
        const tunnelingCount = ccdPenetrated ? 1 : 0;
        const nanCount = countNonFiniteTransforms(harness.world, tracked);

        const checks: CaseCheck[] = [
          check(
            'raycast-and-raycastAll-ordered',
            nearest?.entity === Number(target1) &&
              Math.abs((nearest?.timeOfImpact ?? 0) - 2.75) < 0.05 &&
              allHits.length === 3 &&
              allHits[1]?.entity === Number(decoyMid),
            `nearestToi=${(nearest?.timeOfImpact ?? -1).toFixed(3)}m, allCount=${allHits.length}`,
            'nearest hits target1 at 2.75m and raycastAll returns all 3 targets in order',
          ),
          check(
            'collision-layer-mask-filtering',
            maskedHits.length === 2 &&
              maskedHits[0]?.entity === Number(target1) &&
              maskedHits[1]?.entity === Number(target3),
            `maskedEntities=[${maskedHits.map((h) => h.entity).join(',')}]`,
            'QueryFilter.groups excludes decoyB and returns [target1, target3]',
          ),
          check(
            'castShape-and-overlapShape',
            sweptHit?.entity === Number(target1) &&
              Math.abs((sweptHit?.distance ?? 0) - 1.95) < 0.06 &&
              overlapIds.length === 3,
            `castDist=${(sweptHit?.distance ?? -1).toFixed(3)}m, overlapCount=${overlapIds.length}`,
            'castShape stops 0.30m sphere at 1.95m; overlapShape finds all 3 targets',
          ),
          check(
            'sensor-enter-exit-paired-zero-missed',
            sensorEnterCount === 1 &&
              sensorExitCount === 1 &&
              !wasInsideSensor &&
              sensorOverlapConfirmed,
            `enter=${sensorEnterCount}, exit=${sensorExitCount}, overlapRoster=${sensorOverlapConfirmed}`,
            '1 enter + 1 exit (0 unpaired) + getSensorOverlaps confirmed',
          ),
          check(
            'high-speed-ccd-thin-plate-zero-penetration',
            !ccdPenetrated && Number(thinArmorPlate) > 0,
            `bulletMaxX=${bulletMaxX.toFixed(3)}m (plateX=1.80m), witnessX=${witnessX.toFixed(3)}m`,
            '96 m/s bullet arrested by 8cm plate with 0 penetration',
          ),
          check('zero-nan', nanCount === 0, `nan=${nanCount}`, '0 NaN'),
        ];

        return {
          id: 'V4',
          title: caseV4Definition.title,
          passed: checks.every((c) => c.passed),
          totalFrames: 150,
          keyframeTick: 72,
          durationMs,
          nanCount,
          tunnelingCount,
          debugLineFloatCount: harness.readDebugLineFloats(),
          metrics: {
            raycastAllCount: allHits.length,
            maskedHitCount: maskedHits.length,
            sensorEnterCount,
            sensorExitCount,
            bulletMaxXM: Number(bulletMaxX.toFixed(4)),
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
