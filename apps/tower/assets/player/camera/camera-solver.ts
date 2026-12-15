import type { ArenaCameraBounds } from '../contracts/host-adapter.ts';
import type { Vec3 } from '../contracts/package-guids.ts';
import { degToRad } from '../contracts/package-guids.ts';

/** Environment raycast callback for camera spring-arm collision (ENV_STATIC only). */
export type CameraEnvRaycastFn = (
  origin: Vec3,
  dir: Vec3,
  maxDist: number,
) => number | null;

export interface SoulsCameraConfig {
  readonly pivotHeightFree: number;
  readonly pivotHeightLocked: number;
  readonly pivotHeightSprint: number;
  readonly armLengthFree: number;
  readonly armLengthLocked: number;
  readonly armLengthSprint: number;
  readonly fovFreeDeg: number;
  readonly fovLockedDeg: number;
  readonly fovSprintDeg: number;
  readonly pitchMinFreeDeg: number;
  readonly pitchMaxFreeDeg: number;
  readonly pitchMinLockedDeg: number;
  readonly pitchMaxLockedDeg: number;
  readonly mouseSensYaw: number;
  readonly mouseSensPitch: number;
  readonly mouseSensitivityScale: number;
  readonly invertY: boolean;
  readonly pivotFollowHalfLifeXZFree: number;
  readonly pivotFollowHalfLifeYFree: number;
  readonly pivotFollowHalfLifeLocked: number;
  readonly pivotFollowHalfLifeSprint: number;
  readonly armTargetHalfLifeSec: number;
  readonly pivotHeightHalfLifeSec: number;
  readonly fovHalfLifeSec: number;
  readonly manualOverrideCooldownSec: number;
  readonly autoFollowMinSpeedMps: number;
  readonly autoFollowRefJogSpeedMps: number;
  readonly autoFollowSinDeadzone: number;
  readonly autoFollowBackCosGate: number;
  readonly autoFollowGainRadPerSec: number;
  readonly recenterDurationSec: number;
  readonly recenterTargetPitchDeg: number;
  readonly whiskerOffsetM: number;
  readonly safetyMarginM: number;
  readonly minArmLengthM: number;
  readonly armEaseOutHalfLifeSec: number;
  readonly wallRecoveryMaxYawRateRadPerSec: number;
  readonly wallRecoveryMinSpeedMps: number;
  readonly fadeStartDistM: number;
  readonly fadeMinDistM: number;
  readonly fadeMinOpacity: number;
  readonly lockYawHalfLifeSec: number;
  readonly lockYawMaxRateRadPerSec: number;
  readonly lockCloseDampEndM: number;
  readonly lockCloseDampStartM: number;
  readonly lockPitchHalfLifeSec: number;
  readonly lockPitchBaseLiftDeg: number;
  readonly lockPitchCloseLiftMaxDeg: number;
  readonly lockPitchCloseDistStartM: number;
  readonly lockPitchCloseDistSpanM: number;
  readonly lockLookAtPivotYOffset: number;
  readonly lockFocusBlendHalfLifeSec: number;
  readonly traumaDecayTimeSec: number;
  readonly traumaMaxPosOffsetM: number;
  readonly traumaMaxTargetOffsetM: number;
  readonly arenaBounds?: ArenaCameraBounds;
}

export const SOULS_CAMERA_DEFAULTS: SoulsCameraConfig = Object.freeze({
  pivotHeightFree: 1.52,
  pivotHeightLocked: 1.58,
  pivotHeightSprint: 1.52,
  armLengthFree: 3.55,
  armLengthLocked: 3.85,
  armLengthSprint: 3.8,
  fovFreeDeg: 50,
  fovLockedDeg: 50,
  fovSprintDeg: 53,
  pitchMinFreeDeg: -48,
  pitchMaxFreeDeg: 62,
  pitchMinLockedDeg: -32,
  pitchMaxLockedDeg: 42,
  mouseSensYaw: 0.0024,
  mouseSensPitch: 0.0024,
  mouseSensitivityScale: 1.0,
  invertY: false,
  pivotFollowHalfLifeXZFree: 0.045,
  pivotFollowHalfLifeYFree: 0.065,
  pivotFollowHalfLifeLocked: 0.04,
  pivotFollowHalfLifeSprint: 0.035,
  armTargetHalfLifeSec: 0.12,
  pivotHeightHalfLifeSec: 0.1,
  fovHalfLifeSec: 0.1,
  manualOverrideCooldownSec: 0.75,
  autoFollowMinSpeedMps: 1.2,
  autoFollowRefJogSpeedMps: 4.1,
  autoFollowSinDeadzone: 0.15,
  autoFollowBackCosGate: -0.65,
  autoFollowGainRadPerSec: 0.95,
  recenterDurationSec: 0.24,
  recenterTargetPitchDeg: 12,
  whiskerOffsetM: 0.30,
  safetyMarginM: 0.34,
  minArmLengthM: 0.45,
  armEaseOutHalfLifeSec: 0.16,
  wallRecoveryMaxYawRateRadPerSec: 0.8,
  wallRecoveryMinSpeedMps: 0.6,
  fadeStartDistM: 1.05,
  fadeMinDistM: 0.45,
  fadeMinOpacity: 0.18,
  lockYawHalfLifeSec: 0.075,
  lockYawMaxRateRadPerSec: 9.0,
  lockCloseDampEndM: 0.25,
  lockCloseDampStartM: 0.85,
  lockPitchHalfLifeSec: 0.08,
  lockPitchBaseLiftDeg: 6,
  lockPitchCloseLiftMaxDeg: 10,
  lockPitchCloseDistStartM: 2.0,
  lockPitchCloseDistSpanM: 6.0,
  lockLookAtPivotYOffset: 0.25,
  lockFocusBlendHalfLifeSec: 0.08,
  traumaDecayTimeSec: 0.18,
  traumaMaxPosOffsetM: 0.09,
  traumaMaxTargetOffsetM: 0.035,
});

