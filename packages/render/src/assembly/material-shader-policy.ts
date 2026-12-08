import type { VertexLayoutProjection } from '@forgeax/engine-geometry';
import type { PipelineLayout, Result, RhiDevice, ShaderModule } from '@forgeax/engine-rhi';
import { err, ok, RhiError } from '@forgeax/engine-rhi';
import {
  findVariantByDefines,
  findVariantByKey,
  isShaderTemplateManifestRow,
  isSupportedVariantDefines,
  type MaterialShaderManifestEntry,
  type MaterialShaderProgram,
  materialShaderAxes,
  materialShaderSource,
  materialShaderUvSetCount,
  materialShaderVertexInputRequired,
  projectStandardCoverageDefines,
  type RegisteredMaterialShaderEntry,
  type ShaderCatalog,
  type ShaderCatalogDevice,
  STANDARD_PIPELINE_PARAM_SCHEMA,
  standardPhysicalTextureFields,
} from '@forgeax/engine-shader';
import type {
  MaterialProgramAbi,
  ParamSchemaEntry,
  PassKind,
  PrimitiveTopology,
  VertexAttributeMap,
} from '@forgeax/engine-types';
import {
  derive,
  getAdmittedParamSchemaInterface,
  ShaderSource,
  shaderSourceForDescriptor,
} from '@forgeax/engine-types';
import {
  atmosphereMaterialVisibilityLayoutEntries,
  atmosphereViewLayoutEntries,
} from '../environment/bindings';
import { atmosphereAvailable } from '../environment/capability';
import type { RenderFeatureMaterialShaderContract } from '../features/plan';
import { RENDER_FEATURE_VERTEX_LAYOUTS } from '../features/prepared-graphics';
import { GPU_SHADER_STAGE_FRAGMENT, GPU_SHADER_STAGE_VERTEX } from '../gpu-stage';
import type { RhiErrorListenerRegistry } from '../lifecycle';
import { assertStorageBufferCap } from '../light-buffer-layout';
import { materialVertexConstants } from '../material-stage-constants';
import {
  buildPbrMaterialUserRegionEntries,
  isCanonicalStandardPbrMaterialShader,
} from '../pbr-pipeline';
import { colorFormatsForPassKind, type PipelineSpec, passKindPolicyTable } from '../pipeline-spec';
import {
  deriveExtendedLightingCapability,
  extendedLightingSampledTextureCapacityAvailable,
} from '../prepare/extended-lighting/resources';
import { bglBuf, bglTex } from './bgl-helpers';
import { declaredMaterialVariantKey } from './material/variant-selection';
import { STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES } from './shader-prewarm-policy';

export type SeedShaderModule = ShaderDeviceAdapterInternal['seedModule'];

export interface ShaderDeviceAdapterInternal extends ShaderCatalogDevice {
  completedModule(key: string, source: string | ShaderSource): ShaderModule | undefined;
  seedModule(label: string, module: ShaderModule, source: string | ShaderSource): void;
  hasModule(label: string): boolean;
  isPending(error: RhiError): boolean;
  pendingCompletion(signal?: RhiError): Promise<Result<void, RhiError>> | undefined;
  invalidateModule(label: string): void;
  dispose(): void;
}

type ShaderModuleAdapterMode = 'validated' | 'immediate';

function resolveModuleSource(
  desc: { readonly code: string; readonly label?: string | undefined },
  previous?: ShaderSource,
): Result<ShaderSource, RhiError> {
  const sourceInput = shaderSourceForDescriptor(desc) ?? desc.code;
  try {
    return ok(
      typeof sourceInput === 'string'
        ? previous?.matches(sourceInput)
          ? previous
          : new ShaderSource([sourceInput])
        : sourceInput,
    );
  } catch (cause) {
    if (cause instanceof RhiError) return err(cause);
    return err(
      RhiError.invalidDescriptor(
        'source admission before GPU module creation',
        cause instanceof Error ? cause.message : String(cause),
      ),
    );
  }
}

