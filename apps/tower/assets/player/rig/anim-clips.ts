import type { PlayerActionState } from '../contracts/combat-contract.ts';
import type { QuatTuple, Vec3 } from '../contracts/package-guids.ts';
import { ACTION_FRAME_DATA, FIXED_FPS, type ActionCombatState } from '../core/constants.ts';
import type { PlayerJointName } from '../contracts/rig-contract.ts';
import { PLAYER_JOINT_BY_NAME, PLAYER_RIG_JOINTS } from '../contracts/rig-contract.ts';
import {
  QUAT_IDENTITY,
  quatConjugate,
  quatFromEulerDeg,
  quatMultiply,
  quatSlerp,
  vec3Lerp,
} from './two-bone-ik.ts';

export interface JointPoseSample {
  readonly rot: QuatTuple;
  readonly posOffset: Vec3;
}

export interface RigPoseSample {
  readonly joints: Record<PlayerJointName, JointPoseSample>;
  /** Analytical 2-Bone IK blend weight for `hand_l` locking onto `leftGripAnchorLocal` (0..1). */
  readonly leftHandIkWeight: number;
}

export interface ClipKeyframe {
  /** Normalized phase time in [0, 1]. */
  readonly t: number;
  /** Joint local Euler rotations in degrees `[rx, ry, rz]`. Omitted joints default to identity. */
  readonly eulerDeg: Readonly<Partial<Record<PlayerJointName, Vec3>>>;
  /** Optional model-space sword aim in degrees: [azimuth from +Z, elevation, blade roll]. */
  readonly bladeAimDeg?: Vec3;
  /** Keep the strike moving across this key instead of easing to a stop. */
  readonly linearToNext?: boolean;
  /** Optional pelvis root-height / shift offset in model space meters. */
  readonly pelvisOffset?: Vec3;
  /** Desired left-hand 2-Bone IK weight at this keyframe (defaults to 1.0). */
  readonly leftHandIkWeight?: number;
}

export interface ActionClipSpec {
  readonly state: PlayerActionState;
  readonly loop: boolean;
  /** Nominal playback duration in seconds for looping / reference evaluation. */
  readonly durationSec: number;
  /** When true, clip targets upper body (`spine_01` and descendants) over a lower-body locomotion base. */
  readonly upperBodyMask: boolean;
  readonly keyframes: readonly ClipKeyframe[];
}

/** Upper-body mask joint set (used for `guard_idle`, `guard_walk`, and `estus_drink` overlays). */
export const UPPER_BODY_MASK_JOINTS: ReadonlySet<PlayerJointName> = new Set<PlayerJointName>([
  'spine_01',
  'spine_02',
  'neck',
  'head',
  'clavicle_r',
  'upperarm_r',
  'forearm_r',
  'hand_r',
  'weapon_r',
  'clavicle_l',
  'upperarm_l',
  'forearm_l',
  'hand_l',
]);

const ZERO_VEC3: Vec3 = Object.freeze([0, 0, 0] as const);

/** Precomputed quaternion table per keyframe for fast, allocation-light runtime sampling. */
interface CompiledKeyframe {
  readonly t: number;
  readonly quats: Readonly<Partial<Record<PlayerJointName, QuatTuple>>>;
  readonly linearToNext: boolean;
  readonly pelvisOffset: Vec3;
  readonly leftHandIkWeight: number;
}

interface CompiledClip {
  readonly spec: ActionClipSpec;
  readonly frames: readonly CompiledKeyframe[];
}

// ---------------------------------------------------------------------------
// Shared Base Stances (Ergonomic 2H Greatsword Poses within Left-Arm IK Reach)
// ---------------------------------------------------------------------------

/** Classic Dark Souls III right-shoulder-resting two-handed greatsword stance. */
const STANCE_2H_IDLE: Readonly<Partial<Record<PlayerJointName, Vec3>>> = {
  pelvis: [2, -6, 0],
  spine_01: [4, -8, 0],
  spine_02: [4, -10, 0],
  neck: [-4, 10, 0],
  head: [-2, 8, 0],
  clavicle_r: [0, 8, 0],
  upperarm_r: [-48, 10, 22],
  forearm_r: [-56, 0, 14],
  hand_r: [6, 0, 4],
  weapon_r: [44, -8, 12],
  clavicle_l: [0, -22, 0],
  upperarm_l: [-40, -10, -16],
  forearm_l: [-48, 0, -12],
  thigh_r: [-4, -4, -3],
  calf_r: [8, 0, 0],
  foot_r: [-4, 0, 0],
  thigh_l: [4, 4, 3],
  calf_l: [6, 0, 0],
  foot_l: [-10, 0, 0],
};

/** Raised diagonal two-handed greatsword guard across chest (upper-body mask). */
const STANCE_2H_GUARD_UPPER: Readonly<Partial<Record<PlayerJointName, Vec3>>> = {
  spine_01: [8, -14, 0],
  spine_02: [8, -16, 0],
  neck: [-6, 16, 0],
  head: [-4, 14, 0],
  clavicle_r: [0, 12, 0],
  upperarm_r: [-60, 14, 28],
  forearm_r: [-52, 0, 18],
  hand_r: [4, 0, -6],
  weapon_r: [16, -12, -52],
  clavicle_l: [0, -26, 0],
  upperarm_l: [-48, -12, -18],
  forearm_l: [-54, 0, -14],
};

/** Sprint stance: deep forward lean with greatsword trailed low-right & left hand locked on hilt. */
const STANCE_2H_SPRINT_UPPER: Readonly<Partial<Record<PlayerJointName, Vec3>>> = {
  spine_01: [16, -10, 0],
  spine_02: [14, -14, 0],
  neck: [-14, 12, 0],
  head: [-10, 12, 0],
  clavicle_r: [0, 10, 0],
  upperarm_r: [-36, 10, 26],
  forearm_r: [-42, 0, 16],
  hand_r: [10, 0, 8],
  weapon_r: [-12, -14, 24],
  clavicle_l: [0, -24, 0],
};

type AttackPose = Omit<ClipKeyframe, 't'>;

