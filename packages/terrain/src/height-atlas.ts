import { err, ok, type Result, type TerrainSource } from '@forgeax/engine-types';

/** Power-of-two tile width keeps every hardware mip aligned to the same section roster. */
export function terrainHeightAtlas(
  source: Pick<TerrainSource, 'columns' | 'rows' | 'subsectionVertices'>,
) {
  const vertices = source.subsectionVertices;
  const columns = (source.columns - 1) / (vertices - 1);
  const rows = (source.rows - 1) / (vertices - 1);
  const count = columns * rows;
  const tileColumns = 2 ** Math.ceil(Math.log2(Math.sqrt(count)));
  const tileRows = Math.ceil(count / tileColumns);
  // The admitted 4,194,304-sample budget and 2..128 vertices bound both axes
  // by 4096 even for a long, narrow author grid. No logical-axis texture limit.
  return {
    columns,
    rows,
    tileColumns,
    tileRows,
    width: tileColumns * vertices,
    height: tileRows * vertices,
  };
}

/** Ordinary packed texture mip offset; each level retains the same tile count. */
export function terrainHeightMipOffset(width: number, height: number, mip: number): number {
  let bytes = 0;
  for (let level = 0; level < mip; level++) {
    bytes += width * height * 4;
    width /= 2;
    height /= 2;
  }
  return bytes;
}

const scalar = new DataView(new ArrayBuffer(4));
/** RGBA carries little-endian f32 bytes, sampled only through textureLoad. */
export function encodeTerrainHeight(height: number): readonly number[] {
  scalar.setFloat32(0, height, true);
  return [scalar.getUint8(0), scalar.getUint8(1), scalar.getUint8(2), scalar.getUint8(3)];
}

export function decodeTerrainHeight(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getFloat32(0, true);
}

export interface TerrainHeightAtlasTile {
  readonly sectionIndex: number;
  readonly sourceGeneration: number;
  readonly sourceTimeSeconds: number;
  readonly simulationStep: number;
  readonly width: number;
  readonly height: number;
  readonly bytes: Uint8Array;
}

export interface TerrainHeightAtlasPublication {
  readonly sourceGeneration: number;
  readonly sourceTimeSeconds: number;
  readonly simulationStep: number;
  readonly lastUseFence: number;
  readonly tiles: readonly Omit<
    TerrainHeightAtlasTile,
    'sourceGeneration' | 'sourceTimeSeconds' | 'simulationStep'
  >[];
}

export type TerrainHeightAtlasError = Readonly<{
  code:
    | 'terrain-atlas-stale-generation'
    | 'terrain-atlas-stale-step'
    | 'terrain-atlas-stale-time'
    | 'terrain-atlas-invalid-tile'
    | 'terrain-atlas-capacity-exceeded';
  expected: string;
  hint: string;
}>;

export interface TerrainHeightAtlasInspection {
  readonly generation: number;
  readonly sourceTimeSeconds: number;
  readonly simulationStep: number;
  readonly residentTileCount: number;
  readonly retiringTileCount: number;
  readonly residentBytes: number;
  readonly retiringBytes: number;
  readonly concurrentBytes: number;
}

interface RetiringAtlasTile {
  readonly sectionIndex: number;
  readonly sourceGeneration: number;
  readonly lastUseFence: number;
  readonly bytes: number;
}

const isNonNegativeInt = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

function validTileBytes(tile: TerrainHeightAtlasPublication['tiles'][number]): boolean {
  if (
    !isNonNegativeInt(tile.sectionIndex) ||
    !Number.isSafeInteger(tile.width) ||
    tile.width < 2 ||
    !Number.isSafeInteger(tile.height) ||
    tile.height < 2
  )
    return false;
  const minBytes = tile.width * tile.height * 4;
  if (tile.bytes.byteLength < minBytes || tile.bytes.byteLength % 4 !== 0) return false;
  for (let offset = 0; offset < minBytes; offset += 4)
    if (!Number.isFinite(decodeTerrainHeight(tile.bytes, offset))) return false;
  return true;
}

/**
 * Generation-bound terrain height-atlas tile residency. Rejects obsolete publications after
 * source replacement, preserves visible tiles on failed publication, and bounds retired bytes
 * until their last reader fence completes.
 */
export class TerrainHeightAtlasResidency {
  private readonly resident = new Map<number, TerrainHeightAtlasTile>();
  private readonly retiring: RetiringAtlasTile[] = [];
  private activeGeneration = 0;
  private activeTimeSeconds = -Infinity;
  private activeSimulationStep = -1;
  private residentByteCount = 0;
  private retiringByteCount = 0;

  constructor(
    readonly maxResidentTiles = 64,
    readonly maxConcurrentBytes = 32 * 1024 * 1024,
  ) {}

