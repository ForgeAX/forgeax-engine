import { defineAssetKind } from '@forgeax/engine-assets-runtime';
import type {
  NativeCookArtifact,
  NativeCookDraft,
  NativeCooker,
} from '@forgeax/engine-pack/native-cooker';
import {
  type AssetDecoderContribution,
  type AssetDecoderInput,
  AssetError,
  type AssetHandle,
  type AssetLoadError,
  type AssetPreparationContext,
  type BindGroupLayoutDescriptor,
  err,
  ok,
  type Result,
} from '@forgeax/engine-types';
import type { CloudMaterialAsset, CloudMaterialInstanceAsset, CloudParameter } from '../contracts';
import { cloudIdentity, digestCloudBytes } from './identity';
import {
  type CloudAuthoringError,
  type CloudAuthoringLocation,
  cloudAuthoringError,
  cloudGuid,
  cloudRecord,
  resolveCloudMaterial,
  resolveCloudParameters,
  type VolumeTextureDescriptor,
  validateCloudMaterial,
  volumeSettings,
} from './material';
import { cloudMediumModule, volumeInterfaceWgsl, volumeTextureNames } from './renderer-program';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const MATERIAL = 'cloud-material';
const INSTANCE = 'cloud-material-instance';

export const cloudMaterialKind = defineAssetKind<CloudMaterialAsset, typeof MATERIAL>(MATERIAL);
export const cloudMaterialInstanceKind = defineAssetKind<
  CloudMaterialInstanceAsset,
  typeof INSTANCE
>(INSTANCE);

export interface CloudCookOptions {
  readonly loadSource: (
    packSourcePath: string,
    siblingWgsl: string,
  ) => Promise<{
    readonly source: string;
    readonly path: string;
  }>;
  /**
   * Optional pre-cook digest of external WGSL files reachable by `loadSource`.
   * When provided, `cloud-material` opts into Pack-level DDC reuse.
   */
  readonly sourceIdentity?: () => string | Promise<string>;
  readonly compilerIdentity: () => Promise<string>;
  readonly compile: (
    source: string,
    id: string,
    defines: Readonly<Record<string, boolean>>,
  ) => Promise<
    Result<
      { readonly wgsl: string; readonly bindings: readonly BindGroupLayoutDescriptor[] },
      unknown
    >
  >;
}

interface CookInput {
  readonly guid: string;
  readonly source: unknown;
  readonly sourcePath: string;
}

function cookError(error: CloudAuthoringError): never {
  throw new Error(JSON.stringify(error));
}

function failCook(
  code: Parameters<typeof cloudAuthoringError>[0],
  location: CloudAuthoringLocation,
  field: string,
  reason: string,
): never {
  cookError(cloudAuthoringError(code, location, field, reason));
}

function textureParameterRefs(parameters: Readonly<Record<string, CloudParameter>>): string[] {
  return [
    ...new Set(Object.values(parameters).flatMap((p) => (p.kind === 'texture' ? [p.default] : []))),
  ].sort();
}

function readInput(input: unknown): CookInput {
  if (!cloudRecord(input) || !cloudGuid(input.guid) || typeof input.sourcePath !== 'string') {
    failCook(
      'cloud-material-invalid',
      {
        guid: cloudRecord(input) ? String(input.guid ?? '') : '',
        source: cloudRecord(input) ? String(input.sourcePath ?? '') : '',
      },
      'guid',
      'expected a producer-owned GUID and Pack source path',
    );
  }
  return { guid: input.guid, source: input.source, sourcePath: input.sourcePath };
}

function variantsOf(
  parameters: Readonly<Record<string, CloudParameter>>,
): Readonly<Record<string, boolean>>[] {
  const keys = Object.keys(parameters)
    .sort()
    .filter((key) => parameters[key]?.kind === 'static');
  return keys.reduce<Record<string, boolean>[]>(
    (rows, key) =>
      rows.flatMap((row) => [
        { ...row, [key]: false },
        { ...row, [key]: true },
      ]),
    [{}],
  );
}

