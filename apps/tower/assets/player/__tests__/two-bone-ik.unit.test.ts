import type { MaterialRootAsset, MeshAsset } from '@forgeax/engine/types';
import { describe, expect, it } from 'vitest';
import materialsPack from '../materials.pack.ts';
import greatswordPack from '../meshes/greatsword.pack.ts';
import knightPack from '../meshes/knight.pack.ts';
import dummyPack from '../meshes/practice-dummy.pack.ts';
import type { PlayerActionState } from '../contracts/combat-contract.ts';
import {
  KIT_MATERIAL_GUIDS,
  KIT_MESH_GUIDS,
  KIT_PACKAGE_IDS,
  guidText,
  kitAssetGuid,
} from '../contracts/package-guids.ts';
import {
  PLAYER_JOINT_BY_NAME,
  PLAYER_RIG_JOINTS,
  WEAPON_GRIP_CONTRACT,
} from '../contracts/rig-contract.ts';
import {
  PLAYER_ACTION_CLIPS,
  SoulsAnimBlender,
  createCloakSpringState,
  evaluateSkeletonWorldPoses,
  sampleActionClip,
  solveTwoBoneIk,
  stepCloakSpring,
  vec3Distance,
} from '../rig/index.ts';

function countMeshTriangles(mesh: MeshAsset): number {
  if (mesh.indices) {
    return Math.floor(mesh.indices.length / 3);
  }
  return mesh.submeshes.reduce((acc, sm) => acc + Math.floor(sm.indexCount / 3), 0);
}

describe('analytical 2-Bone IK solver', () => {
  it('locks hand_l onto reachable targets within < 0.002 m and preserves bone lengths', () => {
    const rootPos = PLAYER_JOINT_BY_NAME.upperarm_l.restPos;
    const targets: readonly (readonly [number, number, number])[] = [
      [0.05, 1.12, 0.34],
      [-0.08, 1.24, 0.32],
      [0.14, 1.02, 0.28],
      [0.0, 1.38, 0.38],
      [0.18, 1.18, 0.42],
    ];

    for (const target of targets) {
      const res = solveTwoBoneIk({
        rootPos,
        targetPos: target,
        poleDir: WEAPON_GRIP_CONTRACT.leftElbowPoleLocal,
        upperLengthM: WEAPON_GRIP_CONTRACT.leftUpperArmLengthM,
        lowerLengthM: WEAPON_GRIP_CONTRACT.leftForearmLengthM,
        weight: 1,
      });

      expect(res.clamped).toBe(false);
      expect(res.positionErrorM).toBeLessThan(0.002);
      expect(vec3Distance(rootPos, res.elbowPos)).toBeCloseTo(
        WEAPON_GRIP_CONTRACT.leftUpperArmLengthM,
        4,
      );
      expect(vec3Distance(res.elbowPos, res.endPos)).toBeCloseTo(
        WEAPON_GRIP_CONTRACT.leftForearmLengthM,
        4,
      );
    }
  });

  it('gracefully clamps to full extension without NaN when target is out of reach', () => {
    const rootPos = PLAYER_JOINT_BY_NAME.upperarm_l.restPos;
    const farTarget: readonly [number, number, number] = [0.21, 1.44, 2.5];

    const res = solveTwoBoneIk({
      rootPos,
      targetPos: farTarget,
      upperLengthM: WEAPON_GRIP_CONTRACT.leftUpperArmLengthM,
      lowerLengthM: WEAPON_GRIP_CONTRACT.leftForearmLengthM,
      weight: 1,
    });

    const maxReach =
      WEAPON_GRIP_CONTRACT.leftUpperArmLengthM + WEAPON_GRIP_CONTRACT.leftForearmLengthM;
    expect(res.clamped).toBe(true);
    expect(res.endPos.every((v) => Number.isFinite(v))).toBe(true);
    expect(res.elbowPos.every((v) => Number.isFinite(v))).toBe(true);
    expect(vec3Distance(rootPos, res.endPos)).toBeCloseTo(maxReach, 3);
    // Fully extended arm should point straight along +Z toward farTarget.
    expect(res.endPos[2]).toBeGreaterThan(rootPos[2] + maxReach - 0.005);
  });

  it('blends smoothly with weight in [0, 1] and is bit-deterministic', () => {
    const rootPos = PLAYER_JOINT_BY_NAME.upperarm_l.restPos;
    const target: readonly [number, number, number] = [0.02, 1.18, 0.34];

    const w0 = solveTwoBoneIk({ rootPos, targetPos: target, weight: 0 });
    const wHalf = solveTwoBoneIk({ rootPos, targetPos: target, weight: 0.5 });
    const w1 = solveTwoBoneIk({ rootPos, targetPos: target, weight: 1 });
    const w1Repeat = solveTwoBoneIk({ rootPos, targetPos: target, weight: 1 });

    expect(w0.positionErrorM).toBeGreaterThan(wHalf.positionErrorM);
    expect(wHalf.positionErrorM).toBeGreaterThan(w1.positionErrorM);
    expect(w1.positionErrorM).toBeLessThan(0.002);
    expect(w1).toEqual(w1Repeat);
  });
});