export function makeShaderDeviceAdapter(
  rhiDevice: RhiDevice,
  _errorRegistry: RhiErrorListenerRegistry,
  asyncCreateShaderModule:
    | ((
        device: RhiDevice,
        desc: { code: string; label?: string | undefined },
      ) => Promise<Result<ShaderModule, RhiError>>)
    | undefined,
  immediateCreateShaderModule:
    | ((
        device: RhiDevice,
        desc: { code: string; label?: string | undefined },
      ) => Result<ShaderModule, RhiError>)
    | undefined,
  mode: ShaderModuleAdapterMode = 'validated',
  completedValidatedModule?:
    | ((key: string, source: ShaderSource) => ShaderModule | undefined)
    | undefined,
): ShaderDeviceAdapterInternal {
  const moduleCache = new Map<string, WeakRef<ShaderModule>>();
  let disposed = false;
  const sources = new Map<string, ShaderSource>();
  const errorCache = new Map<string, RhiError>();
  type PendingModule = {
    readonly epoch: number;
    error?: RhiError;
    completion?: Promise<Result<void, RhiError>>;
  };
  const pending = new Map<string, PendingModule>();
  const pendingSignals = new WeakMap<
    RhiError,
    { readonly key: string; readonly request: PendingModule }
  >();
  const epochs = new Map<string, number>();
  const requested = new Set<string>();
  const release = new FinalizationRegistry<{ key: string; ref: WeakRef<ShaderModule> }>(
    ({ key, ref }) => {
      if (moduleCache.get(key) !== ref) return;
      moduleCache.delete(key);
      sources.delete(key);
      requested.delete(key);
      epochs.delete(key);
    },
  );
  const remember = (key: string, module: ShaderModule) => {
    const ref = new WeakRef(module);
    moduleCache.set(key, ref);
    release.register(module, { key, ref });
  };
  const clearCachedEntry = (key: string) => {
    moduleCache.delete(key);
    errorCache.delete(key);
    pending.delete(key);
  };
  const activeSignal = (error: RhiError) => {
    const signal = pendingSignals.get(error);
    return !disposed && signal !== undefined && pending.get(signal.key) === signal.request
      ? signal
      : undefined;
  };

  return {
    createShaderModule(desc): Result<ShaderModule, RhiError> {
      if (disposed) return err(makeRhiNotAvailableError(desc.label ?? 'retired shader owner'));
      const resolved = resolveModuleSource(
        desc,
        desc.label === undefined ? undefined : sources.get(desc.label),
      );
      if (!resolved.ok) return resolved;
      const source = resolved.value;
      const key = desc.label ?? source.identity;
      const previous = sources.get(key);
      if (previous !== undefined && !previous.sameText(source)) {
        epochs.set(key, (epochs.get(key) ?? 0) + 1);
        clearCachedEntry(key);
      }
      sources.set(key, source);
      requested.add(key);
      const validated = mode === 'immediate' ? completedValidatedModule?.(key, source) : undefined;
      if (validated !== undefined) {
        clearCachedEntry(key);
        return ok(validated);
      }
      const cachedModule = moduleCache.get(key)?.deref();
      if (cachedModule !== undefined) return ok(cachedModule);
      const cachedError = errorCache.get(key);
      if (cachedError !== undefined) return err(cachedError);

      if (mode === 'immediate' && immediateCreateShaderModule !== undefined) {
        const immediateResult = immediateCreateShaderModule(
          rhiDevice,
          source.descriptor(desc.label),
        );
        if (immediateResult.ok) remember(key, immediateResult.value);
        else errorCache.set(key, immediateResult.error);
        return immediateResult;
      }

      let request = pending.get(key);
      if (request === undefined) {
        const epoch = epochs.get(key) ?? 0;
        request = { epoch };
        pending.set(key, request);
        const operation = request;
        const desc2 = source.descriptor(desc.label);
        const asyncResult = asyncCreateShaderModule
          ? asyncCreateShaderModule(rhiDevice, desc2)
          : invokeDeviceCreateShaderModule(rhiDevice, desc2);
        operation.completion = asyncResult.then((result) => {
          if (pending.get(key) !== operation || (epochs.get(key) ?? 0) !== operation.epoch)
            return ok(undefined);
          if (result.ok) remember(key, result.value);
          else errorCache.set(key, result.error);
          pending.delete(key);
          return result.ok ? ok(undefined) : err(result.error);
        });
      }
      if (request.error === undefined) {
        request.error = makeRhiNotAvailableError(key);
        pendingSignals.set(request.error, { key, request });
      }
      return err(request.error);
    },
    completedModule(key, source): ShaderModule | undefined {
      if (disposed) return undefined;
      const previous = sources.get(key);
      if (
        previous === undefined ||
        (typeof source === 'string'
          ? !previous.matches(source)
          : previous !== source && !previous.sameText(source))
      )
        return undefined;
      const validated =
        mode === 'immediate' ? completedValidatedModule?.(key, previous) : undefined;
      if (validated !== undefined) return validated;
      const module = moduleCache.get(key)?.deref();
      if (module !== undefined) requested.add(key);
      return module;
    },
    seedModule(label: string, module: ShaderModule, sourceInput: string | ShaderSource): void {
      if (disposed) return;
      sources.set(
        label,
        typeof sourceInput === 'string' ? new ShaderSource([sourceInput]) : sourceInput,
      );
      errorCache.delete(label);
      pending.delete(label);
      remember(label, module);
    },
    hasModule: (label) => requested.has(label) && moduleCache.get(label)?.deref() !== undefined,
    isPending: (error) => activeSignal(error) !== undefined,
    pendingCompletion(error) {
      if (error !== undefined) return activeSignal(error)?.request.completion;
      const completions = [...pending.values()].flatMap((op) =>
        op.completion === undefined ? [] : [op.completion],
      );
      return completions.length === 0
        ? undefined
        : Promise.all(completions).then((results) => results.find((r) => !r.ok) ?? ok(undefined));
    },
    invalidateModule(label: string): void {
      epochs.set(label, (epochs.get(label) ?? 0) + 1);
      clearCachedEntry(label);
      sources.delete(label);
    },
    dispose(): void {
      disposed = true;
      moduleCache.clear();
      sources.clear();
      pending.clear();
      errorCache.clear();
      requested.clear();
      epochs.clear();
    },
  };
}

export function invokeDeviceCreateShaderModule(
  rhiDevice: RhiDevice,
  desc: { code: string; label?: string | undefined },
): Promise<Result<ShaderModule, RhiError>> {
  const candidate = (
    rhiDevice as RhiDevice & {
      createShaderModule?: (d: {
        code: string;
        label?: string | undefined;
      }) => Result<ShaderModule, RhiError>;
    }
  ).createShaderModule;
  if (typeof candidate === 'function') {
    try {
      return Promise.resolve(candidate.call(rhiDevice, desc));
    } catch (caught) {
      return Promise.resolve(
        err(
          new RhiError({
            code: 'shader-compile-failed',
            expected: 'device.createShaderModule returns Result<ShaderModule, RhiError>',
            hint: `synchronous fallback threw: ${caught instanceof Error ? caught.message : String(caught)}`,
          }),
        ),
      );
    }
  }
  return Promise.resolve(
    err(
      RhiError.unavailable(
        'either RhiBackendPack.createShaderModule (async) or device.createShaderModule (sync) available',
        'the explicit RhiInstance escape hatch must expose a top-level createShaderModule(device, desc) or RhiDevice.createShaderModule(desc) entry',
      ),
    ),
  );
}

