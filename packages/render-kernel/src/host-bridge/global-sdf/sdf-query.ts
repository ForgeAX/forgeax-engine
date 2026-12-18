import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
import { ok, type Result } from '@forgeax/engine-types';
import { type RayReferenceError, rayReferenceFailure } from './scene.js';
import { packGeometricField, SDF_BRICK_EDGE, SdfFieldUpload } from './sdf-field-storage.js';
import {
  type FieldVec3,
  type MeshDistanceField,
  validateMeshDistanceField,
} from './sdf-geom-helpers.js';
import { SDF_INSTANCE_WGSL } from './sdf-instance-wgsl.js';
import { appendSdfSceneCandidates } from './sdf-scene-candidates.js';
import { sdfPlacementTransform } from './sdf-scene-placement.js';
import { packSceneSurface, sdfSurfaceRowAddress } from './sdf-scene-surface.js';
import type { SdfSurfaceCoverage } from './sdf-surface-coverage.js';
import { type SdfSurfacePlacement, sdfSurfacePlacement } from './sdf-surface-storage.js';
import type { SdfPlacementBounds } from './sdf-transform-certificate.js';

export const SdfQueryStatus = {
  miss: 0,
  surfaceBand: 1,
  insideStart: 2,
  stepBudget: 3,
  missingField: 4,
  /** Approximate scene visibility; metrics.y is zero, not a geometric uncertainty bound. */
  visibilityHit: 5,
} as const;
export interface SdfMeshInstance {
  readonly instanceId: number;
  readonly geometryId: number;
  readonly mask: number;
  readonly transform: ArrayLike<number>;
  /** Accepted placement opacity in the canonical primitive namespace. Unknown alpha
   * retains complete geometry and is unavailable only where an intersection may matter;
   * unqualified/custom geometry remains wholly unavailable. */
  readonly surfaceCoverage?: SdfSurfaceCoverage;
  /** Only an exact accepted asset-version owner supplies this fixed storage. */
  readonly fieldUpload?: SdfFieldUpload;
  readonly field:
    | MeshDistanceField
    | {
        readonly missing: true;
        readonly bounds: { readonly min: FieldVec3; readonly max: FieldVec3 };
      };
}
export function sdfInstanceKey(instance: SdfMeshInstance): string {
  return JSON.stringify([
    instance.instanceId,
    instance.geometryId,
    instance.mask,
    Array.from(instance.transform),
    instance.surfaceCoverage ?? 'opaque',
    'missing' in instance.field
      ? instance.field.bounds
      : [
          instance.field.meshDigest,
          instance.field.policy,
          instance.field.dimensions,
          instance.field.origin,
          instance.field.spacing,
        ],
  ]);
}
export interface SdfQueryOptions {
  readonly maxSteps?: number;
  /** Ray distance favors diffuse coverage; clearance reduces reflection self-occlusion. */
  readonly visibilityExpansion?: 'clearance' | 'ray-distance';
}
/** Private owner payload for one exact ordered field-upload layout. */
export interface SdfSceneFieldPayload {
  readonly uploads: readonly SdfFieldUpload[];
  readonly offsets: ReadonlyMap<SdfFieldUpload, number>;
  readonly wordLength: number;
  readonly initialization: Readonly<{
    version: string;
    byteLength: number;
    copyInto(target: Uint8Array): boolean;
  }>;
}
export const SDF_HIT_STRIDE = 64;
export const SDF_INSTANCE_STRIDE = 144;
export const SDF_SAMPLE_WGSL = RENDER_WGSL_ASSETS['raytracing/sdf-query/sdf-sample']
  .replaceAll('__FX_RTPL_0__', String(SDF_INSTANCE_WGSL))
  .replaceAll('__FX_RTPL_1__', String(SDF_BRICK_EDGE));
export const SDF_TRACE_WGSL = RENDER_WGSL_ASSETS['raytracing/sdf-query/sdf-trace']
  .replaceAll('__FX_RTPL_0__', String(SDF_SAMPLE_WGSL))
  .replaceAll('__FX_RTPL_1__', String(SdfQueryStatus.miss))
  .replaceAll('__FX_RTPL_2__', String(SdfQueryStatus.missingField))
  .replaceAll('__FX_RTPL_3__', String(SdfQueryStatus.miss))
  .replaceAll('__FX_RTPL_4__', String(SdfQueryStatus.missingField))
  .replaceAll('__FX_RTPL_5__', String(SdfQueryStatus.visibilityHit))
  .replaceAll('__FX_RTPL_6__', String(SdfQueryStatus.stepBudget))
  .replaceAll('__FX_RTPL_7__', String(SdfQueryStatus.stepBudget))
  .replaceAll('__FX_RTPL_8__', String(SdfQueryStatus.insideStart))
  .replaceAll('__FX_RTPL_9__', String(SdfQueryStatus.surfaceBand))
  .replaceAll('__FX_RTPL_10__', String(SdfQueryStatus.stepBudget))
  .replaceAll('__FX_RTPL_11__', String(SdfQueryStatus.stepBudget))
  .replaceAll('__FX_RTPL_12__', String(SdfQueryStatus.miss))
  .replaceAll('__FX_RTPL_13__', String(SdfQueryStatus.surfaceBand))
  .replaceAll('__FX_RTPL_14__', String(SdfQueryStatus.visibilityHit));
