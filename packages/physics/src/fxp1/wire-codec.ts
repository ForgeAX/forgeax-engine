// Exact binary payload encoders for FXP1 commands and FXPQ queries,
// aligned 1:1 byte-for-byte with packages/native-runtime/rust/src/physics/{wire,shapes3d,soft3d,world3d,queries3d,world2d}.rs.

import { FXP1_OP, FXPQ_OP, type Fxp1StreamEncoder } from '../fxp1-binary.js';
import type { NativePhysicsWorldConfig } from '../fxp1-host.js';
import {
  Fxp1JointType,
  Fxp1MotorModel,
  Fxp1QueryFilterFlags,
  Fxp1RigidBodyType,
  Fxp1ShapeType,
  Fxp1SoftBodyCellModel,
  Fxp1SoftBodySolver,
} from './enums.js';
import type {
  Fxp1AnyShape,
  Fxp1Ball,
  Fxp1Capsule,
  Fxp1ColliderDesc,
  Fxp1Compound,
  Fxp1Cone,
  Fxp1ConvexPolyhedron,
  Fxp1Cuboid,
  Fxp1Cylinder,
  Fxp1HalfSpace,
  Fxp1Heightfield,
  Fxp1JointData,
  Fxp1Polyline,
  Fxp1Quat,
  Fxp1RigidBodyDesc,
  Fxp1RoundCone,
  Fxp1RoundConvexPolyhedron,
  Fxp1RoundCuboid,
  Fxp1RoundCylinder,
  Fxp1Segment,
  Fxp1SharedShape,
  Fxp1Triangle,
  Fxp1TriMesh,
  Fxp1Vec3,
  Fxp1Voxels,
} from './shapes-and-descs.js';
import { normUnitQuat } from './shapes-and-descs.js';
import type { Fxp1SoftBodyDesc, Fxp1SoftBodyMaterial } from './soft-body.js';

export const WIRE_SHAPE = {
  CUBOID: 0,
  BALL: 1,
  CAPSULE_Y: 2,
  CYLINDER: 3,
  CONE: 4,
  ROUND_CUBOID: 5,
  ROUND_CYLINDER: 6,
  ROUND_CONE: 7,
  CONVEX_HULL: 8,
  TRIMESH: 9,
  HEIGHTFIELD: 10,
  VOXELS_COORDS: 11,
  VOXELS_REGIONS: 12,
  COMPOUND: 13,
  HALFSPACE: 14,
} as const;

export const WIRE_JOINT = {
  FIXED: 0,
  HINGE: 1,
  SLIDER: 2,
  BALL: 3,
  DISTANCE: 4,
  SPRING: 5,
} as const;

export const WIRE_DEFORM_KIND = {
  CLOTH_GRID: 0,
  TRIMESH: 1,
  TETRAHEDRA: 2,
  CUBOID: 3,
} as const;

export const WIRE_DEFORM_SUBOP = {
  WIND: 0,
  IMPULSE: 1,
  PARTICLE_IMPULSES: 2,
  SET_KINEMATIC_TARGETS: 3,
  CLEAR_KINEMATIC_TARGETS: 4,
  TELEPORT: 5,
  ATTACH_PARTICLES: 6,
  SET_VELOCITIES: 7,
  UPDATE_MATERIAL: 8,
} as const;

const SOFT_TRAILER_MAGIC = 0x53465831; // 'SFX1'

const MAX_FINITE_F32 = 3.4e38;

function finiteF32(v: number, fallback = 0): number {
  if (!Number.isFinite(v)) return fallback;
  if (v > MAX_FINITE_F32) return MAX_FINITE_F32;
  if (v < -MAX_FINITE_F32) return -MAX_FINITE_F32;
  return v;
}

function putShapeHeader(enc: Fxp1StreamEncoder, tag: number, flags = 0): void {
  enc.putU8(tag & 0xff);
  enc.putU8(flags & 0xff);
  enc.putU16(0);
}

function encodeMeshVerticesAsVec3(enc: Fxp1StreamEncoder, verts: Float32Array, dim: 2 | 3): number {
  if (dim === 2 && verts.length % 2 === 0 && verts.length % 3 !== 0) {
    const count = verts.length / 2;
    for (let i = 0; i < count; i++) {
      enc.putF32x3(verts[i * 2] as number, verts[i * 2 + 1] as number, 0);
    }
    return count;
  }
  const count = Math.floor(verts.length / 3);
  enc.putRawF32Elements(verts, count * 3);
  return count;
}

function meshVertexCountForDim(vertices: Float32Array, dim: 2 | 3): number {
  if (dim === 2 && vertices.length % 2 === 0 && vertices.length % 3 !== 0) {
    return vertices.length / 2;
  }
  return Math.floor(vertices.length / 3);
}

function encodeGridOrCompoundShapePayload(
  enc: Fxp1StreamEncoder,
  shape: Fxp1AnyShape,
  dim: 2 | 3,
): void {
  if (shape.type === 'shared') return;
  switch (shape.type) {
    case Fxp1ShapeType.HeightField: {
      const s = shape as Fxp1Heightfield;
      putShapeHeader(enc, WIRE_SHAPE.HEIGHTFIELD, 0);
      if (dim === 2 || s.is2D) {
        enc.putU32(s.heights.length >>> 0);
        enc.putU32(1);
        enc.putF32x3(s.scale.x, s.scale.y, 1);
        enc.putRawF32Elements(s.heights, s.heights.length);
      } else {
        const matRows = (s.nrows + 1) >>> 0;
        const matCols = (s.ncols + 1) >>> 0;
        enc.putU32(matRows);
        enc.putU32(matCols);
        enc.putF32x3(s.scale.x, s.scale.y, s.scale.z);
        enc.putRawF32Elements(s.heights, matRows * matCols);
      }
      return;
    }
    case Fxp1ShapeType.Voxels: {
      const s = shape as Fxp1Voxels;
      const vz = dim === 2 ? 1 : s.voxelSize.z || 1;
      if (s.regions && s.regions.length >= 6) {
        const rcount = Math.floor(s.regions.length / 6);
        putShapeHeader(enc, WIRE_SHAPE.VOXELS_REGIONS, 0);
        enc.putF32x3(s.voxelSize.x, s.voxelSize.y, vz);
        enc.putU32(rcount >>> 0);
        enc.putRawI32Elements(s.regions, rcount * 6);
        return;
      }
      const coords = s.data;
      const vcount = Math.floor(coords.length / 3);
      putShapeHeader(enc, WIRE_SHAPE.VOXELS_COORDS, 0);
      enc.putF32x3(s.voxelSize.x, s.voxelSize.y, vz);
      enc.putU32(vcount >>> 0);
      enc.putRawI32Elements(coords, vcount * 3);
      return;
    }
    case Fxp1ShapeType.Compound: {
      const s = shape as Fxp1Compound;
      const n = s.shapes.length;
      putShapeHeader(enc, WIRE_SHAPE.COMPOUND, 0);
      enc.putU32(n >>> 0);
      for (let i = 0; i < n; i++) {
        const pos = s.positions[i] ?? { x: 0, y: 0, z: 0 };
        const q = normUnitQuat(s.rotations[i]);
        enc.putF32x3(pos.x, pos.y, pos.z);
        enc.putF32x4(q.x, q.y, q.z, q.w);
        encodeShapePayload(enc, s.shapes[i] as Fxp1AnyShape, dim);
      }
      return;
    }
    default:
      return;
  }
}

