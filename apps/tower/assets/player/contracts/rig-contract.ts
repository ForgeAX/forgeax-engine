import type { Vec3 } from './package-guids.ts';

/**
 * Standard 22-joint humanoid skeleton contract for the player.
 * Designed so procedural `.pack.ts` rigs and future external glTF/GLB characters can swap
 * cleanly without modifying locomotion, combat, camera, or IK solvers.
 */
export type PlayerJointName =
  | 'root'
  | 'pelvis'
  | 'spine_01'
  | 'spine_02'
  | 'neck'
  | 'head'
  | 'cloak_01'
  | 'cloak_02'
  | 'clavicle_r'
  | 'upperarm_r'
  | 'forearm_r'
  | 'hand_r'
  | 'weapon_r'
  | 'clavicle_l'
  | 'upperarm_l'
  | 'forearm_l'
  | 'hand_l'
  | 'thigh_r'
  | 'calf_r'
  | 'foot_r'
  | 'thigh_l'
  | 'calf_l'
  | 'foot_l';

export interface PlayerJointSpec {
  readonly name: PlayerJointName;
  readonly parent: PlayerJointName | null;
  /** Model-space rest position in meters (Y-up, character faces +Z in local rig space). */
  readonly restPos: Vec3;
}

/**
 * Canonical 23-node hierarchy (root + 22 articulated joints/sockets, 1.82 m visual height).
 * Positive X = character left, Negative X = character right, Positive Z = character forward.
 */
export const PLAYER_RIG_JOINTS: readonly PlayerJointSpec[] = Object.freeze([
  Object.freeze({ name: 'root', parent: null, restPos: [0.0, 0.0, 0.0] as const }),
  Object.freeze({ name: 'pelvis', parent: 'root', restPos: [0.0, 0.96, 0.0] as const }),
  Object.freeze({ name: 'spine_01', parent: 'pelvis', restPos: [0.0, 1.12, 0.0] as const }),
  Object.freeze({ name: 'spine_02', parent: 'spine_01', restPos: [0.0, 1.32, 0.0] as const }),
  Object.freeze({ name: 'neck', parent: 'spine_02', restPos: [0.0, 1.52, 0.0] as const }),
  Object.freeze({ name: 'head', parent: 'neck', restPos: [0.0, 1.64, 0.0] as const }),
  Object.freeze({ name: 'cloak_01', parent: 'spine_02', restPos: [0.0, 1.46, -0.14] as const }),
  Object.freeze({ name: 'cloak_02', parent: 'cloak_01', restPos: [0.0, 1.02, -0.22] as const }),
  Object.freeze({ name: 'clavicle_r', parent: 'spine_02', restPos: [-0.1, 1.46, 0.0] as const }),
  Object.freeze({ name: 'upperarm_r', parent: 'clavicle_r', restPos: [-0.21, 1.44, 0.0] as const }),
  Object.freeze({ name: 'forearm_r', parent: 'upperarm_r', restPos: [-0.24, 1.15, 0.0] as const }),
  Object.freeze({ name: 'hand_r', parent: 'forearm_r', restPos: [-0.24, 0.88, 0.04] as const }),
  Object.freeze({ name: 'weapon_r', parent: 'hand_r', restPos: [-0.24, 0.86, 0.08] as const }),
  Object.freeze({ name: 'clavicle_l', parent: 'spine_02', restPos: [0.1, 1.46, 0.0] as const }),
  Object.freeze({ name: 'upperarm_l', parent: 'clavicle_l', restPos: [0.21, 1.44, 0.0] as const }),
  Object.freeze({ name: 'forearm_l', parent: 'upperarm_l', restPos: [0.24, 1.15, 0.0] as const }),
  Object.freeze({ name: 'hand_l', parent: 'forearm_l', restPos: [0.24, 0.88, 0.04] as const }),
  Object.freeze({ name: 'thigh_r', parent: 'pelvis', restPos: [-0.11, 0.92, 0.0] as const }),
  Object.freeze({ name: 'calf_r', parent: 'thigh_r', restPos: [-0.11, 0.49, 0.0] as const }),
  Object.freeze({ name: 'foot_r', parent: 'calf_r', restPos: [-0.11, 0.08, 0.04] as const }),
  Object.freeze({ name: 'thigh_l', parent: 'pelvis', restPos: [0.11, 0.92, 0.0] as const }),
  Object.freeze({ name: 'calf_l', parent: 'thigh_l', restPos: [0.11, 0.49, 0.0] as const }),
  Object.freeze({ name: 'foot_l', parent: 'calf_l', restPos: [0.11, 0.08, 0.04] as const }),
]);

