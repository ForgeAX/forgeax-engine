import { mat4, quat, vec3 } from '@forgeax/engine-math';
import { err, ok, type Result, type RigidBodyType } from '@forgeax/engine-types';

/** A portable quaternion used by derived-physics inputs. */
export type PhysicsQuaternion = readonly [number, number, number, number];

/** A portable three-component vector used by derived-physics inputs. */
export type PhysicsVector = readonly [number, number, number];

interface DerivedShapeBase {
  readonly id: string;
  readonly revision: number;
  readonly origin?: PhysicsVector;
  readonly rotation?: PhysicsQuaternion;
  readonly friction?: number;
  readonly restitution?: number;
  readonly density?: number;
  readonly isSensor?: boolean;
  readonly collisionGroups?: number;
  readonly solverGroups?: number;
}

/**
 * One logical shape composed of convex point sets in its local frame.
 * Each piece contains x/y/z triples whose convex hull has positive volume.
 * Preparation copies the buffers; the producer owns decomposition and units.
 */
export interface ConvexCompoundShapeInput extends DerivedShapeBase {
  readonly kind: 'convex-compound';
  readonly pieces: readonly Float32Array[];
  /** Experimental, default absent. Same geometry, at most eight internal colliders.
   * Geometry preparation groups only dynamic explicit-mass bodies; unsupported sizes retain one collider.
   * A later type-only policy change preserves the existing owned layout.
   * Logical contact transitions are coalesced. A started observation samples a real
   * contact from the lowest active spatial-group ordinal; its representative point
   * can differ from the single collider, including the gameplay impact location. */
  readonly nativeLayout?: 'spatial-groups-16';
}

/** Finite column-major matrix in the same bounded candidate transaction. */
export interface HeightfieldShapeInput extends DerivedShapeBase {
  readonly kind: 'heightfield';
  readonly rows: number;
  readonly columns: number;
  readonly heights: Float32Array;
  readonly scale: PhysicsVector;
}
/** Union of half-open integer boxes in a uniform local voxel grid. */
export interface VoxelShapeInput extends DerivedShapeBase {
  readonly kind: 'voxels';
  readonly regions: Int32Array;
  readonly voxelSize: PhysicsVector;
}
/** Exact native primitives in the same local-pose transaction as generated geometry.
 * Capsule halfHeight is the Y segment's half-length, excluding the rounded caps. */
export type PrimitiveShapeInput = DerivedShapeBase &
  (
    | { readonly kind: 'cuboid'; readonly halfExtents: PhysicsVector }
    | { readonly kind: 'sphere'; readonly radius: number }
    | { readonly kind: 'capsule'; readonly radius: number; readonly halfHeight: number }
    | { readonly kind: 'cylinder'; readonly radius: number; readonly halfHeight: number }
  );
/** Static indexed triangle mesh retained as one Rapier trimesh collider. */
export interface TriangleMeshShapeInput extends DerivedShapeBase {
  readonly kind: 'trimesh';
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
}
export type DerivedShapeInput =
  | ConvexCompoundShapeInput
  | HeightfieldShapeInput
  | VoxelShapeInput
  | TriangleMeshShapeInput
  | PrimitiveShapeInput;
export type NormalizedDerivedShapeInput = DerivedShapeInput & {
  readonly origin: PhysicsVector;
  readonly rotation: PhysicsQuaternion;
};

/** Stable producer identity and revision for one constraint endpoint. */
export interface PhysicsConstraintBodyDependency {
  readonly sourceKey: string;
  readonly revision: number;
}

/** Explicit or density-derived rigid-body mass properties. */
export type PhysicsMassProperties =
  | {
      readonly mode: 'automatic';
      readonly density?: number;
    }
  | {
      readonly mode: 'explicit';
      readonly mass: number;
      readonly centerOfMass: PhysicsVector;
      readonly principalInertia: PhysicsVector;
      readonly principalInertiaLocalFrame?: PhysicsQuaternion;
    };

/** How a topology replacement carries the committed body's motion. */
export type PhysicsVelocityPolicy = 'preserve' | 'reset';

/**
 * Consumer-visible movement state for one committed derived body.
 *
 * `centerOfMass` is world-space (the same frame as the body's transform),
 * while both velocity vectors are world-space.  Keeping this as one POD
 * value makes snapshot/recovery carry the complete motion boundary instead
 * of exposing Rapier objects or asking consumers to infer velocity from
 * successive transforms.
 */
export interface DerivedPhysicsMotion {
  readonly centerOfMass: PhysicsVector;
  readonly linearVelocity: PhysicsVector;
  readonly angularVelocity: PhysicsVector;
  /** World-space xyzw orientation; omitted input preserves the native orientation. */
  readonly rotation?: PhysicsQuaternion;
}

/** Complete source-owned affine transform for a static derived body. Native
 * pose and collider-local affine geometry are derived from this matrix in one
 * candidate transaction. */
export interface DerivedPhysicsSourceTransform {
  readonly sceneMatrix: readonly number[];
}

/** Stable, consumer-owned constraint input. */
export type PhysicsConstraintInput = {
  readonly id: string;
  readonly revision: number;
  readonly bodyA: number;
  readonly bodyB: number;
  readonly bodyASource: PhysicsConstraintBodyDependency;
  readonly bodyBSource: PhysicsConstraintBodyDependency;
  readonly anchorA: PhysicsVector;
  readonly anchorB: PhysicsVector;
} & (
  | {
      readonly kind: 'spring';
      readonly restLength: number;
      readonly stiffness: number;
      readonly damping: number;
    }
  | {
      readonly kind: 'hinge';
      readonly axis: PhysicsVector;
      readonly limits?: readonly [number, number];
      /** Native velocity motor. maxForce is torque in N m, not a step impulse. */
      readonly motor?: {
        readonly targetVelocity: number;
        readonly damping: number;
        readonly maxForce: number;
      };
    }
);