function encodeMeshOrPolyShapePayload(
  enc: Fxp1StreamEncoder,
  shape: Fxp1AnyShape,
  dim: 2 | 3,
): void {
  if (shape.type === 'shared') return;
  switch (shape.type) {
    case Fxp1ShapeType.ConvexPolyhedron: {
      const s = shape as Fxp1ConvexPolyhedron;
      putShapeHeader(enc, WIRE_SHAPE.CONVEX_HULL, 0);
      enc.putU32(meshVertexCountForDim(s.vertices, dim) >>> 0);
      encodeMeshVerticesAsVec3(enc, s.vertices, dim);
      return;
    }
    case Fxp1ShapeType.RoundConvexPolyhedron: {
      const s = shape as Fxp1RoundConvexPolyhedron;
      putShapeHeader(enc, WIRE_SHAPE.CONVEX_HULL, 1);
      enc.putU32(meshVertexCountForDim(s.vertices, dim) >>> 0);
      enc.putF32(s.borderRadius);
      encodeMeshVerticesAsVec3(enc, s.vertices, dim);
      return;
    }
    case Fxp1ShapeType.TriMesh: {
      const s = shape as Fxp1TriMesh;
      const tcount = Math.floor(s.indices.length / 3);
      putShapeHeader(enc, WIRE_SHAPE.TRIMESH, s.flags & 0x7f);
      enc.putU32(meshVertexCountForDim(s.vertices, dim) >>> 0);
      enc.putU32(tcount >>> 0);
      encodeMeshVerticesAsVec3(enc, s.vertices, dim);
      enc.putRawU32Elements(s.indices, tcount * 3);
      return;
    }
    case Fxp1ShapeType.Segment: {
      const s = shape as Fxp1Segment;
      putShapeHeader(enc, WIRE_SHAPE.TRIMESH, 128);
      enc.putU32(2);
      enc.putU32(1);
      enc.putF32x3(s.a.x, s.a.y, s.a.z);
      enc.putF32x3(s.b.x, s.b.y, s.b.z);
      enc.putU32(0);
      enc.putU32(1);
      enc.putU32(0);
      return;
    }
    case Fxp1ShapeType.Polyline: {
      const s = shape as Fxp1Polyline;
      const vcount = Math.floor(s.vertices.length / 3);
      const segCount = Math.floor(s.indices.length / 2);
      putShapeHeader(enc, WIRE_SHAPE.TRIMESH, 128);
      enc.putU32(vcount >>> 0);
      enc.putU32(segCount >>> 0);
      enc.putRawF32Elements(s.vertices, vcount * 3);
      for (let i = 0; i < segCount; i++) {
        enc.putU32((s.indices[i * 2] as number) >>> 0);
        enc.putU32((s.indices[i * 2 + 1] as number) >>> 0);
        enc.putU32(0);
      }
      return;
    }
    case Fxp1ShapeType.Triangle: {
      const s = shape as Fxp1Triangle;
      putShapeHeader(enc, WIRE_SHAPE.TRIMESH, 0);
      enc.putU32(3);
      enc.putU32(1);
      enc.putF32x3(s.a.x, s.a.y, s.a.z);
      enc.putF32x3(s.b.x, s.b.y, s.b.z);
      enc.putF32x3(s.c.x, s.c.y, s.c.z);
      enc.putU32(0);
      enc.putU32(1);
      enc.putU32(2);
      return;
    }
    default:
      encodeGridOrCompoundShapePayload(enc, shape, dim);
      return;
  }
}

export function encodeShapePayload(
  enc: Fxp1StreamEncoder,
  shape: Fxp1AnyShape,
  dim: 2 | 3 = 3,
): void {
  if (shape.type === 'shared') {
    putShapeHeader(enc, WIRE_SHAPE.BALL, 0);
    enc.putF32(0.5);
    return;
  }
  switch (shape.type) {
    case Fxp1ShapeType.Cuboid: {
      const s = shape as Fxp1Cuboid;
      putShapeHeader(enc, WIRE_SHAPE.CUBOID, 0);
      enc.putF32x3(s.halfExtents.x, s.halfExtents.y, dim === 2 ? 0.5 : s.halfExtents.z);
      return;
    }
    case Fxp1ShapeType.Ball: {
      const s = shape as Fxp1Ball;
      putShapeHeader(enc, WIRE_SHAPE.BALL, 0);
      enc.putF32(s.radius);
      return;
    }
    case Fxp1ShapeType.Capsule: {
      const s = shape as Fxp1Capsule;
      putShapeHeader(enc, WIRE_SHAPE.CAPSULE_Y, 0);
      enc.putF32(s.halfHeight);
      enc.putF32(s.radius);
      return;
    }
    case Fxp1ShapeType.Cylinder: {
      const s = shape as Fxp1Cylinder;
      putShapeHeader(enc, WIRE_SHAPE.CYLINDER, 0);
      enc.putF32(s.halfHeight);
      enc.putF32(s.radius);
      return;
    }
    case Fxp1ShapeType.Cone: {
      const s = shape as Fxp1Cone;
      putShapeHeader(enc, WIRE_SHAPE.CONE, 0);
      enc.putF32(s.halfHeight);
      enc.putF32(s.radius);
      return;
    }
    case Fxp1ShapeType.RoundCuboid: {
      const s = shape as Fxp1RoundCuboid;
      putShapeHeader(enc, WIRE_SHAPE.ROUND_CUBOID, 0);
      enc.putF32x3(s.halfExtents.x, s.halfExtents.y, dim === 2 ? 0.5 : s.halfExtents.z);
      enc.putF32(s.borderRadius);
      return;
    }
    case Fxp1ShapeType.RoundCylinder: {
      const s = shape as Fxp1RoundCylinder;
      putShapeHeader(enc, WIRE_SHAPE.ROUND_CYLINDER, 0);
      enc.putF32(s.halfHeight);
      enc.putF32(s.radius);
      enc.putF32(s.borderRadius);
      return;
    }
    case Fxp1ShapeType.RoundCone: {
      const s = shape as Fxp1RoundCone;
      putShapeHeader(enc, WIRE_SHAPE.ROUND_CONE, 0);
      enc.putF32(s.halfHeight);
      enc.putF32(s.radius);
      enc.putF32(s.borderRadius);
      return;
    }
    case Fxp1ShapeType.HalfSpace: {
      const s = shape as Fxp1HalfSpace;
      putShapeHeader(enc, WIRE_SHAPE.HALFSPACE, 0);
      enc.putF32x3(s.normal.x, s.normal.y, s.normal.z);
      return;
    }
    default:
      encodeMeshOrPolyShapePayload(enc, shape, dim);
      return;
  }
}
export function encodeSetWorldConfig(
  enc: Fxp1StreamEncoder,
  config: NativePhysicsWorldConfig,
): void {
  const hdr = enc.beginRecord(FXP1_OP.SET_WORLD_CONFIG, 1);
  enc.putRawUtf8(JSON.stringify(config));
  enc.endRecord(hdr);
}

export function mapRapierBodyTypeToWireTag(rapierType: number): number {
  switch (rapierType) {
    case Fxp1RigidBodyType.Fixed:
      return 0;
    case Fxp1RigidBodyType.KinematicPositionBased:
      return 2;
    case Fxp1RigidBodyType.KinematicVelocityBased:
      return 3;
    default:
      return 1; // Dynamic
  }
}

function computeRigidBodyAxesMask(desc: Fxp1RigidBodyDesc): number {
  return (
    (desc.translationsEnabled[0] ? 1 : 0) |
    (desc.translationsEnabled[1] ? 2 : 0) |
    (desc.translationsEnabled[2] ? 4 : 0) |
    (desc.rotationsEnabled[0] ? 8 : 0) |
    (desc.rotationsEnabled[1] ? 16 : 0) |
    (desc.rotationsEnabled[2] ? 32 : 0)
  );
}

function encodeRigidBodyExtendedMassProps(
  enc: Fxp1StreamEncoder,
  extMode: number,
  desc: Fxp1RigidBodyDesc,
): void {
  const mp = desc.additionalMassProps;
  const com = mp?.centerOfMass ?? { x: 0, y: 0, z: 0 };
  const iner = mp?.principalAngularInertia ?? { x: 0, y: 0, z: 0 };
  const fr = normUnitQuat(mp?.angularInertiaLocalFrame);
  enc.putU32(extMode >>> 0);
  enc.putF32x3(com.x, com.y, com.z);
  enc.putF32x3(iner.x, iner.y, iner.z);
  enc.putF32x4(fr.x, fr.y, fr.z, fr.w);
}