  publish(
    publication: TerrainHeightAtlasPublication,
  ): Result<TerrainHeightAtlasInspection, TerrainHeightAtlasError> {
    if (
      !Number.isSafeInteger(publication.sourceGeneration) ||
      publication.sourceGeneration < 1 ||
      !Number.isFinite(publication.sourceTimeSeconds) ||
      !isNonNegativeInt(publication.simulationStep) ||
      !isNonNegativeInt(publication.lastUseFence)
    )
      return err({
        code: 'terrain-atlas-invalid-tile',
        expected: 'positive integer generation and finite nonnegative time, step and fence',
        hint: 'stamp every height-atlas publication with explicit owner generation, time and step',
      });
    if (publication.sourceGeneration < this.activeGeneration)
      return err({
        code: 'terrain-atlas-stale-generation',
        expected: `source generation >= ${this.activeGeneration}`,
        hint: 'discard obsolete height-atlas tiles produced before source replacement',
      });
    if (publication.sourceGeneration === this.activeGeneration) {
      if (publication.simulationStep < this.activeSimulationStep)
        return err({
          code: 'terrain-atlas-stale-step',
          expected: `simulation step >= ${this.activeSimulationStep}`,
          hint: 'ignore out-of-order terrain tile updates from an earlier simulation step',
        });
      if (publication.sourceTimeSeconds < this.activeTimeSeconds)
        return err({
          code: 'terrain-atlas-stale-time',
          expected: `source time >= ${this.activeTimeSeconds}`,
          hint: 'ignore out-of-order terrain tile updates from an earlier source time',
        });
    }
    const seen = new Set<number>();
    let nextResidentBytes = 0;
    for (const tile of publication.tiles) {
      if (seen.has(tile.sectionIndex) || !validTileBytes(tile))
        return err({
          code: 'terrain-atlas-invalid-tile',
          expected: 'unique sections with valid dimensions and finite packed f32 height bytes',
          hint: 'validate height-atlas bytes before replacing visible tiles',
        });
      seen.add(tile.sectionIndex);
      nextResidentBytes += tile.bytes.byteLength;
    }
    if (publication.tiles.length > this.maxResidentTiles)
      return err({
        code: 'terrain-atlas-capacity-exceeded',
        expected: `at most ${this.maxResidentTiles} resident tiles`,
        hint: 'retire distant tiles before streaming new subsections across a seam',
      });
    let addedRetiringBytes = 0;
    for (const existing of this.resident.values()) addedRetiringBytes += existing.bytes.byteLength;
    if (nextResidentBytes + this.retiringByteCount + addedRetiringBytes > this.maxConcurrentBytes)
      return err({
        code: 'terrain-atlas-capacity-exceeded',
        expected: `concurrent resident + retiring bytes <= ${this.maxConcurrentBytes}`,
        hint: 'wait for completed reader fences to reclaim retired height-atlas tiles',
      });
    for (const existing of this.resident.values()) {
      this.retiring.push({
        sectionIndex: existing.sectionIndex,
        sourceGeneration: existing.sourceGeneration,
        lastUseFence: publication.lastUseFence,
        bytes: existing.bytes.byteLength,
      });
      this.retiringByteCount += existing.bytes.byteLength;
    }
    this.resident.clear();
    for (const tile of publication.tiles) {
      this.resident.set(
        tile.sectionIndex,
        Object.freeze({
          sectionIndex: tile.sectionIndex,
          sourceGeneration: publication.sourceGeneration,
          sourceTimeSeconds: publication.sourceTimeSeconds,
          simulationStep: publication.simulationStep,
          width: tile.width,
          height: tile.height,
          bytes: new Uint8Array(tile.bytes),
        }),
      );
    }
    this.residentByteCount = nextResidentBytes;
    this.activeGeneration = publication.sourceGeneration;
    this.activeTimeSeconds = publication.sourceTimeSeconds;
    this.activeSimulationStep = publication.simulationStep;
    return ok(this.inspect());
  }

  completeFence(completedFence: number): number {
    if (!isNonNegativeInt(completedFence)) return 0;
    let reclaimed = 0;
    for (let index = this.retiring.length - 1; index >= 0; index--) {
      const entry = this.retiring[index];
      if (entry && entry.lastUseFence <= completedFence) {
        reclaimed += entry.bytes;
        this.retiringByteCount -= entry.bytes;
        this.retiring.splice(index, 1);
      }
    }
    return reclaimed;
  }

  tile(sectionIndex: number): TerrainHeightAtlasTile | undefined {
    return this.resident.get(sectionIndex);
  }

  inspect(): TerrainHeightAtlasInspection {
    return Object.freeze({
      generation: this.activeGeneration,
      sourceTimeSeconds: this.activeTimeSeconds,
      simulationStep: this.activeSimulationStep,
      residentTileCount: this.resident.size,
      retiringTileCount: this.retiring.length,
      residentBytes: this.residentByteCount,
      retiringBytes: this.retiringByteCount,
      concurrentBytes: this.residentByteCount + this.retiringByteCount,
    });
  }
}
