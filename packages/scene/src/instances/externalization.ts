import { parseManagedArraySchema } from '@forgeax/engine-ecs/internal';
import type { AssetRef, SceneAsset, SceneInstanceOverride } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { migrateLegacySceneComponentFields, normalizeLegacySceneAsset } from './legacy.js';

export type SceneComponentSchemaResolver = (
  componentName: string,
) => Readonly<Record<string, string>> | undefined;

export interface SceneExternalizationError {
  readonly field: string;
  readonly value: unknown;
}

export interface ExternalizedSceneAsset {
  readonly payload: Record<string, unknown>;
  readonly refs: readonly AssetRef[];
}

interface RefContext {
  readonly refs: AssetRef[];
  readonly indexByGuid: Map<string, number>;
}

function addRef(
  context: RefContext,
  guid: string,
  sourceField: NonNullable<AssetRef['sourceField']>,
  sceneEntityKey?: string,
): number {
  const prior = context.indexByGuid.get(guid);
  if (prior !== undefined) return prior;
  const index = context.refs.length;
  context.refs.push({
    guid,
    sourceField,
    ...(sceneEntityKey === undefined ? {} : { sceneEntityKey }),
  } as AssetRef);
  context.indexByGuid.set(guid, index);
  return index;
}

function externalizeFields(
  componentName: string,
  source: Record<string, unknown>,
  resolveSchema: SceneComponentSchemaResolver,
  context: RefContext,
  sceneEntityKey: string | undefined,
): Record<string, unknown> {
  const schema = resolveSchema(componentName);
  const fields: Record<string, unknown> = {};
  for (const [fieldName, value] of Object.entries(
    migrateLegacySceneComponentFields(componentName, source),
  )) {
    if (value === undefined) continue;
    const type = schema?.[fieldName];
    const asset = type?.startsWith('asset<');
    const array = type === undefined ? null : parseManagedArraySchema(type);
    const elements =
      array && ArrayBuffer.isView(value) && 'length' in value
        ? Array.from(value as unknown as ArrayLike<unknown>)
        : value;
    if (asset && value === 0) {
      // Null distinguishes an empty shared handle from refs[0] on the wire.
      fields[fieldName] = null;
    } else if (asset && typeof value === 'string') {
      fields[fieldName] = addRef(context, value, { componentName, fieldName }, sceneEntityKey);
    } else if (array?.elementType.startsWith('asset<') && Array.isArray(elements)) {
      fields[fieldName] = elements.map((item, arrayIndex) =>
        typeof item === 'string'
          ? addRef(context, item, { componentName, fieldName, arrayIndex }, sceneEntityKey)
          : item === 0
            ? null
            : item,
      );
    } else {
      fields[fieldName] = elements;
    }
  }
  return fields;
}

function externalizeComponents(
  rawComponents: Readonly<Record<string, unknown>>,
  resolveSchema: SceneComponentSchemaResolver,
  context: RefContext,
  sceneEntityKey: string,
): Record<string, Record<string, unknown>> {
  const components: Record<string, Record<string, unknown>> = {};
  for (const [componentName, raw] of Object.entries(rawComponents)) {
    const source = raw as Record<string, unknown> | undefined;
    if (source === undefined) continue;
    components[componentName] = externalizeFields(
      componentName,
      source,
      resolveSchema,
      context,
      sceneEntityKey,
    );
  }
  return components;
}

function externalizeOverride(
  override: SceneInstanceOverride,
  resolveSchema: SceneComponentSchemaResolver,
  context: RefContext,
  sceneEntityKey: string,
): SceneInstanceOverride {
  return {
    target: [...override.target],
    components: externalizeComponents(override.components, resolveSchema, context, sceneEntityKey),
  };
}

/** Project a keyed SceneAsset's shared asset fields into a payload plus refs. */
export function externalizeSceneAsset(
  scene: SceneAsset,
  resolveSchema: SceneComponentSchemaResolver,
): Result<ExternalizedSceneAsset, SceneExternalizationError> {
  const normalized = normalizeLegacySceneAsset(scene);
  const context: RefContext = { refs: [], indexByGuid: new Map() };
  const entities: Record<string, Record<string, unknown>> = {};
  for (const [key, entity] of Object.entries(normalized.entities)) {
    const components = externalizeComponents(entity.components, resolveSchema, context, key);
    const instance = entity.instance;
    if (instance !== undefined && typeof instance.source !== 'string')
      return err({ field: `entities.${key}.instance.source`, value: instance.source });
    entities[key] = {
      components,
      ...(instance === undefined
        ? {}
        : {
            instance: {
              source: addRef(
                context,
                instance.source as string,
                { componentName: 'SceneInstance', fieldName: 'source' },
                key,
              ),
              ...(instance.overrides === undefined
                ? {}
                : {
                    overrides: instance.overrides.map((override) =>
                      externalizeOverride(override, resolveSchema, context, key),
                    ),
                  }),
            },
          }),
    };
  }

  for (const [arrayIndex, guid] of (normalized.skinGuids ?? []).entries()) {
    if (typeof guid !== 'string') return err({ field: 'skinGuids', value: guid });
    addRef(context, guid, { componentName: '<scene>', fieldName: 'skinGuids', arrayIndex });
  }
  return ok({
    payload: {
      kind: 'scene',
      entities,
      ...(normalized.skinGuids === undefined
        ? {}
        : {
            skinGuids: normalized.skinGuids.map((guid) => context.indexByGuid.get(guid) as number),
          }),
    },
    refs: context.refs,
  });
}

/** Immutable Scene collection policy shared by runtime collectors. */
export interface SceneCollectProfile {
  readonly includeComponent: (componentName: string, transient: boolean) => boolean;
  readonly includeField: (componentName: string, fieldName: string, transient: boolean) => boolean;
}

export const SCENE_COLLECT_PROFILE: SceneCollectProfile = Object.freeze({
  includeComponent: (_componentName: string, transient: boolean) => !transient,
  includeField: (_componentName: string, _fieldName: string, transient: boolean) => !transient,
});