/** Attack key poses share the neutral head and left arm; IK drives the off-hand grip. */
function swordPose(
  bladeAimDeg: Vec3,
  pelvisOffset: Vec3,
  eulerDeg: ClipKeyframe['eulerDeg'],
): AttackPose {
  return { bladeAimDeg, pelvisOffset, eulerDeg: { ...STANCE_2H_IDLE, ...eulerDeg } };
}

// The recovery poses also seed the follow-up clips. Keep them through the cancel windows.
const SLASH_RIGHT = swordPose([-68, 0, 0], [-0.035, -0.10, -0.03], {
  pelvis: [3, -23, -5],
  spine_01: [2, -13, 1],
  spine_02: [0, -10, 1],
  upperarm_r: [-49, 3, 13],
  forearm_r: [-37, 0, 10],
  thigh_r: [-11, -5, -7],
  calf_r: [32, 0, 0],
  foot_r: [-23, 0, 0],
  thigh_l: [-25, 8, 8],
  calf_l: [32, 0, 0],
  foot_l: [-11, 0, 0],
});
const SLASH_CENTER = swordPose([0, -2, 0], [0, -0.11, 0.04], {
  pelvis: [8, 1, 0],
  spine_01: [2, -2, 0],
  spine_02: [0, 0, 0],
  upperarm_r: [-58, -1, 30],
  forearm_r: [-26, 0, 8],
  thigh_r: [-26, -4, -3],
  calf_r: [38, 0, 0],
  foot_r: [-20, 0, 0],
  thigh_l: [9, 4, 5],
  calf_l: [12, 0, 0],
  foot_l: [-17, 0, 0],
});
const SLASH_LEFT = swordPose([65, -3, 0], [0.035, -0.10, 0.06], {
  pelvis: [7, 25, 5],
  spine_01: [2, 11, 1],
  spine_02: [0, 10, 0],
  upperarm_r: [-65, 8, 48],
  forearm_r: [-31, 0, 12],
  thigh_r: [-28, -8, -3],
  calf_r: [38, 0, 0],
  foot_r: [-16, 0, 0],
  thigh_l: [10, 6, 7],
  calf_l: [14, 0, 0],
  foot_l: [-22, 0, 0],
});
const LOW_LEFT_COIL = swordPose([77, -25, 30], [0.045, -0.12, 0.035], {
  ...SLASH_LEFT.eulerDeg,
  pelvis: [11, 27, 7],
  spine_01: [7, 12, 3],
  spine_02: [2, 9, 0],
  upperarm_r: [-53, 6, 56],
  forearm_r: [-32, 0, 10],
});
const HIGH_RIGHT_COIL = swordPose([-68, 43, 46], [-0.04, -0.06, 0.04], {
  ...SLASH_RIGHT.eulerDeg,
  pelvis: [2, -25, -5],
  spine_01: [-4, -12, -3],
  spine_02: [-2, -10, 0],
  upperarm_r: [-82, 3, 15],
  forearm_r: [-45, 0, 10],
});

const THRUST_COIL = swordPose([0, 0, 0], [0.045, -0.12, -0.10], {
  pelvis: [8, -7, 1],
  spine_01: [5, -5, 0],
  spine_02: [0, -2, 0],
  upperarm_r: [-26, -6, 46],
  forearm_r: [-96, 0, 24],
  thigh_r: [-6, -5, -5],
  calf_r: [31, 0, 0],
  foot_r: [-30, 0, 0],
  thigh_l: [-31, 6, 5],
  calf_l: [42, 0, 0],
  foot_l: [-18, 0, 0],
});
const THRUST_EXTEND = swordPose([0, 0, 0], [0, -0.10, 0.06], {
  pelvis: [13, 0, 0],
  spine_01: [5, 0, 0],
  spine_02: [0, 0, 0],
  upperarm_r: [-52, -6, 19],
  forearm_r: [-46, 0, 9],
  thigh_r: [23, -6, -4],
  calf_r: [4, 0, 0],
  foot_r: [-13, 0, 0],
  thigh_l: [-47, 5, 5],
  calf_l: [42, 0, 0],
  foot_l: [-8, 0, 0],
});
// The mesh's cutting edges are on +/-X. Roll the blade to lead with an edge on vertical strikes.
const CENTER_CLEAVE: AttackPose = { ...THRUST_EXTEND, bladeAimDeg: [0, 0, 90] };
const THRUST_FOLLOW_THROUGH = swordPose([0, 0, 0], [0, -0.11, 0.11], {
  ...THRUST_EXTEND.eulerDeg,
  upperarm_r: [-67, -6, 16],
  forearm_r: [-20, 0, 9],
  thigh_l: [-51, 5, 5],
  calf_l: [45, 0, 0],
});
const LOW_CENTER_COIL = swordPose([0, -33, 75], [0, -0.16, 0.04], {
  ...THRUST_COIL.eulerDeg,
  pelvis: [12, 0, 0],
  spine_01: [7, 0, 0],
  spine_02: [1, 0, 0],
  upperarm_r: [-37, -9, 34],
  forearm_r: [-73, 0, 8],
  thigh_r: [12, -5, -4],
  calf_r: [18, 0, 0],
  foot_r: [-22, 0, 0],
  thigh_l: [-43, 5, 5],
  calf_l: [46, 0, 0],
  foot_l: [-14, 0, 0],
});
const OVERHEAD_COIL = swordPose([0, 114, 90], [0, -0.05, 0.015], {
  pelvis: [-3, 1, 0],
  spine_01: [-7, 0, 0],
  spine_02: [-6, 0, 0],
  upperarm_r: [-127, 6, 23],
  forearm_r: [-36, 0, 9],
  thigh_r: [7, -5, -5],
  calf_r: [10, 0, 0],
  foot_r: [-10, 0, 0],
  thigh_l: [-23, 5, 5],
  calf_l: [29, 0, 0],
  foot_l: [-9, 0, 0],
});
const SLAM_IMPACT = swordPose([0, -36.5, 90], [0, -0.19, 0.10], {
  pelvis: [17, 0, 0],
  spine_01: [13, 0, 0],
  spine_02: [5, 0, 0],
  upperarm_r: [-61, -3, 24],
  forearm_r: [-32, 0, 5],
  thigh_r: [17, -5, -7],
  calf_r: [25, 0, 0],
  foot_r: [-34, 0, 0],
  thigh_l: [-58, 7, 7],
  calf_l: [55, 0, 0],
  foot_l: [-14, 0, 0],
});

