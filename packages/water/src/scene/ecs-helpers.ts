import {
  runtimeAssetRegistry,
  runtimeAssetSource,
  type runtimeAssets,
} from '@forgeax/engine-assets-runtime/internal';
import {
  type Component,
  Disabled,
  ENTITY_NULL_RAW,
  type EntityHandle,
  type World,
} from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { mat4 } from '@forgeax/engine-math';
import type { VisibilitySnapshot } from '@forgeax/engine-render';
import { ChildOf, GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetReferenceOwner } from '@forgeax/engine-types';
import { IDENTITY_MATRIX_M } from '../internal-math.js';

export const MAX_WATER_HIERARCHY_DEPTH = 32;

const scratchLocal = mat4.create();
const scratchParent = mat4.create();
const scratchCombined = mat4.create();

export function isFiniteArray(values: ArrayLike<number> | undefined, minLength: number): boolean {
  if (!values || values.length < minLength) return false;
  for (let idx = 0; idx < minLength; idx++) {
    if (!Number.isFinite(Number(values[idx]))) return false;
  }
  return true;
}

export function isValidRawEntityNumber(raw: number): boolean {
  return (
    Number.isInteger(raw) && raw >= 0 && raw <= ENTITY_NULL_RAW && raw >>> 0 !== ENTITY_NULL_RAW
  );
}

export function isEntityAlive(world: World, entity: EntityHandle): boolean {
  return world.componentsOf(entity).ok;
}

export function isEntityVisibleAndEnabled(
  world: World,
  entity: EntityHandle,
  visibility: VisibilitySnapshot,
): boolean {
  if (!isEntityAlive(world, entity) || world.hasComponent(entity, Disabled)) {
    return false;
  }
  return visibility.effective(entity) !== 'hidden';
}

/**
 * Resolves an entity's 16-element world matrix, prioritizing `GlobalTransform` and falling back
 * to 32-level `ChildOf` parent-chain `Transform` composition (returns `undefined` when missing/invalid).
 */
export function tryReadEntityWorldMatrix(
  world: World,
  entity: EntityHandle,
  depth = 0,
): readonly number[] | undefined {
  if (depth > MAX_WATER_HIERARCHY_DEPTH || !isEntityAlive(world, entity)) {
    return undefined;
  }
  if (world.hasComponent(entity, GlobalTransform)) {
    const gt = world.get(entity, GlobalTransform);
    if (gt.ok && isFiniteArray(gt.value.world, 16)) {
      return Object.freeze(Array.from(gt.value.world, (v) => (Object.is(v, -0) ? 0 : Number(v))));
    }
  }
  if (!world.hasComponent(entity, Transform)) {
    return undefined;
  }
  const tr = world.get(entity, Transform);
  if (
    !tr.ok ||
    !isFiniteArray(tr.value.pos, 3) ||
    !isFiniteArray(tr.value.quat, 4) ||
    !isFiniteArray(tr.value.scale, 3)
  ) {
    return undefined;
  }
  mat4.compose(scratchLocal, tr.value.pos, tr.value.quat, tr.value.scale);
  const localNumbers = Array.from(scratchLocal, (v) => Number(v));

  if (world.hasComponent(entity, ChildOf)) {
    const link = world.get(entity, ChildOf);
    if (link.ok && link.value.parent !== null) {
      const parentMatrix = tryReadEntityWorldMatrix(world, link.value.parent, depth + 1);
      if (parentMatrix !== undefined) {
        for (let idx = 0; idx < 16; idx++) {
          scratchParent[idx] = parentMatrix[idx] ?? 0;
          scratchLocal[idx] = localNumbers[idx] ?? 0;
        }
        mat4.multiply(scratchCombined, scratchParent, scratchLocal);
        return Object.freeze(
          Array.from(scratchCombined, (v) => (Object.is(v, -0) ? 0 : Number(v))),
        );
      }
    }
  }
  return Object.freeze(localNumbers.map((v) => (Object.is(v, -0) ? 0 : v)));
}

/** Resolves an entity's 16-element world matrix with 32-level `ChildOf` fallback, or identity. */
export function readEntityWorldMatrix(world: World, entity: EntityHandle): readonly number[] {
  return tryReadEntityWorldMatrix(world, entity) ?? IDENTITY_MATRIX_M;
}

export function resolveWorldComponent(world: World, name: string): Component | undefined {
  return world[worldRead].findAttachedComponent(name);
}

export function readAttachedComponentRecord(
  world: World,
  entity: EntityHandle,
  canonical: Component,
): Record<string, unknown> | undefined {
  let comp: Component | undefined = world.hasComponent(entity, canonical)
    ? canonical
    : world.components.resolve(canonical.name);
  if (!comp || !world.hasComponent(entity, comp)) {
    const attached = world.componentsOf(entity);
    comp = attached.ok ? attached.value.find((entry) => entry.name === canonical.name) : undefined;
  }
  const read = comp && world.hasComponent(entity, comp) ? world.get(entity, comp) : undefined;
  return read?.ok ? (read.value as Record<string, unknown>) : undefined;
}

export function readAssetHandleGuid(
  owner: AssetReferenceOwner,
  handle: number,
  _expectedKind?: string,
): string | undefined {
  const fromSource = runtimeAssetSource(owner, handle);
  if (fromSource && fromSource.length > 0) return fromSource;
  try {
    const fromReg = runtimeAssetRegistry(owner).guidOf(handle);
    if (fromReg && fromReg.length > 0) return fromReg;
  } catch {
    // Lightweight reader without full AssetRegistry wrapper.
  }
  return undefined;
}

export function readAssetHandleVersion(
  records: ReturnType<typeof runtimeAssets>,
  handle: number,
): number {
  const rev = records.revisionOf(handle);
  if (rev !== undefined) return rev;
  const ver = records.version(handle);
  return ver.ok ? ver.value : 1;
}
