import { AssetGuid } from '@forgeax/engine-pack/guid';
import { validatePluginAsset } from '@forgeax/engine-pack/runtime';
import { terrainDerivedLayoutValid, validateTerrain } from '@forgeax/engine-terrain';
import {
  type Asset,
  type AssetDecoder,
  type AssetDecoderContribution,
  AssetError,
  type AssetKind,
  type AssetLoadError,
  err,
  type GpuTextureAsset,
  IES_PROFILE_BYTE_LENGTH,
  type IesProfileAsset,
  ok,
  type PluginAsset,
  type Result,
  type SubsurfaceProfileAsset,
  subsurfaceProfileShape,
  type TerrainAsset,
  type TextureGeneratorAsset,
  validateTextureGenerator,
} from '@forgeax/engine-types';

const packageInvalid = (
  guid: string,
  expected: string,
  hint: string,
  reason: string,
): Result<never, AssetLoadError> =>
  err({ code: 'asset-package-invalid', expected, hint, detail: { guid, reason } });

const invalidValue = (expected: string, hint: string): Result<never, AssetError> =>
  err(new AssetError({ code: 'asset-invalid-value', expected, hint }));

const gpuInvalid = (expected: string) =>
  invalidValue(expected, 'publish a GPU texture reference to a declared texture-generator output');

function gpuSource(value: GpuTextureAsset): Result<GpuTextureAsset['source'], AssetError> {
  if (
    value === null ||
    typeof value !== 'object' ||
    value.kind !== 'gpu-texture' ||
    'data' in value ||
    'encoding' in value
  )
    return gpuInvalid('a GPU texture without CPU pixel content');
  const source = value.source;
  if (
    source === null ||
    typeof source !== 'object' ||
    source.kind !== 'generated' ||
    typeof source.generator !== 'string' ||
    typeof source.output !== 'string'
  )
    return gpuInvalid('a named GPU generator output reference');
  return ok(source);
}

/** Project one independent GPU asset from its generator's sole descriptor authority. */
export function prepareGpuTextureAsset(
  value: GpuTextureAsset,
  source: (guid: string) => Asset | undefined,
): Result<GpuTextureAsset, AssetError> {
  const reference = gpuSource(value);
  if (!reference.ok) return reference;
  const generator = source(reference.value.generator);
  if (generator?.kind !== 'texture-generator')
    return gpuInvalid('a loaded texture-generator dependency');
  const valid = validateTextureGenerator(generator);
  if (!valid.ok) return valid;
  const descriptor = generator.outputs[reference.value.output];
  if (descriptor === undefined) return gpuInvalid('a declared generator output');
  return ok({ kind: 'gpu-texture', source: reference.value, ...descriptor });
}

export const gpuTextureContribution: AssetDecoderContribution<GpuTextureAsset, 'gpu-texture'> = {
  kind: { kind: 'gpu-texture' } as AssetKind<GpuTextureAsset, 'gpu-texture'>,
  consumer: 'Renderer GPU texture residency',
  decoder: {
    async decode({ envelope }) {
      const source = gpuSource(envelope.payload);
      return !source.ok || !envelope.refs.includes(source.value.generator)
        ? packageInvalid(
            envelope.guid,
            'a GPU texture and its generator dependency',
            'recook the GPU texture reference',
            'invalid GPU source',
          )
        : ok(envelope.payload);
    },
    prepare(value, context) {
      const source = gpuSource(value);
      if (!source.ok) return source;
      const handle = context.reference(source.value.generator, 'texture-generator');
      if (!handle.ok) return handle;
      const generator = context.read<'texture-generator', TextureGeneratorAsset>(handle.value);
      return generator.ok ? prepareGpuTextureAsset(value, () => generator.value) : generator;
    },
  },
};

function isFiniteFloat16(bytes: Uint8Array): boolean {
  for (let offset = 0; offset < bytes.byteLength; offset += 2) {
    const bits = (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
    if (((bits >>> 10) & 0x1f) === 0x1f) return false;
  }
  return true;
}

export function prepareRuntimeIesProfile(value: IesProfileAsset) {
  return value.data instanceof Uint8Array &&
    value.data.byteLength === IES_PROFILE_BYTE_LENGTH &&
    isFiniteFloat16(value.data)
    ? ok(value)
    : invalidValue(
        'a complete finite float16 IES profile',
        'replace the complete prepared photometric profile',
      );
}

function readIesPayload(payload: Record<string, unknown>): IesProfileAsset | undefined {
  if (payload.kind !== 'ies-profile') return undefined;
  const data = payload.data;
  const bytes =
    data instanceof Uint8Array
      ? data
      : Array.isArray(data) && data.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)
        ? Uint8Array.from(data)
        : undefined;
  if (bytes === undefined || bytes.byteLength !== IES_PROFILE_BYTE_LENGTH) return undefined;
  return isFiniteFloat16(bytes) ? { kind: 'ies-profile', data: bytes } : undefined;
}

export const iesProfileContribution: AssetDecoderContribution<IesProfileAsset, 'ies-profile'> = {
  kind: { kind: 'ies-profile' } as AssetKind<IesProfileAsset, 'ies-profile'>,
  consumer: 'Render lighting',
  decoder: {
    async decode({ envelope }) {
      const value = readIesPayload(envelope.payload as unknown as Record<string, unknown>);
      return value === undefined
        ? packageInvalid(
            envelope.guid,
            'finite IES profile data',
            'recook the IES profile',
            'invalid IES profile',
          )
        : ok(value);
    },
  },
};