export function encodeUpsertRigidBody(
  enc: Fxp1StreamEncoder,
  bodyHandle: number,
  desc: Fxp1RigidBodyDesc,
  wakeUp = true,
  preservePoseVel = false,
  massModeOverride = 0,
  forceUseMass = false,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPSERT_RIGID_BODY);
  enc.putU32(bodyHandle >>> 0);
  enc.putU8(mapRapierBodyTypeToWireTag(desc.status));
  const mp = desc.additionalMassProps;
  const hasProps = mp !== undefined;
  const explicitMass = mp ? mp.mass : desc.additionalMass;
  const useMass = forceUseMass || hasProps || desc.additionalMass > 0;
  const extMode = (hasProps ? 1 : 0) | (massModeOverride & 3);
  const bodyFlags =
    (desc.enabled ? 1 : 0) |
    (desc.ccdEnabled ? 2 : 0) |
    (desc.canSleep ? 4 : 0) |
    (desc.sleeping ? 8 : 0) |
    (wakeUp && !desc.sleeping ? 16 : 0) |
    (useMass ? 32 : 0) |
    (preservePoseVel ? 64 : 0) |
    (extMode !== 0 ? 128 : 0);
  enc.putU8(bodyFlags);
  enc.putU8(computeRigidBodyAxesMask(desc));
  enc.putI8(Math.max(-127, Math.min(127, desc.dominanceGroup | 0)));
  enc.putF32x3(desc.translation.x, desc.translation.y, desc.translation.z);
  const q = normUnitQuat(desc.rotation);
  enc.putF32x4(q.x, q.y, q.z, q.w);
  enc.putF32x3(desc.linvel.x, desc.linvel.y, desc.linvel.z);
  enc.putF32x3(desc.angvel.x, desc.angvel.y, desc.angvel.z);
  enc.putF32(Math.max(0, finiteF32(desc.linearDamping, 0)));
  enc.putF32(Math.max(0, finiteF32(desc.angularDamping, 0)));
  enc.putF32(finiteF32(desc.gravityScale, 1));
  enc.putF32(Math.max(0, finiteF32(explicitMass, 0)));
  enc.putU32(Math.max(0, desc.additionalSolverIterations | 0) >>> 0);
  enc.putF32(Math.max(0, finiteF32(desc.softCcdPrediction, 0)));
  if (extMode !== 0) encodeRigidBodyExtendedMassProps(enc, extMode, desc);
  enc.endRecord(hdr);
}
export function encodeRemoveRigidBody(enc: Fxp1StreamEncoder, bodyHandle: number): void {
  const hdr = enc.beginRecord(FXP1_OP.REMOVE_RIGID_BODY);
  enc.putU32(bodyHandle >>> 0);
  enc.endRecord(hdr);
}

export const POSE_VEL_MASK = {
  SET_POSITION: 1,
  SET_NEXT_KINEMATIC_POSITION: 2,
  SET_LINVEL: 4,
  SET_ANGVEL: 8,
  WAKE: 16,
  SLEEP: 32,
  RESET_FORCES: 64,
} as const;

export function encodeSetBodyPoseVelItem(
  enc: Fxp1StreamEncoder,
  bodyHandle: number,
  mask: number,
  px: number,
  py: number,
  pz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  lx: number,
  ly: number,
  lz: number,
  ax: number,
  ay: number,
  az: number,
): void {
  enc.putU32(bodyHandle >>> 0);
  enc.putU32(mask >>> 0);
  enc.putF32x3(px, py, pz);
  const n2 = qx * qx + qy * qy + qz * qz + qw * qw;
  if (n2 > 1e-12 && Number.isFinite(n2)) {
    enc.putF32x4(qx, qy, qz, qw);
  } else {
    enc.putF32x4(0, 0, 0, 1);
  }
  enc.putF32x3(lx, ly, lz);
  enc.putF32x3(ax, ay, az);
}

export function encodeApplyForceItem(
  enc: Fxp1StreamEncoder,
  bodyHandle: number,
  kind: number,
  wakeUp: boolean,
  vx: number,
  vy: number,
  vz: number,
  px: number,
  py: number,
  pz: number,
): void {
  enc.putU32(bodyHandle >>> 0);
  enc.putU8(kind & 0xff);
  enc.putU8(wakeUp ? 1 : 0);
  enc.putU16(0);
  enc.putF32x3(vx, vy, vz);
  enc.putF32x3(px, py, pz);
}

export function encodeUpsertSharedGeometry(
  enc: Fxp1StreamEncoder,
  geometryHandle: number,
  shape: Fxp1AnyShape,
  dim: 2 | 3 = 3,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPSERT_SHARED_GEOMETRY);
  enc.putU32(geometryHandle >>> 0);
  enc.putU32(0); // flags = 0 (full shape create/replace)
  encodeShapePayload(enc, shape, dim);
  enc.endRecord(hdr);
}

export function encodeWriteSharedHeightfield(
  enc: Fxp1StreamEncoder,
  geometryHandle: number,
  indices: Uint32Array,
  values: Float32Array,
): void {
  const count = Math.min(indices.length, values.length);
  const hdr = enc.beginRecord(FXP1_OP.UPSERT_SHARED_GEOMETRY);
  enc.putU32(geometryHandle >>> 0);
  enc.putU32(1); // flags = 1 (heightfield sample patch)
  enc.putU32(count >>> 0);
  enc.putRawU32Elements(indices, count);
  enc.putRawF32Elements(values, count);
  enc.endRecord(hdr);
}

export function encodeReleaseSharedGeometry(enc: Fxp1StreamEncoder, geometryHandle: number): void {
  const hdr = enc.beginRecord(FXP1_OP.RELEASE_SHARED_GEOMETRY);
  enc.putU32(geometryHandle >>> 0);
  enc.endRecord(hdr);
}

export function encodeUpdateVoxelRegionDelta(
  enc: Fxp1StreamEncoder,
  targetKey: number,
  targetKind: 0 | 1, // 0 = shared geometry, 1 = collider
  removed: Int32Array,
  added: Int32Array,
): void {
  const remCount = Math.floor(removed.length / 3);
  const addCount = Math.floor(added.length / 3);
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_VOXEL_REGION_DELTA);
  enc.putU32(targetKey >>> 0);
  enc.putU8(targetKind);
  enc.putU8(0);
  enc.putU16(0);
  enc.putU32(remCount >>> 0);
  enc.putU32(addCount >>> 0);
  enc.putRawI32Elements(removed, remCount * 3);
  enc.putRawI32Elements(added, addCount * 3);
  enc.endRecord(hdr);
}

