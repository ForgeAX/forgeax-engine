import { err, ok, type Result } from '@forgeax/engine-types';
import type { PhysicsQuaternion, PhysicsVector } from './derived-physics.js';

/**
 * Motor on a hinge (radians, N·m) or a slider (metres, N). `position` is a spring toward
 * `target`; `velocity` holds `target` per second with `damping` as its gain.
 */
export interface JointDrive {
  readonly mode: 'position' | 'velocity';
  readonly target: number;
  readonly stiffness: number;
  readonly damping: number;
  /** Largest force or torque the motor may apply. Omit for no limit. */
  readonly maxForce?: number;
}

/** Ordinary body constraints; no derived geometry publication dependency. */
export type ManagedJointInput = {
  readonly bodyA: number;
  readonly bodyB: number;
  readonly anchorA: PhysicsVector;
  readonly anchorB: PhysicsVector;
  readonly contactsEnabled?: boolean;
} & (
  | {
      readonly kind: 'hinge';
      readonly axisA: PhysicsVector;
      readonly axisB: PhysicsVector;
      readonly limits: readonly [number, number];
      readonly drive?: JointDrive;
    }
  | {
      readonly kind: 'fixed';
      readonly frameA: PhysicsQuaternion;
      readonly frameB: PhysicsQuaternion;
    }
  | {
      /** Translation along one axis, given in each body's local frame. */
      readonly kind: 'slider';
      readonly axis: PhysicsVector;
      /** Travel range in metres. Omit for unlimited travel. */
      readonly limits?: readonly [number, number];
      readonly drive?: JointDrive;
    }
  /** Anchors coincide; rotation is free. */
  | { readonly kind: 'ball' }
  /** Anchors stay within `maxLength` of each other, like a rope. */
  | { readonly kind: 'distance'; readonly maxLength: number }
  | {
      readonly kind: 'spring';
      readonly restLength: number;
      readonly stiffness: number;
      readonly damping: number;
    }
);

export interface ManagedJointBinding {
  /** Idempotent lease release; no native handle escapes the backend. */
  dispose(): void;
  /** Retarget or remove the motor of the hinge or slider at `index` without rebuilding it. */
  setDrive?(index: number, drive: JointDrive | undefined): Result<void, ManagedPhysicsFailure>;
}

export interface BodyMotion {
  readonly position: PhysicsVector;
  readonly rotation: PhysicsQuaternion;
  readonly linearVelocity: PhysicsVector;
  readonly angularVelocity: PhysicsVector;
  readonly sleeping: boolean;
}

interface ManagedPhysicsDetails {
  'managed-joint-invalid': { readonly index: number; readonly reason: string };
  'managed-body-missing': { readonly entity: number };
  'managed-physics-unavailable': { readonly reason: string };
  'managed-physics-failed': {
    readonly reason: string;
    readonly recovery: 'old-state-retained' | 'rebuild-required';
  };
}
export type ManagedPhysicsErrorCode = keyof ManagedPhysicsDetails;
export type ManagedPhysicsFailure = {
  [Code in ManagedPhysicsErrorCode]: ManagedPhysicsError<Code>;
}[ManagedPhysicsErrorCode];

export class ManagedPhysicsError<
  Code extends ManagedPhysicsErrorCode = ManagedPhysicsErrorCode,
> extends Error {
  static nativeFailure(cause: unknown) {
    return err(
      new ManagedPhysicsError('managed-physics-failed', {
        reason: String(cause),
        recovery: 'rebuild-required',
      }),
    );
  }
  static invalidMotion(reason: string) {
    return err(new ManagedPhysicsError('managed-joint-invalid', { index: -1, reason }));
  }

  override readonly name = 'ManagedPhysicsError';
  readonly expected = 'live ordinary physics bodies and bounded finite joint or motion input';
  readonly hint = 'inspect detail; repair the rig input or rebuild the PhysicsWorld when required';
  constructor(
    readonly code: Code,
    readonly detail: ManagedPhysicsDetails[Code],
  ) {
    super(`[${code}] ${'reason' in detail ? detail.reason : 'body is unavailable'}`);
  }
}