export const pluginAssetDecoder: AssetDecoder<PluginAsset> = {
  references: 'deferred',
  prepare(input) {
    const parsed = validatePluginAsset(input);
    return parsed.ok ? ok(parsed.value) : invalidValue(parsed.error.expected, parsed.error.hint);
  },
  async decode({ envelope }) {
    const parsed = validatePluginAsset(envelope.payload);
    return parsed.ok
      ? ok(parsed.value)
      : err({
          code: 'asset-decode-failed',
          expected: parsed.error.expected,
          hint: parsed.error.hint,
          detail: { guid: envelope.guid, kind: 'plugin' },
        });
  },
};

export const subsurfaceProfileContribution: AssetDecoderContribution<
  SubsurfaceProfileAsset,
  'subsurface-profile'
> = {
  kind: { kind: 'subsurface-profile' } as AssetKind<SubsurfaceProfileAsset, 'subsurface-profile'>,
  consumer: 'Surface materials',
  decoder: {
    async decode({ envelope }) {
      const profile = envelope.payload as unknown as SubsurfaceProfileAsset;
      return profile?.kind === 'subsurface-profile' && subsurfaceProfileShape(profile)
        ? ok(profile)
        : packageInvalid(
            envelope.guid,
            'a finite RGB tissue profile',
            'recook the profile in millimetres',
            'invalid subsurface profile',
          );
    },
  },
};

function readTerrain(
  payload: Record<string, unknown>,
  refs?: readonly string[],
): TerrainAsset | undefined {
  const floats = (value: unknown) =>
    value instanceof Float32Array
      ? value
      : Array.isArray(value) && value.every((v) => typeof v === 'number' && Number.isFinite(v))
        ? Float32Array.from(value)
        : undefined;
  const heights = floats(payload.heights),
    weights = floats(payload.weights);
  if (!heights || !weights || payload.kind !== 'terrain') return undefined;
  const terrain = { ...payload, heights, weights } as unknown as TerrainAsset;
  if (!validateTerrain(terrain).ok || !terrainDerivedLayoutValid(terrain)) return undefined;
  const dependencies = [
    ...terrain.grids,
    ...(terrain.weightDetail === undefined ? [] : [terrain.weightDetail.texture]),
    ...terrain.layers.flatMap((l) =>
      l.blend === 'height' ? [l.material, l.height] : [l.material],
    ),
    ...terrain.sections.flatMap((s) => [s.heightTexture, s.weightTexture, s.material]),
  ];
  return dependencies.some(
    (guid) =>
      typeof guid !== 'string' ||
      !AssetGuid.parse(guid).ok ||
      (refs !== undefined && !refs.includes(guid)),
  )
    ? undefined
    : terrain;
}

export const terrainContribution: AssetDecoderContribution<TerrainAsset, 'terrain'> = {
  kind: { kind: 'terrain' } as AssetKind<TerrainAsset, 'terrain'>,
  consumer: 'Terrain',
  decoder: {
    async decode({ envelope, artifacts }) {
      let payload = envelope.payload;
      const body = envelope.artifacts.body;
      if (body !== undefined) {
        const bytes = await artifacts.read(body);
        if (!bytes.ok) return bytes;
        try {
          payload = JSON.parse(new TextDecoder().decode(bytes.value));
        } catch {
          return packageInvalid(
            envelope.guid,
            'terrain JSON',
            'recook the terrain body',
            'invalid terrain body',
          );
        }
      }
      const value = readTerrain(payload as unknown as Record<string, unknown>, envelope.refs);
      return value === undefined
        ? packageInvalid(
            envelope.guid,
            'complete terrain data and declared references',
            'recook the terrain closure',
            'invalid terrain',
          )
        : ok(value);
    },
  },
};

export const textureGeneratorContribution: AssetDecoderContribution<
  TextureGeneratorAsset,
  'texture-generator'
> = {
  kind: { kind: 'texture-generator' } as AssetKind<TextureGeneratorAsset, 'texture-generator'>,
  consumer: 'Renderer GPU texture generation',
  decoder: {
    async decode({ envelope, artifacts }) {
      let value = envelope.payload;
      if (value.programs === undefined) {
        const artifact = envelope.artifacts.programs;
        if (artifact === undefined)
          return packageInvalid(
            envelope.guid,
            'prepared GPU generator program artifact',
            'recook the generator shader closure',
            'missing programs',
          );
        if (
          artifact.assetCodec?.name !== 'forgeax-texture-generator-programs' ||
          artifact.assetCodec.version !== '1'
        )
          return packageInvalid(
            envelope.guid,
            'GPU generator programs codec version 1',
            'rebuild with a compatible generator program producer',
            'unsupported program codec',
          );
        const bytes = await artifacts.read(artifact);
        if (!bytes.ok) return bytes;
        try {
          value = { ...value, programs: JSON.parse(new TextDecoder().decode(bytes.value)) };
        } catch {
          return packageInvalid(
            envelope.guid,
            'valid prepared GPU program JSON',
            'recook the generator shader closure',
            'malformed programs',
          );
        }
      }
      const valid = validateTextureGenerator(value, true);
      return valid.ok
        ? valid
        : packageInvalid(
            envelope.guid,
            valid.error.expected,
            valid.error.hint,
            valid.error.expected,
          );
    },
    prepare(value, context) {
      const valid = validateTextureGenerator(value, true);
      if (!valid.ok) return valid;
      for (const guid of Object.values(value.inputs)) {
        if (!context.reference(guid, 'texture').ok && !context.reference(guid, 'gpu-texture').ok) {
          const sampler = context.reference(guid, 'sampler');
          if (!sampler.ok) return sampler;
        }
      }
      return valid;
    },
  },
};