/** All data needed to prepare one body's derived shape replacement. */
export interface DerivedPhysicsCandidateInput {
  readonly entity: number;
  readonly revision: number;
  readonly sourceKey: string;
  /** Optional producer-owned digest of the complete source and candidate geometry. */
  readonly inputDigest?: string;
  /** Empty clears derived shapes; ordinary colliders and ECS body lifetime remain independent. */
  readonly shapes: readonly DerivedShapeInput[];
  readonly bodyType?: RigidBodyType;
  readonly massProperties?: PhysicsMassProperties;
  readonly velocityPolicy?: PhysicsVelocityPolicy;
  /** Optional committed motion to restore after native mass admission.
   * Source-owned static bodies use `sourceTransform` as their complete pose
   * and cannot also carry motion. */
  readonly motion?: DerivedPhysicsMotion;
  /** When present on a static source, this matrix is the sole pose authority.
   * Source-owned candidates omit `motion`; snapshots restore pose from here. */
  readonly sourceTransform?: DerivedPhysicsSourceTransform;
  readonly constraints?: readonly PhysicsConstraintInput[];
  /** Optional World identity; it is checked when the backend is ECS-bound. */
  readonly worldIdentity?: object;
}

/** Reuse the current owned shape publication while changing only native motion type. */
export interface DerivedBodyTypeCandidateInput {
  /** The exact current frozen receipt returned by getDerivedPublication, not a reconstructed copy. */
  readonly publication: DerivedPhysicsPublication;
  readonly bodyType: RigidBodyType;
}

/** Detached current Native state, sampled before any member of this batch mutates.
 * This is not a publication receipt or permission to read a half-committed World. */
export interface DerivedPhysicsAdmissionState {
  readonly entity: number;
  readonly candidateId: string;
  readonly generation: number;
  readonly source: Readonly<{ sourceKey: string; revision: number }> | undefined;
  readonly bodyType: RigidBodyType;
  readonly position: PhysicsVector;
  readonly rotation: PhysicsQuaternion;
  readonly linearVelocity: PhysicsVector;
  readonly angularVelocity: PhysicsVector;
  readonly sleeping: boolean;
}

/** Must be synchronous and read-only. Only literal true permits admission.
 * Managed physics access is fenced while it runs; use the detached states. */
export type DerivedPhysicsAdmissionGuard = (
  states: readonly DerivedPhysicsAdmissionState[],
) => boolean;

/** Candidate lifecycle visible to a consumer. */
export type DerivedPhysicsCandidateState =
  | 'ready'
  | 'queued'
  | 'published'
  | 'cancelled'
  | 'invalidated'
  | 'failed';

/** Opaque-enough prepared candidate. Native handles never cross this type. */
export interface DerivedPhysicsCandidate {
  readonly candidateId: string;
  readonly generation: number;
  /** Per-PhysicsWorld owner identity; candidate IDs are not global. */
  readonly owner: object;
  readonly input: Readonly<DerivedPhysicsCandidateInput>;
  readonly state: DerivedPhysicsCandidateState;
}

/** Stable receipt emitted when a candidate becomes the committed shape set. */
export interface DerivedPhysicsPublication {
  readonly candidateId: string;
  readonly entity: number;
  readonly revision: number;
  readonly fixedStep: number;
  readonly shapeIds: readonly string[];
  readonly generation: number;
  /** Stable digest of the exact accepted candidate input. */
  readonly inputDigest: string;
}

type CollisionReceiptShapeBase = Readonly<{
  readonly id: string;
  readonly revision: number;
  readonly origin: PhysicsVector;
  readonly rotation: PhysicsQuaternion;
}>;

/** Detached accepted collider geometry tied to the exact current publication. */
export interface DerivedPhysicsCollisionReceipt {
  readonly publication: DerivedPhysicsPublication;
  readonly sourceKey: string;
  /** Accepted Scene matrix. With this present, receipt shape geometry remains canonical source-space data; Native projection is separate. */
  readonly sourceTransform?: DerivedPhysicsSourceTransform;
  readonly shapes: readonly (
    | (CollisionReceiptShapeBase &
        Readonly<{
          readonly kind: 'convex-compound';
          readonly pieces: readonly (readonly number[])[];
        }>)
    | (CollisionReceiptShapeBase &
        Readonly<{
          readonly kind: 'trimesh';
          readonly vertices: readonly number[];
          readonly indices: readonly number[];
        }>)
  )[];
}

/** Structured admission failure that leaves the prior publication queryable. */
export interface DerivedPhysicsFailure {
  readonly candidateId: string;
  readonly entity: number;
  readonly revision: number;
  readonly fixedStep: number;
  readonly error: DerivedPhysicsError;
  readonly recovery: 'old-state-retained' | 'rebuild-required';
}

/** Public identity and source-local pose of an active shape. Geometry stays in the collision receipt. */
export interface DerivedShapeState {
  readonly id: string;
  readonly revision: number;
  readonly entity: number;
  readonly kind: DerivedShapeInput['kind'];
  readonly origin: PhysicsVector;
  readonly rotation: PhysicsQuaternion;
  readonly generation: number;
  /** Accepted Scene matrix used for Native projection, when the source owns its pose. */
  readonly sourceTransform?: DerivedPhysicsSourceTransform;
}

/** Real backend contact observation, including stable shape identity when known. */
export interface PhysicsContactObservation {
  readonly phase: 'started' | 'stopped';
  readonly fixedStep: number;
  readonly entityA: number;
  readonly entityB: number;
  readonly shapeA?: string;
  readonly shapeB?: string;
  /** World-space contact sample from either surface, when available. */
  readonly point?: PhysicsVector;
  /** World-space normal oriented from entityA toward entityB, when available. */
  readonly normal?: PhysicsVector;
}

/** Portable recovery input produced from a committed derived state. */
export interface DerivedPhysicsSnapshot {
  readonly generation: number;
  readonly fixedStep: number;
  readonly bodies: readonly (Omit<
    DerivedPhysicsCandidateInput,
    'inputDigest' | 'worldIdentity' | 'constraints'
  > & { readonly constraints: readonly PhysicsConstraintInput[] })[];
}

