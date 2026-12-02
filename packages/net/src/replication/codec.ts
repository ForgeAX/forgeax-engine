import { err, ok, type Result } from '@forgeax/engine-types';
import { REPLICATION_PROTOCOL_PREFIX, REPLICATION_PROTOCOL_VERSION } from './constants';
import { NetError } from './errors';
import type { ReplicationLimits } from './profile';
import type {
  ReplicationDataPacket,
  ReplicationEntityRecord,
  ReplicationPacket,
  ReplicationPacketKind,
} from './protocol';

export type { ReplicationComponentRecord, ReplicationEntityRecord } from './protocol';

const TYPED_ARRAYS = {
  Float32Array,
  Float64Array,
  Int8Array,
  Int16Array,
  Int32Array,
  Uint8Array,
  Uint8ClampedArray,
  Uint16Array,
  Uint32Array,
} as const;

type TypedArrayName = keyof typeof TYPED_ARRAYS;
type PortableTypedArray = (typeof TYPED_ARRAYS)[TypedArrayName]['prototype'];

const PACKET_KINDS = {
  'session-open': true,
  'session-resume': true,
  baseline: true,
  delta: true,
  ack: true,
  application: true,
  rejection: true,
} as const satisfies Record<ReplicationPacketKind, true>;

const isPacketKind = (value: unknown): value is ReplicationPacketKind =>
  typeof value === 'string' && Object.hasOwn(PACKET_KINDS, value);
const isReplicationEntityKind = (value: unknown): value is ReplicationEntityRecord['kind'] =>
  value === 'upsert' || value === 'despawn';
const isSafeNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isSessionId = (value: unknown): boolean => isSafeNonNegativeInteger(value) && value > 0;
const validateSequence = (sequence: unknown): string | undefined =>
  isSessionId(sequence) ? undefined : 'sequence must be a positive safe integer';

function typedArrayName(value: unknown): TypedArrayName | undefined {
  if (!ArrayBuffer.isView(value)) return undefined;
  for (const [name, ctor] of Object.entries(TYPED_ARRAYS) as [
    TypedArrayName,
    (typeof TYPED_ARRAYS)[TypedArrayName],
  ][])
    if (value instanceof ctor) return name;
  return undefined;
}

function canonicalize(value: unknown): unknown {
  const name = typedArrayName(value);
  if (name !== undefined)
    return { $typedArray: name, values: Array.from(value as PortableTypedArray) };
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])]),
    );
  return value;
}

function reviveTypedArrays(
  value: unknown,
): { readonly value: unknown } | { readonly reason: string } {
  if (Array.isArray(value)) {
    const values: unknown[] = [];
    for (const item of value) {
      const revived = reviveTypedArrays(item);
      if ('reason' in revived) return revived;
      values.push(revived.value);
    }
    return { value: values };
  }
  if (value === null || typeof value !== 'object') return { value };
  const record = value as Record<string, unknown>;
  if ('$typedArray' in record) {
    if (
      Object.keys(record).length !== 2 ||
      typeof record.$typedArray !== 'string' ||
      !Array.isArray(record.values)
    )
      return { reason: 'typed-array tag must contain only an allowlisted name and values array' };
    const ctor = Object.hasOwn(TYPED_ARRAYS, record.$typedArray)
      ? TYPED_ARRAYS[record.$typedArray as TypedArrayName]
      : undefined;
    if (ctor === undefined || record.values.some((item) => typeof item !== 'number'))
      return { reason: 'typed-array tag contains an unsupported type or non-numeric value' };
    return { value: new ctor(record.values) };
  }
  const revived: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    const nested = reviveTypedArrays(item);
    if ('reason' in nested) return nested;
    revived[key] = nested.value;
  }
  return { value: revived };
}

const limitError = (limit: string, actual: number, maximum: number) =>
  new NetError({
    code: 'decode-limit-exceeded',
    expected: `${limit} must not exceed ${maximum}`,
    hint: 'reduce the replicated payload or configure matching declared limits',
    detail: { limit, actual, maximum },
  });

