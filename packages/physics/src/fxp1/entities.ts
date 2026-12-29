// Rapier-compatible RigidBody, Collider, ImpulseJoint, KinematicCharacterController,
// and SoftBody entity classes backed by Fxp1World's flat SoA storage & FXP1 batch queue.

import { Fxp1RigidBodyType, Fxp1ShapeType } from './enums.js';
import {
  type Fxp1AnyShape,
  Fxp1Ball,
  Fxp1Capsule,
  type Fxp1ColliderDesc,
  Fxp1Cone,
  Fxp1ConvexPolyhedron,
  Fxp1Cuboid,
  Fxp1Cylinder,
  Fxp1Heightfield,
  type Fxp1JointData,
  type Fxp1Quat,
  type Fxp1Ray,
  Fxp1RoundCone,
  Fxp1RoundConvexPolyhedron,
  Fxp1RoundCuboid,
  Fxp1RoundCylinder,
  Fxp1SdpMatrix3,
  Fxp1SharedShape,
  Fxp1TriMesh,
  type Fxp1Vec3,
  Fxp1Voxels,
  normQuat,
  normVec3,
  obbIntersectsObb,
} from './shapes-and-descs.js';
import { type Fxp1SoftBodyDesc, Fxp1SoftBodyMaterial } from './soft-body.js';
import type { KccConfigPayload } from './wire-codec.js';
import type { Fxp1WorldHost } from './world-types.js';

function composeWorldPose(
  parentPos: Fxp1Vec3,
  parentQuat: Fxp1Quat,
  localPos: Fxp1Vec3,
  localQuat: Fxp1Quat,
): { pos: Fxp1Vec3; rot: Fxp1Quat } {
  const tx = 2 * (parentQuat.y * localPos.z - parentQuat.z * localPos.y);
  const ty = 2 * (parentQuat.z * localPos.x - parentQuat.x * localPos.z);
  const tz = 2 * (parentQuat.x * localPos.y - parentQuat.y * localPos.x);
  const pos = {
    x: parentPos.x + localPos.x + parentQuat.w * tx + parentQuat.y * tz - parentQuat.z * ty,
    y: parentPos.y + localPos.y + parentQuat.w * ty + parentQuat.z * tx - parentQuat.x * tz,
    z: parentPos.z + localPos.z + parentQuat.w * tz + parentQuat.x * ty - parentQuat.y * tx,
  };
  const rot = {
    x:
      parentQuat.w * localQuat.x +
      parentQuat.x * localQuat.w +
      parentQuat.y * localQuat.z -
      parentQuat.z * localQuat.y,
    y:
      parentQuat.w * localQuat.y -
      parentQuat.x * localQuat.z +
      parentQuat.y * localQuat.w +
      parentQuat.z * localQuat.x,
    z:
      parentQuat.w * localQuat.z +
      parentQuat.x * localQuat.y -
      parentQuat.y * localQuat.x +
      parentQuat.z * localQuat.w,
    w:
      parentQuat.w * localQuat.w -
      parentQuat.x * localQuat.x -
      parentQuat.y * localQuat.y -
      parentQuat.z * localQuat.z,
  };
  return { pos, rot };
}

export class Fxp1RigidBody {
  readonly world: Fxp1WorldHost;
  readonly handle: number;
  slot: number;
  private storedUserData: unknown;
  readonly colliderHandles: number[] = [];
  isSoftFrameProxy = false;
  valid = true;

  constructor(world: Fxp1WorldHost, handle: number, slot: number, userData?: unknown) {
    this.world = world;
    this.handle = handle;
    this.slot = slot;
    this.storedUserData = userData;
    if (typeof userData === 'number' && Number.isInteger(userData)) {
      this.world.setBodyEntityKey(this.slot, userData);
    }
  }

  isValid(): boolean {
    return this.valid;
  }

  get userData(): unknown {
    return this.storedUserData;
  }

  set userData(v: unknown) {
    this.storedUserData = v;
    if (typeof v === 'number' && Number.isInteger(v)) {
      this.world.setBodyEntityKey(this.slot, v);
    } else {
      this.world.setBodyEntityKey(this.slot, -1);
    }
  }

  bodyType(): number {
    return this.world.getBodyType(this.slot);
  }
  setBodyType(type: number, wakeUp = true): void {
    this.world.setBodyType(this.slot, this.handle, type, wakeUp);
  }
  isDynamic(): boolean {
    return this.world.getBodyType(this.slot) === Fxp1RigidBodyType.Dynamic;
  }
  isFixed(): boolean {
    return this.world.getBodyType(this.slot) === Fxp1RigidBodyType.Fixed;
  }
  isKinematic(): boolean {
    const t = this.world.getBodyType(this.slot);
    return (
      t === Fxp1RigidBodyType.KinematicPositionBased ||
      t === Fxp1RigidBodyType.KinematicVelocityBased
    );
  }
  isMoving(): boolean {
    return this.isDynamic() || this.isKinematic();
  }
  isSoftFrame(): boolean {
    return (
      this.isSoftFrameProxy || this.world.getBodyType(this.slot) === Fxp1RigidBodyType.SoftFrame
    );
  }
  isSleeping(): boolean {
    return this.world.isBodySleeping(this.slot);
  }
  sleep(): void {
    this.world.setBodySleepState(this.slot, this.handle, true);
  }
  wakeUp(): void {
    this.world.setBodySleepState(this.slot, this.handle, false);
  }
  isEnabled(): boolean {
    return this.world.isBodyEnabled(this.slot);
  }
  setEnabled(enabled: boolean): void {
    this.world.setBodyEnabled(this.slot, this.handle, enabled);
  }
  isCcdEnabled(): boolean {
    return this.world.isBodyCcdEnabled(this.slot);
  }
  enableCcd(enabled: boolean): void {
    this.world.setBodyCcdEnabled(this.slot, this.handle, enabled);
  }
  setSoftCcdPrediction(prediction: number): void {
    this.world.setBodyScalar(this.slot, this.handle, 'softCcdPrediction', prediction, false);
  }

  translation(): Fxp1Vec3 {
    return this.world.getBodyTranslation(this.slot);
  }
  setTranslation(pos: { x: number; y: number; z?: number }, wakeUp = true): void {
    this.world.setBodyTranslation(this.slot, this.handle, pos.x, pos.y, pos.z ?? 0, wakeUp, false);
  }
  setNextKinematicTranslation(pos: { x: number; y: number; z?: number }): void {
    this.world.setBodyTranslation(this.slot, this.handle, pos.x, pos.y, pos.z ?? 0, true, true);
  }
  nextTranslation(): Fxp1Vec3 {
    return this.world.getBodyNextTranslation(this.slot);
  }

  nextRotation(): Fxp1Quat {
    return this.world.getBodyNextRotation3D(this.slot);
  }