const DERIVED_PHYSICS_ERROR_DEFAULTS = {
  'derived-physics-disposed': [
    'an active physics world',
    'create a new physics world before continuing derived-physics operations',
  ],
  'derived-body-not-found': [
    'candidate entity has a committed body in this PhysicsWorld',
    'wait for physics reconciliation before preparing derived shapes',
  ],
  'derived-world-mismatch': [
    'a candidate belonging to this physics world and active generation',
    'prepare a fresh candidate against the current physics world',
  ],
  'derived-candidate-not-found': [
    'a live prepared candidate from this physics world',
    'prepare a candidate before queueing or cancelling it',
  ],
  'derived-candidate-stale': [
    'a current candidate matching the active world generation and revision',
    'prepare a fresh candidate from the latest committed state',
  ],
  'derived-candidate-pending': [
    'no conflicting pending or queued derived operation',
    'step, cancel, or finish the pending derived operation before retrying',
  ],
  'derived-candidate-cancelled': [
    'an active uncancelled candidate',
    'prepare a fresh candidate if the update is still needed',
  ],
  'derived-candidate-invalid': [
    'valid bounded derived-physics candidate inputs',
    'repair the candidate inputs before preparation or admission',
  ],
  'derived-candidate-budget-exceeded': [
    'derived-physics work within the bounded preparation limits',
    'reduce candidate size or complete/cancel existing candidates before retrying',
  ],
  'derived-shape-invalid': [
    'valid finite derived shape geometry, identity, and local pose',
    'repair the shape geometry or metadata before candidate preparation',
  ],
  'derived-shape-duplicate': [
    'one candidate has one identity per derived shape',
    'merge or rename duplicate shape inputs before preparation',
  ],
  'derived-shape-unsupported': [
    'a supported derived shape kind for the target body policy',
    'use a supported shape kind or matching body type before preparation',
  ],
  'derived-mass-invalid': [
    'finite positive mass properties and non-degenerate inertia frame',
    'provide valid automatic density or explicit mass/inertia properties',
  ],
  'derived-constraint-invalid': [
    'valid finite constraint inputs and stable non-negative endpoint dependencies',
    'repair the constraint parameters or endpoints before retrying',
  ],
  'derived-constraint-not-found': [
    'an existing derived constraint with that identity',
    'verify the constraint id before updating or removing it',
  ],
  'derived-constraint-stale': [
    'constraint endpoints matching the live committed body revisions',
    'refresh both endpoint dependencies from current publications and retry',
  ],
  'derived-backend-failed': [
    'native physics backend operation succeeds cleanly',
    'inspect the cause and rebuild or recover the physics world if required',
  ],
  'derived-recovery-invalid': [
    'a valid derived-physics snapshot matching the active world contract',
    'capture or repair the snapshot before restoring derived state',
  ],
} as const;

export type DerivedPhysicsErrorCode = keyof typeof DERIVED_PHYSICS_ERROR_DEFAULTS;

/** Bounded derived-physics preparation envelope. */
export const DERIVED_PHYSICS_LIMITS = Object.freeze({
  maxCandidates: 32,
  maxBatchCandidates: 4096,
  maxShapesPerCandidate: 64,
  maxConstraintsPerCandidate: 64,
  maxConvexPiecesPerCandidate: 65_536,
  maxHeightfieldSamples: 262_144,
  maxCandidateBytes: 8 * 1024 * 1024,
});

export interface DerivedPhysicsErrorDetail {
  readonly code: DerivedPhysicsErrorCode;
  readonly entity?: number;
  readonly candidateId?: string;
  readonly shapeId?: string;
  readonly constraintId?: string;
  readonly expected?: string;
  readonly actual?: unknown;
  readonly reason?: string;
}

/** Closed, structured failure for the public derived-physics surface. */
export class DerivedPhysicsError extends Error {
  static failure(
    code: DerivedPhysicsErrorCode,
    expected: string,
    hint: string,
    detail?: Omit<DerivedPhysicsErrorDetail, 'code'>,
    options?: ErrorOptions,
  ) {
    return err(new DerivedPhysicsError(code, expected, hint, detail, options));
  }

  static from(
    code: DerivedPhysicsErrorCode,
    detail?: Omit<DerivedPhysicsErrorDetail, 'code'>,
    options?: ErrorOptions,
  ): DerivedPhysicsError {
    const [expected, hint] = DERIVED_PHYSICS_ERROR_DEFAULTS[code];
    return new DerivedPhysicsError(code, detail?.expected ?? expected, hint, detail, options);
  }

  static fail(
    code: DerivedPhysicsErrorCode,
    detail?: Omit<DerivedPhysicsErrorDetail, 'code'>,
    options?: ErrorOptions,
  ) {
    return err(DerivedPhysicsError.from(code, detail, options));
  }

  readonly code: DerivedPhysicsErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: DerivedPhysicsErrorDetail;

  constructor(
    code: DerivedPhysicsErrorCode,
    expected: string,
    hint: string,
    detail: Omit<DerivedPhysicsErrorDetail, 'code'> = {},
    options?: ErrorOptions,
  ) {
    super(`${code}: ${expected}`, options);
    this.name = 'DerivedPhysicsError';
    this.code = code;
    this.expected = expected;
    this.hint = hint;
    this.detail = Object.freeze({ code, ...detail });
  }
}

const ID_RE = /\S/;
const finite = (value: number): boolean => Number.isFinite(value);
const finiteF32 = (value: number): boolean =>
  typeof value === 'number' && Number.isFinite(value) && Number.isFinite(Math.fround(value));
const positiveF32 = (value: number): boolean => finiteF32(value) && Math.fround(value) > 0;
const validId = (value: unknown): value is string => typeof value === 'string' && ID_RE.test(value);
const nonNegInt = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const validU32 = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xffffffff;
const invalidShape = (shapeId: string, actual?: unknown) =>
  DerivedPhysicsError.fail(
    'derived-shape-invalid',
    actual === undefined ? { shapeId } : { shapeId, actual },
  );
const invalidCandidate = (entity: number, actual?: unknown) =>
  DerivedPhysicsError.fail(
    'derived-candidate-invalid',
    actual === undefined ? { entity } : { entity, actual },
  );

