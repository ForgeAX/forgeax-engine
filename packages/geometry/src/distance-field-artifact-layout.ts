import { ok, type Result } from '@forgeax/engine-types';
import { type DistanceFieldError, distanceFieldFailure } from './distance-field';
import { MAX_DISTANCE_FIELD_BYTES } from './distance-field-bricks';

/** One encoding authority; product codecs derive their version from this value. */
export const MESH_DISTANCE_FIELD_ARTIFACT_VERSION = 5;

type Channel = 'bricks' | 'values';
export interface FieldDataRegion {
  readonly name: Channel;
  readonly first: number;
  readonly elements: number;
  readonly stride: number;
}
export interface FieldDataLayout {
  readonly regions: readonly FieldDataRegion[];
  readonly byteLength: number;
}
const validCount = (value: number, maximum: number) =>
  Number.isInteger(value) && value >= 1 && value <= maximum;

/** All offsets are relative to the aligned payload start. The exact same
 * derivation serves the encoder and the pre-allocation decoder span gate. */
export function distanceFieldDataLayout(
  bricks: number,
  values: number,
): Result<FieldDataLayout, DistanceFieldError> {
  if (
    !validCount(bricks, MAX_DISTANCE_FIELD_BYTES / 4) ||
    !validCount(values, MAX_DISTANCE_FIELD_BYTES / 4) ||
    values < 64
  )
    return distanceFieldFailure('invalid derived-field channel counts');
  const regions: FieldDataRegion[] = [];
  let cursor = 0;
  const append = (name: Channel, elements: number, stride: number) => {
    cursor = Math.ceil(cursor / 16) * 16;
    regions.push({ name, first: cursor, elements, stride });
    cursor += elements * stride;
  };
  append('bricks', bricks, 4);
  append('values', values, 4);
  cursor = Math.ceil(cursor / 16) * 16;
  return cursor <= MAX_DISTANCE_FIELD_BYTES
    ? ok({ regions, byteLength: cursor })
    : distanceFieldFailure(
        'field samples exceed existing 32 MiB artifact budget',
        'distance-field-limit',
      );
}

export function readFieldData(bytes: Uint8Array, layout: FieldDataLayout) {
  if (bytes.byteLength !== layout.byteLength) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    channels = new Map<Channel, Float32Array | Uint32Array>();
  let previous = 0;
  for (const region of layout.regions) {
    for (let i = previous; i < region.first; i++) if (bytes[i] !== 0) return null;
    const floating = region.name === 'values';
    const array = floating ? new Float32Array(region.elements) : new Uint32Array(region.elements);
    for (let i = 0; i < region.elements; i++)
      array[i] = floating
        ? view.getFloat32(region.first + i * 4, true)
        : view.getUint32(region.first + i * 4, true);
    channels.set(region.name, array);
    previous = region.first + region.elements * region.stride;
  }
  for (let i = previous; i < bytes.length; i++) if (bytes[i] !== 0) return null;
  return channels;
}

export function writeFieldData(
  bytes: Uint8Array,
  layout: FieldDataLayout,
  channels: ReadonlyMap<string, ArrayLike<number>>,
): boolean {
  if (bytes.byteLength !== layout.byteLength) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const region of layout.regions) {
    const source = channels.get(region.name);
    if (!source || source.length !== region.elements) return false;
    for (let i = 0; i < region.elements; i++) {
      const value = source[i];
      if (value === undefined) return false;
      if (region.name === 'values') view.setFloat32(region.first + i * 4, value, true);
      else view.setUint32(region.first + i * 4, value, true);
    }
  }
  return true;
}
