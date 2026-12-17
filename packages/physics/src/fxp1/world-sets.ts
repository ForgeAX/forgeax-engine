// Rapier-compatible BodySet, ColliderSet, ImpulseJointSet, SoftBodySet,
// and IntegrationParameters containers for Fxp1World.

import type { Fxp1Collider, Fxp1ImpulseJoint, Fxp1RigidBody, Fxp1SoftBody } from './entities.js';
import {
  type Fxp1AnyShape,
  Fxp1Heightfield,
  Fxp1SharedShape,
  type Fxp1Vec3,
  normVec3,
} from './shapes-and-descs.js';

export class Fxp1BodySet {
  readonly map = new Map<number, Fxp1RigidBody>();

  len(): number {
    return this.map.size;
  }

  contains(handle: number): boolean {
    return this.map.has(handle);
  }

  get(handle: number): Fxp1RigidBody | null {
    return this.map.get(handle) ?? null;
  }

  forEach(cb: (body: Fxp1RigidBody) => void): void {
    for (const body of this.map.values()) cb(body);
  }
}

export interface SharedGeometryHost {
  readonly dim: 2 | 3;
  allocHandle(): number;
  emitUpsertSharedGeometry(geometry: number, shape: Fxp1AnyShape): void;
  emitWriteSharedHeightfield(geometry: number, indices: Uint32Array, values: Float32Array): void;
  emitReleaseSharedGeometry(geometry: number): void;
  emitColliderUpdate(collider: Fxp1Collider): void;
}

export class Fxp1ColliderSet {
  readonly map = new Map<number, Fxp1Collider>();
  readonly sharedGeometries = new Map<number, Fxp1AnyShape>();
  readonly raw = {
    coIndices: (_handle: number): Uint32Array | undefined => undefined,
  };
  private readonly host: SharedGeometryHost;

  constructor(host: SharedGeometryHost) {
    this.host = host;
  }

  len(): number {
    return this.map.size;
  }

  contains(handle: number): boolean {
    return this.map.has(handle);
  }

  get(handle: number): Fxp1Collider | null {
    return this.map.get(handle) ?? null;
  }

  forEach(cb: (collider: Fxp1Collider) => void): void {
    for (const col of this.map.values()) cb(col);
  }

  createSharedGeometry(shape: Fxp1AnyShape): number {
    const id = this.host.allocHandle();
    this.sharedGeometries.set(id, shape);
    this.host.emitUpsertSharedGeometry(id, shape);
    return id;
  }

  replaceSharedGeometry(geometry: number, shape: Fxp1AnyShape): boolean {
    if (!this.sharedGeometries.has(geometry)) return false;
    this.sharedGeometries.set(geometry, shape);
    this.host.emitUpsertSharedGeometry(geometry, shape);
    for (const col of this.map.values()) {
      if (col.sharedGeometry() === geometry) col.clearShapeCache();
    }
    return true;
  }

  bindSharedGeometry(
    colliderHandle: number,
    geometry: number,
    scale: { x: number; y: number; z?: number },
  ): boolean {
    const col = this.map.get(colliderHandle);
    if (!col?.valid || !this.sharedGeometries.has(geometry)) return false;
    const sx = scale.x;
    const sy = scale.y;
    const sz = this.host.dim === 2 ? 1 : (scale.z ?? 1);
    if (
      !Number.isFinite(sx) ||
      sx <= 0 ||
      !Number.isFinite(sy) ||
      sy <= 0 ||
      !Number.isFinite(sz) ||
      sz <= 0
    ) {
      return false;
    }
    col.desc.shape = new Fxp1SharedShape(geometry, normVec3({ x: sx, y: sy, z: sz }));
    col.clearShapeCache();
    this.host.emitColliderUpdate(col);
    return true;
  }

