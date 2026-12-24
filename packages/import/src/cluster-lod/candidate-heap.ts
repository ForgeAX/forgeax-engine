export class DeterministicCandidateHeap<
  T extends { cost: number; loPos: number; hiPos: number; from: number },
> {
  private readonly items: T[] = [];

  get size(): number {
    return this.items.length;
  }

  push(item: T): void {
    this.items.push(item);
    this.siftUp(this.items.length - 1);
  }

  pop(): T | undefined {
    const n = this.items.length;
    if (n === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop() as T;
    if (n > 1) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  private less(a: T, b: T): boolean {
    if (a.cost !== b.cost) return a.cost < b.cost;
    if (a.loPos !== b.loPos) return a.loPos < b.loPos;
    if (a.hiPos !== b.hiPos) return a.hiPos < b.hiPos;
    return a.from < b.from;
  }

  private siftUp(idx: number): void {
    let i = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const cur = this.items[i] as T;
      const par = this.items[parent] as T;
      if (!this.less(cur, par)) break;
      this.items[i] = par;
      this.items[parent] = cur;
      i = parent;
    }
  }

  private siftDown(idx: number): void {
    let i = idx;
    const n = this.items.length;
    while (true) {
      const left = i * 2 + 1;
      const right = left + 1;
      let best = i;
      if (left < n && this.less(this.items[left] as T, this.items[best] as T)) {
        best = left;
      }
      if (right < n && this.less(this.items[right] as T, this.items[best] as T)) {
        best = right;
      }
      if (best === i) break;
      const tmp = this.items[i] as T;
      this.items[i] = this.items[best] as T;
      this.items[best] = tmp;
      i = best;
    }
  }
}
