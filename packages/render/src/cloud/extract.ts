import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { readRenderArrayView } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  resolveDirectionalDirection,
  writeKernelPoseMatrixAt,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import type { AssetHandle, SampledTextureAsset } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { DirectionalLight } from '../components/index';
import { VolumetricCloudLayer } from './component';
import {
  type CloudLayerError,
  CloudLayerInvalidParameterError,
  CloudLayerOwnerConflictError,
} from './errors';
import { type CloudViewSettings, invalidCloudView } from './tracing/view';

function definedProps<T extends object>(source: T): T {
  const out: Record<string, unknown> = {};
  for (const key in source) if (source[key] !== undefined) out[key] = source[key];
  return out as T;
}
function tryResult<T, E>(run: (u: <V>(result: Result<V, E>) => V) => T): Result<T, E> {
  const sentinel = {};
  let failed: E | undefined;
  try {
    return ok(
      run((r) => {
        if (!r.ok) {
          failed = r.error;
          throw sentinel;
        }
        return r.value;
      }),
    );
  } catch (thrown) {
    if (thrown === sentinel) return err(failed as E);
    throw thrown;
  }
}
function createEnvironmentQuery<D extends Parameters<World['query']>[0]>(desc: D) {
  const cache = new WeakMap<World, ReturnType<World['query']>>();
  return (world: World) => {
    let q = cache.get(world);
    if (!q) {
      q = world.query(desc);
      cache.set(world, q);
    }
    return q;
  };
}

import { worldRenderResources } from '../resource-scope';
import { cloudIdentity } from './authoring/identity';
import { resolveCloudMaterial, verifyCloudTexture } from './authoring/material';
import {
  adaptCloudProgramModule,
  cloudRendererParameterNames,
  encodeCloudRendererParameters,
} from './authoring/renderer-program';
import {
  CLOUD_REFERENCE_TEXTURE_ROLES,
  type CloudMaterialAsset,
  type CloudMaterialInstanceAsset,
  type CloudParameter,
  type CloudParameterValue,
  type CloudVector,
  type MediumSample,
} from './contracts';
import type { CloudLightingEnvironment } from './lighting/environment';
import type { CloudShadowSettings, CookedCloudShadow } from './lighting/shadow';

const extractVolumetricCloudLayerQuery = createEnvironmentQuery({ read: [VolumetricCloudLayer] });
const cloudDirectionalLightQuery = createEnvironmentQuery({ read: [DirectionalLight] });
export interface CloudAdoptionSource {
  readonly requestRevision: number;
  readonly worldIdentity: string;
  readonly entity: EntityHandle;
  readonly materialGuid?: string;
  readonly instanceGuid?: string;
  readonly cookIdentity: string;
  readonly uniformExtinctionPerMeter?: number;
  readonly programValues?: Readonly<Record<string, CloudParameterValue>>;
}
interface ExtractedCookedCloudGeometry extends CloudViewSettings {
  readonly adoption?: CloudAdoptionSource;
  readonly lightEnvironment?: CloudLightingEnvironment;
  readonly shadowMap?: CookedCloudShadow;
  readonly shadowSettings?: CloudShadowSettings;
  readonly lighting?: {
    readonly atmosphereTransmittanceMode?: number;
    readonly enableDistantSkyLightSampling?: boolean;
    readonly phase: readonly [number, number, number];
    readonly multipleScattering: readonly [number, number, number, number];
    readonly shadow: readonly [number, number, number];
  };
  readonly initializationRevision?: number;
  readonly bottomMeters: number;
  readonly thicknessMeters: number;
  readonly entryLimitMeters: number;
  readonly traceLimitMeters: number;
}
export interface ExtractedAnalyticCloudLayer extends ExtractedCookedCloudGeometry {
  readonly status: 'analytic';
  readonly sample: MediumSample;
}
type CloudTextureHandle = AssetHandle<'texture' | 'gpu-texture'>;
function isSampledTextureAsset(
  asset: { readonly kind: string } | undefined,
): asset is SampledTextureAsset {
  return asset !== undefined && (asset.kind === 'texture' || asset.kind === 'gpu-texture');
}
export interface CloudTextureFact {
  readonly role: 'layoutPattern' | 'layoutMask' | 'heightProfile' | 'bodyNoise';
  readonly guid: string;
  readonly handle: CloudTextureHandle;
  readonly revision: number;
  readonly dimension: '2d' | '3d';
}
export interface ExtractedSampledCloudLayer extends ExtractedCookedCloudGeometry {
  readonly status: 'sampled';
  readonly materialGuid: string;
  readonly cookIdentity: string;
  readonly programIdentity: string;
  readonly kernelIdentity: string;
  readonly textures: readonly CloudTextureFact[];
  readonly layoutScaleMeters: number;
  readonly coverageBias: number;
  readonly extinctionPerMeter: number;
  readonly albedo: readonly [number, number, number, number];
  readonly weights: readonly [number, number, number, number, number];
  readonly windOffsetMeters: readonly [number, number, number];
  readonly useDetail: boolean;
  readonly skipEmpty: boolean;
  readonly viewSampleCountScale: number;
  readonly viewBlueNoise?: boolean;
  readonly stopTransmittance: number;
  readonly diagnostic: readonly [number, number, number];
}
export interface CloudProgramTextureFact {
  readonly name: string;
  readonly dimension: '2d' | '3d';
  readonly handle: CloudTextureHandle;
}
export interface ExtractedProgramCloudLayer extends ExtractedCookedCloudGeometry {
  readonly diagnostic: readonly [number, number, number];
  readonly status: 'program';
  readonly materialGuid: string;
  readonly instanceGuid?: string;
  readonly cookIdentity: string;
  readonly programIdentity: string;
  readonly rendererSource: string;
  readonly programTextures?: readonly CloudProgramTextureFact[];
  readonly programSamplerName?: string;
  readonly extinctionOverridePerMeter?: number;
  readonly materialParameters: Float32Array;
  readonly windOffsetMeters: readonly [number, number, number];
  readonly viewSampleCountScale: number;
  readonly viewBlueNoise?: boolean;
  readonly stopTransmittance: number;
}
export type ExtractedCookedCloudLayer =
  | ExtractedAnalyticCloudLayer
  | ExtractedSampledCloudLayer
  | ExtractedProgramCloudLayer;