export const SDF_QUERY_WGSL = RENDER_WGSL_ASSETS['raytracing/sdf-query/sdf-query'].replaceAll(
  '__FX_RTPL_0__',
  String(SDF_TRACE_WGSL),
);

/** One bounded snapshot. Missing field entries retain bounds so they cannot become sky. */

/** Shared frozen scene packing for query, composition and diffuse transport kernels. */
function sdfSceneCapacity(count: number, maximum: number, capacity: number) {
  return (
    Number.isInteger(maximum) &&
    maximum >= 1 &&
    maximum <= 1024 &&
    count <= maximum &&
    Number.isInteger(capacity) &&
    capacity >= Math.max(1, count) &&
    capacity <= maximum
  );
}

/** Repack a complete placement row, retaining only the admitted immutable Mesh payload address. */
export function repackSdfPlacementRow(instance: SdfMeshInstance, canonical: Uint8Array) {
  if (canonical.byteLength !== SDF_INSTANCE_STRIDE)
    return rayReferenceFailure('a complete canonical SDF instance row is required');
  const original = new DataView(canonical.buffer, canonical.byteOffset, canonical.byteLength);
  if (
    original.getUint32(64, true) !== instance.instanceId ||
    original.getUint32(68, true) !== instance.geometryId ||
    original.getUint32(76, true) !== instance.mask
  )
    return rayReferenceFailure('SDF placement identity must match its admitted row');
  const pose = sdfPlacementTransform(instance.transform);
  if (!pose.ok) return pose;
  const bytes = canonical.slice();
  const view = new DataView(bytes.buffer);
  pose.value.inverse.forEach((value, axis) => {
    view.setFloat32(axis * 4, value, true);
  });
  const field = instance.field;
  const sampled = !('missing' in field) && field.policy.kind === 'sampled-visibility';
  const error =
    'missing' in field || field.policy.kind === 'sampled-visibility' ? 0 : field.policy.errorBound;
  const spacing = 'missing' in field ? 0 : field.spacing;
  view.setFloat32(132, sampled ? 0 : (2 * error + spacing * 0.02) * pose.value.scaleBound, true);
  return ok({ bytes, forward: pose.value.matrix, inverse: pose.value.inverse });
}
type PreparedSdfSurface = Extract<ReturnType<typeof packSceneSurface>, { ok: true }>['value'];
type SdfFieldLayout =
  | {
      readonly kind: 'surface';
      readonly surface: PreparedSdfSurface;
      readonly segments: (Uint32Array | SdfFieldUpload)[];
      readonly offsets: Map<object, number>;
      wordCount: number;
    }
  | {
      readonly kind: 'static';
      readonly payload: SdfSceneFieldPayload;
      readonly used: SdfFieldUpload[];
      readonly offsets: Map<object, number>;
    };

export function packSdfScene(
  source: readonly SdfMeshInstance[],
  maxInstances = 64,
  capacity = Math.max(1, source.length),
  sourceEpoch?: number,
): Result<
  {
    instances: Uint8Array;
    fields: Uint8Array;
    surface: SdfSurfacePlacement;
    /** Immutable cold-pack facts, not valid for a later in-place edit. */
    placementBounds: readonly (SdfPlacementBounds | undefined)[];
  },
  RayReferenceError
> {
  if (!sdfSceneCapacity(source.length, maxInstances, capacity))
    return rayReferenceFailure(`SDF profile allows ${maxInstances} instances (maximum 1024)`, true);
  const surface = packSceneSurface(source, capacity);
  if (!surface.ok) return surface;
  const layout: Extract<SdfFieldLayout, { kind: 'surface' }> = {
    kind: 'surface',
    surface: surface.value,
    segments: [surface.value.pool.words],
    offsets: new Map(),
    wordCount: surface.value.pool.words.length,
  };
  const instances = packSdfInstanceRows(source, capacity, layout);
  return instances.ok
    ? finishSdfScene(surface.value, layout.segments, layout.wordCount, instances.value, sourceEpoch)
    : instances;
}