export interface SoulsCameraStepInput {
  readonly dt: number;
  /** Player root (feet) world position in meters. */
  readonly playerPos: Vec3;
  /** Player horizontal velocity [vx, vz] in m/s for soft auto-follow and wall recovery. */
  readonly playerVelXZ?: readonly [number, number];
  /** True while the player is sprinting. */
  readonly sprinting?: boolean;
  /** Raw pointer-locked mouse movement in pixels for this step. */
  readonly mouseDeltaX?: number;
  readonly mouseDeltaY?: number;
  /** Free-camera angular velocity. Positive pitch follows downward mouse movement. */
  readonly stickYawRateRadPerSec?: number;
  readonly stickPitchRateRadPerSec?: number;
  /** Active lock-on socket world position, or null when in free camera mode. */
  readonly lockTargetPos?: Vec3 | null;
  /**
   * Optional opaque key identifying the current lock-on target+socket.
   * When this changes while locked, the camera focus blends smoothly (0.08s half-life).
   */
  readonly lockFocusKey?: string | null;
  /** Optional environment raycast callback for 9-ray spring-arm collision. */
  readonly raycastEnv?: CameraEnvRaycastFn;
}

export interface CameraSolveOutput {
  readonly pos: Vec3;
  readonly target: Vec3;
  readonly pivot: Vec3;
  readonly forwardXZ: Vec3;
  readonly rightXZ: Vec3;
  readonly yawRad: number;
  readonly pitchRad: number;
  readonly fovDeg: number;
  readonly armLength: number;
  readonly idealArmLength: number;
  readonly occluded: boolean;
  readonly recentering: boolean;
  readonly playerOpacity: number;
  readonly trauma: number;
}

export interface ScreenProjectionResult {
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
}

export interface MutableScreenProjectionResult {
  x: number;
  y: number;
  visible: boolean;
}

export interface MutableNdcProjectionResult {
  ndcX: number;
  ndcY: number;
  depth: number;
  visible: boolean;
}

/** Critically-damped spring constant: (1 + k) * exp(-k) = 0.5 => k ~= 1.6783469900166605. */
const CRIT_DAMP_HALF_LIFE_K = 1.6783469900166605;
const TWO_PI = Math.PI * 2;
const EPS = 1e-6;
// Center, four cardinal rays, then four diagonals (horizontal, vertical).
const WHISKER_OFFSETS = [0, 0, 1, 0, -1, 0, 0, 1, 0, -1, 1, 1, 1, -1, -1, 1, -1, -1] as const;

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Wraps an angle in radians into (-pi, pi]. */
export function wrapAngleRad(angleRad: number): number {
  let a = (angleRad + Math.PI) % TWO_PI;
  if (a < 0) a += TWO_PI;
  a -= Math.PI;
  return a <= -Math.PI ? Math.PI : a;
}

export function expHalfLifeAlpha(dt: number, halfLifeSec: number): number {
  if (dt <= 0) return 0;
  if (halfLifeSec <= 0) return 1;
  return 1 - Math.exp((-Math.LN2 * dt) / halfLifeSec);
}

/**
 * Zero-allocation projection of a world point into camera NDC [-1, 1] and view depth.
 * Right-handed Y-up coordinate system with vertical FOV in degrees.
 */
export function projectWorldToNdcInto(
  worldPos: Vec3,
  camPos: Vec3,
  camTarget: Vec3,
  fovDeg: number,
  aspect: number,
  out: MutableNdcProjectionResult,
): MutableNdcProjectionResult {
  let fx = camTarget[0] - camPos[0];
  let fy = camTarget[1] - camPos[1];
  let fz = camTarget[2] - camPos[2];
  const fLen = Math.sqrt(fx * fx + fy * fy + fz * fz);
  if (fLen < EPS || fovDeg <= EPS || aspect <= EPS) {
    out.ndcX = 0;
    out.ndcY = 0;
    out.depth = -1;
    out.visible = false;
    return out;
  }
  fx /= fLen;
  fy /= fLen;
  fz /= fLen;

  // World up = (0, 1, 0), fallback to (0, 0, -1) if looking straight up/down.
  let ux = 0;
  let uy = 1;
  let uz = 0;
  if (Math.abs(fy) > 0.9999) {
    ux = 0;
    uy = 0;
    uz = -1;
  }

  // right = normalize(cross(fwd, up))
  let rx = fy * uz - fz * uy;
  let ry = fz * ux - fx * uz;
  let rz = fx * uy - fy * ux;
  const rLen = Math.sqrt(rx * rx + ry * ry + rz * rz);
  if (rLen < EPS) {
    out.ndcX = 0;
    out.ndcY = 0;
    out.depth = -1;
    out.visible = false;
    return out;
  }
  rx /= rLen;
  ry /= rLen;
  rz /= rLen;

  // camUp = cross(right, fwd)
  const cux = ry * fz - rz * fy;
  const cuy = rz * fx - rx * fz;
  const cuz = rx * fy - ry * fx;

  const dx = worldPos[0] - camPos[0];
  const dy = worldPos[1] - camPos[1];
  const dz = worldPos[2] - camPos[2];

  const depth = dx * fx + dy * fy + dz * fz;
  if (depth <= 1e-4) {
    out.ndcX = 0;
    out.ndcY = 0;
    out.depth = depth;
    out.visible = false;
    return out;
  }

  const cx = dx * rx + dy * ry + dz * rz;
  const cy = dx * cux + dy * cuy + dz * cuz;
  const tanHalfFov = Math.tan(degToRad(fovDeg) * 0.5);
  const ndcX = cx / (depth * tanHalfFov * aspect);
  const ndcY = cy / (depth * tanHalfFov);

  out.ndcX = ndcX;
  out.ndcY = ndcY;
  out.depth = depth;
  out.visible = ndcX >= -1 && ndcX <= 1 && ndcY >= -1 && ndcY <= 1;
  return out;
}

