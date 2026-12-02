import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type PhysicsQuaternion,
  type PhysicsVector,
  validPrimitiveDimensions,
} from './derived-physics.js';
import { finitePhysicsVector, unitPhysicsQuaternion } from './managed-joints.js';

/** Shared read-only 3D volume query policy. Motion is a finite displacement. */
export interface PhysicsSweepQuery {
  readonly origin: PhysicsVector;
  readonly motion: PhysicsVector;
  readonly maxHits: number;
  readonly filterMask?: number;
  readonly excludeEntities?: readonly number[];
  /** Native queries include sensors by default. */
  readonly includeSensors?: boolean;
  /** Moving casts can ignore bodies overlapping the initial pose. Stationary
   * queries always report current overlaps. Omission means report. */
  readonly initialOverlap?: 'report' | 'ignore';
}
export interface ShapeSweepContact {
  readonly entity: number;
  /** Detached world-space witness and outward normal on the target collider. */
  readonly point: PhysicsVector;
  readonly normal: PhysicsVector;
  readonly fraction: number;
}
export interface ShapeSweepResult {
  /** First-impact batch, with each body entity occurring once. A stationary
   * query returns current overlaps at fraction zero. */
  readonly hits: readonly ShapeSweepContact[];
  readonly truncated: boolean;
}
export type PhysicsQueryField = keyof PhysicsSweepQuery | 'radius' | 'shape' | 'rotation' | 'query';
interface PhysicsQueryDetails {
  'physics-query-invalid': { readonly field: PhysicsQueryField; readonly reason: string };
  'physics-query-unavailable': { readonly reason: string };
  'physics-query-failed': { readonly reason: string };
}
export type PhysicsQueryErrorCode = keyof PhysicsQueryDetails;
export type PhysicsQueryFailure = {
  [Code in PhysicsQueryErrorCode]: PhysicsQueryError<Code>;
}[PhysicsQueryErrorCode];
export class PhysicsQueryError<
  Code extends PhysicsQueryErrorCode = PhysicsQueryErrorCode,
> extends Error {
  override readonly name = 'PhysicsQueryError';
  readonly expected = 'a healthy synchronized physics state and finite native shape-query inputs';
  readonly hint =
    'inspect detail; repair the query or finish/recover the physics state before querying';
  constructor(
    readonly code: Code,
    readonly detail: PhysicsQueryDetails[Code],
  ) {
    super(`[${code}] ${detail.reason}`);
  }
}
function invalidQuery(field: PhysicsQueryField, reason: string) {
  return err(new PhysicsQueryError('physics-query-invalid', { field, reason }));
}

function validExcludedEntities(entities: readonly number[]): boolean {
  if (!Array.isArray(entities)) return false;
  for (const entity of entities) if (!Number.isSafeInteger(entity) || entity < 0) return false;
  return true;
}

export function validatePhysicsSweepQuery(
  input: PhysicsSweepQuery,
): Result<void, PhysicsQueryFailure> {
  if (!input || typeof input !== 'object') return invalidQuery('query', 'query object required');
  if (!finitePhysicsVector(input.origin, 3))
    return invalidQuery('origin', 'finite float32 origin required');
  if (!finitePhysicsVector(input.motion, 3))
    return invalidQuery('motion', 'finite float32 displacement required');
  if (!Number.isSafeInteger(input.maxHits) || input.maxHits < 1)
    return invalidQuery('maxHits', 'positive safe integer contact budget required');
  if (
    input.filterMask !== undefined &&
    (!Number.isInteger(input.filterMask) || input.filterMask < 0 || input.filterMask > 0xffffffff)
  )
    return invalidQuery('filterMask', 'unsigned packed 32-bit interaction groups required');
  if (input.excludeEntities !== undefined && !validExcludedEntities(input.excludeEntities))
    return invalidQuery('excludeEntities', 'finite non-negative entity identities required');
  if (input.includeSensors !== undefined && typeof input.includeSensors !== 'boolean')
    return invalidQuery('includeSensors', 'boolean sensor policy required');
  if (
    input.initialOverlap !== undefined &&
    input.initialOverlap !== 'report' &&
    input.initialOverlap !== 'ignore'
  )
    return invalidQuery('initialOverlap', 'report or ignore initial-overlap policy required');
  return ok(undefined);
}

/** Convex primitive geometry in local axes; capsule/cylinder use the local Y axis. */
export type SweepShape =
  | { readonly kind: 'sphere'; readonly radius: number }
  | { readonly kind: 'cuboid'; readonly halfExtents: PhysicsVector }
  | { readonly kind: 'capsule'; readonly radius: number; readonly halfHeight: number }
  | { readonly kind: 'cylinder'; readonly radius: number; readonly halfHeight: number };
export interface ShapeSweepQuery extends PhysicsSweepQuery {
  readonly shape: SweepShape;
  /** Unit world-space orientation; omitted means identity. */
  readonly rotation?: PhysicsQuaternion;
}

/** A sphere sweep uses the same first-impact batch and detached contact witnesses. */
export interface SphereSweepQuery extends PhysicsSweepQuery {
  readonly radius: number;
}
export interface SphereSweepContact extends ShapeSweepContact {}
export interface SphereSweepResult extends ShapeSweepResult {
  readonly hits: readonly SphereSweepContact[];
}

export function validateSphereSweepQuery(
  input: SphereSweepQuery,
): Result<void, PhysicsQueryFailure> {
  const common = validatePhysicsSweepQuery(input);
  if (!common.ok) return common;
  return validPrimitiveDimensions({ kind: 'sphere', radius: input.radius })
    ? common
    : invalidQuery('radius', 'positive finite float32 radius required');
}

export function validateShapeSweepQuery(input: ShapeSweepQuery): Result<void, PhysicsQueryFailure> {
  const common = validatePhysicsSweepQuery(input);
  if (!common.ok) return common;
  if (input.rotation !== undefined && !unitPhysicsQuaternion(input.rotation))
    return invalidQuery('rotation', 'finite unit world-space quaternion required');
  return validPrimitiveDimensions(input.shape)
    ? common
    : invalidQuery('shape', 'supported convex primitive with finite float32 dimensions required');
}
