// Kernel object id ranges for one ECS scene source. An id names one render object row in the
// kernel scene store; a released range is handed out again, so cumulative spawn and re-upsert
// churn never moves a live object's id onto another live object. Ranges are reused oldest
// release first: an id stays unused as long as possible, and objects respawned together keep
// ascending ids in spawn order, which is the draw order of equal-depth sorted objects.

/** Size class of a range: `allocate(count)` reserves `2 ** objectIdRangeClass(count)` ids. */
export function objectIdRangeClass(count: number): number {
  return count <= 1 ? 0 : 32 - Math.clz32(count - 1);
}

export class KernelObjectIdRanges {
  private next: number;
  private readonly released: ReleasedRanges[] = [];
  private failed = false;

  /** Ids are allocated inside `[first, limit)`. */
  constructor(
    private readonly first: number,
    private readonly limit: number,
  ) {
    this.next = first;
  }

  /** Base of a range holding at least `count` ids, or `undefined` when the id space is exhausted. */
  allocate(count: number): number | undefined {
    const cls = objectIdRangeClass(count);
    const reused = this.released[cls]?.take();
    if (reused !== undefined) return reused;
    const capacity = 2 ** cls;
    if (this.next + capacity > this.limit) {
      this.failed = true;
      return undefined;
    }
    const base = this.next;
    this.next += capacity;
    return base;
  }

  /** Return a range obtained from `allocate(count)` with the same `count`. */
  release(base: number, count: number): void {
    const cls = objectIdRangeClass(count);
    let queue = this.released[cls];
    if (queue === undefined) {
      queue = new ReleasedRanges();
      this.released[cls] = queue;
    }
    queue.add(base);
  }

  /** Whether an allocation failed since the last call; the owner reports it once per sync. */
  takeExhausted(): boolean {
    const failed = this.failed;
    this.failed = false;
    return failed;
  }

  clear(): void {
    this.next = this.first;
    this.released.length = 0;
  }
}

/** First-in, first-out bases of one size class; consumed entries are dropped in blocks. */
class ReleasedRanges {
  private bases: number[] = [];
  private head = 0;

  add(base: number): void {
    this.bases.push(base);
  }

  take(): number | undefined {
    if (this.head === this.bases.length) return undefined;
    const base = this.bases[this.head++];
    if (this.head === this.bases.length) {
      this.bases.length = 0;
      this.head = 0;
    } else if (this.head >= 1024 && this.head * 2 >= this.bases.length) {
      this.bases.copyWithin(0, this.head);
      this.bases.length -= this.head;
      this.head = 0;
    }
    return base;
  }
}