const SCRATCH_NDC: MutableNdcProjectionResult = {
  ndcX: 0,
  ndcY: 0,
  depth: 0,
  visible: false,
};

/**
 * Projects a world-space point into viewport-normalized screen coordinates [0, 1] x [0, 1]
 * (top-left origin for HUD CSS positioning). Pass `out` to avoid allocations in hot paths.
 */
export function projectWorldToScreenNorm(
  worldPos: Vec3,
  camPos: Vec3,
  camTarget: Vec3,
  fovDeg: number,
  aspect: number,
  out?: MutableScreenProjectionResult,
): ScreenProjectionResult {
  projectWorldToNdcInto(worldPos, camPos, camTarget, fovDeg, aspect, SCRATCH_NDC);
  const x = 0.5 + 0.5 * SCRATCH_NDC.ndcX;
  const y = 0.5 - 0.5 * SCRATCH_NDC.ndcY;
  const visible = SCRATCH_NDC.visible;
  if (out) {
    out.x = x;
    out.y = y;
    out.visible = visible;
    return out;
  }
  return { x, y, visible };
}

/**
 * Pure deterministic Dark Souls III third-person camera solver.
 *
 * Orbit convention (right-handed Y-up):
 * - Player facing angle `theta`: forwardXZ = (sin(theta), 0, cos(theta)); facing -Z is `pi`.
 * - Camera orbit azimuth `yawRad`: camera offset from pivot is
 *   `L * (sin(yaw)*cos(pitch), sin(pitch), cos(yaw)*cos(pitch))`.
 * - Positive `pitchRad` raises the camera above the pivot (looking downward).
 * - Negative `pitchRad` lowers the camera below the pivot (looking upward).
 * - Camera horizontal forward is `(-sin(yaw), 0, -cos(yaw))`, azimuth `yaw + pi`.
 */
export class SoulsCameraSolver {
  readonly config: SoulsCameraConfig;

  private _yawRad = 0;
  private _pitchRad = 0;
  private _fovDeg = 0;
  private _pivotHeight = 0;
  private _idealArmLength = 0;
  private _armLength = 0;
  private _arenaArmLimit = Infinity;
  private _occluded = false;

  // Critically-damped pivot state
  private _pivotX = 0;
  private _pivotY = 0;
  private _pivotZ = 0;
  private _pivotVelX = 0;
  private _pivotVelY = 0;
  private _pivotVelZ = 0;

  // Manual override timer for soft auto-follow & wall recovery
  private _manualOverrideTimer = 0;

  // Classic no-target recenter state
  private _recentering = false;
  private _recenterElapsedSec = 0;
  private _recenterStartYaw = 0;
  private _recenterTargetYaw = 0;
  private _recenterStartPitch = 0;
  private _recenterTargetPitch = 0;

  // Lock-on smooth focus transition state
  private _wasLocked = false;
  private _lastLockFocusKey: string | null = null;
  private _lastLockTargetX = 0;
  private _lastLockTargetY = 0;
  private _lastLockTargetZ = 0;
  private _lockOffsetX = 0;
  private _lockOffsetY = 0;
  private _lockOffsetZ = 0;

  // Damped trauma shake state
  private _trauma = 0;
  private _traumaClockSec = 0;

  // Preallocated scratch buffers & output object (zero per-tick allocations)
  private readonly _rayOrigin: [number, number, number] = [0, 0, 0];
  private readonly _rayDir: [number, number, number] = [0, 0, 1];
  private readonly _pos: [number, number, number] = [0, 0, 0];
  private readonly _target: [number, number, number] = [0, 0, 0];
  private readonly _lookTarget: [number, number, number] = [0, 0, 0];
  private readonly _pivot: [number, number, number] = [0, 0, 0];
  private readonly _forwardXZ: [number, number, number] = [0, 0, -1];
  private readonly _rightXZ: [number, number, number] = [1, 0, 0];
  private readonly _output: {
    pos: Vec3;
    target: Vec3;
    pivot: Vec3;
    forwardXZ: Vec3;
    rightXZ: Vec3;
    yawRad: number;
    pitchRad: number;
    fovDeg: number;
    armLength: number;
    idealArmLength: number;
    occluded: boolean;
    recentering: boolean;
    playerOpacity: number;
    trauma: number;
  };

  constructor(
    config: Partial<SoulsCameraConfig> = {},
    initialPlayerPos: Vec3 = [0, 0, 0],
    initialPlayerYawRad = Math.PI,
  ) {
    this.config = Object.freeze({ ...SOULS_CAMERA_DEFAULTS, ...config });
    this._yawRad = wrapAngleRad(initialPlayerYawRad + Math.PI);
    this._pitchRad = degToRad(this.config.recenterTargetPitchDeg);
    this._fovDeg = this.config.fovFreeDeg;
    this._pivotHeight = this.config.pivotHeightFree;
    this._idealArmLength = this.config.armLengthFree;
    this._armLength = this.config.armLengthFree;

    this._output = {
      pos: this._pos,
      target: this._target,
      pivot: this._pivot,
      forwardXZ: this._forwardXZ,
      rightXZ: this._rightXZ,
      yawRad: this._yawRad,
      pitchRad: this._pitchRad,
      fovDeg: this._fovDeg,
      armLength: this._armLength,
      idealArmLength: this._idealArmLength,
      occluded: false,
      recentering: false,
      playerOpacity: 1.0,
      trauma: 0,
    };

    this.snapBehindPlayer(initialPlayerPos, initialPlayerYawRad);
  }