/** Key a combat clip on the same 1-based frame clock as the action FSM. */
function attackClip(
  state: ActionCombatState,
  keys: readonly (readonly [frame: number, pose: AttackPose])[],
  strikeSpan?: readonly [start: number, end: number],
): ActionClipSpec {
  const { totalFrames } = ACTION_FRAME_DATA[state];
  return {
    state,
    loop: false,
    durationSec: totalFrames / FIXED_FPS,
    upperBodyMask: false,
    keyframes: keys.map(([frame, pose]) => ({
      ...pose,
      t: frame / totalFrames,
      linearToNext: strikeSpan !== undefined && frame >= strikeSpan[0] && frame < strikeSpan[1],
    })),
  };
}

const IDLE_KEY: AttackPose = { eulerDeg: STANCE_2H_IDLE };

// ---------------------------------------------------------------------------
// Declarative Procedural Keyframe Clip Library
// ---------------------------------------------------------------------------

export const PLAYER_ACTION_CLIPS: Readonly<Record<PlayerActionState, ActionClipSpec>> = {
  idle: {
    state: 'idle',
    loop: true,
    durationSec: 2.6,
    upperBodyMask: false,
    keyframes: [
      { t: 0.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0.0, 0], leftHandIkWeight: 1.0 },
      {
        t: 0.5,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_02: [6, -10, 0],
          upperarm_r: [-50, 10, 22],
          weapon_r: [46, -8, 12],
        },
        pelvisOffset: [0, -0.012, 0],
        leftHandIkWeight: 1.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0.0, 0], leftHandIkWeight: 1.0 },
    ],
  },

  walk: {
    state: 'walk',
    loop: true,
    durationSec: 1.1,
    upperBodyMask: false,
    keyframes: [
      {
        t: 0.0,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_01: [6, -6, 0],
          thigh_r: [-20, 0, -2],
          calf_r: [12, 0, 0],
          thigh_l: [16, 0, 2],
          calf_l: [14, 0, 0],
        },
        pelvisOffset: [0, -0.018, 0],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.25,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_01: [5, -8, 0],
          thigh_r: [-4, 0, -2],
          calf_r: [6, 0, 0],
          thigh_l: [-8, 0, 2],
          calf_l: [28, 0, 0],
        },
        pelvisOffset: [0, 0.008, 0],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.5,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_01: [6, -10, 0],
          thigh_r: [16, 0, -2],
          calf_r: [14, 0, 0],
          thigh_l: [-20, 0, 2],
          calf_l: [12, 0, 0],
        },
        pelvisOffset: [0, -0.018, 0],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.75,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_01: [5, -8, 0],
          thigh_r: [-8, 0, -2],
          calf_r: [28, 0, 0],
          thigh_l: [-4, 0, 2],
          calf_l: [6, 0, 0],
        },
        pelvisOffset: [0, 0.008, 0],
        leftHandIkWeight: 1.0,
      },
      {
        t: 1.0,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_01: [6, -6, 0],
          thigh_r: [-20, 0, -2],
          calf_r: [12, 0, 0],
          thigh_l: [16, 0, 2],
          calf_l: [14, 0, 0],
        },
        pelvisOffset: [0, -0.018, 0],
        leftHandIkWeight: 1.0,
      },
    ],
  },

  jog: {
    state: 'jog',
    loop: true,
    durationSec: 0.68,
    upperBodyMask: false,
    keyframes: [
      {
        t: 0.0,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_01: [11, -6, 0],
          spine_02: [8, -10, 0],
          upperarm_r: [-44, 12, 24],
          forearm_r: [-50, 0, 14],
          weapon_r: [-38, -8, 24],
          thigh_r: [-36, 0, -2],
          calf_r: [18, 0, 0],
          thigh_l: [28, 0, 2],
          calf_l: [36, 0, 0],
        },
        pelvisOffset: [0, -0.036, 0],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.25,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_01: [10, -10, 0],
          spine_02: [8, -12, 0],
          upperarm_r: [-46, 12, 24],
          forearm_r: [-52, 0, 14],
          weapon_r: [-40, -8, 24],
          thigh_r: [-6, 0, -2],
          calf_r: [14, 0, 0],
          thigh_l: [-18, 0, 2],
          calf_l: [54, 0, 0],
        },
        pelvisOffset: [0, 0.012, 0],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.5,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_01: [11, -12, 0],
          spine_02: [8, -10, 0],
          upperarm_r: [-44, 12, 24],
          forearm_r: [-50, 0, 14],
          weapon_r: [-38, -8, 24],
          thigh_r: [28, 0, -2],
          calf_r: [36, 0, 0],
          thigh_l: [-36, 0, 2],
          calf_l: [18, 0, 0],
        },
        pelvisOffset: [0, -0.036, 0],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.75,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_01: [10, -8, 0],
          spine_02: [8, -10, 0],
          upperarm_r: [-46, 12, 24],
          forearm_r: [-52, 0, 14],
          weapon_r: [-40, -8, 24],
          thigh_r: [-18, 0, -2],
          calf_r: [54, 0, 0],
          thigh_l: [-6, 0, 2],
          calf_l: [14, 0, 0],
        },
        pelvisOffset: [0, 0.012, 0],
        leftHandIkWeight: 1.0,
      },
      {
        t: 1.0,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          spine_01: [11, -6, 0],
          spine_02: [8, -10, 0],
          upperarm_r: [-44, 12, 24],
          forearm_r: [-50, 0, 14],
          weapon_r: [-38, -8, 24],
          thigh_r: [-36, 0, -2],
          calf_r: [18, 0, 0],
          thigh_l: [28, 0, 2],
          calf_l: [36, 0, 0],
        },
        pelvisOffset: [0, -0.036, 0],
        leftHandIkWeight: 1.0,
      },
    ],
  },

  sprint: {
    state: 'sprint',
    loop: true,
    durationSec: 0.48,
    upperBodyMask: false,
    keyframes: [
      {
        t: 0.0,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          ...STANCE_2H_SPRINT_UPPER,
          thigh_r: [-52, 0, -2],
          calf_r: [22, 0, 0],
          thigh_l: [40, 0, 2],
          calf_l: [64, 0, 0],
        },
        pelvisOffset: [0, -0.072, 0.04],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.25,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          ...STANCE_2H_SPRINT_UPPER,
          spine_02: [16, -16, 0],
          thigh_r: [-8, 0, -2],
          calf_r: [18, 0, 0],
          thigh_l: [-28, 0, 2],
          calf_l: [78, 0, 0],
        },
        pelvisOffset: [0, -0.02, 0.04],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.5,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          ...STANCE_2H_SPRINT_UPPER,
          thigh_r: [40, 0, -2],
          calf_r: [64, 0, 0],
          thigh_l: [-52, 0, 2],
          calf_l: [22, 0, 0],
        },
        pelvisOffset: [0, -0.072, 0.04],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.75,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          ...STANCE_2H_SPRINT_UPPER,
          spine_02: [16, -12, 0],
          thigh_r: [-28, 0, -2],
          calf_r: [78, 0, 0],
          thigh_l: [-8, 0, 2],
          calf_l: [18, 0, 0],
        },
        pelvisOffset: [0, -0.02, 0.04],
        leftHandIkWeight: 1.0,
      },
      {
        t: 1.0,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          ...STANCE_2H_SPRINT_UPPER,
          thigh_r: [-52, 0, -2],
          calf_r: [22, 0, 0],
          thigh_l: [40, 0, 2],
          calf_l: [64, 0, 0],
        },
        pelvisOffset: [0, -0.072, 0.04],
        leftHandIkWeight: 1.0,
      },
    ],
  },

  guard_idle: {
    state: 'guard_idle',
    loop: true,
    durationSec: 2.0,
    upperBodyMask: true,
    keyframes: [
      { t: 0.0, eulerDeg: STANCE_2H_GUARD_UPPER, pelvisOffset: [0, -0.03, 0], leftHandIkWeight: 1.0 },
      {
        t: 0.5,
        eulerDeg: {
          ...STANCE_2H_GUARD_UPPER,
          spine_02: [10, -16, 0],
          weapon_r: [18, -12, -50],
        },
        pelvisOffset: [0, -0.04, 0],
        leftHandIkWeight: 1.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_GUARD_UPPER, pelvisOffset: [0, -0.03, 0], leftHandIkWeight: 1.0 },
    ],
  },

  guard_walk: {
    state: 'guard_walk',
    loop: true,
    durationSec: 0.95,
    upperBodyMask: true,
    keyframes: [
      { t: 0.0, eulerDeg: STANCE_2H_GUARD_UPPER, pelvisOffset: [0, -0.035, 0], leftHandIkWeight: 1.0 },
      {
        t: 0.5,
        eulerDeg: {
          ...STANCE_2H_GUARD_UPPER,
          spine_02: [10, -18, 0],
          weapon_r: [18, -10, -54],
        },
        pelvisOffset: [0, -0.045, 0],
        leftHandIkWeight: 1.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_GUARD_UPPER, pelvisOffset: [0, -0.035, 0], leftHandIkWeight: 1.0 },
    ],
  },

  roll: {
    state: 'roll',
    loop: false,
    durationSec: 38 / 60,
    upperBodyMask: false,
    keyframes: [
      { t: 0.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, -0.06, 0], leftHandIkWeight: 1.0 },
      {
        t: 0.16,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [68, 0, 12],
          spine_01: [32, 0, 0],
          spine_02: [28, -10, 0],
          upperarm_r: [-55, 14, 24],
          forearm_r: [-65, 0, 16],
          weapon_r: [-35, -10, 26],
          thigh_r: [-78, 0, 0],
          calf_r: [105, 0, 0],
          thigh_l: [-72, 0, 0],
          calf_l: [102, 0, 0],
        },
        pelvisOffset: [0, -0.44, 0.06],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.42,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [178, 0, 16],
          spine_01: [34, 0, 0],
          spine_02: [30, -8, 0],
          upperarm_r: [-58, 12, 26],
          forearm_r: [-68, 0, 16],
          weapon_r: [-30, -8, 28],
          thigh_r: [-86, 0, 0],
          calf_r: [115, 0, 0],
          thigh_l: [-84, 0, 0],
          calf_l: [112, 0, 0],
        },
        pelvisOffset: [0, -0.52, 0.0],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.68,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [315, 0, 8],
          spine_01: [24, -6, 0],
          spine_02: [18, -10, 0],
          thigh_r: [-58, 0, 0],
          calf_r: [82, 0, 0],
          thigh_l: [-38, 0, 0],
          calf_l: [64, 0, 0],
        },
        pelvisOffset: [0, -0.34, 0.02],
        leftHandIkWeight: 1.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
    ],
  },

  backstep: {
    state: 'backstep',
    loop: false,
    durationSec: 24 / 60,
    upperBodyMask: false,
    keyframes: [
      { t: 0.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, -0.04, 0], leftHandIkWeight: 1.0 },
      {
        t: 0.35,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [14, -8, 0],
          spine_01: [18, -8, 0],
          spine_02: [12, -10, 0],
          thigh_r: [-44, 0, -4],
          calf_r: [68, 0, 0],
          thigh_l: [-36, 0, 4],
          calf_l: [58, 0, 0],
        },
        pelvisOffset: [0, -0.14, -0.05],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.72,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [8, -6, 0],
          spine_01: [12, -8, 0],
          thigh_r: [-26, 0, -3],
          calf_r: [42, 0, 0],
          thigh_l: [12, 0, 3],
          calf_l: [24, 0, 0],
        },
        pelvisOffset: [0, -0.12, 0],
        leftHandIkWeight: 1.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
    ],
  },

  // R1-1: load the right hip, cut right to left across the chest, then coil low-left.
  r1_1: attackClip('r1_1', [
    [0, IDLE_KEY],
    [16, SLASH_RIGHT],
    [19.5, SLASH_CENTER],
    [22, SLASH_LEFT],
    [28, LOW_LEFT_COIL],
    [44, LOW_LEFT_COIL],
    [50, IDLE_KEY],
  ], [16, 22]),

  // R1-2: lift out of the coil, reverse the horizontal cut, and finish high-right.
  r1_2: attackClip('r1_2', [
    [0, LOW_LEFT_COIL],
    [14, SLASH_LEFT],
    [17.5, SLASH_CENTER],
    [20, SLASH_RIGHT],
    [26, HIGH_RIGHT_COIL],
    [42, HIGH_RIGHT_COIL],
    [48, IDLE_KEY],
  ], [14, 20]),

  // R1-3: step in from high-right and chop diagonally down to the left hip.
  r1_3: attackClip('r1_3', [
    [0, HIGH_RIGHT_COIL],
    [16, swordPose([-62, 53, 46], [-0.04, -0.045, 0.04], {
      ...HIGH_RIGHT_COIL.eulerDeg,
      upperarm_r: [-91, 3, 15],
      thigh_l: [-34, 8, 8],
      calf_l: [42, 0, 0],
    })],
    [19.5, { ...SLASH_CENTER, bladeAimDeg: [0, 12, 47] }],
    [24, LOW_LEFT_COIL],
    [45, LOW_LEFT_COIL],
    [52, IDLE_KEY],
  ], [16, 24]),

  // R2-1 winds back on the same forward line it will thrust along.
  r2_charge: attackClip('r2_charge', [
    [0, { ...THRUST_COIL, pelvisOffset: [0.045, -0.07, 0.015] }],
    [29, THRUST_COIL],
  ]),
  r2_1_tap: attackClip('r2_1_tap', [
    [0, LOW_CENTER_COIL],
    [16, THRUST_COIL],
    [25, THRUST_EXTEND],
    [30, THRUST_FOLLOW_THROUGH],
    [38, LOW_CENTER_COIL],
    [54, LOW_CENTER_COIL],
    [62, IDLE_KEY],
  ]),
  r2_1_full: attackClip('r2_1_full', [
    [0, THRUST_COIL],
    [11, THRUST_EXTEND],
    [17, THRUST_FOLLOW_THROUGH],
    [26, LOW_CENTER_COIL],
    [38, LOW_CENTER_COIL],
    [42, IDLE_KEY],
  ]),

  // R2-2: drive the sword from below the waist up through center and overhead.
  r2_2: attackClip('r2_2', [
    [0, LOW_CENTER_COIL],
    [25, swordPose([0, -41, 90], [0, -0.18, 0.04], {
      ...LOW_CENTER_COIL.eulerDeg,
      upperarm_r: [-36, -10, 31],
      thigh_l: [-50, 5, 5],
      calf_l: [55, 0, 0],
    })],
    [29, CENTER_CLEAVE],
    [32, { ...OVERHEAD_COIL, bladeAimDeg: [0, 64, 90] }],
    [37, OVERHEAD_COIL],
    [56, OVERHEAD_COIL],
    [64, IDLE_KEY],
  ], [25, 32]),

  // R2-3: load overhead, then drop the hips and drive the blade down through center.
  r2_3: attackClip('r2_3', [
    [0, OVERHEAD_COIL],
    [22, swordPose([0, 121, 90], [0, -0.085, -0.035], {
      ...OVERHEAD_COIL.eulerDeg,
      spine_01: [-9, 0, 0],
      upperarm_r: [-131, 6, 23],
      thigh_l: [-36, 5, 5],
      calf_l: [43, 0, 0],
    })],
    [27, { ...OVERHEAD_COIL, bladeAimDeg: [0, 68, 90] }],
    [30, CENTER_CLEAVE],
    [33, SLAM_IMPACT],
    [39, SLAM_IMPACT],
    [45, LOW_CENTER_COIL],
    [60, LOW_CENTER_COIL],
    [67, IDLE_KEY],
  ], [27, 33]),

  roll_r1: {
    state: 'roll_r1',
    loop: false,
    durationSec: 44 / 60,
    upperBodyMask: false,
    keyframes: [
      {
        // Crouched roll-exit coil
        t: 0.0,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [18, -14, 0],
          spine_01: [16, -14, 0],
          spine_02: [12, -16, 0],
          upperarm_r: [-38, 10, 26],
          forearm_r: [-58, 0, 16],
          weapon_r: [70, -8, 12],
          clavicle_l: [0, -26, 0],
          thigh_r: [-44, 0, -4],
          calf_r: [62, 0, 0],
          thigh_l: [24, 0, 4],
          calf_l: [44, 0, 0],
        },
        pelvisOffset: [0, -0.22, 0.02],
        leftHandIkWeight: 1.0,
      },
      {
        // Snappy rising crouch-poke thrust (F15)
        t: 0.34,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [10, 10, 0],
          spine_01: [12, 10, 0],
          spine_02: [10, 14, 0],
          clavicle_r: [0, 18, 0],
          upperarm_r: [-74, 14, 24],
          forearm_r: [-22, 0, 12],
          weapon_r: [78, 6, -8],
          clavicle_l: [0, -28, 0],
          thigh_r: [-32, 4, -4],
          calf_r: [32, 0, 0],
          thigh_l: [24, -4, 4],
          calf_l: [18, 0, 0],
        },
        pelvisOffset: [0, -0.08, 0.09],
        leftHandIkWeight: 1.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
    ],
  },

  run_r1: {
    state: 'run_r1',
    loop: false,
    durationSec: 52 / 60,
    upperBodyMask: false,
    keyframes: [
      {
        t: 0.0,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          ...STANCE_2H_SPRINT_UPPER,
          thigh_r: [-36, 0, -3],
          calf_r: [28, 0, 0],
          thigh_l: [28, 0, 3],
          calf_l: [36, 0, 0],
        },
        pelvisOffset: [0, -0.07, 0.04],
        leftHandIkWeight: 1.0,
      },
      {
        // Striding wide horizontal running sweep (F18)
        t: 0.35,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [14, 16, 0],
          spine_01: [16, 16, 0],
          spine_02: [12, 18, 0],
          clavicle_r: [0, 18, 0],
          upperarm_r: [-60, 18, 30],
          forearm_r: [-24, 0, 14],
          weapon_r: [88, 12, -52],
          clavicle_l: [0, -24, 0],
          thigh_r: [-42, 6, -4],
          calf_r: [38, 0, 0],
          thigh_l: [32, -6, 4],
          calf_l: [24, 0, 0],
        },
        pelvisOffset: [0, -0.12, 0.1],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.62,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [10, 20, 0],
          spine_01: [12, 18, 0],
          spine_02: [10, 18, 0],
          clavicle_r: [0, 20, 0],
          upperarm_r: [-46, 20, 34],
          forearm_r: [-30, 0, 16],
          weapon_r: [82, 16, -62],
          clavicle_l: [0, -20, 0],
        },
        pelvisOffset: [0, -0.09, 0.06],
        leftHandIkWeight: 1.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
    ],
  },

  backstep_r1: {
    state: 'backstep_r1',
    loop: false,
    durationSec: 46 / 60,
    upperBodyMask: false,
    keyframes: [
      {
        t: 0.0,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [10, -14, 0],
          spine_01: [12, -14, 0],
          spine_02: [10, -16, 0],
          clavicle_r: [0, 12, 0],
          upperarm_r: [-78, 8, 22],
          forearm_r: [-44, 0, 14],
          weapon_r: [-36, -8, 18],
          clavicle_l: [0, -26, 0],
        },
        pelvisOffset: [0, -0.1, -0.04],
        leftHandIkWeight: 1.0,
      },
      {
        // Lunging forward counter-cleave (F17)
        t: 0.37,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [12, 14, 0],
          spine_01: [14, 14, 0],
          spine_02: [14, 16, 0],
          clavicle_r: [0, 18, 0],
          upperarm_r: [-62, 16, 30],
          forearm_r: [-22, 0, 14],
          weapon_r: [96, 12, -26],
          clavicle_l: [0, -24, 0],
          thigh_r: [-36, 4, -4],
          calf_r: [34, 0, 0],
          thigh_l: [28, -4, 4],
          calf_l: [20, 0, 0],
        },
        pelvisOffset: [0, -0.11, 0.09],
        leftHandIkWeight: 1.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
    ],
  },

  estus_drink: {
    state: 'estus_drink',
    loop: false,
    durationSec: 96 / 60,
    upperBodyMask: true,
    keyframes: [
      {
        t: 0.0,
        eulerDeg: STANCE_2H_IDLE,
        pelvisOffset: [0, 0, 0],
        leftHandIkWeight: 1.0,
      },
      {
        // Left hand releases greatsword completely (leftHandIkWeight -> 0) and reaches waist flask
        t: 0.14,
        eulerDeg: {
          spine_01: [4, -4, 0],
          spine_02: [4, -4, 0],
          neck: [0, 4, 0],
          head: [4, 4, 0],
          clavicle_r: [0, 4, 0],
          upperarm_r: [-16, 0, -10],
          forearm_r: [-24, 0, 0],
          hand_r: [6, 0, 0],
          weapon_r: [28, 0, -10],
          clavicle_l: [0, -8, 0],
          upperarm_l: [-22, -6, -8],
          forearm_l: [-46, 0, -10],
          hand_l: [0, 0, 0],
        },
        pelvisOffset: [0, -0.02, 0],
        leftHandIkWeight: 0.0,
      },
      {
        // Raising Estus flask to helmet visor (F39 heal trigger at t ~ 0.406)
        t: 0.4,
        eulerDeg: {
          spine_01: [-4, 0, 0],
          spine_02: [-6, 0, 0],
          neck: [-10, 0, 0],
          head: [-16, 0, 0],
          clavicle_r: [0, 4, 0],
          upperarm_r: [-10, 0, -12],
          forearm_r: [-18, 0, 0],
          hand_r: [8, 0, 0],
          weapon_r: [34, 0, -12],
          clavicle_l: [0, -14, 0],
          upperarm_l: [-84, -18, -16],
          forearm_l: [-86, 0, -12],
          hand_l: [-18, 0, 0],
        },
        pelvisOffset: [0, -0.02, 0],
        leftHandIkWeight: 0.0,
      },
      {
        // Sustaining tilted drink posture
        t: 0.62,
        eulerDeg: {
          spine_01: [-3, 0, 0],
          spine_02: [-5, 0, 0],
          neck: [-8, 0, 0],
          head: [-14, 0, 0],
          clavicle_r: [0, 4, 0],
          upperarm_r: [-12, 0, -12],
          forearm_r: [-20, 0, 0],
          hand_r: [8, 0, 0],
          weapon_r: [32, 0, -12],
          clavicle_l: [0, -12, 0],
          upperarm_l: [-78, -16, -16],
          forearm_l: [-82, 0, -12],
          hand_l: [-14, 0, 0],
        },
        pelvisOffset: [0, -0.02, 0],
        leftHandIkWeight: 0.0,
      },
      {
        // Lowering flask cleanly before re-gripping hilt
        t: 0.82,
        eulerDeg: {
          spine_01: [4, -6, 0],
          spine_02: [4, -8, 0],
          neck: [-2, 6, 0],
          head: [-2, 6, 0],
          clavicle_r: [0, 6, 0],
          upperarm_r: [-30, 6, 12],
          forearm_r: [-38, 0, 8],
          weapon_r: [-12, -4, 10],
          clavicle_l: [0, -14, 0],
          upperarm_l: [-28, -8, -10],
          forearm_l: [-42, 0, -10],
        },
        pelvisOffset: [0, -0.01, 0],
        leftHandIkWeight: 0.0,
      },
      {
        t: 1.0,
        eulerDeg: STANCE_2H_IDLE,
        pelvisOffset: [0, 0, 0],
        leftHandIkWeight: 1.0,
      },
    ],
  },

  guard_impact: {
    state: 'guard_impact',
    loop: false,
    durationSec: 20 / 60,
    upperBodyMask: false,
    keyframes: [
      {
        t: 0.0,
        eulerDeg: { ...STANCE_2H_IDLE, ...STANCE_2H_GUARD_UPPER },
        pelvisOffset: [0, -0.03, 0],
        leftHandIkWeight: 1.0,
      },
      {
        // Heavy braced recoil absorbing impact
        t: 0.25,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          ...STANCE_2H_GUARD_UPPER,
          pelvis: [-8, -10, 0],
          spine_01: [-10, -14, 0],
          spine_02: [-12, -16, 0],
          upperarm_r: [-68, 12, 26],
          forearm_r: [-60, 0, 18],
          weapon_r: [6, -14, -56],
          thigh_r: [-22, 0, -4],
          calf_r: [32, 0, 0],
          thigh_l: [14, 0, 4],
          calf_l: [22, 0, 0],
        },
        pelvisOffset: [0, -0.09, -0.07],
        leftHandIkWeight: 1.0,
      },
      {
        t: 1.0,
        eulerDeg: { ...STANCE_2H_IDLE, ...STANCE_2H_GUARD_UPPER },
        pelvisOffset: [0, -0.03, 0],
        leftHandIkWeight: 1.0,
      },
    ],
  },

  guard_break: {
    state: 'guard_break',
    loop: false,
    durationSec: 70 / 60,
    upperBodyMask: false,
    keyframes: [
      {
        t: 0.0,
        eulerDeg: { ...STANCE_2H_IDLE, ...STANCE_2H_GUARD_UPPER },
        pelvisOffset: [0, -0.04, 0],
        leftHandIkWeight: 1.0,
      },
      {
        // Sword knocked wide right, torso flung open, left arm thrown out (leftHandIkWeight -> 0)
        t: 0.2,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [-14, -18, 0],
          spine_01: [-18, -16, 0],
          spine_02: [-22, -18, 0],
          head: [-24, 12, 0],
          upperarm_r: [-28, -24, -46],
          forearm_r: [-18, 0, -12],
          weapon_r: [42, -20, 48],
          clavicle_l: [0, 12, 0],
          upperarm_l: [-24, 18, 44],
          forearm_l: [-20, 0, 14],
          thigh_r: [-26, -8, -6],
          calf_r: [38, 0, 0],
          thigh_l: [18, 8, 6],
          calf_l: [26, 0, 0],
        },
        pelvisOffset: [0, -0.14, -0.1],
        leftHandIkWeight: 0.0,
      },
      {
        // Prolonged vulnerable open stagger
        t: 0.65,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [-8, -12, 0],
          spine_01: [-10, -10, 0],
          spine_02: [-14, -12, 0],
          head: [-16, 8, 0],
          upperarm_r: [-24, -18, -36],
          forearm_r: [-24, 0, -8],
          weapon_r: [36, -14, 38],
          clavicle_l: [0, 6, 0],
          upperarm_l: [-20, 12, 32],
          forearm_l: [-24, 0, 10],
          thigh_r: [-20, -6, -4],
          calf_r: [28, 0, 0],
          thigh_l: [12, 6, 4],
          calf_l: [20, 0, 0],
        },
        pelvisOffset: [0, -0.1, -0.06],
        leftHandIkWeight: 0.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
    ],
  },

  stagger_light: {
    state: 'stagger_light',
    loop: false,
    durationSec: 22 / 60,
    upperBodyMask: false,
    keyframes: [
      { t: 0.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
      {
        t: 0.3,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [-6, -12, 0],
          spine_01: [-14, -10, 0],
          spine_02: [-16, -12, 0],
          head: [-18, 10, 0],
          upperarm_r: [-44, 6, 20],
          forearm_r: [-58, 0, 14],
          thigh_r: [-16, 0, -4],
          calf_r: [24, 0, 0],
          thigh_l: [10, 0, 4],
          calf_l: [16, 0, 0],
        },
        pelvisOffset: [0, -0.07, -0.06],
        leftHandIkWeight: 1.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
    ],
  },

  stagger_heavy: {
    state: 'stagger_heavy',
    loop: false,
    durationSec: 40 / 60,
    upperBodyMask: false,
    keyframes: [
      { t: 0.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
      {
        t: 0.28,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [-12, -16, 0],
          spine_01: [-20, -14, 0],
          spine_02: [-24, -16, 0],
          head: [-26, 12, 0],
          upperarm_r: [-36, 4, 18],
          forearm_r: [-62, 0, 14],
          weapon_r: [-54, -12, 28],
          thigh_r: [-28, -4, -6],
          calf_r: [42, 0, 0],
          thigh_l: [18, 4, 6],
          calf_l: [28, 0, 0],
        },
        pelvisOffset: [0, -0.16, -0.1],
        leftHandIkWeight: 1.0,
      },
      {
        t: 0.62,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [8, -10, 0],
          spine_01: [10, -10, 0],
          spine_02: [8, -10, 0],
          thigh_r: [-20, 0, -4],
          calf_r: [30, 0, 0],
          thigh_l: [12, 0, 4],
          calf_l: [20, 0, 0],
        },
        pelvisOffset: [0, -0.1, -0.04],
        leftHandIkWeight: 1.0,
      },
      { t: 1.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
    ],
  },

  death: {
    state: 'death',
    loop: false,
    durationSec: 1.45,
    upperBodyMask: false,
    keyframes: [
      { t: 0.0, eulerDeg: STANCE_2H_IDLE, pelvisOffset: [0, 0, 0], leftHandIkWeight: 1.0 },
      {
        // Knees buckle, left hand drops off sword
        t: 0.35,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [24, -10, 6],
          spine_01: [24, -8, 6],
          spine_02: [22, -6, 6],
          head: [28, 0, 0],
          upperarm_r: [-18, 0, -18],
          forearm_r: [-24, 0, 0],
          weapon_r: [68, 0, -24],
          upperarm_l: [-14, 0, 16],
          forearm_l: [-22, 0, 0],
          thigh_r: [-64, 0, -8],
          calf_r: [112, 0, 0],
          thigh_l: [-58, 0, 8],
          calf_l: [106, 0, 0],
        },
        pelvisOffset: [0, -0.42, 0.06],
        leftHandIkWeight: 0.0,
      },
      {
        // Collapse prone onto floor
        t: 1.0,
        eulerDeg: {
          ...STANCE_2H_IDLE,
          pelvis: [84, -12, 14],
          spine_01: [10, 0, 6],
          spine_02: [8, 0, 4],
          head: [18, 12, 0],
          upperarm_r: [-16, 0, -28],
          forearm_r: [-18, 0, 0],
          weapon_r: [76, 0, -34],
          upperarm_l: [-18, 0, 26],
          forearm_l: [-24, 0, 0],
          thigh_r: [-12, 0, -10],
          calf_r: [24, 0, 0],
          thigh_l: [-8, 0, 10],
          calf_l: [20, 0, 0],
        },
        pelvisOffset: [0, -0.78, 0.24],
        leftHandIkWeight: 0.0,
      },
    ],
  },
};