  rotation(): Fxp1Quat {
    return this.world.getBodyRotation3D(this.slot);
  }
  setRotation(rot: { x: number; y: number; z: number; w: number } | number, wakeUp = true): void {
    if (typeof rot === 'number') {
      const half = rot * 0.5;
      this.world.setBodyRotation(
        this.slot,
        this.handle,
        0,
        0,
        Math.sin(half),
        Math.cos(half),
        wakeUp,
        false,
      );
      return;
    }
    const x = rot?.x ?? 0;
    const y = rot?.y ?? 0;
    const z = rot?.z ?? 0;
    const w = rot?.w ?? 1;
    const n2 = x * x + y * y + z * z + w * w;
    if (!(n2 > 1e-12) || !Number.isFinite(n2)) {
      this.world.setBodyRotation(this.slot, this.handle, 0, 0, 0, 1, wakeUp, false);
      return;
    }
    const inv = 1 / Math.sqrt(n2);
    this.world.setBodyRotation(
      this.slot,
      this.handle,
      x * inv,
      y * inv,
      z * inv,
      w * inv,
      wakeUp,
      false,
    );
  }
  setNextKinematicRotation(rot: { x: number; y: number; z: number; w: number } | number): void {
    if (typeof rot === 'number') {
      const half = rot * 0.5;
      this.world.setBodyRotation(
        this.slot,
        this.handle,
        0,
        0,
        Math.sin(half),
        Math.cos(half),
        true,
        true,
      );
      return;
    }
    const x = rot?.x ?? 0;
    const y = rot?.y ?? 0;
    const z = rot?.z ?? 0;
    const w = rot?.w ?? 1;
    const n2 = x * x + y * y + z * z + w * w;
    if (!(n2 > 1e-12) || !Number.isFinite(n2)) {
      this.world.setBodyRotation(this.slot, this.handle, 0, 0, 0, 1, true, true);
      return;
    }
    const inv = 1 / Math.sqrt(n2);
    this.world.setBodyRotation(
      this.slot,
      this.handle,
      x * inv,
      y * inv,
      z * inv,
      w * inv,
      true,
      true,
    );
  }

  linvel(): Fxp1Vec3 {
    return this.world.getBodyLinvel(this.slot);
  }
  setLinvel(vel: { x: number; y: number; z?: number }, wakeUp = true): void {
    this.world.setBodyLinvel(this.slot, this.handle, vel.x, vel.y, vel.z ?? 0, wakeUp);
  }

  angvel(): Fxp1Vec3 {
    return this.world.getBodyAngvel(this.slot);
  }
  setAngvel(vel: { x: number; y: number; z?: number } | number, wakeUp = true): void {
    if (typeof vel === 'number') {
      this.world.setBodyAngvel(this.slot, this.handle, 0, 0, vel, wakeUp);
    } else {
      this.world.setBodyAngvel(this.slot, this.handle, vel.x, vel.y, vel.z ?? 0, wakeUp);
    }
  }

  gravityScale(): number {
    return this.world.getBodyGravityScale(this.slot);
  }
  setGravityScale(scale: number, wakeUp = true): void {
    this.world.setBodyScalar(this.slot, this.handle, 'gravityScale', scale, wakeUp);
  }
  linearDamping(): number {
    return this.world.getBodyLinearDamping(this.slot);
  }
  setLinearDamping(damping: number): void {
    this.world.setBodyScalar(this.slot, this.handle, 'linearDamping', damping, false);
  }
  angularDamping(): number {
    return this.world.getBodyAngularDamping(this.slot);
  }
  setAngularDamping(damping: number): void {
    this.world.setBodyScalar(this.slot, this.handle, 'angularDamping', damping, false);
  }
  dominanceGroup(): number {
    return 0;
  }
  setDominanceGroup(group: number): void {
    this.world.setBodyScalar(this.slot, this.handle, 'dominanceGroup', group, false);
  }
  additionalSolverIterations(): number {
    return this.world.getBodyAdditionalSolverIterations(this.slot);
  }
  setAdditionalSolverIterations(iters: number): void {
    this.world.setBodyScalar(this.slot, this.handle, 'additionalSolverIterations', iters, false);
  }

  lockTranslations(locked: boolean, wakeUp = true): void {
    this.setEnabledTranslations(!locked, !locked, !locked, wakeUp);
  }
  lockRotations(locked: boolean, wakeUp = true): void {
    this.setEnabledRotations(!locked, !locked, !locked, wakeUp);
  }
  setEnabledTranslations(x: boolean, y: boolean, z = true, wakeUp = true): void {
    const mask = (x ? 1 : 0) | (y ? 2 : 0) | (z ? 4 : 0);
    this.world.setBodyAxesMask(this.slot, this.handle, 'translation', mask, wakeUp);
  }
  setEnabledRotations(x: boolean, y: boolean, z: boolean, wakeUp = true): void {
    const mask = (x ? 1 : 0) | (y ? 2 : 0) | (z ? 4 : 0);
    this.world.setBodyAxesMask(this.slot, this.handle, 'rotation', mask, wakeUp);
  }

  mass(): number {
    return this.world.readBodyDynamicsSync(this.slot, this.handle).mass;
  }
  invMass(): number {
    return this.world.readBodyDynamicsSync(this.slot, this.handle).invMass;
  }
  worldCom(): Fxp1Vec3 {
    return this.world.readBodyDynamicsSync(this.slot, this.handle).worldCom;
  }
  localCom(): Fxp1Vec3 {
    return this.world.readBodyDynamicsSync(this.slot, this.handle).localCom;
  }
  principalInertia(): Fxp1Vec3 {
    return this.world.readBodyDynamicsSync(this.slot, this.handle).principalInertia;
  }
  principalInertiaLocalFrame(): Fxp1Quat {
    return this.world.readBodyDynamicsSync(this.slot, this.handle).principalInertiaLocalFrame;
  }
  effectiveAngularInertia(): Fxp1SdpMatrix3 {
    const snap = this.world.readBodyDynamicsSync(this.slot, this.handle);
    return new Fxp1SdpMatrix3(snap.effectiveInertia);
  }
  effectiveWorldInvInertia(): Fxp1SdpMatrix3 {
    const snap = this.world.readBodyDynamicsSync(this.slot, this.handle);
    return new Fxp1SdpMatrix3(snap.effectiveInvInertia);
  }
  setAdditionalMass(mass: number, wakeUp = true): void {
    this.world.setBodyAdditionalMass(this.slot, this.handle, mass, wakeUp);
  }
  setAdditionalMassProperties(
    mass: number,
    com: { x: number; y: number; z?: number },
    inertia: { x: number; y: number; z?: number } | number,
    frame?: { x: number; y: number; z: number; w: number },
    wakeUp = true,
  ): void {
    this.world.setBodyAdditionalMassProps(
      this.slot,
      this.handle,
      mass,
      normVec3(com),
      typeof inertia === 'number' ? { x: 0, y: 0, z: inertia } : normVec3(inertia),
      normQuat(frame),
      wakeUp,
    );
  }
  recomputeMassPropertiesFromColliders(): void {
    this.world.recomputeBodyMassFromColliders(this.slot, this.handle);
  }

