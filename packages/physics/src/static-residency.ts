import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { err, type Result } from '@forgeax/engine-types';
import type { PhysicsWorld } from './physics-world.js';

export type StaticResidencyErrorCode =
  | 'static-residency-invalid'
  | 'static-residency-stale'
  | 'static-residency-closed'
  | 'static-residency-fault';

export class StaticResidencyError extends Error {
  override readonly name = 'StaticResidencyError';
  readonly expected = 'one guarded static roster and the same native bodies until retirement';
  readonly hint = 'retire the candidate; rebuild physics after a native acceptance fault';
  constructor(
    readonly code: StaticResidencyErrorCode,
    readonly detail: {
      readonly reason: string;
      readonly entity?: number;
    },
    cause?: unknown,
  ) {
    super(`[${code}] ${detail.reason}`, { cause });
  }
}

export interface StaticResidentMember {
  readonly entity: EntityHandle;
  /** Effective authored participation; temporary preparation Disabled is independent. */
  readonly participates: boolean;
}

export interface StaticResidencyStatus {
  readonly phase:
    | 'preparing'
    | 'prepared'
    | 'active'
    | 'retiring'
    | 'retired'
    | 'closed'
    | 'failed';
  readonly participation: 'inactive' | 'active' | 'unconfirmed';
  readonly prepared: number;
  readonly remaining: number;
}

export interface StaticPhysicsGroup {
  isCurrent(): boolean;
  prepareStep(): Result<StaticResidencyStatus, StaticResidencyError>;
  /**
   * Caller owns the exclusive legal fixed boundary and preflights every source write.
   * A successful source callback accepts the complete effective roster synchronously.
   * A callback error must leave that roster unchanged; side effects are never rolled back.
   */
  accept(
    active: boolean,
    acceptSource: () => Result<void, unknown>,
  ): Result<void, StaticResidencyError>;
  retireStep(): Result<StaticResidencyStatus, StaticResidencyError>;
  inspect(): StaticResidencyStatus;
}

export interface StaticPhysicsResidencyInspection {
  readonly groups: number;
  readonly residents: number;
  readonly faulted: boolean;
  readonly pendingContactPairs?: number;
}

/**
 * Optional static-group staging capability on a PhysicsWorld.
 * Backends that support level static residency (such as RapierPhysicsWorld3D) implement
 * these methods. Level assembly probes `supportsStaticPhysicsGroups(physics)` instead of
 * checking a concrete backend class.
 *
 * Ownership rule: permission to operate on a staged static group is separate from solver
 * ownership. A borrowed solver outlives any level and is never disposed through this interface.
 */
export interface StaticPhysicsGroupOwner {
  beginStaticResidency(
    world: World,
    members: readonly StaticResidentMember[],
    guard: () => Result<void, unknown>,
    sourceParticipants?: number,
  ): Result<StaticPhysicsGroup, StaticResidencyError>;
  inspectStaticResidency?(): StaticPhysicsResidencyInspection;
}

export function supportsStaticPhysicsGroups(
  physics: unknown,
): physics is PhysicsWorld & StaticPhysicsGroupOwner {
  return (
    typeof physics === 'object' &&
    physics !== null &&
    typeof (physics as Partial<StaticPhysicsGroupOwner>).beginStaticResidency === 'function'
  );
}

/**
 * Begin a staged static physics group when the configured solver supports it.
 * Fails transactionally before mutating level state when no solver or an unsupported custom
 * 3D solver is configured.
 */
export function beginStaticPhysicsGroup(
  physics: unknown,
  world: World,
  members: readonly StaticResidentMember[],
  guard: () => Result<void, unknown>,
  sourceParticipants?: number,
): Result<StaticPhysicsGroup, StaticResidencyError> {
  if (!supportsStaticPhysicsGroups(physics)) {
    return err(
      new StaticResidencyError('static-residency-invalid', {
        reason: 'configured PhysicsWorld does not support staged static physics groups',
      }),
    );
  }
  return physics.beginStaticResidency(world, members, guard, sourceParticipants);
}