const tupleMatches = (
  value: readonly number[],
  length: number,
  check: (entry: number) => boolean,
): boolean => {
  if (!Array.isArray(value) || value.length !== length) return false;
  for (let index = 0; index < length; index++) if (!check(value[index] as number)) return false;
  return true;
};

const vectorFinite = (vector: readonly number[], length: number): boolean =>
  tupleMatches(vector, length, finite);

/** Validate native f32 primitive shape dimensions shared by derived shapes and sweeps. */
export function validPrimitiveDimensions(
  shape:
    | { readonly kind: 'sphere'; readonly radius: number }
    | { readonly kind: 'cuboid'; readonly halfExtents: PhysicsVector }
    | { readonly kind: 'capsule'; readonly radius: number; readonly halfHeight: number }
    | { readonly kind: 'cylinder'; readonly radius: number; readonly halfHeight: number },
): boolean {
  if (!shape || typeof shape !== 'object') return false;
  switch (shape.kind) {
    case 'sphere':
      return positiveF32(shape.radius);
    case 'cuboid':
      return tupleMatches(shape.halfExtents, 3, positiveF32);
    case 'capsule':
      return positiveF32(shape.radius) && finiteF32(shape.halfHeight) && shape.halfHeight >= 0;
    case 'cylinder':
      return positiveF32(shape.radius) && positiveF32(shape.halfHeight);
    default:
      return false;
  }
}

function validSourceSceneMatrix(matrix: readonly number[]): boolean {
  if (!tupleMatches(matrix, 16, finite)) return false;
  return mat4.decomposeAffine(vec3.create(), quat.create(), vec3.create(), vec3.create(), matrix);
}

function normalizedQuaternion(rotation: PhysicsQuaternion): PhysicsQuaternion | undefined {
  if (!vectorFinite(rotation, 4)) return undefined;
  const length = Math.hypot(rotation[0], rotation[1], rotation[2], rotation[3]);
  if (!finite(length) || length < 1e-6) return undefined;
  return [rotation[0] / length, rotation[1] / length, rotation[2] / length, rotation[3] / length];
}

const SHAPE_BASE_KEYS = [
  'kind',
  'id',
  'revision',
  'origin',
  'rotation',
  'friction',
  'restitution',
  'density',
  'isSensor',
  'collisionGroups',
  'solverGroups',
];
const COMPOUND_KEYS = new Set([...SHAPE_BASE_KEYS, 'pieces', 'nativeLayout']);
const VOXEL_KEYS = new Set([...SHAPE_BASE_KEYS, 'regions', 'voxelSize']);
const HEIGHTFIELD_KEYS = new Set([...SHAPE_BASE_KEYS, 'rows', 'columns', 'heights', 'scale']);
const PRIMITIVE_KEYS = {
  cuboid: new Set([...SHAPE_BASE_KEYS, 'halfExtents']),
  sphere: new Set([...SHAPE_BASE_KEYS, 'radius']),
  capsule: new Set([...SHAPE_BASE_KEYS, 'radius', 'halfHeight']),
  cylinder: new Set([...SHAPE_BASE_KEYS, 'radius', 'halfHeight']),
};
const TRIMESH_KEYS = new Set([...SHAPE_BASE_KEYS, 'vertices', 'indices']);
const SOURCE_TRANSFORM_KEYS = new Set(['sceneMatrix']);
const CANDIDATE_KEYS = new Set([
  'entity',
  'revision',
  'sourceKey',
  'inputDigest',
  'shapes',
  'bodyType',
  'massProperties',
  'velocityPolicy',
  'motion',
  'sourceTransform',
  'constraints',
  'worldIdentity',
]);

function isNativePrimitiveShape(shape: DerivedShapeInput): shape is PrimitiveShapeInput {
  return (
    shape.kind === 'cuboid' ||
    shape.kind === 'sphere' ||
    shape.kind === 'capsule' ||
    shape.kind === 'cylinder'
  );
}

function declaredKeys(value: object, keys: ReadonlySet<string>): boolean {
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).every((key) => typeof key === 'string' && keys.has(key))
  );
}

function shapeInputBytes(shape: DerivedShapeInput): number {
  if (shape.kind === 'heightfield') return 128 + shape.heights.byteLength * 4;
  if (shape.kind === 'voxels') return 128 + estimateVoxelShapeBytes(shape);
  if (shape.kind === 'trimesh')
    return 128 + shape.vertices.byteLength * 4 + shape.indices.byteLength * 4;
  if (shape.kind === 'convex-compound') {
    return shape.pieces.reduce(
      (bytes, piece) => bytes + piece.byteLength * 4 + 128,
      128 + (shape.nativeLayout === undefined ? 0 : 8 * 256),
    );
  }
  return 128;
}

function validateCompoundEnvelope(
  shape: ConvexCompoundShapeInput,
  entity: number,
  state: { pieces: number; bytes: number },
): Result<void, DerivedPhysicsError> | undefined {
  if (
    !declaredKeys(shape, COMPOUND_KEYS) ||
    !Array.isArray(shape.pieces) ||
    (shape.nativeLayout !== undefined && shape.nativeLayout !== 'spatial-groups-16')
  )
    return invalidCandidate(entity);
  if (shape.nativeLayout !== undefined) state.bytes += 8 * 256;
  state.pieces += shape.pieces.length;
  if (state.pieces > DERIVED_PHYSICS_LIMITS.maxConvexPiecesPerCandidate)
    return DerivedPhysicsError.fail('derived-candidate-budget-exceeded', { entity });
  for (const piece of shape.pieces) {
    if (!(piece instanceof Float32Array)) return invalidCandidate(entity);
    state.bytes += piece.byteLength * 4 + 128;
    if (state.bytes > DERIVED_PHYSICS_LIMITS.maxCandidateBytes)
      return DerivedPhysicsError.fail('derived-candidate-budget-exceeded', { entity });
  }
  return undefined;
}

