import { type FieldVec3, ok, type Result, sha256Async } from '@forgeax/engine-types';
import {
  type DistanceFieldError,
  distanceFieldFailure,
  type MeshDistanceField,
} from './distance-field';
import {
  distanceFieldDataLayout,
  MESH_DISTANCE_FIELD_ARTIFACT_VERSION,
  readFieldData,
  writeFieldData,
} from './distance-field-artifact-layout';
import { fieldBrickNegativeSamples, MAX_DISTANCE_FIELD_BYTES } from './distance-field-bricks';

function qualityValid(field: MeshDistanceField) {
  const policy = field.policy,
    quality = field.quality;
  return (
    Number.isInteger(quality.negativeSamples) &&
    quality.negativeSamples >= 0 &&
    (policy.kind !== 'two-sided' || quality.negativeSamples === 0) &&
    (policy.kind !== 'signed-solid' || quality.negativeSamples >= 1) &&
    Number.isInteger(quality.testedTriangles) &&
    quality.testedTriangles >= (policy.kind === 'signed-solid' ? 4 : 1) &&
    quality.testedTriangles <= (policy.kind === 'two-sided' ? 65536 : 1024)
  );
}

/** Structural admission is shared by decoded artifacts and direct query snapshots. */
export function validateMeshDistanceField(
  field: MeshDistanceField,
): Result<void, DistanceFieldError> {
  const policy = field.policy;
  if (!policy || (policy.kind !== 'signed-solid' && policy.kind !== 'two-sided'))
    return distanceFieldFailure('unknown distance-field policy');
  if (
    !/^[a-f0-9]{64}$/.test(field.meshDigest) ||
    field.dimensions.length !== 3 ||
    field.origin.length !== 3 ||
    field.bounds.min.length !== 3 ||
    field.bounds.max.length !== 3 ||
    field.dimensions.some((v) => !Number.isInteger(v) || v < 3 || v > 68) ||
    !Number.isFinite(field.spacing) ||
    field.spacing <= 0 ||
    ![...field.origin, ...field.bounds.min, ...field.bounds.max].every((v) =>
      Number.isFinite(Math.fround(v)),
    ) ||
    field.bounds.min.some(
      (v, a) =>
        (policy.kind === 'signed-solid'
          ? v >= (field.bounds.max[a] ?? -Infinity)
          : v > (field.bounds.max[a] ?? -Infinity)) || v < (field.origin[a] ?? Infinity),
    ) ||
    field.bounds.max.some(
      (v, a) => v > (field.origin[a] ?? 0) + ((field.dimensions[a] ?? 0) - 1) * field.spacing,
    ) ||
    !qualityValid(field)
  )
    return distanceFieldFailure('invalid, incomplete or inconsistent distance-field payload');
  if (fieldBrickNegativeSamples(field) !== field.quality.negativeSamples)
    return distanceFieldFailure(
      'invalid brick addresses, padding, storage budget or negative count',
    );
  const layout = distanceFieldDataLayout(field.bricks.length, field.values.length);
  if (!layout.ok) return layout;
  if (!Number.isFinite(policy.errorBound) || policy.errorBound < (Math.sqrt(3) * field.spacing) / 2)
    return distanceFieldFailure('invalid geometric distance bound');
  return ok(undefined);
}