const invalid = (reason: string) =>
  new NetError({
    code: 'decode-invalid-payload',
    expected: `a version ${REPLICATION_PROTOCOL_VERSION} ${REPLICATION_PROTOCOL_PREFIX} packet`,
    hint: 'send bytes produced by the protocol-v2 replication codec',
    detail: { reason },
  });

function validateEntities(entities: readonly ReplicationEntityRecord[]): string | undefined {
  const ids = new Set<number>();
  for (const [entityIndex, entity] of entities.entries()) {
    if (
      entity === null ||
      typeof entity !== 'object' ||
      !isSafeNonNegativeInteger(entity.id) ||
      !isReplicationEntityKind(entity.kind) ||
      !Array.isArray(entity.components) ||
      ids.has(entity.id)
    )
      return `entity record ${entityIndex} has an invalid or duplicate identity`;
    ids.add(entity.id);
    for (const [componentIndex, component] of entity.components.entries()) {
      if (
        component === null ||
        typeof component !== 'object' ||
        typeof component.name !== 'string' ||
        component.name.length === 0 ||
        (component.operation !== undefined &&
          component.operation !== 'replace' &&
          component.operation !== 'remove') ||
        component.data === null ||
        typeof component.data !== 'object' ||
        Array.isArray(component.data) ||
        (component.operation === 'remove' && Object.keys(component.data).length !== 0)
      )
        return `component record ${entityIndex}:${componentIndex} has invalid fields`;
    }
  }
  return undefined;
}

function validatePacket(packet: ReplicationPacket): string | undefined {
  if (packet.version !== REPLICATION_PROTOCOL_VERSION)
    return 'packet protocol version is unsupported';
  if (!isPacketKind(packet.kind)) return 'packet kind is unsupported';
  if (!isSessionId(packet.sessionId)) return 'sessionId must be a positive safe integer';
  if (!isSafeNonNegativeInteger(packet.epoch)) return 'epoch must be a non-negative safe integer';
  switch (packet.kind) {
    case 'session-open':
    case 'session-resume':
      return packet.sequence === 0 ? undefined : 'session control sequence must be zero';
    case 'ack':
      return isSafeNonNegativeInteger(packet.acknowledgedSequence)
        ? undefined
        : 'acknowledgedSequence must be a non-negative safe integer';
    case 'application':
      return Array.isArray(packet.payload) &&
        packet.payload.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
        ? undefined
        : 'application payload must be an array of bytes';
    case 'rejection':
      return (
        validateSequence(packet.sequence) ??
        (isPacketKind(packet.rejectedKind) && typeof packet.reason === 'string'
          ? undefined
          : 'rejection details are invalid')
      );
    case 'baseline':
    case 'delta': {
      const sequence = validateSequence(packet.sequence);
      if (sequence !== undefined) return sequence;
      if (packet.kind === 'baseline' && packet.sequence !== 1)
        return 'baseline sequence must be one';
      if (typeof packet.tick !== 'number' || !Number.isSafeInteger(packet.tick))
        return 'tick must be a safe integer';
      if (typeof packet.fingerprint !== 'string') return 'fingerprint must be a string';
      return validateEntities(packet.entities);
    }
  }
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

const checkLimit = (
  limit: keyof ReplicationLimits,
  actual: number,
  limits: ReplicationLimits,
): NetError | null => (actual > limits[limit] ? limitError(limit, actual, limits[limit]) : null);

function validateLimits(packet: ReplicationPacket, limits: ReplicationLimits): NetError | null {
  if (packet.kind === 'application')
    return (
      checkLimit('maxBufferBytes', packet.payload.length, limits) ??
      checkLimit('maxArrayElements', packet.payload.length, limits)
    );
  if (!isReplicationDataPacket(packet)) return null;
  const entityLimit = checkLimit('maxEntities', packet.entities.length, limits);
  if (entityLimit) return entityLimit;
  let operations = 0;
  const visit = (value: unknown): NetError | null => {
    if (typeof value === 'string')
      return checkLimit('maxStringBytes', TEXT_ENCODER.encode(value).byteLength, limits);
    if (typedArrayName(value) !== undefined) {
      const contents = value as PortableTypedArray;
      return (
        checkLimit('maxBufferBytes', contents.byteLength, limits) ??
        checkLimit('maxArrayElements', contents.length, limits)
      );
    }
    if (Array.isArray(value)) {
      const arrayLimit = checkLimit('maxArrayElements', value.length, limits);
      if (arrayLimit) return arrayLimit;
      for (const item of value) {
        const problem = visit(item);
        if (problem) return problem;
      }
    } else if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value as Record<string, unknown>)) {
        const problem = visit(item);
        if (problem) return problem;
      }
    }
    return null;
  };
  for (const entity of packet.entities) {
    operations += entity.components.length;
    for (const component of entity.components) {
      const problem = visit(component.data);
      if (problem) return problem;
    }
  }
  return checkLimit('maxComponentOperations', operations, limits);
}