  // Wire force/impulse kind codes matching Rust World3D::cmd_apply_forces_batch:
  // 0=add_force, 1=add_torque, 2=apply_impulse, 3=apply_torque_impulse,
  // 4=add_force_at_point, 5=apply_impulse_at_point, 6=reset_forces, 7=reset_torques.
  addForce(f: { x: number; y: number; z?: number }, wakeUp = true): void {
    this.world.queueForceOrImpulse(this.handle, 0, normVec3(f), { x: 0, y: 0, z: 0 }, wakeUp);
  }
  addTorque(t: { x: number; y: number; z?: number } | number, wakeUp = true): void {
    const v = typeof t === 'number' ? { x: 0, y: 0, z: t } : normVec3(t);
    this.world.queueForceOrImpulse(this.handle, 1, v, { x: 0, y: 0, z: 0 }, wakeUp);
  }
  applyImpulse(imp: { x: number; y: number; z?: number }, wakeUp = true): void {
    this.world.queueForceOrImpulse(this.handle, 2, normVec3(imp), { x: 0, y: 0, z: 0 }, wakeUp);
  }
  applyTorqueImpulse(imp: { x: number; y: number; z?: number } | number, wakeUp = true): void {
    const v = typeof imp === 'number' ? { x: 0, y: 0, z: imp } : normVec3(imp);
    this.world.queueForceOrImpulse(this.handle, 3, v, { x: 0, y: 0, z: 0 }, wakeUp);
  }
  addForceAtPoint(
    f: { x: number; y: number; z?: number },
    pt: { x: number; y: number; z?: number },
    wakeUp = true,
  ): void {
    this.world.queueForceOrImpulse(this.handle, 4, normVec3(f), normVec3(pt), wakeUp);
  }
  applyImpulseAtPoint(
    imp: { x: number; y: number; z?: number },
    pt: { x: number; y: number; z?: number },
    wakeUp = true,
  ): void {
    this.world.queueForceOrImpulse(this.handle, 5, normVec3(imp), normVec3(pt), wakeUp);
  }
  resetForces(wakeUp = false): void {
    this.world.queueForceOrImpulse(
      this.handle,
      6,
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      wakeUp,
    );
  }
  resetTorques(wakeUp = false): void {
    this.world.queueForceOrImpulse(
      this.handle,
      7,
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
      wakeUp,
    );
  }

  numColliders(): number {
    return this.colliderHandles.length;
  }
  collider(index: number): Fxp1Collider {
    const ch = this.colliderHandles[index];
    if (ch === undefined) throw new Error(`Collider index ${index} out of bounds`);
    const col = this.world.getCollider(ch);
    if (!col) throw new Error(`Stale collider handle ${ch}`);
    return col;
  }
}

export class Fxp1Collider {
  readonly world: Fxp1WorldHost;
  readonly handle: number;
  parentBody: Fxp1RigidBody | null;
  desc: Fxp1ColliderDesc;
  worldPos: Fxp1Vec3 = { x: 0, y: 0, z: 0 };
  worldRot: Fxp1Quat = { x: 0, y: 0, z: 0, w: 1 };
  private worldPoseEpoch = -1;
  _cachedShape: Fxp1AnyShape | undefined;
  valid = true;

  constructor(
    world: Fxp1WorldHost,
    handle: number,
    parentBody: Fxp1RigidBody | null,
    desc: Fxp1ColliderDesc,
  ) {
    this.world = world;
    this.handle = handle;
    this.parentBody = parentBody;
    this.desc = desc;
    this._cachedShape = desc.shape.type === 'shared' ? undefined : desc.shape;
    this.refreshWorldPoseFromParent();
  }

  isValid(): boolean {
    return this.valid;
  }

  isWorldPoseCurrent(): boolean {
    return this.parentBody === null || this.worldPoseEpoch === this.world.colliderPoseEpoch;
  }

  ensureWorldPose(): void {
    if (this.parentBody !== null && this.worldPoseEpoch !== this.world.colliderPoseEpoch) {
      this.refreshWorldPoseFromParent();
    }
  }

  refreshWorldPoseFromParent(): void {
    if (!this.parentBody) {
      this.worldPos.x = this.desc.translation.x;
      this.worldPos.y = this.desc.translation.y;
      this.worldPos.z = this.desc.translation.z;
      this.worldRot.x = this.desc.rotation.x;
      this.worldRot.y = this.desc.rotation.y;
      this.worldRot.z = this.desc.rotation.z;
      this.worldRot.w = this.desc.rotation.w;
      this.worldPoseEpoch = 0;
      return;
    }
    if (this.world.writeColliderWorldPose !== undefined) {
      this.world.writeColliderWorldPose(
        this.parentBody.slot,
        this.desc.translation,
        this.desc.rotation,
        this.worldPos,
        this.worldRot,
      );
    } else {
      const bp = this.world.getBodyTranslation(this.parentBody.slot);
      const bq = this.world.getBodyRotation3D(this.parentBody.slot);
      const composed = composeWorldPose(bp, bq, this.desc.translation, this.desc.rotation);
      this.worldPos.x = composed.pos.x;
      this.worldPos.y = composed.pos.y;
      this.worldPos.z = composed.pos.z;
      this.worldRot.x = composed.rot.x;
      this.worldRot.y = composed.rot.y;
      this.worldRot.z = composed.rot.z;
      this.worldRot.w = composed.rot.w;
    }
    this.worldPoseEpoch = this.world.colliderPoseEpoch;
  }

  parent(): Fxp1RigidBody | null {
    return this.parentBody;
  }

  resolvedShape(): Fxp1AnyShape {
    if (this._cachedShape !== undefined) return this._cachedShape;
    const rebuilt = this.world.reconstructColliderShape(this.handle);
    if (rebuilt !== undefined) {
      this._cachedShape = rebuilt;
      return rebuilt;
    }
    if (this.desc.shape.type === 'shared') {
      const resolved = this.world.resolveSharedGeometryShape(
        this.desc.shape.geometry,
        this.desc.shape.scale,
      );
      if (resolved) {
        this._cachedShape = resolved;
        return resolved;
      }
    }
    this._cachedShape = this.desc.shape;
    return this.desc.shape;
  }

  get shape(): Fxp1AnyShape {
    return this.resolvedShape();
  }

  setShape(shape: Fxp1AnyShape): void {
    this.desc.shape = shape;
    this._cachedShape = shape.type === 'shared' ? undefined : shape;
    this.world.syncColliderUpdate(this);
  }

  clearShapeCache(): void {
    this._cachedShape = undefined;
  }

