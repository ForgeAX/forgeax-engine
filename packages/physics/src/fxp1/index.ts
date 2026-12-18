// Rapier-compatible 3D module factory backed by the Zero-WASM FXP1 Native Physics C-ABI.

import { PhysicsError } from '@forgeax/engine-types';
import {
  Fxp1CharacterController,
  Fxp1Collider,
  Fxp1ImpulseJoint,
  Fxp1RigidBody,
  Fxp1SoftBody,
} from './entities.js';
import {
  Fxp1ActiveCollisionTypes,
  Fxp1ActiveEvents,
  Fxp1ActiveHooks,
  Fxp1CoefficientCombineRule,
  Fxp1JointType,
  Fxp1MotorModel,
  Fxp1QueryFilterFlags,
  Fxp1RigidBodyType,
  Fxp1ShapeType,
  Fxp1SoftBodyCellModel,
  Fxp1SoftBodySolver,
  Fxp1SolverFlags,
  Fxp1TriMeshFlags,
} from './enums.js';
import {
  Fxp1Ball,
  Fxp1Capsule,
  Fxp1ColliderDesc,
  Fxp1Compound,
  Fxp1Cone,
  Fxp1ConvexPolyhedron,
  Fxp1Cuboid,
  Fxp1Cylinder,
  Fxp1EventQueue,
  Fxp1HalfSpace,
  Fxp1Heightfield,
  Fxp1JointData,
  Fxp1Polyline,
  Fxp1Ray,
  Fxp1RigidBodyDesc,
  Fxp1RoundCone,
  Fxp1RoundConvexPolyhedron,
  Fxp1RoundCuboid,
  Fxp1RoundCylinder,
  Fxp1SdpMatrix3,
  Fxp1Segment,
  Fxp1SharedShape,
  Fxp1Triangle,
  Fxp1TriMesh,
  Fxp1Voxels,
} from './shapes-and-descs.js';
import { Fxp1SoftBodyDesc, Fxp1SoftBodyMaterial } from './soft-body.js';
import {
  Fxp1World,
  type Fxp1WorldInitOptions,
  isFxp1World,
  type PhysicsHooksLike,
} from './world.js';

export interface Fxp1WorldConstructor {
  new (gravity: { x: number; y: number; z?: number }, options?: Fxp1WorldInitOptions): Fxp1World;
  restoreSnapshot(data: Uint8Array): Fxp1World;
}

export function createFxp1RapierModule(dim: 3 = 3) {
  if ((dim as number) !== 3) {
    throw PhysicsError.fromDetail(
      '3D physics dimension (dim === 3)',
      { code: 'invalid-body-config', field: 'dim', value: dim },
      '2D physics (World2D / rapier2d) was retired in Engine v5; use 3D physics instead.',
    );
  }
  class BoundFxp1World extends Fxp1World {
    constructor(gravity: { x: number; y: number; z?: number }, options?: Fxp1WorldInitOptions) {
      super(3, gravity, options);
    }

    static override restoreSnapshot(data: Uint8Array): Fxp1World {
      return Fxp1World.restoreSnapshot(data);
    }
  }

  const mod = {
    isFxp1Module: true as const,
    dim,
    init: async () => {},
    version: () => '0.36.0-fxp1-native',
    reserveMemory: (_bytes?: number) => {},
    World: BoundFxp1World as Fxp1WorldConstructor,
    RigidBody: Fxp1RigidBody,
    RigidBodyDesc: Fxp1RigidBodyDesc,
    Collider: Fxp1Collider,
    ColliderDesc: Fxp1ColliderDesc,
    ImpulseJoint: Fxp1ImpulseJoint,
    MultibodyJoint: Fxp1ImpulseJoint,
    SdpMatrix3: Fxp1SdpMatrix3,
    JointData: Fxp1JointData,
    KinematicCharacterController: Fxp1CharacterController,
    SoftBody: Fxp1SoftBody,
    SoftBodyDesc: Fxp1SoftBodyDesc,
    SoftBodyMaterial: Fxp1SoftBodyMaterial,
    EventQueue: Fxp1EventQueue,
    Ray: Fxp1Ray,
    Ball: Fxp1Ball,
    Cuboid: Fxp1Cuboid,
    RoundCuboid: Fxp1RoundCuboid,
    Capsule: Fxp1Capsule,
    Cylinder: Fxp1Cylinder,
    RoundCylinder: Fxp1RoundCylinder,
    Cone: Fxp1Cone,
    RoundCone: Fxp1RoundCone,
    Segment: Fxp1Segment,
    Triangle: Fxp1Triangle,
    Polyline: Fxp1Polyline,
    HalfSpace: Fxp1HalfSpace,
    ConvexPolyhedron: Fxp1ConvexPolyhedron,
    RoundConvexPolyhedron: Fxp1RoundConvexPolyhedron,
    TriMesh: Fxp1TriMesh,
    Heightfield: Fxp1Heightfield,
    Voxels: Fxp1Voxels,
    Compound: Fxp1Compound,
    SharedShape: Fxp1SharedShape,
    RigidBodyType: Fxp1RigidBodyType,
    ShapeType: Fxp1ShapeType,
    JointType: Fxp1JointType,
    MotorModel: Fxp1MotorModel,
    ActiveEvents: Fxp1ActiveEvents,
    ActiveHooks: Fxp1ActiveHooks,
    SolverFlags: Fxp1SolverFlags,
    QueryFilterFlags: Fxp1QueryFilterFlags,
    ActiveCollisionTypes: Fxp1ActiveCollisionTypes,
    TriMeshFlags: Fxp1TriMeshFlags,
    CoefficientCombineRule: Fxp1CoefficientCombineRule,
    SoftBodyCellModel: Fxp1SoftBodyCellModel,
    SoftBodySolver: Fxp1SoftBodySolver,
  };
  return Object.freeze(mod);
}

export type Fxp1RapierModule = ReturnType<typeof createFxp1RapierModule>;

let cached3D: Fxp1RapierModule | undefined;

export function getFxp1Rapier3DModule(): Fxp1RapierModule {
  cached3D ??= createFxp1RapierModule(3);
  return cached3D;
}

export { Fxp1World, type Fxp1WorldInitOptions, isFxp1World, type PhysicsHooksLike };