function validateTriangleEnvelope(
  shape: TriangleMeshShapeInput,
  entity: number,
  state: { bytes: number },
): Result<void, DerivedPhysicsError> | undefined {
  if (
    !declaredKeys(shape, TRIMESH_KEYS) ||
    !(shape.vertices instanceof Float32Array) ||
    !(shape.indices instanceof Uint32Array) ||
    shape.vertices.length < 9 ||
    shape.vertices.length % 3 !== 0 ||
    shape.indices.length < 3 ||
    shape.indices.length % 3 !== 0
  )
    return invalidCandidate(entity);
  if (
    shape.vertices.byteLength + shape.indices.byteLength >
    DERIVED_PHYSICS_LIMITS.maxCandidateBytes - state.bytes
  )
    return DerivedPhysicsError.fail('derived-candidate-budget-exceeded', { entity });
  state.bytes += shape.vertices.byteLength * 4 + shape.indices.byteLength * 4;
  for (const coordinate of shape.vertices)
    if (!Number.isFinite(coordinate)) return invalidCandidate(entity);
  for (const index of shape.indices)
    if (index >= shape.vertices.length / 3) return invalidCandidate(entity);
  return undefined;
}

/** Bound all buffers before copying or visiting their elements. */
function candidateEnvelopeError(
  input: DerivedPhysicsCandidateInput,
): Result<void, DerivedPhysicsError> {
  const entity = input.entity;
  if (
    !declaredKeys(input, CANDIDATE_KEYS) ||
    !Array.isArray(input.shapes) ||
    !Array.isArray(input.constraints ?? [])
  )
    return invalidCandidate(entity);
  if (
    input.shapes.length > DERIVED_PHYSICS_LIMITS.maxShapesPerCandidate ||
    (input.constraints?.length ?? 0) > DERIVED_PHYSICS_LIMITS.maxConstraintsPerCandidate
  )
    return DerivedPhysicsError.fail('derived-candidate-budget-exceeded', { entity });
  const state = { pieces: 0, samples: 0, bytes: 256 + (input.constraints?.length ?? 0) * 192 };
  if (input.sourceTransform !== undefined) {
    if (
      !declaredKeys(input.sourceTransform, SOURCE_TRANSFORM_KEYS) ||
      !validSourceSceneMatrix(input.sourceTransform.sceneMatrix)
    )
      return invalidCandidate(entity);
    state.bytes += 16 * 4;
  }
  for (const shape of input.shapes) {
    const failure = validateShapeEnvelope(shape, entity, state);
    if (failure !== undefined) return failure;
    if (
      state.samples > DERIVED_PHYSICS_LIMITS.maxHeightfieldSamples ||
      state.bytes > DERIVED_PHYSICS_LIMITS.maxCandidateBytes
    )
      return DerivedPhysicsError.fail('derived-candidate-budget-exceeded', { entity });
  }
  return ok(undefined);
}

function validateShapeEnvelope(
  shape: DerivedShapeInput,
  entity: number,
  state: { pieces: number; samples: number; bytes: number },
): Result<void, DerivedPhysicsError> | undefined {
  if (shape === null || typeof shape !== 'object') return invalidCandidate(entity);
  state.bytes += 128;
  if (shape.kind === 'heightfield') {
    if (!declaredKeys(shape, HEIGHTFIELD_KEYS) || !(shape.heights instanceof Float32Array))
      return invalidCandidate(entity);
    state.samples += shape.heights.length;
    state.bytes += shape.heights.byteLength * 4;
    return undefined;
  }
  if (shape.kind === 'voxels') {
    if (!declaredKeys(shape, VOXEL_KEYS) || !(shape.regions instanceof Int32Array))
      return invalidCandidate(entity);
    const voxelBytes = estimateVoxelShapeBytes(shape);
    if (!Number.isFinite(voxelBytes)) return invalidCandidate(entity);
    state.bytes += voxelBytes;
    return undefined;
  }
  if (shape.kind === 'convex-compound') return validateCompoundEnvelope(shape, entity, state);
  if (shape.kind === 'trimesh') return validateTriangleEnvelope(shape, entity, state);
  if (isNativePrimitiveShape(shape))
    return declaredKeys(shape, PRIMITIVE_KEYS[shape.kind]) ? undefined : invalidCandidate(entity);
  return invalidCandidate(entity);
}

/** Check every coordinate while finding the same noncoplanarity witnesses. */
function finiteVolume(points: Float32Array): boolean {
  const x = points[0] as number,
    y = points[1] as number,
    z = points[2] as number;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
  let ax = 0,
    ay = 0,
    az = 0,
    farthest = 0;
  for (let i = 3; i < points.length; i += 3) {
    const px = points[i] as number,
      py = points[i + 1] as number,
      pz = points[i + 2] as number;
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) return false;
    const dx = px - x,
      dy = py - y,
      dz = pz - z;
    const distance = dx * dx + dy * dy + dz * dz;
    if (distance > farthest) {
      farthest = distance;
      ax = dx;
      ay = dy;
      az = dz;
    }
  }
  let nx = 0,
    ny = 0,
    nz = 0,
    largest = 0;
  for (let i = 3; i < points.length; i += 3) {
    const dx = (points[i] as number) - x,
      dy = (points[i + 1] as number) - y,
      dz = (points[i + 2] as number) - z;
    const cx = ay * dz - az * dy,
      cy = az * dx - ax * dz,
      cz = ax * dy - ay * dx;
    const area = cx * cx + cy * cy + cz * cz;
    if (area > largest) {
      largest = area;
      nx = cx;
      ny = cy;
      nz = cz;
    }
  }
  for (let i = 3; i < points.length; i += 3)
    if (
      nx * ((points[i] as number) - x) +
        ny * ((points[i + 1] as number) - y) +
        nz * ((points[i + 2] as number) - z) !==
      0
    )
      return true;
  return false;
}

function validateShapeMetadata(
  input: DerivedShapeInput,
  numOk: (value: number) => boolean,
  checkGroups: boolean,
): Result<never, DerivedPhysicsError> | undefined {
  for (const value of [input.friction, input.restitution, input.density])
    if (value !== undefined && (!numOk(value) || value < 0)) return invalidShape(input.id, value);
  if (!checkGroups) return undefined;
  for (const value of [input.collisionGroups, input.solverGroups])
    if (value !== undefined && !validU32(value)) return invalidShape(input.id, value);
  if (input.isSensor !== undefined && typeof input.isSensor !== 'boolean')
    return invalidShape(input.id, input.isSensor);
  return undefined;
}