  setVoxels(coords: Int32Array, filled: boolean): number {
    if (coords.length % 3 !== 0) throw new Error('setVoxels expects [x,y,z] triplets');
    let vox: Fxp1Voxels;
    if (this.desc.shape.type === 'shared') {
      const resolved = this.resolvedShape();
      if (!(resolved instanceof Fxp1Voxels)) throw new Error('Collider is not a Voxels shape');
      vox = resolved.cloneWithEdits(new Int32Array(0), new Int32Array(0), this.desc.shape.scale);
      this.desc.shape = vox;
    } else if (this.desc.shape instanceof Fxp1Voxels) {
      vox = this.desc.shape;
    } else {
      const resolved = this.resolvedShape();
      if (!(resolved instanceof Fxp1Voxels)) throw new Error('Collider is not a Voxels shape');
      vox = resolved;
      this.desc.shape = vox;
    }
    const changed = vox.mutateVoxels(coords, filled);
    this._cachedShape = undefined;
    const empty = new Int32Array(0);
    this.world.syncColliderVoxelDelta(this, filled ? empty : coords, filled ? coords : empty);
    return changed;
  }

  shapeType(): number {
    const s = this.resolvedShape();
    return s.type === 'shared' ? Fxp1ShapeType.TriMesh : s.type;
  }

  isEnabled(): boolean {
    return this.desc.enabled;
  }
  setEnabled(enabled: boolean): void {
    if (this.desc.enabled === enabled) return;
    this.desc.enabled = enabled;
    this.world.syncColliderUpdate(this);
  }
  isSensor(): boolean {
    return this.desc.isSensor;
  }
  setSensor(isSensor: boolean): void {
    if (this.desc.isSensor === isSensor) return;
    this.desc.isSensor = isSensor;
    this.world.syncColliderUpdate(this);
  }

  translation(): Fxp1Vec3 {
    this.ensureWorldPose();
    return { ...this.worldPos };
  }
  setTranslation(pos: { x: number; y: number; z?: number }): void {
    const p = normVec3(pos);
    if (this.parentBody) {
      this.ensureWorldPose();
      this.worldPos = p;
      return;
    }
    this.worldPos = p;
    this.desc.translation = p;
    this.world.syncColliderUpdate(this);
  }
  translationWrtParent(): Fxp1Vec3 {
    return { ...this.desc.translation };
  }
  setTranslationWrtParent(pos: { x: number; y: number; z?: number }): void {
    this.desc.translation = normVec3(pos);
    this.refreshWorldPoseFromParent();
    this.world.syncColliderUpdate(this);
  }

  rotation(): Fxp1Quat {
    this.ensureWorldPose();
    return { ...this.worldRot };
  }
  setRotation(rot: { x: number; y: number; z: number; w: number } | number): void {
    const q = normQuat(rot);
    if (this.parentBody) {
      this.ensureWorldPose();
      this.worldRot = q;
      return;
    }
    this.worldRot = q;
    this.desc.rotation = q;
    this.world.syncColliderUpdate(this);
  }
  rotationWrtParent(): Fxp1Quat {
    return { ...this.desc.rotation };
  }
  setRotationWrtParent(rot: { x: number; y: number; z: number; w: number } | number): void {
    this.desc.rotation = normQuat(rot);
    this.refreshWorldPoseFromParent();
    this.world.syncColliderUpdate(this);
  }

  private directOrResolvedShape(): Fxp1AnyShape {
    return this.desc.shape.type === 'shared' ? this.resolvedShape() : this.desc.shape;
  }

  halfExtents(): Fxp1Vec3 {
    const s = this.directOrResolvedShape();
    if (s instanceof Fxp1Cuboid || s instanceof Fxp1RoundCuboid) return { ...s.halfExtents };
    return { x: 0, y: 0, z: 0 };
  }
  setHalfExtents(h: { x: number; y: number; z?: number }): void {
    const s = this.desc.shape;
    if (s instanceof Fxp1Cuboid) {
      const hx = h.x;
      const hy = h.y;
      const hz = h.z ?? 0;
      const cur = s.halfExtents;
      if (Object.is(cur.x, hx) && Object.is(cur.y, hy) && Object.is(cur.z, hz)) return;
      this.desc.shape = new Fxp1Cuboid(hx, hy, hz);
      this.world.syncColliderUpdate(this);
    } else if (s instanceof Fxp1RoundCuboid) {
      const hx = h.x;
      const hy = h.y;
      const hz = h.z ?? 0;
      const cur = s.halfExtents;
      if (Object.is(cur.x, hx) && Object.is(cur.y, hy) && Object.is(cur.z, hz)) return;
      this.desc.shape = new Fxp1RoundCuboid(hx, hy, hz, s.borderRadius);
      this.world.syncColliderUpdate(this);
    }
  }
  radius(): number {
    const s = this.directOrResolvedShape();
    if (
      s instanceof Fxp1Ball ||
      s instanceof Fxp1Capsule ||
      s instanceof Fxp1Cylinder ||
      s instanceof Fxp1RoundCylinder ||
      s instanceof Fxp1Cone ||
      s instanceof Fxp1RoundCone
    )
      return s.radius;
    return 0;
  }
  setRadius(r: number): void {
    const s = this.desc.shape;
    if (
      s instanceof Fxp1Ball ||
      s instanceof Fxp1Capsule ||
      s instanceof Fxp1Cylinder ||
      s instanceof Fxp1RoundCylinder ||
      s instanceof Fxp1Cone ||
      s instanceof Fxp1RoundCone
    ) {
      const cloned = Object.assign(Object.create(Object.getPrototypeOf(s)), s, { radius: r });
      this.desc.shape = cloned;
      this.world.syncColliderUpdate(this);
    }
  }
  halfHeight(): number {
    const s = this.directOrResolvedShape();
    if (
      s instanceof Fxp1Capsule ||
      s instanceof Fxp1Cylinder ||
      s instanceof Fxp1RoundCylinder ||
      s instanceof Fxp1Cone ||
      s instanceof Fxp1RoundCone
    )
      return s.halfHeight;
    return 0;
  }
  setHalfHeight(hh: number): void {
    const s = this.desc.shape;
    if (
      s instanceof Fxp1Capsule ||
      s instanceof Fxp1Cylinder ||
      s instanceof Fxp1RoundCylinder ||
      s instanceof Fxp1Cone ||
      s instanceof Fxp1RoundCone
    ) {
      const cloned = Object.assign(Object.create(Object.getPrototypeOf(s)), s, { halfHeight: hh });
      this.desc.shape = cloned;
      this.world.syncColliderUpdate(this);
    }
  }
  roundRadius(): number {
    const s = this.directOrResolvedShape();
    if (
      s instanceof Fxp1RoundCuboid ||
      s instanceof Fxp1RoundCylinder ||
      s instanceof Fxp1RoundCone ||
      s instanceof Fxp1RoundConvexPolyhedron
    )
      return s.borderRadius;
    return 0;
  }
  setRoundRadius(borderRadius: number): void {
    const s = this.desc.shape;
    if (
      s instanceof Fxp1RoundCuboid ||
      s instanceof Fxp1RoundCylinder ||
      s instanceof Fxp1RoundCone ||
      s instanceof Fxp1RoundConvexPolyhedron
    ) {
      const cloned = Object.assign(Object.create(Object.getPrototypeOf(s)), s, { borderRadius });
      this.desc.shape = cloned;
      this.world.syncColliderUpdate(this);
    }
  }