const makeRhiNotAvailableError = (key: string): RhiError =>
  RhiError.unavailable(
    'shader module pre-bake to complete asynchronously',
    `shader module '${key}' is still pending; await registry.loadManifest() finished and retry registry.get(hash) on next frame`,
  );

// Engine-owned admission axes that default to false when omitted from a request.
const ENGINE_DEFAULT_FALSE_AXES = new Set<string>([
  'ALPHA_MASK',
  'CLIPPING_PLANES',
  'CLUSTER_FORWARD_AVAILABLE',
  'COVERAGE_ONLY',
  'DIRECTIONAL_SHADOW_SIMPLE',
  'FORWARD_INLINE_SSR',
  'GPU_DRIVEN_SCENE_INDEX_AVAILABLE',
  'GPU_DRIVEN_SCENE_INDEX_EXPLICIT',
  'GPU_SCENE_DIRECT',
  'LEAN_LIGHTING',
  'LOD_DITHER',
  'PER_INSTANCE_REGION',
  'PROBE_BLEND_AVAILABLE',
  'REFLECTION_FALLBACK_AVAILABLE',
  'STANDARD_LEAN_INPUTS',
  'TRANSMISSION_AVAILABLE',
  'VERTEX_COLOR_AVAILABLE',
  'VISIBLE_SURFACE_AVAILABLE',
  'WATER_INFO_RGBA16',
  'WATER_WAVES_AVAILABLE',
]);

const CAPABILITY_VARIANT_AXES = [
  'ATMOSPHERE_AVAILABLE',
  'COVERAGE_ONLY',
  'WEBGL2_COMPAT',
  'STORAGE_BUFFER_AVAILABLE',
  'EXTENDED_LIGHTING_AVAILABLE',
  'PROJECTOR_AVAILABLE',
  'LOD_DITHER',
  'CLIPPING_PLANES',
] as const;

const RULE_GATED_OPT_IN_AXES = [
  'DIRECTIONAL_SHADOW_SIMPLE',
  'LEAN_LIGHTING',
  'FORWARD_INLINE_SSR',
] as const;

function formatSortedVariantKey(defines: Readonly<Record<string, boolean>>): string {
  const sorted = Object.entries(defines).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sorted.every(([, v]) => v === true) ? '' : sorted.map(([k, v]) => `${k}=${v}`).join('+');
}

function bootMaterialVariantKey(
  declaredAxes: ReadonlySet<string>,
  rhiDevice: RhiDevice,
  storageBufferCapable: boolean,
  webgl2Downlevel: boolean,
  extendedLightingShaderAvailable: boolean,
  projectorAvailable: boolean,
): string {
  const capValues: Readonly<Record<string, boolean>> = {
    STORAGE_BUFFER_AVAILABLE: storageBufferCapable,
    WEBGL2_COMPAT: webgl2Downlevel,
    ATMOSPHERE_AVAILABLE: atmosphereAvailable(
      storageBufferCapable,
      rhiDevice.limits.maxSampledTexturesPerShaderStage,
    ),
    EXTENDED_LIGHTING_AVAILABLE: extendedLightingShaderAvailable,
    PROJECTOR_AVAILABLE: projectorAvailable,
    SKINNING_DISABLED: true,
  };
  const defines: Record<string, boolean> = {};
  for (const axis of declaredAxes) {
    defines[axis] =
      axis in capValues ? (capValues[axis] as boolean) : !ENGINE_DEFAULT_FALSE_AXES.has(axis);
  }
  return formatSortedVariantKey(defines);
}

export async function prepareMaterialShaders(
  rhiDevice: RhiDevice,
  getShader: () => ShaderCatalog,
  materialShaderUvSetCounts: Map<string, number>,
): Promise<void> {
  const capValue = rhiDevice.limits.maxStorageBuffersPerShaderStage;
  const webgl2Downlevel = rhiDevice.caps.backendKind === 'wgpu-webgl2';
  let storageBufferCapable = !webgl2Downlevel && rhiDevice.caps.storageBuffer;
  if (typeof capValue === 'number') {
    const capCheck = assertStorageBufferCap(capValue);
    if (!capCheck.ok) throw capCheck.error;
    storageBufferCapable = !webgl2Downlevel && rhiDevice.caps.storageBuffer && capCheck.value;
  }
  const extendedLightingShaderAvailable = deriveExtendedLightingCapability(rhiDevice).admitted;
  const projectorAvailable =
    (rhiDevice.limits.maxSampledTexturesPerShaderStage ?? 0) >=
    STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES;
  const registry = getShader();
  const loaded = await registry.loadManifest();
  if (!loaded.ok) throw loaded.error;

  installBootMaterialShaderVariants(registry, rhiDevice, {
    storageBufferCapable,
    webgl2Downlevel,
    extendedLightingShaderAvailable,
    projectorAvailable,
    materialShaderUvSetCounts,
  });

  const shadowCasterIdentifier = 'forgeax::default-shadow-caster';
  if (registry.materialArtifactDeclaration(shadowCasterIdentifier) === undefined) {
    const manifestEntry = Array.from(registry.materialShaderManifestEntries()).find(
      (candidate) => candidate.identifier === shadowCasterIdentifier,
    );
    if (manifestEntry !== undefined) {
      const entryPoints = manifestEntry.entryPoints ?? manifestEntry.receipt?.entryPoints;
      registry.installMaterialArtifact(shadowCasterIdentifier, {
        source: manifestEntry.composedWgsl,
        sourceReference: materialShaderSource(manifestEntry),
        ...(entryPoints === undefined ? {} : { entryPoints }),
        paramSchema: STANDARD_PIPELINE_PARAM_SCHEMA,
        ...(manifestEntry.receipt === undefined ? {} : { receipt: manifestEntry.receipt }),
      });
    }
  }
}

