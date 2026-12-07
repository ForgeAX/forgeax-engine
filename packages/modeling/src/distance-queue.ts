/** Numeric min-heap for graph searches. Equal distances visit the lower element id first. */
export class DistanceQueue {
  readonly #keys: number[] = [];
  readonly #ids: number[] = [];

  get size(): number {
    return this.#keys.length;
  }
  get minimum(): number {
    return this.#keys[0] as number;
  }
  clear(): void {
    this.#keys.length = 0;
    this.#ids.length = 0;
  }

  push(key: number, id: number): void {
    const keys = this.#keys,
      ids = this.#ids;
    let i = keys.length;
    keys.push(key);
    ids.push(id);
    while (i > 0) {
      const parent = (i - 1) >> 1,
        parentKey = keys[parent] as number,
        parentId = ids[parent] as number;
      if (!precedes(key, id, parentKey, parentId)) break;
      keys[i] = parentKey;
      ids[i] = parentId;
      i = parent;
    }
    keys[i] = key;
    ids[i] = id;
  }

  /** Caller reads minimum before popping when it also needs the distance. */
  pop(): number {
    const keys = this.#keys,
      ids = this.#ids,
      first = ids[0] as number;
    const key = keys.pop() as number,
      id = ids.pop() as number;
    if (keys.length === 0) return first;
    let i = 0;
    for (let left = 1; left < keys.length; left = 2 * i + 1) {
      const right = left + 1;
      const child =
        right < keys.length &&
        precedes(
          keys[right] as number,
          ids[right] as number,
          keys[left] as number,
          ids[left] as number,
        )
          ? right
          : left;
      const childKey = keys[child] as number,
        childId = ids[child] as number;
      if (!precedes(childKey, childId, key, id)) break;
      keys[i] = childKey;
      ids[i] = childId;
      i = child;
    }
    keys[i] = key;
    ids[i] = id;
    return first;
  }
}

function precedes(a: number, aId: number, b: number, bId: number): boolean {
  return a < b || (a === b && aId < bId);
}

/** A binary min-heap for existing work records. The caller owns the ordering of equal costs. */
export class WorkQueue<T> {
  private readonly items: T[] = [];
  private readonly before: (left: T, right: T) => boolean;
  constructor(before: (left: T, right: T) => boolean) {
    this.before = before;
  }

  get size(): number {
    return this.items.length;
  }
  push(value: T): void {
    const items = this.items;
    let i = items.length;
    items.push(value);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.before(value, items[parent] as T)) break;
      items[i] = items[parent] as T;
      i = parent;
    }
    items[i] = value;
  }
  pop(): T | undefined {
    const items = this.items;
    const first = items[0];
    const last = items.pop() as T;
    if (items.length === 0) return first;
    let i = 0;
    for (let left = 1; left < items.length; left = i * 2 + 1) {
      const right = left + 1;
      const child =
        right < items.length && this.before(items[right] as T, items[left] as T) ? right : left;
      if (!this.before(items[child] as T, last)) break;
      items[i] = items[child] as T;
      i = child;
    }
    items[i] = last;
    return first;
  }
}