export type ExtractedCloudLayer = ExtractedCookedCloudLayer;
type ReadCloudField = (name: string) => number | undefined;
type CloudBounds = Pick<
  ExtractedCookedCloudGeometry,
  'bottomMeters' | 'thicknessMeters' | 'entryLimitMeters' | 'traceLimitMeters'
>;
function invalidCloudInput(name: string, value: unknown, expectation: string) {
  return err(new CloudLayerInvalidParameterError(name, value, expectation));
}
function extractCloudBounds(field: ReadCloudField): Result<CloudBounds, CloudLayerError> {
  const bounds: CloudBounds = {
    bottomMeters: field('bottomMeters') as number,
    thicknessMeters: field('thicknessMeters') as number,
    entryLimitMeters: field('entryLimitMeters') as number,
    traceLimitMeters: field('traceLimitMeters') as number,
  };
  for (const [name, value] of Object.entries(bounds)) {
    if (name === 'bottomMeters') {
      if (!Number.isFinite(value) || value < 0)
        return invalidCloudInput(name, value, 'finite and nonnegative');
    } else if (!Number.isFinite(value) || value <= 0)
      return invalidCloudInput(name, value, 'finite and greater than zero');
  }
  return ok(bounds);
}

// View sampling varies independently of cooked material and texture identity.
function readCloudView(
  world: World,
  owner: EntityHandle,
  previous?: CloudViewSettings,
): CloudViewSettings {
  const read = world[worldRead];
  const viewMinSamples = read.getFieldValue(
    owner,
    VolumetricCloudLayer,
    'viewMinSamples',
  ) as number;
  const viewDistanceToMaxSamplesMeters = read.getFieldValue(
    owner,
    VolumetricCloudLayer,
    'viewDistanceToMaxSamplesMeters',
  ) as number;
  const viewTraceDownsample = read.getFieldValue(
    owner,
    VolumetricCloudLayer,
    'viewTraceDownsample',
  ) as number;
  if (
    previous !== undefined &&
    previous.viewMinSamples === viewMinSamples &&
    previous.viewDistanceToMaxSamplesMeters === viewDistanceToMaxSamplesMeters &&
    previous.viewTraceDownsample === viewTraceDownsample
  )
    return previous;
  return { viewMinSamples, viewDistanceToMaxSamplesMeters, viewTraceDownsample };
}