function installBootMaterialShaderVariants(
  registry: ShaderCatalog,
  rhiDevice: RhiDevice,
  options: {
    readonly storageBufferCapable: boolean;
    readonly webgl2Downlevel: boolean;
    readonly extendedLightingShaderAvailable: boolean;
    readonly projectorAvailable: boolean;
    readonly materialShaderUvSetCounts: Map<string, number>;
  },
): void {
  for (const msEntry of registry.materialShaderManifestEntries()) {
    if (
      msEntry.identifier.startsWith('forgeax::engine-') ||
      registry.isSourceBackedMaterialArtifact(msEntry.identifier)
    )
      continue;
    const declaredAxes = new Set(materialShaderAxes(msEntry));
    const definesKey = bootMaterialVariantKey(
      declaredAxes,
      rhiDevice,
      options.storageBufferCapable,
      options.webgl2Downlevel,
      options.extendedLightingShaderAvailable,
      options.projectorAvailable,
    );
    const chosen = findVariantByKey(msEntry, definesKey);
    if (declaredAxes.size > 0 && chosen === undefined) {
      throw new RhiError({
        code: 'shader-compile-failed',
        expected: `material shader '${msEntry.identifier}' declares the exact boot variant '${definesKey}'`,
        hint: 'regenerate the shader manifest with the complete variant Cartesian product',
      });
    }
    if (isShaderTemplateManifestRow(msEntry)) {
      if (registry.materialArtifactDeclaration(msEntry.identifier) === undefined)
        registry.installMaterialManifestTemplate(msEntry.identifier, definesKey).unwrap();
      continue;
    }
    const selected = chosen ?? msEntry;
    if (selected.composedWgsl.length === 0 || registry.findMaterialArtifact(msEntry.identifier).ok)
      continue;
    const paramSchema = JSON.parse(msEntry.paramSchema) as readonly ParamSchemaEntry[];
    const entryPoints =
      chosen?.entryPoints ??
      chosen?.receipt?.entryPoints ??
      msEntry.entryPoints ??
      msEntry.receipt?.entryPoints;
    const receipt = chosen?.receipt ?? msEntry.receipt;
    registry.installMaterialArtifact(msEntry.identifier, {
      forwardFog: selected.forwardFog ?? selected.receipt?.forwardFog,
      source: selected.composedWgsl,
      sourceReference: materialShaderSource(selected),
      ...(entryPoints === undefined ? {} : { entryPoints }),
      paramSchema,
      ...(receipt === undefined ? {} : { receipt }),
    });
    const uvSetCount = chosen?.uvSetCount ?? msEntry.uvSetCount;
    if (uvSetCount !== undefined)
      options.materialShaderUvSetCounts.set(msEntry.identifier, uvSetCount);
    derive(paramSchema);
  }
}

export type LayoutKind =
  | 'pbr'
  | 'pbr-skin'
  | 'gpu-driven-pbr'
  | 'gpu-driven-skin'
  | 'gpu-driven-cluster-pbr'
  | 'gpu-driven-cluster-skin'
  | 'surface-direct-pbr'
  | 'surface-direct-cluster-pbr'
  | 'hdrp-pbr'
  | 'hdrp-skin'
  | 'sprite-urp'
  | 'unlit-urp'
  | 'scene-direct-unlit'
  | 'scene-direct-cluster-unlit';

export function viewAndSceneDepthLayoutEntries(hasAtmosphere: boolean): GPUBindGroupLayoutEntry[] {
  return [
    ...(hasAtmosphere
      ? [...atmosphereViewLayoutEntries(), ...atmosphereMaterialVisibilityLayoutEntries()]
      : []),
    bglBuf(0, GPU_SHADER_STAGE_VERTEX | GPU_SHADER_STAGE_FRAGMENT, 'uniform'),
    bglTex(1, GPU_SHADER_STAGE_VERTEX | GPU_SHADER_STAGE_FRAGMENT, 'depth', '2d', false),
  ];
}

function serializeBglEntry(entry: GPUBindGroupLayoutEntry): string {
  return JSON.stringify({
    binding: entry.binding,
    visibility: entry.visibility,
    buffer: entry.buffer ?? null,
    sampler: entry.sampler ?? null,
    texture: entry.texture ?? null,
    storageTexture: entry.storageTexture ?? null,
    externalTexture: entry.externalTexture ?? null,
  });
}

export function isSharedMaterialUserRegionCompatible(
  paramSchema: readonly ParamSchemaEntry[],
): boolean {
  const excluded = new Set<string>(standardPhysicalTextureFields(paramSchema));
  const candidateSchema =
    excluded.size === 0 && getAdmittedParamSchemaInterface(paramSchema) !== undefined
      ? paramSchema
      : paramSchema.filter(
          (entry) => !excluded.has(entry.name) || !entry.type.startsWith('texture'),
        );
  const shared = buildPbrMaterialUserRegionEntries(STANDARD_PIPELINE_PARAM_SCHEMA);
  const candidate = buildPbrMaterialUserRegionEntries(candidateSchema);
  const sharedNames = [...derive(STANDARD_PIPELINE_PARAM_SCHEMA).textureFieldNames];
  const candidateNames = [...derive(candidateSchema).textureFieldNames];
  if (
    candidateNames.length !== sharedNames.length ||
    candidateNames.some((name, i) => name !== sharedNames[i]) ||
    candidate.length > shared.length
  )
    return false;
  return candidate.every((entry, i) => {
    const canonical = shared[i];
    return canonical !== undefined && serializeBglEntry(entry) === serializeBglEntry(canonical);
  });
}