/** Sample-only consumers retain their exact owner-upload layout while poses change.
 * They use the existing sampled-field mode; they do not acquire surface certificates. */
export function packSdfSceneWithStaticFields(
  source: readonly SdfMeshInstance[],
  maxInstances: number,
  payload: SdfSceneFieldPayload,
): Result<
  { instances: Uint8Array; initialization: SdfSceneFieldPayload['initialization'] },
  RayReferenceError
> {
  const capacity = Math.max(1, source.length);
  if (!sdfSceneCapacity(source.length, maxInstances, capacity))
    return rayReferenceFailure(`SDF profile allows ${maxInstances} instances (maximum 1024)`, true);
  if (
    !Number.isSafeInteger(payload.wordLength) ||
    payload.wordLength <= 0 ||
    payload.wordLength > 4_194_304 ||
    payload.initialization.byteLength !== payload.wordLength * 4 ||
    payload.uploads.length !== payload.offsets.size
  )
    return rayReferenceFailure('invalid or incomplete SDF payload');
  const layout: Extract<SdfFieldLayout, { kind: 'static' }> = {
    kind: 'static',
    payload,
    used: [],
    offsets: new Map(),
  };
  const instances = packSdfInstanceRows(source, capacity, layout);
  if (!instances.ok) return instances;
  if (
    layout.used.length !== payload.uploads.length ||
    layout.used.some((upload, index) => upload !== payload.uploads[index])
  )
    return rayReferenceFailure('invalid or incomplete SDF payload');
  return ok({ instances: instances.value, initialization: payload.initialization });
}

