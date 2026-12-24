import * as T from '@forgeax/engine-types';
import {
  definedProps,
  hasStandardAoKeys,
  isStandardOutputContract,
  migrateSavedAmbientOcclusion,
  resolveSsaoParameters,
} from './index.js';

const invalid = (guid: string, expected: string, reason: string) =>
  T.err({
    code: 'asset-package-invalid' as const,
    expected,
    hint: 'recook the render asset and publish its complete cooked payload',
    detail: { guid, reason },
  });
const isRec = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const FILTERS = new Set<T.FilterMode>(['nearest', 'linear']);
const ADDR = new Set<T.AddressMode>(['clamp-to-edge', 'repeat', 'mirror-repeat']);
const CMP = new Set<T.CompareFunction>([
  'never',
  'less',
  'equal',
  'less-equal',
  'greater',
  'not-equal',
  'greater-equal',
  'always',
]);

function enumField<S extends string>(
  p: Record<string, unknown>,
  k: string,
  set: ReadonlySet<S>,
): S | undefined | null {
  if (p[k] === undefined) return undefined;
  return typeof p[k] === 'string' && set.has(p[k] as S) ? (p[k] as S) : null;
}

function finiteField(p: Record<string, unknown>, k: string): number | undefined | null {
  if (p[k] === undefined) return undefined;
  return typeof p[k] === 'number' && Number.isFinite(p[k]) ? (p[k] as number) : null;
}

function validSamplerLodAndAniso(
  lodMin: number | undefined | null,
  lodMax: number | undefined | null,
  maxAniso: number | undefined | null,
  allLinear: boolean,
): boolean {
  if (lodMin === null || lodMax === null || maxAniso === null) return false;
  const minV = lodMin ?? 0;
  const maxV = lodMax ?? 32;
  const aniso = maxAniso ?? 1;
  if (minV < 0 || maxV < minV) return false;
  if (!Number.isInteger(aniso) || aniso < 1 || aniso > 16) return false;
  return aniso <= 1 || allLinear;
}

function samplerDescriptor(p: Record<string, unknown>): T.SamplerAsset | undefined {
  const magFilter = enumField(p, 'magFilter', FILTERS);
  const minFilter = enumField(p, 'minFilter', FILTERS);
  const mipmapFilter = enumField(p, 'mipmapFilter', FILTERS);
  const addressModeU = enumField(p, 'addressModeU', ADDR);
  const addressModeV = enumField(p, 'addressModeV', ADDR);
  const addressModeW = enumField(p, 'addressModeW', ADDR);
  const compare = enumField(p, 'compare', CMP);
  if (
    [
      magFilter,
      minFilter,
      mipmapFilter,
      addressModeU,
      addressModeV,
      addressModeW,
      compare,
    ].includes(null)
  )
    return undefined;
  const lodMinClamp = finiteField(p, 'lodMinClamp');
  const lodMaxClamp = finiteField(p, 'lodMaxClamp');
  const maxAnisotropy = finiteField(p, 'maxAnisotropy');
  const allLinear = magFilter === 'linear' && minFilter === 'linear' && mipmapFilter === 'linear';
  if (!validSamplerLodAndAniso(lodMinClamp, lodMaxClamp, maxAnisotropy, allLinear))
    return undefined;
  return definedProps({
    kind: 'sampler' as const,
    magFilter: magFilter as T.SamplerAsset['magFilter'],
    minFilter: minFilter as T.SamplerAsset['minFilter'],
    mipmapFilter: mipmapFilter as T.SamplerAsset['mipmapFilter'],
    addressModeU: addressModeU as T.SamplerAsset['addressModeU'],
    addressModeV: addressModeV as T.SamplerAsset['addressModeV'],
    addressModeW: addressModeW as T.SamplerAsset['addressModeW'],
    lodMinClamp: lodMinClamp as number | undefined,
    lodMaxClamp: lodMaxClamp as number | undefined,
    compare: compare as T.SamplerAsset['compare'],
    maxAnisotropy: maxAnisotropy as number | undefined,
  });
}

export const samplerContribution: T.AssetDecoderContribution<T.SamplerAsset, 'sampler'> = {
  kind: { kind: 'sampler' } as T.AssetKind<T.SamplerAsset, 'sampler'>,
  consumer: 'Render DeviceScope',
  decoder: {
    prepare: (inp) => {
      const v = isRec(inp) && inp.kind === 'sampler' ? samplerDescriptor(inp) : undefined;
      return v
        ? T.ok(v)
        : T.err(
            new T.AssetError({
              code: 'asset-invalid-value',
              expected: 'valid sampler descriptor',
              hint: 'use linear filters with anisotropy in [1, 16]',
            }),
          );
    },
    decode: async ({ envelope }) => {
      const v =
        isRec(envelope.payload) && envelope.payload.kind === 'sampler'
          ? samplerDescriptor(envelope.payload)
          : undefined;
      return v
        ? T.ok(v)
        : invalid(envelope.guid, 'a valid sampler descriptor', 'sampler owner validation failed');
    },
  },
};