  /** Immediately snaps pivot and camera behind the player with zero velocity or damping lag. */
  snapBehindPlayer(
    playerPos: Vec3,
    playerYawRad: number,
    pitchDeg = this.config.recenterTargetPitchDeg,
  ): CameraSolveOutput {
    this._yawRad = wrapAngleRad(playerYawRad + Math.PI);
    this._pitchRad = clamp(
      degToRad(pitchDeg),
      degToRad(this.config.pitchMinFreeDeg),
      degToRad(this.config.pitchMaxFreeDeg),
    );
    this._fovDeg = this.config.fovFreeDeg;
    this._pivotHeight = this.config.pivotHeightFree;
    this._idealArmLength = this.config.armLengthFree;
    this._armLength = this.config.armLengthFree;
    this._occluded = false;

    this._pivotX = playerPos[0];
    this._pivotY = playerPos[1] + this._pivotHeight;
    this._pivotZ = playerPos[2];
    this._pivotVelX = 0;
    this._pivotVelY = 0;
    this._pivotVelZ = 0;

    this._manualOverrideTimer = 0;
    this._recentering = false;
    this._recenterElapsedSec = 0;
    this._wasLocked = false;
    this._lastLockFocusKey = null;
    this._lockOffsetX = 0;
    this._lockOffsetY = 0;
    this._lockOffsetZ = 0;
    this._trauma = 0;

    this._clampCurrentArmToArenaBounds();
    this._target[0] = this._pivotX;
    this._target[1] = this._pivotY;
    this._target[2] = this._pivotZ;
    this._writePoseOutput();
    return this._output;
  }

  /** Sets orbit angles directly (clamped to free-camera pitch limits). */
  setOrbitAngles(yawRad: number, pitchRad: number): void {
    this._yawRad = wrapAngleRad(yawRad);
    this._pitchRad = clamp(
      pitchRad,
      degToRad(this.config.pitchMinFreeDeg),
      degToRad(this.config.pitchMaxFreeDeg),
    );
    this._recentering = false;
    this._clampCurrentArmToArenaBounds();
    this._target[0] = this._pivotX;
    this._target[1] = this._pivotY;
    this._target[2] = this._pivotZ;
    this._writePoseOutput();
  }

  /** Starts the classic 0.24s ease-out cubic recenter behind the player's facing direction. */
  triggerRecenter(playerYawRad: number): void {
    this._recentering = true;
    this._recenterElapsedSec = 0;
    this._recenterStartYaw = this._yawRad;
    this._recenterTargetYaw = wrapAngleRad(playerYawRad + Math.PI);
    this._recenterStartPitch = this._pitchRad;
    this._recenterTargetPitch = clamp(
      degToRad(this.config.recenterTargetPitchDeg),
      degToRad(this.config.pitchMinFreeDeg),
      degToRad(this.config.pitchMaxFreeDeg),
    );
    this._output.recentering = true;
  }

  /** Cancels any active recenter transition immediately. */
  cancelRecenter(): void {
    this._recentering = false;
    this._output.recentering = false;
  }

  /** Adds clamped trauma in [0, 1] for subtle damped impact / guard-break camera shake. */
  addTrauma(amount: number): void {
    if (amount <= 0) return;
    this._trauma = clamp(this._trauma + amount, 0, 1);
    this._output.trauma = this._trauma;
  }

  /** Notifies the solver of a lock-on target/socket switch so focus blends smoothly (0.08s half-life). */
  notifyLockSwitch(prevTargetPos: Vec3, nextTargetPos: Vec3): void {
    const prevFocusX = prevTargetPos[0] + this._lockOffsetX;
    const prevFocusY = prevTargetPos[1] + this._lockOffsetY;
    const prevFocusZ = prevTargetPos[2] + this._lockOffsetZ;
    this._lockOffsetX = prevFocusX - nextTargetPos[0];
    this._lockOffsetY = prevFocusY - nextTargetPos[1];
    this._lockOffsetZ = prevFocusZ - nextTargetPos[2];
  }

  get state(): CameraSolveOutput {
    return this._output;
  }

  get manualOverrideTimer(): number {
    return this._manualOverrideTimer;
  }

  /** Advances the camera solver without allocating pose data. */
  step(input: SoulsCameraStepInput): CameraSolveOutput {
    const dt = input.dt > 0 ? input.dt : 0;
    const lockPos = input.lockTargetPos;
    const locked = lockPos != null;
    const sprinting = Boolean(input.sprinting);
    const mouseDx = input.mouseDeltaX ?? 0;
    const mouseDy = input.mouseDeltaY ?? 0;
    const stickYaw = input.stickYawRateRadPerSec ?? 0;
    const stickPitch = input.stickPitchRateRadPerSec ?? 0;
    const manualLook = mouseDx !== 0 || mouseDy !== 0 || Math.abs(stickYaw) > 1e-4 || Math.abs(stickPitch) > 1e-4;

    this._stepFraming(dt, locked, sprinting);
    this._stepPivotCritDamped(input, locked, sprinting);
    if (lockPos != null) {
      this._stepLockedOrbit(lockPos, input.lockFocusKey ?? null, dt);
    } else {
      this._stepFreeOrbit(input, dt, manualLook, mouseDx, mouseDy, stickYaw, stickPitch);
      this._lookTarget[0] = this._pivotX;
      this._lookTarget[1] = this._pivotY;
      this._lookTarget[2] = this._pivotZ;
    }

    const lookX = this._lookTarget[0];
    const lookY = this._lookTarget[1];
    const lookZ = this._lookTarget[2];
    this._stepSpringArm(input, dt, locked);
    this._stepTrauma(dt);
    this._target[0] = lookX;
    this._target[1] = lookY;
    this._target[2] = lookZ;
    this._writePoseOutput();
    return this._output;
  }

