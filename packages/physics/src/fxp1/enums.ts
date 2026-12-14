// Rapier-compatible numeric enum constants for the Zero-WASM FXP1 Native Physics backend.
// Values match Rapier 0.21 / 0.36 WASM bindings 1:1.

export const Fxp1RigidBodyType = Object.freeze({
  Dynamic: 0,
  Fixed: 1,
  KinematicPositionBased: 2,
  KinematicVelocityBased: 3,
  SoftFrame: 4,
} as const);

export const Fxp1ShapeType = Object.freeze({
  Ball: 0,
  Cuboid: 1,
  Capsule: 2,
  Segment: 3,
  Polyline: 4,
  Triangle: 5,
  TriMesh: 6,
  HeightField: 7,
  Compound: 8,
  ConvexPolyhedron: 9,
  Cylinder: 10,
  Cone: 11,
  RoundCuboid: 12,
  RoundTriangle: 13,
  RoundCylinder: 14,
  RoundCone: 15,
  RoundConvexPolyhedron: 16,
  HalfSpace: 17,
  Voxels: 18,
} as const);

export const Fxp1JointType = Object.freeze({
  Revolute: 0,
  Fixed: 1,
  Prismatic: 2,
  Rope: 3,
  Spring: 4,
  Spherical: 5,
  Generic: 6,
} as const);

export const Fxp1MotorModel = Object.freeze({
  AccelerationBased: 0,
  ForceBased: 1,
} as const);

export const Fxp1ActiveEvents = Object.freeze({
  NONE: 0,
  COLLISION_EVENTS: 1,
  CONTACT_FORCE_EVENTS: 2,
} as const);

export const Fxp1ActiveHooks = Object.freeze({
  NONE: 0,
  FILTER_CONTACT_PAIRS: 1,
  FILTER_INTERSECTION_PAIRS: 2,
} as const);

export const Fxp1SolverFlags = Object.freeze({
  EMPTY: 0,
  COMPUTE_IMPULSE: 1,
} as const);

export const Fxp1QueryFilterFlags = Object.freeze({
  EXCLUDE_FIXED: 1,
  EXCLUDE_KINEMATIC: 2,
  EXCLUDE_DYNAMIC: 4,
  EXCLUDE_SENSORS: 8,
  EXCLUDE_SOLIDS: 16,
  ONLY_DYNAMIC: 3,
  ONLY_KINEMATIC: 5,
  ONLY_FIXED: 6,
} as const);

export const Fxp1ActiveCollisionTypes = Object.freeze({
  DYNAMIC_DYNAMIC: 1,
  DYNAMIC_KINEMATIC: 12,
  DYNAMIC_FIXED: 2,
  KINEMATIC_KINEMATIC: 52224,
  KINEMATIC_FIXED: 8704,
  FIXED_FIXED: 32,
  DEFAULT: 15,
  ALL: 60943,
} as const);

export const Fxp1TriMeshFlags = Object.freeze({
  DELETE_BAD_TOPOLOGY_TRIANGLES: 4,
  ORIENTED: 8,
  MERGE_DUPLICATE_VERTICES: 16,
  DELETE_DEGENERATE_TRIANGLES: 32,
  DELETE_DUPLICATE_TRIANGLES: 64,
  FIX_INTERNAL_EDGES: 144,
  DEFORMABLE: 256,
} as const);

export const Fxp1CoefficientCombineRule = Object.freeze({
  Average: 0,
  Min: 1,
  Multiply: 2,
  Max: 3,
} as const);

export const Fxp1SoftBodyCellModel = Object.freeze({
  Volume: 0,
  Corotational: 1,
  NeoHookean: 2,
} as const);

export const Fxp1SoftBodySolver = Object.freeze({
  Constraints: 0,
  Fem: 1,
} as const);