// Preserve the wrist-to-hilt rotation while aiming weapon local +Y in model space.
// Bake the correction into each key so runtime still only interpolates joint-local quaternions.
function aimSword(quats: Partial<Record<PlayerJointName, QuatTuple>>, aim: Vec3): void {
  let forearmRot = QUAT_IDENTITY;
  for (let joint: PlayerJointName | null = 'forearm_r'; joint !== null;) {
    forearmRot = quatMultiply(quats[joint] ?? QUAT_IDENTITY, forearmRot);
    joint = PLAYER_JOINT_BY_NAME[joint].parent;
  }
  const [azimuth, elevation, roll] = aim;
  const bladeRot = quatMultiply(
    quatFromEulerDeg(0, azimuth, 0),
    quatFromEulerDeg(90 - elevation, roll, 0),
  );
  const gripRot = quats.weapon_r ?? QUAT_IDENTITY;
  quats.hand_r = quatMultiply(
    quatConjugate(forearmRot),
    quatMultiply(bladeRot, quatConjugate(gripRot)),
  );
}

function compileClip(spec: ActionClipSpec): CompiledClip {
  const frames: CompiledKeyframe[] = spec.keyframes.map((kf) => {
    const quats: Partial<Record<PlayerJointName, QuatTuple>> = {};
    for (const [name, euler] of Object.entries(kf.eulerDeg) as [PlayerJointName, Vec3][]) {
      quats[name] = quatFromEulerDeg(euler[0], euler[1], euler[2]);
    }
    if (kf.bladeAimDeg) aimSword(quats, kf.bladeAimDeg);
    return {
      t: kf.t,
      quats,
      linearToNext: kf.linearToNext ?? false,
      pelvisOffset: kf.pelvisOffset ?? ZERO_VEC3,
      leftHandIkWeight: kf.leftHandIkWeight ?? 1.0,
    };
  });
  return { spec, frames };
}