  private _stepFraming(dt: number, locked: boolean, sprinting: boolean): void {
    const cfg = this.config;
    // 1. Update scalar framing targets (pivot height, ideal arm length, FOV).
    const targetPivotHeight = locked
      ? cfg.pivotHeightLocked
      : sprinting
        ? cfg.pivotHeightSprint
        : cfg.pivotHeightFree;
    const targetArmLength = locked
      ? cfg.armLengthLocked
      : sprinting
        ? cfg.armLengthSprint
        : cfg.armLengthFree;
    const targetFov = locked
      ? cfg.fovLockedDeg
      : sprinting
        ? cfg.fovSprintDeg
        : cfg.fovFreeDeg;

    const pivotHAlpha = expHalfLifeAlpha(dt, cfg.pivotHeightHalfLifeSec);
    this._pivotHeight += (targetPivotHeight - this._pivotHeight) * pivotHAlpha;

    const armTargetAlpha = expHalfLifeAlpha(dt, cfg.armTargetHalfLifeSec);
    this._idealArmLength += (targetArmLength - this._idealArmLength) * armTargetAlpha;

    const fovAlpha = expHalfLifeAlpha(dt, cfg.fovHalfLifeSec);
    this._fovDeg += (targetFov - this._fovDeg) * fovAlpha;
  }

  private _stepLockedOrbit(lockPos: Vec3, focusKey: string | null, dt: number): void {
    const cfg = this.config;
    this._recentering = false;
    if (!this._wasLocked) {
      this._lockOffsetX = 0;
      this._lockOffsetY = 0;
      this._lockOffsetZ = 0;
    } else if (
      focusKey !== null &&
      this._lastLockFocusKey !== null &&
      focusKey !== this._lastLockFocusKey
    ) {
      const prevFocusX = this._lastLockTargetX + this._lockOffsetX;
      const prevFocusY = this._lastLockTargetY + this._lockOffsetY;
      const prevFocusZ = this._lastLockTargetZ + this._lockOffsetZ;
      this._lockOffsetX = prevFocusX - lockPos[0];
      this._lockOffsetY = prevFocusY - lockPos[1];
      this._lockOffsetZ = prevFocusZ - lockPos[2];
    }

    const blendDecay = Math.exp(
      dt > 0 && cfg.lockFocusBlendHalfLifeSec > 0
        ? (-Math.LN2 * dt) / cfg.lockFocusBlendHalfLifeSec
        : 0,
    );
    this._lockOffsetX *= blendDecay;
    this._lockOffsetY *= blendDecay;
    this._lockOffsetZ *= blendDecay;

    const focusX = lockPos[0] + this._lockOffsetX;
    const focusY = lockPos[1] + this._lockOffsetY;
    const focusZ = lockPos[2] + this._lockOffsetZ;

    this._lastLockTargetX = lockPos[0];
    this._lastLockTargetY = lockPos[1];
    this._lastLockTargetZ = lockPos[2];
    this._lastLockFocusKey = focusKey;
    this._wasLocked = true;

    const vx = focusX - this._pivotX;
    const vz = focusZ - this._pivotZ;
    const distXZ = Math.sqrt(vx * vx + vz * vz);
    this._stepLockedYaw(vx, vz, distXZ, dt);

    // Dynamic pitch lift: +6 deg + 10 deg * (1 - clamp((d - 2) / 6, 0, 1))
    const rawPitch = Math.atan2(this._pivotY - focusY, Math.max(distXZ, 1.2));
    const closeFactor =
      1 - clamp((distXZ - cfg.lockPitchCloseDistStartM) / cfg.lockPitchCloseDistSpanM, 0, 1);
    const liftRad = degToRad(
      cfg.lockPitchBaseLiftDeg + cfg.lockPitchCloseLiftMaxDeg * closeFactor,
    );
    const desiredPitch = clamp(
      rawPitch + liftRad,
      degToRad(cfg.pitchMinLockedDeg),
      degToRad(cfg.pitchMaxLockedDeg),
    );
    const pitchAlpha = expHalfLifeAlpha(dt, cfg.lockPitchHalfLifeSec);
    this._pitchRad += (desiredPitch - this._pitchRad) * pitchAlpha;

    // Adaptive look-at interpolation.
    const lookT = clamp(0.38 + 0.03 * distXZ, 0.42, 0.72);
    const baseLookY = this._pivotY + cfg.lockLookAtPivotYOffset;
    this._lookTarget[0] = this._pivotX + (focusX - this._pivotX) * lookT;
    this._lookTarget[1] = baseLookY + (focusY - baseLookY) * lookT;
    this._lookTarget[2] = this._pivotZ + (focusZ - this._pivotZ) * lookT;
  }

  private _stepLockedYaw(vx: number, vz: number, distXZ: number, dt: number): void {
    const cfg = this.config;
    // Horizontal tracking with close-range anti-spin smoothstep damping.
    const closeWeight = smoothstep(cfg.lockCloseDampEndM, cfg.lockCloseDampStartM, distXZ);
    if (distXZ > EPS && closeWeight > 0 && dt > 0) {
      const desiredYaw = Math.atan2(-vx, -vz);
      // Both headings are already wrapped, so the shortest arc crosses at most one seam.
      let yawErr = desiredYaw - this._yawRad;
      if (yawErr > Math.PI) yawErr -= TWO_PI;
      else if (yawErr <= -Math.PI) yawErr += TWO_PI;
      const yawAlpha = expHalfLifeAlpha(dt, cfg.lockYawHalfLifeSec);
      const maxStep = cfg.lockYawMaxRateRadPerSec * dt * closeWeight;
      const stepYaw = clamp(yawErr * yawAlpha * closeWeight, -maxStep, maxStep);
      this._yawRad += stepYaw;
      if (this._yawRad > Math.PI) this._yawRad -= TWO_PI;
      else if (this._yawRad <= -Math.PI) this._yawRad += TWO_PI;
    }
  }

