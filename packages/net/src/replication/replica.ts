import type { Component, EntityHandle, World } from '@forgeax/engine-ecs';
import { classifyEntityField } from '@forgeax/engine-ecs/externalization';
import { componentSchema } from '@forgeax/engine-ecs/internal';
import { err, ok, type Result } from '@forgeax/engine-types';
import { decodeReplicationPacket, isReplicationDataPacket } from './codec';
import { NetError } from './errors';
import {
  type ReplicaInterpolation,
  ReplicaPresentation,
  type ReplicaPresentedValue,
} from './interpolation';
import type { ReplicationLimits, ReplicationProfile } from './profile';
import type { ReplicationDataPacket } from './protocol';

export type ReplicaPacketOutcome = 'accepted' | 'duplicate' | 'ignored-old-epoch';

type NetErrInit = ConstructorParameters<typeof NetError>[0];
const netErr = (
  code: NetErrInit['code'],
  expected: string,
  hint: string,
  detail: NetErrInit['detail'],
): Result<never, NetError> =>
  err(new NetError({ code, expected, hint, detail } as NetErrInit) as NetError);

export class ReplicaCoordinator {
  readonly #world: World;
  readonly #profile: ReplicationProfile;
  readonly #entities = new Map<number, EntityHandle>();
  #lastTick = 0;
  #epoch = -1;
  #lastSequence = 0;
  #stopped = false;
  readonly #presentation: ReplicaPresentation | undefined;
  constructor(world: World, profile: ReplicationProfile, interpolation?: ReplicaInterpolation) {
    this.#world = world;
    this.#profile = profile;
    this.#presentation = interpolation && new ReplicaPresentation(interpolation);
  }
  /** Move presentation time forward. Call once per presented frame. */
  advance(deltaSeconds: number): void {
    this.#presentation?.advance(deltaSeconds);
  }
  /**
   * The interpolated value of an interpolated component, or undefined when the
   * component is not interpolated or the entity does not have it.
   * `readComponent` keeps returning what the authority sent.
   */
  present(id: number, component: Component): ReplicaPresentedValue | undefined {
    return this.#presentation?.present(id, component);
  }
  entityFor(id: number): EntityHandle | undefined {
    return this.#entities.get(id);
  }
  readComponent(id: number, component: Component): Record<string, unknown> | undefined {
    const entity = this.#entities.get(id);
    if (entity === undefined) return undefined;
    const read = this.#world.get(entity, component);
    return read.ok ? (read.value as Record<string, unknown>) : undefined;
  }
  snapshot(): readonly { id: number; components: readonly string[] }[] {
    return [...this.#entities]
      .map(([id, entity]) => ({
        id,
        components: this.#profile.components
          .filter((component) => this.#world.get(entity, component).ok)
          .map((component) => component.name),
      }))
      .sort((a, b) => a.id - b.id);
  }
  /** Remove the last replica baseline when the authority connection closes. */
  clear(): void {
    for (const entity of this.#entities.values()) this.#world.despawn(entity).unwrap();
    this.#entities.clear();
    this.#presentation?.clear();
    this.#epoch = -1;
    this.#lastSequence = 0;
    this.#lastTick = 0;
  }
  get stopped(): boolean {
    return this.#stopped;
  }
  get tick(): number {
    return this.#lastTick;
  }
  #entityReferences(value: unknown): readonly unknown[] {
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      return Array.from(value as ArrayLike<unknown>);
    }
    return [];
  }
  #validate(packet: ReplicationDataPacket): Result<ReplicaPacketOutcome, NetError> {
    if (this.#stopped)
      return netErr(
        'apply-invariant-failed',
        'an active replica coordinator',
        'create a new session after a fatal apply failure',
        { reason: 'replication stopped' },
      );
    if (packet.fingerprint !== this.#profile.fingerprint)
      return netErr(
        'schema-invalid',
        'a batch for the negotiated replication profile',
        'complete handshake before applying replication bytes',
        { component: '', reason: 'fingerprint mismatch' },
      );
    const newEpoch = packet.epoch > this.#epoch;
    if (this.#epoch < 0 && packet.kind !== 'baseline')
      return netErr(
        'session-illegal-transition',
        'a baseline before any delta in a session epoch',
        'accept a complete authoritative baseline before applying deltas',
        { from: 'connecting', to: packet.kind },
      );
    if (newEpoch && (packet.kind !== 'baseline' || packet.sequence !== 1))
      return netErr(
        'session-illegal-transition',
        'a sequence-one baseline at the start of a new epoch',
        'request a fresh baseline before applying the next delta',
        { from: 'resyncing', to: packet.kind },
      );
    if (packet.epoch < this.#epoch) return ok('ignored-old-epoch');
    if (
      (packet.kind === 'baseline' && !newEpoch && this.#lastSequence >= 1) ||
      (packet.kind === 'delta' && packet.sequence <= this.#lastSequence)
    )
      return ok('duplicate');
    if (packet.kind === 'delta' && packet.sequence !== this.#lastSequence + 1)
      return netErr(
        'ordering-invalid-tick',
        'the next contiguous replication sequence',
        'request a fresh baseline when a sequence gap is detected',
        { receivedTick: packet.sequence, lastTick: this.#lastSequence },
      );
    if (!newEpoch && packet.tick <= this.#lastTick)
      return netErr(
        'ordering-invalid-tick',
        'a strictly monotonic authority tick',
        'discard duplicate, stale, and out-of-order batches',
        { receivedTick: packet.tick, lastTick: this.#lastTick },
      );
    const batchIds = new Set<number>();
    const knownIds = newEpoch ? new Set<number>() : new Set(this.#entities.keys());
    for (const record of packet.entities) {
      if (!Number.isSafeInteger(record.id) || record.id <= 0 || batchIds.has(record.id))
        return netErr(
          'identity-invalid',
          'unique non-zero NetEntityId values',
          'use session-issued identity values exactly once per batch',
          { id: record.id, reason: 'zero, invalid, or duplicate identity' },
        );
      batchIds.add(record.id);
    }
    for (const record of packet.entities) {
      if (record.kind === 'despawn' && !knownIds.has(record.id))
        return netErr(
          'identity-invalid',
          'a known identity for despawn',
          'do not reuse or despawn unknown network identities',
          { id: record.id, reason: 'unknown identity' },
        );
      for (const entry of record.components) {
        const component = this.#profile.components.find((c) => c.name === entry.name);
        if (component === undefined)
          return netErr(
            'schema-invalid',
            'a component selected by the negotiated profile',
            'send only components from the ordered replication profile',
            { component: entry.name, reason: 'unselected component' },
          );
        if (entry.operation === 'remove') continue;
        for (const [field, value] of Object.entries(entry.data)) {
          if (!(field in componentSchema(component)))
            return netErr(
              'schema-invalid',
              'component fields declared by the negotiated ECS schema',
              'send only fields declared by the replicated component token',
              { component: entry.name, reason: `unknown field ${field}` },
            );
          const kind = classifyEntityField(component, field);
          const refs = kind?.isArray ? this.#entityReferences(value) : kind ? [value] : [];
          for (const reference of refs)
            if (
              reference !== null &&
              (typeof reference !== 'number' ||
                reference === 0 ||
                (!knownIds.has(reference) && !batchIds.has(reference)))
            )
              return netErr(
                'remap-unresolved-reference',
                'every entity reference to resolve in the current or same batch',
                'include the referenced spawn in this batch; cross-batch pending references are unsupported',
                { id: record.id, referencedId: Number(reference) },
              );
        }
      }
    }
    return ok('accepted');
  }
  #resolveRef(id: unknown): EntityHandle | null {
    if (id === null) return null;
    const reference = this.#entities.get(id as number);
    if (reference === undefined) throw new Error(`missing entity reference ${id}`);
    return reference;
  }
  apply(packet: ReplicationDataPacket): Result<ReplicaPacketOutcome, NetError> {
    const decision = this.#validate(packet);
    if (!decision.ok || decision.value !== 'accepted') return decision;
    try {
      if (packet.epoch > this.#epoch) {
        for (const entity of this.#entities.values()) this.#world.despawn(entity).unwrap();
        this.#entities.clear();
        // A new epoch is a discontinuity: nothing blends across it.
        this.#presentation?.clear();
      }
      for (const record of packet.entities)
        if (record.kind === 'upsert' && !this.#entities.has(record.id))
          this.#entities.set(record.id, this.#world.spawn().unwrap());
      for (const record of packet.entities)
        if (record.kind === 'upsert') {
          const entity = this.#entities.get(record.id);
          if (entity === undefined) throw new Error(`missing allocated entity ${record.id}`);
          for (const entry of record.components) {
            const component = this.#profile.components.find((c) => c.name === entry.name);
            if (component === undefined) throw new Error(`missing profile component ${entry.name}`);
            if (entry.operation === 'remove') {
              const removal = this.#world.removeComponent(entity, component);
              if (!removal.ok) throw removal.error;
              this.#presentation?.drop(record.id, component);
              continue;
            }
            const data = Object.fromEntries(
              Object.entries(entry.data).map(([field, value]) => {
                const kind = classifyEntityField(component, field);
                if (kind === null) return [field, value];
                return [
                  field,
                  kind.isArray
                    ? this.#entityReferences(value).map((id) => this.#resolveRef(id))
                    : this.#resolveRef(value),
                ];
              }),
            ) as never;
            const write = this.#world.get(entity, component).ok
              ? this.#world.set(entity, component, data)
              : this.#world.addComponent(entity, { component, data });
            if (!write.ok) throw write.error;
            this.#presentation?.accept(
              record.id,
              component,
              this.#world.get(entity, component).unwrap() as Record<string, unknown>,
            );
          }
        }
      for (const record of packet.entities)
        if (record.kind === 'despawn') {
          const entity = this.#entities.get(record.id);
          if (entity === undefined) throw new Error(`missing despawn entity ${record.id}`);
          this.#world.despawn(entity).unwrap();
          this.#entities.delete(record.id);
          this.#presentation?.drop(record.id);
        }
      this.#epoch = packet.epoch;
      this.#lastSequence = packet.sequence;
      this.#lastTick = packet.tick;
      return ok('accepted');
    } catch (cause) {
      this.#stopped = true;
      return netErr(
        'apply-invariant-failed',
        'ECS apply invariants to accept a validated batch',
        'stop this replication session and inspect the ECS error',
        { reason: cause instanceof Error ? cause.message : String(cause) },
      );
    }
  }
}
export function createReplicaCoordinator(
  world: World,
  profile: ReplicationProfile,
  interpolation?: ReplicaInterpolation,
): ReplicaCoordinator {
  return new ReplicaCoordinator(world, profile, interpolation);
}
export function applyReplicationPacket(
  replica: ReplicaCoordinator,
  packet: ReplicationDataPacket,
): Result<ReplicaPacketOutcome, NetError> {
  return replica.apply(packet);
}

export function decodeAndApplyReplicationPacket(
  replica: ReplicaCoordinator,
  bytes: Uint8Array,
  limits: ReplicationLimits,
): Result<ReplicaPacketOutcome, NetError> {
  const decoded = decodeReplicationPacket(bytes, limits);
  if (!decoded.ok) return err(decoded.error);
  if (!isReplicationDataPacket(decoded.value))
    return netErr(
      'decode-invalid-payload',
      'a baseline or delta replication packet',
      'apply only data packets through the replica coordinator',
      { reason: 'control packet cannot be applied as ECS data' },
    );
  return replica.apply(decoded.value);
}