export const PLAYER_JOINT_BY_NAME: Readonly<Record<PlayerJointName, PlayerJointSpec>> = Object.freeze(
  Object.fromEntries(PLAYER_RIG_JOINTS.map((j) => [j.name, j])) as Record<
    PlayerJointName,
    PlayerJointSpec
  >,
);

/**
 * Two-handed Claymore Greatsword metric contract (local +Y runs from pommel toward blade tip;
 * origin [0, 0, 0] sits at the primary right-hand upper grip point inside `weapon_r`).
 */
export const WEAPON_GRIP_CONTRACT = Object.freeze({
  totalLengthM: 1.68,
  gripLengthM: 0.36,
  crossguardWidthM: 0.34,
  bladeLengthM: 1.32,
  /** Secondary left-hand 2-Bone IK target on the lower grip in `weapon_r` local space. */
  leftGripAnchorLocal: [0.0, -0.2, 0.0] satisfies Vec3,
  /** Blade hitbox & ribbon trail base sample just above the crossguard. */
  bladeBaseLocal: [0.0, 0.14, 0.0] satisfies Vec3,
  /** Blade hitbox & ribbon trail tip sample at the point of the blade. */
  bladeTipLocal: [0.0, 1.44, 0.0] satisfies Vec3,
  /** Analytical 2-Bone IK segment lengths for the left arm. */
  leftUpperArmLengthM: 0.2915,
  leftForearmLengthM: 0.273,
  /** Default pole vector bias in character local space (outward left + slightly back). */
  leftElbowPoleLocal: [0.65, -0.15, -0.55] satisfies Vec3,
});

/**
 * Kinematic CharacterController capsule contract (aligned with `forgeax-engine-physics`).
 * Total height = 2 * (halfHeight + radius) = 1.80 m.
 * Rest capsule center Y = groundY + radius + halfHeight + offset = groundY + 0.92 m.
 */
export const PLAYER_CAPSULE_CONTRACT = Object.freeze({
  visualHeightM: 1.82,
  radiusM: 0.34,
  halfHeightM: 0.56,
  kccOffsetM: 0.02,
  restCenterOffsetYM: 0.92,
  maxSlopeClimbAngleDeg: 42,
  autostepMaxHeightM: 0.28,
  snapToGroundM: 0.35,
  /** Player hurtbox capsule in root-local coordinates. */
  hurtboxBottomLocal: [0.0, 0.35, 0.0] satisfies Vec3,
  hurtboxTopLocal: [0.0, 1.55, 0.0] satisfies Vec3,
  hurtboxRadiusM: 0.36,
});

/** Default single-socket lock point exposed by the built-in Practice Dummy. */
export const PRACTICE_DUMMY_CONTRACT = Object.freeze({
  maxHp: 2000,
  respawnDelaySec: 2.0,
  attackIntervalSec: 3.0,
  attackTelegraphSec: 0.7,
  attackActiveSec: 0.18,
  attackRecoverySec: 0.62,
  attackReachM: 2.55,
  attackPhysicalDamage: 180,
  attackPoiseDamage: 32,
  attackStaminaDamage: 95,
  hurtboxBottomLocal: [0.0, 0.3, 0.0] satisfies Vec3,
  hurtboxTopLocal: [0.0, 1.72, 0.0] satisfies Vec3,
  hurtboxRadiusM: 0.42,
  sockets: Object.freeze([
    Object.freeze({
      socketId: 'torso',
      localOffset: [0.0, 1.35, 0.0] satisfies Vec3,
    }),
  ]),
});