function validateCloudShadowInputs(
  selfShadow: number,
  shadowSamples: number,
  shadowDistanceMeters: number,
  atmosphereTransmittanceMode: number,
): Result<void, CloudLayerError> {
  if (!Number.isFinite(selfShadow)) return invalidCloudInput('selfShadow', selfShadow, 'finite');
  if (!Number.isFinite(shadowSamples) || shadowSamples < 1 || shadowSamples > 64)
    return invalidCloudInput('shadowSamples', shadowSamples, 'finite and within [1, 64]');
  if (!Number.isFinite(shadowDistanceMeters) || shadowDistanceMeters < 0)
    return invalidCloudInput(
      'shadowDistanceMeters',
      shadowDistanceMeters,
      'finite and greater than or equal to zero',
    );
  if (![0, 1].includes(atmosphereTransmittanceMode))
    return invalidCloudInput('atmosphereTransmittanceMode', atmosphereTransmittanceMode, '0 or 1');
  return ok(undefined);
}
function extractCloudLighting(
  field: ReadCloudField,
): Result<NonNullable<ExtractedCookedCloudGeometry['lighting']>, CloudLayerError> {
  const phaseG = field('phaseG') as number;
  const phaseG2 = field('phaseG2') as number;
  const phaseBlend = field('phaseBlend') as number;
  const msContribution = field('msContribution') as number;
  const msOcclusion = field('msOcclusion') as number;
  const msEccentricity = field('msEccentricity') as number;
  const multiScatteringOctaves = field('multiScatteringOctaves') as number;
  const selfShadow = field('selfShadow') as number;
  const shadowSamples = field('shadowSamples') as number;
  const shadowDistanceMeters = field('shadowDistanceMeters') as number;
  const atmosphereTransmittanceMode = field('atmosphereTransmittanceMode') as number;
  if (!Number.isFinite(phaseG) || Math.abs(phaseG) >= 1)
    return invalidCloudInput('phaseG', phaseG, 'finite and strictly within (-1, 1)');
  if (!Number.isFinite(phaseG2) || Math.abs(phaseG2) >= 1)
    return invalidCloudInput('phaseG2', phaseG2, 'finite and strictly within (-1, 1)');
  if (!Number.isFinite(phaseBlend) || phaseBlend < 0 || phaseBlend > 1)
    return invalidCloudInput('phaseBlend', phaseBlend, 'finite and within [0, 1]');
  for (const [name, value] of [
    ['msContribution', msContribution],
    ['msOcclusion', msOcclusion],
    ['msEccentricity', msEccentricity],
  ] as const) {
    if (!Number.isFinite(value) || value < 0 || value > 1)
      return invalidCloudInput(name, value, 'finite and within [0, 1]');
  }
  if (
    !Number.isFinite(multiScatteringOctaves) ||
    multiScatteringOctaves < 0 ||
    multiScatteringOctaves > 2
  )
    return invalidCloudInput(
      'multiScatteringOctaves',
      multiScatteringOctaves,
      'finite and within [0, 2]',
    );
  const shadowCheck = validateCloudShadowInputs(
    selfShadow,
    shadowSamples,
    shadowDistanceMeters,
    atmosphereTransmittanceMode,
  );
  if (!shadowCheck.ok) return shadowCheck;
  return ok({
    phase: [phaseG, phaseG2, phaseBlend],
    multipleScattering: [msContribution, msOcclusion, msEccentricity, multiScatteringOctaves],
    shadow: [selfShadow, shadowSamples, shadowDistanceMeters],
    atmosphereTransmittanceMode,
    enableDistantSkyLightSampling: field('enableDistantSkyLightSampling') !== 0,
  });
}
function validShadowProjection(mapSettings: CloudShadowSettings): boolean {
  const { directionToLight } = mapSettings;
  return (
    directionToLight.every(Number.isFinite) &&
    Math.hypot(...directionToLight) !== 0 &&
    [mapSettings.extentMeters, mapSettings.lightDistanceMeters, mapSettings.depthMeters].every(
      (distance) => Number.isFinite(distance) && (distance as number) > 0,
    ) &&
    Number.isSafeInteger(mapSettings.resolution) &&
    mapSettings.resolution >= 16 &&
    mapSettings.resolution <= 2048 &&
    Number.isSafeInteger(mapSettings.mapSamples) &&
    mapSettings.mapSamples >= 1 &&
    mapSettings.mapSamples <= 256 &&
    Number.isInteger(mapSettings.spatialPasses) &&
    (mapSettings.spatialPasses ?? 1) >= 0 &&
    (mapSettings.spatialPasses ?? 1) <= 4 &&
    [0, 1].includes(mapSettings.mode) &&
    Number.isFinite(mapSettings.biasMeters) &&
    [mapSettings.strength, mapSettings.surfaceStrength, mapSettings.atmosphereStrength].every(
      (value) => Number.isFinite(value) && Number(value) >= 0 && Number(value) <= 1,
    )
  );
}
function readCloudSun(world: World): EntityHandle | undefined {
  const query = cloudDirectionalLightQuery(world);
  if (query.ok) for (const row of query.value) return row.entity;
  return undefined;
}
function resolveCloudSunDirectionToLight(
  world: World,
  sun: EntityHandle,
): [number, number, number] {
  const read = world[worldRead];
  const rawDirection = [0, 1, 2].map(
    (index) => read.getArrayElement(sun, DirectionalLight, 'direction', index) as number,
  );
  const gt = world.get(sun, GlobalTransform);
  const tr = world.get(sun, Transform);
  let sunWorldMat: Float32Array | undefined;
  if (gt.ok || tr.ok) {
    sunWorldMat = new Float32Array(16);
    writeKernelPoseMatrixAt(
      gt.ok ? gt.value : undefined,
      tr.ok ? tr.value : undefined,
      sunWorldMat,
      0,
    );
  }
  const resolvedDir = resolveDirectionalDirection(rawDirection, sunWorldMat);
  return [-resolvedDir[0], -resolvedDir[1], -resolvedDir[2]];
}
function extractCloudShadow(
  world: World,
  field: ReadCloudField,
): Result<CloudShadowSettings, CloudLayerError> {
  const sun = readCloudSun(world);
  if (sun === undefined)
    return invalidCloudInput('sun', sun, 'an authored primary DirectionalLight for cloud lighting');
  const directionToLight = resolveCloudSunDirectionToLight(world, sun);
  const mapSettings = {
    directionToLight,
    lightDistanceMeters: field('shadowLightDistanceMeters') as number,
    depthMeters: field('shadowFarDepthMeters') as number,
    extentMeters: field('shadowExtentMeters') as number,
    resolution: field('shadowResolution') as number,
    mapSamples: field('shadowMapSamples') as number,
    ue5Reference: field('shadowMapUe5Reference') !== 0,
    spatialPasses: (field('shadowMapSpatialPasses') as number | undefined) ?? 1,
    mode: field('shadowMode') as number,
    cast: field('castCloudShadows') !== 0,
    biasMeters: field('shadowDepthBiasMeters') as number,
    strength: field('shadowStrength') as number,
    surfaceStrength: field('surfaceShadowStrength') as number,
    atmosphereStrength: field('atmosphereShadowStrength') as number,
  };
  return validShadowProjection(mapSettings)
    ? ok(mapSettings)
    : invalidCloudInput('shadowMap', mapSettings, 'bounded finite BSM projection settings');
}
function readCloudWind(world: World, owner: EntityHandle) {
  const wind = readRenderArrayView(
    world,
    owner,
    VolumetricCloudLayer,
    'windOffsetMeters',
  ) as Float32Array;
  return [wind[0] ?? NaN, wind[1] ?? NaN, wind[2] ?? NaN] as const;
}
function readCloudTraceScalars(field: ReadCloudField) {
  const viewSampleCountScale = field('viewSampleCountScale') ?? NaN;
  const stopTransmittance = field('stopTransmittance') ?? NaN;
  return {
    viewSampleCountScale,
    stopTransmittance,
    valid:
      Number.isFinite(viewSampleCountScale) &&
      viewSampleCountScale >= 0 &&
      Number.isFinite(stopTransmittance) &&
      stopTransmittance >= 0 &&
      stopTransmittance <= 1,
    viewBlueNoise: field('viewBlueNoise') !== 0,
  };
}
function extractProgramTrace(
  world: World,
  owner: EntityHandle,
  field: ReadCloudField,
  materialGuid: string,
) {
  const windOffsetMeters = readCloudWind(world, owner);
  const { valid, ...scalars } = readCloudTraceScalars(field);
  if (!windOffsetMeters.every(Number.isFinite) || !valid)
    return invalidCloudInput('trace', materialGuid, 'finite trace and wind settings');
  return ok({ windOffsetMeters, ...scalars });
}
function readCloudMaterialInstance(world: World, field: ReadCloudField) {
  const handle = field('materialInstance') as
    | AssetHandle<'cloud-material-instance', CloudMaterialInstanceAsset>
    | undefined;
  const loaded = handle ? world.assets?.read(handle) : undefined;
  if (handle && !loaded?.ok)
    return invalidCloudInput(
      'materialInstance',
      handle,
      'a loaded instance of the selected material',
    );
  return ok({ handle, value: loaded?.ok ? loaded.value : undefined });
}
interface CloudExtractBase {
  readonly world: World;
  readonly owner: EntityHandle;
  readonly material: AssetHandle<'cloud-material', CloudMaterialAsset>;
  readonly cooked: CloudMaterialAsset;
  readonly geometry: ExtractedCookedCloudGeometry;
  readonly requestRevision: number;
  readonly field: ReadCloudField;
  readonly extinction: number;
  readonly recordTexture?: ((dependency: CloudTextureDependency) => void) | undefined;
}
function resolveProgramCloudTextures(
  world: World,
  scope: ReturnType<typeof worldRenderResources>,
  cooked: CloudMaterialAsset,
  instance: CloudMaterialInstanceAsset | undefined,
  record?: (dependency: CloudTextureDependency) => void,
): Result<
  {
    readonly programTextures: readonly CloudProgramTextureFact[];
    readonly textureAssets: ReadonlyMap<string, SampledTextureAsset>;
    readonly allHaveFullMeta: boolean;
  },
  CloudLayerError