  vertices(): Float32Array {
    const s = this.resolvedShape();
    if (
      s instanceof Fxp1ConvexPolyhedron ||
      s instanceof Fxp1RoundConvexPolyhedron ||
      s instanceof Fxp1TriMesh
    )
      return Float32Array.from(s.vertices);
    return new Float32Array(0);
  }
  indices(): Uint32Array | undefined {
    const s = this.resolvedShape();
    if (
      s instanceof Fxp1ConvexPolyhedron ||
      s instanceof Fxp1RoundConvexPolyhedron ||
      s instanceof Fxp1TriMesh
    )
      return s.indices ? Uint32Array.from(s.indices) : undefined;
    return undefined;
  }
  heightfieldHeights(): Float32Array {
    const s = this.resolvedShape();
    return s instanceof Fxp1Heightfield ? Float32Array.from(s.heights) : new Float32Array(0);
  }
  heightfieldNRows(): number {
    const s = this.resolvedShape();
    return s instanceof Fxp1Heightfield ? s.nrows : 0;
  }
  heightfieldNCols(): number {
    const s = this.resolvedShape();
    return s instanceof Fxp1Heightfield ? s.ncols : 0;
  }
  heightfieldScale(): Fxp1Vec3 {
    const s = this.resolvedShape();
    return s instanceof Fxp1Heightfield ? { ...s.scale } : { x: 1, y: 1, z: 1 };
  }

  friction(): number {
    return this.desc.friction;
  }
  setFriction(f: number): void {
    this.desc.friction = f;
    this.world.syncColliderUpdate(this);
  }
  frictionCombineRule(): number {
    return this.desc.frictionCombineRule;
  }
  setFrictionCombineRule(rule: number): void {
    this.desc.frictionCombineRule = rule;
    this.world.syncColliderUpdate(this);
  }
  restitution(): number {
    return this.desc.restitution;
  }
  setRestitution(r: number): void {
    this.desc.restitution = r;
    this.world.syncColliderUpdate(this);
  }
  restitutionCombineRule(): number {
    return this.desc.restitutionCombineRule;
  }
  setRestitutionCombineRule(rule: number): void {
    this.desc.restitutionCombineRule = rule;
    this.world.syncColliderUpdate(this);
  }
  density(): number {
    return this.desc.density ?? 1.0;
  }
  setDensity(d: number): void {
    this.desc.setDensity(d);
    this.world.syncColliderUpdate(this);
  }
  mass(): number {
    if (this.desc.massPropsMode === 'mass' || this.desc.massPropsMode === 'explicit') {
      return this.desc.explicitMass;
    }
    const dens = this.desc.density ?? 1.0;
    if (dens === 0) return 0;
    if (this.parentBody) return this.parentBody.mass();
    return dens;
  }
  setMass(m: number): void {
    this.desc.setMass(m);
    this.world.syncColliderUpdate(this);
  }
  setMassProperties(
    mass: number,
    com: { x: number; y: number; z?: number },
    inertia: { x: number; y: number; z?: number } | number,
    frame?: { x: number; y: number; z: number; w: number },
  ): void {
    this.desc.setMassProperties(mass, com, inertia, frame);
    this.world.syncColliderUpdate(this);
  }
  collisionGroups(): number {
    return this.desc.collisionGroups >>> 0;
  }
  setCollisionGroups(g: number): void {
    this.desc.collisionGroups = g >>> 0;
    this.world.syncColliderUpdate(this);
  }
  solverGroups(): number {
    return this.desc.solverGroups >>> 0;
  }
  setSolverGroups(g: number): void {
    this.desc.solverGroups = g >>> 0;
    this.world.syncColliderUpdate(this);
  }
  activeEvents(): number {
    return this.desc.activeEvents;
  }
  setActiveEvents(e: number): void {
    this.desc.activeEvents = e;
    this.world.syncColliderUpdate(this);
  }
  activeHooks(): number {
    return this.desc.activeHooks;
  }
  setActiveHooks(h: number): void {
    this.desc.activeHooks = h;
    this.world.syncColliderUpdate(this);
  }
  activeCollisionTypes(): number {
    return this.desc.activeCollisionTypes;
  }
  setActiveCollisionTypes(t: number): void {
    this.desc.activeCollisionTypes = t;
    this.world.syncColliderUpdate(this);
  }
  contactSkin(): number {
    return this.desc.contactSkin;
  }
  setContactSkin(s: number): void {
    this.desc.contactSkin = s;
    this.world.syncColliderUpdate(this);
  }
  contactForceEventThreshold(): number {
    return this.desc.contactForceEventThreshold;
  }
  setContactForceEventThreshold(t: number): void {
    this.desc.contactForceEventThreshold = t;
    this.world.syncColliderUpdate(this);
  }

  sharedGeometry(): number | undefined {
    return this.desc.shape instanceof Fxp1SharedShape ? this.desc.shape.geometry : undefined;
  }

  intersectsShape(
    shape2: Fxp1AnyShape,
    pos2: { x: number; y: number; z?: number },
    rot2: { x: number; y: number; z: number; w: number } | number,
  ): boolean {
    return this.world.colliderIntersectsShape(this, shape2, normVec3(pos2), normQuat(rot2));
  }

  containsPoint(pt: { x: number; y: number; z?: number }): boolean {
    return this.world.colliderContainsPoint(this, normVec3(pt));
  }

  projectPoint(
    pt: { x: number; y: number; z?: number },
    solid: boolean,
  ): { point: Fxp1Vec3; isInside: boolean } {
    return this.world.colliderProjectPoint(this, normVec3(pt), solid);
  }

  intersectsRay(ray: Fxp1Ray, maxToi: number): boolean {
    return this.world.colliderIntersectsRay(this, ray, maxToi);
  }

  castRay(ray: Fxp1Ray, maxToi: number, solid: boolean): number {
    const hit = this.world.colliderCastRay(this, ray, maxToi, solid);
    return hit ? hit.timeOfImpact : -1;
  }

  castRayAndGetNormal(ray: Fxp1Ray, maxToi: number, solid: boolean) {
    return this.world.colliderCastRay(this, ray, maxToi, solid);
  }

  contactShape(
    shape2: Fxp1AnyShape,
    pos2: { x: number; y: number; z?: number },
    rot2: { x: number; y: number; z: number; w: number } | number,
    prediction: number,
  ) {
    return this.world.colliderContactShape(
      this,
      shape2,
      normVec3(pos2),
      normQuat(rot2),
      prediction,
    );
  }

  contactCollider(collider2: Fxp1Collider, prediction: number) {
    return this.world.colliderContactCollider(this, collider2, prediction);
  }

