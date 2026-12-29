import type {
  Fxp1CharacterController,
  Fxp1Collider,
  Fxp1ImpulseJoint,
  Fxp1RigidBody,
  Fxp1SoftBody,
} from './entities.js';
import type { Fxp1AnyShape, Fxp1Quat, Fxp1Ray, Fxp1Vec3 } from './shapes-and-descs.js';

export interface BodyDynamicsSyncSnapshot {
  mass: number;
  invMass: number;
  worldCom: Fxp1Vec3;
  localCom: Fxp1Vec3;
  linvel: Fxp1Vec3;
  angvel: Fxp1Vec3;
  principalInertia: Fxp1Vec3;
  principalInertiaLocalFrame: Fxp1Quat;
  effectiveInertia: Float32Array;
  effectiveInvInertia: Float32Array;
}

export interface KccMoveResult {
  movement: Fxp1Vec3;
  grounded: boolean;
  isSlidingDownSlope: boolean;
  collisions: Array<{
    collider: Fxp1Collider | null;
    characterPos: Fxp1Vec3;
    translationApplied: Fxp1Vec3;
    translationRemaining: Fxp1Vec3;
    toi: number;
    witness1: Fxp1Vec3;
    witness2: Fxp1Vec3;
    normal1: Fxp1Vec3;
    normal2: Fxp1Vec3;
  }>;
}