export function encodeUpsertCollider(
  enc: Fxp1StreamEncoder,
  colliderHandle: number,
  parentBodyHandle: number | undefined,
  desc: Fxp1ColliderDesc,
  dim: 2 | 3 = 3,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPSERT_COLLIDER);
  enc.putU32(colliderHandle >>> 0);
  enc.putU32(parentBodyHandle !== undefined ? parentBodyHandle >>> 0 : 0xffffffff);
  const useShared = desc.shape.type === 'shared';
  const explicitMass = desc.massPropsMode === 'mass' || desc.massPropsMode === 'explicit';
  const fullExplicitProps = desc.massPropsMode === 'explicit';
  const cflags =
    (desc.enabled ? 1 : 0) |
    (desc.isSensor ? 2 : 0) |
    (useShared ? 4 : 0) |
    (explicitMass ? 8 : 0) |
    (fullExplicitProps ? 16 : 0);
  enc.putU8(cflags);
  enc.putU8(desc.frictionCombineRule & 0xff);
  enc.putU8(desc.restitutionCombineRule & 0xff);
  enc.putU8(0);
  enc.putU16(desc.activeEvents & 0xffff);
  enc.putU16(desc.activeHooks & 0xffff);
  enc.putU16(desc.activeCollisionTypes & 0xffff);
  enc.putU16(0);
  enc.putF32x3(desc.translation.x, desc.translation.y, desc.translation.z);
  const q = normUnitQuat(desc.rotation);
  enc.putF32x4(q.x, q.y, q.z, q.w);
  if (useShared) {
    const sh = desc.shape as Fxp1SharedShape;
    enc.putF32x3(sh.scale.x, sh.scale.y, dim === 2 ? 1 : sh.scale.z);
  } else {
    enc.putF32x3(1, 1, 1);
  }
  enc.putF32(Math.max(0, finiteF32(desc.friction, 0.5)));
  enc.putF32(Math.max(0, finiteF32(desc.restitution, 0)));
  const densityOrMass = explicitMass ? desc.explicitMass : (desc.density ?? 1.0);
  enc.putF32(Math.max(0, finiteF32(densityOrMass, 1.0)));
  enc.putF32(Math.max(0, finiteF32(desc.contactSkin, 0)));
  enc.putF32(Math.max(0, finiteF32(desc.contactForceEventThreshold, 0)));
  enc.putU32(desc.collisionGroups >>> 0);
  enc.putU32(desc.solverGroups >>> 0);
  if (useShared) {
    enc.putU32((desc.shape as Fxp1SharedShape).geometry >>> 0);
  } else {
    encodeShapePayload(enc, desc.shape, dim);
  }
  if (fullExplicitProps) {
    enc.putF32x3(desc.explicitCom.x, desc.explicitCom.y, desc.explicitCom.z);
    enc.putF32x3(desc.explicitInertia.x, desc.explicitInertia.y, desc.explicitInertia.z);
    const fq = normUnitQuat(desc.explicitInertiaFrame);
    enc.putF32x4(fq.x, fq.y, fq.z, fq.w);
  }
  enc.endRecord(hdr);
}

export function encodeRemoveCollider(enc: Fxp1StreamEncoder, colliderHandle: number): void {
  const hdr = enc.beginRecord(FXP1_OP.REMOVE_COLLIDER);
  enc.putU32(colliderHandle >>> 0);
  enc.endRecord(hdr);
}

function mapJointTypeToWireKind(jointType: number): number {
  switch (jointType) {
    case Fxp1JointType.Fixed:
      return WIRE_JOINT.FIXED;
    case Fxp1JointType.Revolute:
      return WIRE_JOINT.HINGE;
    case Fxp1JointType.Prismatic:
      return WIRE_JOINT.SLIDER;
    case Fxp1JointType.Spherical:
      return WIRE_JOINT.BALL;
    case Fxp1JointType.Rope:
      return WIRE_JOINT.DISTANCE;
    case Fxp1JointType.Spring:
      return WIRE_JOINT.SPRING;
    default:
      return WIRE_JOINT.FIXED;
  }
}

export function encodeUpsertJoint(
  enc: Fxp1StreamEncoder,
  jointHandle: number,
  body1Handle: number,
  body2Handle: number,
  contactsEnabled: boolean,
  data: Fxp1JointData,
  isMultibody = false,
  wakeUp = true,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPSERT_JOINT);
  enc.putU32(jointHandle >>> 0);
  enc.putU32(body1Handle >>> 0);
  enc.putU32(body2Handle >>> 0);
  const wireKind = mapJointTypeToWireKind(data.jointType);
  const forceBased = data.motorModel === Fxp1MotorModel.ForceBased;
  const jflags =
    (contactsEnabled ? 1 : 0) |
    (data.limitsEnabled ? 2 : 0) |
    (forceBased ? 4 : 0) |
    (isMultibody ? 8 : 0) |
    (!wakeUp ? 16 : 0);
  enc.putU8(wireKind);
  enc.putU8(jflags);
  enc.putU8(data.motorMode & 0xff);
  enc.putU8(0);
  enc.putF32x3(data.anchor1.x, data.anchor1.y, data.anchor1.z);
  enc.putF32x3(data.anchor2.x, data.anchor2.y, data.anchor2.z);
  const f1 = normUnitQuat(data.frame1);
  const f2 = normUnitQuat(data.frame2);
  enc.putF32x4(f1.x, f1.y, f1.z, f1.w);
  enc.putF32x4(f2.x, f2.y, f2.z, f2.w);
  const ax1 = data.axis1 ?? data.axis;
  enc.putF32x3(ax1.x, ax1.y, ax1.z);
  const ax2 = data.axis2 ?? ax1;
  enc.putF32x3(ax2.x, ax2.y, ax2.z);

  let limitMin = data.limitsEnabled ? finiteF32(data.limits[0], 0) : 0;
  let limitMax = data.limitsEnabled ? finiteF32(data.limits[1], 0) : 0;
  if (wireKind === WIRE_JOINT.SPRING) {
    limitMin = Math.max(0, finiteF32(data.length, 0));
  } else if (wireKind === WIRE_JOINT.DISTANCE) {
    limitMax = Math.max(0, finiteF32(data.length, 0));
  }
  enc.putF32(limitMin);
  enc.putF32(limitMax);
  enc.putF32(Math.max(0, finiteF32(data.stiffness, 0)));
  enc.putF32(Math.max(0, finiteF32(data.damping, 0)));
  enc.putF32(finiteF32(data.motorTarget, 0));
  enc.putF32(Math.max(0, finiteF32(data.motorStiffness, 0)));
  enc.putF32(Math.max(0, finiteF32(data.motorDamping, 0)));
  const maxForce =
    Number.isFinite(data.motorMaxForce) &&
    data.motorMaxForce > 0 &&
    data.motorMaxForce < MAX_FINITE_F32
      ? data.motorMaxForce
      : 0;
  enc.putF32(maxForce);
  enc.endRecord(hdr);
}

export function encodeUpdateJointDrive(
  enc: Fxp1StreamEncoder,
  jointHandle: number,
  driveMode: 0 | 1 | 2, // 0=off, 1=velocity, 2=position
  forceBased: boolean,
  wakeUp: boolean,
  target: number,
  stiffness: number,
  damping: number,
  maxForce: number,
  axisOverride = 0xff,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_JOINT_DRIVE);
  enc.putU32(jointHandle >>> 0);
  enc.putU8(driveMode);
  enc.putU8(forceBased ? 1 : 0);
  enc.putU8(wakeUp ? 1 : 0);
  enc.putU8(axisOverride & 0xff);
  enc.putF32(finiteF32(target, 0));
  enc.putF32(Math.max(0, finiteF32(stiffness, 0)));
  enc.putF32(Math.max(0, finiteF32(damping, 0)));
  const mf = Number.isFinite(maxForce) && maxForce > 0 && maxForce < MAX_FINITE_F32 ? maxForce : 0;
  enc.putF32(mf);
  enc.endRecord(hdr);
}

export function encodeRemoveJoint(enc: Fxp1StreamEncoder, jointHandle: number): void {
  const hdr = enc.beginRecord(FXP1_OP.REMOVE_JOINT);
  enc.putU32(jointHandle >>> 0);
  enc.endRecord(hdr);
}

function softParamF32(val: number | undefined, fallback: number): number {
  return finiteF32(val === undefined ? fallback : val, fallback);
}

function softBoundedMaxF32(val: number | undefined): number {
  return val !== undefined && Number.isFinite(val) ? val : -1;
}

function computeSoftMaterialFlags(mat: Fxp1SoftBodyMaterial): number {
  const continuum = mat.youngModulus !== undefined;
  return (
    (continuum ? 1 | 32 : 0) |
    (2 | 4 | 8 | 16) |
    (mat.plasticYield !== undefined ? 64 : 0) |
    (mat.edgePlasticYield !== undefined ? 128 : 0) |
    (mat.tearStrain !== undefined ? 256 : 0) |
    (mat.tearForce !== undefined ? 512 : 0)
  );
}

