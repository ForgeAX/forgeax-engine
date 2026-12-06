import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import {
  componentDefinition,
  type Component as EcsComponent,
  type EntityHandle,
  type World,
} from '@forgeax/engine-ecs';
import { componentSchema } from '@forgeax/engine-ecs/internal';
import { fillComponentDefaults } from '@forgeax/engine-ecs/projection';
import type { SceneInstanceState } from '@forgeax/engine-scene';
import type { Handle, SceneAsset, SceneEntityAddress } from '@forgeax/engine-types';

type FoldSceneInstanceState = Pick<
  SceneInstanceState,
  'source' | 'keyByLocalId' | 'entityToLocalId'
>;

export interface KeyedMountOverride {
  readonly address: SceneEntityAddress;
  readonly comp: string;
  readonly field?: string;
  readonly value: unknown;
}

const EXCLUDED_COMPONENTS = new Set<string>(['Entity', 'ChildOf', 'Children']);

function normalize(value: unknown): unknown {
  return Array.isArray(value) || ArrayBuffer.isView(value)
    ? Array.from(value as ArrayLike<unknown>)
    : value;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}

function baselineFields(
  comp: EcsComponent<string>,
  sourceRaw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const filled = fillComponentDefaults(comp, sourceRaw ?? {});
  const out: Record<string, unknown> = {};
  const fields = componentDefinition(comp).fields;
  for (const fieldName of Object.keys(componentSchema(comp))) {
    if (!fields[fieldName]?.transient) out[fieldName] = filled[fieldName];
  }
  return out;
}

function liveFields(
  world: World,
  entity: EntityHandle,
  comp: EcsComponent<string>,
): Record<string, unknown> | undefined {
  const res = world.get(entity, comp);
  if (!res.ok) return undefined;
  const val = res.value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const fields = componentDefinition(comp).fields;
  const schema = componentSchema(comp) as Record<string, string>;
  for (const fieldName of Object.keys(schema)) {
    if (fields[fieldName]?.transient) continue;
    const fieldType = schema[fieldName];
    if (fieldType === 'entity' || fieldType === 'array<entity>') continue;
    out[fieldName] = normalize(val[fieldName]);
  }
  return out;
}

/** Diff a nested anchor's live members against its source SceneAsset into keyed child overrides. */
export function foldMountOverrides(
  world: World,
  state: FoldSceneInstanceState,
): KeyedMountOverride[] {
  const sourceRes = runtimeAssets(world.assets).resolveAsset<SceneAsset>(
    state.source as unknown as Handle<string, 'shared'>,
  );
  if (!sourceRes.ok) return [];
  const source = sourceRes.value as SceneAsset;
  const registered = world.components.entries();
  const overrides: KeyedMountOverride[] = [];

  const members: Array<[EntityHandle, number]> = [];
  for (const [entity, lid] of state.entityToLocalId) {
    members.push([entity, lid as unknown as number]);
  }
  members.sort((a, b) => a[1] - b[1]);

  for (const [entity, lid] of members) {
    const sourceKey = state.keyByLocalId.get(lid);
    if (sourceKey === undefined) continue;
    const sourceComps = (source.entities[sourceKey]?.components ?? {}) as Record<
      string,
      Record<string, unknown>
    >;
    for (const [compName, compToken] of registered) {
      if (EXCLUDED_COMPONENTS.has(compName) || componentDefinition(compToken).policy.transient)
        continue;
      const comp = compToken as EcsComponent<string>;
      if (Object.keys(componentSchema(comp)).length === 0) continue;
      const live = liveFields(world, entity, comp);
      if (live === undefined) continue;
      const sourceRaw = sourceComps[compName];
      if (sourceRaw === undefined) {
        overrides.push({ address: sourceKey, comp: compName, value: live });
        continue;
      }
      const baseline = baselineFields(comp, sourceRaw);
      for (const fieldName of Object.keys(live)) {
        if (!valuesEqual(live[fieldName], baseline[fieldName])) {
          overrides.push({
            address: sourceKey,
            comp: compName,
            field: fieldName,
            value: live[fieldName],
          });
        }
      }
    }
  }
  return overrides;
}