  private _stepFreeOrbit(
    input: SoulsCameraStepInput,
    dt: number,
    manualLook: boolean,
    mouseDx: number,
    mouseDy: number,
    stickYaw: number,
    stickPitch: number,
  ): void {
    const cfg = this.config;
    this._wasLocked = false;
    this._lastLockFocusKey = null;
    this._lockOffsetX = 0;
    this._lockOffsetY = 0;
    this._lockOffsetZ = 0;

    if (manualLook) {
      this._recentering = false;
      this._manualOverrideTimer = cfg.manualOverrideCooldownSec;
      const sensScale = cfg.mouseSensitivityScale;
      this._yawRad = wrapAngleRad(this._yawRad - mouseDx * cfg.mouseSensYaw * sensScale + stickYaw * dt);
      const pitchSign = cfg.invertY ? -1 : 1;
      this._pitchRad = clamp(
        this._pitchRad + pitchSign * (mouseDy * cfg.mouseSensPitch * sensScale + stickPitch * dt),
        degToRad(cfg.pitchMinFreeDeg),
        degToRad(cfg.pitchMaxFreeDeg),
      );
      return;
    }

    this._manualOverrideTimer = Math.max(0, this._manualOverrideTimer - dt);
    if (this._recentering) {
      this._stepRecenter(dt);
    } else if (this._manualOverrideTimer <= 0 && input.playerVelXZ && dt > 0) {
      this._stepAutoFollow(input.playerVelXZ, dt);
    }
  }

  private _stepRecenter(dt: number): void {
    const cfg = this.config;
    this._recenterElapsedSec += dt;
    const dur = cfg.recenterDurationSec;
    const u = dur > EPS ? clamp(this._recenterElapsedSec / dur, 0, 1) : 1;
    const inv = 1 - u;
    const ease = 1 - inv * inv * inv; // Ease-out cubic
    const yawDiff = wrapAngleRad(this._recenterTargetYaw - this._recenterStartYaw);
    this._yawRad = wrapAngleRad(this._recenterStartYaw + yawDiff * ease);
    this._pitchRad =
      this._recenterStartPitch +
      (this._recenterTargetPitch - this._recenterStartPitch) * ease;
    if (u >= 1) {
      this._recentering = false;
      this._yawRad = this._recenterTargetYaw;
      this._pitchRad = this._recenterTargetPitch;
    }
  }

  private _stepAutoFollow(velocity: NonNullable<SoulsCameraStepInput['playerVelXZ']>, dt: number): void {
    const cfg = this.config;
    // Soft auto-follow while running sideways/diagonally without mouse input.
    const vx = velocity[0];
    const vz = velocity[1];
    const speedXZ = Math.sqrt(vx * vx + vz * vz);
    if (speedXZ > cfg.autoFollowMinSpeedMps) {
      const moveYaw = Math.atan2(vx, vz);
      const camForwardYaw = wrapAngleRad(this._yawRad + Math.PI);
      const delta = wrapAngleRad(moveYaw - camForwardYaw);
      const cosDelta = Math.cos(delta);
      const sinDelta = Math.sin(delta);
      if (
        cosDelta > cfg.autoFollowBackCosGate &&
        Math.abs(sinDelta) > cfg.autoFollowSinDeadzone
      ) {
        const speedFactor = clamp(speedXZ / cfg.autoFollowRefJogSpeedMps, 0, 1);
        const yawRate = cfg.autoFollowGainRadPerSec * sinDelta * speedFactor;
        this._yawRad = wrapAngleRad(this._yawRad + yawRate * dt);
      }
    }
  }

  private _stepSpringArm(input: SoulsCameraStepInput, dt: number, locked: boolean): void {
    const cfg = this.config;
    // 4. 9-ray spring-arm collision, arena limits, and soft wall-recovery yaw nudge.
    const desiredArm = this._idealArmLength;
    let safeArm = desiredArm;
    let hitAny = false;
    let boundsClamped = false;
    let leftHitDist = desiredArm;
    let rightHitDist = desiredArm;
    const sinYaw = Math.sin(this._yawRad);
    const cosYaw = Math.cos(this._yawRad);
    const sinPitch = Math.sin(this._pitchRad);
    const cosPitch = Math.cos(this._pitchRad);
    // Unit arm direction from pivot to ideal camera position.
    const dirX = sinYaw * cosPitch;
    const dirY = sinPitch;
    const dirZ = cosYaw * cosPitch;

    this._rayDir[0] = dirX;
    this._rayDir[1] = dirY;
    this._rayDir[2] = dirZ;

    if (input.raycastEnv) {
      // Orthonormal whisker axes perpendicular to the arm direction.
      const rX = cosYaw;
      const rZ = -sinYaw;
      // camUp = cross(armDir, camRight)
      const uX = -sinYaw * sinPitch;
      const uY = cosPitch;
      const uZ = -cosYaw * sinPitch;

      const w = cfg.whiskerOffsetM;
      let minHit = desiredArm;

      for (let i = 0; i < WHISKER_OFFSETS.length; i += 2) {
        const side = WHISKER_OFFSETS[i];
        const up = WHISKER_OFFSETS[i + 1];
        this._rayOrigin[0] = this._pivotX + (side * rX + up * uX) * w;
        this._rayOrigin[1] = this._pivotY + up * uY * w;
        this._rayOrigin[2] = this._pivotZ + (side * rZ + up * uZ) * w;
        const hit = input.raycastEnv(this._rayOrigin, this._rayDir, desiredArm);
        if (hit === null || !Number.isFinite(hit) || hit < 0 || hit > desiredArm) continue;
        hitAny = true;
        minHit = Math.min(minHit, hit);
        if (side < 0) leftHitDist = Math.min(leftHitDist, hit);
        if (side > 0) rightHitDist = Math.min(rightHitDist, hit);
      }

      if (hitAny) {
        safeArm = Math.max(cfg.minArmLengthM, minHit - cfg.safetyMarginM);
      }
    }

    if (cfg.arenaBounds) {
      this._updateArenaArmLimit(cfg.arenaBounds);
      if (this._arenaArmLimit < safeArm) {
        // The bounds take precedence even if the pivot is closer than the minimum arm length.
        safeArm = this._arenaArmLimit;
        boundsClamped = true;
      }
    }

    // Asymmetric spring-arm: instant pull-in on occlusion, damped ease-out when clear.
    if (safeArm < this._armLength) {
      this._armLength = safeArm;
    } else if (safeArm > this._armLength) {
      const easeOutAlpha = expHalfLifeAlpha(dt, cfg.armEaseOutHalfLifeSec);
      this._armLength += (safeArm - this._armLength) * easeOutAlpha;
      if (safeArm - this._armLength < 1e-4) {
        this._armLength = safeArm;
      }
    }
    this._occluded = (hitAny || boundsClamped) && safeArm < desiredArm - 1e-4;

    this._recoverFromWall(input, dt, locked, leftHitDist, rightHitDist, desiredArm);
  }

