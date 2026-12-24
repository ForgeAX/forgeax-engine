// Soft-body and ECS deformable capability contract for Rapier 0.36+ backends.
//
// Optional PhysicsWorld methods. Backends without soft-body support omit them;
// consumers must probe inspectPhysicsCapabilities(world) before calling.

import type { Result } from '@forgeax/engine-types';
import type { PhysicsVector } from './derived-physics.js';
import type { ManagedPhysicsFailure } from './managed-joints.js';

/** Spring stiffness expressed as natural frequency (Hz) and damping ratio. */
export interface SoftBodySpringCoefficients {
  readonly naturalFrequency: number;
  readonly dampingRatio: number;
}

/** Constitutive cell model for tetrahedral/triangular soft bodies. */
export type SoftBodyCellModelName = 'volume' | 'corotational' | 'neohookean';

/** Solver strategy for soft-body cell elasticity. */
export type SoftBodySolverName = 'constraints' | 'fem';

/** Rapier 0.36+ soft-body material properties (elasticity, plasticity, tearing). */
export interface SoftBodyMaterialDesc {
  readonly edgeSoftness?: SoftBodySpringCoefficients;
  readonly bendSoftness?: SoftBodySpringCoefficients;
  readonly volumeSoftness?: SoftBodySpringCoefficients;
  readonly shapeMatchingSoftness?: SoftBodySpringCoefficients;
  readonly youngModulus?: number;
  readonly poissonRatio?: number;
  readonly elasticDampingRatio?: number;
  readonly plasticYield?: number;
  readonly plasticCreep?: number;
  readonly plasticMax?: number;
  readonly deformationDamping?: number;
  readonly tearStrain?: number | null;
  readonly tearForce?: number | null;
  readonly tearSmoothing?: number;
  readonly maxTearsPerStep?: number;
}

/** Anisotropic weave coefficients for cloth soft bodies (warp/weft/shear). */
export interface SoftBodyAnisotropicWeave {
  readonly warp: SoftBodySpringCoefficients;
  readonly weft: SoftBodySpringCoefficients;
  readonly shear: SoftBodySpringCoefficients;
}

/** Detached particle buffer owned by the caller after each read. */
export interface SoftBodyParticleSnapshot {
  readonly count: number;
  /** Flattened world-space positions (3 floats per particle). */
  readonly positions: Float32Array;
  /** Flattened world-space velocities (3 floats per particle). */
  readonly velocities: Float32Array;
}

/** Detached topology and stress snapshot for diagnostics. */
export interface SoftBodyTopologySnapshot {
  readonly topologyVersion: number;
  /** Boundary triangles (3 particle indices per triangle, outward oriented). */
  readonly boundary: Uint32Array;
  /** Flattened edge pairs (2 particle indices per edge). */
  readonly edges: Uint32Array;
  /** Normalized stress per edge (1.0 ≈ tear threshold). */
  readonly edgeStress: Float32Array;
  /** Flattened tetrahedral cells (4 particle indices per cell, empty for cloth). */
  readonly cells: Uint32Array;
  /** Normalized stress per cell. */
  readonly cellStress: Float32Array;
  /** Handles of child pieces split off by tearing. */
  readonly pieces: readonly number[];
}

/** Opaque low-level soft-body identity. Prefer ECS `Deformable` entities for gameplay. */
export interface SoftBodyRef {
  readonly handle: number;
}

/**
 * Cloth grid constructor matching Rapier `SoftBodyDesc.cloth(origin, du, dv, nu, nv)`.
 * Particle `(i, j)` sits at `origin + i*du + j*dv` with flat index `i*nv + j`.
 */