const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
function validPipelineCfg(v: unknown): v is Record<string, unknown> {
  if (!isRec(v) || (v.passCount !== undefined && !posInt(v.passCount))) return false;
  if (
    v.clusterGrid !== undefined &&
    (!isRec(v.clusterGrid) ||
      !['x', 'y', 'z'].every(
        (a) =>
          posInt(v.clusterGrid && (v.clusterGrid as Record<string, unknown>)[a]) &&
          ((v.clusterGrid as Record<string, number>)[a] ?? 99) <= 64,
      ))
  )
    return false;
  if (v.ambientOcclusion !== undefined) {
    if (!isRec(v.ambientOcclusion) || typeof v.ambientOcclusion.enabled !== 'boolean') return false;
    const ao = v.ambientOcclusion as unknown as NonNullable<
      NonNullable<T.RenderPipelineAsset['config']>['ambientOcclusion']
    >;
    if (!hasStandardAoKeys(ao) || !resolveSsaoParameters(ao).ok) return false;
  }
  if (
    (v.outputDither !== undefined && typeof v.outputDither !== 'boolean') ||
    (v.gpuOcclusion !== undefined && typeof v.gpuOcclusion !== 'boolean')
  )
    return false;
  if (v.outputContract !== undefined && !isStandardOutputContract(v.outputContract)) return false;
  return (
    v.postEffects === undefined ||
    (Array.isArray(v.postEffects) &&
      v.postEffects.every((e) => typeof e === 'string' && e.length > 0))
  );
}

function pipelineDesc(v: Record<string, unknown>): T.RenderPipelineAsset | undefined {
  if (v.kind !== 'render-pipeline' || v.pipelineId !== 'forgeax::standard') return undefined;
  if (v.renderPath !== undefined && v.renderPath !== 'forward' && v.renderPath !== 'deferred')
    return undefined;
  if (v.config !== undefined && !isRec(v.config)) return undefined;
  const cfg = v.config ?? {};
  if (Object.hasOwn(cfg, 'ssao') || !validPipelineCfg(cfg)) return undefined;
  return {
    kind: 'render-pipeline',
    pipelineId: 'forgeax::standard',
    ...(v.renderPath !== undefined ? { renderPath: v.renderPath } : {}),
    config: {
      outputContract: 'standard-output-v1',
      ...(cfg as NonNullable<T.RenderPipelineAsset['config']>),
    },
  };
}

function savedPipelineDesc(v: Record<string, unknown>) {
  if (!isRec(v.config)) return pipelineDesc(v);
  const { ssao: legacyAo, ...cfg } = v.config;
  let ao = cfg.ambientOcclusion;
  if (legacyAo !== undefined) {
    if (ao !== undefined || !isRec(legacyAo) || Object.hasOwn(legacyAo, 'method')) return undefined;
    const { algorithm, ...rest } = legacyAo;
    ao = migrateSavedAmbientOcclusion({ ...rest, method: algorithm ?? 'gtao' }, true);
  }
  ao = migrateSavedAmbientOcclusion(ao);
  return pipelineDesc({
    ...v,
    config: { ...cfg, ...(ao !== undefined ? { ambientOcclusion: ao } : {}) },
  });
}

export const renderPipelineContribution: T.AssetDecoderContribution<
  T.RenderPipelineAsset,
  'render-pipeline'
> = {
  kind: { kind: 'render-pipeline' } as T.AssetKind<T.RenderPipelineAsset, 'render-pipeline'>,
  consumer: 'Render Pipeline',
  decoder: {
    prepare: (inp) => {
      const v = isRec(inp) ? pipelineDesc(inp) : undefined;
      return v
        ? T.ok(v)
        : T.err(
            new T.AssetError({
              code: 'asset-invalid-value',
              expected: 'valid render-pipeline descriptor',
              hint: 'supply forgeax::standard pipeline id and valid config',
            }),
          );
    },
    async decode({ envelope, artifacts }) {
      let payload: unknown = envelope.payload;
      const desc = envelope.artifacts.body ?? Object.values(envelope.artifacts)[0];
      if (desc) {
        const b = await artifacts.read(desc);
        if (!b.ok) return b;
        try {
          payload = JSON.parse(new TextDecoder().decode(b.value));
        } catch {
          return invalid(envelope.guid, 'valid JSON', 'invalid JSON');
        }
      }
      const v = isRec(payload) ? savedPipelineDesc(payload) : undefined;
      return v
        ? T.ok(v)
        : invalid(
            envelope.guid,
            'complete render-pipeline descriptor',
            'render-pipeline validation failed',
          );
    },
  },
};