const COMPILED_CLIPS: Readonly<Record<PlayerActionState, CompiledClip>> = Object.fromEntries(
  (Object.keys(PLAYER_ACTION_CLIPS) as PlayerActionState[]).map((state) => [
    state,
    compileClip(PLAYER_ACTION_CLIPS[state]),
  ]),
) as Record<PlayerActionState, CompiledClip>;

function createEmptyRigPose(leftHandIkWeight = 1.0): RigPoseSample {
  const joints = {} as Record<PlayerJointName, JointPoseSample>;
  for (const spec of PLAYER_RIG_JOINTS) {
    joints[spec.name] = { rot: QUAT_IDENTITY, posOffset: ZERO_VEC3 };
  }
  return { joints, leftHandIkWeight };
}

function applyDirectionalLean(
  rot: QuatTuple,
  joint: PlayerJointName,
  state: PlayerActionState,
  moveLocalX: number,
  moveLocalZ: number,
): QuatTuple {
  // Subtle 8-way directional lean & stride bias on locomotion clips.
  if (
    (state === 'walk' || state === 'jog' || state === 'sprint') &&
    (joint === 'pelvis' || joint === 'thigh_r' || joint === 'thigh_l')
  ) {
    const sideBias = Math.max(-1, Math.min(1, moveLocalX));
    const backFactor = moveLocalZ < -0.25 ? -0.45 : 1.0;
    if (joint === 'pelvis' && Math.abs(sideBias) > 0.05) {
      const yawAdjust = quatFromEulerDeg(0, sideBias * 14 * backFactor, -sideBias * 4);
      rot = quatSlerp(rot, yawAdjust, 0.35);
    }
  }
  return rot;
}

