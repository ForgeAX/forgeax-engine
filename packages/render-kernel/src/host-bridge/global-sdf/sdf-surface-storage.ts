import { SDF_SURFACE_POOL_LAYOUT } from '@forgeax/engine-shader';
import { ok, type Result } from '@forgeax/engine-types';
import { type RayReferenceError, rayReferenceFailure } from './scene.js';
import { packSampledField, SdfFieldUpload } from './sdf-field-storage.js';
import { type MeshDistanceField, validateMeshDistanceField } from './sdf-geom-helpers.js';
import type { SdfSceneCandidateDirectory } from './sdf-scene-candidates.js';
import {
  planSdfSurfaceCoverage,
  type SdfSurfaceCoverage,
  writeSdfSurfaceCoverage,
} from './sdf-surface-coverage.js';
import type { SdfPlacementBounds, SdfTransformCertificate } from './sdf-transform-certificate.js';

/** Private GPU layout, independent of the published field codec and cook generation. */
const {
  version: SDF_SURFACE_POOL_VERSION,
  magic: SDF_SURFACE_POOL_MAGIC,
  maxBytes: SDF_SURFACE_POOL_MAX_BYTES,
  rowWords: SDF_SURFACE_ROW_WORDS,
  sceneWords: SCENE_WORDS,
  maxRows: MAX_ROWS,
} = SDF_SURFACE_POOL_LAYOUT;
const align = (words: number) => Math.ceil(words / 4) * 4;
type SampledField = Extract<MeshDistanceField, { policy: { kind: 'sampled-visibility' } }>;

export interface SdfSurfacePoolRow {
  readonly field: SampledField;
  readonly fieldUpload?: SdfFieldUpload;
  readonly forward: ArrayLike<number>;
  readonly inverse: ArrayLike<number>;
  readonly certificate: SdfTransformCertificate;
  readonly coverage?: SdfSurfaceCoverage;
}
interface Span {
  readonly first: number;
  readonly words: number;
}
export interface SdfSurfaceMeshRegion {
  readonly first: number;
  readonly end: number;
  readonly samples: Span;
  readonly positions: Span;
  readonly indices: Span;
  readonly nodes: Span;
  readonly order: Span;
  readonly sidedness: Span;
}
export interface SdfSurfacePool {
  readonly words: Uint32Array;
  readonly headerCapacity: number;
  /** Derived Mesh regions, never per-instance transform certificates. */
  readonly meshes: ReadonlyMap<SampledField, SdfSurfaceMeshRegion>;
  readonly coverage: readonly (SdfSurfaceCoverage | undefined)[];
}

/** Retained placement facts derived from one pack; geometry remains in the shared Mesh source. */
export interface SdfSurfacePlacement {
  readonly headers: Uint32Array;
  readonly headerCapacity: number;
  readonly meshes: ReadonlyMap<SampledField, SdfSurfaceMeshRegion>;
  readonly coverage: readonly (SdfSurfaceCoverage | undefined)[];
  readonly placementBounds: readonly (SdfPlacementBounds | undefined)[];
  readonly candidates: SdfSceneCandidateDirectory | undefined;
  /** Accepted source-owner epoch, also present when the optional index is disabled. */
  readonly sourceEpoch: number | undefined;
}

export function sdfSurfacePlacement(
  pool: SdfSurfacePool,
  words: Uint32Array,
  placementBounds: readonly (SdfPlacementBounds | undefined)[],
  candidates: SdfSceneCandidateDirectory | undefined,
  sourceEpoch: number | undefined,
): SdfSurfacePlacement {
  return {
    headers: words.slice(0, SCENE_WORDS + pool.headerCapacity * SDF_SURFACE_ROW_WORDS),
    headerCapacity: pool.headerCapacity,
    meshes: pool.meshes,
    coverage: pool.coverage,
    placementBounds,
    candidates,
    sourceEpoch,
  };
}