/** A linkable module has no stage visibility until a pass links it. */
function validCloudBindings(
  parameters: CloudMaterialAsset['parameters'],
  groups: readonly BindGroupLayoutDescriptor[],
): boolean {
  const entries = groups[0]?.entries;
  if (groups.length !== 1 || !Array.isArray(entries)) return false;
  const textures = volumeTextureNames(parameters);
  const count = textures.length;
  const entry = (binding: number) => entries.find((item) => item?.binding === binding);
  if (entry(32)?.buffer?.type !== 'uniform' || entries.length !== 1 + count + Number(count > 0))
    return false;
  if (count && !entry(33 + count)?.sampler) return false;
  return textures.every((name, i) => {
    const parameter = parameters[name];
    return (
      parameter?.kind === 'texture' && entry(33 + i)?.texture?.viewDimension === parameter.dimension
    );
  });
}

async function cookMaterial(
  input: CookInput,
  options: CloudCookOptions,
): Promise<NativeCookDraft<CloudMaterialAsset>> {
  const location = { guid: input.guid, source: input.sourcePath };
  const checked = validateCloudMaterial(input.source, location);
  if (!checked.ok) cookError(checked.error);
  const { source, parameters } = checked.value;
  const settings = volumeSettings(checked.value.settings);
  const loaded = await options
    .loadSource(input.sourcePath, source)
    .catch((cause: unknown) =>
      failCook('cloud-program-invalid', location, 'source', String(cause)),
    );
  const compilerIdentity = await options.compilerIdentity();
  const variants: CloudMaterialAsset['variants'][number][] = [];
  const artifacts: Record<string, NativeCookArtifact> = {};
  for (const staticValues of variantsOf(parameters)) {
    let module: string;
    try {
      module = cloudMediumModule(loaded.source, parameters, settings, staticValues);
    } catch (cause) {
      failCook('cloud-program-invalid', location, 'source', String(cause));
    }
    const compiled = await options.compile(module, source, staticValues);
    if (!compiled.ok) {
      const cause = compiled.error;
      failCook(
        'cloud-program-invalid',
        location,
        'source',
        cause instanceof Error ? cause.message : JSON.stringify(cause),
      );
    }
    const { bindings, wgsl } = compiled.value;
    if (!validCloudBindings(parameters, bindings))
      failCook(
        'cloud-program-invalid',
        location,
        'bindings',
        'the reflected resources differ from the volume material interface',
      );
    const artifact = `volume-${variants.length}.wgsl`;
    const bytes = textEncoder.encode(wgsl);
    artifacts[artifact] = { mediaType: 'text/wgsl', bytes };
    const programDigest = digestCloudBytes(bytes);
    const descriptor = { compilerIdentity, staticValues, artifact, programDigest, bindings };
    variants.push({ ...descriptor, programIdentity: cloudIdentity(descriptor) });
  }
  const draft = {
    kind: MATERIAL,
    version: 3,
    parameters,
    parameterIdentity: cloudIdentity(parameters),
    settings,
    variants,
  } as const;
  const cookIdentity = cloudIdentity(draft);
  return {
    guid: input.guid,
    payload: { ...draft, cookIdentity },
    artifacts,
    refs: textureParameterRefs(parameters),
    inputFingerprint: cookIdentity,
    sourceDependencies: [loaded.path],
  };
}

