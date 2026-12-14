import type { EntityHandle } from '@forgeax/engine-ecs';
import { bakeClothSurface, createMeshBuilder } from '@forgeax/engine-geometry';
import { Deformable, RigidBodyTypeValue, Wind } from '@forgeax/engine-physics';
import { MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Cloth, Transform } from '@forgeax/engine-scene';
import {
  countNonFiniteTransforms,
  createVisualCaseHarness,
  PALETTE,
  type RgbaColor,
  type VisualCaseHarness,
} from '../scene/visual-kit.ts';
import type { CaseCameraPose, CaseCheck } from '../types.ts';
import {
  check,
  type VerificationCaseDefinition,
} from './case-contract.ts';

const CAMERA_V5: CaseCameraPose = {
  eye: [1.2, 4.4, 9.6],
  target: [1.0, 1.8, 0.0],
};

interface BuiltClothSheet {
  readonly entity: EntityHandle;
  readonly cols: number;
  readonly rows: number;
  readonly triangles: readonly number[];
  readonly restEdgeMax: number;
}

function spawnClothSheet(
  harness: VisualCaseHarness,
  label: string,
  cols: number,
  rows: number,
  size: readonly [number, number],
  horizontal: boolean,
  pinPredicate: (c: number, r: number) => boolean,
  pos: readonly [number, number, number],
  color: RgbaColor,
): BuiltClothSheet {
  const rest: number[] = [];
  const triangles: number[] = [];
  const pinned: number[] = [];
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const u = (c / cols - 0.5) * size[0];
      const v = (r / rows) * size[1];
      if (horizontal) {
        rest.push(u, 0, v - size[1] * 0.5);
      } else {
        rest.push(u, -v, 0);
      }
      if (pinPredicate(c, r)) {
        pinned.push(r * (cols + 1) + c);
      }
      if (c < cols && r < rows) {
        const a = r * (cols + 1) + c;
        const b = a + 1;
        const d = a + (cols + 1);
        const e = d + 1;
        triangles.push(a, b, e, a, e, d);
      }
    }
  }
  const vCount = rest.length / 3;
  const mesh = createMeshBuilder({
    attributes: {
      position: Float32Array.from(rest),
      normal: Float32Array.from({ length: vCount * 3 }, (_, i) =>
        horizontal ? (i % 3 === 1 ? 1 : 0) : i % 3 === 2 ? 1 : 0,
      ),
      tangent: Float32Array.from({ length: vCount * 4 }, (_, i) =>
        i % 4 === 0 || i % 4 === 3 ? 1 : 0,
      ),
      uv: Float32Array.from({ length: vCount * 2 }, () => 0.5),
    },
    indices: Uint32Array.from(triangles),
  })
    .build()
    .unwrap();

  const baked = bakeClothSurface(label, mesh, rest, triangles, {
    pinnedNodes: pinned,
    physics: {
      stretch: { naturalFrequency: 18, dampingRatio: 0.5 },
      particleMass: 0.03,
      tensionOnly: true,
    },
  }).unwrap();
  const clothAsset = harness.assets.create(baked).unwrap();
  const displayMesh = harness.assets.create(mesh).unwrap();
  const mat = harness.material(color);

  const entity = harness.world
    .spawn(
      { component: Transform, data: { pos: [...pos], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { component: MeshFilter, data: { assetHandle: displayMesh } },
      { component: MeshRenderer, data: { materials: [mat as never] } },
      { component: Cloth, data: { asset: clothAsset as never } },
      { component: Deformable, data: { enabled: true, windScale: 1.0 } },
    )
    .unwrap();

  const dx = size[0] / cols;
  const dy = size[1] / rows;
  return {
    entity,
    cols,
    rows,
    triangles,
    restEdgeMax: Math.hypot(dx, dy),
  };
}

export const caseV5Definition: VerificationCaseDefinition = {
  id: 'V5',
  title: 'Character Cape Cloth + Wind Field + Two-Way Rigid-Body Collision + teleportDeformable(keep/reset)',
  camera: CAMERA_V5,
  async create(session, sharedAssets) {
    const harness = createVisualCaseHarness(session.physicsWorld, CAMERA_V5, sharedAssets);
    const tracked: EntityHandle[] = [];

    harness.spawnPhysicsBox({
      pos: [1.0, -0.25, 0],
      halfExtents: [9.0, 0.25, 5.5],
      color: PALETTE.slateFloor,
      bodyType: RigidBodyTypeValue.static,
    });

    // Wind field blowing +X / +Z
    harness.world.insertResource(Wind, {
      velocity: [5.2, 0.4, 2.2],
      turbulence: 0.3,
    });

    // Character torso + attached cape cloth at x = -2.2, y = 2.6
    const characterTorso = harness.spawnPhysicsBox({
      pos: [-2.2, 1.6, 0],
      halfExtents: [0.35, 0.85, 0.22],
      color: PALETTE.azureCharacter,
      bodyType: RigidBodyTypeValue.kinematic,
    });
    tracked.push(characterTorso);

    const cape = spawnClothSheet(
      harness,
      'v5-cape',
      12,
      10,
      [1.2, 1.45],
      false,
      (_c, r) => r === 0,
      [-2.2, 2.45, 0.28],
      PALETTE.skyCloth,
    );
    tracked.push(cape.entity);

    // Horizontal trampoline/net cloth pinned along 4 edges at x = +3.2, y = 1.6 + falling dynamic ball
    const hammock = spawnClothSheet(
      harness,
      'v5-hammock',
      10,
      10,
      [1.8, 1.8],
      true,
      (c, r) => c === 0 || c === 10 || r === 0 || r === 10,
      [3.2, 1.65, 0.0],
      PALETTE.violetJoint,
    );
    tracked.push(hammock.entity);

    const dropSphere = harness.spawnPhysicsSphere({
      pos: [3.2, 2.55, 0.0],
      radius: 0.28,
      color: PALETTE.coralImpact,
      bodyExtra: { mass: 0.65, linearDamping: 0.2, canSleep: false },
    });
    tracked.push(dropSphere);

    harness.step();

    const readParticles = (entity: EntityHandle) => {
      const res = harness.physics.getDeformableParticles?.(Number(entity));
      if (!res?.ok) throw new Error(`Deformable particles unavailable for ${Number(entity)}`);
      return res.value;
    };

    const peakParticleSpeed = (entity: EntityHandle): number => {
      const v = readParticles(entity).velocities;
      let peak = 0;
      for (let i = 0; i + 2 < v.length; i += 3) {
        const s = Math.hypot(v[i] ?? 0, v[i + 1] ?? 0, v[i + 2] ?? 0);
        if (s > peak) peak = s;
      }
      return peak;
    };

    let windBillowZ = 0;
    let keepPostTeleportPeakSpeed = 0;
    let resetPostTeleportPeakSpeed = 0;
    let hammockMinCenterY = 1.65;

    return {
      id: 'V5',
      title: caseV5Definition.title,
      totalFrames: 180,
      keyframeTick: 75,
      camera: CAMERA_V5,
      world: harness.world,
      stepFrame(tick) {
        if (tick === 78) {
          // Sample wind billow of cape bottom edge before teleport
          const p = readParticles(cape.entity).positions;
          const bottomStart = cape.rows * (cape.cols + 1);
          let sumZ = 0;
          for (let c = 0; c <= cape.cols; c++) {
            sumZ += p[(bottomStart + c) * 3 + 2] ?? 0.28;
          }
          windBillowZ = sumZ / (cape.cols + 1) - 0.28;

          // 1) Teleport character + cape +2.0m along X using mode 'keep'
          harness.world
            .set(characterTorso, Transform, {
              pos: [-0.2, 1.6, 0],
              quat: [0, 0, 0, 1],
              scale: [0.7, 1.7, 0.44],
            })
            .unwrap();
          harness.world
            .set(cape.entity, Transform, {
              pos: [-0.2, 2.45, 0.28],
              quat: [0, 0, 0, 1],
              scale: [1, 1, 1],
            })
            .unwrap();
          harness.physics.teleportDeformable?.(Number(cape.entity), 'keep').unwrap();
        }

        if (tick === 125) {
          // 2) Teleport character + cape to x = +1.1m using mode 'reset'
          harness.world
            .set(characterTorso, Transform, {
              pos: [1.1, 1.6, 0],
              quat: [0, 0, 0, 1],
              scale: [0.7, 1.7, 0.44],
            })
            .unwrap();
          harness.world
            .set(cape.entity, Transform, {
              pos: [1.1, 2.45, 0.28],
              quat: [0, 0, 0, 1],
              scale: [1, 1, 1],
            })
            .unwrap();
          harness.physics.teleportDeformable?.(Number(cape.entity), 'reset').unwrap();
        }

        harness.step();

        if (tick === 80) {
          keepPostTeleportPeakSpeed = peakParticleSpeed(cape.entity);
        }
        if (tick === 126) {
          resetPostTeleportPeakSpeed = peakParticleSpeed(cape.entity);
        }

        const hp = readParticles(hammock.entity).positions;
        const centerIdx = (5 * 11 + 5) * 3 + 1;
        const centerY = hp[centerIdx] ?? 1.65;
        if (centerY < hammockMinCenterY) hammockMinCenterY = centerY;
      },
      async finish(durationMs) {
        const capeParticles = readParticles(cape.entity);
        const hammockParticles = readParticles(hammock.entity);
        let particleNanCount = 0;
        for (const arr of [
          capeParticles.positions,
          capeParticles.velocities,
          hammockParticles.positions,
          hammockParticles.velocities,
        ]) {
          for (let i = 0; i < arr.length; i++) {
            if (!Number.isFinite(arr[i])) particleNanCount += 1;
          }
        }

        let maxEdgeRatio = 0;
        const cp = capeParticles.positions;
        for (let t = 0; t + 2 < cape.triangles.length; t += 3) {
          const i0 = cape.triangles[t] ?? 0;
          const i1 = cape.triangles[t + 1] ?? 0;
          const len = Math.hypot(
            (cp[i0 * 3] ?? 0) - (cp[i1 * 3] ?? 0),
            (cp[i0 * 3 + 1] ?? 0) - (cp[i1 * 3 + 1] ?? 0),
            (cp[i0 * 3 + 2] ?? 0) - (cp[i1 * 3 + 2] ?? 0),
          );
          const ratio = len / cape.restEdgeMax;
          if (ratio > maxEdgeRatio) maxEdgeRatio = ratio;
        }

        const sphereFinalY = harness.world.get(dropSphere, Transform).unwrap().pos[1] ?? 0;
        const nanCount = countNonFiniteTransforms(harness.world, tracked) + particleNanCount;

        const checks: CaseCheck[] = [
          check(
            'cape-wind-billow-and-bounded-stretch',
            windBillowZ > 0.12 && maxEdgeRatio < 2.2,
            `windBillowZ=${windBillowZ.toFixed(3)}m, maxEdgeStretchRatio=${maxEdgeRatio.toFixed(2)}`,
            'wind blows free cape edge >0.12m downwind without stretch explosion (<2.2x)',
          ),
          check(
            'two-way-cloth-rigid-body-collision',
            hammockMinCenterY < 1.56 && sphereFinalY > 0.95,
            `hammockMinY=${hammockMinCenterY.toFixed(3)}m, sphereY=${sphereFinalY.toFixed(3)}m`,
            'falling rigid sphere deflects hammock (<1.56m) and hammock catches sphere (>0.95m)',
          ),
          check(
            'teleportDeformable-keep-and-reset-no-whip',
            keepPostTeleportPeakSpeed < 12.0 && resetPostTeleportPeakSpeed < 4.0,
            `keepPeakSpeed=${keepPostTeleportPeakSpeed.toFixed(2)}m/s, resetPeakSpeed=${resetPostTeleportPeakSpeed.toFixed(2)}m/s`,
            '2m teleport causes zero whip spike (<12m/s keep, <4m/s reset)',
          ),
          check('zero-nan-particles-and-bodies', nanCount === 0, `nan=${nanCount}`, '0 NaN'),
        ];

        return {
          id: 'V5',
          title: caseV5Definition.title,
          passed: checks.every((c) => c.passed),
          totalFrames: 180,
          keyframeTick: 75,
          durationMs,
          nanCount,
          tunnelingCount: sphereFinalY < 0.5 ? 1 : 0,
          debugLineFloatCount: harness.readDebugLineFloats(),
          metrics: {
            windBillowZM: Number(windBillowZ.toFixed(4)),
            hammockDeflectionM: Number((1.65 - hammockMinCenterY).toFixed(4)),
            sphereSupportedYM: Number(sphereFinalY.toFixed(4)),
            keepPostTeleportPeakSpeedMps: Number(keepPostTeleportPeakSpeed.toFixed(4)),
            resetPostTeleportPeakSpeedMps: Number(resetPostTeleportPeakSpeed.toFixed(4)),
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
