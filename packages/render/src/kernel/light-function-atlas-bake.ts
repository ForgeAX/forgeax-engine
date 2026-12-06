import { type AssetRegistry, runtimeMaterialShaderId } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { KernelSceneLightFunctions } from '@forgeax/engine-render-kernel';
import type {
  BindGroup,
  BindGroupEntry,
  BindGroupLayout,
  Buffer,
  RenderPipeline,
  RhiDevice,
  Sampler,
  TextureView,
} from '@forgeax/engine-rhi';
import {
  type AssetHandle,
  type DerivedMaterialInterface,
  derive,
  type LightFunctionAtlasFormat,
  lightFunctionBakePassName,
  type MaterialAsset,
  type MaterialTextureCoordinates,
  type MaterialTextureValue,
  type MaterialValue,
  type ParamSchemaEntry,
  projectMaterialParameterSchema,
  type SamplerAsset,
} from '@forgeax/engine-types';
import { bgBuf, bgSamp } from '../assembly/bgl-helpers';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import type {
  LightFunctionAtlasBakeSlot,
  LightFunctionAtlasFramePlan,
} from '../prepare/light-function-atlas/types';

export const LIGHT_FUNCTION_ATLAS_BAKE_LABEL = 'light-function-atlas-bake';
export const LIGHT_FUNCTION_ATLAS_DEBUG_PIP_LABEL = 'light-function-atlas-debug-pip';

interface CachedBakePipeline {
  readonly pipeline: RenderPipeline;
  readonly materialBgl: BindGroupLayout | undefined;
  readonly derived: DerivedMaterialInterface;
  readonly paramSchema: readonly ParamSchemaEntry[];
  readonly artifactRef: object;
  readonly parametersRef: MaterialAsset['parameters'];
  readonly staticSwitchesRef: MaterialAsset['staticSwitches'];
}

interface CachedMaterialUbo {
  readonly buffer: Buffer;
  readonly bytes: Uint8Array;
  readonly floats: Float32Array;
  readonly ints: Int32Array;
  readonly uints: Uint32Array;
  readonly lastBytes: Uint8Array;
  uploaded: boolean;
}

interface CachedMaterialBindGroup {
  readonly layout: BindGroupLayout;
  readonly resources: readonly (Buffer | Sampler | TextureView)[];
  readonly bindGroup: BindGroup;
}

interface DeviceBakeCache {
  readonly pipelines: Map<string, CachedBakePipeline>;
  readonly pipelinesByShader: Map<string, CachedBakePipeline>;
  readonly materialUbos: Map<string, CachedMaterialUbo>;
  readonly materialBindGroups: Map<string, CachedMaterialBindGroup>;
  readonly bindGroupResourceScratch: BindGroupEntry['resource'][];
  readonly whiteViews: Map<'cube' | '3d' | '2d-array', TextureView>;
  defaultSampler?: Sampler;
  readonly samplers: WeakMap<SamplerAsset, Sampler>;
}

const DEVICE_BAKE_CACHES = new WeakMap<RhiDevice, DeviceBakeCache>();
const EMPTY_PARAM_DEFAULTS: ReadonlyMap<string, MaterialValue | undefined> = new Map();
const PARAM_DEFAULTS_CACHE = new WeakMap<
  NonNullable<MaterialAsset['parameters']>,
  ReadonlyMap<string, MaterialValue | undefined>
>();

function getParamDefaults(
  parameters: MaterialAsset['parameters'],
): ReadonlyMap<string, MaterialValue | undefined> {
  if (parameters === undefined || parameters.length === 0) return EMPTY_PARAM_DEFAULTS;
  let cached = PARAM_DEFAULTS_CACHE.get(parameters);
  if (cached === undefined) {
    const map = new Map<string, MaterialValue | undefined>();
    for (let i = 0; i < parameters.length; i += 1) {
      const param = parameters[i];
      if (param !== undefined) map.set(param.name, param.default);
    }
    PARAM_DEFAULTS_CACHE.set(parameters, map);
    cached = map;
  }
  return cached;
}