function cookInstance(input: CookInput): NativeCookDraft<CloudMaterialInstanceAsset> {
  const location = { guid: input.guid, source: input.sourcePath };
  const source = input.source;
  if (!cloudRecord(source) || source.version !== 2 || !cloudGuid(source.material))
    failCook(
      'cloud-material-invalid',
      location,
      'material',
      'expected a v2 instance with a material GUID',
    );
  const shape = validateCloudMaterial(
    {
      version: 2,
      source: 'interface.wgsl',
      parameters: source.parameters,
    },
    location,
  );
  if (!shape.ok) cookError(shape.error);
  const checked = resolveCloudParameters(shape.value.parameters, source.overrides, location);
  if (!checked.ok) cookError(checked.error);
  const overrides = Object.fromEntries(
    Object.entries(checked.value).filter(([name]) =>
      Object.hasOwn(source.overrides as object, name),
    ),
  );
  const refs = [
    ...new Set([
      source.material,
      ...Object.entries(overrides).flatMap(([name, value]) =>
        shape.value.parameters[name]?.kind === 'texture' ? [String(value)] : [],
      ),
    ]),
  ].sort();
  const payload: CloudMaterialInstanceAsset = {
    kind: INSTANCE,
    version: 2,
    material: source.material,
    overrides,
    parameterIdentity: cloudIdentity(shape.value.parameters),
  };
  return {
    guid: input.guid,
    payload,
    refs,
    artifacts: {},
    inputFingerprint: cloudIdentity(payload),
  };
}

const CLOUD_MATERIAL_INSTANCE_CACHE_IDENTITY = cloudIdentity({
  cooker: INSTANCE,
  version: 2,
});

function createCloudMaterialCacheIdentity(
  options: CloudCookOptions,
): (() => Promise<string>) | undefined {
  const sourceIdentity = options.sourceIdentity;
  if (sourceIdentity === undefined) return undefined;
  // Pack publication snapshots the identity once per build. A live cooker spans
  // many builds, including edits where the Pack stays unchanged and only WGSL moves.
  return async () => {
    const [compiler, source] = await Promise.all([options.compilerIdentity(), sourceIdentity()]);
    return cloudIdentity({
      cooker: MATERIAL,
      version: 3,
      compiler,
      source,
      abi: volumeInterfaceWgsl,
      defaults: volumeSettings(undefined),
    });
  };
}

/** Register both producers with the ordinary Pack NativeCooker host. */
export function createCloudCookers(
  options: CloudCookOptions,
): readonly [NativeCooker<CloudMaterialAsset>, NativeCooker<CloudMaterialInstanceAsset>] {
  const materialCacheIdentity = createCloudMaterialCacheIdentity(options);
  return [
    {
      key: MATERIAL,
      ...(materialCacheIdentity === undefined ? {} : { cacheIdentity: materialCacheIdentity }),
      cook: (input) => cookMaterial(readInput(input), options),
    },
    {
      key: INSTANCE,
      cacheIdentity: () => CLOUD_MATERIAL_INSTANCE_CACHE_IDENTITY,
      cook: (input) => cookInstance(readInput(input)),
    },
  ];
}

function decoderError(
  location: CloudAuthoringLocation,
  kind: string,
  field: string,
  reason: string,
): AssetLoadError {
  const cause = cloudAuthoringError('cloud-dependency-invalid', location, field, reason);
  return {
    code: 'asset-decode-failed',
    expected: 'a complete, verified cloud material Cook product',
    hint: 'repair the identified Pack source and cold-cook the same GUID',
    detail: {
      guid: location.guid,
      kind,
      cause: { ...cause, expected: reason, hint: 'cold-cook this source' },
    },
  };
}

function prepareCloudClosure(
  material: CloudMaterialAsset,
  instance: CloudMaterialInstanceAsset | undefined,
  context: AssetPreparationContext,
): Result<void, AssetError> {
  const location = { guid: instance?.material ?? material.cookIdentity, source: 'cooked Pack' };
  const invalid = (error: CloudAuthoringError) =>
    err(
      new AssetError({
        code: 'asset-invalid-value',
        expected: `${error.detail.field}: ${error.detail.reason}`,
        hint: 'repair and cold-cook the cloud Pack dependency closure',
      }),
    );
  const values = resolveCloudParameters(material.parameters, instance?.overrides ?? {}, location);
  if (!values.ok) return invalid(values.error);
  const textures = new Map<string, VolumeTextureDescriptor>();
  for (const [name, parameter] of Object.entries(material.parameters)) {
    if (parameter.kind !== 'texture') continue;
    const guid = String(values.value[name]);
    if (textures.has(guid)) continue;
    const textureRef = context.reference(guid, 'texture');
    const handle = textureRef.ok ? textureRef : context.reference(guid, 'gpu-texture');
    if (!handle.ok) return handle;
    const loaded = context.textureDescriptor(handle.value);
    if (!loaded.ok) return loaded;
    textures.set(guid, loaded.value);
  }
  const resolved = resolveCloudMaterial(material, instance, location, textures);
  return resolved.ok ? ok(undefined) : invalid(resolved.error);
}

