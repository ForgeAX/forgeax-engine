import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { buildVisibilityDistanceField } from '@forgeax/engine-geometry';
import { packGlobalSdfComposition } from '../../src/host-bridge/global-sdf/global-sdf.js';

const CARD_LOOKUP_PROJECTION_BYTES = 80;
const CARD_OWNER_EMPTY = 0xffff_ffff;

function object(value: unknown): Record<string, unknown> {
  assert(value !== null && typeof value === 'object' && !Array.isArray(value));
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  return value as Record<string, unknown>;
}

function array(value: unknown, length: number): unknown[] {
  assert(Array.isArray(value));
  assert.equal(value.length, length);
  return value;
}

function uint(value: unknown, maximum = 0xffff_ffff): number {
  assert(typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maximum);
  return value;
}

function floats(value: unknown, length: number): number[] {
  const buffer = new ArrayBuffer(length * 4);
  const view = new DataView(buffer);
  return array(value, length).map((word, index) => {
    view.setUint32(index * 4, uint(word), true);
    const number = view.getFloat32(index * 4, true);
    assert(Number.isFinite(number), 'Original source must contain finite f32 values');
    return number;
  });
}

function rows(value: unknown) {
  assert(Array.isArray(value) && value.length > 0 && value.length <= 1024);
  return value.map((entry) => {
    const row = object(entry);
    const instanceId = uint(row.id);
    assert(instanceId > 0);
    floats(row.originalInverseF32Bits, 16);
    floats(row.originalAxisScalesF32Bits, 3);
    return {
      instanceId,
      geometryId: uint(row.geometryId),
      mask: uint(row.mask, 255),
      transform: floats(row.transformF32Bits, 16),
      surfaceCoverage: 'opaque' as const,
    };
  });
}

/** One nonzero representation of the existing row revision, not another clock. */
function sceneFieldSourceEpoch(revision: number): number {
  assert(
    Number.isSafeInteger(revision) && revision >= 0 && revision < 0xffff_ffff,
    'canonical field source revision must fit in the nonzero u32 epoch domain',
  );
  return revision + 1;
}

/**
 * Keeps physical atlas tiles unchanged. ids.z contains the owner-sorted head
 * directory (one-based tile, zero suffix); ids.w links that owner's tiles in
 * physical order.
 */