  castShape(
    vel1: { x: number; y: number; z?: number },
    shape2: Fxp1AnyShape,
    pos2: { x: number; y: number; z?: number },
    rot2: { x: number; y: number; z: number; w: number } | number,
    vel2: { x: number; y: number; z?: number },
    targetDist: number,
    maxToi: number,
    stopAtPenetration: boolean,
  ) {
    return this.world.colliderCastShape(
      this,
      normVec3(vel1),
      shape2,
      normVec3(pos2),
      normQuat(rot2),
      normVec3(vel2),
      targetDist,
      maxToi,
      stopAtPenetration,
    );
  }
}

export class Fxp1ImpulseJoint {
  readonly world: Fxp1WorldHost;
  readonly handle: number;
  readonly body1Handle: number;
  readonly body2Handle: number;
  readonly data: Fxp1JointData;
  contactsEnabled = true;
  isMultibody = false;
  valid = true;

  constructor(
    world: Fxp1WorldHost,
    handle: number,
    body1Handle: number,
    body2Handle: number,
    data: Fxp1JointData,
  ) {
    this.world = world;
    this.handle = handle;
    this.body1Handle = body1Handle;
    this.body2Handle = body2Handle;
    this.data = data;
  }

  isValid(): boolean {
    return this.valid;
  }

  body1(): Fxp1RigidBody | null {
    return this.world.getBody(this.body1Handle);
  }

  body2(): Fxp1RigidBody | null {
    return this.world.getBody(this.body2Handle);
  }

  setContactsEnabled(enabled: boolean): void {
    if (this.contactsEnabled === enabled) return;
    this.contactsEnabled = enabled;
    this.world.syncJointUpsert(this);
  }

  setLimits(min: number, max: number): void {
    this.data.limitsEnabled = true;
    this.data.limits = [min, max];
    this.world.syncJointUpsert(this);
  }

  configureMotorModel(model: number): void {
    this.data.motorModel = model;
  }

  configureMotorPosition(targetPos: number, stiffness: number, damping: number): void {
    this.data.motorMode = 2;
    this.data.motorTarget = targetPos;
    this.data.motorStiffness = stiffness;
    this.data.motorDamping = damping;
    this.world.syncJointMotor(this, true);
  }

  configureMotorVelocity(targetVel: number, factor: number): void {
    this.data.motorMode = 1;
    this.data.motorTarget = targetVel;
    this.data.motorStiffness = 0;
    this.data.motorDamping = factor;
    this.world.syncJointMotor(this, true);
  }

  configureMotor(targetPos: number, targetVel: number, stiffness: number, damping: number): void {
    if (stiffness > 0) {
      this.configureMotorPosition(targetPos, stiffness, damping);
    } else if (damping > 0) {
      this.configureMotorVelocity(targetVel, damping);
    } else {
      this.data.motorMode = 0;
      this.data.motorTarget = 0;
      this.data.motorStiffness = 0;
      this.data.motorDamping = 0;
      this.world.syncJointMotor(this, true);
    }
  }

  setMotorMaxForce(maxForce: number): void {
    this.data.motorMaxForce = maxForce;
    if (this.data.motorMode !== 0) {
      this.world.syncJointMotor(this, false);
    }
  }
}

export class Fxp1CharacterController {
  readonly world: Fxp1WorldHost;
  readonly handle: number;
  readonly config: KccConfigPayload;
  boundBodyHandle: number | undefined;
  configDirty = true;
  private lastComputedMovement: Fxp1Vec3 = { x: 0, y: 0, z: 0 };
  private lastGrounded = false;
  private readonly collisionsList: Array<{
    collider: Fxp1Collider | null;
    characterPos: Fxp1Vec3;
    translationApplied: Fxp1Vec3;
    translationRemaining: Fxp1Vec3;
    toi: number;
    witness1: Fxp1Vec3;
    witness2: Fxp1Vec3;
    normal1: Fxp1Vec3;
    normal2: Fxp1Vec3;
  }> = [];

  constructor(world: Fxp1WorldHost, handle: number, offset: number) {
    this.world = world;
    this.handle = handle;
    this.config = {
      offset,
      maxSlopeClimbAngle: Math.PI * 0.25,
      minSlopeSlideAngle: Math.PI * 0.25,
      slideEnabled: true,
      applyImpulsesToDynamicBodies: false,
      autostepEnabled: false,
      autostepMaxHeight: 0,
      autostepMinWidth: 0,
      autostepIncludeDynamic: false,
      snapEnabled: false,
      snapDistance: 0,
      characterMass: undefined,
      up: { x: 0, y: 1, z: 0 },
      normalNudgeFactor: 1e-4,
    };
  }

  offset(): number {
    return this.config.offset;
  }
  setOffset(offset: number): void {
    if (Object.is(this.config.offset, offset)) return;
    this.config.offset = offset;
    this.world.markKccConfigDirty(this);
  }
  up(): Fxp1Vec3 {
    return { ...this.config.up };
  }
  setUp(up: { x: number; y: number; z?: number }): void {
    const rx = up?.x ?? 0;
    const ry = up?.y ?? 0;
    const rz = up?.z ?? 0;
    const cur = this.config.up;
    if (rx === 0 && ry === 1 && rz === 0 && cur.x === 0 && cur.y === 1 && cur.z === 0) return;
    const len = Math.hypot(rx, ry, rz);
    const valid = Number.isFinite(len) && len > 1e-6;
    const nx = valid ? rx / len : rx;
    const ny = valid ? ry / len : ry;
    const nz = valid ? rz / len : rz;
    if (Object.is(cur.x, nx) && Object.is(cur.y, ny) && Object.is(cur.z, nz)) return;
    this.config.up = { x: nx, y: ny, z: nz };
    this.world.markKccConfigDirty(this);
  }
  maxSlopeClimbAngle(): number {
    return this.config.maxSlopeClimbAngle;
  }
  setMaxSlopeClimbAngle(angle: number): void {
    if (Object.is(this.config.maxSlopeClimbAngle, angle)) return;
    this.config.maxSlopeClimbAngle = angle;
    this.world.markKccConfigDirty(this);
  }
  minSlopeSlideAngle(): number {
    return this.config.minSlopeSlideAngle;
  }
  setMinSlopeSlideAngle(angle: number): void {
    if (Object.is(this.config.minSlopeSlideAngle, angle)) return;
    this.config.minSlopeSlideAngle = angle;
    this.world.markKccConfigDirty(this);
  }
  slideEnabled(): boolean {
    return this.config.slideEnabled;
  }
  setSlideEnabled(enabled: boolean): void {
    if (this.config.slideEnabled === enabled) return;
    this.config.slideEnabled = enabled;
    this.world.markKccConfigDirty(this);
  }
  setApplyImpulsesToDynamicBodies(enabled: boolean): void {
    if (this.config.applyImpulsesToDynamicBodies === enabled) return;
    this.config.applyImpulsesToDynamicBodies = enabled;
    this.world.markKccConfigDirty(this);
  }
  setCharacterMass(mass: number | null): void {
    const next = mass === null ? undefined : mass;
    if (Object.is(this.config.characterMass, next)) return;
    this.config.characterMass = next;
    this.world.markKccConfigDirty(this);
  }
  setNormalNudgeFactor(factor: number): void {
    if (Object.is(this.config.normalNudgeFactor, factor)) return;
    this.config.normalNudgeFactor = factor;
    this.world.markKccConfigDirty(this);
  }
  enableAutostep(maxHeight: number, minWidth: number, includeDynamicBodies: boolean): void {
    if (
      this.config.autostepEnabled &&
      Object.is(this.config.autostepMaxHeight, maxHeight) &&
      Object.is(this.config.autostepMinWidth, minWidth) &&
      this.config.autostepIncludeDynamic === includeDynamicBodies
    )
      return;
    this.config.autostepEnabled = true;
    this.config.autostepMaxHeight = maxHeight;
    this.config.autostepMinWidth = minWidth;
    this.config.autostepIncludeDynamic = includeDynamicBodies;
    this.world.markKccConfigDirty(this);
  }
  disableAutostep(): void {
    if (!this.config.autostepEnabled) return;
    this.config.autostepEnabled = false;
    this.world.markKccConfigDirty(this);
  }
  enableSnapToGround(distance: number): void {
    if (this.config.snapEnabled && Object.is(this.config.snapDistance, distance)) return;
    this.config.snapEnabled = true;
    this.config.snapDistance = distance;
    this.world.markKccConfigDirty(this);
  }
  disableSnapToGround(): void {
    if (!this.config.snapEnabled) return;
    this.config.snapEnabled = false;
    this.world.markKccConfigDirty(this);
  }