describe('22-joint procedural animation clips, FK & two-handed sword IK', () => {
  const TWO_HANDED_STATES: readonly PlayerActionState[] = [
    'idle',
    'walk',
    'jog',
    'sprint',
    'guard_idle',
    'guard_walk',
    'r1_1',
    'r1_2',
    'r1_3',
    'r2_charge',
    'r2_1_tap',
    'r2_1_full',
    'r2_2',
    'roll_r1',
    'run_r1',
    'backstep_r1',
    'guard_impact',
  ];

  it('provides declarative clips for all 24 PlayerActionState values', () => {
    const allStates: readonly PlayerActionState[] = [
      'idle',
      'walk',
      'jog',
      'sprint',
      'guard_idle',
      'guard_walk',
      'roll',
      'backstep',
      'r1_1',
      'r1_2',
      'r1_3',
      'r2_charge',
      'r2_1_tap',
      'r2_1_full',
      'r2_2',
      'roll_r1',
      'run_r1',
      'backstep_r1',
      'estus_drink',
      'guard_impact',
      'guard_break',
      'stagger_light',
      'stagger_heavy',
      'death',
    ];
    for (const state of allStates) {
      expect(PLAYER_ACTION_CLIPS[state]).toBeDefined();
      expect(PLAYER_ACTION_CLIPS[state].keyframes.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('keeps hand_l locked within < 0.002 m of leftGripAnchor across idle, guard, R1-1/2/3, R2 thrust, and all 2H states', () => {
    let globalMaxError = 0;
    const expectedBladeSpan =
      WEAPON_GRIP_CONTRACT.bladeTipLocal[1] - WEAPON_GRIP_CONTRACT.bladeBaseLocal[1];

    for (const state of TWO_HANDED_STATES) {
      for (let i = 0; i <= 20; i++) {
        const phase = i / 20;
        const pose = sampleActionClip(state, phase);
        const evaluated = evaluateSkeletonWorldPoses(pose, {
          rootPos: [1.5, 0.0, -3.2],
          rootYawRad: 0.75,
          applyLeftHandIk: true,
        });

        expect(evaluated.leftHandIkWeight).toBeCloseTo(1.0, 5);
        expect(evaluated.leftHandIkClamped, `${state}@${phase.toFixed(2)} clamped`).toBe(false);
        expect(
          evaluated.leftHandIkErrorM,
          `${state}@${phase.toFixed(2)} error=${evaluated.leftHandIkErrorM.toFixed(5)}m`,
        ).toBeLessThan(0.002);

        globalMaxError = Math.max(globalMaxError, evaluated.leftHandIkErrorM);

        // Verify rigid sword geometry invariance under FK transforms.
        const bladeSpan = vec3Distance(evaluated.bladeBase, evaluated.bladeTip);
        expect(bladeSpan).toBeCloseTo(expectedBladeSpan, 4);

        // Verify all 23 hierarchy nodes are present and finite.
        for (const joint of PLAYER_RIG_JOINTS) {
          const tf = evaluated.joints[joint.name];
          expect(tf.pos.every((n) => Number.isFinite(n))).toBe(true);
          expect(tf.rot.every((n) => Number.isFinite(n))).toBe(true);
        }
      }
    }

    expect(globalMaxError).toBeLessThan(0.002);
  });

  it('drops leftHandIkWeight to 0 during estus_drink and layers upper-body over walking gait', () => {
    const blender = new SoulsAnimBlender();
    // Advance past crossfade into active drink window (F39 / 96 ~ 0.406).
    let drinkEval = blender.update({
      actionState: 'estus_drink',
      actionPhase01: 0.41,
      dtSec: 0.2,
      speedMps: 1.35,
      localVelZ: 1.35,
      crossFadeSec: 0.05,
    });
    drinkEval = blender.update({
      actionState: 'estus_drink',
      actionPhase01: 0.41,
      dtSec: 0.06,
      speedMps: 1.35,
      localVelZ: 1.35,
      crossFadeSec: 0.05,
    });

    expect(drinkEval.leftHandIkWeight).toBe(0);
    // Left hand should release the sword hilt and rise toward the helmet visor.
    expect(drinkEval.leftHandIkErrorM).toBeGreaterThan(0.15);
    expect(drinkEval.joints.hand_l.pos[1]).toBeGreaterThan(drinkEval.joints.spine_02.pos[1] + 0.08);
  });
});

describe('deterministic damped cloak spring', () => {
  it('lifts during sprint, sways on yaw turns, settles cleanly at rest, and stays bounded under extreme impulses', () => {
    const cloakA = createCloakSpringState();
    const cloakB = createCloakSpringState();

    // Sprint forward with right turn.
    for (let i = 0; i < 60; i++) {
      stepCloakSpring(cloakA, { speedMps: 6.75, localVelZ: 6.75, yawRateRadPerSec: 3.5, dtSec: 1 / 60 });
      stepCloakSpring(cloakB, { speedMps: 6.75, localVelZ: 6.75, yawRateRadPerSec: 3.5, dtSec: 1 / 60 });
    }
    expect(cloakA).toEqual(cloakB);
    expect(cloakA.pitch1Rad).toBeGreaterThan(0.35);
    expect(cloakA.pitch2Rad).toBeGreaterThan(0.35);
    expect(Math.abs(cloakA.roll1Rad)).toBeGreaterThan(0.05);

    // Extreme impulse & large dt spike must stay strictly bounded and finite.
    stepCloakSpring(cloakA, { speedMps: 100, localVelZ: 100, yawRateRadPerSec: 90, dtSec: 0.5 });
    for (const v of Object.values(cloakA)) {
      expect(Number.isFinite(v)).toBe(true);
    }
    expect(cloakA.pitch1Rad).toBeLessThanOrEqual(1.05);
    expect(cloakA.pitch2Rad).toBeLessThanOrEqual(1.15);

    // Returning to idle rest must converge smoothly without ringing.
    for (let i = 0; i < 240; i++) {
      stepCloakSpring(cloakA, { speedMps: 0, localVelZ: 0, yawRateRadPerSec: 0, dtSec: 1 / 60 });
    }
    expect(Math.abs(cloakA.pitchVel1)).toBeLessThan(0.01);
    expect(Math.abs(cloakA.roll1Rad)).toBeLessThan(0.01);
  });
});

describe('procedural materials and mesh pack validation & budgets', () => {
  it('builds all KIT_MATERIAL_GUIDS entries with required PBR metallic/roughness contracts', async () => {
    const built = await materialsPack.build({} as never);
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const outputs = built.value as Record<string, unknown>;
    const requiredMaterialKeys = [
      'material/souls-knight-armor',
      'material/souls-knight-trim',
      'material/souls-knight-cloak',
      'material/souls-knight-leather',
      'material/souls-sword-blade',
      'material/souls-sword-guard',
      'material/souls-sword-grip',
      'material/souls-dummy-iron',
      'material/souls-dummy-wood',
    ] as const;

    for (const key of requiredMaterialKeys) {
      expect(outputs[key], `missing ${key}`).toBeDefined();
    }

    // Verify deterministic GUID alignment with KIT_MATERIAL_GUIDS.
    expect(guidText(kitAssetGuid(KIT_PACKAGE_IDS.materials, 'material/souls-sword-blade'))).toBe(
      guidText(KIT_MATERIAL_GUIDS.swordBlade),
    );

    const bladeMat = outputs['material/souls-sword-blade'] as MaterialRootAsset;
    expect(bladeMat.kind).toBe('material');
    expect(bladeMat.values?.metallic).toBeCloseTo(0.94, 4);
    expect(bladeMat.values?.roughness).toBeCloseTo(0.24, 4);
  });

  it('builds validated knight, 1.68m greatsword, and practice dummy meshes within <= 18,000 player+weapon triangle budget', async () => {
    const knightRes = await knightPack.build({ values: { knightScale: 1.0 } } as never);
    expect(knightRes.ok).toBe(true);
    if (!knightRes.ok) return;

    const swordRes = await greatswordPack.build({ values: { weaponScale: 1.0 } } as never);
    expect(swordRes.ok).toBe(true);
    if (!swordRes.ok) return;

    const dummyRes = await dummyPack.build({ values: { dummyScale: 1.0 } } as never);
    expect(dummyRes.ok).toBe(true);
    if (!dummyRes.ok) return;

    const knightHead = knightRes.value['mesh/souls-knight-head'] as MeshAsset;
    const knightBody = knightRes.value['mesh/souls-knight-body'] as MeshAsset;
    const knightCloak = knightRes.value['mesh/souls-knight-cloak'] as MeshAsset;
    const knightLimb = knightRes.value['mesh/souls-knight-limb'] as MeshAsset;
    const greatsword = swordRes.value['mesh/souls-claymore-2h'] as MeshAsset;
    const dummy = dummyRes.value['mesh/souls-practice-dummy'] as MeshAsset;
    const dummySword = dummyRes.value['mesh/souls-dummy-sword'] as MeshAsset;

    // Verify GUID key parity with KIT_MESH_GUIDS.
    expect(guidText(kitAssetGuid(KIT_PACKAGE_IDS.meshKnight, 'mesh/souls-knight-head'))).toBe(
      guidText(KIT_MESH_GUIDS.knightHead),
    );
    expect(guidText(kitAssetGuid(KIT_PACKAGE_IDS.meshWeapon, 'mesh/souls-claymore-2h'))).toBe(
      guidText(KIT_MESH_GUIDS.greatsword),
    );
    expect(guidText(kitAssetGuid(KIT_PACKAGE_IDS.meshDummy, 'mesh/souls-practice-dummy'))).toBe(
      guidText(KIT_MESH_GUIDS.practiceDummy),
    );

    const trisHead = countMeshTriangles(knightHead);
    const trisBody = countMeshTriangles(knightBody);
    const trisCloak = countMeshTriangles(knightCloak);
    const trisLimb = countMeshTriangles(knightLimb);
    const trisSword = countMeshTriangles(greatsword);
    const trisDummy = countMeshTriangles(dummy);
    const trisDummySword = countMeshTriangles(dummySword);

    expect(trisHead).toBeGreaterThan(50);
    expect(trisBody).toBeGreaterThan(100);
    expect(trisCloak).toBeGreaterThan(80);
    expect(trisLimb).toBeGreaterThan(50);
    expect(trisSword).toBeGreaterThan(80);
    expect(trisDummy).toBeGreaterThan(80);
    expect(trisDummySword).toBeGreaterThan(40);

    // Total instanced player (head + body + cloak + 8 limb segments) + 2H greatsword <= 18,000 tris.
    const uniquePlayerWeaponTris = trisHead + trisBody + trisCloak + trisLimb + trisSword;
    const fullInstancedPlayerWeaponTris = trisHead + trisBody + trisCloak + trisLimb * 8 + trisSword;
    expect(uniquePlayerWeaponTris).toBeLessThanOrEqual(18_000);
    expect(fullInstancedPlayerWeaponTris).toBeLessThanOrEqual(18_000);

    // Verify 1.68 m Claymore greatsword bounds align with WEAPON_GRIP_CONTRACT.
    expect(greatsword.aabb).toBeDefined();
    if (greatsword.aabb) {
      const minY = greatsword.aabb[1]!;
      const maxY = greatsword.aabb[4]!;
      const spanX = greatsword.aabb[3]! - greatsword.aabb[0]!;
      expect(maxY - minY).toBeCloseTo(WEAPON_GRIP_CONTRACT.totalLengthM, 2);
      expect(maxY).toBeCloseTo(WEAPON_GRIP_CONTRACT.bladeTipLocal[1], 2);
      expect(spanX).toBeCloseTo(WEAPON_GRIP_CONTRACT.crossguardWidthM, 1);
    }
  });
});