function capacityValid(capacity: number, bytes: number, rows: number) {
  return (
    Number.isInteger(capacity) &&
    capacity >= 1 &&
    capacity <= MAX_ROWS &&
    rows <= capacity &&
    Number.isInteger(bytes) &&
    bytes >= (SCENE_WORDS + capacity * SDF_SURFACE_ROW_WORDS) * 4 &&
    bytes <= SDF_SURFACE_POOL_MAX_BYTES &&
    bytes % 16 === 0
  );
}
function surfaceWords(field: SampledField) {
  const s = field.surface;
  return [
    s.positions.length,
    s.indices.length,
    s.nodes.byteLength / 4,
    s.primitiveOrder.length,
    s.triangleSidedness.length,
  ];
}
function planRegion(first: number, sampleWords: number, lengths: readonly number[]) {
  let next = first;
  const spans = [sampleWords, ...lengths].map((words) => {
    const span = { first: next, words };
    next = align(next + words);
    return span;
  });
  const [samples, positions, indices, nodes, order, sidedness] = spans;
  if (!samples || !positions || !indices || !nodes || !order || !sidedness)
    throw Error('Field span count');
  return { first, end: next, samples, positions, indices, nodes, order, sidedness };
}
function createRegion(
  field: SampledField,
  first: number,
  maximum: number,
  upload?: SdfFieldUpload,
) {
  const lengths = surfaceWords(field),
    geometryWords = lengths.reduce((total, words) => total + align(words), 0),
    samplePadding = align(field.bricks.length) - field.bricks.length,
    sampleBudget = maximum - first - geometryWords - samplePadding;
  if (sampleBudget < field.bricks.length + 32) return null;
  const samples =
    upload ?? packSampledField(field.values, field.bricks, field.policy.distanceBand, sampleBudget);
  if (!samples || samples.length > sampleBudget) return null;
  const region = planRegion(first, samples.length, lengths);
  return region.end <= maximum ? { region, samples } : null;
}
function rawWords(array: Float32Array | Uint32Array) {
  return new Uint32Array(array.buffer, array.byteOffset, array.byteLength / 4);
}
function copyMesh(
  words: Uint32Array,
  field: SampledField,
  region: SdfSurfaceMeshRegion,
  samples: Uint32Array | SdfFieldUpload,
) {
  const s = field.surface;
  if (samples instanceof SdfFieldUpload) samples.copyInto(words, region.samples.first);
  else words.set(samples, region.samples.first);
  words.set(rawWords(s.positions), region.positions.first);
  words.set(s.indices, region.indices.first);
  const nodes = new DataView(s.nodes.buffer, s.nodes.byteOffset, s.nodes.byteLength);
  for (let i = 0; i < region.nodes.words; i++)
    words[region.nodes.first + i] = nodes.getUint32(i * 4, true);
  words.set(s.primitiveOrder, region.order.first);
  words.set(s.triangleSidedness, region.sidedness.first);
}
/** Round a nonnegative source error outward to normal f32 or exact zero. */
function coefficientWord(value: number): number | null {
  if (!(value >= 0) || !Number.isFinite(value)) return null;
  if (value === 0) return 0;
  const buffer = new ArrayBuffer(4),
    view = new DataView(buffer);
  view.setFloat32(0, Math.max(value, 2 ** -126), true);
  let word = view.getUint32(0, true);
  if (view.getFloat32(0, true) < value) word++;
  return word < 0x7f800000 ? word : null;
}
function rowHeader(
  row: SdfSurfacePoolRow,
  region: SdfSurfaceMeshRegion,
  coverageFirst: number,
): Uint32Array | null {
  const unsigned = coefficientWord(row.field.policy.unsignedSampleError),
    relative = coefficientWord(row.certificate.localRelative),
    absolute = coefficientWord(row.certificate.localAbsolute);
  if (unsigned === null || relative === null || absolute === null) return null;
  const s = row.field.surface;
  return new Uint32Array([
    region.first,
    region.end,
    1,
    coverageFirst,
    region.samples.first,
    region.samples.words,
    unsigned,
    // The source certificate is at the original source lattice, not an
    // implicitly rounded external f64 origin/spacing. Disable only the prefix.
    Number(
      [...row.field.origin, row.field.spacing, row.field.policy.distanceBand].every(
        (value) => value === Math.fround(value),
      ),
    ),
    region.positions.first,
    s.positions.length / 3,
    region.indices.first,
    s.indices.length / 3,
    region.nodes.first,
    s.nodes.byteLength / 32,
    region.order.first,
    s.primitiveOrder.length,
    region.sidedness.first,
    s.triangleSidedness.length,
    relative,
    absolute,
  ]);
}