const NO_COLOR_OPTIONAL_AXES = [
  'GPU_DRIVEN_SCENE_INDEX_AVAILABLE',
  'LOD_DITHER',
  'CLIPPING_PLANES',
  'WATER_WAVES_AVAILABLE',
  'WATER_INFO_RGBA16',
  'ALPHA_MASK',
  'ATMOSPHERE_AVAILABLE',
  'VISIBLE_SURFACE_AVAILABLE',
  'COVERAGE_ONLY',
  'DIRECTIONAL_SHADOW_SIMPLE',
  'LEAN_LIGHTING',
  'STANDARD_LEAN_INPUTS',
  'PROBE_BLEND_AVAILABLE',
] as const;

export function selectNoColorPbrVariant(
  manifestEntry: MaterialShaderManifestEntry | undefined,
  storageBufferCapable: boolean,
  variantSet: string | undefined,
  extendedLightingShaderAvailable = true,
  directionalPcssAvailable = true,
  projectorAvailable = true,
): MaterialShaderManifestEntry['variants'][number] | undefined {
  if (manifestEntry === undefined) return undefined;
  const optional: Record<string, boolean> = {
    EXTENDED_LIGHTING_AVAILABLE: extendedLightingShaderAvailable,
    DIRECTIONAL_PCSS_AVAILABLE: directionalPcssAvailable,
    PROJECTOR_AVAILABLE: projectorAvailable,
    CLUSTER_FORWARD_AVAILABLE:
      variantSet === '' || variantSet?.includes('CLUSTER_FORWARD_AVAILABLE=true') === true,
  };
  for (const axis of NO_COLOR_OPTIONAL_AXES)
    optional[axis] = variantSet?.includes(`${axis}=true`) === true;
  const requests = Object.entries(optional);
  if (isShaderTemplateManifestRow(manifestEntry)) {
    const axes = new Set(materialShaderAxes(manifestEntry));
    if (!axes.has('STORAGE_BUFFER_AVAILABLE') || !axes.has('VERTEX_COLOR_AVAILABLE'))
      return undefined;
    return findVariantByDefines(manifestEntry, {
      ...Object.fromEntries(requests.filter(([axis]) => axes.has(axis))),
      STORAGE_BUFFER_AVAILABLE: storageBufferCapable,
      VERTEX_COLOR_AVAILABLE: false,
    });
  }
  return manifestEntry.variants.find(
    ({ defines }) =>
      defines.STORAGE_BUFFER_AVAILABLE === storageBufferCapable &&
      defines.VERTEX_COLOR_AVAILABLE === false &&
      requests.every(([axis, value]) => !(axis in defines) || defines[axis] === value),
  );
}

export type MaterialShaderBindingContract = RenderFeatureMaterialShaderContract;
export type MaterialShaderVertexInputContract = 'none' | 'render-material';

export function resolveMaterialShaderBindingContract(
  receipt:
    | Pick<
        MaterialProgramAbi,
        'bindings' | 'sceneDepth' | 'systemInputs' | 'entryPoints' | 'forwardFog'
      >
    | undefined,
): MaterialShaderBindingContract {
  return {
    bindings: receipt?.bindings ?? 'render-material',
    ...(receipt?.forwardFog === undefined ? {} : { forwardFog: receipt.forwardFog }),
    ...(receipt?.sceneDepth === undefined ? {} : { sceneDepth: receipt.sceneDepth }),
    ...(receipt?.systemInputs === undefined ? {} : { systemInputs: receipt.systemInputs }),
    ...(receipt?.entryPoints === undefined ? {} : { entryPoints: receipt.entryPoints }),
  };
}

export const resolveMaterialShaderVertexInputContract = (
  source: string | MaterialShaderProgram,
): MaterialShaderVertexInputContract =>
  (
    typeof source === 'string'
      ? materialShaderVertexInputRequired(source)
      : source.vertexInputRequired
  )
    ? 'render-material'
    : 'none';

export const resolveMaterialShaderUvSetCount = (
  source: string | undefined,
  reflectedCount?: number,
): number | undefined =>
  reflectedCount ?? (source === undefined ? undefined : materialShaderUvSetCount(source));

export function resolveMaterialShaderBackendArtifactKey(
  materialShaderId: string,
  backendKind: 'webgpu' | 'wgpu-native' | 'wgpu-webgl2' | 'null',
  artifact: { readonly metadata?: Readonly<Record<string, unknown>> } | undefined,
): string {
  if (backendKind !== 'wgpu-webgl2') return materialShaderId;
  const variants = artifact?.metadata?.variants;
  if (!Array.isArray(variants)) return materialShaderId;
  const fallback = variants.find((variant): variant is { specializationKey: string } => {
    if (typeof variant !== 'object' || variant === null) return false;
    const c = variant as Record<string, unknown>;
    return (
      c.backend === 'webgl2' &&
      c.capability === 'uniform-fallback' &&
      typeof c.specializationKey === 'string' &&
      c.specializationKey.length > 0
    );
  });
  return fallback?.specializationKey ?? materialShaderId;
}

export function stripCloudShadowBindingsForLowLimit(source: string): string {
  const texRe =
    /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*16\s*\)\s*var\s+(\w+)\s*:\s*texture_2d<f32>\s*;\s*/u;
  const sampRe =
    /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*17\s*\)\s*var\s+(\w+)\s*:\s*sampler\s*;\s*/u;
  const texMatch = texRe.exec(source);
  const sampMatch = sampRe.exec(source);
  if (texMatch?.[1] === undefined || sampMatch?.[1] === undefined) return source;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return source
    .replace(texRe, '')
    .replace(sampRe, '')
    .replace(
      new RegExp(
        `textureSampleLevel\\(\\s*${esc(texMatch[1])}\\s*,\\s*${esc(sampMatch[1])}\\s*,[^;\\n]*\\)`,
        'gu',
      ),
      'vec4<f32>(1.0)',
    );
}

