import type {
  DerivedPhysicsMotion,
  DerivedPhysicsPublication,
  DerivedShapeInput,
  JointDrive,
  ManagedJointInput,
  PhysicsVector,
} from '@forgeax/engine-physics';
import type { Collider, JointData, World as NativeWorld } from '../pkg/rapier.mjs';
import { writeBodyVelocities } from './body-motion.js';
import type {
  DerivedBodyRecord,
  DerivedBodySource,
  DerivedCandidateRecord,
  DerivedShapeRecord,
} from './derived-candidate-records.js';
import {
  type RapierRigidBody,
  type RapierWorld,
  toRapierQuat,
  toRapierVec3,
} from './physics-entity-records.js';
import type { Rapier3DModule } from './wasm-loader.js';

export function findPendingCandidate(
  pending: ReadonlySet<string>,
  candidates: ReadonlyMap<string, DerivedCandidateRecord>,
  entity: number,
): string | undefined {
  for (const id of pending) if (candidates.get(id)?.input.entity === entity) return id;
  return undefined;
}

export function inFlightPreparationCount(
  candidates: ReadonlyMap<string, DerivedCandidateRecord>,
  batch?: object,
): number {
  const preparations = new Set<object>();
  for (const record of candidates.values()) preparations.add(record.batch ?? record);
  return batch !== undefined && preparations.has(batch) ? 0 : preparations.size;
}

export function colliderOwnedByBody(
  world: NativeWorld,
  handle: number,
  bodyHandle: number,
): boolean {
  if (!world.colliders.contains(handle)) return false;
  const collider = world.getCollider(handle);
  return collider?.handle === handle && collider.parent()?.handle === bodyHandle;
}

/** Restore each logical shape's density on an automatic policy transition. */
export function restoreDerivedDensities(
  colliders: readonly Collider[],
  override: number | undefined,
  authoredDensity: number,
  shapes: readonly DerivedShapeInput[],
  candidateColliders: readonly { readonly handle: number }[],
  owners: ReadonlyMap<number, { readonly id: string }>,
): void {
  const byId = new Map(shapes.map((shape) => [shape.id, shape.density ?? 1]));
  const active = new Set(candidateColliders.map((collider) => collider.handle));
  for (const collider of colliders) {
    const own = owners.get(collider.handle);
    const candidate = active.has(collider.handle) && own ? byId.get(own.id) : undefined;
    collider.setDensity(
      candidate !== undefined ? (override ?? candidate) : own ? 0 : (override ?? authoredDensity),
    );
  }
}