function normalizeDerivedShapeBase(
  input: DerivedShapeInput,
  opts: {
    readonly envelope?: boolean;
    readonly f32?: boolean;
    readonly checkGroups?: boolean;
  } = {},
): Result<
  { readonly origin: PhysicsVector; readonly rotation: PhysicsQuaternion },
  DerivedPhysicsError
> {
  if (opts.envelope !== false) {
    const bounded = candidateEnvelopeError({
      entity: 0,
      revision: 0,
      sourceKey: 'shape',
      shapes: [input],
    });
    if (!bounded.ok) return bounded;
  }
  const numOk = opts.f32 ? finiteF32 : finite;
  if (!validId(input.id) || !nonNegInt(input.revision)) return invalidShape(input.id, input.id);
  const origin = input.origin ?? [0, 0, 0];
  const rawRotation = input.rotation ?? [0, 0, 0, 1];
  if (!tupleMatches(origin, 3, numOk)) return invalidShape(input.id, origin);
  const rotation = normalizedQuaternion(rawRotation);
  if (rotation === undefined) return invalidShape(input.id, rawRotation);
  const metaError = validateShapeMetadata(input, numOk, opts.checkGroups !== false);
  if (metaError !== undefined) return metaError;
  return ok({ origin: [...origin] as PhysicsVector, rotation });
}

/** Snapshot ordinary convex geometry before native resources are created. */
export function normalizeConvexCompoundShapeInput(
  input: ConvexCompoundShapeInput,
): Result<NormalizedDerivedShapeInput, DerivedPhysicsError> {
  const base = normalizeDerivedShapeBase(input);
  if (!base.ok) return base;
  if (input.kind !== 'convex-compound' || input.pieces.length === 0)
    return invalidShape(input.id, input.id);
  const pieces: Float32Array[] = [];
  let pointCount = 0;
  for (const piece of input.pieces) {
    if (piece.length < 12 || piece.length % 3 !== 0 || !finiteVolume(piece))
      return invalidShape(input.id, piece.length);
    pieces.push(piece);
    pointCount += piece.length;
  }
  // A logical shape owns and retires all pieces together. Copy its validated
  // roster into disjoint views without retaining one backing store per hull.
  const pointStorage = new ArrayBuffer(pointCount * Float32Array.BYTES_PER_ELEMENT);
  let pointOffset = 0;
  for (let index = 0; index < pieces.length; index++) {
    const source = pieces[index] as Float32Array;
    const copy = new Float32Array(pointStorage, pointOffset, source.length);
    copy.set(source);
    pieces[index] = copy;
    pointOffset += copy.byteLength;
  }
  return ok(Object.freeze({ ...input, pieces: Object.freeze(pieces), ...base.value }));
}

/** Copy native primitive metadata, rejecting dimensions that vanish or overflow in f32. */
export function normalizePrimitiveShapeInput(
  input: PrimitiveShapeInput,
): Result<NormalizedDerivedShapeInput, DerivedPhysicsError> {
  const base = normalizeDerivedShapeBase(input, { f32: true });
  if (!base.ok) return base;
  if (!validPrimitiveDimensions(input)) return invalidShape(input.id);
  return ok(
    Object.freeze({
      ...input,
      ...(input.kind === 'cuboid'
        ? { halfExtents: Object.freeze([...input.halfExtents]) as PhysicsVector }
        : {}),
      ...base.value,
    }),
  );
}

/** Reject holes and malformed matrices before allocating any native collider. */
export function normalizeTriangleMeshShapeInput(
  input: TriangleMeshShapeInput,
): Result<NormalizedDerivedShapeInput, DerivedPhysicsError> {
  const base = normalizeDerivedShapeBase(input);
  if (!base.ok) return base;
  return ok(
    Object.freeze({
      ...input,
      vertices: new Float32Array(input.vertices),
      indices: new Uint32Array(input.indices),
      ...base.value,
    }),
  );
}

/** Reject holes and malformed matrices before allocating any native collider. */
export function normalizeHeightfieldShapeInput(
  input: HeightfieldShapeInput,
): Result<NormalizedDerivedShapeInput, DerivedPhysicsError> {
  const base = normalizeDerivedShapeBase(input, { envelope: false, checkGroups: false });
  if (!base.ok) return base;
  if (
    !nonNegInt(input.rows) ||
    !nonNegInt(input.columns) ||
    input.rows < 1 ||
    input.columns < 1 ||
    (input.rows + 1) * (input.columns + 1) > DERIVED_PHYSICS_LIMITS.maxHeightfieldSamples ||
    !(input.heights instanceof Float32Array) ||
    input.heights.length !== (input.rows + 1) * (input.columns + 1) ||
    input.heights.some((h) => !Number.isFinite(h)) ||
    !tupleMatches(input.scale, 3, (v) => finite(v) && v > 0)
  )
    return invalidShape(input.id, input.id);
  return ok(
    Object.freeze({
      ...input,
      heights: new Float32Array(input.heights),
      scale: [...input.scale] as PhysicsVector,
      ...base.value,
    }),
  );
}