function isCookedVolumeDescriptor(payload: unknown): payload is CloudMaterialAsset {
  return (
    cloudRecord(payload) &&
    payload.kind === MATERIAL &&
    payload.version === 3 &&
    Array.isArray(payload.variants) &&
    cloudRecord(payload.settings) &&
    payload.rendererPrograms === undefined
  );
}

function validCookedVariant(
  variant: CloudMaterialAsset['variants'][number],
  index: number,
  parameters: CloudMaterialAsset['parameters'],
  selection: Readonly<Record<string, boolean>> | undefined,
): boolean {
  return (
    cloudRecord(variant) &&
    variant.artifact === `volume-${index}.wgsl` &&
    Array.isArray(variant.bindings) &&
    validCloudBindings(parameters, variant.bindings) &&
    cloudIdentity(variant.staticValues) === cloudIdentity(selection)
  );
}

async function decodeCloudMaterial({
  envelope,
  artifacts,
  signal,
}: AssetDecoderInput<CloudMaterialAsset>): Promise<Result<CloudMaterialAsset, AssetLoadError>> {
  const location = { guid: envelope.guid, source: envelope.name ?? 'cooked Pack' };
  const payload = envelope.payload;
  const fail = (field: string, reason: string) =>
    err(decoderError(location, MATERIAL, field, reason));
  if (!isCookedVolumeDescriptor(payload))
    return fail('version', 'expected a cooked v3 volume material');
  const checked = validateCloudMaterial(
    {
      version: 2,
      source: 'cooked.wgsl',
      parameters: payload.parameters,
      settings: payload.settings,
    },
    location,
  );
  if (!checked.ok) return fail(checked.error.detail.field, checked.error.detail.reason);
  if (cloudIdentity(volumeSettings(payload.settings)) !== cloudIdentity(payload.settings))
    return fail('settings', 'incomplete volume settings');
  const { cookIdentity, ...facts } = payload;
  if (
    cookIdentity !== cloudIdentity(facts) ||
    payload.parameterIdentity !== cloudIdentity(payload.parameters)
  )
    return fail('cookIdentity', 'the Cook descriptor digest differs');
  const refs = textureParameterRefs(payload.parameters);
  if (JSON.stringify(refs) !== JSON.stringify([...envelope.refs].sort()))
    return fail('refs', 'texture GUID dependencies differ from the declared interface');
  const selections = variantsOf(payload.parameters);
  if (selections.length !== payload.variants.length)
    return fail('variants', 'the Cook variants are incomplete');
  const rendererPrograms: Record<string, string> = {};
  for (const [index, variant] of payload.variants.entries()) {
    if (signal.aborted) return fail('variants', 'cloud material load was cancelled');
    if (!validCookedVariant(variant, index, payload.parameters, selections[index]))
      return fail(`variants.${index}`, 'invalid static permutation or binding layout');
    const { programIdentity, ...descriptor } = variant;
    if (programIdentity !== cloudIdentity(descriptor))
      return fail(variant.artifact, 'program identity differs');
    const artifact = envelope.artifacts[variant.artifact];
    if (artifact?.mediaType !== 'text/wgsl') return fail(variant.artifact, 'missing volume WGSL');
    const read = await artifacts.read(artifact);
    if (!read.ok) return read;
    if (read.value.length === 0 || digestCloudBytes(read.value) !== variant.programDigest)
      return fail(variant.artifact, 'invalid volume shader bytes or digest');
    try {
      rendererPrograms[programIdentity] = textDecoder.decode(read.value);
    } catch {
      return fail(variant.artifact, 'invalid UTF-8 in volume shader');
    }
  }
  return ok({ ...payload, rendererPrograms });
}