  writeSharedHeightfield(geometry: number, indices: Uint32Array, values: Float32Array): boolean {
    const existing = this.sharedGeometries.get(geometry);
    if (!existing) return false;
    if (existing instanceof Fxp1Heightfield) {
      const n = Math.min(indices.length, values.length);
      for (let i = 0; i < n; i++) {
        const idx = indices[i] as number;
        if (idx >= existing.heights.length) return false;
      }
      for (let i = 0; i < n; i++) {
        existing.heights[indices[i] as number] = values[i] as number;
      }
    }
    this.host.emitWriteSharedHeightfield(geometry, indices, values);
    for (const col of this.map.values()) {
      if (col.sharedGeometry() === geometry) col.clearShapeCache();
    }
    return true;
  }

  removeSharedGeometry(geometry: number): boolean {
    if (!this.sharedGeometries.has(geometry)) return false;
    for (const col of this.map.values()) {
      if (col.sharedGeometry() === geometry) return false;
    }
    this.sharedGeometries.delete(geometry);
    this.host.emitReleaseSharedGeometry(geometry);
    return true;
  }

  resolveSharedShape(geometry: number, _scale: Fxp1Vec3): Fxp1AnyShape | undefined {
    return this.sharedGeometries.get(geometry);
  }
}

export class Fxp1ImpulseJointSet {
  readonly map = new Map<number, Fxp1ImpulseJoint>();

  len(): number {
    return this.map.size;
  }

  contains(handle: number): boolean {
    return this.map.has(handle);
  }

  get(handle: number): Fxp1ImpulseJoint | null {
    return this.map.get(handle) ?? null;
  }

  forEach(cb: (joint: Fxp1ImpulseJoint) => void): void {
    for (const j of this.map.values()) cb(j);
  }

  forEachJointHandleAttachedToRigidBody(
    bodyHandle: number,
    cb: (jointHandle: number) => void,
  ): void {
    for (const j of this.map.values()) {
      if (j.valid && (j.body1Handle === bodyHandle || j.body2Handle === bodyHandle)) {
        cb(j.handle);
      }
    }
  }
}

export class Fxp1MultibodyJointSet {
  readonly map = new Map<number, Fxp1ImpulseJoint>();

  len(): number {
    return this.map.size;
  }

  contains(handle: number): boolean {
    return this.map.has(handle);
  }

  get(handle: number): Fxp1ImpulseJoint | null {
    return this.map.get(handle) ?? null;
  }

  forEach(cb: (joint: Fxp1ImpulseJoint) => void): void {
    for (const j of this.map.values()) cb(j);
  }

  forEachJointHandleAttachedToRigidBody(
    bodyHandle: number,
    cb: (jointHandle: number) => void,
  ): void {
    for (const j of this.map.values()) {
      if (j.valid && (j.body1Handle === bodyHandle || j.body2Handle === bodyHandle)) {
        cb(j.handle);
      }
    }
  }
}

export class Fxp1SoftBodySet {
  readonly map = new Map<number, Fxp1SoftBody>();

  len(): number {
    return this.map.size;
  }

  contains(handle: number): boolean {
    return this.map.has(handle);
  }

  get(handle: number): Fxp1SoftBody | null {
    return this.map.get(handle) ?? null;
  }

  forEach(cb: (soft: Fxp1SoftBody) => void): void {
    for (const sb of this.map.values()) cb(sb);
  }
}

export class Fxp1IntegrationParameters {
  private stepDt = 1 / 60;
  private solverIterationsCount = 4;
  private readonly onChanged: () => void;

  constructor(onChanged: () => void) {
    this.onChanged = onChanged;
  }

  get dt(): number {
    return this.stepDt;
  }
  set dt(v: number) {
    if (Number.isFinite(v) && v >= 0 && v !== this.stepDt) {
      this.stepDt = v;
      this.onChanged();
    }
  }

  get numSolverIterations(): number {
    return this.solverIterationsCount;
  }
  set numSolverIterations(v: number) {
    const next = Math.max(1, Math.min(256, v | 0));
    if (next !== this.solverIterationsCount) {
      this.solverIterationsCount = next;
      this.onChanged();
    }
  }

  setImmediate(dt: number, numSolverIterations: number): void {
    this.stepDt = dt;
    this.solverIterationsCount = numSolverIterations;
  }