export interface Fxp1WorldHost {
  readonly dim: 3;
  readonly colliderPoseEpoch: number;
  setBodyEntityKey(slot: number, entityKey: number): void;
  getBodyType(slot: number): number;
  setBodyType(slot: number, handle: number, type: number, wakeUp: boolean): void;
  isBodySleeping(slot: number): boolean;
  setBodySleepState(slot: number, handle: number, sleeping: boolean): void;
  isBodyEnabled(slot: number): boolean;
  setBodyEnabled(slot: number, handle: number, enabled: boolean): void;
  isBodyCcdEnabled(slot: number): boolean;
  setBodyCcdEnabled(slot: number, handle: number, enabled: boolean): void;
  getBodyTranslation(slot: number): Fxp1Vec3;
  getBodyNextTranslation(slot: number): Fxp1Vec3;
  writeColliderWorldPose?(
    slot: number,
    localPos: Fxp1Vec3,
    localRot: Fxp1Quat,
    outPos: Fxp1Vec3,
    outRot: Fxp1Quat,
  ): void;
  setBodyTranslation(
    slot: number,
    handle: number,
    x: number,
    y: number,
    z: number,
    wakeUp: boolean,
    isKinematicNext: boolean,
  ): void;
  getBodyRotation3D(slot: number): Fxp1Quat;
  getBodyNextRotation3D(slot: number): Fxp1Quat;
  setBodyRotation(
    slot: number,
    handle: number,
    x: number,
    y: number,
    z: number,
    w: number,
    wakeUp: boolean,
    isKinematicNext: boolean,
  ): void;
  getBodyLinvel(slot: number): Fxp1Vec3;
  setBodyLinvel(
    slot: number,
    handle: number,
    x: number,
    y: number,
    z: number,
    wakeUp: boolean,
  ): void;
  getBodyAngvel(slot: number): Fxp1Vec3;
  setBodyAngvel(
    slot: number,
    handle: number,
    x: number,
    y: number,
    z: number,
    wakeUp: boolean,
  ): void;
  getBodyGravityScale(slot: number): number;
  getBodyLinearDamping(slot: number): number;
  getBodyAngularDamping(slot: number): number;
  getBodyAdditionalSolverIterations(slot: number): number;
  setBodyScalar(
    slot: number,
    handle: number,
    field:
      | 'gravityScale'
      | 'linearDamping'
      | 'angularDamping'
      | 'additionalSolverIterations'
      | 'dominanceGroup'
      | 'softCcdPrediction',
    value: number,
    wakeUp: boolean,
  ): void;
  setBodyAxesMask(
    slot: number,
    handle: number,
    domain: 'translation' | 'rotation',
    mask: number,
    wakeUp: boolean,
  ): void;
  readBodyDynamicsSync(slot: number, handle: number): BodyDynamicsSyncSnapshot;
  setBodyAdditionalMass(slot: number, handle: number, mass: number, wakeUp: boolean): void;
  setBodyAdditionalMassProps(
    slot: number,
    handle: number,
    mass: number,
    com: Fxp1Vec3,
    inertia: Fxp1Vec3,
    frame: Fxp1Quat,
    wakeUp: boolean,
  ): void;
  recomputeBodyMassFromColliders(slot: number, handle: number): void;
  queueForceOrImpulse(
    handle: number,
    kind: number,
    vec: Fxp1Vec3,
    point: Fxp1Vec3,
    wakeUp: boolean,
  ): void;
  getBody(handle: number): Fxp1RigidBody | null;
  getCollider(handle: number): Fxp1Collider | null;
  resolveSharedGeometryShape(geometry: number, scale: Fxp1Vec3): Fxp1AnyShape | undefined;
  reconstructColliderShape(colliderHandle: number): Fxp1AnyShape | undefined;
  colliderContactShape(
    collider: Fxp1Collider,
    shape2: Fxp1AnyShape,
    pos2: Fxp1Vec3,
    rot2: Fxp1Quat,
    prediction: number,
  ): {
    distance: number;
    point1: Fxp1Vec3;
    point2: Fxp1Vec3;
    normal1: Fxp1Vec3;
    normal2: Fxp1Vec3;
  } | null;
  colliderContactCollider(
    collider1: Fxp1Collider,
    collider2: Fxp1Collider,
    prediction: number,
  ): {
    distance: number;
    point1: Fxp1Vec3;
    point2: Fxp1Vec3;
    normal1: Fxp1Vec3;
    normal2: Fxp1Vec3;
  } | null;
  colliderCastRay(
    collider: Fxp1Collider,
    ray: Fxp1Ray,
    maxToi: number,
    solid: boolean,
  ): {
    timeOfImpact: number;
    normal: Fxp1Vec3;
    featureType: number;
    featureId: number | undefined;
  } | null;
  colliderIntersectsRay(collider: Fxp1Collider, ray: Fxp1Ray, maxToi: number): boolean;
  colliderContainsPoint(collider: Fxp1Collider, pt: Fxp1Vec3): boolean;
  syncColliderUpdate(collider: Fxp1Collider): void;
  syncColliderVoxelDelta(collider: Fxp1Collider, removed: Int32Array, added: Int32Array): void;
  colliderIntersectsShape(
    collider: Fxp1Collider,
    shape2: Fxp1AnyShape,
    pos2: Fxp1Vec3,
    rot2: Fxp1Quat,
  ): boolean;
  colliderProjectPoint(
    collider: Fxp1Collider,
    pt: Fxp1Vec3,
    solid: boolean,
  ): { point: Fxp1Vec3; isInside: boolean };
  colliderCastShape(
    collider: Fxp1Collider,
    vel1: Fxp1Vec3,
    shape2: Fxp1AnyShape,
    pos2: Fxp1Vec3,
    rot2: Fxp1Quat,
    vel2: Fxp1Vec3,
    targetDist: number,
    maxToi: number,
    stopAtPenetration: boolean,
  ): unknown;
  syncJointUpsert(joint: Fxp1ImpulseJoint): void;
  syncJointMotor(joint: Fxp1ImpulseJoint, wakeUp: boolean): void;
  markKccConfigDirty(kcc: Fxp1CharacterController): void;
  execKccMove(
    kcc: Fxp1CharacterController,
    collider: Fxp1Collider,
    desired: Fxp1Vec3,
    filterFlags?: number,
    filterGroups?: number,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ): KccMoveResult;
  updateSoftBodyOp(
    soft: Fxp1SoftBody,
    opObj: Record<string, unknown>,
    f32?: Float32Array,
    u32?: Uint32Array,
  ): void;
  syncSoftBodyVelocitiesNow(soft: Fxp1SoftBody): void;
  tearSoftBodyEdgeSync(soft: Fxp1SoftBody, edgeIndex: number): boolean;
  readSoftBodyScalarMetric(soft: Fxp1SoftBody, metric: string, index: number): number;
}