export function prepareLowLimitMaterialShaderEntry<T extends { readonly source: string }>(
  entry: T,
  sampledTextureLimit: number | undefined,
): Omit<T, 'program' | 'sourceReference'> {
  if ((sampledTextureLimit ?? 0) >= STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES) return entry;
  const source = stripCloudShadowBindingsForLowLimit(entry.source);
  if (source === entry.source) return entry;
  const {
    program: _program,
    sourceReference: _reference,
    ...facts
  } = entry as T & { program?: unknown; sourceReference?: unknown };
  return { ...facts, source };
}

export const allowsUnlitPreparedFallback = (
  depthFormatOverride: GPUTextureFormat | null | undefined,
  vertexLayout: string | undefined,
  materialShaderId?: string,
): boolean =>
  depthFormatOverride === null &&
  (vertexLayout === undefined || !materialShaderId?.startsWith('forgeax::'));

const PREPARED_MATERIAL_VERTEX_LAYOUTS = new Set<string>([
  RENDER_FEATURE_VERTEX_LAYOUTS.billboardMaterialInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.billboardMaterialInputInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.topologySegmentInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.topologySegmentMaterialInputInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.meshGeometryMaterialInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.meshGeometryMaterialInputInstance,
  RENDER_FEATURE_VERTEX_LAYOUTS.waterInfoPositionFlow,
]);

export const requiresPreparedMaterialShader = (vertexLayout: string | undefined): boolean =>
  vertexLayout !== undefined && PREPARED_MATERIAL_VERTEX_LAYOUTS.has(vertexLayout);

type VariantPipelineLayouts = {
  readonly pbrPipelineLayout: PipelineLayout | null;
  readonly pbrProbePipelineLayout?: PipelineLayout | null;
  readonly hdrpPbrPipelineLayout: PipelineLayout | null;
  readonly hdrpProbePbrPipelineLayout?: PipelineLayout | null;
  readonly pbrSkinPipelineLayout: PipelineLayout | null;
  readonly pbrSkinProbePipelineLayout?: PipelineLayout | null;
  readonly gpuDrivenPbrPipelineLayout?: PipelineLayout | null;
  readonly sceneDirectPipelineLayout?: PipelineLayout | null;
  readonly sceneDirectClusterPipelineLayout?: PipelineLayout | null;
  readonly gpuDrivenPbrSkinPipelineLayout?: PipelineLayout | null;
  readonly hdrpSkinPipelineLayout?: PipelineLayout | null;
  readonly hdrpSkinProbePipelineLayout?: PipelineLayout | null;
};

type LayoutKey = keyof VariantPipelineLayouts;

const VARIANT_LAYOUT_FIELDS: Readonly<
  Partial<Record<LayoutKind, readonly [LayoutKey, LayoutKey]>>
> = {
  'gpu-driven-pbr': ['gpuDrivenPbrPipelineLayout', 'gpuDrivenPbrPipelineLayout'],
  'gpu-driven-cluster-pbr': ['gpuDrivenPbrPipelineLayout', 'gpuDrivenPbrPipelineLayout'],
  'gpu-driven-skin': ['gpuDrivenPbrSkinPipelineLayout', 'gpuDrivenPbrSkinPipelineLayout'],
  'gpu-driven-cluster-skin': ['gpuDrivenPbrSkinPipelineLayout', 'gpuDrivenPbrSkinPipelineLayout'],
  'scene-direct-unlit': ['sceneDirectPipelineLayout', 'sceneDirectPipelineLayout'],
  'scene-direct-cluster-unlit': [
    'sceneDirectClusterPipelineLayout',
    'sceneDirectClusterPipelineLayout',
  ],
  'pbr-skin': ['pbrSkinPipelineLayout', 'pbrSkinProbePipelineLayout'],
  'hdrp-skin': ['hdrpSkinPipelineLayout', 'hdrpSkinProbePipelineLayout'],
  'sprite-urp': ['pbrPipelineLayout', 'pbrPipelineLayout'],
  'unlit-urp': ['pbrPipelineLayout', 'pbrPipelineLayout'],
  'hdrp-pbr': ['hdrpPbrPipelineLayout', 'hdrpProbePbrPipelineLayout'],
};

export function selectPipelineLayoutForVariant(
  state: VariantPipelineLayouts | null,
  variantSet: string | undefined,
  layoutKind?: LayoutKind,
): PipelineLayout | null {
  if (state === null) return null;
  const probe = variantSet?.includes('PROBE_BLEND_AVAILABLE=true') === true;
  const pair = layoutKind === undefined ? undefined : VARIANT_LAYOUT_FIELDS[layoutKind];
  const key =
    pair === undefined
      ? probe
        ? 'pbrProbePipelineLayout'
        : 'pbrPipelineLayout'
      : pair[probe ? 1 : 0];
  return state[key] ?? null;
}

export function resolveCachedMaterialShaderVariant(
  cache: WeakMap<object, Map<string, string | undefined>>,
  requestedVariantSet: string | undefined,
  manifestEntry: MaterialShaderManifestEntry | undefined,
  device: RhiDevice,
): string | undefined {
  if (manifestEntry === undefined) return requestedVariantSet;
  let byRequest = cache.get(manifestEntry);
  if (byRequest === undefined) {
    byRequest = new Map();
    cache.set(manifestEntry, byRequest);
  }
  const sampledTextureLimit = device.limits.maxSampledTexturesPerShaderStage;
  const cacheKey = `${requestedVariantSet ?? '\u0000'}|${device.caps.backendKind}|${device.caps.storageBuffer ? '1' : '0'}|${sampledTextureLimit ?? '\u0000'}`;
  if (byRequest.has(cacheKey)) return byRequest.get(cacheKey);
  const resolved = resolveMaterialShaderVariantSet(
    requestedVariantSet,
    manifestEntry,
    device.caps.backendKind,
    device.caps.storageBuffer,
    sampledTextureLimit,
  );
  byRequest.set(cacheKey, resolved);
  return resolved;
}

