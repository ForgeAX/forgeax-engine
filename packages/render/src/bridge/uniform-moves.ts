import type { KernelStandardRenderObjectInput } from '@forgeax/engine-render-kernel';

/** Synchronous input to KernelSceneSource.syncIncremental. Only moving rows
 * take space. Neither the map of live draws nor ECS column views are copied. */
export class UniformMoves {
  readonly ids: number[] = [];
  matrices = new Float32Array(16 * 8);
  private earlyUpserts = 0;

  get count(): number {
    return this.ids.length;
  }

  clear(): void {
    this.ids.length = 0;
  }

  add(row: number, matrix: Float32Array, translation: readonly [number, number, number]): void {
    const offset = this.count * 16;
    if (offset === this.matrices.length) {
      const next = new Float32Array(offset * 2);
      next.set(this.matrices);
      this.matrices = next;
    }
    this.ids.push(row);
    this.matrices.set(matrix, offset);
    for (let i = 0; i < 3; i++) {
      this.matrices[offset + 12 + i] = (matrix[12 + i] as number) + (translation[i] as number);
    }
  }

  seal(upserts: number): void {
    this.earlyUpserts = upserts;
  }

  /** Late morph, shadow and material work can replace an already staged row.
   * The scene applies movements last, so discard the older pose in that case. */
  excludeReplacements(upserts: readonly KernelStandardRenderObjectInput[]): void {
    if (!this.count || upserts.length <= this.earlyUpserts) return;
    const replaced = new Set<number>();
    for (let i = this.earlyUpserts; i < upserts.length; i++) {
      const row = upserts[i];
      if (row) replaced.add(row.entityId);
    }
    let count = 0;
    for (let i = 0; i < this.count; i++) {
      const id = this.ids[i] as number;
      if (replaced.has(id)) continue;
      if (count !== i) {
        this.ids[count] = id;
        this.matrices.copyWithin(count * 16, i * 16, i * 16 + 16);
      }
      count++;
    }
    this.ids.length = count;
  }
}