> {
  const programTextures: CloudProgramTextureFact[] = [];
  const textureAssets = new Map<string, SampledTextureAsset>();
  let allHaveFullMeta = true;
  for (const [name, parameter] of Object.entries(cooked.parameters)) {
    if (parameter.kind !== 'texture') continue;
    const raw =
      instance?.overrides !== undefined && Object.hasOwn(instance.overrides, name)
        ? instance.overrides[name]
        : parameter.default;
    let texHandle: CloudTextureHandle | undefined;
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
      texHandle = raw as unknown as CloudTextureHandle;
    } else if (typeof raw === 'string') {
      texHandle = scope.handleForGuid(raw) as CloudTextureHandle | undefined;
    }
    if (texHandle === undefined) {
      return invalidCloudInput(name, raw, 'a live texture for the program cloud material');
    }
    const read = world.assets?.read(texHandle);
    const texture = read?.ok ? (read.value as SampledTextureAsset) : undefined;
    if (!isSampledTextureAsset(texture) || texture.shape.viewDimension !== parameter.dimension) {
      return invalidCloudInput(name, raw, `a loaded ${parameter.dimension} texture asset`);
    }
    const hasMeta = parameter.colorSpace !== undefined && parameter.mipLevels !== undefined;
    if (hasMeta) {
      if (!verifyCloudTexture(parameter, texture)) {
        return invalidCloudInput(name, raw, `the exact cooked ${parameter.dimension} texture`);
      }
    } else {
      allHaveFullMeta = false;
    }
    const guid = typeof raw === 'string' ? raw : undefined;
    record?.({ guid, handle: texHandle, revision: scope.assetRevision(texHandle) });
    programTextures.push({ name, dimension: parameter.dimension, handle: texHandle });
    textureAssets.set(String(raw), texture);
  }
  return ok({ programTextures, textureAssets, allHaveFullMeta });
}
function extractProgramCloud(
  base: CloudExtractBase,
  rendererPrograms: Readonly<Record<string, string>>,
): Result<ExtractedProgramCloudLayer, CloudLayerError> {
  const { world, owner, material, cooked, geometry, field, extinction } = base;
  return tryResult((u) => {
    const scope = worldRenderResources(world);
    const publishedGuid = scope.sourceForAsset(material)?.guid;
    const { handle: instanceHandle, value: instance } = u(readCloudMaterialInstance(world, field));
    const hasInstance = instanceHandle !== undefined && Number(instanceHandle) > 0;
    if (hasInstance && publishedGuid === undefined)
      u(
        invalidCloudInput(
          'materialInstance',
          instanceHandle,
          'a loaded instance of the selected material',
        ),
      );
    const materialGuid = publishedGuid ?? `cloud-material:${Number(material)}`;
    const { programTextures, textureAssets, allHaveFullMeta } = u(
      resolveProgramCloudTextures(world, scope, cooked, instance, base.recordTexture),
    );
    const materialForResolve =
      programTextures.length > 0 && !allHaveFullMeta && instance === undefined
        ? {
            ...cooked,
            parameters: Object.fromEntries(
              Object.entries(cooked.parameters).filter(([, p]) => p.kind !== 'texture'),
            ) as Readonly<Record<string, CloudParameter>>,
          }
        : cooked;
    const resolved = resolveCloudMaterial(
      materialForResolve,
      instance,
      { guid: materialGuid, source: 'render extraction' },
      textureAssets,
    );
    if (!resolved.ok || !resolved.value.variant)
      u(invalidCloudInput('material', materialGuid, 'a complete resolved renderer variant'));
    const { values, variant } = (resolved as Extract<typeof resolved, { ok: true }>).value;
    const activeVariant = variant as NonNullable<typeof variant>;
    const rawRendererSource = rendererPrograms[activeVariant.programIdentity];
    if (
      rawRendererSource === undefined ||
      (publishedGuid !== undefined && activeVariant.renderer === undefined)
    )
      u(
        invalidCloudInput(
          'renderer',
          activeVariant.programIdentity,
          'the verified cooked renderer artifact',
        ),
      );
    let adapted: { readonly wgsl: string; readonly samplerName: string | undefined };
    try {
      adapted = adaptCloudProgramModule(
        rawRendererSource as string,
        cooked.parameters,
        activeVariant.staticValues,
        programTextures.map((texture) => texture.name),
      );
    } catch {
      adapted = u(
        invalidCloudInput(
          'renderer',
          activeVariant.programIdentity,
          'a valid cloud program medium module',
        ),
      );
    }
    const trace = u(extractProgramTrace(world, owner, field, materialGuid));
    const instanceGuid = instanceHandle ? scope.sourceForAsset(instanceHandle)?.guid : undefined;
    if (instanceHandle && instanceGuid === undefined)
      u(invalidCloudInput('materialInstance', instanceHandle, 'a captured publication GUID'));
    const parameterNames =
      activeVariant.renderer?.parameterNames ?? cloudRendererParameterNames(cooked.parameters);
    const extraAdoption = definedProps({
      uniformExtinctionPerMeter: cooked.sample?.extinctionPerMeter,
      programValues: {
        ...Object.fromEntries(
          parameterNames.flatMap((name) =>
            values[name] === undefined ? [] : [[name, values[name]] as const],
          ),
        ),
        ...activeVariant.staticValues,
      },
    });
    return definedProps({
      status: 'program' as const,
      diagnostic: [
        field('diagnosticMode') as number,
        field('diagnosticPixelX') as number,
        field('diagnosticPixelY') as number,
      ] as readonly [number, number, number],
      extinctionOverridePerMeter: extinction,
      ...geometry,
      materialGuid,
      instanceGuid,
      cookIdentity: cooked.cookIdentity,
      programIdentity: activeVariant.programIdentity,
      rendererSource: adapted.wgsl,
      ...(programTextures.length > 0 ? { programTextures } : {}),
      ...(adapted.samplerName === undefined ? {} : { programSamplerName: adapted.samplerName }),
      ...cloudAdoptionField(
        base,
        materialGuid,
        instanceGuid,
        extraAdoption as Partial<CloudAdoptionSource>,
      ),
      materialParameters: encodeCloudRendererParameters(cooked.parameters, values),
      ...trace,
    } as unknown as ExtractedProgramCloudLayer);
  });
}
function resolveSampledCloudInstance(
  world: World,
  material: CloudMaterialAsset,
  materialGuid: string,
  field: ReadCloudField,
) {
  return tryResult<
    {
      effectiveInstance: CloudMaterialInstanceAsset;
      instanceHandle:
        | AssetHandle<'cloud-material-instance', CloudMaterialInstanceAsset>
        | undefined;
      overrides: Record<string, CloudParameterValue>;
    },
    CloudLayerError
  >((u) => {
    const { handle: instanceHandle, value: instance } = u(readCloudMaterialInstance(world, field));
    const overrides: Record<string, CloudParameterValue> = { ...(instance?.overrides ?? {}) };
    const detailOverride = field('useDetail');
    if (detailOverride !== 0 && detailOverride !== 1 && detailOverride !== 2)
      u(invalidCloudInput('useDetail', detailOverride, 'a cooked static detail selection'));
    if (detailOverride !== 2) overrides.useDetail = detailOverride === 1;
    const effectiveInstance: CloudMaterialInstanceAsset = {
      ...(instance ?? {
        kind: 'cloud-material-instance',
        version: 1,
        material: materialGuid,
        parameterIdentity: cloudIdentity(material.parameters),
      }),
      overrides,
    };
    return { effectiveInstance, instanceHandle, overrides };
  });
}
function resolveSampledCloudTextures(
  scope: ReturnType<typeof worldRenderResources>,
  material: CloudMaterialAsset,
  materialGuid: string,
  overrides: Readonly<Record<string, CloudParameterValue>>,
  record?: (dependency: CloudTextureDependency) => void,
) {
  const textureValues = new Map<string, SampledTextureAsset>();
  const textureFacts = new Map<string, CloudTextureFact>();
  for (const [name, parameter] of Object.entries(material.parameters)) {
    if (parameter.kind !== 'texture') continue;
    const guid = overrides[name] ?? parameter.default;
    if (typeof guid !== 'string') return invalidCloudInput(name, guid, 'a cooked texture GUID');
    const textureHandle = scope.handleForGuid(guid) as CloudTextureHandle | undefined;
    const revision = textureHandle === undefined ? undefined : scope.assetRevision(textureHandle);
    if (textureHandle === undefined || revision === undefined)
      return invalidCloudInput(name, guid, 'a live texture in the cooked dependency closure');
    const resolved = scope.resolveAsset<SampledTextureAsset>(textureHandle);
    if (
      !resolved.ok ||
      !isSampledTextureAsset(resolved.value) ||
      !verifyCloudTexture(parameter, resolved.value)
    )
      return invalidCloudInput(
        name,
        guid,
        `the exact cooked ${parameter.dimension} texture version`,
      );
    record?.({ guid, handle: textureHandle, revision });
    textureValues.set(guid, resolved.value);
    const role = CLOUD_REFERENCE_TEXTURE_ROLES.find(([role]) => role === name);
    if (role !== undefined) {
      if (parameter.dimension !== role[1])
        return invalidCloudInput(name, parameter, `a cooked ${role[1]} texture parameter`);
      textureFacts.set(name, {
        role: role[0],
        guid,
        handle: textureHandle,
        revision,
        dimension: role[1],
      });
    }
  }
  const textures: CloudTextureFact[] = [];
  for (const [role] of CLOUD_REFERENCE_TEXTURE_ROLES) {
    const texture = textureFacts.get(role);
    if (texture === undefined)
      return invalidCloudInput(role, materialGuid, 'a cooked reference texture parameter');
    textures.push(texture);
  }
  return ok({ textures, textureValues });
}
type SampledDensity = Pick<
  ExtractedSampledCloudLayer,
  'layoutScaleMeters' | 'coverageBias' | 'extinctionPerMeter' | 'albedo' | 'weights' | 'useDetail'
