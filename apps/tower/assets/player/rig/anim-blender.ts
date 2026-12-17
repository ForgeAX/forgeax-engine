import type { PlayerActionState } from '../contracts/combat-contract.ts';
import type { QuatTuple, Vec3 } from '../contracts/package-guids.ts';
import type { PlayerJointName } from '../contracts/rig-contract.ts';
import {
  PLAYER_JOINT_BY_NAME,
  PLAYER_RIG_JOINTS,
  WEAPON_GRIP_CONTRACT,
} from '../contracts/rig-contract.ts';
import {
  PLAYER_ACTION_CLIPS,
  UPPER_BODY_MASK_JOINTS,
  sampleActionClip,
  type JointPoseSample,
  type RigPoseSample,
} from './anim-clips.ts';
import {
  QUAT_IDENTITY,
  quatFromAxisAngle,
  quatFromEulerXYZ,
  quatMultiply,
  quatNormalize,
  quatRotateVec3,
  quatSlerp,
  solveTwoBoneIk,
  vec3Add,
  vec3Distance,
  vec3Lerp,
  vec3Sub,
} from './two-bone-ik.ts';

// ---------------------------------------------------------------------------
// Deterministic Damped Cloak Spring (`cloak_01` & `cloak_02`)
// ---------------------------------------------------------------------------

export interface CloakSpringState {
  pitch1Rad: number;
  pitchVel1: number;
  pitch2Rad: number;
  pitchVel2: number;
  roll1Rad: number;
  rollVel1: number;
  roll2Rad: number;
  rollVel2: number;
}

export interface CloakSpringInput {
  /** Character horizontal movement speed in m/s (e.g. 0..6.75). */
  readonly speedMps: number;
  /** Local forward velocity along character +Z in m/s (positive = moving forward). */
  readonly localVelZ?: number;
  /** Local lateral velocity along character +X in m/s (positive = strafing left). */
  readonly localVelX?: number;
  /** Character yaw angular velocity in rad/s. */
  readonly yawRateRadPerSec: number;
  /** Simulation step in seconds. */
  readonly dtSec: number;
}

