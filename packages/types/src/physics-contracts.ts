// Physics error contracts.

import { DomainError } from './domain-error.js';
/** Closed `PhysicsErrorCode` union -- 8 members. */
export type PhysicsErrorCode = PhysicsErrorDetail['code'];

/** `wasm-load-failed` payload: carries the original error reason. */
export interface PhysicsWasmLoadFailedDetail {
  readonly code: 'wasm-load-failed';
  readonly reason: string;
}

/** `wasm-simd-unsupported` payload: carries the detection failure reason. */
export interface PhysicsWasmSimdUnsupportedDetail {
  readonly code: 'wasm-simd-unsupported';
  readonly reason: string;
}

/** `step-failed` payload: carries the WASM trap reason. */
export interface PhysicsStepFailedDetail {
  readonly code: 'step-failed';
  readonly reason: string;
}

/** `invalid-body-config` payload: carries the violating field + value. */
export interface PhysicsInvalidBodyConfigDetail {
  readonly code: 'invalid-body-config';
  readonly field: string;
  readonly value: unknown;
}

/** `body-not-found` payload: carries the entity that was not found. */
export interface PhysicsBodyNotFoundDetail {
  readonly code: 'body-not-found';
  readonly entity: number;
}

/** `collider-not-found` payload: carries the entity that was not found. */
export interface PhysicsColliderNotFoundDetail {
  readonly code: 'collider-not-found';
  readonly entity: number;
}

/** `backend-not-registered` payload: carries the attempted backend name. */
export interface PhysicsBackendNotRegisteredDetail {
  readonly code: 'backend-not-registered';
  readonly attemptedBackend: string;
}

/** RigidBody motion type — 3-state discriminant mirroring Rapier's Dynamic / Fixed / KinematicPositionBased triplet. */
export type RigidBodyType = 'static' | 'dynamic' | 'kinematic';

/** `controller-requires-kinematic` payload: carries the entity + actual body type. */
export interface PhysicsControllerRequiresKinematicDetail {
  readonly code: 'controller-requires-kinematic';
  readonly entity: number;
  readonly bodyType: RigidBodyType;
}

export type PhysicsErrorDetail =
  | PhysicsWasmLoadFailedDetail
  | PhysicsWasmSimdUnsupportedDetail
  | PhysicsStepFailedDetail
  | PhysicsInvalidBodyConfigDetail
  | PhysicsBodyNotFoundDetail
  | PhysicsColliderNotFoundDetail
  | PhysicsBackendNotRegisteredDetail
  | PhysicsControllerRequiresKinematicDetail;

export class PhysicsError extends DomainError<PhysicsErrorCode, PhysicsErrorDetail> {
  static fromDetail(expected: string, detail: PhysicsErrorDetail, hint?: string): PhysicsError {
    return new PhysicsError({ code: detail.code, expected, detail, hint });
  }

  constructor(args: {
    code: PhysicsErrorCode;
    expected: string;
    hint?: string | undefined;
    detail?: PhysicsErrorDetail;
  }) {
    const hint = args.hint ?? PHYSICS_ERROR_HINTS[args.code];
    super('PhysicsError', args.code, args.expected, hint, args.detail);
  }
}

/** Per-code `.hint` string literals SSOT. Exported so engine-physics error helpers and tests consume the same SSOT. */
export const PHYSICS_ERROR_HINTS: Readonly<Record<PhysicsErrorCode, string>> = {
  'wasm-load-failed':
    'dynamic import() or initialization of Rapier WASM failed; verify the physics backend payload and file path',
  'wasm-simd-unsupported':
    'WebAssembly.validate returned false for the SIMD test module; ensure browser supports WASM SIMD (Chrome 91+, Firefox 89+, Safari 16.4+)',
  'step-failed':
    'Rapier World.step threw a WASM trap; check for invalid body parameters or NaN values in transforms',
  'invalid-body-config':
    'check mass > 0 for dynamic bodies and valid shape parameters; see PhysicsError.detail.field',
  'body-not-found':
    'the entity handle did not resolve to a Rapier rigid body; ensure RigidBody was spawned before calling physics APIs',
  'collider-not-found':
    'the entity handle did not resolve to a Rapier collider; ensure Collider was spawned before calling physics APIs',
  'backend-not-registered':
    'PhysicsWorld resource not found; use createApp(canvas, { plugins: [physics3d] }) or manually register a backend',
  'controller-requires-kinematic':
    "moveAndSlide requires a kinematic RigidBody; set the entity's RigidBody.type to 'kinematic'",
};

// Runtime-layer contracts are re-exported by the public index barrel. Keeping
// this owner module independent prevents a reverse type dependency cycle.
