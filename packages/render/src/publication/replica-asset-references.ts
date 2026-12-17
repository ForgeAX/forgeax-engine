// Asset handles referenced by the replicated rows of a World, counted per handle so the
// publication closure holds an asset from its first replicated reference to its last.

import type { Component } from '@forgeax/engine-ecs';
import { componentDefinition } from '@forgeax/engine-ecs/internal';
import type { WorldReplicaDelta } from '@forgeax/engine-ecs/replica';

const SLOT_MASK = 0x00ff_ffff;
const COMPONENT_RADIX = 4096;
const NO_HANDLES: readonly number[] = Object.freeze([]);

export interface ReplicaAssetReferenceEdits {
  /** Handles that gained their first replicated reference. */
  readonly acquired: readonly number[];
  /** Handles that lost their last replicated reference. */
  readonly released: readonly number[];
  /** Keep the edits; without it the next `stage` starts from the accepted state again. */
  accept(): void;
}

export class ReplicaAssetReferences {
  /** Asset field names per declared component index; absent for components without any. */
  private readonly assetFields: (readonly string[] | undefined)[];
  private readonly bearing: number[] = [];
  private readonly rows = new Map<number, readonly number[]>();
  private readonly counts = new Map<number, number>();
  private undo: { readonly key: number; readonly before: readonly number[] | undefined }[] = [];

  constructor(components: readonly Component[]) {
    this.assetFields = components.map((component, index) => {
      const plans = componentDefinition(component).plan.fields;
      const names = Object.keys(plans).filter((name) => {
        const plan = plans[name];
        return plan !== undefined && (plan.kind === 'asset' || plan.reference === 'asset');
      });
      if (names.length === 0) return undefined;
      this.bearing.push(index);
      return names;
    });
  }

  /**
   * `heldElsewhere` names entities whose assets another owner keeps resident (closed Level
   * members); their rows count no references.
   */
  stage(
    delta: WorldReplicaDelta,
    heldElsewhere?: (entity: number) => boolean,
  ): ReplicaAssetReferenceEdits {
    this.rollback();
    const before = new Map<number, number>();
    const replace = (key: number, next: readonly number[] | undefined): void => {
      const previous = this.rows.get(key);
      if (previous === undefined && next === undefined) return;
      this.undo.push({ key, before: previous });
      this.write(key, next, before);
    };
    if (delta.baseline) for (const key of [...this.rows.keys()]) replace(key, undefined);
    for (const slot of delta.removed)
      for (const component of this.bearing) replace(slot * COMPONENT_RADIX + component, undefined);
    for (const section of delta.sections) {
      const fields = this.assetFields[section.component];
      if (fields === undefined) continue;
      for (let row = 0; row < section.entities.length; row++) {
        const entity = section.entities[row] as number;
        replace(
          (entity & SLOT_MASK) * COMPONENT_RADIX + section.component,
          heldElsewhere?.(entity) === true
            ? undefined
            : // Asset fields are references, so they always cross in the row objects.
              handlesOf(section.values?.[row] as Record<string, unknown>, fields),
        );
      }
      for (const entity of section.absent)
        replace((entity & SLOT_MASK) * COMPONENT_RADIX + section.component, undefined);
    }
    const acquired: number[] = [];
    const released: number[] = [];
    for (const [handle, count] of before) {
      const now = this.counts.get(handle) ?? 0;
      if (count === 0 && now > 0) acquired.push(handle);
      else if (count > 0 && now === 0) released.push(handle);
    }
    return {
      acquired,
      released,
      accept: () => {
        this.undo = [];
      },
    };
  }

  clear(): void {
    this.rows.clear();
    this.counts.clear();
    this.undo = [];
  }

  private rollback(): void {
    for (let index = this.undo.length - 1; index >= 0; index--) {
      const edit = this.undo[index];
      if (edit !== undefined) this.write(edit.key, edit.before, undefined);
    }
    this.undo = [];
  }

  private write(
    key: number,
    next: readonly number[] | undefined,
    before: Map<number, number> | undefined,
  ): void {
    const previous = this.rows.get(key) ?? NO_HANDLES;
    const count = (handle: number, delta: number): void => {
      const current = this.counts.get(handle) ?? 0;
      if (before !== undefined && !before.has(handle)) before.set(handle, current);
      if (current + delta <= 0) this.counts.delete(handle);
      else this.counts.set(handle, current + delta);
    };
    for (const handle of next ?? NO_HANDLES) count(handle, 1);
    for (const handle of previous) count(handle, -1);
    if (next === undefined || next.length === 0) this.rows.delete(key);
    else this.rows.set(key, next);
  }
}

function handlesOf(value: Record<string, unknown>, fields: readonly string[]): readonly number[] {
  const handles: number[] = [];
  for (const name of fields) {
    const field = value[name];
    if (typeof field === 'number') {
      if (field > 0) handles.push(field);
    } else if (Array.isArray(field) || ArrayBuffer.isView(field)) {
      for (const item of Array.from(field as unknown as ArrayLike<unknown>))
        if (typeof item === 'number' && item > 0) handles.push(item);
    }
  }
  return handles;
}
