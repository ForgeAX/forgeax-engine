// @forgeax/engine-assets-runtime -- keyed scene payload parse + ref resolution

import type { Component } from '@forgeax/engine-ecs';
import { componentSchema, parseManagedArraySchema } from '@forgeax/engine-ecs/internal';
import {
  AssetError,
  type AssetHandle,
  err,
  ok,
  type ParseErrorDetail,
  type Result,
  type SceneAsset,
  type SceneEntity,
  type SceneInstanceOverride,
} from '@forgeax/engine-types';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const resolveRefString = (value: unknown, refs?: readonly string[]): string | undefined => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isInteger(value) && refs?.[value] !== undefined)
    return refs[value];
  return undefined;
};

function resolveIndexedRef(
  value: number,
  refs: readonly string[],
  entityKey: string,
  component: string,
  field: string,
): Result<string, ParseErrorDetail> {
  if (!Number.isInteger(value) || value < 0 || value >= refs.length)
    return err({ entityKey, component, field, index: value, refsLength: refs.length });
  return ok(refs[value] as string);
}

/** Decode only schema-declared shared references; every other storage family stays native. */
export function resolveSceneComponentFields(
  entityKey: string,
  componentName: string,
  rawFields: Record<string, unknown>,
  refs: readonly string[] | undefined,
  schema: Readonly<Record<string, string>> | undefined,
): Result<Record<string, unknown>, ParseErrorDetail> {
  const resolved: Record<string, unknown> = {};
  for (const [fieldName, value] of Object.entries(rawFields)) {
    const type = schema?.[fieldName];
    const handleField = type?.startsWith('asset<') === true;
    if (handleField && value === null) {
      resolved[fieldName] = 0;
      continue;
    }
    if (refs !== undefined && handleField && typeof value === 'number') {
      const ref = resolveIndexedRef(value, refs, entityKey, componentName, fieldName);
      if (!ref.ok) return ref;
      resolved[fieldName] = ref.value;
      continue;
    }
    const array = type === undefined ? null : parseManagedArraySchema(type);
    if (
      array?.elementType.startsWith('asset<') &&
      (Array.isArray(value) || (ArrayBuffer.isView(value) && 'length' in value))
    ) {
      const values: unknown[] = [];
      for (const [arrayIndex, item] of Array.from(value as ArrayLike<unknown>).entries()) {
        if (item === null) values.push(0);
        else if (refs === undefined || typeof item !== 'number') values.push(item);
        else {
          const ref = resolveIndexedRef(
            item,
            refs,
            entityKey,
            componentName,
            `${fieldName}[${arrayIndex}]`,
          );
          if (!ref.ok) return ref;
          values.push(ref.value);
        }
      }
      resolved[fieldName] = values;
      continue;
    }
    resolved[fieldName] = value;
  }
  return ok(resolved);
}

function resolveComponents(
  rawComponents: unknown,
): Record<string, Record<string, unknown>> | undefined {
  if (!isRecord(rawComponents)) return undefined;
  const components: Record<string, Record<string, unknown>> = {};
  for (const [name, rawFields] of Object.entries(rawComponents)) {
    if (!isRecord(rawFields)) return undefined;
    components[name] = { ...rawFields };
  }
  return components;
}

function parseInstance(raw: unknown, refs?: readonly string[]): SceneEntity['instance'] | null {
  if (!isRecord(raw)) return null;
  const source = resolveRefString(raw.source, refs);
  if (source === undefined) return null;
  if (raw.overrides !== undefined && !Array.isArray(raw.overrides)) return null;
  const overrides: SceneInstanceOverride[] = [];
  for (const rawOverride of (raw.overrides ?? []) as readonly unknown[]) {
    if (!isRecord(rawOverride)) return null;
    if (
      !Array.isArray(rawOverride.target) ||
      rawOverride.target.length === 0 ||
      rawOverride.target.some((part) => typeof part !== 'string' || part.length === 0)
    )
      return null;
    const overrideComponents = resolveComponents(rawOverride.components ?? {});
    if (overrideComponents === undefined) return null;
    overrides.push({
      target: [...rawOverride.target] as [string, ...string[]],
      components: overrideComponents,
    });
  }
  return {
    source,
    ...(overrides.length === 0 && raw.overrides === undefined ? {} : { overrides }),
  };
}

