import {
  type BindGroup,
  type BindGroupLayout,
  type Buffer,
  err,
  ok,
  type Result,
  type RhiDevice,
  RhiError,
} from '@forgeax/engine-rhi';
import type { GpuScene, GpuSceneTableBindingTarget } from '../gpu-scene';
import { type GpuSceneTableBindings, sameSceneGeometry } from '../gpu-scene-tables.js';

export interface ViewInputBuffers {
  readonly batches: Buffer;
  readonly view: Buffer;
  readonly counters: Buffer;
  readonly visible: Buffer;
  readonly indirect: Buffer;
  readonly skinIndirect?: Buffer;
}

export interface GpuViewInputPreparation {
  isCurrent(): boolean;
  /** After the actual Inputs handoff; publishes no read or topology facts. */
  publish(): Result<void, RhiError>;
  release(): void;
}

export interface BindingReplacements<Handle> extends GpuViewInputPreparation {
  replacement(handle: Handle): Handle | undefined;
}

/**
 * An issued handle outlives its staging data. Drop the whole role on release;
 * nested qualification or publication cannot enter another observer.
 */
export function bindingPublication<Handle>(
  task: BindingReplacements<Handle>,
  stale: () => RhiError,
): BindingReplacements<Handle>;
export function bindingPublication(
  task: GpuViewInputPreparation,
  stale: () => RhiError,
): GpuViewInputPreparation;
export function bindingPublication<Handle>(
  task: GpuViewInputPreparation & Partial<Pick<BindingReplacements<Handle>, 'replacement'>>,
  stale: () => RhiError,
): GpuViewInputPreparation {
  let role: typeof task | undefined = task;
  let observing = false;
  const release = () => {
    const held = role;
    if (held === undefined) return;
    role = undefined;
    try {
      held.release();
    } catch (cause) {
      role = held;
      throw cause;
    }
  };
  const publication: typeof task = {
    isCurrent: () => {
      if (observing || role === undefined) return false;
      observing = true;
      try {
        return role.isCurrent() && role !== undefined;
      } finally {
        observing = false;
      }
    },
    publish: () => {
      if (observing || role === undefined) return err(stale());
      observing = true;
      try {
        const published = role.publish();
        if (published.ok) release();
        return published;
      } finally {
        observing = false;
      }
    },
    release,
  };
  if (task.replacement !== undefined)
    publication.replacement = (handle) => role?.replacement?.(handle);
  return Object.freeze(publication);
}

export interface InputBindingFacts {
  readonly scene: GpuScene;
  readonly viewScene: GpuScene | undefined;
  readonly input: Buffer | undefined;
  readonly cull: BindGroup | undefined;
  readonly skin: BindGroup | undefined;
  readonly finalize: BindGroup | undefined;
  readonly skinLayout: BindGroupLayout | undefined;
  readonly buffers: ViewInputBuffers;
  readonly tables: GpuSceneTableBindings;
  readonly target?: GpuSceneTableBindingTarget;
  readonly viewTables: GpuSceneTableBindings | undefined;
}
export interface InputBindingGroups {
  readonly cull: BindGroup;
  readonly skin: BindGroup | undefined;
  readonly finalize: BindGroup | undefined;
}
export interface PreparingInputBindings {
  readonly target: Buffer;
  readonly bytes: number;
  facts: InputBindingFacts | undefined;
  groups: InputBindingGroups | undefined;
}

function bufferBinding(buffer: Buffer): {
  readonly kind: 'buffer';
  readonly value: { readonly buffer: Buffer };
} {
  return { kind: 'buffer', value: { buffer } };
}

export function createInputBindingGroups(
  device: RhiDevice,
  layout: BindGroupLayout,
  labelPrefix: string,
  facts: InputBindingFacts,
  inputBuffer: Buffer,
  current: () => boolean,
): Result<InputBindingGroups, RhiError> {
  if (!current()) return err(staleBindings());
  const tables = facts.target ?? facts.tables;
  const entries = [
    { binding: 0, resource: bufferBinding(tables.geometry.primitiveBuffer) },
    { binding: 1, resource: bufferBinding(tables.geometry.instanceBuffer) },
    { binding: 2, resource: bufferBinding(tables.geometry.transformBuffer) },
    { binding: 3, resource: bufferBinding(inputBuffer) },
    { binding: 4, resource: bufferBinding(facts.buffers.batches) },
    { binding: 5, resource: bufferBinding(facts.buffers.view) },
    { binding: 6, resource: bufferBinding(facts.buffers.counters) },
    { binding: 7, resource: bufferBinding(facts.buffers.visible) },
    { binding: 8, resource: bufferBinding(facts.buffers.indirect) },
  ];
  const binding = device.createBindGroup({
    label: `${labelPrefix}-bg`,
    layout: layout,
    entries,
  });
  if (!binding.ok) return binding;
  if (!current()) return err(staleBindings());
  let skin: BindGroup | undefined;
  let finalize: BindGroup | undefined;
  if (facts.skinLayout !== undefined) {
    const taskBinding = device.createBindGroup({
      label: `${labelPrefix}-skin-bg`,
      layout: facts.skinLayout,
      entries: entries.slice(0, 8),
    });
    if (!taskBinding.ok) return taskBinding;
    if (!current()) return err(staleBindings());
    skin = taskBinding.value;
    const args = facts.buffers.skinIndirect;
    if (args === undefined)
      return err(
        RhiError.invalidDescriptor(
          'dedicated Skin dispatch arguments for the prepared view',
          'prepare the matching Skin buffer generation',
        ),
      );
    const finalizeBinding = device.createBindGroup({
      label: `${labelPrefix}-skin-finalize-bg`,
      layout,
      entries: entries.map((entry) =>
        entry.binding === 8 ? { binding: 8, resource: bufferBinding(args) } : entry,
      ),
    });
    if (!finalizeBinding.ok) return finalizeBinding;
    if (!current()) return err(staleBindings());
    finalize = finalizeBinding.value;
  }
  return ok({ cull: binding.value, skin, finalize });
}

function staleBindings(): RhiError {
  return RhiError.invalidDescriptor(
    'unchanged binding facts and target after native creation',
    'release this private pair and prepare against the current Inputs and View',
  );
}

/** Accept only the captured table root or the exact prepared successor, with unchanged View pointers. */
export function inputBindingTablesMatch(
  facts: InputBindingFacts,
  actual: GpuSceneTableBindings | undefined,
): boolean {
  const expected = facts.viewTables;
  if (
    actual !== expected &&
    (actual === undefined ||
      expected === undefined ||
      actual.materialBuffer !== expected.materialBuffer ||
      !sameSceneGeometry(actual.geometry, expected.geometry))
  )
    return false;
  const original = facts.scene.tableBindingIdentity === facts.tables.identity;
  const accepted =
    facts.target !== undefined &&
    facts.scene.capacityTargetMatches(facts.target) &&
    facts.scene.tableBindingIdentity === facts.target.identity;
  return original || accepted;
}
