import { err, ok, type Result } from '@forgeax/engine-types';
import { RhiError } from '@forgeax/engine-types/internal/rhi';

/** Captured values of the accepted scene revision. */
export interface VisibleSurfaceSource {
  readonly identity: object;
  readonly revision: number;
  current(): boolean;
}

/** One submitted raster address resolves through that frame's 64-byte scene projection record. */
export const VISIBLE_SURFACE_RECORD_WORDS = 16;

export interface VisibleSurfaceProjection {
  readonly source?: VisibleSurfaceSource;
  /**
   * 64-byte rows; zero is reserved for uncovered pixels, addresses start at one.
   * Each receipt or observation retains its own detached snapshot copy.
   */
  readonly records: Uint32Array;
  readonly slotBases?: ReadonlyMap<number, number>;
  readonly slotRowCount?: (slot: number) => number | undefined;
  readonly entityBases?: ReadonlyMap<number, number>;
  readonly layout?: number;
}

export interface VisibleSurfaceIdentity {
  readonly slot: number;
  readonly generation: number;
  readonly entityKey: number;
  readonly instanceOrdinal: number;
  /** Zero means a non-instanced entity; actual instances carry unique nonzero generations. */
  readonly instanceGeneration: number;
  readonly drawItemIndex: number;
  readonly materialHandle: number;
  readonly assetHandle: number;
  readonly indexed: boolean;
  /** Element offset in the actual source draw, not a mesh-global primitive ID. */
  readonly firstElement: number;
  readonly baseVertex: number;
}

export interface VisibleSurfaceRange extends VisibleSurfaceIdentity {
  readonly elementCount: number;
}

function invalid(expected: string, hint: string): Result<never, RhiError> {
  return err(RhiError.invalidDescriptor(expected, hint));
}

/** Decode one covered visible-surface row from a captured frame projection. */
export function resolveVisibleSurfaceRange(
  projection: Pick<VisibleSurfaceProjection, 'records'>,
  row: number,
): Result<VisibleSurfaceRange | undefined, RhiError> {
  if (row === 0) return ok(undefined);
  const offset = (row - 1) * VISIBLE_SURFACE_RECORD_WORDS;
  const words = projection.records;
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

/** Decode one covered visible-surface row and draw-local primitive index. */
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