/**
 * Samples a single declarative action clip at normalized phase `phase01` (`[0, 1]`).
 * Looping clips wrap phase cleanly; one-shot clips clamp to `[0, 1]`.
 */
export function sampleActionClip(
  state: PlayerActionState,
  phase01: number,
  moveLocalX = 0,
  moveLocalZ = 1,
): RigPoseSample {
  const compiled = COMPILED_CLIPS[state];
  const frames = compiled.frames;
  const wrapped = compiled.spec.loop
    ? ((phase01 % 1) + 1) % 1
    : Math.max(0, Math.min(1, phase01));

  let idxA = 0;
  let idxB = frames.length - 1;
  for (let i = 0; i < frames.length - 1; i++) {
    const cur = frames[i]!;
    const next = frames[i + 1]!;
    if (wrapped >= cur.t && wrapped <= next.t) {
      idxA = i;
      idxB = i + 1;
      break;
    }
  }

  const a = frames[idxA]!;
  const b = frames[idxB]!;
  const span = b.t - a.t;
  const rawU = span > 1e-6 ? Math.max(0, Math.min(1, (wrapped - a.t) / span)) : 0;
  // Ease windup and recovery, but carry momentum through intermediate strike keys.
  const u = a.linearToNext ? rawU : rawU * rawU * (3 - 2 * rawU);

  const pose = createEmptyRigPose(a.leftHandIkWeight + (b.leftHandIkWeight - a.leftHandIkWeight) * u);

  for (const joint of PLAYER_RIG_JOINTS) {
    const qa = a.quats[joint.name] ?? QUAT_IDENTITY;
    const qb = b.quats[joint.name] ?? QUAT_IDENTITY;
    const rot = applyDirectionalLean(
      qa === qb ? qa : quatSlerp(qa, qb, u),
      joint.name, state, moveLocalX, moveLocalZ,
    );

    const posOffset: Vec3 =
      joint.name === 'pelvis' ? vec3Lerp(a.pelvisOffset, b.pelvisOffset, u) : ZERO_VEC3;
    pose.joints[joint.name] = { rot, posOffset };
  }

  return pose;
}