function getDeviceBakeCache(device: RhiDevice): DeviceBakeCache {
  let cache = DEVICE_BAKE_CACHES.get(device);
  if (cache === undefined) {
    cache = {
      pipelines: new Map(),
      samplers: new WeakMap(),
      whiteViews: new Map(),
      pipelinesByShader: new Map(),
      materialUbos: new Map(),
      materialBindGroups: new Map(),
      bindGroupResourceScratch: [],
    };
    DEVICE_BAKE_CACHES.set(device, cache);
  }
  return cache;
}

function getWhiteFallbackView(
  device: RhiDevice,
  cache: DeviceBakeCache,
  dimension: 'cube' | '3d' | '2d-array',
): TextureView {
  const existing = cache.whiteViews.get(dimension);
  if (existing !== undefined) return existing;
  const layers = dimension === 'cube' ? 6 : 1;
  const texture = device
    .createTexture({
      label: `light-function-fallback-white-${dimension}`,
      size: { width: 1, height: 1, depthOrArrayLayers: layers },
      mipLevelCount: 1,
      sampleCount: 1,
      dimension: dimension === '3d' ? '3d' : '2d',
      textureBindingViewDimension: dimension,
      format: 'rgba8unorm',
      usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
    })
    .unwrap();
  const face = new Uint8Array([255, 255, 255, 255]);
  for (let layer = 0; layer < layers; layer += 1) {
    device.queue
      .writeTexture(
        { texture, mipLevel: 0, origin: { x: 0, y: 0, z: layer } },
        face,
        { offset: 0, bytesPerRow: 4, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      )
      .unwrap();
  }
  const view = device.createTextureView(texture, { dimension }).unwrap();
  cache.whiteViews.set(dimension, view);
  return view;
}

function isTextureValueRecord(value: unknown): value is MaterialTextureValue {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    ('texture' in value || 'source' in value)
  );
}

function writeNumericVector(
  floats: Float32Array,
  index: number,
  width: 2 | 3 | 4,
  value: unknown,
  defaultComponent: 0 | 1,
): void {
  const arr =
    Array.isArray(value) || ArrayBuffer.isView(value) ? (value as ArrayLike<number>) : undefined;
  floats[index] = arr?.[0] ?? defaultComponent;
  floats[index + 1] = arr?.[1] ?? defaultComponent;
  if (width >= 3) floats[index + 2] = arr?.[2] ?? defaultComponent;
  if (width === 4) floats[index + 3] = arr?.[3] ?? 1;
}