  private _recoverFromWall(
    input: SoulsCameraStepInput,
    dt: number,
    locked: boolean,
    leftHitDist: number,
    rightHitDist: number,
    desiredArm: number,
  ): void {
    const cfg = this.config;
    // Soft auto wall-recovery yaw nudge when occluded in free mode while moving.
    if (
      this._occluded &&
      !locked &&
      !this._recentering &&
      this._manualOverrideTimer <= 0 &&
      input.playerVelXZ &&
      dt > 0
    ) {
      const speedXZ = Math.sqrt(input.playerVelXZ[0] ** 2 + input.playerVelXZ[1] ** 2);
      if (speedXZ >= cfg.wallRecoveryMinSpeedMps) {
        const diff = leftHitDist - rightHitDist;
        if (Math.abs(diff) > 1e-4) {
          // Wall closer on right (rightHitDist < leftHitDist) => diff > 0 => orbit left (-yaw).
          // Wall closer on left (leftHitDist < rightHitDist) => diff < 0 => orbit right (+yaw).
          const wallBias = clamp(diff / Math.max(desiredArm, EPS), -1, 1);
          const nudgeRate = -wallBias * cfg.wallRecoveryMaxYawRateRadPerSec;
          const nudgedYaw = wrapAngleRad(this._yawRad + nudgeRate * dt);
          if (nudgedYaw !== this._yawRad) {
            this._yawRad = nudgedYaw;
            this._clampCurrentArmToArenaBounds();
          }
        }
      }
    }
  }

  private _stepTrauma(dt: number): void {
    const cfg = this.config;
    // 5. Trauma shake decay (deterministic incommensurate oscillators).
    this._traumaClockSec += dt;
    if (this._trauma > 0 && dt > 0) {
      const decayRate = cfg.traumaDecayTimeSec > EPS ? 1 / cfg.traumaDecayTimeSec : 1e6;
      this._trauma = Math.max(0, this._trauma - dt * decayRate);
    }
  }

  private _updateArenaArmLimit(bounds: ArenaCameraBounds): void {
    const dirX = this._rayDir[0], dirY = this._rayDir[1], dirZ = this._rayDir[2];
    const px = this._pivotX, py = this._pivotY, pz = this._pivotZ;
    let tMax = Infinity;
    if (dirX > EPS) {
      tMax = Math.min(tMax, (bounds.maxX - px) / dirX);
    } else if (dirX < -EPS) {
      tMax = Math.min(tMax, (bounds.minX - px) / dirX);
    }
    if (dirY > EPS) {
      tMax = Math.min(tMax, (bounds.maxY - py) / dirY);
    } else if (dirY < -EPS) {
      tMax = Math.min(tMax, (bounds.minY - py) / dirY);
    }
    if (dirZ > EPS) {
      tMax = Math.min(tMax, (bounds.maxZ - pz) / dirZ);
    } else if (dirZ < -EPS) {
      tMax = Math.min(tMax, (bounds.minZ - pz) / dirZ);
    }
    this._arenaArmLimit = tMax > 0 ? tMax : 0;
  }

  private _clampCurrentArmToArenaBounds(): void {
    const bounds = this.config.arenaBounds;
    if (!bounds) return;

    const cosPitch = Math.cos(this._pitchRad);
    this._rayDir[0] = Math.sin(this._yawRad) * cosPitch;
    this._rayDir[1] = Math.sin(this._pitchRad);
    this._rayDir[2] = Math.cos(this._yawRad) * cosPitch;
    this._updateArenaArmLimit(bounds);
    const boundsArm = this._arenaArmLimit;
    if (boundsArm < this._armLength) {
      this._armLength = boundsArm;
      this._occluded ||= boundsArm < this._idealArmLength - 1e-4;
    }
  }