>;
function extractSampledDensity(
  material: CloudMaterialAsset,
  values: Readonly<Record<string, CloudParameterValue>>,
  field: ReadCloudField,
  extinction: number,
  materialGuid: string,
): Result<SampledDensity, CloudLayerError> {
  const scalar = (name: string) => {
    const value = values[name];
    return material.parameters[name]?.kind === 'scalar' && typeof value === 'number' ? value : NaN;
  };
  const useDetail = values.useDetail;
  if (material.parameters.useDetail?.kind !== 'static' || typeof useDetail !== 'boolean')
    return invalidCloudInput('useDetail', useDetail, 'a cooked static detail selection');
  const layoutScaleMeters = scalar('layoutScaleMeters');
  const coverageOverride = field('coverageBias');
  const coverageBias = coverageOverride === -2 ? scalar('coverageBias') : (coverageOverride ?? NaN);
  const extinctionPerMeter = extinction < 0 ? scalar('extinctionPerMeter') : extinction;
  const weight = (name: string) => {
    const override = field(name);
    return override === -1 ? scalar(name) : (override ?? NaN);
  };
  const weights = [
    weight('layoutWeight'),
    weight('maskWeight'),
    weight('profileWeight'),
    weight('bodyWeight'),
    weight('erosionWeight'),
  ] as const;
  const albedoValue = values.albedo;
  const albedo: CloudVector | undefined =
    material.parameters.albedo?.kind === 'vector' && Array.isArray(albedoValue)
      ? (albedoValue as CloudVector)
      : undefined;
  if (
    albedo?.length !== 4 ||
    !albedo.every((v) => Number.isFinite(v) && v >= 0 && v <= 1) ||
    !Number.isFinite(layoutScaleMeters) ||
    layoutScaleMeters <= 0 ||
    !Number.isFinite(extinctionPerMeter) ||
    extinctionPerMeter < 0 ||
    !Number.isFinite(coverageBias) ||
    coverageBias < -1 ||
    coverageBias > 1 ||
    !weights.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)
  )
    return invalidCloudInput(
      'density',
      materialGuid,
      'finite bounded cooked density parameters and overrides',
    );
  return ok({ layoutScaleMeters, coverageBias, extinctionPerMeter, albedo, weights, useDetail });
}
function extractSampledTrace(world: World, owner: EntityHandle, field: ReadCloudField) {
  const windOffsetMeters = readCloudWind(world, owner);
  const diagnostic = [
    field('diagnosticMode') ?? NaN,
    field('diagnosticPixelX') ?? NaN,
    field('diagnosticPixelY') ?? NaN,
  ] as const;
  const { valid, ...scalars } = readCloudTraceScalars(field);
  if (!valid)
    return invalidCloudInput(
      'trace',
      [scalars.viewSampleCountScale, scalars.stopTransmittance],
      'a nonnegative sample scale and a transmittance threshold in [0, 1]',
    );
  if (
    !windOffsetMeters.every(Number.isFinite) ||
    !diagnostic.every(Number.isSafeInteger) ||
    diagnostic[0] < 0 ||
    diagnostic[0] > 4 ||
    diagnostic[1] < 0 ||
    diagnostic[2] < 0
  )
    return invalidCloudInput(
      'diagnostic',
      diagnostic,
      'valid wind offset and a bounded diagnostic pixel',
    );
  return ok({ windOffsetMeters, diagnostic, ...scalars });
}
function extractUniformCloud(
  base: CloudExtractBase,
): Result<ExtractedAnalyticCloudLayer, CloudLayerError> {
  const { world, material, cooked, geometry, extinction } = base;
  const sample = cooked.sample;
  if (sample === undefined)
    return invalidCloudInput('material', material, 'a cooked uniform sample');
  return ok({
    status: 'analytic',
    ...geometry,
    ...cloudAdoptionField(base, worldRenderResources(world).sourceForAsset(material)?.guid),
    sample: extinction < 0 ? sample : { ...sample, extinctionPerMeter: extinction },
  });
}
interface CloudTextureDependency {
  readonly guid: string | undefined;
  readonly handle: CloudTextureHandle;
  readonly revision: number | undefined;
}
interface CloudExtractionEntry {
  readonly world: World;
  readonly entity: EntityHandle;
  readonly fields: ReadonlyMap<string, number | undefined>;
  readonly material: number;
  readonly materialRevision: number | undefined;
  readonly instance: number;
  readonly instanceRevision: number | undefined;
  readonly textures: readonly CloudTextureDependency[];
  layer: ExtractedCookedCloudLayer;
}
export interface CloudLayerExtractionCache {
  entry?: CloudExtractionEntry | undefined;
}
function cachedCloudTexturesValid(
  resources: ReturnType<typeof worldRenderResources>,
  textures: readonly CloudTextureDependency[],
): boolean {
  for (const texture of textures) {
    if (
      (texture.guid !== undefined && resources.handleForGuid(texture.guid) !== texture.handle) ||
      texture.revision === undefined ||
      resources.assetRevision(texture.handle) !== texture.revision
    )
      return false;
  }
  return true;
}
function cachedCloudSunMatches(
  world: World,
  direction: readonly [number, number, number] | undefined,
): boolean {
  const sun = readCloudSun(world);
  if (sun === undefined || direction === undefined) return false;
  const resolved = resolveCloudSunDirectionToLight(world, sun);
  for (let axis = 0; axis < 3; axis++) if (resolved[axis] !== direction[axis]) return false;
  return true;
}
function reuseCookedCloud(
  world: World,
  owner: EntityHandle,
  entry: CloudExtractionEntry | undefined,
): ExtractedCookedCloudLayer | undefined {
  if (entry === undefined || entry.world !== world || entry.entity !== owner) return undefined;
  const read = world[worldRead];
  for (const [name, value] of entry.fields)
    if (read.getFieldValue(owner, VolumetricCloudLayer, name) !== value) return undefined;
  const resources = worldRenderResources(world);
  if (
    resources.assetRevision(entry.material) !== entry.materialRevision ||
    resources.assetRevision(entry.instance) !== entry.instanceRevision ||
    !cachedCloudTexturesValid(resources, entry.textures) ||
    !cachedCloudSunMatches(world, entry.layer.shadowSettings?.directionToLight)
  )
    return undefined;
  const view = readCloudView(world, owner, entry.layer);
  if (view !== entry.layer) {
    if (invalidCloudView(view)) return undefined;
    entry.layer = { ...entry.layer, ...view };
  }
  const layer = entry.layer;
  if (layer.status === 'sampled' || layer.status === 'program') {
    const wind = readCloudWind(world, owner);
    if (!wind.every(Number.isFinite)) return undefined;
    if (wind.some((value, axis) => value !== layer.windOffsetMeters[axis]))
      entry.layer = { ...layer, windOffsetMeters: wind };
  }
  return entry.layer;
}
function extractCookedCloud(
  world: World,
  cache?: CloudLayerExtractionCache,
): Result<ExtractedCookedCloudLayer | null | undefined, CloudLayerError> {
  const query = extractVolumetricCloudLayerQuery(world);
  if (!query.ok) return ok(undefined);
  let owner: EntityHandle | undefined;
  let count = 0;
  for (const row of query.value) {
    owner ??= row.entity;
    count += 1;
  }
  if (owner === undefined || count > 1) {
    if (cache !== undefined) cache.entry = undefined;
    return count > 1 ? err(new CloudLayerOwnerConflictError(count)) : ok(undefined);
  }
  const prior = reuseCookedCloud(world, owner, cache?.entry);
  if (prior !== undefined) return ok(prior);
  if (cache !== undefined) cache.entry = undefined;
  const read = world[worldRead];
  const reads = cache === undefined ? undefined : new Map<string, number | undefined>();
  const textures: CloudTextureDependency[] | undefined = cache === undefined ? undefined : [];
  const field = (name: string) => {
    const value = read.getFieldValue(owner, VolumetricCloudLayer, name);
    reads?.set(name, value);
    return value;
  };
  if (field('enabled') === 0) return ok(null);
  const material = field('material') as AssetHandle<'cloud-material', CloudMaterialAsset>;
  const cooked = world.assets?.read(material);
  if (!cooked?.ok) return invalidCloudInput('material', material, 'a loaded cooked cloud material');
  const view = readCloudView(world, owner);
  const issue = invalidCloudView(view);
  if (issue) return err(issue);
  const result = tryResult<ExtractedCookedCloudLayer, CloudLayerError>((u) => {
    const bounds = u(extractCloudBounds(field));
    const extinction = field('extinctionOverridePerMeter') as number;
    if (!Number.isFinite(extinction) || (extinction < 0 && extinction !== -1))
      u(
        invalidCloudInput(
          'extinctionOverridePerMeter',
          extinction,
          '-1 or a finite nonnegative number',
        ),
      );
    const geometry: ExtractedCookedCloudGeometry = {
      ...bounds,
      ...view,
      lighting: u(extractCloudLighting(field)),
      initializationRevision: field('initializationRevision') ?? 0,
      shadowSettings: u(extractCloudShadow(world, field)),
    };
    const base: CloudExtractBase = {
      world,
      owner,
      material,
      cooked: cooked.value,
      geometry,
      requestRevision: field('requestRevision') ?? 0,
      field,
      extinction,
      recordTexture: textures === undefined ? undefined : (dependency) => textures.push(dependency),
    };
    if (cooked.value.model === 'uniform' && cooked.value.rendererPrograms === undefined)
      return u(extractUniformCloud(base));
    if (cooked.value.rendererPrograms !== undefined)
      return u(extractProgramCloud(base, cooked.value.rendererPrograms));
    return u(extractSampledCloud(base));
  });
  if (result.ok && cache !== undefined && reads !== undefined && textures !== undefined) {
    const scope = worldRenderResources(world);
    const instance = field('materialInstance') ?? 0;
    cache.entry = {
      world,
      entity: owner,
      fields: reads,
      material,
      materialRevision: scope.assetRevision(material),
      instance,
      instanceRevision: scope.assetRevision(instance),
      textures,
      layer: result.value,
    };
  }
  return result;
}
function cloudAdoptionField(
  base: CloudExtractBase,
  materialGuid?: string,
  instanceGuid?: string,
  extra?: Partial<CloudAdoptionSource>,
): { readonly adoption?: CloudAdoptionSource } {
  return base.requestRevision === 0
    ? {}
    : {
        adoption: definedProps({
          requestRevision: base.requestRevision,
          worldIdentity: base.world.identity,
          entity: base.owner,
          cookIdentity: base.cooked.cookIdentity,
          materialGuid,
          instanceGuid,
          ...extra,
        }) as unknown as CloudAdoptionSource,
      };
}
function extractSampledCloud(
  base: CloudExtractBase,
): Result<ExtractedSampledCloudLayer, CloudLayerError> {
  const { world, owner, material: handle, cooked: material, geometry, field, extinction } = base;
  const scope = worldRenderResources(world);
  const materialGuid = scope.sourceForAsset(handle)?.guid;
  const kernelIdentity = material.densityKernelIdentity;
  if (
    materialGuid === undefined ||
    kernelIdentity === undefined ||
    !/^[0-9a-f]{64}$/.test(kernelIdentity)
  )
    return invalidCloudInput(
      'material',
      materialGuid,
      'a cooked reference material with canonical density identity',
    );
  return tryResult((u) => {
    const { effectiveInstance, instanceHandle, overrides } = u(
      resolveSampledCloudInstance(world, material, materialGuid, field),
    );
    const { textures, textureValues } = u(
      resolveSampledCloudTextures(scope, material, materialGuid, overrides, base.recordTexture),
    );
    const resolved = resolveCloudMaterial(
      material,
      effectiveInstance,
      { guid: materialGuid, source: 'render extraction' },
      textureValues,
    );
    if (!resolved.ok || resolved.value.variant === undefined)
      u(
        invalidCloudInput(
          'materialInstance',
          instanceHandle,
          'a complete resolved sampled variant',
        ),
      );
    const { values, variant } = (resolved as Extract<typeof resolved, { ok: true }>).value;
    return {
      status: 'sampled' as const,
      ...geometry,
      ...cloudAdoptionField(
        base,
        materialGuid,
        instanceHandle ? scope.sourceForAsset(instanceHandle)?.guid : undefined,
      ),
      materialGuid,
      cookIdentity: material.cookIdentity,
      programIdentity: (variant as NonNullable<typeof variant>).programIdentity,
      kernelIdentity,
      textures,
      ...u(extractSampledDensity(material, values, field, extinction, materialGuid)),
      ...u(extractSampledTrace(world, owner, field)),
      skipEmpty: field('skipEmpty') !== 0,
    };
  });
}
export function extractStandardCloudLayer(
  world: World,
  cache?: CloudLayerExtractionCache,
): Result<ExtractedCloudLayer | undefined, CloudLayerError> {
  const cooked = extractCookedCloud(world, cache);
  if (!cooked.ok) return cooked;
  return ok(cooked.value ?? undefined);
}