export interface SoftBodyClothDesc {
  readonly origin: PhysicsVector;
  readonly du: PhysicsVector;
  readonly dv: PhysicsVector;
  readonly nu: number;
  readonly nv: number;
  readonly naturalFrequency?: number;
  readonly dampingRatio?: number;
  readonly particleMass?: number;
  readonly particleRadius?: number;
  readonly linearDamping?: number;
  readonly gravityScale?: number;
  readonly selfContacts?: boolean;
  readonly tensionOnly?: boolean;
  readonly anisotropic?: SoftBodyAnisotropicWeave;
  readonly material?: SoftBodyMaterialDesc;
  readonly friction?: number;
  readonly restitution?: number;
  readonly collisionGroups?: number;
  readonly solverGroups?: number;
  readonly pinnedParticles?: readonly number[];
}

/** Triangle-mesh soft body whose particles match `vertices` 1:1. */
export interface SoftBodyTrimeshDesc {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  /** Structural edges. Omit to keep the edges derived from `indices`. */
  readonly edges?: Uint32Array;
  readonly bendEdges?: Uint32Array;
  /**
   * Every stretch edge as flattened node pairs, replacing the edges derived from the triangles.
   * The last `softEdgeCount` of them use `softEdgeSoftness` instead of the body's spring.
   */
  readonly softEdgeCount?: number;
  readonly softEdgeSoftness?: SoftBodySpringCoefficients;
  /** `false` makes the surface collider double-sided. */
  readonly oriented?: boolean;
  /** Per-particle surface ball radius. Default 0.05. */
  readonly surfaceRadius?: number;
  /** Contact skin written onto the surface collider. */
  readonly contactSkin?: number;
  /** Extra PGS iterations applied at creation. */
  readonly additionalIterations?: number;
  readonly naturalFrequency?: number;
  readonly dampingRatio?: number;
  readonly particleMass?: number;
  readonly particleRadius?: number;
  readonly linearDamping?: number;
  readonly gravityScale?: number;
  readonly selfContacts?: boolean;
  readonly tensionOnly?: boolean;
  readonly shapeMatching?: boolean;
  readonly material?: SoftBodyMaterialDesc;
  readonly volumePreservation?: boolean;
  readonly friction?: number;
  readonly restitution?: number;
  readonly collisionGroups?: number;
  readonly solverGroups?: number;
  readonly pinnedParticles?: readonly number[];
}

/** General tetrahedral soft body whose particles match `vertices` 1:1. */
export interface SoftBodyTetrahedraDesc {
  readonly vertices: Float32Array;
  readonly tetrahedra: Uint32Array;
  readonly naturalFrequency?: number;
  readonly dampingRatio?: number;
  readonly particleMass?: number;
  readonly particleRadius?: number;
  readonly linearDamping?: number;
  readonly gravityScale?: number;
  readonly volumePreservation?: boolean;
  readonly volumeFactor?: number;
  readonly cellModel?: SoftBodyCellModelName;
  readonly solver?: SoftBodySolverName;
  readonly selfContacts?: boolean;
  readonly material?: SoftBodyMaterialDesc;
  readonly friction?: number;
  readonly restitution?: number;
  readonly collisionGroups?: number;
  readonly solverGroups?: number;
  readonly pinnedParticles?: readonly number[];
}

/** Tetrahedral cuboid lattice soft body matching Rapier `SoftBodyDesc.cuboid`. */
export interface SoftBodyCuboidDesc {
  readonly center: PhysicsVector;
  readonly halfExtents: PhysicsVector;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly naturalFrequency?: number;
  readonly dampingRatio?: number;
  readonly particleMass?: number;
  readonly particleRadius?: number;
  readonly linearDamping?: number;
  readonly gravityScale?: number;
  readonly volumePreservation?: boolean;
  readonly volumeFactor?: number;
  readonly cellModel?: SoftBodyCellModelName;
  readonly solver?: SoftBodySolverName;
  readonly selfContacts?: boolean;
  readonly material?: SoftBodyMaterialDesc;
  readonly friction?: number;
  readonly restitution?: number;
  readonly collisionGroups?: number;
  readonly solverGroups?: number;
  readonly pinnedParticles?: readonly number[];
}