export function encodeSoftMaterialExt(
  enc: Fxp1StreamEncoder,
  mat: Fxp1SoftBodyMaterial | undefined,
): void {
  if (!mat) {
    enc.putU32(0);
    enc.putF32(30);
    enc.putF32(1);
    enc.putF32(15);
    enc.putF32(1);
    enc.putF32(0);
    enc.putF32(0.3);
    enc.putF32(0.2);
    enc.putF32(0);
    enc.putF32(0);
    enc.putF32(0);
    enc.putF32(-1);
    enc.putF32(0);
    enc.putF32(-1);
    enc.putF32(-1);
    enc.putF32(0);
    enc.putF32(0);
    enc.putF32(0);
    enc.putF32(1);
    enc.putU32(4);
    return;
  }
  enc.putU32(computeSoftMaterialFlags(mat) >>> 0);
  enc.putF32(softParamF32(mat.volumeSoftness.naturalFrequency, 30));
  enc.putF32(softParamF32(mat.volumeSoftness.dampingRatio, 1));
  enc.putF32(softParamF32(mat.shapeMatchingSoftness.naturalFrequency, 15));
  enc.putF32(softParamF32(mat.shapeMatchingSoftness.dampingRatio, 1));
  enc.putF32(softParamF32(mat.youngModulus, 0));
  enc.putF32(softParamF32(mat.poissonRatio, 0.3));
  enc.putF32(softParamF32(mat.elasticDampingRatio, 0.2));
  enc.putF32(softParamF32(mat.deformationDamping, 0));
  enc.putF32(softParamF32(mat.plasticYield, 0));
  enc.putF32(softParamF32(mat.plasticCreep, 0));
  enc.putF32(softBoundedMaxF32(mat.plasticMax));
  enc.putF32(softParamF32(mat.edgePlasticYield, 0));
  enc.putF32(softBoundedMaxF32(mat.edgePlasticCreep));
  enc.putF32(softBoundedMaxF32(mat.edgePlasticMax));
  enc.putF32(softParamF32(mat.tearStrain, 0));
  enc.putF32(softParamF32(mat.tearForce, 0));
  enc.putF32(softParamF32(mat.tearSmoothing, 0));
  enc.putF32(softParamF32(mat.interiorStrength, 1));
  enc.putU32(Math.max(0, mat.maxTearsPerStep | 0) >>> 0);
}

function resolveDeformableWireHeader(desc: Fxp1SoftBodyDesc): {
  wireKind: number;
  flags: number;
  cellModelTag: number;
} {
  let wireKind: number = WIRE_DEFORM_KIND.TRIMESH;
  if (desc.kind === 'cloth' && desc.clothSpec) wireKind = WIRE_DEFORM_KIND.CLOTH_GRID;
  else if (desc.kind === 'cuboid' && desc.cuboidSpec) wireKind = WIRE_DEFORM_KIND.CUBOID;
  else if (desc.cells && desc.cells.length >= 4) wireKind = WIRE_DEFORM_KIND.TETRAHEDRA;

  const isFem = desc.solver === Fxp1SoftBodySolver.Fem || desc.solver === 'fem';
  const flags =
    (desc.selfContacts ? 1 : 0) |
    (desc.tensionOnly ? 2 : 0) |
    (desc.volumePreservation ? 4 : 0) |
    (desc.shapeMatching ? 8 : 0) |
    (isFem ? 16 : 0);

  let cellModelTag = 0;
  if (desc.cellModel === Fxp1SoftBodyCellModel.Corotational || desc.cellModel === 'corotational') {
    cellModelTag = 1;
  } else if (
    desc.cellModel === Fxp1SoftBodyCellModel.NeoHookean ||
    desc.cellModel === 'neohookean'
  ) {
    cellModelTag = 2;
  }
  return { wireKind, flags, cellModelTag };
}

function encodeDeformableGeometryBody(
  enc: Fxp1StreamEncoder,
  wireKind: number,
  desc: Fxp1SoftBodyDesc,
): void {
  if (wireKind === WIRE_DEFORM_KIND.CLOTH_GRID && desc.clothSpec) {
    const cs = desc.clothSpec;
    enc.putF32x3(cs.origin.x, cs.origin.y, cs.origin.z);
    enc.putF32x3(cs.du.x, cs.du.y, cs.du.z);
    enc.putF32x3(cs.dv.x, cs.dv.y, cs.dv.z);
    enc.putU32(cs.nu >>> 0);
    enc.putU32(cs.nv >>> 0);
    return;
  }
  if (wireKind === WIRE_DEFORM_KIND.CUBOID && desc.cuboidSpec) {
    const cb = desc.cuboidSpec;
    enc.putF32x3(cb.center.x, cb.center.y, cb.center.z);
    enc.putF32x3(cb.halfExtents.x, cb.halfExtents.y, cb.halfExtents.z);
    enc.putU32(cb.nx >>> 0);
    enc.putU32(cb.ny >>> 0);
    enc.putU32(cb.nz >>> 0);
    return;
  }
  const vcount = Math.floor(desc.vertices.length / 3);
  if (wireKind === WIRE_DEFORM_KIND.TETRAHEDRA && desc.cells) {
    const tetCount = Math.floor(desc.cells.length / 4);
    enc.putU32(vcount >>> 0);
    enc.putU32(tetCount >>> 0);
    enc.putRawF32Elements(desc.vertices, vcount * 3);
    enc.putRawU32Elements(desc.cells, tetCount * 4);
    return;
  }
  const indices = desc.indices ?? new Uint32Array(0);
  const tcount = Math.floor(indices.length / 3);
  enc.putU32(vcount >>> 0);
  enc.putU32(tcount >>> 0);
  enc.putRawF32Elements(desc.vertices, vcount * 3);
  if (tcount > 0) enc.putRawU32Elements(indices, tcount * 3);
}

function encodeDeformableTrailer(
  enc: Fxp1StreamEncoder,
  desc: Fxp1SoftBodyDesc,
  surfaceColliderKey: number,
): void {
  enc.putU32(SOFT_TRAILER_MAGIC);
  enc.putU32(surfaceColliderKey >>> 0);
  enc.putU32(desc.surfaceCollider ? 1 : 0);
  const edgePairs = desc.edges ? Math.floor(desc.edges.length / 2) : 0;
  enc.putU32(edgePairs >>> 0);
  if (edgePairs > 0 && desc.edges) enc.putRawU32Elements(desc.edges, edgePairs * 2);
  const bendPairs = desc.bendEdges ? Math.floor(desc.bendEdges.length / 2) : 0;
  enc.putU32(bendPairs >>> 0);
  if (bendPairs > 0 && desc.bendEdges) enc.putRawU32Elements(desc.bendEdges, bendPairs * 2);
  const idxArr = desc.edgeSoftnessIndices;
  const valArr = desc.edgeSoftnessValues;
  const softOverrides = idxArr && valArr ? Math.min(idxArr.length, valArr.length) : 0;
  enc.putU32(softOverrides >>> 0);
  if (idxArr && valArr) {
    for (let i = 0; i < softOverrides; i++) {
      const sv = valArr[i];
      if (!sv) continue;
      enc.putU32((idxArr[i] as number) >>> 0);
      enc.putF32(finiteF32(sv.naturalFrequency, 30));
      enc.putF32(finiteF32(sv.dampingRatio, 1));
    }
  }
  encodeSoftMaterialExt(enc, desc.material);
}

