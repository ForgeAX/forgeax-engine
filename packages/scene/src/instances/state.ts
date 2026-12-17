import { Entity, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { StaleEntityError } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  type AssetHandle,
  err,
  type LocalEntityId,
  PACK_ERROR_HINTS,
  type PackErrorCode,
  type PackErrorDetail,
  type Result,
  type SceneAsset,
  type SceneEntityAddress,
} from '@forgeax/engine-types';
import type { MountOverride } from './runtime-types.js';

/**
 * Per-component, per-field override record carried in `SceneInstanceState`.
 *
 * Composite key `<componentName>:<fieldName>` keeps the override map flat
 * (single Map nesting level) so AI users walking `state.overrides` see one
 * iteration depth — D-2 prefers a single SSOT over multi-Map nesting that
 * would make iteration order ambiguous (charter F1: single mental model).
 *
 * The value is `unknown` because the per-component schema vocab lives in the
 * ECS layer; runtime fail-fast via `EcsErrorCode = 'scene-override-type-
 * mismatch'` (plan-strategy §D-9) catches type drift on the apply path.
 *
 * @internal Surface from `state.overrides` only; AI users never construct a
 *   record directly. Use `world.setSceneOverride(root, member, comp,
 *   field, value)` to write and `world.removeSceneOverride(root, member,
 *   comp, field)` to roll back to the source SceneAsset value.
 */
export interface SceneInstanceOverrideRecord {
  readonly comp: string;
  /**
   * Component-granular add-or-patch discriminant (feat-20260713 M1 / w4):
   * present -> this record patches a single field; absent -> it adds/upserts
   * the whole `comp` (M2 apply semantics). Mirrors `MountOverride.field`.
   */
  readonly field?: string;
  readonly value: unknown;
}

/**
 * Dynamic state payload for one SceneInstance — held in the World's
 * UniqueRefStore behind a `unique<SceneInstanceState>` slot on the synthetic
 * root entity. Mirrors the old class-based layout (plan-strategy §D-2 +
 * design doc §11.2 internal-state-table) but flattened into plain JS Maps/Sets so
 * AI users can iterate without indirection.
 *
 * Lifecycle:
 *   - allocated by `world.instantiateScene(handle, parent?)` — the W in
 *     `world.allocUniqueRef('SceneInstanceState', state)` returns the u32
 *     slot id stored in the SceneInstance.state column;
 *   - released by `world.despawn(root)` (the standard managed-handle release loop)
 *     or explicitly via `world.despawnScene(root)` / `world.despawnDescendants(root)`.
 *
 * Readers use `worldGetSceneInstanceState(world, root)`; the World resolves
 * the component's managed handle and rejects released generations. Scene
 * override operations own mutation of the maps.
 */
export interface SceneInstanceState {
  readonly source: AssetHandle<'scene'>;
  /** The source values captured when this instance was created. */
  readonly sourceContent: SceneAsset;
  readonly sceneSourceKey?: string;
  /** Authored key for each private numeric slot, retained for collection. */
  readonly keyByLocalId: Map<number, string>;
  /** Authored key of this instance when it is nested in a parent scene. */
  readonly instanceKey?: string;
  readonly bindings: Map<string, EntityHandle>;
  /** Reverse index populated with bindings, scoped to this exact instance. */
  readonly entityAddresses: ReadonlyMap<EntityHandle, SceneEntityAddress>;
  readonly entityToLocalId: Map<EntityHandle, LocalEntityId>;
  readonly detachedLocalIds: Set<LocalEntityId>;
  readonly overrides: Map<LocalEntityId, Map<string, SceneInstanceOverrideRecord>>;
  readonly rootEntities: EntityHandle[];
  readonly mountRoots: EntityHandle[];
  readonly totalSlots: number;
  readonly mountTimeOverrides: readonly MountOverride[];
}

export interface SceneWorldState {
  resolver: unknown;
  /** The asset owner's committed Scene content, lent for one synchronous instantiation. */
  content: unknown;
}

const sceneWorldStates = new WeakMap<World, SceneWorldState>();

export function sceneWorldState(world: World): SceneWorldState {
  const current = sceneWorldStates.get(world);
  if (current !== undefined) return current;
  const created: SceneWorldState = { resolver: null, content: null };
  sceneWorldStates.set(world, created);
  return created;
}

export function mountOverrideStateKey(ov: MountOverride): string {
  return ov.field !== undefined ? `${ov.comp}:${ov.field}` : ov.comp;
}

const PRIMITIVE_SCALAR_TYPES = new Set([
  'f32',
  'f64',
  'u32',
  'i32',
  'u8',
  'i8',
  'u16',
  'i16',
  'bool',
  'enum',
  'string',
]);

export function isPrimitiveScalarFieldType(fieldType: string): boolean {
  return PRIMITIVE_SCALAR_TYPES.has(fieldType) || fieldType.startsWith('enum<');
}

export function primitiveJsType(fieldType: string): string {
  if (fieldType === 'bool') return 'boolean';
  if (fieldType === 'string') return 'string';
  return 'number';
}

export function drainSteps<T>(steps: Generator<void, T, void>): T {
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
}

export function packErr(
  code: PackErrorCode,
  expected: string,
  detail: PackErrorDetail,
): Result<never, never> {
  return err({
    code,
    expected,
    hint: PACK_ERROR_HINTS[code],
    detail,
  }) as unknown as Result<never, never>;
}

export function recordSceneOverride(
  overrides: Map<LocalEntityId, Map<string, SceneInstanceOverrideRecord>>,
  localId: LocalEntityId,
  key: string,
  record: SceneInstanceOverrideRecord,
): void {
  let fieldMap = overrides.get(localId);
  if (fieldMap === undefined) {
    fieldMap = new Map();
    overrides.set(localId, fieldMap);
  }
  fieldMap.set(key, record);
}

export function staleSceneEntity(
  entity: EntityHandle,
  operation: string,
  component: string,
): StaleEntityError {
  const gen = ((entity as number) >>> 24) & 0xff;
  return new StaleEntityError(entity as unknown as number, (entity as number) & 0x00ffffff, gen, {
    operation,
    component,
    expectedGeneration: gen,
    actualGeneration: gen,
  });
}

export function isLiveEntity(world: World, entity: EntityHandle): boolean {
  return world[worldRead].getFieldValue(entity, Entity, 'self') !== undefined;
}