type MaterialVariantDomain =
  | MaterialShaderManifestEntry
  | ReadonlyArray<{ readonly defines: Readonly<Record<string, boolean>> }>;

const domainAxes = (domain: MaterialVariantDomain): readonly string[] =>
  'identifier' in domain
    ? materialShaderAxes(domain)
    : [...new Set(domain.flatMap((v) => Object.keys(v.defines)))];

const domainAdmits = (
  domain: MaterialVariantDomain,
  defines: Readonly<Record<string, boolean>>,
): boolean =>
  'identifier' in domain
    ? findVariantByKey(domain, formatSortedVariantKey(defines)) !== undefined
    : domain.some((v) => Object.entries(defines).every(([k, val]) => v.defines[k] === val));

function resolveRuleGatedOptIns(
  defines: Record<string, boolean>,
  requested: Readonly<Record<string, boolean>>,
  variants: MaterialVariantDomain,
): void {
  for (const axis of RULE_GATED_OPT_IN_AXES)
    if (axis in defines) defines[axis] = requested[axis] === true;
  for (const axis of RULE_GATED_OPT_IN_AXES) {
    if (defines[axis] !== true) continue;
    if (isSupportedVariantDefines(defines) && domainAdmits(variants, defines)) return;
    defines[axis] = false;
  }
}

function parseMaterialVariantSelection(
  requestedVariantSet: string | undefined,
): Record<string, boolean> {
  const requested: Record<string, boolean> = {};
  for (const part of requestedVariantSet?.split('+') ?? []) {
    const sep = part.indexOf('=');
    if (sep > 0) requested[part.slice(0, sep)] = part.slice(sep + 1) === 'true';
  }
  return requested;
}

export function resolveMaterialShaderVariantSet(
  requestedVariantSet: string | undefined,
  variants: MaterialVariantDomain,
  backendKind: RhiDevice['caps']['backendKind'],
  storageBuffer: boolean,
  maxSampledTexturesPerShaderStageOrProjectorAvailable?: number | boolean,
): string | undefined {
  const declaredAxes = new Set(domainAxes(variants));
  if (!CAPABILITY_VARIANT_AXES.some((axis) => declaredAxes.has(axis))) return requestedVariantSet;

  const requested = parseMaterialVariantSelection(requestedVariantSet);
  const sampledTextureLimit =
    typeof maxSampledTexturesPerShaderStageOrProjectorAvailable === 'number'
      ? maxSampledTexturesPerShaderStageOrProjectorAvailable
      : undefined;
  const nonWebgl2Storage = backendKind !== 'wgpu-webgl2' && storageBuffer;
  const overrides: Readonly<Record<string, boolean>> = {
    ATMOSPHERE_AVAILABLE: atmosphereAvailable(nonWebgl2Storage, sampledTextureLimit),
    WEBGL2_COMPAT: backendKind === 'wgpu-webgl2',
    STORAGE_BUFFER_AVAILABLE: nonWebgl2Storage,
    EXTENDED_LIGHTING_AVAILABLE:
      sampledTextureLimit === undefined
        ? true
        : nonWebgl2Storage && extendedLightingSampledTextureCapacityAvailable(sampledTextureLimit),
    PROJECTOR_AVAILABLE:
      typeof maxSampledTexturesPerShaderStageOrProjectorAvailable === 'boolean'
        ? maxSampledTexturesPerShaderStageOrProjectorAvailable
        : sampledTextureLimit === undefined
          ? true
          : sampledTextureLimit >= STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES,
    SKINNING_DISABLED: requested.SKINNING_DISABLED ?? true,
    PROBE_BLEND_AVAILABLE: storageBuffer && (requested.PROBE_BLEND_AVAILABLE ?? false),
    PER_INSTANCE_REGION: requestedVariantSet === '' || (requested.PER_INSTANCE_REGION ?? false),
    VERTEX_COLOR_AVAILABLE:
      requestedVariantSet === '' || (requested.VERTEX_COLOR_AVAILABLE ?? false),
  };
  const filtered: Record<string, boolean> = {};
  for (const axis of declaredAxes) {
    filtered[axis] =
      axis in overrides
        ? (overrides[axis] as boolean)
        : ENGINE_DEFAULT_FALSE_AXES.has(axis)
          ? (requested[axis] ?? false)
          : (requested[axis] ?? true);
  }
  if ('identifier' in variants && isCanonicalStandardPbrMaterialShader(variants.identifier))
    projectStandardCoverageDefines(filtered);
  resolveRuleGatedOptIns(filtered, requested, variants);
  const key = formatSortedVariantKey(filtered);
  return key === '' ? (requestedVariantSet === undefined ? undefined : '') : key;
}

export const normalizeMaterialShaderVariantSet = (
  requestedVariantSet: string | undefined,
  manifestEntry: MaterialShaderManifestEntry | undefined,
): string | undefined =>
  manifestEntry !== undefined && materialShaderAxes(manifestEntry).length === 0
    ? undefined
    : requestedVariantSet;

export function resolveMaterialPipelineVariantSet(
  requestedVariantSet: string | undefined,
  manifestEntry: MaterialShaderManifestEntry | undefined,
  pipelineShaderId: string,
  vertexLayoutProjected: boolean,
): string | undefined {
  if (manifestEntry === undefined) return undefined;
  let variantSet = normalizeMaterialShaderVariantSet(requestedVariantSet, manifestEntry);
  if (
    !vertexLayoutProjected &&
    materialShaderAxes(manifestEntry).includes('VERTEX_COLOR_AVAILABLE')
  )
    variantSet = withoutVertexColorAxis(variantSet, manifestEntry);
  return pipelineShaderId.startsWith('forgeax::')
    ? variantSet
    : declaredMaterialVariantKey(variantSet, manifestEntry);
}

