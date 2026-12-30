import { composeWgslModules } from '@forgeax/engine-shader';
import { RENDER_SDF_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-sdf';
import { kernelMat4Invert } from '@forgeax/engine-shader/kernel-frame';
import { ok, type Result } from '@forgeax/engine-types';
import { type RayReferenceError, rayReferenceFailure } from './scene.js';
import { packGeometricField, SdfFieldUpload } from './sdf-field-storage.js';
import {
  type FieldVec3,
  type MeshDistanceField,
  sdfMat4Multiply,
  validateMeshDistanceField,
} from './sdf-geom-helpers.js';
import { SDF_INSTANCE_WGSL } from './sdf-instance-wgsl.js';

export interface SdfMeshInstance {
  readonly instanceId: number;
  readonly geometryId: number;
  readonly mask: number;
  readonly transform: ArrayLike<number>;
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

export const SDF_INSTANCE_STRIDE = 144;
export const SDF_SAMPLE_WGSL = composeWgslModules([
  SDF_INSTANCE_WGSL,
  RENDER_WGSL_ASSETS['raytracing/sdf-query/sdf-sample'],
]);

function isApproxIdentity(m: Float32Array, eps: number): boolean {
  for (let i = 0; i < 16; i += 1) {
    const expected = i % 5 === 0 ? 1 : 0;
    if (Math.abs(Number(m[i]) - expected) > eps) return false;
  }
  return true;
}

function sdfPlacementTransform(transform: ArrayLike<number>) {
  const values = Array.from(transform);
  if (
    values.length !== 16 ||
    !values.every((value) => Number.isFinite(Math.fround(value))) ||
    values[3] !== 0 ||
    values[7] !== 0 ||
    values[11] !== 0 ||
    values[15] !== 1
  ) {
    return rayReferenceFailure('expected finite affine SDF transform');
  }
  const matrix = new Float32Array(values);
  const inverse = kernelMat4Invert(matrix, new Float32Array(16));
  const check = sdfMat4Multiply(matrix, inverse);
  if (!isApproxIdentity(check, 1e-4) || !Array.from(inverse).every(Number.isFinite)) {
    return rayReferenceFailure('singular or ill-conditioned SDF transform');
  }
  const scaleBound = Math.hypot(...[0, 1, 2, 4, 5, 6, 8, 9, 10].map((axis) => values[axis] ?? 0));
  return ok({ matrix, inverse, scaleBound });
}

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

interface GeometricFieldLayout {
  readonly segments: (Uint32Array | SdfFieldUpload)[];
  readonly offsets: Map<object, number>;
  wordCount: number;
}

export function packSdfScene(
  source: readonly SdfMeshInstance[],
  maxInstances = 64,
  capacity = Math.max(1, source.length),
): Result<{ instances: Uint8Array; fields: Uint8Array }, RayReferenceError> {
  if (!sdfSceneCapacity(source.length, maxInstances, capacity))
    return rayReferenceFailure(`SDF profile allows ${maxInstances} instances (maximum 1024)`, true);
  const layout: GeometricFieldLayout = {
    segments: [],
    offsets: new Map(),
    wordCount: 0,
  };
  const instances = packSdfInstanceRows(source, capacity, layout);
  if (!instances.ok) return instances;
  const words = new Uint32Array(Math.max(1, layout.wordCount));
  let offset = 0;
  for (const segment of layout.segments) {
    if (segment instanceof SdfFieldUpload) segment.copyInto(words, offset);
    else words.set(segment, offset);
    offset += segment.length;
  }
  return ok({ instances: instances.value, fields: new Uint8Array(words.buffer) });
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
  layout: GeometricFieldLayout,
): Result<number, RayReferenceError> {
  const field = instance.field;
  if ('missing' in field) return ok(0xffffffff);
  const upload =
    instance.fieldUpload instanceof SdfFieldUpload && instance.fieldUpload.field === field
      ? instance.fieldUpload
      : undefined;
  if (upload === undefined && !validateMeshDistanceField(field).ok)
    return rayReferenceFailure('invalid or incomplete SDF payload');
  const prior = layout.offsets.get(field);
  if (prior !== undefined) return ok(prior);
  const remaining = 4_194_304 - layout.wordCount;
  const packed = upload ?? packGeometricField(field, remaining);
  if (!packed || packed.length > remaining)
    return rayReferenceFailure('SDF sample memory exceeds 16 MiB', true);
  const address = layout.wordCount;
  layout.wordCount += packed.length;
  layout.segments.push(packed);
  layout.offsets.set(field, address);
  return ok(address);
}

function writeSdfFieldProperties(
  view: DataView,
  offset: number,
  field: SdfMeshInstance['field'],
  address: number,
  scaleBound: number,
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
    error = 0;
  view.setUint32(offset + 80, address, true);
  if (!missing) {
    field.dimensions.forEach((value, axis) => {
      view.setUint32(offset + 84 + axis * 4, value, true);
    });
    origin = field.origin;
    spacing = field.spacing;
    error = field.policy.errorBound;
    extent = [
      origin[0] + (field.dimensions[0] - 1) * spacing,
      origin[1] + (field.dimensions[1] - 1) * spacing,
      origin[2] + (field.dimensions[2] - 1) * spacing,
    ];
  }
  [...origin, spacing].forEach((value, axis) => {
    view.setFloat32(offset + 96 + axis * 4, value, true);
  });
  [...extent, 0].forEach((value, axis) => {
    view.setFloat32(offset + 112 + axis * 4, value, true);
  });
  view.setFloat32(offset + 128, error, true);
  view.setFloat32(offset + 132, (2 * error + spacing * 0.02) * scaleBound, true);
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
  layout: GeometricFieldLayout,
): Result<Uint8Array, RayReferenceError> {
  const instances = new Uint8Array(capacity * SDF_INSTANCE_STRIDE),
    view = new DataView(instances.buffer),
    ids = new Set<number>();
  for (const [row, instance] of source.entries()) {
    if (!instance) return rayReferenceFailure('missing SDF instance');
    const identity = validateSdfInstanceIdentity(instance, ids);
    if (!identity.ok) return identity;
    const pose = sdfPlacementTransform(instance.transform);
    if (!pose.ok) return pose;
    const address = sdfFieldAddress(instance, layout);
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
    );
    if (!properties.ok) return properties;
  }
  return ok(instances);
}