export function createCloakSpringState(): CloakSpringState {
  return {
    pitch1Rad: 0,
    pitchVel1: 0,
    pitch2Rad: 0,
    pitchVel2: 0,
    roll1Rad: 0,
    rollVel1: 0,
    roll2Rad: 0,
    rollVel2: 0,
  };
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Steps the deterministic semi-implicit damped spring driving `cloak_01` and `cloak_02`.
 * Sub-steps safely if `dtSec` exceeds 1/60s to guarantee unconditional stability and zero NaN.
 */
export function stepCloakSpring(
  state: CloakSpringState,
  input: CloakSpringInput,
): CloakSpringState {
  const totalDt = clamp(Number.isFinite(input.dtSec) ? input.dtSec : 0, 0, 0.1);
  if (totalDt <= 0) {
    return state;
  }

  const speed = clamp(Number.isFinite(input.speedMps) ? Math.abs(input.speedMps) : 0, 0, 15);
  const localVelZ = Number.isFinite(input.localVelZ) ? input.localVelZ! : speed;
  const localVelX = Number.isFinite(input.localVelX) ? input.localVelX! : 0;
  const yawRate = clamp(
    Number.isFinite(input.yawRateRadPerSec) ? input.yawRateRadPerSec : 0,
    -18,
    18,
  );

  // Target pitch lifts cloak away from the knight's back when moving forward / sprinting.
  const forwardLift = clamp(Math.max(0, localVelZ) / 6.75, 0, 1.25);
  const overallDraft = clamp(speed / 6.75, 0, 1.25);
  const targetPitch1 = clamp(0.04 + forwardLift * 0.42 + overallDraft * 0.12, -0.1, 0.85);
  const targetPitch2 = clamp(0.03 + forwardLift * 0.34 + overallDraft * 0.1, -0.12, 0.72);

  // Yaw turning and lateral strafing sway the cloak smoothly in roll.
  const targetRoll1 = clamp(-yawRate * 0.055 - localVelX * 0.045, -0.45, 0.45);
  const targetRoll2 = clamp(-yawRate * 0.085 - localVelX * 0.06, -0.55, 0.55);

  const subSteps = Math.max(1, Math.ceil(totalDt / (1 / 60)));
  const h = totalDt / subSteps;

  // Critically/slightly under-damped spring constants (omega ~ 6.5 rad/s, zeta ~ 0.85).
  const k1 = 44.0;
  const c1 = 11.5;
  const k2 = 34.0;
  const c2 = 10.2;

  for (let i = 0; i < subSteps; i++) {
    const aP1 = k1 * (targetPitch1 - state.pitch1Rad) - c1 * state.pitchVel1;
    state.pitchVel1 += aP1 * h;
    state.pitch1Rad = clamp(state.pitch1Rad + state.pitchVel1 * h, -0.15, 1.05);

    const coupledTargetP2 = targetPitch2 + state.pitch1Rad * 0.32;
    const aP2 = k2 * (coupledTargetP2 - state.pitch2Rad) - c2 * state.pitchVel2;
    state.pitchVel2 += aP2 * h;
    state.pitch2Rad = clamp(state.pitch2Rad + state.pitchVel2 * h, -0.2, 1.15);

    const aR1 = k1 * (targetRoll1 - state.roll1Rad) - c1 * state.rollVel1;
    state.rollVel1 += aR1 * h;
    state.roll1Rad = clamp(state.roll1Rad + state.rollVel1 * h, -0.5, 0.5);

    const coupledTargetR2 = targetRoll2 + state.roll1Rad * 0.35;
    const aR2 = k2 * (coupledTargetR2 - state.roll2Rad) - c2 * state.rollVel2;
    state.rollVel2 += aR2 * h;
    state.roll2Rad = clamp(state.roll2Rad + state.rollVel2 * h, -0.6, 0.6);
  }

  return state;
}

// ---------------------------------------------------------------------------
// Forward Kinematics & Analytical 2-Bone IK Integration
// ---------------------------------------------------------------------------

export interface EvaluatedJointTransform {
  readonly pos: Vec3;
  readonly rot: QuatTuple;
  readonly localRot: QuatTuple;
}

export interface EvaluateSkeletonOptions {
  /** Optional world-space root position (defaults to `[0, 0, 0]` model space). */
  readonly rootPos?: Vec3;
  /** Optional world-space character yaw in radians around +Y (defaults to `0`). */
  readonly rootYawRad?: number;
  /** Enable analytical left-hand 2-Bone IK onto `leftGripAnchorLocal` (defaults to `true`). */
  readonly applyLeftHandIk?: boolean;
  /** Optional override for `leftHandIkWeight` in `[0, 1]`. */
  readonly leftHandIkWeightOverride?: number;
}

export interface EvaluatedSkeletonPose {
  readonly joints: Record<PlayerJointName, EvaluatedJointTransform>;
  /** Swept hitbox & ribbon trail blade base position (model or world space matching options). */
  readonly bladeBase: Vec3;
  /** Swept hitbox & ribbon trail blade tip position (model or world space matching options). */
  readonly bladeTip: Vec3;
  /** Secondary left-hand grip target anchor on the claymore hilt. */
  readonly leftGripAnchor: Vec3;
  /** Effective left-hand IK blend weight applied in `[0, 1]`. */
  readonly leftHandIkWeight: number;
  /** Final Euclidean error between `joints.hand_l.pos` and `leftGripAnchor` in meters. */
  readonly leftHandIkErrorM: number;
  /** True if the left arm hit full-extension/fold clamping during IK evaluation. */
  readonly leftHandIkClamped: boolean;
}

/** Precomputed rest-pose parent-to-child offset vector for every joint in the 23-node hierarchy. */
const JOINT_LOCAL_REST_OFFSETS: Readonly<Record<PlayerJointName, Vec3>> = Object.freeze(
  Object.fromEntries(
    PLAYER_RIG_JOINTS.map((spec): [PlayerJointName, Vec3] => {
      if (spec.parent === null) {
        return [spec.name, [0, 0, 0]];
      }
      const parentSpec = PLAYER_JOINT_BY_NAME[spec.parent];
      return [spec.name, vec3Sub(spec.restPos, parentSpec.restPos)];
    }),
  ) as Record<PlayerJointName, Vec3>,
);

const LEFT_UPPER_REST_VEC = JOINT_LOCAL_REST_OFFSETS.forearm_l;
const LEFT_LOWER_REST_VEC = JOINT_LOCAL_REST_OFFSETS.hand_l;

/**
 * Evaluates full forward kinematics for the 22-joint humanoid skeleton (+ root),
 * optionally runs the deterministic analytical left-hand 2-Bone IK pass so `hand_l`
 * locks onto `WEAPON_GRIP_CONTRACT.leftGripAnchorLocal`, and returns every joint's
 * pose alongside `bladeBase`, `bladeTip`, and `leftGripAnchor`.
 */
export function evaluateSkeletonWorldPoses(
  pose: RigPoseSample,
  options: EvaluateSkeletonOptions = {},
): EvaluatedSkeletonPose {
  const rootPos: Vec3 = options.rootPos ?? [0, 0, 0];
  const rootYawRad = options.rootYawRad ?? 0;
  const applyLeftHandIk = options.applyLeftHandIk ?? true;
  const rootWorldRot: QuatTuple =
    Math.abs(rootYawRad) > 1e-8 ? quatFromAxisAngle([0, 1, 0], rootYawRad) : QUAT_IDENTITY;

  const joints = {} as Record<PlayerJointName, EvaluatedJointTransform>;

  // Pass 1: Hierarchical FK in topological parent-before-child order (`PLAYER_RIG_JOINTS`).
  for (const spec of PLAYER_RIG_JOINTS) {
    const sample: JointPoseSample = pose.joints[spec.name] ?? {
      rot: QUAT_IDENTITY,
      posOffset: [0, 0, 0],
    };
    const localRot = quatNormalize(sample.rot);

    if (spec.parent === null) {
      const worldRot = quatNormalize(quatMultiply(rootWorldRot, localRot));
      const worldPos = vec3Add(rootPos, quatRotateVec3(rootWorldRot, sample.posOffset));
      joints[spec.name] = { pos: worldPos, rot: worldRot, localRot };
    } else {
      const parentTf = joints[spec.parent];
      const localOffset = vec3Add(JOINT_LOCAL_REST_OFFSETS[spec.name], sample.posOffset);
      const worldPos = vec3Add(parentTf.pos, quatRotateVec3(parentTf.rot, localOffset));
      const worldRot = quatNormalize(quatMultiply(parentTf.rot, localRot));
      joints[spec.name] = { pos: worldPos, rot: worldRot, localRot };
    }
  }

  // Transform weapon anchors from `weapon_r` local space.
  const weaponTf = joints.weapon_r;
  const bladeBase = vec3Add(weaponTf.pos, quatRotateVec3(weaponTf.rot, WEAPON_GRIP_CONTRACT.bladeBaseLocal));
  const bladeTip = vec3Add(weaponTf.pos, quatRotateVec3(weaponTf.rot, WEAPON_GRIP_CONTRACT.bladeTipLocal));
  const leftGripAnchor = vec3Add(
    weaponTf.pos,
    quatRotateVec3(weaponTf.rot, WEAPON_GRIP_CONTRACT.leftGripAnchorLocal),
  );

  // Pass 2: Analytical 2-Bone IK for left arm (`upperarm_l` -> `forearm_l` -> `hand_l`).
  const ikWeight = clamp(options.leftHandIkWeightOverride ?? pose.leftHandIkWeight, 0, 1);
  let leftHandIkClamped = false;

  if (applyLeftHandIk && ikWeight > 1e-5) {
    const clavicleTf = joints.clavicle_l;
    const shoulderTf = joints.upperarm_l;
    const forearmTf = joints.forearm_l;

    // Rotate pole vector into character root world space so elbow always bends outward-left.
    const poleWorld = quatRotateVec3(rootWorldRot, WEAPON_GRIP_CONTRACT.leftElbowPoleLocal);

    const ik = solveTwoBoneIk({
      rootPos: shoulderTf.pos,
      targetPos: leftGripAnchor,
      poleDir: poleWorld,
      upperLengthM: WEAPON_GRIP_CONTRACT.leftUpperArmLengthM,
      lowerLengthM: WEAPON_GRIP_CONTRACT.leftForearmLengthM,
      upperRestVec: LEFT_UPPER_REST_VEC,
      lowerRestVec: LEFT_LOWER_REST_VEC,
      parentWorldRot: clavicleTf.rot,
      fkUpperWorldRot: shoulderTf.rot,
      fkLowerWorldRot: forearmTf.rot,
      weight: ikWeight,
    });

    leftHandIkClamped = ik.clamped;

    // Update left arm chain via exact FK using the solved joint quaternions.
    const newShoulderRot = ik.upperWorldRot;
    const newElbowPos = vec3Add(shoulderTf.pos, quatRotateVec3(newShoulderRot, LEFT_UPPER_REST_VEC));
    const newForearmRot = ik.lowerWorldRot;
    const newHandPos = vec3Add(newElbowPos, quatRotateVec3(newForearmRot, LEFT_LOWER_REST_VEC));
    const handLocalRot = joints.hand_l.localRot;
    const newHandRot = quatNormalize(quatMultiply(newForearmRot, handLocalRot));

    joints.upperarm_l = {
      pos: shoulderTf.pos,
      rot: newShoulderRot,
      localRot: ik.upperLocalRot,
    };
    joints.forearm_l = {
      pos: newElbowPos,
      rot: newForearmRot,
      localRot: ik.lowerLocalRot,
    };
    joints.hand_l = {
      pos: newHandPos,
      rot: newHandRot,
      localRot: handLocalRot,
    };
  }

  const leftHandIkErrorM = vec3Distance(joints.hand_l.pos, leftGripAnchor);

  return {
    joints,
    bladeBase,
    bladeTip,
    leftGripAnchor,
    leftHandIkWeight: ikWeight,
    leftHandIkErrorM,
    leftHandIkClamped,
  };
}

// ---------------------------------------------------------------------------
// Stateful Cross-Fading Procedural Animation Blender + Upper-Body Mask + Cloak
// ---------------------------------------------------------------------------

export interface AnimBlenderUpdateInput {
  readonly actionState: PlayerActionState;
  /** Normalized phase `[0, 1]` for one-shot states, or omit to advance internal clock automatically. */
  readonly actionPhase01?: number;
  readonly dtSec: number;
  readonly speedMps: number;
  readonly localVelX?: number;
  readonly localVelZ?: number;
  readonly yawRateRadPerSec?: number;
  readonly rootPos?: Vec3;
  readonly rootYawRad?: number;
  readonly crossFadeSec?: number;
}

function blendPoses(a: RigPoseSample, b: RigPoseSample, alpha: number): RigPoseSample {
  const t = clamp(alpha, 0, 1);
  if (t <= 0) return a;
  if (t >= 1) return b;
  const joints = {} as Record<PlayerJointName, JointPoseSample>;
  for (const spec of PLAYER_RIG_JOINTS) {
    const ja = a.joints[spec.name];
    const jb = b.joints[spec.name];
    joints[spec.name] = {
      rot: quatSlerp(ja.rot, jb.rot, t),
      posOffset: vec3Lerp(ja.posOffset, jb.posOffset, t),
    };
  }
  return {
    joints,
    leftHandIkWeight: a.leftHandIkWeight + (b.leftHandIkWeight - a.leftHandIkWeight) * t,
  };
}

function composeUpperBodyMask(lower: RigPoseSample, upper: RigPoseSample): RigPoseSample {
  const joints = {} as Record<PlayerJointName, JointPoseSample>;
  for (const spec of PLAYER_RIG_JOINTS) {
    joints[spec.name] = UPPER_BODY_MASK_JOINTS.has(spec.name)
      ? upper.joints[spec.name]
      : lower.joints[spec.name];
  }
  // Keep subtle crouching pelvis drop from upper-body guard if larger than lower walk drop.
  const lp = lower.joints.pelvis.posOffset;
  const up = upper.joints.pelvis.posOffset;
  joints.pelvis = {
    rot: lower.joints.pelvis.rot,
    posOffset: [lp[0], Math.min(lp[1], up[1]), lp[2]],
  };
  return {
    joints,
    leftHandIkWeight: upper.leftHandIkWeight,
  };
}

/**
 * Deterministic 22-joint procedural animation blender with:
 * - Smooth action-state cross-fading (`~0.11 s` default)
 * - Upper-body layering for `guard_idle`, `guard_walk`, and `estus_drink` over 8-way leg gait
 * - Deterministic velocity & yaw-rate damped spring for `cloak_01` & `cloak_02`
 * - Analytical left-hand 2-Bone IK locking `hand_l` onto `leftGripAnchorLocal`
 */
export class SoulsAnimBlender {
  private currentState: PlayerActionState = 'idle';
  private stateTimeSec = 0;
  private lowerGaitTimeSec = 0;
  private blendFromPose: RigPoseSample | null = null;
  private blendElapsedSec = 0;
  private blendDurationSec = 0.11;
  private lastSampledPose: RigPoseSample = sampleActionClip('idle', 0);
  private readonly cloakSpring: CloakSpringState = createCloakSpringState();

  public getCloakState(): Readonly<CloakSpringState> {
    return this.cloakSpring;
  }

  public reset(initialState: PlayerActionState = 'idle'): void {
    this.currentState = initialState;
    this.stateTimeSec = 0;
    this.lowerGaitTimeSec = 0;
    this.blendFromPose = null;
    this.blendElapsedSec = 0;
    this.lastSampledPose = sampleActionClip(initialState, 0);
    Object.assign(this.cloakSpring, createCloakSpringState());
  }

  public update(input: AnimBlenderUpdateInput): EvaluatedSkeletonPose {
    const dt = clamp(Number.isFinite(input.dtSec) ? input.dtSec : 0, 0, 0.1);
    const crossFadeSec = input.crossFadeSec ?? 0.11;

    if (input.actionState !== this.currentState) {
      this.blendFromPose = this.lastSampledPose;
      this.blendElapsedSec = 0;
      this.blendDurationSec = crossFadeSec;
      this.currentState = input.actionState;
      this.stateTimeSec = 0;
    } else {
      this.stateTimeSec += dt;
    }

    const clip = PLAYER_ACTION_CLIPS[this.currentState];
    const phase01 =
      input.actionPhase01 !== undefined
        ? input.actionPhase01
        : clip.durationSec > 1e-6
          ? this.stateTimeSec / clip.durationSec
          : 0;

    const speed = Math.max(0, input.speedMps);
    const localVelX = input.localVelX ?? 0;
    const localVelZ = input.localVelZ ?? speed;
    const moveDirLen = Math.hypot(localVelX, localVelZ);
    const normX = moveDirLen > 1e-4 ? localVelX / moveDirLen : 0;
    const normZ = moveDirLen > 1e-4 ? localVelZ / moveDirLen : 1;

    let targetPose = sampleActionClip(this.currentState, phase01, normX, normZ);

    // Apply upper-body mask layering over lower-body locomotion for guard & Estus states.
    if (clip.upperBodyMask) {
      const lowerState: PlayerActionState = speed > 0.25 ? 'walk' : 'idle';
      const lowerClip = PLAYER_ACTION_CLIPS[lowerState];
      const strideScale = lowerState === 'walk' ? clamp(speed / 1.55, 0.6, 1.6) : 1.0;
      this.lowerGaitTimeSec += dt * strideScale;
      const lowerPhase = lowerClip.durationSec > 1e-6 ? this.lowerGaitTimeSec / lowerClip.durationSec : 0;
      const lowerPose = sampleActionClip(lowerState, lowerPhase, normX, normZ);
      targetPose = composeUpperBodyMask(lowerPose, targetPose);
    }

    // Smooth cross-fade from prior state pose.
    let blendedPose = targetPose;
    if (this.blendFromPose !== null && this.blendDurationSec > 1e-5) {
      this.blendElapsedSec += dt;
      const alpha = clamp(this.blendElapsedSec / this.blendDurationSec, 0, 1);
      if (alpha >= 1) {
        this.blendFromPose = null;
      } else {
        const smoothAlpha = alpha * alpha * (3 - 2 * alpha);
        blendedPose = blendPoses(this.blendFromPose, targetPose, smoothAlpha);
      }
    }

    // Step deterministic cloak spring & inject secondary motion into `cloak_01` and `cloak_02`.
    stepCloakSpring(this.cloakSpring, {
      speedMps: speed,
      localVelX,
      localVelZ,
      yawRateRadPerSec: input.yawRateRadPerSec ?? 0,
      dtSec: dt,
    });

    const poseWithCloak = this.applyCloakPose(blendedPose);
    this.lastSampledPose = poseWithCloak;

    return evaluateSkeletonWorldPoses(poseWithCloak, {
      rootPos: input.rootPos,
      rootYawRad: input.rootYawRad,
      applyLeftHandIk: true,
    });
  }

  private applyCloakPose(blendedPose: RigPoseSample): RigPoseSample {
    // During dodge roll, tuck the cloak tightly against the curved back so the strips
    // wrap compactly around the body instead of flaring horizontally across the arena.
    const isRolling = this.currentState === 'roll';
    const cloakPitch1 = isRolling ? -0.52 : this.cloakSpring.pitch1Rad;
    const cloakRoll1 = isRolling ? 0 : this.cloakSpring.roll1Rad;
    const cloakPitch2 = isRolling ? -0.35 : this.cloakSpring.pitch2Rad;
    const cloakRoll2 = isRolling ? 0 : this.cloakSpring.roll2Rad;

    return {
      leftHandIkWeight: blendedPose.leftHandIkWeight,
      joints: {
        ...blendedPose.joints,
        cloak_01: {
          rot: quatFromEulerXYZ(cloakPitch1, 0, cloakRoll1),
          posOffset: [0, 0, 0],
        },
        cloak_02: {
          rot: quatFromEulerXYZ(cloakPitch2, 0, cloakRoll2),
          posOffset: [0, 0, 0],
        },
      },
    };
  }
}