export function encodeUpsertDeformable(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  desc: Fxp1SoftBodyDesc,
  surfaceColliderKey = 0,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPSERT_DEFORMABLE);
  enc.putU32(softHandle >>> 0);
  const { wireKind, flags, cellModelTag } = resolveDeformableWireHeader(desc);
  enc.putU8(wireKind);
  enc.putU8(flags);
  enc.putU8(cellModelTag);
  enc.putU8(0);

  const edgeSoft = desc.material?.edgeSoftness ??
    desc.softness ?? { naturalFrequency: 30, dampingRatio: 0.2 };
  const bendSoft = desc.material?.bendSoftness;
  enc.putF32(Math.max(0.1, finiteF32(edgeSoft.naturalFrequency, 30)));
  enc.putF32(Math.max(0, finiteF32(edgeSoft.dampingRatio, 0.2)));
  enc.putF32(bendSoft ? Math.max(0, finiteF32(bendSoft.naturalFrequency, 0)) : 0);
  enc.putF32(bendSoft ? Math.max(0, finiteF32(bendSoft.dampingRatio, 0)) : 0);
  enc.putF32(Math.max(1e-5, finiteF32(desc.particleMass, 0.05)));
  enc.putF32(Math.max(1e-4, finiteF32(desc.particleRadius, 0.03)));
  enc.putF32(Math.max(0, finiteF32(desc.linearDamping, 0.05)));
  enc.putF32(finiteF32(desc.gravityScale, 1));
  enc.putF32(Math.max(0, finiteF32(desc.friction, 0.5)));
  enc.putF32(Math.max(0, Math.min(1, finiteF32(desc.restitution, 0))));
  enc.putF32(Math.max(0.05, finiteF32(desc.volumeFactor, 1)));
  enc.putU32(desc.collisionGroups >>> 0);
  enc.putU32(desc.solverGroups >>> 0);

  const pins = desc.pinnedParticles ?? new Uint32Array(0);
  enc.putU32(pins.length >>> 0);
  enc.putRawU32Elements(pins, pins.length);

  encodeDeformableGeometryBody(enc, wireKind, desc);
  encodeDeformableTrailer(enc, desc, surfaceColliderKey);
  enc.endRecord(hdr);
}
export function encodeDeformableAirFlow(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  flow20: Float32Array,
  triangles?: Uint32Array,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.WIND);
  enc.putU8(1); // sub_flags = 1 -> full 20-float SoftAirFlow
  enc.putU16(0);
  enc.putRawF32Elements(flow20, 20);
  if (triangles !== undefined) {
    enc.putU32(triangles.length >>> 0);
    enc.putRawU32Elements(triangles, triangles.length);
  }
  enc.endRecord(hdr);
}

export function encodeDeformableParticleImpulsesDense(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  impulses: Float32Array,
): void {
  const count = Math.floor(impulses.length / 3);
  if (count <= 0) return;
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.PARTICLE_IMPULSES);
  enc.putU8(0);
  enc.putU16(0);
  enc.putU32(count >>> 0);
  enc.putU32(0); // has_indices = 0 (dense)
  enc.putRawF32Elements(impulses, count * 3);
  enc.endRecord(hdr);
}

export function encodeDeformableSetVelocity(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  particleIndex: number,
  vx: number,
  vy: number,
  vz: number,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.SET_VELOCITIES);
  enc.putU8(0);
  enc.putU16(0);
  enc.putU32(1);
  enc.putU32(particleIndex >>> 0);
  enc.putF32x3(vx, vy, vz);
  enc.endRecord(hdr);
}

export function encodeDeformableTeleport(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  modeReset: boolean,
  mat16: ArrayLike<number>,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.TELEPORT);
  enc.putU8(0);
  enc.putU16(0);
  enc.putU32(modeReset ? 1 : 0);
  enc.putRawF32Elements(mat16, 16);
  enc.endRecord(hdr);
}

export function encodeDeformableUpdateMaterial(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  action:
    | { kind: 'volumePreservation'; enabled: boolean }
    | { kind: 'volumeFactor'; factor: number }
    | { kind: 'resetPlasticity' }
    | { kind: 'setMaterial'; material: Fxp1SoftBodyMaterial },
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.UPDATE_MATERIAL);
  enc.putU8(0);
  enc.putU16(0);
  if (action.kind === 'volumePreservation') {
    enc.putU32(1);
    enc.putU32(action.enabled ? 1 : 0);
  } else if (action.kind === 'volumeFactor') {
    enc.putU32(2);
    enc.putF32(Math.max(0.01, finiteF32(action.factor, 1)));
  } else if (action.kind === 'resetPlasticity') {
    enc.putU32(3);
  } else {
    enc.putU32(4);
    const m = action.material;
    enc.putF32(Math.max(0.01, finiteF32(m.edgeSoftness.naturalFrequency, 30)));
    enc.putF32(Math.max(0, finiteF32(m.edgeSoftness.dampingRatio, 1)));
    enc.putF32(Math.max(0, finiteF32(m.bendSoftness.naturalFrequency, 10)));
    enc.putF32(Math.max(0, finiteF32(m.bendSoftness.dampingRatio, 1)));
    encodeSoftMaterialExt(enc, m);
  }
  enc.endRecord(hdr);
}

export function encodeDeformableWind(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  wx: number,
  wy: number,
  wz: number,
  turbulence: number,
  scale: number,
  dt: number,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.WIND);
  enc.putU8(0);
  enc.putU16(0);
  enc.putF32x3(wx, wy, wz);
  enc.putF32(turbulence);
  enc.putF32(scale);
  enc.putF32(dt);
  enc.endRecord(hdr);
}

export function encodeDeformableImpulse(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  ix: number,
  iy: number,
  iz: number,
  hasPoint: boolean,
  px: number,
  py: number,
  pz: number,
  falloffRadius: number,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.IMPULSE);
  enc.putU8(0);
  enc.putU16(0);
  enc.putF32x3(ix, iy, iz);
  enc.putU32(hasPoint ? 1 : 0);
  enc.putF32x3(px, py, pz);
  enc.putF32(falloffRadius);
  enc.endRecord(hdr);
}

export function encodeDeformableParticleImpulse(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  particleIndex: number,
  ix: number,
  iy: number,
  iz: number,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.PARTICLE_IMPULSES);
  enc.putU8(0);
  enc.putU16(0);
  enc.putU32(1); // count = 1
  enc.putU32(1); // has_indices = 1
  enc.putU32(particleIndex >>> 0);
  enc.putF32x3(ix, iy, iz);
  enc.endRecord(hdr);
}

export function encodeDeformableKinematicTarget(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  particleIndex: number,
  hardPosition: boolean,
  px: number,
  py: number,
  pz: number,
  subFlags = 0,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.SET_KINEMATIC_TARGETS);
  enc.putU8(subFlags & 0xff);
  enc.putU16(0);
  enc.putU32(1); // count = 1
  enc.putU32(hardPosition ? 1 : 0);
  enc.putU32(particleIndex >>> 0);
  enc.putF32x3(px, py, pz);
  enc.endRecord(hdr);
}

export function encodeDeformableClearKinematicTarget(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  particleIndex: number,
  unpin: boolean,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.CLEAR_KINEMATIC_TARGETS);
  enc.putU8(0);
  enc.putU16(0);
  if (particleIndex < 0) {
    enc.putU32(0);
    enc.putU32(unpin ? 1 : 0);
  } else {
    enc.putU32(1);
    enc.putU32(unpin ? 1 : 0);
    enc.putU32(particleIndex >>> 0);
  }
  enc.endRecord(hdr);
}

export function encodeDeformableAttachParticle(
  enc: Fxp1StreamEncoder,
  softHandle: number,
  particleIndex: number,
  attach: boolean,
  bodyHandle: number,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPDATE_DEFORMABLE_PARAMS);
  enc.putU32(softHandle >>> 0);
  enc.putU8(WIRE_DEFORM_SUBOP.ATTACH_PARTICLES);
  enc.putU8(0);
  enc.putU16(0);
  enc.putU32(1);
  enc.putU32(attach ? 1 : 0);
  enc.putU32(bodyHandle >>> 0);
  enc.putU32(particleIndex >>> 0);
  enc.endRecord(hdr);
}

export function encodeRemoveDeformable(enc: Fxp1StreamEncoder, softHandle: number): void {
  const hdr = enc.beginRecord(FXP1_OP.REMOVE_DEFORMABLE);
  enc.putU32(softHandle >>> 0);
  enc.endRecord(hdr);
}

export interface KccConfigPayload {
  offset: number;
  maxSlopeClimbAngle: number;
  minSlopeSlideAngle: number;
  slideEnabled: boolean;
  applyImpulsesToDynamicBodies: boolean;
  autostepEnabled: boolean;
  autostepMaxHeight: number;
  autostepMinWidth: number;
  autostepIncludeDynamic: boolean;
  snapEnabled: boolean;
  snapDistance: number;
  characterMass: number | undefined;
  up: Fxp1Vec3;
  normalNudgeFactor: number;
}