function writeNumericValue(
  ubo: CachedMaterialUbo,
  offsetBytes: number,
  type: string,
  value: unknown,
): void {
  const index = offsetBytes >>> 2;
  switch (type) {
    case 'f32':
      ubo.floats[index] = typeof value === 'number' && Number.isFinite(value) ? value : 0;
      break;
    case 'i32':
      ubo.ints[index] = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0;
      break;
    case 'u32':
      ubo.uints[index] =
        typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) >>> 0 : 0;
      break;
    case 'vec2':
      writeNumericVector(ubo.floats, index, 2, value, 0);
      break;
    case 'vec3':
      writeNumericVector(ubo.floats, index, 3, value, 0);
      break;
    case 'vec4':
      writeNumericVector(ubo.floats, index, 4, value, 0);
      break;
    case 'color':
      writeNumericVector(ubo.floats, index, 4, value, 1);
      break;
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function getOrUpdateMaterialUbo(
  device: RhiDevice,
  cache: DeviceBakeCache,
  materialHandle: number,
  valueMap: ReadonlyMap<string, MaterialValue>,
  paramDefaults: ReadonlyMap<string, MaterialValue | undefined>,
  derived: DerivedMaterialInterface,
): Buffer | undefined {
  const totalBytes = derived.uboLayout.totalBytes;
  if (totalBytes <= 0) return undefined;

  const key = `${materialHandle}:${derived.layoutIdentity}:${totalBytes}`;
  let ubo = cache.materialUbos.get(key);
  if (ubo === undefined) {
    const bytes = new Uint8Array(totalBytes);
    const buffer = device
      .createBuffer({
        label: `light-function-mat-ubo-${materialHandle}`,
        size: totalBytes,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      })
      .unwrap();
    ubo = {
      buffer,
      bytes,
      floats: new Float32Array(bytes.buffer),
      ints: new Int32Array(bytes.buffer),
      uints: new Uint32Array(bytes.buffer),
      lastBytes: new Uint8Array(totalBytes),
      uploaded: false,
    };
    cache.materialUbos.set(key, ubo);
  }

  ubo.bytes.fill(0);

  for (const member of derived.numericMembers) {
    const rawValue = valueMap.get(member.name) ?? paramDefaults.get(member.name);
    writeNumericValue(ubo, member.offset, member.type, rawValue);
  }
  for (const coord of derived.coordinateRecords) {
    const rawTex = valueMap.get(coord.parameter) ?? paramDefaults.get(coord.parameter);
    const coordinates = isTextureValueRecord(rawTex) ? rawTex.coordinates : undefined;
    writeMaterialTextureCoordinateRecord(ubo.floats, coord.offset >>> 2, coordinates);
  }

  if (!ubo.uploaded || !bytesEqual(ubo.bytes, ubo.lastBytes)) {
    device.queue.writeBuffer(ubo.buffer, 0, ubo.bytes).unwrap();
    ubo.lastBytes.set(ubo.bytes);
    ubo.uploaded = true;
  }
  return ubo.buffer;
}

function writeMaterialTextureCoordinateRecord(
  target: Float32Array,
  offset: number,
  source: MaterialTextureCoordinates | undefined,
  physicalScale?: readonly [number, number],
): void {
  const transform = source?.transform;
  const physical = physicalScale ?? source?.physicalUvScale;
  const rotation = transform?.rotation ?? 0;
  target[offset] = transform?.offset?.[0] ?? 0;
  target[offset + 1] = transform?.offset?.[1] ?? 0;
  target[offset + 2] = transform?.scale?.[0] ?? 1;
  target[offset + 3] = transform?.scale?.[1] ?? 1;
  target[offset + 4] = source?.set ?? 0;
  target[offset + 5] = rotation;
  target[offset + 6] = physical?.[0] ?? 1;
  target[offset + 7] = physical?.[1] ?? 1;
  // Match the f32 angle historically consumed by WGSL before evaluating trig.
  const angle = Math.fround(rotation);
  target[offset + 8] = Math.cos(angle);
  target[offset + 9] = Math.sin(angle);
  // The rotation row's tail carries the scroll velocity (UV per second).
  target[offset + 10] = transform?.scroll?.[0] ?? 0;
  target[offset + 11] = transform?.scroll?.[1] ?? 0;
}

export interface BakeContext {
  readonly rhi: KernelSceneLightFunctions;
  readonly registry: AssetRegistry;
  readonly whiteTexture: TextureView;
  readonly resolveTexture: (
    texture: MaterialTextureValue,
    parameterType: string,
    entity: number,
    materialHandle: number,
  ) => BindGroupEntry['resource'] | undefined;
}

function resolveMaterialSampler(
  context: BakeContext,
  cache: DeviceBakeCache,
  samplerRef: unknown,
): Sampler {
  const device = context.rhi.device;
  if (typeof samplerRef === 'number' && samplerRef > 0) {
    const resolved = runtimeAssets(context.registry).resolveAsset<SamplerAsset>(
      samplerRef as AssetHandle<'sampler'>,
    );
    if (resolved.ok && resolved.value.kind === 'sampler') {
      const asset = resolved.value;
      const cached = cache.samplers.get(asset);
      if (cached !== undefined) return cached;
      const sampler = device.createSampler(asset);
      if (sampler.ok) {
        cache.samplers.set(asset, sampler.value);
        return sampler.value;
      }
    }
  }
  cache.defaultSampler ??= device
    .createSampler({ minFilter: 'linear', magFilter: 'linear' })
    .unwrap();
  return cache.defaultSampler;
}

function resolveBakeMaterialResource(
  context: BakeContext,
  cache: DeviceBakeCache,
  primaryEntityKey: number,
  materialHandle: number,
  derived: DerivedMaterialInterface,
  binding: DerivedMaterialInterface['resourceBindings'][number],
  valueMap: ReadonlyMap<string, MaterialValue>,
  defaults: ReadonlyMap<string, MaterialValue | undefined>,
): BindGroupEntry['resource'] | undefined {
  if (binding.kind === 'sampler') {
    const name = binding.parameter ?? binding.name;
    const raw = valueMap.get(name) ?? defaults.get(name);
    return {
      kind: 'sampler',
      value: resolveMaterialSampler(
        context,
        cache,
        isTextureValueRecord(raw) ? raw.sampler : undefined,
      ),
    };
  }
  if (binding.kind !== 'texture') return undefined;
  const type = derived.parameterTypes.get(binding.name) ?? 'texture2d';
  const raw = valueMap.get(binding.name) ?? defaults.get(binding.name);
  if (isTextureValueRecord(raw)) {
    const resource = context.resolveTexture(raw, type, primaryEntityKey, materialHandle);
    if (resource !== undefined) return resource;
  }
  if (type === 'texture_external') return undefined;
  const dimension =
    type === 'texture_cube'
      ? 'cube'
      : type === 'texture3d'
        ? '3d'
        : type === 'texture2d_array'
          ? '2d-array'
          : undefined;
  return {
    kind: 'textureView',
    value:
      dimension === undefined
        ? context.whiteTexture
        : getWhiteFallbackView(context.rhi.device, cache, dimension),
  };
}

function bakeMaterialEntries(
  derived: DerivedMaterialInterface,
  scratch: readonly BindGroupEntry['resource'][],
  uboBuffer: Buffer | undefined,
  hasExternal: boolean,
) {
  const entries: BindGroupEntry[] = [];
  const cacheableResources: (Buffer | Sampler | TextureView)[] | undefined = hasExternal
    ? undefined
    : [];
  if (uboBuffer !== undefined) {
    entries.push(bgBuf(0, uboBuffer, 0, derived.uboLayout.totalBytes));
    cacheableResources?.push(uboBuffer);
  }
  let cursor = 0;
  for (let i = 0; i < derived.resourceBindings.length; i += 1) {
    const binding = derived.resourceBindings[i];
    if (binding === undefined || binding.kind === 'storage-buffer') continue;
    const resource = scratch[cursor];
    if (resource === undefined) continue;
    cursor += 1;
    if (binding.kind === 'sampler' && resource.kind === 'sampler') {
      entries.push(bgSamp(binding.binding, resource.value));
      cacheableResources?.push(resource.value);
    } else if (binding.kind === 'texture') {
      entries.push({ binding: binding.binding, resource });
      if (resource.kind === 'textureView') {
        cacheableResources?.push(resource.value);
      }
    }
  }
  return { entries, cacheableResources };
}

function buildBakeMaterialBindGroup(
  internal: BakeContext,
  cache: DeviceBakeCache,
  materialHandle: number,
  material: MaterialAsset,
  primaryEntityKey: number,
  baked: CachedBakePipeline,
): BindGroup | undefined {
  if (baked.materialBgl === undefined) return undefined;
  const device = internal.rhi.device;
  const { derived } = baked;
  const bgKey = `${materialHandle}:${primaryEntityKey}:${derived.layoutIdentity}`;
  const cached = cache.materialBindGroups.get(bgKey);
  const scratch = cache.bindGroupResourceScratch;
  scratch.length = 0;

  let hasExternal = false;
  let matchesCached = cached !== undefined && cached.layout === baked.materialBgl;
  let resourceIndex = 0;

  const valueMap = new Map<string, MaterialValue>();
  for (const [entryKey, entryVal] of Object.entries(material.values ?? {})) {
    if (entryVal !== null) valueMap.set(entryKey, entryVal);
  }
  const paramDefaults = getParamDefaults(material.parameters);

  // UBO binding (binding 0 when numeric/coordinate fields exist)
  const uboBuffer = getOrUpdateMaterialUbo(
    device,
    cache,
    materialHandle,
    valueMap,
    paramDefaults,
    derived,
  );
  if (uboBuffer !== undefined) {
    if (matchesCached && cached?.resources[resourceIndex] !== uboBuffer) {
      matchesCached = false;
    }
    resourceIndex += 1;
  }

  // Texture & sampler bindings from derived.resourceBindings
  for (let i = 0; i < derived.resourceBindings.length; i += 1) {
    const binding = derived.resourceBindings[i];
    if (binding === undefined || binding.kind === 'storage-buffer') continue;
    const resource = resolveBakeMaterialResource(
      internal,
      cache,
      primaryEntityKey,
      materialHandle,
      derived,
      binding,
      valueMap,
      paramDefaults,
    );
    if (resource === undefined) {
      scratch.length = 0;
      return undefined;
    }
    if (resource.kind === 'externalTexture') {
      hasExternal = true;
      matchesCached = false;
    } else if (matchesCached && cached?.resources[resourceIndex] !== resource.value) {
      matchesCached = false;
    }
    scratch.push(resource);
    resourceIndex += 1;
  }

  if (matchesCached && cached !== undefined && cached.resources.length === resourceIndex) {
    scratch.length = 0;
    return cached.bindGroup;
  }

  const { entries, cacheableResources } = bakeMaterialEntries(
    derived,
    scratch,
    uboBuffer,
    hasExternal,
  );
  scratch.length = 0;

  const bindGroup = device
    .createBindGroup({
      label: `light-function-mat-bg-${materialHandle}`,
      layout: baked.materialBgl,
      entries,
    })
    .unwrap();

  if (cacheableResources !== undefined) {
    cache.materialBindGroups.set(bgKey, {
      layout: baked.materialBgl,
      resources: cacheableResources,
      bindGroup,
    });
  } else {
    cache.materialBindGroups.delete(bgKey);
  }
  return bindGroup;
}

function resolveBakeShaderKey(
  material: MaterialAsset,
  format: LightFunctionAtlasFormat,
  explicitKey: string | undefined,
): string | undefined {
  if (explicitKey !== undefined) return explicitKey;
  const passName = lightFunctionBakePassName(format);
  const pass = material.passes?.find((p) => p.name === passName);
  if (pass !== undefined) {
    return runtimeMaterialShaderId(pass.program.module, pass.name);
  }
  return undefined;
}

function findBakeMaterialArtifact(internal: BakeContext, shaderKey: string) {
  const result = internal.registry.shaderRegistry?.findMaterialArtifact(shaderKey);
  return result?.ok ? result.value : undefined;
}

function bakeParameterSchema(
  material: MaterialAsset,
  schema: readonly ParamSchemaEntry[] | undefined,
  shaderKey: string,
): readonly ParamSchemaEntry[] {
  if (schema !== undefined && schema.length > 0) return schema;
  const parameters = material.parameters;
  if (parameters === undefined || parameters.length === 0) return [];
  const projected = projectMaterialParameterSchema(
    parameters,
    shaderKey,
    'runtime',
    material.staticSwitches,
  );
  return projected.ok ? projected.value : [];
}

function getOrCreateBakePipeline(
  internal: BakeContext,
  cache: DeviceBakeCache,
  format: LightFunctionAtlasFormat,
  group0Bgl: BindGroupLayout,
  material: MaterialAsset,
  shaderKey: string,
): CachedBakePipeline | undefined {
  const lookup = findBakeMaterialArtifact(internal, shaderKey);
  if (lookup === undefined) return undefined;

  const artifact = lookup;
  const fastKey = `${format}|${shaderKey}`;
  const fastHit = cache.pipelinesByShader.get(fastKey);
  if (
    fastHit !== undefined &&
    fastHit.artifactRef === artifact &&
    ((artifact.paramSchema?.length ?? 0) > 0 ||
      (fastHit.parametersRef === material.parameters &&
        fastHit.staticSwitchesRef === material.staticSwitches))
  ) {
    return fastHit;
  }

  const paramSchema = bakeParameterSchema(material, artifact.paramSchema, shaderKey);
  const derived = derive(paramSchema);
  const cacheKey = `${format}|${shaderKey}|${derived.layoutIdentity}`;
  const existing = cache.pipelines.get(cacheKey);
  if (existing !== undefined) {
    if (existing.artifactRef === artifact) {
      cache.pipelinesByShader.set(fastKey, existing);
    }
    return existing;
  }

  const device = internal.rhi.device;
  const moduleRes = internal.rhi.createShaderModule(device, {
    label: `light-function-bake-sm-${shaderKey}`,
    code: artifact.source,
  });
  if (!moduleRes.ok) return undefined;

  const materialBgl =
    derived.bglEntries.length > 0
      ? device
          .createBindGroupLayout({
            label: `light-function-bake-mat-bgl-${derived.layoutIdentity}`,
            entries: derived.bglEntries as GPUBindGroupLayoutEntry[],
          })
          .unwrap()
      : undefined;

  const pipelineLayout = device
    .createPipelineLayout({
      label: `light-function-bake-pl-${format}`,
      bindGroupLayouts: materialBgl === undefined ? [group0Bgl] : [group0Bgl, materialBgl],
    })
    .unwrap();

  const pipelineRes = device.createRenderPipeline({
    label: `light-function-bake-pso-${format}-${shaderKey}`,
    layout: pipelineLayout,
    vertex: {
      module: moduleRes.value,
      entryPoint: 'vs_main',
      buffers: [],
    },
    fragment: {
      module: moduleRes.value,
      entryPoint: 'fs_main',
      targets: [{ format }],
    },
    primitive: {
      topology: 'triangle-list',
      cullMode: 'none',
    },
  });
  if (!pipelineRes.ok) return undefined;

  const created: CachedBakePipeline = {
    pipeline: pipelineRes.value,
    materialBgl,
    derived,
    paramSchema,
    artifactRef: artifact,
    parametersRef: material.parameters,
    staticSwitchesRef: material.staticSwitches,
  };
  cache.pipelines.set(cacheKey, created);
  cache.pipelinesByShader.set(fastKey, created);
  return created;
}

/** Whether `light-function-atlas-bake` should execute on this frame/view. */

export interface PreparedAtlasBakeDraw {
  readonly slot: LightFunctionAtlasBakeSlot;
  readonly uniformIndex: number;
  readonly pipeline: RenderPipeline;
  readonly materialBindings: BindGroup | undefined;
}

export function prepareAtlasBakeDraws(
  context: BakeContext,
  plan: LightFunctionAtlasFramePlan,
  group0: BindGroupLayout,
  draws: PreparedAtlasBakeDraw[],
): void {
  const cache = getDeviceBakeCache(context.rhi.device);
  draws.length = 0;
  for (const [index, slot] of plan.slotsToBake.entries()) {
    const resolved = runtimeAssets(context.registry).resolveAsset<MaterialAsset>(
      slot.materialHandle as AssetHandle<'material'>,
    );
    if (!resolved.ok || resolved.value.kind !== 'material') continue;
    const material = resolved.value;
    const key = resolveBakeShaderKey(material, plan.format, slot.bakeShaderKey);
    if (key === undefined) continue;
    const baked = getOrCreateBakePipeline(context, cache, plan.format, group0, material, key);
    if (baked === undefined) continue;
    const materialBindings = buildBakeMaterialBindGroup(
      context,
      cache,
      slot.materialHandle,
      material,
      slot.primaryEntityKey,
      baked,
    );
    if (baked.materialBgl !== undefined && materialBindings === undefined) continue;
    draws.push({ slot, uniformIndex: index, pipeline: baked.pipeline, materialBindings });
  }
}