/** Reconstruct a keyed SceneAsset. Component refs wait for their owning schema. */
export function parseScenePayload(
  payload: Record<string, unknown>,
  refs?: string[],
): SceneAsset | undefined {
  if (!isRecord(payload.entities)) return undefined;
  const entities: Record<string, SceneEntity> = {};
  for (const [entityKey, rawEntity] of Object.entries(payload.entities)) {
    if (entityKey.length === 0 || !isRecord(rawEntity)) return undefined;
    const components = resolveComponents(rawEntity.components ?? {});
    if (components === undefined) return undefined;
    let instance: SceneEntity['instance'];
    if (rawEntity.instance !== undefined) {
      const parsed = parseInstance(rawEntity.instance, refs);
      if (parsed === null) return undefined;
      instance = parsed;
    }
    entities[entityKey] = {
      components,
      ...(instance === undefined ? {} : { instance }),
    };
  }
  let skinGuids: readonly string[] | undefined;
  if (Array.isArray(payload.skinGuids)) {
    const out: string[] = [];
    for (const value of payload.skinGuids) {
      const resolved = resolveRefString(value, refs);
      if (resolved === undefined) return undefined;
      out.push(resolved);
    }
    skinGuids = out;
  }
  return { kind: 'scene', entities, ...(skinGuids === undefined ? {} : { skinGuids }) };
}

function linkComponentAssetFields<E>(
  name: string,
  fields: Record<string, unknown>,
  schema: Readonly<Record<string, string>>,
  resolve: (value: string | number, target: string) => Result<number, E>,
): Result<void, AssetError | E> {
  for (const [field, value] of Object.entries(fields)) {
    const type = schema[field];
    if (type === undefined) continue;
    const array = parseManagedArraySchema(type);
    const element = array?.elementType ?? type;
    if (!element.startsWith('asset<')) continue;
    const target = element.slice(6, -1);
    const values = array === null ? [value] : Array.isArray(value) ? value : undefined;
    if (values === undefined)
      return err(
        new AssetError({
          code: 'asset-invalid-value',
          expected: `asset reference array ${name}.${field}`,
          hint: 'pass runtime references or source GUIDs matching the component schema',
        }),
      );
    const handles: number[] = [];
    for (const item of values) {
      if (typeof item !== 'number' && typeof item !== 'string')
        return err(
          new AssetError({
            code: 'asset-reference-invalid',
            expected: `a ${target} reference in ${name}.${field}`,
            hint: 'use a reference returned by this runtime asset owner',
          }),
        );
      const linked = resolve(item, target);
      if (!linked.ok) return linked;
      handles.push(linked.value);
    }
    fields[field] = array === null ? handles[0] : handles;
  }
  return ok(undefined);
}

/** Source indices and GUIDs become runtime references once, before the asset is published. */
export function prepareRuntimeScene<E>(
  scene: SceneAsset,
  component: (name: string) => Component | undefined,
  reference: (value: string | number, target: string) => Result<number, E>,
  refs?: readonly string[],
): Result<{ value: SceneAsset; dependencies: readonly number[] }, AssetError | E> {
  const dependencies = new Set<number>();
  const resolve = (value: string | number, target: string): Result<number, E> => {
    const result = reference(value, target);
    if (result.ok && result.value !== 0) dependencies.add(result.value);
    return result;
  };
  const components = (
    entityKey: string,
    source: SceneEntity['components'],
  ): Result<SceneEntity['components'], AssetError | E> => {
    const output: Record<string, Record<string, unknown>> = {};
    for (const [name, fields] of Object.entries(source)) {
      if (fields === undefined) continue;
      const token = component(name);
      if (token === undefined)
        return err(
          new AssetError({
            code: 'asset-invalid-value',
            expected: `the component schema for ${name}`,
            hint: 'register the Scene component vocabulary before creating or loading runtime content',
          }),
        );
      const schema = componentSchema(token);
      const decoded = resolveSceneComponentFields(
        entityKey,
        name,
        fields as Record<string, unknown>,
        refs,
        schema,
      );
      if (!decoded.ok)
        return err(
          new AssetError({
            code: 'asset-parse-failed',
            expected: 'Scene references to index the owning source table',
            hint: 'recook the Scene with its complete references',
            detail: decoded.error,
          }),
        );
      const linked = linkComponentAssetFields(name, decoded.value, schema, resolve);
      if (!linked.ok) return linked;
      output[name] = decoded.value;
    }
    return ok(output);
  };
  const entities: Record<string, SceneEntity> = {};
  for (const [key, node] of Object.entries(scene.entities)) {
    const fields = components(key, node.components);
    if (!fields.ok) return fields;
    let instance: SceneEntity['instance'];
    if (node.instance !== undefined) {
      const nested = resolve(node.instance.source, 'scene');
      if (!nested.ok) return nested;
      const overrides = [];
      for (const override of node.instance.overrides ?? []) {
        const overrideFields = components(
          `${key}.${override.target.join('.')}`,
          override.components,
        );
        if (!overrideFields.ok) return overrideFields;
        overrides.push({ ...override, components: overrideFields.value });
      }
      instance = {
        ...node.instance,
        source: nested.value as AssetHandle<'scene'>,
        ...(node.instance.overrides === undefined ? {} : { overrides }),
      };
    }
    entities[key] = {
      components: fields.value,
      ...(instance === undefined ? {} : { instance }),
    };
  }
  for (const guid of scene.skinGuids ?? []) {
    const skin = resolve(guid, 'skin');
    if (!skin.ok) return skin;
  }
  return ok({ value: { ...scene, entities }, dependencies: [...dependencies] });
}