// Direct registry creation and Worker adoption do not run the Pack decoder again.
// Verify the admitted revision once before publishing its program to any view.
function verifiedVolumePrograms(payload: CloudMaterialAsset): boolean {
  if (
    !cloudRecord(payload) ||
    payload.kind !== MATERIAL ||
    payload.version !== 3 ||
    !cloudRecord(payload.rendererPrograms) ||
    !cloudRecord(payload.parameters) ||
    !Array.isArray(payload.variants) ||
    payload.variants.length === 0
  )
    return false;
  const { rendererPrograms, cookIdentity, ...facts } = payload;
  if (
    cloudIdentity(facts) !== cookIdentity ||
    cloudIdentity(payload.parameters) !== payload.parameterIdentity ||
    Object.keys(rendererPrograms).length !== payload.variants.length
  )
    return false;
  return payload.variants.every((variant) => {
    if (!cloudRecord(variant) || typeof variant.programIdentity !== 'string') return false;
    const source = rendererPrograms[variant.programIdentity];
    return (
      typeof source === 'string' &&
      source.length > 0 &&
      digestCloudBytes(textEncoder.encode(source)) === variant.programDigest
    );
  });
}

function rejectedVolumeAsset(expected: string) {
  return err(
    new AssetError({
      code: 'asset-invalid-value',
      expected,
      hint: 'use a decoded volume material or update the overrides of its live instance',
    }),
  );
}

export const cloudMaterialDecoder: AssetDecoderContribution<CloudMaterialAsset, typeof MATERIAL> = {
  kind: cloudMaterialKind,
  consumer: 'CloudMaterial',
  decoder: {
    prepare(payload, context) {
      if (!verifiedVolumePrograms(payload))
        return rejectedVolumeAsset('the complete program bytes for the cooked volume revision');
      const closure = prepareCloudClosure(payload, undefined, context);
      return closure.ok ? ok(payload) : closure;
    },
    decode: decodeCloudMaterial,
  },
};

export const cloudMaterialInstanceDecoder: AssetDecoderContribution<
  CloudMaterialInstanceAsset,
  typeof INSTANCE
> = {
  kind: cloudMaterialInstanceKind,
  consumer: 'CloudMaterialInstance',
  decoder: {
    prepare(payload, context) {
      if (
        !cloudRecord(payload) ||
        payload.kind !== INSTANCE ||
        payload.version !== 2 ||
        !cloudGuid(payload.material) ||
        !cloudRecord(payload.overrides)
      )
        return rejectedVolumeAsset('a volume instance with a material GUID and overrides');
      const handle = context.reference(payload.material, MATERIAL);
      if (!handle.ok) return handle;
      const material = context.read(
        handle.value as AssetHandle<typeof MATERIAL, CloudMaterialAsset>,
      );
      if (!material.ok) return material;
      const closure = prepareCloudClosure(material.value, payload, context);
      return closure.ok ? ok(payload) : closure;
    },
    async decode({ envelope }) {
      const { payload } = envelope;
      if (
        !cloudRecord(payload) ||
        payload.kind !== INSTANCE ||
        payload.version !== 2 ||
        !cloudGuid(payload.material) ||
        !envelope.refs.includes(payload.material) ||
        !cloudRecord(payload.overrides) ||
        !/^sha256:[0-9a-f]{64}$/.test(payload.parameterIdentity)
      ) {
        return err(
          decoderError(
            { guid: envelope.guid, source: envelope.name ?? 'cooked Pack' },
            INSTANCE,
            'material',
            'invalid instance payload or material closure',
          ),
        );
      }
      return ok(payload);
    },
  },
};