  predictionDistance(): number {
    return 0.002;
  }
}

function shapeLocalHalfExtents(shape: Fxp1AnyShape): [number, number, number] | null {
  if (shape.type === 'shared') return null;
  if ('halfExtents' in shape) {
    const h = shape.halfExtents;
    const br = 'borderRadius' in shape ? shape.borderRadius : 0;
    return [Math.abs(h.x) + br, Math.abs(h.y) + br, Math.abs(h.z) + br];
  }
  if ('radius' in shape) {
    const r = Math.abs(shape.radius) + ('borderRadius' in shape ? shape.borderRadius : 0);
    const hh = 'halfHeight' in shape ? Math.abs(shape.halfHeight) + r : r;
    return [r, hh, r];
  }
  if ('vertices' in shape && shape.vertices instanceof Float32Array) {
    let mx = 0;
    let my = 0;
    let mz = 0;
    const v = shape.vertices;
    for (let i = 0; i + 2 < v.length; i += 3) {
      const vx = Math.abs(v[i] as number);
      const vy = Math.abs(v[i + 1] as number);
      const vz = Math.abs(v[i + 2] as number);
      if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) return null;
      if (vx > mx) mx = vx;
      if (vy > my) my = vy;
      if (vz > mz) mz = vz;
    }
    return [mx, my, mz];
  }
  return [1, 1, 1];
}

function isFiniteStaticAxis(b: number, c: number, e: number, s: number): boolean {
  if (!Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(e) || !Number.isFinite(s)) {
    return false;
  }
  const center = Math.fround(b + c);
  const half = Math.fround(e * s + 0.08);
  return (
    Number.isFinite(center) &&
    Number.isFinite(half) &&
    Number.isFinite(Math.fround(center + half)) &&
    Number.isFinite(Math.fround(center - half))
  );
}

function hasFiniteStaticColliderBounds(body: Fxp1RigidBody, col: Fxp1Collider): boolean {
  const resolved = col.shape;
  if (resolved.type === 'shared') return false;
  const ext = shapeLocalHalfExtents(resolved);
  if (!ext) return false;
  const bp = body.translation();
  const cp = col.translationWrtParent();
  const scale = col.desc.shape.type === 'shared' ? col.desc.shape.scale : { x: 1, y: 1, z: 1 };
  return (
    isFiniteStaticAxis(bp.x, cp.x, ext[0], Math.abs(scale.x)) &&
    isFiniteStaticAxis(bp.y, cp.y, ext[1], Math.abs(scale.y)) &&
    isFiniteStaticAxis(bp.z, cp.z, ext[2], Math.abs(scale.z))
  );
}

export function evaluateStaticBodyParticipation(
  bodies: Fxp1BodySet,
  colliders: Fxp1ColliderSet,
  handles: ArrayLike<number>,
  enabled: ArrayLike<number>,
  apply: boolean,
): boolean {
  if (handles.length !== enabled.length) return false;
  const seen = new Set<number>();
  const plan: Array<{ body: Fxp1RigidBody; col: Fxp1Collider; en: boolean }> = [];
  for (let i = 0; i < handles.length; i++) {
    const rawFlag = enabled[i] as number;
    const h = handles[i] as number;
    if ((rawFlag !== 0 && rawFlag !== 1) || !Number.isInteger(h) || seen.has(h)) return false;
    seen.add(h);
    const body = bodies.map.get(h);
    if (!body?.valid || !body.isFixed() || body.colliderHandles.length !== 1) return false;
    const col = colliders.map.get(body.colliderHandles[0] as number);
    if (!col?.valid || col.parent()?.handle !== h) return false;
    const en = rawFlag === 1;
    if (en && !hasFiniteStaticColliderBounds(body, col)) return false;
    plan.push({ body, col, en });
  }
  if (apply) {
    for (const item of plan) {
      item.body.setEnabled(item.en);
      item.col.setEnabled(item.en);
    }
  }
  return true;
}