/** Conservative native chunk/copy envelope, including partially occupied chunks. */
function estimateVoxelShapeBytes(input: VoxelShapeInput): number {
  const regions = input.regions;
  if (!regions.length || regions.length % 6) return Infinity;
  const inputBytes = regions.byteLength * 4;
  if (inputBytes > DERIVED_PHYSICS_LIMITS.maxCandidateBytes) return inputBytes;
  const minC = [Infinity, Infinity, Infinity];
  const maxC = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < regions.length; i += 6) {
    for (let axis = 0; axis < 3; axis++) {
      const min = regions[i + axis] as number,
        max = regions[i + axis + 3] as number;
      if (min >= max || min < -2147483640 || max > 2147483639) return Infinity;
      minC[axis] = Math.min(minC[axis] as number, Math.floor(min / 8));
      maxC[axis] = Math.max(maxC[axis] as number, Math.floor((max - 1) / 8));
    }
  }
  const [minX, minY, minZ] = minC as [number, number, number];
  const nx = (maxC[0] as number) - minX + 1,
    ny = (maxC[1] as number) - minY + 1;
  const numeric = Number.isSafeInteger(nx * ny * ((maxC[2] as number) - minZ + 1));
  const chunks = new Set<number | string>();
  let visits = 0;
  for (let i = 0; i < regions.length; i += 6) {
    const x0 = Math.floor((regions[i] as number) / 8),
      x1 = Math.floor(((regions[i + 3] as number) - 1) / 8);
    const y0 = Math.floor((regions[i + 1] as number) / 8),
      y1 = Math.floor(((regions[i + 4] as number) - 1) / 8);
    const z0 = Math.floor((regions[i + 2] as number) / 8),
      z1 = Math.floor(((regions[i + 5] as number) - 1) / 8);
    for (let z = z0; z <= z1; z++)
      for (let y = y0; y <= y1; y++)
        for (let x = x0; x <= x1; x++) {
          if (++visits > 1_000_000) return DERIVED_PHYSICS_LIMITS.maxCandidateBytes + 1;
          // Exact local ordinals avoid allocating a string for every region/chunk
          // overlap. Very distant sparse input retains collision-free tuple keys.
          chunks.add(numeric ? x - minX + nx * (y - minY + ny * (z - minZ)) : `${x}/${y}/${z}`);
          if (inputBytes + chunks.size * 2048 > DERIVED_PHYSICS_LIMITS.maxCandidateBytes)
            return inputBytes + chunks.size * 2048;
        }
  }
  // Region copies are separate from native occupancy. A unique 8^3 chunk gets
  // an allocation-growth allowance for its cells, spatial headers and BVH.
  return inputBytes + chunks.size * 2048;
}

export function normalizeVoxelShapeInput(
  input: VoxelShapeInput,
): Result<NormalizedDerivedShapeInput, DerivedPhysicsError> {
  const base = normalizeDerivedShapeBase(input);
  if (!base.ok) return base;
  if (!tupleMatches(input.voxelSize, 3, positiveF32)) return invalidShape(input.id);
  for (let i = 0; i < input.regions.length; i++)
    if (!finiteF32((input.regions[i] as number) * (input.voxelSize[i % 3] as number)))
      return invalidShape(input.id);
  return ok(
    Object.freeze({
      ...input,
      regions: new Int32Array(input.regions),
      voxelSize: Object.freeze([...input.voxelSize]) as PhysicsVector,
      ...base.value,
    }),
  );
}

/** Validate explicit mass/inertia values before touching the backend. */
export function validateMassProperties(
  properties: PhysicsMassProperties | undefined,
): Result<PhysicsMassProperties | undefined, DerivedPhysicsError> {
  if (properties === undefined || properties.mode === 'automatic') {
    if (
      properties?.density !== undefined &&
      (!finite(properties.density) || properties.density <= 0)
    )
      return DerivedPhysicsError.fail('derived-mass-invalid', { actual: properties.density });
    return ok(properties);
  }
  if (
    !finite(properties.mass) ||
    properties.mass <= 0 ||
    !vectorFinite(properties.centerOfMass, 3) ||
    !vectorFinite(properties.principalInertia, 3) ||
    properties.principalInertia.some((value) => !finite(value) || value <= 0)
  )
    return DerivedPhysicsError.fail('derived-mass-invalid', { actual: properties });
  const frame = normalizedQuaternion(properties.principalInertiaLocalFrame ?? [0, 0, 0, 1]);
  if (frame === undefined)
    return DerivedPhysicsError.fail('derived-mass-invalid', {
      actual: properties.principalInertiaLocalFrame,
    });
  return ok(
    Object.freeze({
      ...properties,
      centerOfMass: [...properties.centerOfMass] as PhysicsVector,
      principalInertia: [...properties.principalInertia] as PhysicsVector,
      principalInertiaLocalFrame: frame,
    }),
  );
}

/** The required linear velocity correction for a committed COM change. */
export function preserveCenterOfMassVelocity(
  linearVelocity: PhysicsVector,
  angularVelocity: PhysicsVector,
  previousWorldCom: PhysicsVector,
  nextWorldCom: PhysicsVector,
): PhysicsVector {
  const dx = nextWorldCom[0] - previousWorldCom[0];
  const dy = nextWorldCom[1] - previousWorldCom[1];
  const dz = nextWorldCom[2] - previousWorldCom[2];
  return [
    linearVelocity[0] + angularVelocity[1] * dz - angularVelocity[2] * dy,
    linearVelocity[1] + angularVelocity[2] * dx - angularVelocity[0] * dz,
    linearVelocity[2] + angularVelocity[0] * dy - angularVelocity[1] * dx,
  ];
}

function validateCandidateIdentity(
  input: DerivedPhysicsCandidateInput,
): Result<never, DerivedPhysicsError> | undefined {
  const entity = input.entity;
  if (!nonNegInt(entity)) return invalidCandidate(entity);
  if (!nonNegInt(input.revision)) return invalidCandidate(entity, input.revision);
  if (!validId(input.sourceKey)) return invalidCandidate(entity, input.sourceKey);
  if (
    input.inputDigest !== undefined &&
    (typeof input.inputDigest !== 'string' || !/^[a-f0-9]{64}$/i.test(input.inputDigest))
  )
    return invalidCandidate(entity);
  return undefined;
}