export function finitePhysicsVector(value: readonly number[], size: number): boolean {
  if (!Array.isArray(value) || value.length !== size) return false;
  for (let i = 0; i < size; i++) {
    const component = value[i];
    if (typeof component !== 'number' || !Number.isFinite(Math.fround(component))) return false;
  }
  return true;
}

const unitVector = (value: readonly number[], size: number): boolean =>
  finitePhysicsVector(value, size) && Math.abs(Math.hypot(...value) - 1) <= 1e-4;

export function unitPhysicsQuaternion(value: readonly number[]): boolean {
  return unitVector(value, 4);
}

const nonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Structural validity of a drive; shared by creation and retargeting. */
export function validJointDrive(drive: JointDrive | undefined): boolean {
  if (drive === undefined) return true;
  return (
    drive !== null &&
    typeof drive === 'object' &&
    (drive.mode === 'position' || drive.mode === 'velocity') &&
    Number.isFinite(drive.target) &&
    nonNegative(drive.stiffness) &&
    nonNegative(drive.damping) &&
    (drive.maxForce === undefined || nonNegative(drive.maxForce))
  );
}

/** Apply or remove the motor of a native Rapier hinge or slider. */
export function applyJointDrive(
  joint: {
    configureMotorPosition(target: number, stiffness: number, damping: number): void;
    configureMotorVelocity(target: number, factor: number): void;
    setMotorMaxForce?(maxForce: number): void;
  },
  drive: JointDrive | undefined,
): void {
  if (drive === undefined) {
    joint.configureMotorVelocity(0, 0);
    return;
  }
  joint.setMotorMaxForce?.(drive.maxForce ?? Number.MAX_VALUE);
  if (drive.mode === 'position')
    joint.configureMotorPosition(drive.target, drive.stiffness, drive.damping);
  else joint.configureMotorVelocity(drive.target, drive.damping);
}

function validJointShape(input: ManagedJointInput): boolean {
  switch (input.kind) {
    case 'hinge':
      return (
        unitVector(input.axisA, 3) &&
        unitVector(input.axisB, 3) &&
        finitePhysicsVector(input.limits, 2) &&
        input.limits[0] >= -Math.PI &&
        input.limits[1] <= Math.PI &&
        input.limits[0] <= input.limits[1] &&
        validJointDrive(input.drive)
      );
    case 'fixed':
      return unitPhysicsQuaternion(input.frameA) && unitPhysicsQuaternion(input.frameB);
    case 'slider':
      return (
        unitVector(input.axis, 3) &&
        (input.limits === undefined ||
          (finitePhysicsVector(input.limits, 2) && input.limits[0] <= input.limits[1])) &&
        validJointDrive(input.drive)
      );
    case 'ball':
      return true;
    case 'distance':
      return nonNegative(input.maxLength);
    case 'spring':
      return (
        nonNegative(input.restLength) && nonNegative(input.stiffness) && nonNegative(input.damping)
      );
    default:
      return false;
  }
}

export function validateManagedJoints(
  inputs: readonly ManagedJointInput[],
): Result<void, ManagedPhysicsFailure> {
  const invalid = (index: number, reason: string) =>
    err(new ManagedPhysicsError('managed-joint-invalid', { index, reason }));
  if (!Array.isArray(inputs) || inputs.length > 256)
    return invalid(-1, 'joint group must be an array of at most 256 joints');
  const pairs = new Set<string>();
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index] as ManagedJointInput;
    if (!input || typeof input !== 'object') return invalid(index, 'joint must be a JSON object');
    const pair = [input.bodyA, input.bodyB].sort((a, b) => a - b).join(':');
    const common =
      Number.isSafeInteger(input.bodyA) &&
      Number.isSafeInteger(input.bodyB) &&
      input.bodyA >= 0 &&
      input.bodyB >= 0 &&
      input.bodyA !== input.bodyB &&
      !pairs.has(pair) &&
      finitePhysicsVector(input.anchorA, 3) &&
      finitePhysicsVector(input.anchorB, 3) &&
      (input.contactsEnabled === undefined || typeof input.contactsEnabled === 'boolean');
    const shape = validJointShape(input);
    if (!common || !shape)
      return invalid(
        index,
        'distinct body pair, finite anchors, unit frames/axes, ordered limits, nonnegative lengths and gains, a valid drive and boolean contact flag required',
      );
    pairs.add(pair);
  }
  return ok(undefined);
}