interface XYZ {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** Native body state one derived admission must restore exactly on rollback. */
export interface DerivedBodyState {
  readonly bodyType: number;
  readonly enabled: boolean;
  readonly linearVelocity: XYZ;
  readonly angularVelocity: XYZ;
  readonly translation: XYZ;
  readonly rotation: XYZ & { readonly w: number };
  readonly worldCom: XYZ;
  readonly mass: number;
}

/** Everything one record's admission replaces, captured before any native change. */
export interface DerivedAdmissionUndo {
  readonly record: DerivedCandidateRecord;
  readonly body: RapierRigidBody;
  readonly bodyState: DerivedBodyState;
  readonly old: DerivedBodyRecord | undefined;
  readonly automaticAdditionalMass: number;
  readonly automaticRecordMass: number | undefined;
  readonly entityScale: PhysicsVector | undefined;
  readonly source: DerivedBodySource | undefined;
  readonly publication: DerivedPhysicsPublication | undefined;
  readonly colliders: readonly {
    readonly collider: RapierWorld;
    readonly density: number | undefined;
    readonly enabled: boolean;
  }[];
  /** A thrown consumer geometry callback may have changed ECS state. */
  geometryCommitUncertain: boolean;
}

export function captureDerivedBodyState(body: RapierRigidBody): DerivedBodyState {
  return {
    bodyType: body.bodyType(),
    enabled: body.isEnabled(),
    linearVelocity: body.linvel(),
    angularVelocity: body.angvel(),
    translation: body.translation(),
    rotation: body.rotation(),
    worldCom: body.worldCom(),
    mass: body.mass(),
  };
}

const nearXYZ = (a: XYZ, b: XYZ): boolean =>
  Math.abs(a.x - b.x) <= 1e-6 && Math.abs(a.y - b.y) <= 1e-6 && Math.abs(a.z - b.z) <= 1e-6;

/** Rollback is certified only when the native body reads back its captured state. */
export function derivedBodyStateRestored(body: RapierRigidBody, state: DerivedBodyState): boolean {
  const currentMass = body.mass();
  const r = body.rotation();
  return (
    Number.isFinite(currentMass) &&
    Math.abs(currentMass - state.mass) <= 1e-6 * Math.max(1, Math.abs(state.mass)) &&
    nearXYZ(body.worldCom(), state.worldCom) &&
    nearXYZ(body.linvel(), state.linearVelocity) &&
    nearXYZ(body.angvel(), state.angularVelocity) &&
    Math.abs(
      r.x * state.rotation.x +
        r.y * state.rotation.y +
        r.z * state.rotation.z +
        r.w * state.rotation.w,
    ) >=
      1 - 1e-6 &&
    body.bodyType() === state.bodyType &&
    body.isEnabled() === state.enabled
  );
}

/** Move the body so its center of mass lands on the authored one, then adopt velocities. */
export function applyDerivedMotion(
  body: RapierRigidBody,
  motion: DerivedPhysicsMotion,
  lockRotation: boolean,
  translationAxes = 7,
  rotationAxes = 7,
): void {
  const com = body.worldCom();
  const target = motion.centerOfMass;
  const t = body.translation();
  body.setTranslation(
    { x: t.x + target[0] - com.x, y: t.y + target[1] - com.y, z: t.z + target[2] - com.z },
    true,
  );
  writeBodyVelocities(body, motion, translationAxes, lockRotation ? 0 : rotationAxes);
}

/** Retained handles must still belong to the same native body at the commit fence. */
export function retainedDerivedGeometryCurrent(
  record: DerivedCandidateRecord,
  active: DerivedBodyRecord | undefined,
  world: NativeWorld,
  bodyHandle: number | undefined,
): boolean {
  const retained = record.sharedGeometry?.owner;
  return (
    retained === undefined ||
    (retained === active &&
      bodyHandle !== undefined &&
      retained.shapes.every((shape) =>
        colliderOwnedByBody(world, shape.colliderHandle, bodyHandle),
      ))
  );
}

export function candidateNativeColliders(
  record: DerivedCandidateRecord,
): readonly { readonly handle: number }[] {
  return (
    record.sharedGeometry?.shapes.map((shape) => ({ handle: shape.colliderHandle })) ??
    record.nativeColliders
  );
}

export function candidateShapeRecords(
  record: DerivedCandidateRecord,
): readonly DerivedShapeRecord[] {
  return (
    record.sharedGeometry?.shapes ??
    record.stagedShapes ??
    record.input.shapes.map((input, index) => ({
      input: input as DerivedShapeRecord['input'],
      colliderHandle: record.nativeColliders[index]?.handle as number,
    }))
  );
}

export function createManagedJointData(
  rapier: Rapier3DModule,
  input: ManagedJointInput,
): JointData {
  const a = toRapierVec3(input.anchorA);
  const b = toRapierVec3(input.anchorB);
  switch (input.kind) {
    case 'hinge':
      return rapier.JointData.revoluteWithAxes(
        a,
        b,
        toRapierVec3(input.axisA),
        toRapierVec3(input.axisB),
      );
    case 'fixed':
      return rapier.JointData.fixed(a, toRapierQuat(input.frameA), b, toRapierQuat(input.frameB));
    case 'slider':
      return rapier.JointData.prismatic(a, b, toRapierVec3(input.axis));
    case 'ball':
      return rapier.JointData.spherical(a, b);
    case 'distance':
      return rapier.JointData.rope(input.maxLength, a, b);
    case 'spring':
      return rapier.JointData.spring(input.restLength, input.stiffness, input.damping, a, b);
  }
}

/** Apply or remove the motor of a hinge or slider. */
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