  private _stepPivotCritDamped(input: SoulsCameraStepInput, locked: boolean, sprinting: boolean): void {
    const dt = input.dt;
    if (!(dt > 0)) return;
    const cfg = this.config;
    const targetX = input.playerPos[0];
    const targetY = input.playerPos[1] + this._pivotHeight;
    const targetZ = input.playerPos[2];
    const halfLifeXZ = locked ? cfg.pivotFollowHalfLifeLocked
      : sprinting ? cfg.pivotFollowHalfLifeSprint : cfg.pivotFollowHalfLifeXZFree;
    const halfLifeY = locked ? cfg.pivotFollowHalfLifeLocked
      : sprinting ? cfg.pivotFollowHalfLifeSprint : cfg.pivotFollowHalfLifeYFree;

    if (halfLifeXZ <= EPS) {
      this._pivotX = targetX;
      this._pivotZ = targetZ;
      this._pivotVelX = 0;
      this._pivotVelZ = 0;
    } else {
      const wXZ = CRIT_DAMP_HALF_LIFE_K / halfLifeXZ;
      const eXZ = Math.exp(-wXZ * dt);

      const dx = this._pivotX - targetX;
      const bx = this._pivotVelX + wXZ * dx;
      this._pivotX = targetX + (dx + bx * dt) * eXZ;
      this._pivotVelX = (this._pivotVelX - wXZ * bx * dt) * eXZ;

      const dz = this._pivotZ - targetZ;
      const bz = this._pivotVelZ + wXZ * dz;
      this._pivotZ = targetZ + (dz + bz * dt) * eXZ;
      this._pivotVelZ = (this._pivotVelZ - wXZ * bz * dt) * eXZ;
    }

    if (halfLifeY <= EPS) {
      this._pivotY = targetY;
      this._pivotVelY = 0;
    } else {
      const wY = CRIT_DAMP_HALF_LIFE_K / halfLifeY;
      const eY = Math.exp(-wY * dt);
      const dy = this._pivotY - targetY;
      const by = this._pivotVelY + wY * dy;
      this._pivotY = targetY + (dy + by * dt) * eY;
      this._pivotVelY = (this._pivotVelY - wY * by * dt) * eY;
    }
  }

  private _writePoseOutput(): void {
    const sinYaw = Math.sin(this._yawRad);
    const cosYaw = Math.cos(this._yawRad);
    const sinPitch = Math.sin(this._pitchRad);
    const cosPitch = Math.cos(this._pitchRad);

    const dirX = sinYaw * cosPitch;
    const dirY = sinPitch;
    const dirZ = cosYaw * cosPitch;
    const arm = this._armLength;
    let camX = this._pivotX + arm * dirX;
    let camY = this._pivotY + arm * dirY;
    let camZ = this._pivotZ + arm * dirZ;

    let tgtX = this._target[0];
    let tgtY = this._target[1];
    let tgtZ = this._target[2];

    // Apply deterministic damped trauma shake in camera right/up plane.
    if (this._trauma > 0) {
      const sq = this._trauma * this._trauma;
      const t = this._traumaClockSec;
      const sx = Math.sin(t * 53.0 + 0.7) * 0.65 + Math.cos(t * 89.0 + 1.9) * 0.35;
      const sy = Math.cos(t * 61.0 + 1.1) * 0.65 + Math.sin(t * 97.0 + 2.3) * 0.35;

      const rX = cosYaw;
      const rZ = -sinYaw;
      const uX = -sinYaw * sinPitch;
      const uY = cosPitch;
      const uZ = -cosYaw * sinPitch;

      const posAmp = sq * this.config.traumaMaxPosOffsetM;
      camX += (rX * sx + uX * sy) * posAmp;
      camY += uY * sy * posAmp;
      camZ += (rZ * sx + uZ * sy) * posAmp;

      const tgtAmp = sq * this.config.traumaMaxTargetOffsetM;
      tgtX += (rX * sx + uX * sy) * tgtAmp;
      tgtY += uY * sy * tgtAmp;
      tgtZ += (rZ * sx + uZ * sy) * tgtAmp;
    }

    const bounds = this.config.arenaBounds;
    let boundsHardClamped = false;
    if (bounds) {
      const clampedX = clamp(camX, bounds.minX, bounds.maxX);
      const clampedY = clamp(camY, bounds.minY, bounds.maxY);
      const clampedZ = clamp(camZ, bounds.minZ, bounds.maxZ);
      boundsHardClamped = clampedX !== camX || clampedY !== camY || clampedZ !== camZ;
      camX = clampedX;
      camY = clampedY;
      camZ = clampedZ;
    }

    const lookDirX = tgtX - camX;
    const lookDirY = tgtY - camY;
    const lookDirZ = tgtZ - camZ;
    if (
      lookDirX * lookDirX + lookDirY * lookDirY + lookDirZ * lookDirZ < 1e-6 ||
      (boundsHardClamped && -(lookDirX * dirX + lookDirY * dirY + lookDirZ * dirZ) <= 1e-3)
    ) {
      // Keep a valid inward look direction when the arm collapses or the pivot overhangs a wall.
      tgtX = camX - dirX;
      tgtY = camY - dirY;
      tgtZ = camZ - dirZ;
    }

    this._pos[0] = camX;
    this._pos[1] = camY;
    this._pos[2] = camZ;

    this._target[0] = tgtX;
    this._target[1] = tgtY;
    this._target[2] = tgtZ;

    this._pivot[0] = this._pivotX;
    this._pivot[1] = this._pivotY;
    this._pivot[2] = this._pivotZ;

    this._forwardXZ[0] = -sinYaw;
    this._forwardXZ[1] = 0;
    this._forwardXZ[2] = -cosYaw;

    this._rightXZ[0] = cosYaw;
    this._rightXZ[1] = 0;
    this._rightXZ[2] = -sinYaw;

    this._output.yawRad = this._yawRad;
    this._output.pitchRad = this._pitchRad;
    this._output.fovDeg = this._fovDeg;
    this._output.armLength = this._armLength;
    this._output.idealArmLength = this._idealArmLength;
    this._output.occluded = this._occluded;
    this._output.recentering = this._recentering;
    const cfg = this.config;
    const fadeSpan = cfg.fadeStartDistM - cfg.fadeMinDistM;
    const fadeT = fadeSpan > EPS ? clamp((arm - cfg.fadeMinDistM) / fadeSpan, 0, 1) : 1;
    this._output.playerOpacity = cfg.fadeMinOpacity + fadeT * (1.0 - cfg.fadeMinOpacity);
    this._output.trauma = this._trauma;
  }
}
