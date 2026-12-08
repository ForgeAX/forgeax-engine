import {
  type AssetDecoder,
  type AssetDecoderContribution,
  type AssetKind,
  type AssetLoadError,
  err,
  ok,
  type Result,
  type SceneAsset,
  type SceneEntity,
  type SceneInstanceOverride,
} from '@forgeax/engine-types';
import { normalizeLegacySceneAsset } from '../instances/legacy.js';

export const sceneAssetKind: AssetKind<SceneAsset, 'scene'> = {
  kind: 'scene',
} as AssetKind<SceneAsset, 'scene'>;

function invalidScene(guid: string, reason: string): Result<SceneAsset, AssetLoadError> {
  return err({
    code: 'asset-package-invalid',
    expected: 'a scene payload with keyed entities',
    hint: 'recook the SceneAsset and publish its complete envelope',
    detail: { guid, reason },
  });
}

type SceneWireRefResult =
  | { readonly ok: true; readonly value: SceneAsset }
  | { readonly ok: false; readonly reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function resolveWireRef(
  refs: readonly string[],
  value: number,
  location: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
  const guid = refs[value];
  if (!Number.isInteger(value) || value < 0 || guid === undefined) {
    return {
      ok: false,
      reason: `${location} references refs[${value}], but refs contains ${refs.length} entries`,
    };
  }
  return { ok: true, value: guid };
}

function resolveWireGuid(
  value: unknown,
  refs: readonly string[],
  location: string,
  invalidMsg: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly reason: string } {
  if (typeof value === 'string' && value.length > 0) return { ok: true, value };
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { ok: false, reason: `${location} ${invalidMsg}` };
  }
  return resolveWireRef(refs, value, location);
}

function resolveSkinGuids(
  skinGuids: readonly (number | string)[] | undefined,
  refs: readonly string[],
):
  | { readonly ok: true; readonly value: readonly string[] | undefined }
  | { readonly ok: false; readonly reason: string } {
  if (skinGuids === undefined) return { ok: true, value: undefined };
  const resolved: string[] = [];
  for (let index = 0; index < skinGuids.length; index += 1) {
    const ref = resolveWireGuid(
      skinGuids[index],
      refs,
      `skinGuids[${index}]`,
      'is not a GUID or refs index',
    );
    if (!ref.ok) return ref;
    resolved.push(ref.value);
  }
  return { ok: true, value: resolved };
}

function resolveSceneWireRefs(
  payload: { readonly entities: unknown; readonly skinGuids?: unknown },
  refs: readonly string[],
): SceneWireRefResult {
  const normalized = normalizeLegacySceneAsset({ kind: 'scene', entities: payload.entities });
  const rawEntities = normalized.entities;
  if (!isRecord(rawEntities)) return { ok: false, reason: 'entities must be a keyed object' };
  const entities: Record<string, SceneEntity> = {};
  for (const [key, rawEntity] of Object.entries(rawEntities)) {
    if (key.length === 0 || !isRecord(rawEntity)) {
      return { ok: false, reason: `entities[${JSON.stringify(key)}] is malformed` };
    }
    if (!isRecord(rawEntity.components)) {
      return { ok: false, reason: `entities.${key}.components must be an object` };
    }
    const components: Record<string, Record<string, unknown>> = {};
    for (const [componentName, rawFields] of Object.entries(rawEntity.components)) {
      if (!isRecord(rawFields)) {
        return {
          ok: false,
          reason: `entities.${key}.components.${componentName} must be an object`,
        };
      }
      components[componentName] = { ...rawFields };
    }
    const instance = rawEntity.instance;
    let resolvedInstance: SceneEntity['instance'];
    if (instance !== undefined) {
      if (instance === null || typeof instance !== 'object') {
        return { ok: false, reason: `entities.${key}.instance must be an object` };
      }
      const inst = instance as { readonly source?: unknown; readonly overrides?: unknown };
      const source = resolveWireGuid(
        inst.source,
        refs,
        `entities.${key}.instance.source`,
        'must be a GUID or refs index',
      );
      if (!source.ok) return source;
      if (inst.overrides !== undefined && !Array.isArray(inst.overrides)) {
        return { ok: false, reason: `entities.${key}.instance.overrides must be an array` };
      }
      let overrides: NonNullable<SceneEntity['instance']>['overrides'] | undefined;
      if (inst.overrides !== undefined) {
        const resolvedOverrides: SceneInstanceOverride[] = [];
        for (const [index, rawOverride] of inst.overrides.entries()) {
          if (
            !isRecord(rawOverride) ||
            !Array.isArray(rawOverride.target) ||
            rawOverride.target.length === 0 ||
            rawOverride.target.some((part) => typeof part !== 'string' || part.length === 0)
          ) {
            return {
              ok: false,
              reason: `entities.${key}.instance.overrides[${index}] is malformed`,
            };
          }
          if (!isRecord(rawOverride.components)) {
            return {
              ok: false,
              reason: `entities.${key}.instance.overrides[${index}].components is malformed`,
            };
          }
          resolvedOverrides.push({
            target: [...rawOverride.target] as [string, ...string[]],
            components: rawOverride.components as SceneEntity['components'],
          });
        }
        overrides = resolvedOverrides;
      }
      resolvedInstance = {
        source: source.value,
        ...(overrides === undefined ? {} : { overrides }),
      };
    }
    entities[key] = {
      components,
      ...(resolvedInstance === undefined ? {} : { instance: resolvedInstance }),
    };
  }

  if (payload.skinGuids !== undefined && !Array.isArray(payload.skinGuids))
    return { ok: false, reason: 'skinGuids must be an array' };
  const skinGuids = resolveSkinGuids(
    payload.skinGuids as readonly (number | string)[] | undefined,
    refs,
  );
  if (!skinGuids.ok) return skinGuids;

  return {
    ok: true,
    value: {
      kind: 'scene',
      entities,
      ...(skinGuids.value === undefined ? {} : { skinGuids: skinGuids.value }),
    },
  };
}

/** Scene owns structural validation; World-local projection resolves shared refs. */
export const sceneAssetDecoder: AssetDecoder<SceneAsset> = {
  async decode({ envelope }): Promise<Result<SceneAsset, AssetLoadError>> {
    const payload = envelope.payload;
    if (
      !isRecord(payload) ||
      payload.kind !== 'scene' ||
      payload.entities === null ||
      typeof payload.entities !== 'object'
    ) {
      return invalidScene(envelope.guid, 'scene payload is missing keyed entities');
    }
    const resolved = resolveSceneWireRefs(
      payload as { readonly entities: unknown; readonly skinGuids?: unknown },
      envelope.refs,
    );
    if (!resolved.ok) return invalidScene(envelope.guid, resolved.reason);
    return ok(resolved.value);
  },
};

export const sceneAssetContribution: AssetDecoderContribution<SceneAsset, 'scene'> = {
  kind: sceneAssetKind,
  decoder: sceneAssetDecoder,
  consumer: 'Scene',
};