function admitSurfaceRows(rows: readonly (SdfSurfacePoolRow | undefined)[]) {
  const fields = new Set<SampledField>();
  for (const row of rows) {
    if (!row) continue;
    if (row.field.policy.kind !== 'sampled-visibility')
      return rayReferenceFailure('surface pool requires a complete sampled source field');
    const certificate = row.certificate.validate(row.forward, row.inverse);
    if (!certificate.ok) return certificate;
    if (!fields.has(row.field)) {
      if (!validateMeshDistanceField(row.field).ok)
        return rayReferenceFailure('surface pool requires a complete sampled source field');
      fields.add(row.field);
    }
  }
  return ok(undefined);
}

/** CPU packing only. The caller still owns actual rendered-surface eligibility.
 * The reserved header capacity must equal the real Instance allocation, including headroom. */
export function packSdfSurfacePool(
  rows: readonly (SdfSurfacePoolRow | undefined)[],
  headerCapacity: number,
  maxBytes = SDF_SURFACE_POOL_MAX_BYTES,
): Result<SdfSurfacePool, RayReferenceError> {
  if (!capacityValid(headerCapacity, maxBytes, rows.length))
    return rayReferenceFailure(
      'surface pool requires matching 1..1024 row capacity and aligned 16 MiB budget',
      true,
    );
  const admitted = admitSurfaceRows(rows);
  if (!admitted.ok) return admitted;
  const maximum = maxBytes / 4,
    meshes = new Map<SampledField, SdfSurfaceMeshRegion>(),
    prepared: {
      field: SampledField;
      region: SdfSurfaceMeshRegion;
      samples: Uint32Array | SdfFieldUpload;
    }[] = [],
    headers: (Uint32Array | undefined)[] = [];
  const coverage = planSdfSurfaceCoverage(
    rows.map((row) =>
      row
        ? { primitiveCount: row.field.surface.indices.length / 3, coverage: row.coverage }
        : undefined,
    ),
    headerCapacity,
    maximum,
  );
  if (!coverage.ok) return coverage;
  let next = coverage.value.end;
  for (const [index, row] of rows.entries()) {
    if (!row) {
      headers.push(undefined);
      continue;
    }
    const field = row.field;
    let region = meshes.get(field);
    if (!region) {
      const upload =
        row.fieldUpload instanceof SdfFieldUpload && row.fieldUpload.field === field
          ? row.fieldUpload
          : undefined;
      // A sample upload cannot qualify canonical triangles or placement coverage.
      const packed = createRegion(field, next, maximum, upload);
      if (!packed)
        return rayReferenceFailure(
          'surface pool samples and geometry exceed the existing field budget',
          true,
        );
      region = packed.region;
      next = region.end;
      meshes.set(field, region);
      prepared.push({ field, region, samples: packed.samples });
    }
    const header = rowHeader(
      row,
      region,
      coverage.value.first + index * SDF_SURFACE_POOL_LAYOUT.coverageRecordWords,
    );
    if (!header)
      return rayReferenceFailure('surface pool coefficient exceeds the normal finite f32 domain');
    headers.push(header);
  }
  const words = new Uint32Array(next);
  words.set([SDF_SURFACE_POOL_MAGIC, SDF_SURFACE_POOL_VERSION, headerCapacity, next]);
  for (const [index, header] of headers.entries())
    if (header) words.set(header, SCENE_WORDS + index * SDF_SURFACE_ROW_WORDS);
  for (const item of prepared) copyMesh(words, item.field, item.region, item.samples);
  const retainedCoverage = writeSdfSurfaceCoverage(coverage.value, words);
  return ok({ words, headerCapacity, meshes, coverage: retainedCoverage });
}
