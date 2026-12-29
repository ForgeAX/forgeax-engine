// @forgeax/engine-physics — physics interface package barrel.
//
// ECS component schemas (RigidBody / Collider / CollidingEntities),
// PhysicsWorld Resource interface, PhysicsErrorCode union.
//
// Dependencies: @forgeax/engine-ecs (Component / event token),
// @forgeax/engine-math (Vec3 / Quat),
// @forgeax/engine-types (type utilities).

export type { PhysicsErrorCode, PhysicsErrorDetail } from '@forgeax/engine-types';
export { PHYSICS_ERROR_HINTS, PhysicsError } from '@forgeax/engine-types';
export { inspectPhysicsCapabilities, type PhysicsCapabilities } from './capabilities.js';
export type { CollisionEventRecord } from './collision-event.js';
export * from './collision-pairs.js';
export type {
  CharacterControllerData,
  ColliderData,
  ColliderShape,
  ColliderSnapshot,
  DeformableData,
  RigidBodyType,
} from './components.js';
export {
  CharacterController,
  Collider,
  ColliderShapeValue,
  CollidingEntities,
  colliderShapeFromF32,
  Deformable,
  RigidBody,
  RigidBodyTypeValue,
  readCharacterController,
  registerPhysicsComponents,
  rigidBodyTypeFromF32,
  snapshotCollider,
  validateAdditionalSolverIterations,
} from './components.js';
export type * from './contact-query.js';
export type {
  DeformableError,
  DeformableErrorCode,
  DeformableStatus,
} from './deformable-status.js';
export * from './derived-physics.js';
export { installPhysicsDomainHooks, physicsStartupPlugin } from './domain-hooks.js';
export * from './fixed-dynamics.js';
export * from './grid-rectangles.js';
export * from './joint.js';
export * from './joint-manager.js';
export * from './managed-joints.js';
export { PhysicsWorldResource } from './physics-world';
export type {
  CharacterSynchronization,
  MoveAndSlideOptions,
  NativePhysicsStepTiming,
  PhysicsSweepError,
  PhysicsWorld,
  RaycastHit,
  RaycastOptions,
  SphereSweepHit,
} from './physics-world.js';
export * from './plugin-factory.js';
export {
  type ClosestPointHit,
  collisionLayers,
  type PhysicsQueryError,
  type PhysicsQueryResult,
  type PhysicsSceneQueries,
  type QueryFilter,
  type QueryHit,
  type QueryPose,
  type QueryShape,
} from './scene-query.js';
export * from './simulation-control.js';
export type {
  SoftBodyAnisotropicWeave,
  SoftBodyCellModelName,
  SoftBodyClearKinematicTargetsDesc,
  SoftBodyClearKinematicTargetsInput,
  SoftBodyClothDesc,
  SoftBodyCreateResult,
  SoftBodyCuboidDesc,
  SoftBodyImpulseDesc,
  SoftBodyImpulseInput,
  SoftBodyKinematicTargetsDesc,
  SoftBodyKinematicTargetsInput,
  SoftBodyMaterialDesc,
  SoftBodyParticleHit,
  SoftBodyParticleImpulsesDesc,
  SoftBodyParticleImpulsesInput,
  SoftBodyParticleSnapshot,
  SoftBodyParticlesResult,
  SoftBodyPickQuery,
  SoftBodyRef,
  SoftBodyShiftDesc,
  SoftBodySolverName,
  SoftBodySpringCoefficients,
  SoftBodyTearEventSnapshot,
  SoftBodyTearEventsResult,
  SoftBodyTetrahedraDesc,
  SoftBodyTopologyResult,
  SoftBodyTopologySnapshot,
  SoftBodyTrimeshDesc,
  SoftBodyVoidResult,
} from './soft-body.js';
export * from './solver-options.js';
export * from './solver-participant.js';
export {
  beginStaticPhysicsGroup,
  type StaticPhysicsGroup,
  type StaticPhysicsGroupOwner,
  type StaticPhysicsResidencyInspection,
  StaticResidencyError,
  type StaticResidencyErrorCode,
  type StaticResidencyStatus,
  type StaticResidentMember,
  supportsStaticPhysicsGroups,
} from './static-residency.js';
export {
  PhysicsSet,
  PhysicsSimulation,
  PhysicsSync,
  PhysicsWriteback as PhysicsWritebackPhase,
} from './system-order';
export { createTerrainHeightfieldSync, type TerrainColliderOwner } from './terrain-heightfield.js';
export type { PhysicsWasmHost } from './wasm-host.js';