/** Impulse parameters for an ECS deformable entity. */
export interface SoftBodyImpulseInput {
  readonly impulse: PhysicsVector;
  /** World-space point; omit to apply a uniform impulse to every particle. */
  readonly point?: PhysicsVector;
  /** Linear falloff radius around `point` (<= 0 applies to all particles). */
  readonly falloffRadius?: number;
}

/** Impulse applied to a low-level SoftBodyRef. */
export interface SoftBodyImpulseDesc extends SoftBodyImpulseInput {
  readonly body: SoftBodyRef;
}

/** Per-particle impulses for an ECS deformable entity (wind, localized forces). */
export interface SoftBodyParticleImpulsesInput {
  /** Flattened impulses (3 floats per particle). */
  readonly impulses: Float32Array;
  /** Optional particle indices parallel to triplets in `impulses`; omit for 0..N-1. */
  readonly indices?: readonly number[];
}

/** Per-particle impulses for a low-level SoftBodyRef. */
export interface SoftBodyParticleImpulsesDesc extends SoftBodyParticleImpulsesInput {
  readonly body: SoftBodyRef;
}

/** Translate every SoftBody particle by a world-space delta. */
export interface SoftBodyShiftDesc {
  readonly body: SoftBodyRef;
  readonly delta: PhysicsVector;
}

/** Point-sphere or ray-tube particle pick query on an ECS deformable entity. */
export interface SoftBodyPickQuery {
  readonly origin: PhysicsVector;
  /** Optional unit ray direction. Omit for a world-space sphere query around `origin`. */
  readonly direction?: PhysicsVector;
  readonly radius: number;
  /** For ray picks, depth past the frontmost hit included in front-surface sorting. */
  readonly depthWindow?: number;
  /** Skip currently pinned particles (defaults to false). */
  readonly excludePinned?: boolean;
}

/** One picked particle hit returned by `pickDeformableParticles`. */
export interface SoftBodyParticleHit {
  readonly index: number;
  readonly position: PhysicsVector;
  /** Distance from the pick point, or perpendicular distance to the pick ray. */
  readonly distance: number;
}

/** Primary kinematic particle target channel for an ECS deformable entity. */
export interface SoftBodyKinematicTargetsInput {
  readonly indices: readonly number[];
  readonly positions: readonly PhysicsVector[];
  /**
   * `hard` (default): write kinematic target + teleport position.
   * `kinematic-only`: kinematic target only; preferred for cloth drag to avoid tearing.
   */
  readonly holdMode?: 'hard' | 'kinematic-only';
}

/** Low-level kinematic targets targeting a SoftBodyRef. */
export interface SoftBodyKinematicTargetsDesc extends SoftBodyKinematicTargetsInput {
  readonly body: SoftBodyRef;
}

/** Clear kinematic targets on an ECS deformable entity so springs can settle. */
export interface SoftBodyClearKinematicTargetsInput {
  readonly indices?: readonly number[];
  /** Also unpin these particles (asset structural pins are preserved unless explicitly unpinned). */
  readonly unpin?: boolean;
}

/** Low-level clear kinematic targets targeting a SoftBodyRef. */
export interface SoftBodyClearKinematicTargetsDesc extends SoftBodyClearKinematicTargetsInput {
  readonly body: SoftBodyRef;
}

/** Tear/cut event published after a completed soft-body topology change. */
export interface SoftBodyTearEventSnapshot {
  readonly softBody: number;
  readonly topologyVersion: number;
}

export type SoftBodyCreateResult = Result<SoftBodyRef, ManagedPhysicsFailure>;
export type SoftBodyVoidResult = Result<void, ManagedPhysicsFailure>;
export type SoftBodyParticlesResult = Result<SoftBodyParticleSnapshot, ManagedPhysicsFailure>;
export type SoftBodyTopologyResult = Result<SoftBodyTopologySnapshot, ManagedPhysicsFailure>;
export type SoftBodyTearEventsResult = Result<
  readonly SoftBodyTearEventSnapshot[],
  ManagedPhysicsFailure
>;