function rebuildCardOwnerIndex(bytes: Uint8Array, cardCount: number): void {
  const totalSlots = bytes.byteLength / CARD_LOOKUP_PROJECTION_BYTES;
  if (
    bytes.byteLength % CARD_LOOKUP_PROJECTION_BYTES !== 0 ||
    !Number.isInteger(cardCount) ||
    cardCount < 0 ||
    cardCount > totalSlots ||
    cardCount > CARD_OWNER_EMPTY
  ) {
    throw new Error('Card owner index requires complete rows and an admitted tile count');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const owners = new Map<number, { first: number; last: number }>();
  for (let tile = 0; tile < totalSlots; tile++) {
    const row = tile * CARD_LOOKUP_PROJECTION_BYTES;
    view.setUint32(row + 72, 0, true);
    view.setUint32(row + 76, 0, true);
    if (tile >= cardCount) continue;
    const owner = view.getUint32(row + 64, true);
    if (owner === CARD_OWNER_EMPTY) continue;
    const prior = owners.get(owner);
    if (prior === undefined) {
      owners.set(owner, { first: tile, last: tile });
    } else {
      view.setUint32(prior.last * CARD_LOOKUP_PROJECTION_BYTES + 76, tile + 1, true);
      prior.last = tile;
    }
  }
  const sorted = [...owners].sort(([a], [b]) => a - b);
  for (let rank = 0; rank < sorted.length; rank++) {
    view.setUint32(
      rank * CARD_LOOKUP_PROJECTION_BYTES + 72,
      (sorted[rank]?.[1].first ?? 0) + 1,
      true,
    );
  }
}

function buildCardOwnerIndexBytes(cardOwners: readonly number[]): Uint8Array {
  const projection = new Uint8Array(cardOwners.length * CARD_LOOKUP_PROJECTION_BYTES);
  const projectionView = new DataView(projection.buffer);
  cardOwners.forEach((owner, card) => {
    projectionView.setUint32(card * CARD_LOOKUP_PROJECTION_BYTES + 64, owner, true);
  });
  rebuildCardOwnerIndex(projection, cardOwners.length);
  const cardOwnerIndex = new Uint8Array(cardOwners.length * 8);
  for (let card = 0; card < cardOwners.length; card++) {
    cardOwnerIndex.set(
      projection.subarray(
        card * CARD_LOOKUP_PROJECTION_BYTES + 72,
        card * CARD_LOOKUP_PROJECTION_BYTES + 80,
      ),
      card * 8,
    );
  }
  return cardOwnerIndex;
}

/** Rust owns authored inputs; these are the ordinary production cook/pack functions. */
export async function prepareNativeWorldParity(value: unknown) {
  const source = object(value);
  assert.equal(source.format, 'native-world-parity-inputs/2');
  assert.equal(source.floatEncoding, 'f32-to-bits-u32');
  const positions = new Float32Array(
    array(source.verticesF32Bits, 8).flatMap((vertex) => floats(vertex, 3)),
  );
  const indices = new Uint32Array(array(source.indices, 36).map((index) => uint(index, 7)));
  const sampling = object(source.originalDenseSampling);
  const voxelSize = floats([sampling.spacingF32Bits], 1)[0];
  assert(voxelSize !== undefined && voxelSize > 0);
  const field = (
    await buildVisibilityDistanceField(positions, indices, {
      voxelSize,
      triangleSidedness: new Uint8Array(indices.length / 3),
    })
  ).unwrap();
  const originSpacing = floats(source.gridOriginSpacingF32Bits, 4);
  const ranges = floats(source.gridRangesF32Bits, 4);
  const dimensions = array(source.gridDimensions, 3).map((dimension) => uint(dimension, 128));
  const [x, y, z, spacing] = originSpacing;
  const [dx, dy, dz] = dimensions;
  const [maxDistance, coverageDistance] = ranges;
  assert(x !== undefined && y !== undefined && z !== undefined && spacing !== undefined);
  assert(dx && dy && dz && maxDistance !== undefined && coverageDistance !== undefined);
  const expectedNames = ['furnished', 'partitioned-visible', 'partitioned-masked'];
  const coordinates = [0, 1, 2].map((axis) =>
    Array.from(positions).filter((_, index) => index % 3 === axis),
  );
  const bounds = {
    min: coordinates.map((axis) => Math.min(...axis)) as [number, number, number],
    max: coordinates.map((axis) => Math.max(...axis)) as [number, number, number],
  };
  const pack = (sceneInstances: unknown, headerOnly = false) => {
    const instances = rows(sceneInstances).map((row) => ({
      ...row,
      surfaceCoverage: headerOnly ? ('unavailable' as const) : ('opaque' as const),
      field: headerOnly ? { missing: true as const, bounds } : field,
    }));
    return packGlobalSdfComposition(
      instances,
      { origin: [x, y, z], dimensions: [dx, dy, dz], spacing, maxDistance, coverageDistance },
      { capacity: instances.length, index: false, sourceEpoch: sceneFieldSourceEpoch(0) },
    ).unwrap();
  };
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const scenes = array(source.scenes, 3).map((entry, index) => {
    const scene = object(entry);
    assert.equal(scene.name, expectedNames[index]);
    const packed = pack(scene.instances);
    const instanceIds = new Set(rows(scene.instances).map((row) => row.instanceId));
    const cardOwners = array(scene.cardOwners, packed.sources.length * 6).map((owner) => {
      const id = uint(owner, 0xffff_fffe);
      assert(instanceIds.has(id), 'Authored Card owner must belong to the same scene');
      return id;
    });
    const cardOwnerIndex = buildCardOwnerIndexBytes(cardOwners);
    const { data } = packed;
    assert(
      packed.sourceExpected,
      'The admitted production source must publish its independent tuple',
    );
    assert(data.voxels.every((byte) => byte === 0));
    return {
      name: expectedNames[index],
      instanceCount: array(scene.instances, packed.sources.length).length,
      instances: Array.from(data.instances),
      fields: Array.from(data.fields),
      bounds: Array.from(data.bounds),
      settings: Array.from(data.settings),
      sourceExpected: Array.from(packed.sourceExpected),
      cardOwners,
      cardOwnerIndex: Array.from(cardOwnerIndex),
      digests: {
        instances: digest(data.instances),
        fields: digest(data.fields),
        bounds: digest(data.bounds),
        settings: digest(data.settings),
        cardOwnerIndex: digest(cardOwnerIndex),
      },
      // Preserve the builder's zero-initialized voxel allocation without copying
      // three multi-megabyte arrays of zeroes into a JSON transport.
      voxelBytes: data.voxels.byteLength,
    };
  });
  const controls = array(source.headerControl, 2);
  const one = pack(controls.slice(0, 1), true).data.bounds;
  const two = pack(controls, true).data.bounds;
  return {
    format: 'native-world-parity-canonical/3',
    source,
    scenes,
    headerControl: {
      one: Array.from(one),
      two: Array.from(two),
      oneSha256: digest(one),
      twoSha256: digest(two),
    },
  };
}