export function encodeUpsertKcc(
  enc: Fxp1StreamEncoder,
  entityBodyHandle: number,
  cfg: Readonly<KccConfigPayload>,
): void {
  const hdr = enc.beginRecord(FXP1_OP.UPSERT_KCC);
  enc.putU32(entityBodyHandle >>> 0);
  const hasMass =
    cfg.characterMass !== undefined && Number.isFinite(cfg.characterMass) && cfg.characterMass > 0;
  const flags =
    (cfg.slideEnabled ? 1 : 0) |
    (cfg.applyImpulsesToDynamicBodies ? 2 : 0) |
    (cfg.autostepIncludeDynamic ? 4 : 0) |
    (hasMass ? 8 : 0);
  enc.putU32(flags >>> 0);
  enc.putF32(Math.max(1e-4, finiteF32(cfg.offset, 0.01)));
  enc.putF32(finiteF32(cfg.maxSlopeClimbAngle, Math.PI * 0.25));
  enc.putF32(finiteF32(cfg.minSlopeSlideAngle, Math.PI * 0.25));
  enc.putF32(cfg.autostepEnabled ? Math.max(0, finiteF32(cfg.autostepMaxHeight, 0)) : 0);
  enc.putF32(cfg.autostepEnabled ? Math.max(0, finiteF32(cfg.autostepMinWidth, 0)) : 0);
  enc.putF32(cfg.snapEnabled ? Math.max(0, finiteF32(cfg.snapDistance, 0)) : 0);
  enc.putF32(hasMass ? (cfg.characterMass as number) : 0);
  enc.putF32x3(cfg.up.x, cfg.up.y, cfg.up.z);
  enc.endRecord(hdr);
}

export function encodeRemoveKcc(enc: Fxp1StreamEncoder, entityBodyHandle: number): void {
  const hdr = enc.beginRecord(FXP1_OP.REMOVE_KCC);
  enc.putU32(entityBodyHandle >>> 0);
  enc.endRecord(hdr);
}

export function encodeStep(enc: Fxp1StreamEncoder, dtOverride: number, substeps = 1): void {
  const hdr = enc.beginRecord(FXP1_OP.STEP);
  enc.putF32(finiteF32(dtOverride, -1));
  enc.putU32(substeps >>> 0);
  enc.endRecord(hdr);
}

export function encodeQueryFilterWire(
  enc: Fxp1StreamEncoder,
  rapierFilterFlags: number | undefined,
  filterGroups: number | undefined,
  excludeBodyHandles?: readonly number[],
): void {
  const rf = rapierFilterFlags ?? 0;
  const includeSensors = (rf & Fxp1QueryFilterFlags.EXCLUDE_SENSORS) === 0;
  const excludeFixed = (rf & Fxp1QueryFilterFlags.EXCLUDE_FIXED) !== 0;
  const excludeDynamic = (rf & Fxp1QueryFilterFlags.EXCLUDE_DYNAMIC) !== 0;
  const excludeKinematic = (rf & Fxp1QueryFilterFlags.EXCLUDE_KINEMATIC) !== 0;
  const hasGroups = filterGroups !== undefined;
  const wireFlags =
    (includeSensors ? 1 : 0) |
    (excludeFixed ? 2 : 0) |
    (excludeDynamic ? 4 : 0) |
    (excludeKinematic ? 8 : 0) |
    (hasGroups ? 16 : 0);
  const excl = excludeBodyHandles ?? [];
  enc.putU32(wireFlags >>> 0);
  enc.putU32((filterGroups ?? 0xffffffff) >>> 0);
  enc.putU32(excl.length >>> 0);
  enc.putU32(0);
  for (let i = 0; i < excl.length; i++) {
    enc.putU32((excl[i] as number) >>> 0);
  }
}

export function encodeQueryRaycast(
  enc: Fxp1StreamEncoder,
  all: boolean,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDist: number,
  solid: boolean,
  rapierFilterFlags?: number,
  filterGroups?: number,
  excludeBodyHandles?: readonly number[],
): void {
  const hdr = enc.beginRecord(all ? FXPQ_OP.RAYCAST_ALL : FXPQ_OP.RAYCAST);
  enc.putF32x3(ox, oy, oz);
  enc.putF32x3(dx, dy, dz);
  enc.putF32(Math.max(0, finiteF32(maxDist, MAX_FINITE_F32)));
  enc.putU32(solid ? 1 : 0);
  encodeQueryFilterWire(enc, rapierFilterFlags, filterGroups, excludeBodyHandles);
  enc.endRecord(hdr);
}

export function encodeQueryCastShape(
  enc: Fxp1StreamEncoder,
  pos: Fxp1Vec3,
  rot: Fxp1Quat,
  vel: Fxp1Vec3,
  shape: Fxp1AnyShape,
  maxDist: number,
  stopAtPenetration: boolean,
  dim: 2 | 3,
  rapierFilterFlags?: number,
  filterGroups?: number,
  excludeBodyHandles?: readonly number[],
): void {
  const hdr = enc.beginRecord(FXPQ_OP.CAST_SHAPE);
  enc.putF32x3(pos.x, pos.y, pos.z);
  const q = normUnitQuat(rot);
  enc.putF32x4(q.x, q.y, q.z, q.w);
  enc.putF32x3(vel.x, vel.y, vel.z);
  enc.putF32(Math.max(0, finiteF32(maxDist, MAX_FINITE_F32)));
  enc.putU32(stopAtPenetration ? 1 : 0);
  encodeQueryFilterWire(enc, rapierFilterFlags, filterGroups, excludeBodyHandles);
  encodeShapePayload(enc, shape, dim);
  enc.endRecord(hdr);
}

export function encodeQueryOverlapShape(
  enc: Fxp1StreamEncoder,
  pos: Fxp1Vec3,
  rot: Fxp1Quat,
  shape: Fxp1AnyShape,
  dim: 2 | 3,
  rapierFilterFlags?: number,
  filterGroups?: number,
  excludeBodyHandles?: readonly number[],
): void {
  const hdr = enc.beginRecord(FXPQ_OP.OVERLAP_SHAPE);
  enc.putF32x3(pos.x, pos.y, pos.z);
  const q = normUnitQuat(rot);
  enc.putF32x4(q.x, q.y, q.z, q.w);
  encodeQueryFilterWire(enc, rapierFilterFlags, filterGroups, excludeBodyHandles);
  encodeShapePayload(enc, shape, dim);
  enc.endRecord(hdr);
}

export function encodeQueryClosestPoint(
  enc: Fxp1StreamEncoder,
  px: number,
  py: number,
  pz: number,
  maxDist: number,
  rapierFilterFlags?: number,
  filterGroups?: number,
  excludeBodyHandles?: readonly number[],
): void {
  const hdr = enc.beginRecord(FXPQ_OP.CLOSEST_POINT);
  enc.putF32x3(px, py, pz);
  enc.putF32(Math.max(0, finiteF32(maxDist, MAX_FINITE_F32)));
  encodeQueryFilterWire(enc, rapierFilterFlags, filterGroups, excludeBodyHandles);
  enc.endRecord(hdr);
}

export function encodeQueryPointProjection(
  enc: Fxp1StreamEncoder,
  px: number,
  py: number,
  pz: number,
  solid: boolean,
  rapierFilterFlags?: number,
  filterGroups?: number,
  excludeBodyHandles?: readonly number[],
): void {
  const hdr = enc.beginRecord(FXPQ_OP.POINT_PROJECTION);
  enc.putF32x3(px, py, pz);
  enc.putU32(solid ? 1 : 0);
  encodeQueryFilterWire(enc, rapierFilterFlags, filterGroups, excludeBodyHandles);
  enc.endRecord(hdr);
}

