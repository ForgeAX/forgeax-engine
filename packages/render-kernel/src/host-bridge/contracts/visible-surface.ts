import { err, ok, type Result } from '@forgeax/engine-types';
import { RhiError } from '@forgeax/engine-types/internal/rhi';
export interface VisibleSurfaceSource {
  readonly identity: object;
  readonly revision: number;
  current(): boolean;
}
export const VISIBLE_SURFACE_RECORD_WORDS = 16;
export type VisibleSurfaceProjection = {
  readonly [K in 'slotBases' | 'entityBases']?: ReadonlyMap<number, number>;
} & {
  readonly source?: VisibleSurfaceSource;
  readonly records: Uint32Array;
  readonly slotRowCount?: (slot: number) => number | undefined;
  readonly layout?: number;
};
export type VisibleSurfaceIdentity = Readonly<
  Record<
    | 'slot'
    | 'generation'
    | 'entityKey'
    | 'instanceOrdinal'
    | 'instanceGeneration'
    | 'drawItemIndex'
    | 'materialHandle'
    | 'assetHandle'
    | 'firstElement'
    | 'baseVertex',
    number
  >
> & {
  readonly indexed: boolean;
};
export interface VisibleSurfaceRange extends VisibleSurfaceIdentity {
  readonly elementCount: number;
}
function invalid(expected: string, hint: string): Result<never, RhiError> {
  return err(RhiError.invalidDescriptor(expected, hint));
}
export function resolveVisibleSurfaceRange(
  projection: Pick<VisibleSurfaceProjection, 'records'>,
  row: number,
): Result<VisibleSurfaceRange | undefined, RhiError> {
  if (row === 0) return ok(undefined);
  const offset = (row - 1) * VISIBLE_SURFACE_RECORD_WORDS,
    words = projection.records;
  if (
    !Number.isInteger(row) ||
    row < 1 ||
    offset + VISIBLE_SURFACE_RECORD_WORDS > words.length ||
    words[offset + 10] === 0 ||
    (words[offset + 10] ?? 0) % 3 !== 0
  ) {
    return invalid(
      'a covered raster row from the same submitted frame',
      'use the projection retained with this capture/receipt, not the latest live scene',
    );
  }
  return ok({
    slot: words[offset] ?? 0,
    generation: words[offset + 1] ?? 0,
    entityKey: words[offset + 3] ?? 0,
    instanceOrdinal: words[offset + 4] ?? 0,
    instanceGeneration: words[offset + 5] ?? 0,
    drawItemIndex: words[offset + 6] ?? 0,
    materialHandle: words[offset + 7] ?? 0,
    assetHandle: words[offset + 8] ?? 0,
    firstElement: words[offset + 9] ?? 0,
    elementCount: words[offset + 10] ?? 0,
    baseVertex: (words[offset + 11] ?? 0) | 0,
    indexed: words[offset + 12] === 1,
  });
}
export function resolveVisibleSurface(
  projection: Pick<VisibleSurfaceProjection, 'records'>,
  row: number,
  primitive: number,
): Result<VisibleSurfaceIdentity | undefined, RhiError> {
  const range = resolveVisibleSurfaceRange(projection, row);
  if (!range.ok || range.value === undefined) return range;
  if (!Number.isInteger(primitive) || primitive < 0 || primitive >= range.value.elementCount / 3) {
    return invalid(
      'a draw-local primitive inside the captured source range',
      'inspect the selected raster draw and its matching frame projection',
    );
  }
  const { elementCount: _count, ...identity } = range.value;
  return ok({ ...identity, firstElement: identity.firstElement + primitive * 3 });
}
