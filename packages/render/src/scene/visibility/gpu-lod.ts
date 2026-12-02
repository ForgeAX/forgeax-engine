import { GPU_SCENE_LAYOUTS, gpuSceneFieldOffset } from '../../gpu-scene-schema';
import { type LodSelection, selectLod } from './lod-selector';
export const GPU_LOD_ROW_LAYOUT = GPU_SCENE_LAYOUTS.lod;
/**
 * Row zero's screen size: the largest finite f32. Selection never reads it;
 * it only keeps the chain strictly decreasing when a lower level is above 1.
 */
export const GPU_LOD_ROOT_SCREEN_SIZE = 3.4028234663852886e38;

interface LodDrawRange {
  readonly firstIndex: number;
  readonly indexCount: number;
  readonly baseVertex: number;
}

interface GpuLodRowsInput {
  readonly generation: number;
  readonly hysteresis: number;
  readonly ranges: readonly LodDrawRange[];
  /**
   * Screen sizes (sphere diameter over view height) that introduce each level,
   * root first: positive, finite and strictly decreasing. Lower levels may
   * exceed 1; producers give the root {@link GPU_LOD_ROOT_SCREEN_SIZE}.
   */
  readonly screenSizes: readonly number[];
  readonly ready: readonly boolean[];
}

export interface GpuLodRow extends LodDrawRange {
  readonly generation: number;
  readonly level: number;
  readonly screenSize: number;
  readonly hysteresis: number;
  readonly ready: boolean;
}

function finiteInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${label} must be a non-negative safe integer`);
  return value;
}

function positiveFinite(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0)
    throw new RangeError(`${label} must be finite and positive`);
  return value;
}

/** Projects one stable row per draw range; it never contains a per-view choice. */
export function buildGpuLodRows(input: GpuLodRowsInput): readonly GpuLodRow[] {
  const generation = finiteInteger(input.generation, 'generation');
  if (input.ranges.length === 0 || input.ranges.length !== input.screenSizes.length)
    throw new RangeError('ranges and screenSizes must have the same non-zero length');
  if (input.ready.length !== input.ranges.length)
    throw new RangeError('ready must have one value for every LOD range');
  if (!Number.isFinite(input.hysteresis) || input.hysteresis < 0 || input.hysteresis >= 1)
    throw new RangeError('hysteresis must be in [0, 1)');
  let previousSize = Number.POSITIVE_INFINITY;
  return Object.freeze(
    input.ranges.map((range, level) => {
      const screenSize = positiveFinite(
        input.screenSizes[level] ?? Number.NaN,
        `screenSizes[${level}]`,
      );
      if (screenSize >= previousSize)
        throw new RangeError('LOD screenSizes must be strictly decreasing');
      previousSize = screenSize;
      return Object.freeze({
        generation,
        level,
        firstIndex: finiteInteger(range.firstIndex, `ranges[${level}].firstIndex`),
        indexCount: finiteInteger(range.indexCount, `ranges[${level}].indexCount`),
        baseVertex: Number.isSafeInteger(range.baseVertex) ? range.baseVertex : 0,
        screenSize,
        hysteresis: input.hysteresis,
        ready: input.ready[level] === true,
      });
    }),
  );
}

const LOD_FIELD = (name: string): number => gpuSceneFieldOffset(GPU_LOD_ROW_LAYOUT, name);
const GENERATION = LOD_FIELD('generation');
const LEVEL = LOD_FIELD('level');
const FIRST_INDEX = LOD_FIELD('firstIndex');
const INDEX_COUNT = LOD_FIELD('indexCount');
const BASE_VERTEX = LOD_FIELD('baseVertex');
const SCREEN_SIZE = LOD_FIELD('screenSize');
const HYSTERESIS = LOD_FIELD('hysteresis');
const READY = LOD_FIELD('ready');

/** The one `GpuSceneLod` byte writer; GPU view topology and CPU evidence share it. */
export function writeGpuLodRow(view: DataView, offset: number, row: GpuLodRow): void {
  view.setUint32(offset + GENERATION, row.generation, true);
  view.setUint32(offset + LEVEL, row.level, true);
  view.setUint32(offset + FIRST_INDEX, row.firstIndex, true);
  view.setUint32(offset + INDEX_COUNT, row.indexCount, true);
  view.setInt32(offset + BASE_VERTEX, row.baseVertex, true);
  view.setFloat32(offset + SCREEN_SIZE, row.screenSize, true);
  view.setFloat32(offset + HYSTERESIS, row.hysteresis, true);
  view.setUint32(offset + READY, row.ready ? 1 : 0, true);
}

export function encodeGpuLodRows(rows: readonly GpuLodRow[]): Uint8Array {
  const bytes = new Uint8Array(GPU_LOD_ROW_LAYOUT.stride * rows.length);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const row of rows) writeGpuLodRow(view, row.level * GPU_LOD_ROW_LAYOUT.stride, row);
  return bytes;
}

interface GpuLodSelectionInput {
  readonly projectedHeight: number;
  readonly previousLevel: number;
  readonly historyValid: boolean;
}

/** CPU reference used by both the GPU selector contract and unsupported fallback. */
export function selectGpuLod(
  rows: readonly GpuLodRow[],
  input: GpuLodSelectionInput,
): LodSelection {
  const first = rows[0];
  if (first === undefined) return { level: 0, confidence: 1 };
  return selectLod({
    levels: rows.slice(1),
    projectedHeight: input.projectedHeight,
    previousLevel: input.previousLevel,
    hysteresis: first.hysteresis,
    ready: rows.map((row) => row.ready),
    historyValid: input.historyValid,
  });
}
