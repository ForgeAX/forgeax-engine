import {
  defineComponent,
  ENTITY_NULL_RAW,
  Entity,
  type EntityHandle,
  type World,
} from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  ChildOf,
  projectHierarchy,
  type SceneHierarchyDiagnostic,
  type SceneHierarchySnapshot,
} from '@forgeax/engine-scene';
export const VisibilityStateValue = Object.freeze({
  inherited: 0,
  hidden: 1,
  visible: 2,
} as const);
export type VisibilityState = keyof typeof VisibilityStateValue;
export function visibilityStateFromU32(value: number): VisibilityState | undefined {
  switch (value) {
    case VisibilityStateValue.inherited:
      return 'inherited';
    case VisibilityStateValue.hidden:
      return 'hidden';
    case VisibilityStateValue.visible:
      return 'visible';
    default:
      return undefined;
  }
}
export const Visibility = defineComponent('Visibility', {
  state: {
    type: 'enum',
    default: VisibilityStateValue.inherited,
    labels: VisibilityStateValue,
  },
});
export type VisibilitySource = 'default' | 'self' | 'parent';
export interface VisibilityResolution {
  readonly intent: VisibilityState;
  readonly effective: 'hidden' | 'visible';
  readonly source: VisibilitySource;
}
export type VisibilitySnapshot = Readonly<
  Record<'hasAnyIntent' | 'hasAnyHiddenIntent', boolean>
> & {
  get(entity: EntityHandle): VisibilityResolution | undefined;
  effective(entity: EntityHandle): 'hidden' | 'visible';
  readonly diagnostics: readonly SceneHierarchyDiagnostic[];
};
const CYCLE_SENTINEL: unique symbol = Symbol('visibility-cycle');
const NOOP_VISIBILITY_GET = (): VisibilityResolution | undefined => undefined;
const ALWAYS_VISIBLE = (): 'hidden' | 'visible' => 'visible';
const VISIBILITY_READ_QUERY = Object.freeze({ read: [Visibility] } as const);
export function resolveVisibility(
  world: World,
  hierarchy?: SceneHierarchySnapshot,
): VisibilitySnapshot {
  let intents: Map<EntityHandle, VisibilityState> | undefined;
  let intentCount = 0;
  let hasAnyHiddenIntent = false;
  const read = world[worldRead];
  const q = world.query(VISIBILITY_READ_QUERY);
  if (q.ok) {
    q.value.forEach((row) => {
      intentCount += 1;
      const raw = read.getFieldValue(row.entity, Visibility, 'state');
      const st = raw === undefined ? undefined : visibilityStateFromU32(raw);
      if (st !== undefined) {
        intents ??= new Map<EntityHandle, VisibilityState>();
        intents.set(row.entity, st);
        if (st === 'hidden') hasAnyHiddenIntent = true;
      }
    });
  }
  if (intentCount === 0 || intents === undefined) {
    return {
      get diagnostics(): readonly SceneHierarchyDiagnostic[] {
        return (hierarchy ?? projectHierarchy(world)).diagnostics;
      },
      hasAnyIntent: intentCount > 0,
      hasAnyHiddenIntent: false,
      get: NOOP_VISIBILITY_GET,
      effective: ALWAYS_VISIBLE,
    };
  }
  const activeIntents = intents;
  const relEpoch = read.getRelationshipEpoch(ChildOf);
  let projected = hierarchy;
  const project = (): SceneHierarchySnapshot => {
    projected ??= projectHierarchy(world);
    return projected;
  };
  const parentOf = (entity: EntityHandle): EntityHandle | undefined => {
    if (projected === undefined && read.getRelationshipEpoch(ChildOf) !== relEpoch) project();
    if (projected !== undefined) return projected.getParent(entity);
    const parent = read.getFieldValue(entity, ChildOf, 'parent');
    if (parent === undefined || parent === ENTITY_NULL_RAW) return undefined;
    return world.hasComponent(parent as EntityHandle, Entity)
      ? (parent as EntityHandle)
      : undefined;
  };
  let resolved: Map<EntityHandle, VisibilityResolution> | undefined;
  let resolving: Set<EntityHandle> | undefined;
  const resolveOnce = (entity: EntityHandle): VisibilityResolution | undefined => {
    const hit = resolved?.get(entity);
    if (hit !== undefined) return hit;
    if (resolving?.has(entity)) {
      if (projected === undefined) throw CYCLE_SENTINEL;
      return undefined;
    }
    const intent = activeIntents.get(entity) ?? 'inherited';
    if (intent === 'hidden') {
      const r: VisibilityResolution = { intent, effective: 'hidden', source: 'self' };
      resolved ??= new Map<EntityHandle, VisibilityResolution>();
      resolved.set(entity, r);
      return r;
    }
    if (intent === 'visible') {
      const r: VisibilityResolution = { intent, effective: 'visible', source: 'self' };
      resolved ??= new Map<EntityHandle, VisibilityResolution>();
      resolved.set(entity, r);
      return r;
    }
    resolving ??= new Set<EntityHandle>();
    resolving.add(entity);
    const parent = parentOf(entity);
    const pr = parent === undefined ? undefined : resolveOnce(parent);
    resolving.delete(entity);
    const r: VisibilityResolution =
      pr === undefined
        ? { intent, effective: 'visible', source: 'default' }
        : { intent, effective: pr.effective, source: 'parent' };
    resolved ??= new Map<EntityHandle, VisibilityResolution>();
    resolved.set(entity, r);
    return r;
  };
  const evalEntity = (entity: EntityHandle): VisibilityResolution | undefined => {
    try {
      return resolveOnce(entity);
    } catch (cause) {
      if (cause !== CYCLE_SENTINEL) throw cause;
      resolving?.clear();
      resolved = new Map();
      project();
      return resolveOnce(entity);
    }
  };
  return {
    get diagnostics(): readonly SceneHierarchyDiagnostic[] {
      return project().diagnostics;
    },
    hasAnyIntent: intentCount > 0,
    hasAnyHiddenIntent,
    get(entity: EntityHandle): VisibilityResolution | undefined {
      return activeIntents.has(entity) ? evalEntity(entity) : undefined;
    },
    effective(entity: EntityHandle): 'hidden' | 'visible' {
      if (!hasAnyHiddenIntent) return 'visible';
      return evalEntity(entity)?.effective ?? 'visible';
    },
  };
}