function withoutVertexColorAxis(
  variantSet: string | undefined,
  manifestEntry: MaterialShaderManifestEntry,
): string | undefined {
  if (variantSet !== '')
    return variantSet?.replace('VERTEX_COLOR_AVAILABLE=true', 'VERTEX_COLOR_AVAILABLE=false');
  const defines = materialShaderAxes(manifestEntry)
    .map(
      (axis) =>
        [axis, axis !== 'VERTEX_COLOR_AVAILABLE' && axis !== 'STANDARD_LEAN_INPUTS'] as const,
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const key = defines.map(([axis, value]) => `${axis}=${value}`).join('+');
  return findVariantByKey(manifestEntry, key)?.definesKey ?? 'VERTEX_COLOR_AVAILABLE=false';
}

export function manifestVariantShaderEntry(
  registry: ShaderCatalog,
  pipelineShaderId: string,
  variantSet: string | undefined,
  entry: RegisteredMaterialShaderEntry,
): RegisteredMaterialShaderEntry {
  if (variantSet === undefined) return entry;
  const manifestEntry = registry.materialShaderManifestEntry(pipelineShaderId);
  const variant =
    manifestEntry === undefined ? undefined : findVariantByKey(manifestEntry, variantSet);
  if (variant === undefined) return entry;
  return {
    get source() {
      return variant.composedWgsl;
    },
    program: registry.materialProgram(
      materialShaderSource(variant),
      variant.entryPoints ?? variant.receipt?.entryPoints,
      variant.forwardFog ?? variant.receipt?.forwardFog,
    ),
    paramSchema: entry.paramSchema,
    paramSchemaProjection: entry.paramSchemaProjection,
    ...(variant.receipt === undefined ? {} : { receipt: variant.receipt }),
  };
}

export function materialPipelineShaderSpec(
  id: string,
  passKind: PassKind,
  variantSet: string | undefined,
  vertexEntry: string | undefined,
  fragmentEntry: string | undefined,
  constants: Readonly<Record<string, number>> | undefined,
): PipelineSpec['shader'] {
  const vertexConstants = materialVertexConstants(constants);
  return {
    id,
    passKind,
    variantSet,
    ...(vertexEntry === undefined ? {} : { vertexEntry }),
    ...(fragmentEntry === undefined ? {} : { fragmentEntry }),
    ...(constants === undefined ? {} : { constants }),
    ...(vertexConstants === constants ? {} : { vertexConstants }),
  };
}

export const materialPipelineCacheKey = (
  specKey: string,
  vertexEntry: string | undefined,
  fragmentEntry: string | null | undefined,
): string =>
  `${specKey}|vertex:${vertexEntry ?? 'vs_main'}${fragmentEntry === null ? '|fs:none' : ''}`;

export const materialPipelineAttachments = (
  passKind: PassKind,
  colorFormat: GPUTextureFormat | null,
  additionalColorFormats: readonly GPUTextureFormat[] | undefined,
  depthFormatOverride: GPUTextureFormat | null | undefined,
  sampleCount: number,
  colorless = false,
): PipelineSpec['attachments'] => ({
  colorFormats:
    colorless || colorFormat === null
      ? []
      : additionalColorFormats === undefined
        ? colorFormatsForPassKind(passKind, colorFormat)
        : [colorFormat, ...additionalColorFormats],
  depthFormat:
    depthFormatOverride === null
      ? undefined
      : (depthFormatOverride ??
        (passKindPolicyTable[passKind]?.shape === 'depth-only'
          ? 'depth32float'
          : 'depth32float-stencil8')),
  sampleCount: (sampleCount === 4 ? 4 : 1) as 1 | 4,
});

export const buildPipelineColorFormats = (
  colorless: boolean,
  additionalColorFormats: readonly GPUTextureFormat[] | undefined,
  primary: GPUTextureFormat,
): GPUTextureFormat[] | undefined =>
  colorless
    ? []
    : additionalColorFormats === undefined
      ? undefined
      : [primary, ...additionalColorFormats];

export const materialPipelineGeometry = (
  topology: PrimitiveTopology | undefined,
  stripIndexFormat: 'uint16' | 'uint32' | undefined,
  vertexLayout: VertexAttributeMap,
  shaderUvSetCount: number | undefined,
  vertexLayoutProjection: VertexLayoutProjection | undefined,
  vertexBuffers: PipelineSpec['geometry']['vertexBuffers'],
): PipelineSpec['geometry'] => ({
  topology: topology ?? 'triangle-list',
  stripIndexFormat,
  vertexLayout,
  ...(shaderUvSetCount !== undefined && shaderUvSetCount > 1 ? { shaderUvSetCount } : {}),
  ...(vertexLayoutProjection === undefined ? {} : { vertexLayoutProjection }),
  ...(vertexBuffers === undefined ? {} : { vertexBuffers }),
});

export function resolveFeatureShaderSource(
  catalog: ShaderCatalog,
  device: RhiDevice,
  identifier: string,
): string | undefined {
  const entry = Array.from(catalog.materialShaderManifestEntries()).find(
    (e) => e.identifier === identifier,
  );
  if (entry === undefined) return undefined;
  const variantSet = resolveMaterialShaderVariantSet(
    undefined,
    entry,
    device.caps.backendKind,
    device.caps.storageBuffer,
    device.limits.maxSampledTexturesPerShaderStage,
  );
  return variantSet === undefined
    ? entry.composedWgsl
    : findVariantByKey(entry, variantSet)?.composedWgsl;
}