function validateSdfInstanceIdentity(instance: SdfMeshInstance, ids: Set<number>) {
  if (
    !Number.isInteger(instance.instanceId) ||
    instance.instanceId < 0 ||
    instance.instanceId >= 0xffffffff ||
    ids.has(instance.instanceId) ||
    ![instance.geometryId, instance.mask].every(
      (value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff,
    ) ||
    instance.mask > 255
  )
    return rayReferenceFailure('SDF identities must be unique u32 values and masks must be u8');
  ids.add(instance.instanceId);
  return ok(undefined);
}

function sdfFieldAddress(
  instance: SdfMeshInstance,
  row: number,
  layout: SdfFieldLayout,
): Result<number, RayReferenceError> {
  const field = instance.field;
  if ('missing' in field) return ok(0xffffffff);
  const upload =
    instance.fieldUpload instanceof SdfFieldUpload && instance.fieldUpload.field === field
      ? instance.fieldUpload
      : undefined;
  if (layout.kind === 'static' && upload === undefined)
    return rayReferenceFailure('invalid or incomplete SDF payload');
  if (upload === undefined && !validateMeshDistanceField(field).ok)
    return rayReferenceFailure('invalid or incomplete SDF payload');
  if (layout.kind === 'surface' && field.policy.kind === 'sampled-visibility')
    return ok(sdfSurfaceRowAddress(row));
  const key = layout.kind === 'static' ? upload : field;
  if (key === undefined) return rayReferenceFailure('invalid or incomplete SDF payload');
  const prior = layout.offsets.get(key);
  if (prior !== undefined) return ok(prior);
  let address: number;
  if (layout.kind === 'static') {
    if (!upload) return rayReferenceFailure('invalid or incomplete SDF payload');
    const first = layout.payload.offsets.get(upload);
    if (first === undefined) return rayReferenceFailure('invalid or incomplete SDF payload');
    address = first;
    layout.used.push(upload);
  } else {
    const remaining = 4_194_304 - layout.wordCount;
    const packed = upload ?? packGeometricField(field, remaining);
    if (!packed || packed.length > remaining)
      return rayReferenceFailure('SDF sample memory exceeds 16 MiB', true);
    address = layout.wordCount;
    layout.wordCount += packed.length;
    layout.segments.push(packed);
  }
  layout.offsets.set(key, address);
  return ok(address);
}

function writeSdfFieldProperties(
  view: DataView,
  offset: number,
  field: SdfMeshInstance['field'],
  address: number,
  scaleBound: number,
  sampledMode: 1 | 2,
): Result<void, RayReferenceError> {
  const missing = 'missing' in field,
    bounds = field.bounds;
  if (
    ![...bounds.min, ...bounds.max].every(Number.isFinite) ||
    bounds.min.some((value, axis) =>
      !missing && field.policy.kind === 'signed-solid'
        ? value >= (bounds.max[axis] ?? -Infinity)
        : value > (bounds.max[axis] ?? -Infinity),
    )
  )
    return rayReferenceFailure('invalid SDF bounds');
  let origin: FieldVec3 = bounds.min,
    extent: FieldVec3 = bounds.max,
    spacing = 0,
    error = 0,
    distanceBand = 0;
  view.setUint32(offset + 80, address, true);
  if (!missing) {
    field.dimensions.forEach((value, axis) => {
      view.setUint32(offset + 84 + axis * 4, value, true);
    });
    origin = field.origin;
    spacing = field.spacing;
    error = field.policy.kind === 'sampled-visibility' ? 0 : field.policy.errorBound;
    extent = [
      origin[0] + (field.dimensions[0] - 1) * spacing,
      origin[1] + (field.dimensions[1] - 1) * spacing,
      origin[2] + (field.dimensions[2] - 1) * spacing,
    ];
    if (field.policy.kind === 'sampled-visibility') {
      distanceBand = field.policy.distanceBand;
      const trace = field.policy.traceBounds;
      extent = trace.max;
      const halfExtent = Math.max(
        ...extent.map((value, axis) => (value - (trace.min[axis] ?? 0)) / 2),
      );
      view.setFloat32(offset + 128, (Math.sqrt(3) * spacing) / 2, true);
      view.setFloat32(offset + 136, halfExtent / 1024, true);
      view.setFloat32(offset + 140, sampledMode, true);
    }
  }
  [...origin, spacing].forEach((value, axis) => {
    view.setFloat32(offset + 96 + axis * 4, value, true);
  });
  [...extent, distanceBand].forEach((value, axis) => {
    view.setFloat32(offset + 112 + axis * 4, value, true);
  });
  if (missing || field.policy.kind !== 'sampled-visibility')
    view.setFloat32(offset + 128, error, true);
  view.setFloat32(
    offset + 132,
    !missing && field.policy.kind === 'sampled-visibility'
      ? 0
      : (2 * error + spacing * 0.02) * scaleBound,
    true,
  );
  const properties = new Float32Array(view.buffer, view.byteOffset + offset + 96, 12);
  if (!properties.every(Number.isFinite) || (!missing && (properties[3] ?? 0) <= 0))
    return rayReferenceFailure(
      'SDF field properties require finite f32 values and positive spacing',
    );
  return ok(undefined);
}

function packSdfInstanceRows(
  source: readonly SdfMeshInstance[],
  capacity: number,
  layout: SdfFieldLayout,
): Result<Uint8Array, RayReferenceError> {
  const instances = new Uint8Array(capacity * SDF_INSTANCE_STRIDE),
    view = new DataView(instances.buffer),
    ids = new Set<number>();
  for (const [row, instance] of source.entries()) {
    if (!instance) return rayReferenceFailure('missing SDF instance');
    const identity = validateSdfInstanceIdentity(instance, ids);
    if (!identity.ok) return identity;
    const pose =
      layout.kind === 'surface'
        ? ok(layout.surface.placements[row])
        : sdfPlacementTransform(instance.transform);
    if (!pose.ok) return pose;
    if (!pose.value) return rayReferenceFailure('missing prepared SDF placement');
    const address = sdfFieldAddress(instance, row, layout);
    if (!address.ok) return address;
    const offset = row * SDF_INSTANCE_STRIDE;
    pose.value.inverse.forEach((value, axis) => {
      view.setFloat32(offset + axis * 4, value, true);
    });
    [instance.instanceId, instance.geometryId, 0xffffffff, instance.mask].forEach((value, axis) => {
      view.setUint32(offset + 64 + axis * 4, value, true);
    });
    const properties = writeSdfFieldProperties(
      view,
      offset,
      instance.field,
      address.value,
      pose.value.scaleBound,
      layout.kind === 'surface' ? 2 : 1,
    );
    if (!properties.ok) return properties;
  }
  return ok(instances);
}

function finishSdfScene(
  surface: PreparedSdfSurface,
  segments: readonly (Uint32Array | SdfFieldUpload)[],
  wordCount: number,
  instances: Uint8Array,
  sourceEpoch: number | undefined,
) {
  const words = new Uint32Array(Math.max(1, wordCount));
  let offset = 0;
  for (const segment of segments) {
    if (segment instanceof SdfFieldUpload) segment.copyInto(words, offset);
    else words.set(segment, offset);
    offset += segment.length;
  }
  const placementBounds = Object.freeze(surface.placements.map((row) => row.bounds)),
    candidates = appendSdfSceneCandidates(words, instances, placementBounds, sourceEpoch);
  if (!candidates.ok) return candidates;
  return ok({
    instances,
    fields: new Uint8Array(candidates.value.words.buffer),
    surface: sdfSurfacePlacement(
      surface.pool,
      candidates.value.words,
      placementBounds,
      candidates.value.directory,
      sourceEpoch,
    ),
    placementBounds,
  });
}