  computeColliderMovement(
    collider: Fxp1Collider,
    desiredTranslationVector: { x: number; y: number; z?: number },
    filterFlags?: number,
    filterGroups?: number,
    filterPredicate?: (collider: Fxp1Collider) => boolean,
  ): void {
    const desired =
      desiredTranslationVector.z !== undefined
        ? (desiredTranslationVector as Fxp1Vec3)
        : normVec3(desiredTranslationVector);
    const res = this.world.execKccMove(
      this,
      collider,
      desired,
      filterFlags,
      filterGroups,
      filterPredicate,
    );
    this._applyMoveResult(res);
  }

  /** @internal */
  _applyMoveResult(res: {
    movement: Fxp1Vec3;
    grounded: boolean;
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
  }): void {
    this.lastComputedMovement = res.movement;
    this.lastGrounded = res.grounded;
    this.collisionsList.length = 0;
    for (let i = 0; i < res.collisions.length; i++) {
      this.collisionsList.push(res.collisions[i] as (typeof this.collisionsList)[number]);
    }
  }

  /** @internal */
  _applyMoveScalars(mx: number, my: number, mz: number, grounded: boolean): void {
    this.lastComputedMovement.x = mx;
    this.lastComputedMovement.y = my;
    this.lastComputedMovement.z = mz;
    this.lastGrounded = grounded;
    this.collisionsList.length = 0;
  }

  /** @internal */
  _getLastComputedMovement(): Readonly<Fxp1Vec3> {
    return this.lastComputedMovement;
  }

  computedMovement(): Fxp1Vec3 {
    return { ...this.lastComputedMovement };
  }
  computedGrounded(): boolean {
    return this.lastGrounded;
  }
  numComputedCollisions(): number {
    return this.collisionsList.length;
  }
  computedCollision(i: number) {
    return this.collisionsList[i] ?? null;
  }
  free(): void {}
}

export class Fxp1SoftBody {
  readonly world: Fxp1WorldHost;
  readonly handle: number;
  readonly rootBodyRef: Fxp1RigidBody;
  readonly surfaceColliderRef: Fxp1Collider | undefined;
  readonly clusterProxies: Fxp1RigidBody[] = [];
  readonly desc: Fxp1SoftBodyDesc;
  valid = true;
  sleeping = false;
  velocitiesDirty = false;
  positions: Float32Array;
  velocities: Float32Array;
  pinned: Uint8Array;
  edgesBuf: Uint32Array;
  cellsBuf: Uint32Array;
  boundaryBuf: Uint32Array;
  mat: Fxp1SoftBodyMaterial;
  volumePreservationEnabled: boolean;
  topoVersion = 1;

  constructor(
    world: Fxp1WorldHost,
    handle: number,
    rootBodyRef: Fxp1RigidBody,
    surfaceColliderRef: Fxp1Collider | undefined,
    desc: Fxp1SoftBodyDesc,
  ) {
    this.world = world;
    this.handle = handle;
    this.rootBodyRef = rootBodyRef;
    this.surfaceColliderRef = surfaceColliderRef;
    this.desc = desc;
    this.positions = Float32Array.from(desc.vertices);
    this.velocities = new Float32Array(this.positions.length);
    const n = (this.positions.length / 3) | 0;
    this.pinned = new Uint8Array(n);
    if (desc.pinnedParticles) {
      for (const idx of desc.pinnedParticles) {
        if (idx >= 0 && idx < n) this.pinned[idx] = 1;
      }
    }
    this.edgesBuf = desc.edges ? Uint32Array.from(desc.edges) : new Uint32Array(0);
    this.cellsBuf = desc.cells ? Uint32Array.from(desc.cells) : new Uint32Array(0);
    this.boundaryBuf = desc.indices ? Uint32Array.from(desc.indices) : new Uint32Array(0);
    this.mat = desc.material ?? new Fxp1SoftBodyMaterial();
    this.volumePreservationEnabled = desc.volumePreservation;
  }