/** Version 5 stores exact bricked geometric distance samples. */
export async function encodeMeshDistanceField(
  field: MeshDistanceField,
): Promise<Result<Uint8Array, DistanceFieldError>> {
  const valid = validateMeshDistanceField(field);
  if (!valid.ok) return valid;
  const layout = distanceFieldDataLayout(field.bricks.length, field.values.length);
  if (!layout.ok) return layout;
  const channels = new Map<string, ArrayLike<number>>([
    ['bricks', field.bricks],
    ['values', field.values],
  ]);
  const samples = new Uint8Array(layout.value.byteLength);
  if (!writeFieldData(samples, layout.value, channels))
    return distanceFieldFailure('derived field channel writer mismatch');
  const { values: _, bricks: __, ...metadata } = field;
  const header = new TextEncoder().encode(
    JSON.stringify({
      version: MESH_DISTANCE_FIELD_ARTIFACT_VERSION,
      ...metadata,
      valueCount: field.values.length,
    }),
  );
  if (header.length > 4096)
    return distanceFieldFailure(
      'derived field metadata exceeds artifact header budget',
      'distance-field-limit',
    );
  const start = Math.ceil((4 + header.length) / 16) * 16,
    bytes = new Uint8Array(start + samples.length + 64);
  new DataView(bytes.buffer).setUint32(0, header.length, true);
  bytes.set(header, 4);
  bytes.set(samples, start);
  bytes.set(new TextEncoder().encode(await sha256Async(bytes.subarray(0, -64))), bytes.length - 64);
  return ok(bytes);
}

function artifactDimensionsValid(dimensions: unknown): dimensions is FieldVec3 {
  return (
    Array.isArray(dimensions) &&
    dimensions.length === 3 &&
    dimensions.every((n) => Number.isInteger(n) && n >= 3 && n <= 68)
  );
}

function alignedArtifactBody(bytes: Uint8Array, headerLength: number): Uint8Array | null {
  const start = Math.ceil((4 + headerLength) / 16) * 16;
  for (let i = 4 + headerLength; i < start; i++) if (bytes[i] !== 0) return null;
  return bytes.subarray(start, -64);
}

/** Stale dense artifacts require a producer rebuild; no second runtime representation. */
export async function decodeMeshDistanceField(
  bytes: Uint8Array,
  expectedMeshDigest: string,
): Promise<Result<MeshDistanceField, DistanceFieldError>> {
  try {
    if (bytes.byteLength < 80 || bytes.byteLength > 16 + 4096 + MAX_DISTANCE_FIELD_BYTES + 64)
      return distanceFieldFailure('invalid artifact byte length');
    if (
      (await sha256Async(bytes.subarray(0, -64))) !== new TextDecoder().decode(bytes.subarray(-64))
    )
      return distanceFieldFailure('distance-field artifact digest mismatch');
    const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
      0,
      true,
    );
    if (headerLength > 4096 || headerLength + 4 >= bytes.length - 64)
      return distanceFieldFailure('missing artifact header or samples');
    const header = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(4, 4 + headerLength)),
    );
    if (
      header.version !== MESH_DISTANCE_FIELD_ARTIFACT_VERSION ||
      header.meshDigest !== expectedMeshDigest
    )
      return distanceFieldFailure(
        'unsupported or stale distance-field artifact; rebuild its producer',
      );
    if (!artifactDimensionsValid(header.dimensions))
      return distanceFieldFailure('invalid artifact dimensions');
    const brickCount = header.dimensions.reduce((n: number, d: number) => n * Math.ceil(d / 4), 1);
    const layout = distanceFieldDataLayout(brickCount, header.valueCount);
    if (!layout.ok) return layout;
    const body = alignedArtifactBody(bytes, headerLength);
    if (!body) return distanceFieldFailure('nonzero artifact alignment padding');
    const channels = readFieldData(body, layout.value);
    if (!channels)
      return distanceFieldFailure(
        'truncated, overlapping or noncanonical derived field channel span',
      );
    const bricks = channels.get('bricks'),
      values = channels.get('values');
    if (!(bricks instanceof Uint32Array) || !(values instanceof Float32Array))
      return distanceFieldFailure('artifact sample channels missing');
    const { version: _, valueCount: __, ...metadata } = header;
    const field: MeshDistanceField = { ...metadata, bricks, values };
    const valid = validateMeshDistanceField(field);
    if (!valid.ok) return valid;
    return ok(field);
  } catch {
    return distanceFieldFailure('malformed distance-field artifact');
  }
}