export function encodeQuerySweepSphereAll(
  enc: Fxp1StreamEncoder,
  ox: number,
  oy: number,
  oz: number,
  radius: number,
  dx: number,
  dy: number,
  dz: number,
  maxDist: number,
  rapierFilterFlags?: number,
  filterGroups?: number,
  excludeBodyHandles?: readonly number[],
): void {
  const hdr = enc.beginRecord(FXPQ_OP.SWEEP_SPHERE_ALL);
  enc.putF32x3(ox, oy, oz);
  enc.putF32(Math.max(1e-5, finiteF32(radius, 0.1)));
  enc.putF32x3(dx, dy, dz);
  enc.putF32(Math.max(0, finiteF32(maxDist, MAX_FINITE_F32)));
  encodeQueryFilterWire(enc, rapierFilterFlags, filterGroups, excludeBodyHandles);
  enc.endRecord(hdr);
}

export function encodeQueryContactNeighborsBatch(
  enc: Fxp1StreamEncoder,
  bodyHandles: readonly number[],
  normalFilter?: { direction: Fxp1Vec3; minDot: number },
): void {
  const hdr = enc.beginRecord(FXPQ_OP.CONTACT_NEIGHBORS_BATCH);
  enc.putU32(bodyHandles.length >>> 0);
  enc.putU32(normalFilter ? 1 : 0);
  enc.putF32x3(
    normalFilter?.direction.x ?? 0,
    normalFilter?.direction.y ?? 1,
    normalFilter?.direction.z ?? 0,
  );
  enc.putF32(finiteF32(normalFilter?.minDot ?? 0, 0));
  for (let i = 0; i < bodyHandles.length; i++) {
    enc.putU32((bodyHandles[i] as number) >>> 0);
  }
  enc.endRecord(hdr);
}

export function encodeQueryCurrentContacts(
  enc: Fxp1StreamEncoder,
  bodyHandle: number,
  normalFilter?: { direction: Fxp1Vec3; minDot: number },
): void {
  const hdr = enc.beginRecord(FXPQ_OP.CURRENT_CONTACTS);
  enc.putU32(bodyHandle >>> 0);
  enc.putU32(normalFilter ? 1 : 0);
  enc.putF32x3(
    normalFilter?.direction.x ?? 0,
    normalFilter?.direction.y ?? 1,
    normalFilter?.direction.z ?? 0,
  );
  enc.putF32(finiteF32(normalFilter?.minDot ?? 0, 0));
  enc.endRecord(hdr);
}

export function encodeQueryKccMove(
  enc: Fxp1StreamEncoder,
  entityBodyHandle: number,
  dt: number,
  dx: number,
  dy: number,
  dz: number,
  autoCommit: boolean,
  applyImpulses: boolean,
  rapierFilterFlags?: number,
  filterGroups?: number,
  excludeBodyHandles?: readonly number[],
  explicitColliderHandle?: number,
): void {
  const hdr = enc.beginRecord(FXPQ_OP.KCC_MOVE_AND_SLIDE);
  enc.putU32(entityBodyHandle >>> 0);
  enc.putF32(finiteF32(dt, 0));
  enc.putF32x3(dx, dy, dz);
  const hasCustomFilter =
    rapierFilterFlags !== undefined ||
    filterGroups !== undefined ||
    (excludeBodyHandles !== undefined && excludeBodyHandles.length > 0);
  const hasExplicitCol = explicitColliderHandle !== undefined;
  const moveFlags =
    (autoCommit ? 1 : 0) |
    (applyImpulses ? 2 : 0) |
    (hasCustomFilter ? 4 : 0) |
    8 | // explicitImpulseOverride
    16 | // emitPushedVelocities
    (hasExplicitCol ? 32 : 0);
  enc.putU32(moveFlags >>> 0);
  if (hasCustomFilter) {
    encodeQueryFilterWire(enc, rapierFilterFlags, filterGroups, excludeBodyHandles);
  }
  if (hasExplicitCol) {
    enc.putU32(explicitColliderHandle >>> 0);
  }
  enc.endRecord(hdr);
}

export function encodeQueryDebugLines(enc: Fxp1StreamEncoder, filterBits = 0): void {
  const hdr = enc.beginRecord(FXPQ_OP.DEBUG_LINES);
  enc.putU32(filterBits >>> 0);
  enc.endRecord(hdr);
}

export function encodeQueryReadBodyState(
  enc: Fxp1StreamEncoder,
  bodyHandles: readonly number[],
  extended = false,
): void {
  const hdr = enc.beginRecord(extended ? FXPQ_OP.READ_BODY_EXTENDED : FXPQ_OP.READ_BODY_STATE);
  enc.putU32(bodyHandles.length >>> 0);
  for (let i = 0; i < bodyHandles.length; i++) {
    enc.putU32((bodyHandles[i] as number) >>> 0);
  }
  enc.endRecord(hdr);
}

export function encodeQueryStaticParticipation(
  enc: Fxp1StreamEncoder,
  handles: ArrayLike<number>,
  enabled: ArrayLike<number>,
  apply: boolean,
): void {
  const hdr = enc.beginRecord(FXPQ_OP.STATIC_PARTICIPATION);
  enc.putU32(apply ? 1 : 0);
  enc.putU32(handles.length >>> 0);
  for (let i = 0; i < handles.length; i++) {
    enc.putU32((handles[i] as number) >>> 0);
    enc.putU32((enabled[i] as number) >>> 0);
  }
  enc.endRecord(hdr);
}

export function encodeSetHookOverrides(
  enc: Fxp1StreamEncoder,
  items: ReadonlyArray<{ k1: number; k2: number; kind: 0 | 1; val: number }>,
): void {
  const hdr = enc.beginRecord(FXP1_OP.SET_HOOK_OVERRIDES);
  enc.putU32(items.length >>> 0);
  for (const it of items) {
    enc.putU32(it.k1 >>> 0);
    enc.putU32(it.k2 >>> 0);
    enc.putU32(it.kind >>> 0);
    enc.putI32(it.val | 0);
  }
  enc.endRecord(hdr);
}

export function encodeQueryBodyContactPairs(
  enc: Fxp1StreamEncoder,
  bodyHandle: number,
  filterMask?: number,
  direction?: Fxp1Vec3,
  minimumDot = 0,
): void {
  const hdr = enc.beginRecord(FXPQ_OP.BODY_CONTACT_PAIRS);
  enc.putU32(bodyHandle >>> 0);
  const flags = (filterMask !== undefined ? 1 : 0) | (direction !== undefined ? 2 : 0);
  enc.putU32(flags >>> 0);
  enc.putU32((filterMask ?? 0) >>> 0);
  enc.putF64(direction?.x ?? 0);
  enc.putF64(direction?.y ?? 0);
  enc.putF64(direction?.z ?? 0);
  enc.putF64(Number.isFinite(minimumDot) ? minimumDot : 0);
  enc.endRecord(hdr);
}

export function encodeQueryContactPairManifolds(
  enc: Fxp1StreamEncoder,
  ck1: number,
  ck2: number,
  solver: boolean,
): void {
  const hdr = enc.beginRecord(FXPQ_OP.CONTACT_PAIR_MANIFOLDS);
  enc.putU32(ck1 >>> 0);
  enc.putU32(ck2 >>> 0);
  enc.putU32(solver ? 1 : 0);
  enc.endRecord(hdr);
}

export function encodeQueryIntersectionPair(
  enc: Fxp1StreamEncoder,
  mode: 0 | 1,
  ck1: number,
  ck2 = 0,
): void {
  const hdr = enc.beginRecord(FXPQ_OP.INTERSECTION_PAIR);
  enc.putU32(mode);
  enc.putU32(ck1 >>> 0);
  enc.putU32(ck2 >>> 0);
  enc.endRecord(hdr);
}

export function encodeQuerySoftBodyOp(
  enc: Fxp1StreamEncoder,
  subOp: 1 | 2 | 3,
  softHandle: number,
  arg1 = 0,
  arg2 = 0,
): void {
  const hdr = enc.beginRecord(FXPQ_OP.SOFT_BODY_OP);
  enc.putU32(subOp);
  enc.putU32(softHandle >>> 0);
  if (subOp === 1) {
    enc.putU32(arg1 >>> 0);
  } else if (subOp === 3) {
    enc.putU32(arg1 >>> 0);
    enc.putU32(arg2 >>> 0);
  }
  enc.endRecord(hdr);
}