function cloneCandidateShapes(
  input: DerivedPhysicsCandidateInput,
): Result<DerivedShapeInput[], DerivedPhysicsError> {
  const seen = new Set<string>();
  const shapes: DerivedShapeInput[] = [];
  for (const shape of input.shapes) {
    if (shape.kind === 'trimesh' && input.bodyType !== 'static')
      return DerivedPhysicsError.fail('derived-candidate-invalid', {
        entity: input.entity,
        shapeId: shape.id,
      });
    const normalized =
      shape.kind === 'heightfield'
        ? normalizeHeightfieldShapeInput(shape)
        : shape.kind === 'voxels'
          ? normalizeVoxelShapeInput(shape)
          : shape.kind === 'trimesh'
            ? normalizeTriangleMeshShapeInput(shape)
            : shape.kind === 'convex-compound'
              ? normalizeConvexCompoundShapeInput(shape)
              : normalizePrimitiveShapeInput(shape);
    if (!normalized.ok) return normalized;
    if (seen.has(normalized.value.id))
      return DerivedPhysicsError.fail('derived-shape-duplicate', {
        entity: input.entity,
        shapeId: normalized.value.id,
      });
    seen.add(normalized.value.id);
    shapes.push(normalized.value);
  }
  return ok(shapes);
}

function validateCandidateConstraints(
  input: DerivedPhysicsCandidateInput,
): Result<readonly PhysicsConstraintInput[], DerivedPhysicsError> {
  const constraints = input.constraints ?? [];
  const seen = new Set<string>();
  for (const constraint of constraints) {
    if (seen.has(constraint.id))
      return DerivedPhysicsError.fail('derived-constraint-invalid', {
        entity: input.entity,
        constraintId: constraint.id,
      });
    seen.add(constraint.id);
    for (const dep of [constraint.bodyASource, constraint.bodyBSource]) {
      if (!validId(dep.sourceKey) || !Number.isInteger(dep.revision) || dep.revision < 0)
        return DerivedPhysicsError.fail('derived-constraint-invalid', {
          entity: input.entity,
          constraintId: constraint.id,
        });
    }
  }
  return ok(constraints);
}

function cloneCandidateMotion(
  motion: DerivedPhysicsMotion | undefined,
  entity: number,
): Result<DerivedPhysicsMotion | undefined, DerivedPhysicsError> {
  if (motion === undefined) return ok(undefined);
  const rotation =
    motion.rotation === undefined ? undefined : normalizedQuaternion(motion.rotation);
  if (motion.rotation !== undefined && rotation === undefined)
    return invalidCandidate(entity, motion.rotation);
  if (
    !vectorFinite(motion.centerOfMass, 3) ||
    !vectorFinite(motion.linearVelocity, 3) ||
    !vectorFinite(motion.angularVelocity, 3)
  )
    return invalidCandidate(entity, motion);
  return ok(
    Object.freeze({
      centerOfMass: [...motion.centerOfMass] as PhysicsVector,
      linearVelocity: [...motion.linearVelocity] as PhysicsVector,
      angularVelocity: [...motion.angularVelocity] as PhysicsVector,
      ...(rotation === undefined ? {} : { rotation }),
    }),
  );
}

/** Snapshot an input without retaining caller-owned typed-array references. */
export function cloneDerivedPhysicsInput(
  input: DerivedPhysicsCandidateInput,
): Result<DerivedPhysicsCandidateInput, DerivedPhysicsError> {
  const envelope = candidateEnvelopeError(input);
  if (!envelope.ok) return envelope;
  const identityFailure = validateCandidateIdentity(input);
  if (identityFailure !== undefined) return identityFailure;
  const sourceTransform =
    input.sourceTransform === undefined
      ? undefined
      : Object.freeze({
          sceneMatrix: Object.freeze(input.sourceTransform.sceneMatrix.map(Math.fround)),
        });
  if (sourceTransform && !validSourceSceneMatrix(sourceTransform.sceneMatrix))
    return invalidCandidate(input.entity);
  const shapesResult = cloneCandidateShapes(input);
  if (!shapesResult.ok) return shapesResult;
  const shapes = shapesResult.value;
  if (
    sourceTransform !== undefined &&
    (input.bodyType !== 'static' ||
      input.motion !== undefined ||
      shapes.some((shape) => shape.kind !== 'convex-compound' && shape.kind !== 'trimesh'))
  )
    return invalidCandidate(input.entity);
  const motion = cloneCandidateMotion(input.motion, input.entity);
  if (!motion.ok) return motion;
  const mass = validateMassProperties(input.massProperties);
  if (!mass.ok) return mass;
  const constraintResult = validateCandidateConstraints(input);
  if (!constraintResult.ok) return constraintResult;
  return ok(
    Object.freeze({
      ...input,
      shapes: Object.freeze(shapes),
      ...(mass.value === undefined ? {} : { massProperties: mass.value }),
      ...(motion.value === undefined ? {} : { motion: motion.value }),
      ...(sourceTransform === undefined ? {} : { sourceTransform }),
      constraints: Object.freeze([...constraintResult.value]),
      velocityPolicy: input.velocityPolicy ?? 'preserve',
    }),
  );
}

/** Estimate retained private/public copies plus native geometry POD and metadata. */
export function estimateDerivedPhysicsInputBytes(input: DerivedPhysicsCandidateInput): number {
  const shapeBytes = input.shapes.reduce((sum, shape) => sum + shapeInputBytes(shape), 0);
  return (
    shapeBytes +
    (input.constraints?.length ?? 0) * 192 +
    (input.sourceTransform === undefined ? 0 : 16 * 4) +
    256
  );
}

const freezeVec3 = (v: PhysicsVector) => Object.freeze([v[0], v[1], v[2]] as const);

/** Immutable owned POD, including nested endpoint, limit and motor facts. */
export function clonePhysicsConstraintInput(input: PhysicsConstraintInput): PhysicsConstraintInput {
  const common = {
    ...input,
    bodyASource: Object.freeze({ ...input.bodyASource }),
    bodyBSource: Object.freeze({ ...input.bodyBSource }),
    anchorA: freezeVec3(input.anchorA),
    anchorB: freezeVec3(input.anchorB),
  };
  if (input.kind === 'spring')
    return Object.freeze(common as Extract<PhysicsConstraintInput, { kind: 'spring' }>);
  return Object.freeze({
    ...common,
    kind: 'hinge' as const,
    axis: freezeVec3(input.axis),
    ...(input.limits === undefined
      ? {}
      : { limits: Object.freeze([input.limits[0], input.limits[1]] as const) }),
    ...(input.motor === undefined ? {} : { motor: Object.freeze({ ...input.motor }) }),
  });
}
