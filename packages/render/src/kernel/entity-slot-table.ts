// Per-entity state of one ECS scene source, addressed by the entity's slot index so a changed
// transform row is classified with indexed loads instead of Map and Set lookups.

import type { EntityHandle } from '@forgeax/engine-ecs';
import { unpackSlot } from '@forgeax/engine-types';

export class EntitySlotTable {
  private frame = 1;
  private marks = new Uint32Array(1024);
  private transformMarks = new Uint32Array(1024);
  private plainEntity = new Uint32Array(1024);
  private plainBase = new Int32Array(1024);
  private plainSpan = new Uint32Array(1024);

  /** Forget every per-frame mark. */
  beginFrame(): void {
    this.frame += 1;
    if (this.frame === 0xffff_ffff) {
      this.marks.fill(0);
      this.transformMarks.fill(0);
      this.frame = 1;
    }
  }

  /** Whether the entity already published a full upsert row this frame. */
  isMarked(entity: EntityHandle): boolean {
    return this.marks[unpackSlot(entity as unknown as number)] === this.frame;
  }

  mark(entity: EntityHandle): void {
    const slot = unpackSlot(entity as unknown as number);
    if (slot >= this.marks.length) this.grow(slot + 1);
    this.marks[slot] = this.frame;
  }

  /** Whether the entity already published either a full upsert or a transform update this frame. */
  isTransformHandled(entity: EntityHandle): boolean {
    const slot = unpackSlot(entity as unknown as number);
    return this.marks[slot] === this.frame || this.transformMarks[slot] === this.frame;
  }

  markTransform(entity: EntityHandle): void {
    const slot = unpackSlot(entity as unknown as number);
    if (slot >= this.transformMarks.length) this.grow(slot + 1);
    this.transformMarks[slot] = this.frame;
  }

  /**
   * Record that the entity is a plain mesh: its transform row is its world matrix written to
   * `span` consecutive object ids from `baseId`, with no LOD, instance or sprite adjustment.
   */
  rememberPlain(entity: EntityHandle, baseId: number, span: number): void {
    const slot = unpackSlot(entity as unknown as number);
    if (slot >= this.marks.length) this.grow(slot + 1);
    this.plainEntity[slot] = entity as unknown as number;
    this.plainBase[slot] = baseId;
    this.plainSpan[slot] = span;
  }

  /** Any tracking change for the entity makes its next transform take the general path. */
  forgetPlain(entity: EntityHandle): void {
    const slot = unpackSlot(entity as unknown as number);
    if (slot < this.plainBase.length) this.plainBase[slot] = 0;
  }

  /** Base object id of a remembered plain mesh, or 0. Object ids start at 1. */
  plainBaseId(entity: EntityHandle): number {
    const slot = unpackSlot(entity as unknown as number);
    return this.plainEntity[slot] === (entity as unknown as number)
      ? (this.plainBase[slot] as number)
      : 0;
  }

  /** Object count of a remembered plain mesh; valid only after `plainBaseId` returned non-zero. */
  plainSpanOf(entity: EntityHandle): number {
    return this.plainSpan[unpackSlot(entity as unknown as number)] as number;
  }

  clear(): void {
    this.marks.fill(0);
    this.transformMarks.fill(0);
    this.plainBase.fill(0);
    this.frame = 1;
  }

  private grow(needed: number): void {
    let capacity = this.marks.length;
    while (capacity < needed) capacity *= 2;
    const marks = new Uint32Array(capacity);
    marks.set(this.marks);
    this.marks = marks;
    const transformMarks = new Uint32Array(capacity);
    transformMarks.set(this.transformMarks);
    this.transformMarks = transformMarks;
    const plainEntity = new Uint32Array(capacity);
    plainEntity.set(this.plainEntity);
    this.plainEntity = plainEntity;
    const plainBase = new Int32Array(capacity);
    plainBase.set(this.plainBase);
    this.plainBase = plainBase;
    const plainSpan = new Uint32Array(capacity);
    plainSpan.set(this.plainSpan);
    this.plainSpan = plainSpan;
  }
}
