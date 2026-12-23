import {
  DerivedPhysicsError,
  type DerivedPhysicsMotion,
  type DerivedPhysicsPublication,
  type DerivedShapeInput,
  type ManagedJointInput,
  type PhysicsConstraintInput,
  type PhysicsQuaternion,
  type PhysicsVector,
} from '@forgeax/engine-physics';
import { ok, type Result } from '@forgeax/engine-types';
import type { Collider, JointData, World as NativeWorld, RigidBody } from '../pkg/rapier.mjs';
import { writeBodyVelocities } from './body-motion.js';
import {
  type DerivedBodyRecord,
  type DerivedBodySource,
  type DerivedCandidateRecord,
  type DerivedConstraintRecord,
  type DerivedShapeRecord,
  derivedShapeHandles,
} from './derived-candidate-records.js';
import {
  isFiniteVec3,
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

export function endpointMatches(actual: DerivedBodySource, expected: DerivedBodySource): boolean {
  return actual.sourceKey === expected.sourceKey && actual.revision === expected.revision;
}

export const constraintEndpoints = (input: PhysicsConstraintInput) =>
  [
    [input.bodyA, input.bodyASource],
    [input.bodyB, input.bodyBSource],
  ] as const;

/** Every group retains its original logical shape's density on an automatic
 * policy transition; native collider ordinal is not the logical shape ordinal. */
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

export interface DerivedAdmissionOrder {
  readonly ordered: readonly (readonly DerivedCandidateRecord[])[];
  /** Records reached again while their own group was still being visited. */
  readonly cyclic: readonly { readonly record: DerivedCandidateRecord; readonly key: string }[];
}

/**
 * A candidate that names a queued endpoint must be processed after that
 * endpoint. This turns a queue-time source projection into a final
 * committed-source check: if the endpoint fails natively, its dependent
 * candidate sees the old source on the next iteration and is rejected.
 */
export function orderDerivedCandidateGroups(
  records: readonly DerivedCandidateRecord[],
): DerivedAdmissionOrder {
  const pendingByEntity = new Map<number, DerivedCandidateRecord>();
  for (const record of records) {
    const current = pendingByEntity.get(record.input.entity);
    if (current === undefined || record.input.revision > current.input.revision)
      pendingByEntity.set(record.input.entity, record);
  }
  const ordered: (readonly DerivedCandidateRecord[])[] = [];
  const cyclic: { readonly record: DerivedCandidateRecord; readonly key: string }[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (record: DerivedCandidateRecord): void => {
    const group = record.batch?.records ?? [record];
    const key = group[0]?.token.candidateId ?? record.token.candidateId;
    if (visited.has(key)) return;
    if (visiting.has(key)) {
      cyclic.push({ record, key });
      return;
    }
    visiting.add(key);
    for (const member of group)
      for (const constraint of member.input.constraints ?? [])
        for (const [entity, dep] of constraintEndpoints(constraint)) {
          const target = pendingByEntity.get(entity);
          if (target !== undefined && !group.includes(target) && endpointMatches(target.input, dep))
            visit(target);
        }
    visiting.delete(key);
    visited.add(key);
    ordered.push(group);
  };
  for (const record of records) visit(record);
  return { ordered, cyclic };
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
  readonly constraints: ReadonlyMap<string, DerivedConstraintRecord>;
  readonly stagedConstraints: Map<string, DerivedConstraintRecord>;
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

export function readNativeDerivedMotion(body: RigidBody): DerivedPhysicsMotion {
  const com = body.worldCom(),
    linear = body.linvel(),
    angular = body.angvel(),
    rotation = body.rotation();
  return Object.freeze({
    centerOfMass: [com.x, com.y, com.z] as PhysicsVector,
    linearVelocity: [linear.x, linear.y, linear.z] as PhysicsVector,
    angularVelocity: [angular.x, angular.y, angular.z] as PhysicsVector,
    rotation: [rotation.x, rotation.y, rotation.z, rotation.w] as PhysicsQuaternion,
  });
}

export function copyDerivedShapeInputs(body: DerivedBodyRecord) {
  return Object.freeze(
    body.shapes.map(({ input }) => ({
      ...input,
      ...(input.kind === 'heightfield'
        ? { heights: new Float32Array(input.heights), scale: [...input.scale] as PhysicsVector }
        : input.kind === 'voxels'
          ? {
              regions: new Int32Array(input.regions),
              voxelSize: [...input.voxelSize] as PhysicsVector,
            }
          : input.kind === 'trimesh'
            ? {
                vertices: new Float32Array(input.vertices),
                indices: new Uint32Array(input.indices),
              }
            : input.kind === 'convex-compound'
              ? { pieces: input.pieces.map((piece) => new Float32Array(piece)) }
              : input.kind === 'cuboid'
                ? { halfExtents: [...input.halfExtents] as PhysicsVector }
                : {}),
      origin: [...input.origin] as PhysicsVector,
      rotation: [...input.rotation] as PhysicsQuaternion,
    })),
  );
}

/** Retained handles must still belong to the same native body at the commit fence. */
export function retainedDerivedGeometryCurrent(
  record: DerivedCandidateRecord,
  active: DerivedBodyRecord | undefined,
  world: NativeWorld,
  bodyHandle: number | undefined,
): boolean {
  const retained = record.retainedGeometry ?? record.sharedGeometry?.owner;
  return (
    retained === undefined ||
    (retained === active &&
      bodyHandle !== undefined &&
      retained.shapes.every((shape) =>
        derivedShapeHandles(shape).every((handle) =>
          colliderOwnedByBody(world, handle, bodyHandle),
        ),
      ))
  );
}

const retainedShapes = (record: DerivedCandidateRecord) =>
  record.retainedGeometry?.shapes ?? record.sharedGeometry?.shapes;

export function candidateNativeColliders(
  record: DerivedCandidateRecord,
): readonly { readonly handle: number }[] {
  return (
    retainedShapes(record)?.flatMap((shape) =>
      derivedShapeHandles(shape).map((handle) => ({ handle })),
    ) ?? record.nativeColliders
  );
}

export function candidateShapeRecords(
  record: DerivedCandidateRecord,
): readonly DerivedShapeRecord[] {
  return (
    retainedShapes(record) ??
    record.stagedShapes ??
    record.input.shapes.map((input, index) => ({
      input: input as DerivedShapeRecord['input'],
      colliderHandle: record.nativeColliders[index]?.handle as number,
    }))
  );
}

function validConstraintIdentity(input: PhysicsConstraintInput): boolean {
  return !(
    typeof input.id !== 'string' ||
    input.id.trim().length === 0 ||
    !Number.isInteger(input.revision) ||
    input.revision < 0 ||
    !Number.isInteger(input.bodyA) ||
    !Number.isInteger(input.bodyB) ||
    input.bodyA === input.bodyB ||
    !isFiniteVec3(input.anchorA) ||
    !isFiniteVec3(input.anchorB)
  );
}

export function validateConstraintInput(
  input: PhysicsConstraintInput,
): Result<PhysicsConstraintInput, DerivedPhysicsError> {
  const fail = () =>
    DerivedPhysicsError.fail('derived-constraint-invalid', { constraintId: input.id });
  if (!validConstraintIdentity(input)) return fail();
  if (input.kind === 'spring') {
    if (
      ![input.restLength, input.stiffness, input.damping].every((v) => Number.isFinite(v) && v >= 0)
    )
      return fail();
  } else if (
    !isFiniteVec3(input.axis) ||
    Math.hypot(input.axis[0], input.axis[1], input.axis[2]) < 1e-6 ||
    (input.limits !== undefined &&
      (!Number.isFinite(input.limits[0]) ||
        !Number.isFinite(input.limits[1]) ||
        input.limits[0] > input.limits[1]))
  )
    return fail();
  if (
    input.kind === 'hinge' &&
    input.motor !== undefined &&
    (![input.motor.targetVelocity, input.motor.damping, input.motor.maxForce].every(
      (v) => Number.isFinite(v) && Number.isFinite(Math.fround(v)),
    ) ||
      input.motor.damping < 0 ||
      input.motor.maxForce < 0)
  )
    return fail();
  return ok(input);
}

export function createDerivedJointData(
  rapier: Rapier3DModule,
  input: PhysicsConstraintInput,
): JointData {
  const anchorA = toRapierVec3(input.anchorA),
    anchorB = toRapierVec3(input.anchorB);
  return input.kind === 'spring'
    ? rapier.JointData.spring(input.restLength, input.stiffness, input.damping, anchorA, anchorB)
    : rapier.JointData.revolute(anchorA, anchorB, toRapierVec3(input.axis));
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
