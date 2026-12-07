/** Axis-aligned world-space bounds in meters. */
export interface WorldBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

const KEY_BIAS = 65536;
const KEY_SPAN = KEY_BIAS * 2;

interface IndexLevel {
  readonly size: number;
  readonly buckets: Map<number, number[]>;
}

/**
 * Multiscale spatial index over cell bounds.
 *
 * Each item lives in one bucket of the level whose bucket size is the first power-of-two multiple
 * of `baseSize` that covers the item's longest edge, keyed by the item's center. A query therefore
 * widens its range by half a bucket per level and never visits an item twice. A level whose bucket
 * range is larger than its occupied bucket count is scanned by occupancy instead, so a query costs
 * at most the smaller of the two per level.
 */
export class WorldIndex {
  private readonly levels: IndexLevel[] = [];
  /** Items whose bucket coordinates do not fit a key, and items with unbounded extent. */
  private readonly unkeyed: number[] = [];
  private readonly baseSize: number;

  constructor(bounds: readonly WorldBounds[], baseSize?: number) {
    let smallest = Number.POSITIVE_INFINITY;
    for (const b of bounds) {
      const edge = longestEdge(b);
      if (edge > 0 && edge < smallest) smallest = edge;
    }
    this.baseSize =
      baseSize !== undefined && baseSize > 0 ? baseSize : Number.isFinite(smallest) ? smallest : 1;
    for (let item = 0; item < bounds.length; item++) this.insert(item, bounds[item] as WorldBounds);
  }

  private insert(item: number, b: WorldBounds): void {
    const edge = longestEdge(b);
    if (!Number.isFinite(edge)) {
      this.unkeyed.push(item);
      return;
    }
    const level = Math.max(0, Math.ceil(Math.log2(Math.max(edge, this.baseSize) / this.baseSize)));
    while (this.levels.length <= level) {
      this.levels.push({ size: this.baseSize * 2 ** this.levels.length, buckets: new Map() });
    }
    const { size, buckets } = this.levels[level] as IndexLevel;
    const key = bucketKey(
      Math.floor((b.min[0] + b.max[0]) / 2 / size),
      Math.floor((b.min[1] + b.max[1]) / 2 / size),
      Math.floor((b.min[2] + b.max[2]) / 2 / size),
    );
    if (key === undefined) {
      this.unkeyed.push(item);
      return;
    }
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [item]);
    else bucket.push(item);
  }

  /**
   * Visits every item whose bounds may lie within `radius` of `point`. Items farther away can be
   * visited too; the caller measures the exact distance.
   */
  query(
    point: readonly [number, number, number],
    radius: number,
    visit: (item: number) => void,
  ): void {
    for (const item of this.unkeyed) visit(item);
    for (const { size, buckets } of this.levels) {
      if (buckets.size === 0) continue;
      const reach = radius + size / 2;
      const x0 = Math.floor((point[0] - reach) / size);
      const x1 = Math.floor((point[0] + reach) / size);
      const y0 = Math.floor((point[1] - reach) / size);
      const y1 = Math.floor((point[1] + reach) / size);
      const z0 = Math.floor((point[2] - reach) / size);
      const z1 = Math.floor((point[2] + reach) / size);
      const range = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
      if (!(range <= buckets.size)) {
        for (const bucket of buckets.values()) for (const item of bucket) visit(item);
        continue;
      }
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          for (let z = z0; z <= z1; z++) {
            const key = bucketKey(x, y, z);
            const bucket = key === undefined ? undefined : buckets.get(key);
            if (bucket !== undefined) for (const item of bucket) visit(item);
          }
        }
      }
    }
  }
}

function longestEdge(b: WorldBounds): number {
  return Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
}

function bucketKey(x: number, y: number, z: number): number | undefined {
  const bx = x + KEY_BIAS;
  const by = y + KEY_BIAS;
  const bz = z + KEY_BIAS;
  if (!(bx >= 0 && bx < KEY_SPAN && by >= 0 && by < KEY_SPAN && bz >= 0 && bz < KEY_SPAN)) {
    return undefined;
  }
  return (bx * KEY_SPAN + by) * KEY_SPAN + bz;
}

/** Distance from a point to the nearest point of the bounds; zero inside. */
export function distanceToBounds(point: readonly [number, number, number], b: WorldBounds): number {
  const dx = Math.max(b.min[0] - point[0], 0, point[0] - b.max[0]);
  const dy = Math.max(b.min[1] - point[1], 0, point[1] - b.max[1]);
  const dz = Math.max(b.min[2] - point[2], 0, point[2] - b.max[2]);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