function parse(
  bytes: Uint8Array,
): { readonly packet: ReplicationPacket } | { readonly error: NetError } {
  const text = TEXT_DECODER.decode(bytes);
  const separator = text.indexOf('\n');
  if (separator < 0 || text.slice(0, separator) !== REPLICATION_PROTOCOL_PREFIX)
    return { error: invalid('packet prefix does not match protocol-v2') };
  try {
    const revived = reviveTypedArrays(JSON.parse(text.slice(separator + 1)));
    if ('reason' in revived) return { error: invalid(revived.reason) };
    if (revived.value === null || typeof revived.value !== 'object')
      return { error: invalid('packet must be an object') };
    const packet = revived.value as ReplicationPacket;
    const reason = validatePacket(packet);
    if (reason !== undefined) {
      if (typeof packet.version === 'number' && packet.version !== REPLICATION_PROTOCOL_VERSION)
        return {
          error: new NetError({
            code: 'protocol-unsupported-version',
            expected: `protocol version ${REPLICATION_PROTOCOL_VERSION}`,
            hint: 'upgrade the peer before sending replicated bytes',
            detail: {
              receivedVersion: packet.version,
              supportedVersion: REPLICATION_PROTOCOL_VERSION,
            },
          }),
        };
      return { error: invalid(reason) };
    }
    return { packet };
  } catch {
    return { error: invalid('payload is not valid JSON') };
  }
}

/** @internal Single data-kind classification of the closed packet union. */
export function isReplicationDataPacket(
  packet: ReplicationPacket,
): packet is ReplicationDataPacket {
  return packet.kind === 'baseline' || packet.kind === 'delta';
}

export function encodeReplicationPacket(
  packet: ReplicationPacket,
  limits: ReplicationLimits,
): Result<Uint8Array, NetError> {
  const reason = validatePacket(packet);
  if (reason !== undefined) return err(invalid(reason));
  const bytes = TEXT_ENCODER.encode(
    `${REPLICATION_PROTOCOL_PREFIX}\n${JSON.stringify(canonicalize(packet))}`,
  );
  const failure =
    checkLimit('maxMessageBytes', bytes.byteLength, limits) ?? validateLimits(packet, limits);
  return failure ? err(failure) : ok(bytes);
}

export function decodeReplicationPacket(
  bytes: Uint8Array,
  limits: ReplicationLimits,
): Result<ReplicationPacket, NetError> {
  const sizeFailure = checkLimit('maxMessageBytes', bytes.byteLength, limits);
  if (sizeFailure !== null) return err(sizeFailure);
  const parsed = parse(bytes);
  if ('error' in parsed) return err(parsed.error);
  const failure = validateLimits(parsed.packet, limits);
  return failure ? err(failure) : ok(parsed.packet);
}