  isValid(): boolean {
    return this.valid;
  }
  isSleeping(): boolean {
    return this.sleeping;
  }
  wakeUp(): void {
    this.sleeping = false;
    this.world.updateSoftBodyOp(this, { op: 'wakeUp' });
  }
  rootBody(): Fxp1RigidBody {
    return this.rootBodyRef;
  }
  numClusters(): number {
    return this.clusterProxies.length;
  }
  clusterProxy(i: number): Fxp1RigidBody | undefined {
    return this.clusterProxies[i];
  }
  numMeshes(): number {
    return this.surfaceColliderRef ? 1 : 0;
  }
  meshCollider(i: number): Fxp1Collider | undefined {
    return i === 0 ? this.surfaceColliderRef : undefined;
  }
  numParticles(): number {
    return (this.positions.length / 3) | 0;
  }
  particlePositions(): Float32Array {
    return this.positions;
  }
  particleVelocities(): Float32Array {
    if (this.velocitiesDirty) this.world.syncSoftBodyVelocitiesNow(this);
    return this.velocities;
  }
  copyParticlePositions(out: Float32Array): boolean {
    if (!this.valid || out.length !== this.positions.length) return false;
    out.set(this.positions);
    return true;
  }
  copyParticleVelocities(out: Float32Array): boolean {
    if (!this.valid || out.length !== this.velocities.length) return false;
    if (this.velocitiesDirty) this.world.syncSoftBodyVelocitiesNow(this);
    out.set(this.velocities);
    return true;
  }
  particlePosition(i: number): Fxp1Vec3 {
    const b = i * 3;
    return {
      x: this.positions[b] ?? 0,
      y: this.positions[b + 1] ?? 0,
      z: this.positions[b + 2] ?? 0,
    };
  }
  setParticlePosition(i: number, p: { x: number; y: number; z?: number }): void {
    const b = i * 3;
    if (b + 2 >= this.positions.length) return;
    this.positions[b] = p.x;
    this.positions[b + 1] = p.y;
    this.positions[b + 2] = p.z ?? 0;
    this.world.updateSoftBodyOp(
      this,
      { op: 'setParticlePosition', index: i },
      Float32Array.of(p.x, p.y, p.z ?? 0),
    );
  }
  setParticleVelocity(i: number, v: { x: number; y: number; z?: number }): void {
    const b = i * 3;
    if (b + 2 >= this.velocities.length) return;
    this.velocities[b] = v.x;
    this.velocities[b + 1] = v.y;
    this.velocities[b + 2] = v.z ?? 0;
    this.world.updateSoftBodyOp(
      this,
      { op: 'setParticleVelocity', index: i },
      Float32Array.of(v.x, v.y, v.z ?? 0),
    );
  }
  isParticlePinned(i: number): boolean {
    return (this.pinned[i] ?? 0) !== 0;
  }
  setParticlePinned(i: number, pinned: boolean): void {
    if (i >= 0 && i < this.pinned.length) this.pinned[i] = pinned ? 1 : 0;
    this.world.updateSoftBodyOp(this, { op: 'setParticlePinned', index: i, pinned });
  }
  setParticleKinematicTarget(i: number, p: { x: number; y: number; z?: number }): void {
    const b = i * 3;
    if (b + 2 < this.positions.length) {
      this.positions[b] = p.x;
      this.positions[b + 1] = p.y;
      this.positions[b + 2] = p.z ?? 0;
    }
    this.world.updateSoftBodyOp(
      this,
      { op: 'setParticleKinematicTarget', index: i },
      Float32Array.of(p.x, p.y, p.z ?? 0),
    );
  }
  clearParticleKinematicTarget(i: number): void {
    this.world.updateSoftBodyOp(this, { op: 'clearParticleKinematicTarget', index: i });
  }
  applyImpulse(imp: { x: number; y: number; z?: number }, wakeUp = true): void {
    if (wakeUp) this.sleeping = false;
    this.velocitiesDirty = true;
    this.world.updateSoftBodyOp(
      this,
      { op: 'applyImpulse', wakeUp },
      Float32Array.of(imp.x, imp.y, imp.z ?? 0),
    );
  }
  applyImpulseAtPoint(
    imp: { x: number; y: number; z?: number },
    pt: { x: number; y: number; z?: number },
    falloff: number,
    wakeUp = true,
  ): void {
    if (wakeUp) this.sleeping = false;
    this.velocitiesDirty = true;
    this.world.updateSoftBodyOp(
      this,
      { op: 'applyImpulseAtPoint', falloff, wakeUp },
      Float32Array.of(imp.x, imp.y, imp.z ?? 0, pt.x, pt.y, pt.z ?? 0),
    );
  }
  applyParticleImpulse(i: number, imp: { x: number; y: number; z?: number }, wakeUp = true): void {
    if (wakeUp) this.sleeping = false;
    this.velocitiesDirty = true;
    this.world.updateSoftBodyOp(
      this,
      { op: 'applyParticleImpulse', index: i, wakeUp },
      Float32Array.of(imp.x, imp.y, imp.z ?? 0),
    );
  }
  applyAirImpulses(triangles: Uint32Array, flow: Float32Array): boolean {
    if (!this.valid || flow.length !== 20 || triangles.length % 3 !== 0) return false;
    this.velocitiesDirty = true;
    this.world.updateSoftBodyOp(this, { op: 'applyAirImpulses' }, flow, triangles);
    return true;
  }
  applyParticleImpulses(impulses: Float32Array, wakeUp = true): void {
    if (!this.valid) return;
    if (wakeUp) this.sleeping = false;
    this.velocitiesDirty = true;
    this.world.updateSoftBodyOp(this, { op: 'applyParticleImpulsesDense', wakeUp }, impulses);
  }
  material(): Fxp1SoftBodyMaterial {
    return this.mat;
  }
  setMaterial(mat: Fxp1SoftBodyMaterial): void {
    this.mat = mat;
    this.desc.material = mat;
    this.world.updateSoftBodyOp(this, { op: 'setMaterial', material: mat });
  }
  enableVolumePreservation(enabled: boolean): void {
    this.volumePreservationEnabled = enabled;
    this.desc.volumePreservation = enabled;
    this.world.updateSoftBodyOp(this, { op: 'enableVolumePreservation', enabled });
  }
  setVolumeFactor(factor: number): void {
    this.desc.volumeFactor = factor;
    this.world.updateSoftBodyOp(this, { op: 'setVolumeFactor', factor });
  }
  resetPlasticity(): void {
    this.world.updateSoftBodyOp(this, { op: 'resetPlasticity' });
  }
  attachParticle(particle: number, body: Fxp1RigidBody): void {
    this.world.updateSoftBodyOp(this, {
      op: 'attachParticle',
      particle,
      bodyHandle: body.handle,
    });
  }
  detachParticle(particle: number): void {
    this.world.updateSoftBodyOp(this, { op: 'detachParticle', particle });
  }
  tearEdge(edgeIndex: number): boolean {
    this.topoVersion += 1;
    return this.world.tearSoftBodyEdgeSync(this, edgeIndex);
  }
  pieces(): number[] {
    return [this.handle];
  }
  topologyVersion(): number {
    return this.topoVersion;
  }
  numEdges(): number {
    return (this.edgesBuf.length / 2) | 0;
  }
  numCells(): number {
    return (this.cellsBuf.length / 4) | 0;
  }
  edges(): Uint32Array {
    return Uint32Array.from(this.edgesBuf);
  }
  cells(): Uint32Array {
    return Uint32Array.from(this.cellsBuf);
  }
  boundary(): Uint32Array {
    return Uint32Array.from(this.boundaryBuf);
  }
  edgeRestLength(i: number): number {
    return this.world.readSoftBodyScalarMetric(this, 'edgeRestLength', i);
  }
  edgeStress(i: number): number {
    return this.world.readSoftBodyScalarMetric(this, 'edgeStress', i);
  }
  cellStress(i: number): number {
    return this.world.readSoftBodyScalarMetric(this, 'cellStress', i);
  }
}

export { obbIntersectsObb };
