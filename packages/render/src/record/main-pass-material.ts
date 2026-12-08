import type { DynamicTextureStore } from '@forgeax/engine-assets-runtime';
import { videoSourceExtent } from '@forgeax/engine-graphics-extras';
import {
  type BindGroup,
  type BindGroupEntry,
  type BindGroupLayout,
  type Buffer,
  type RenderPipeline,
  type RhiBindingResource,
  RhiError,
  type Sampler,
  type TextureView,
} from '@forgeax/engine-rhi';
import {
  DEFAULT_MSDF_TEXT_PARAM_SCHEMA,
  DEFAULT_SPRITE_PARAM_SCHEMA,
  DEFAULT_UNLIT_PARAM_SCHEMA,
  type PipelineGroup2Contract,
  STANDARD_DIRECT_DFG_LUT_BINDING,
  STANDARD_PHYSICAL_TEXTURE_FIELDS,
  STANDARD_PIPELINE_PARAM_SCHEMA,
  STANDARD_SHARED_TRANSMISSION_SLOTS,
} from '@forgeax/engine-shader';
import {
  type AssetHandle,
  derive,
  getAdmittedParamSchemaInterface,
  type ImageError,
  type MaterialRenderState,
  type ParamSchemaEntry,
  type PrimitiveTopology,
  type SamplerAsset,
  type SampledTextureAsset as TextureAsset,
} from '@forgeax/engine-types';
import { bgBuf, bgSamp, bgView, getOrInit } from '../assembly/bgl-helpers';
import {
  standardTransmissionAdmission,
  transmissionBackdropAvailable,
} from '../assembly/device-feature-admission';
import { meshSsboBuffer } from '../assembly/mesh-ssbo-grow';
import { getOrCreateDirectDfgLut } from '../device/direct-dfg-lut';
import type { GpuResidencyCache } from '../device/gpu-residency';
import { VideoUploadUnsupportedError } from '../errors/render';
import {
  isRenderFeatureTextureSource,
  type RenderFeatureTextureSource,
} from '../features/feature-texture-source';
import { GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import type { IblPrecomputeOutput } from '../ibl/IblPipelineCache';
import { SKY_SH_BYTES } from '../ibl/sky-sh';
import {
  assembleLitMaterialEntries,
  assembleMaterialWithSkylightEntries,
  type SkylightBindGroupResources,
  type SkylightFallback,
  type SurfaceMediumBindGroupResources,
  skylightBindGroupResources,
  skylightGroundLane,
  type TextureInjectionResource,
  type WaterFluidBindGroupResources,
} from '../ibl/skylight-bind-group';
import { derivedRenderState } from '../material-render-state';
import { materialResource } from '../material-resource';
import { materialSourceScope } from '../material-source';
import { writeMaterialTextureCoordinateRecord } from '../material-texture-coordinates';
import {
  isCanonicalStandardPbrMaterialShader,
  isStandardPbrMaterialShader,
  materialUsesLitSceneInputs,
  materialUsesSurfaceSceneInputs,
  omittedStandardMaterialBindings,
  physicalTextureFields,
  programDeclaresTransmissionBackdrop,
  projectedStandardMaterialLayout,
  projectMaterialLayoutEntries,
  sharedMaterialBindingDeclarations,
  standardInputField,
} from '../pbr-pipeline';
import { type RenderResourceScope, renderAssetRevision } from '../publication/resource-scope';
import type { PrimitiveReflection } from '../reflection/primitive-bindings';
import { deriveTextureUvScale } from '../render-data';
import type { MaterialSnapshot, SkylightSnapshot } from '../render-system-extract';
import { CapturedSceneTransform, type ScenePoseStorage } from '../scene/captured-transform';
import { resolveTargetEnvironment } from '../targets/environment';
import {
  type RenderTargetMaterialSourceBinding,
  resolveRenderTargetMaterialSource,
} from '../targets/material-source';
import {
  type CanvasSourceSlot,
  type CanvasTextureSource,
  canvasSourceSlot,
  isCanvasTextureSource,
} from '../textures/canvas-texture';
import { isExternalTextureSource } from '../textures/external-texture';
import { renderTextureSourceKey } from '../textures/source-token';
import { recordContext } from '../world/view-record-context';
import type {
  BindGroupCounts,
  CanvasFieldBinding,
  MaterialBgAssemblyCacheEntry,
  MaterialBindingSources,
  RenderFrameState,
} from './frame-snapshot';
import {
  type GraphBindingViews,
  graphBindingViewsCurrent,
  materialBindingViewsCurrent,
  sameGraphBindingViews,
} from './graph-binding-views';
import { unwrapRhi } from './helpers';
import type { MaterialBgAssemblyCache } from './material-bg-assembly-cache';
import { materialBindingUniformResources, prepareMaterialUniform } from './material-uniforms';
import {
  type _InternalRenderPipelineContext,
  type PipelineState,
  type RasterMaterialLayout,
  type RenderSystemRuntime,
  STANDARD_PBR_UBO_SIZE,
} from './render-context';
import {
  PLANAR_REFLECTION_DISABLED_UNIFORM_OFFSET,
  PLANAR_REFLECTION_UNIFORM_OFFSET,
} from './view-ubo';

/**
 * Resolve the group(2) resource layout from the material shader contract.
 * Standard clustered PBR consumes the unified cluster bind group; every other
 * material consumes the ordinary mesh bind group. Missing ordinary resources
 * remain missing so the caller can skip the draw rather than violate layout
 * compatibility by binding a cluster group.
 */
export function selectMaterialGroup2(
  clusterGroup: BindGroup | null,
  meshGroup: BindGroup | null,
  group2Contract: PipelineGroup2Contract,
): BindGroup | null {
  if (group2Contract === 'cluster') return clusterGroup;
  if (group2Contract === 'mesh') return meshGroup;
  return null;
}

// Only owner-admitted schemas retain field lookup; Types owns mutable layout validation.
interface MaterialTextureProjection {
  readonly parametersByName: ReadonlyMap<string, ParamSchemaEntry>;
  readonly textureFields: readonly string[];
  readonly storageCount: number;
  readonly samplerBindings: ReadonlyMap<string, number> | undefined;
  readonly physicalFields: readonly string[];
  readonly standardUserFields: readonly string[];
  readonly parameterTypes: ReadonlyMap<string, ParamSchemaEntry['type']>;
}

const MATERIAL_TEXTURE_PROJECTION_CACHE = new WeakMap<
  ReturnType<typeof derive>,
  MaterialTextureProjection
>();

function materialTextureProjection(schema: readonly ParamSchemaEntry[]) {
  const derived = getAdmittedParamSchemaInterface(schema);
  if (derived === undefined) return undefined;
  return getOrInit(MATERIAL_TEXTURE_PROJECTION_CACHE, derived, () => {
    const textureFields = Object.freeze([...derived.textureFieldNames]);
    const physicalFields = Object.freeze([...physicalTextureFields(schema)]);
    const physicalNames = new Set(physicalFields);
    const storageCount = storageBindingCount(derived);
    let samplerBindings: Map<string, number> | undefined;
    if (storageCount > 0) {
      samplerBindings = new Map();
      for (const r of derived.resourceBindings)
        if (r.kind === 'sampler' && r.parameter !== undefined && !samplerBindings.has(r.parameter))
          samplerBindings.set(r.parameter, r.binding);
    }
    return {
      storageCount,
      samplerBindings,
      parametersByName: new Map(schema.map((entry) => [entry.name, entry])),
      parameterTypes: derived.parameterTypes,
      textureFields,
      physicalFields,
      standardUserFields: Object.freeze(textureFields.filter((f) => !physicalNames.has(f))),
    };
  });
}

function parameterByName(
  schema: readonly ParamSchemaEntry[] | undefined,
  field: string | undefined,
  projection = schema === undefined ? undefined : materialTextureProjection(schema),
) {
  if (schema === undefined || field === undefined) return undefined;
  return projection === undefined
    ? schema.find((entry) => entry.name === field)
    : projection.parametersByName.get(field);
}

/** Keep line primitives visible when sharing a depth plane with filled geometry. */
export function geometryRenderStateForTopology(
  topology: PrimitiveTopology,
  renderState: MaterialRenderState | undefined,
): MaterialRenderState | undefined {
  if (topology !== 'line-list' && topology !== 'line-strip') return renderState;
  return derivedRenderState(renderState, 'line', lineRenderState);
}

const lineRenderState = (renderState: MaterialRenderState | undefined): MaterialRenderState => ({
  ...renderState,
  depthWriteEnabled: false,
  depthCompare: 'less-equal',
});

export function selectGeometryPipeline(
  pipelineState: Pick<
    PipelineState,
    'unlitPipeline' | 'unlitPipelineHdr' | 'unlitPipelineMsaa' | 'unlitPipelineHdrMsaa'
  >,
  tonemapActive: boolean,
  msaaActive: boolean,
): RenderPipeline | null {
  return tonemapActive
    ? msaaActive
      ? pipelineState.unlitPipelineHdrMsaa
      : pipelineState.unlitPipelineHdr
    : msaaActive
      ? pipelineState.unlitPipelineMsaa
      : pipelineState.unlitPipeline;
}

function isImageError(error: unknown): error is ImageError {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' && code.startsWith('image-');
}

export function residentTextureView(
  world: RenderResourceScope,
  store: GpuResidencyCache,
  runtime: RenderSystemRuntime,
  handle: AssetHandle<'texture' | 'gpu-texture'>,
): TextureView | undefined {
  const podRes = world.resolveAsset<TextureAsset>(handle);
  if (!podRes.ok) return undefined;
  const residentRes = store.ensureResident(handle, podRes.value, world);
  if (!residentRes.ok) {
    if (residentRes.error instanceof RhiError || isImageError(residentRes.error)) {
      runtime.errorRegistry.fire(residentRes.error);
    }
    return undefined;
  }
  return store.getTextureGpuView(handle, world);
}

export function residentSampler(
  world: RenderResourceScope,
  store: GpuResidencyCache,
  runtime: RenderSystemRuntime,
  handle: AssetHandle<'sampler'>,
  reportError = true,
): Sampler | undefined {
  const podRes = world.resolveAsset<SamplerAsset>(handle);
  if (!podRes.ok) return undefined;
  const residentRes = store.ensureSamplerResident(handle, podRes.value, world);
  if (!residentRes.ok) {
    if (reportError) runtime.errorRegistry.fire(residentRes.error);
    return undefined;
  }
  return residentRes.value;
}

const VIDEO_UPLOAD_FAILURE_EPISODES = new WeakMap<DynamicTextureStore, Map<number, Set<number>>>();

function markVideoUploadFailureEpisode(
  store: DynamicTextureStore,
  entityKey: number,
  clip: AssetHandle<'video'>,
): boolean {
  const episodes = getOrInit(
    getOrInit(VIDEO_UPLOAD_FAILURE_EPISODES, store, () => new Map<number, Set<number>>()),
    entityKey,
    () => new Set<number>(),
  );
  const clipId = Number(clip);
  if (episodes.has(clipId)) return false;
  episodes.add(clipId);
  return true;
}

function clearVideoUploadFailureEpisode(
  store: DynamicTextureStore,
  entityKey: number,
  clip: AssetHandle<'video'>,
): void {
  const clips = VIDEO_UPLOAD_FAILURE_EPISODES.get(store);
  const episodes = clips?.get(entityKey);
  if (episodes === undefined) return;
  episodes.delete(Number(clip));
  if (episodes.size === 0) clips?.delete(entityKey);
  if (clips?.size === 0) VIDEO_UPLOAD_FAILURE_EPISODES.delete(store);
}

/** Copy path for one VideoPlayer field, preserving top-left image origin. */
export function videoTextureView(
  world: RenderResourceScope,
  store: DynamicTextureStore | undefined,
  runtime: RenderSystemRuntime,
  entityKey: number,
  clip: AssetHandle<'video'>,
): TextureView | undefined {
  if (store === undefined) return undefined;
  const element = world.videoFrame(entityKey, clip);
  if (element === undefined) {
    if (markVideoUploadFailureEpisode(store, entityKey, clip)) {
      runtime.errorRegistry.fire(new VideoUploadUnsupportedError());
    }
    return store.getView(clip);
  }
  const extent = videoSourceExtent(element);
  if (extent === undefined) return store.getView(clip);
  const uploaded = store.uploadFrame(clip, element, extent.width, extent.height, { flipY: false });
  if (uploaded === undefined) return store.getView(clip);
  if (!uploaded.ok) {
    runtime.errorRegistry.fire(uploaded.error);
    return store.getView(clip);
  }
  clearVideoUploadFailureEpisode(store, entityKey, clip);
  return uploaded.value;
}

/** Binding for one VideoPlayer field: zero-copy external import when available, else copy path. */
export function videoBindingResource(
  world: RenderResourceScope,
  runtime: RenderSystemRuntime,
  entityKey: number,
  clip: AssetHandle<'video'>,
  highPerfAvailable: boolean,
  slotExternal: boolean,
): RhiBindingResource | undefined {
  if (slotExternal && highPerfAvailable && runtime.externalTextures !== undefined) {
    const element = world.videoFrame(entityKey, clip);
    const external =
      element !== undefined && videoSourceExtent(element) !== undefined
        ? runtime.externalTextures.importVideoFrame(element)
        : undefined;
    if (external !== undefined) {
      if (runtime.dynamicTextureStore !== undefined)
        clearVideoUploadFailureEpisode(runtime.dynamicTextureStore, entityKey, clip);
      return { kind: 'externalTexture', value: external };
    }
  }
  const view = videoTextureView(world, runtime.dynamicTextureStore, runtime, entityKey, clip);
  return view === undefined ? undefined : { kind: 'textureView', value: view };
}

export const BUILTIN_USER_REGION_TEXTURE_FIELDS: readonly string[] = [
  ...derive(STANDARD_PIPELINE_PARAM_SCHEMA).textureFieldNames,
];

const LEGACY_MATERIAL_TEXTURE_SCALE_OFFSET = 80;
const LEGACY_MATERIAL_TEXTURE_SCALE_FIELDS = [
  'baseColorTexture',
  'metallicRoughnessTexture',
  'normalTexture',
  'emissiveTexture',
  'occlusionTexture',
] as const;
const IDENTITY_TEXTURE_SCALE: readonly [number, number] = Object.freeze([1, 1]);
const DEFAULT_LEGACY_TEXTURE_SCALES = new Float32Array([1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);

/** Derives the logical-content UV scale for an uploaded material texture. */
export function materialTextureUvScale(
  texture: Pick<TextureAsset, 'shape' | 'format'> | undefined,
): readonly [number, number] {
  if (texture === undefined) return [1, 1];
  return deriveTextureUvScale(
    texture.format,
    texture.shape.extent.width,
    texture.shape.extent.height,
  );
}

function materialTextureForField(
  material: MaterialSnapshot,
  field: string | undefined,
): AssetHandle<'texture' | 'gpu-texture'> | undefined {
  if (field === 'emissiveTexture') return material.emissiveTexture;
  if (field === 'occlusionTexture') return material.occlusionTexture;
  return field === undefined ? undefined : material.textureHandles?.get(field);
}

function textureUvScaleForField(
  world: RenderResourceScope,
  material: MaterialSnapshot,
  field: string,
): readonly [number, number] {
  const handle = materialTextureForField(material, field);
  const resolved = handle === undefined ? undefined : world.resolveAsset<TextureAsset>(handle);
  return resolved?.ok === true ? materialTextureUvScale(resolved.value) : IDENTITY_TEXTURE_SCALE;
}

/** Resolve a renderer-local target source without entering AssetRegistry. */
export function materialRenderTargetSourceForField(
  material: MaterialSnapshot,
  field: string,
  resolveSource?: RenderSystemRuntime['resolveRenderTargetTextureSource'],
): RenderTargetMaterialSourceBinding | undefined {
  const source = material.textureSources?.get(field);
  return source === undefined ||
    source.source === 'feature' ||
    isCanvasTextureSource(source) ||
    isExternalTextureSource(source)
    ? undefined
    : resolveSource === undefined
      ? resolveRenderTargetMaterialSource(source)
      : resolveSource(source);
}

function resolveCanvasView(
  source: CanvasTextureSource,
  localSlot: CanvasSourceSlot | undefined,
  world: RenderResourceScope,
  runtime: RenderSystemRuntime,
  binding?: CanvasFieldBinding,
): TextureView | undefined {
  const store = runtime.dynamicTextureStore;
  if (store === undefined) return undefined;
  const local = localSlot?.state;
  let key: object;
  let image: HTMLCanvasElement | OffscreenCanvas | VideoFrame;
  let width: number;
  let height: number;
  let version: number;
  let flipY: boolean;
  let signal: AbortSignal;
  if (local !== undefined) {
    key = local;
    image = local.snapshot?.frame ?? local.canvas;
    width = local.snapshot?.width ?? local.canvas.width;
    height = local.snapshot?.height ?? local.canvas.height;
    version = local.version;
    flipY = local.flipY;
    signal = local.lifetime.signal;
  } else {
    const published = world.canvasFrame?.(
      binding?.publicationKey ?? renderTextureSourceKey(source),
    );
    if (published === undefined) return undefined;
    if (published.frame === undefined) return store.getView(published.key);
    key = published.key;
    image = published.frame;
    width = published.frame.displayWidth;
    height = published.frame.displayHeight;
    version = published.version;
    flipY = published.flipY;
    signal = published.signal;
  }
  const uploaded = store.uploadCanvasFrame(
    key,
    image,
    width,
    height,
    version,
    flipY,
    signal,
    binding?.view,
  );
  if (uploaded === undefined && binding !== undefined) return undefined;
  if (uploaded !== undefined && !uploaded.ok) runtime.errorRegistry.fire(uploaded.error);
  return uploaded?.ok ? uploaded.value : store.getView(key);
}

/**
 * Appends the engine-owned scale for every built-in material texture binding.
 * Asset dimensions remain logical; this is the sole record-stage projection
 * from a bound texture asset to its shader sampling coordinates.
 */
type MaterialUboPayload = ArrayBuffer | Uint8Array | Float32Array;

function materialUboFloatView(payload: MaterialUboPayload): Float32Array {
  if (payload instanceof Float32Array) return payload;
  return payload instanceof Uint8Array
    ? new Float32Array(payload.buffer, payload.byteOffset, payload.byteLength / 4)
    : new Float32Array(payload);
}

function materialUboDataView(payload: MaterialUboPayload): DataView {
  return payload instanceof ArrayBuffer
    ? new DataView(payload)
    : new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
}

const materialNumericViews = new WeakMap<Float32Array, DataView>();
function materialNumericView(payload: MaterialUboPayload): DataView {
  return payload instanceof Float32Array
    ? getOrInit(
        materialNumericViews,
        payload,
        () => new DataView(payload.buffer, payload.byteOffset, payload.byteLength),
      )
    : materialUboDataView(payload);
}

const FLOAT_NUMERIC_PARAM_TYPES = new Set(['f32', 'vec2', 'vec3', 'vec4', 'color']);

/** Write one schema value with the scalar type's actual WGSL bit encoding. */
function writeNumericParamValue(
  view: DataView,
  entry: { readonly offset: number; readonly size: number; readonly type: string },
  value: number | readonly number[],
): void {
  if (entry.type === 'i32' || entry.type === 'u32') {
    const component = typeof value === 'number' ? value : value[0];
    if (typeof component !== 'number') return;
    if (entry.type === 'i32') view.setInt32(entry.offset, component, true);
    else view.setUint32(entry.offset, component, true);
    return;
  }
  if (!FLOAT_NUMERIC_PARAM_TYPES.has(entry.type)) return;
  if (typeof value === 'number') {
    view.setFloat32(entry.offset, value, true);
    return;
  }
  const writeCount = Math.min(value.length, entry.size / 4);
  for (let index = 0; index < writeCount; index += 1) {
    const component = value[index];
    if (typeof component === 'number') view.setFloat32(entry.offset + index * 4, component, true);
  }
}

export function applyMaterialTextureUvScales(
  payload: MaterialUboPayload,
  material: MaterialSnapshot,
  world: RenderResourceScope,
): void {
  const f32 = materialUboFloatView(payload);
  const coordinateSchema = materialParameterSchema(material);
  if (coordinateSchema !== undefined) {
    for (const record of derive(coordinateSchema, STANDARD_PIPELINE_PARAM_SCHEMA)
      .coordinateRecords) {
      writeMaterialTextureCoordinateRecord(
        f32,
        record.offset / 4,
        material.textureCoordinates?.get(record.parameter),
        textureUvScaleForField(world, material, record.parameter),
      );
    }
    return;
  }
  const textureScaleOffset = LEGACY_MATERIAL_TEXTURE_SCALE_OFFSET / 4;
  if (
    material.textureCoordinates === undefined &&
    material.textureHandles === undefined &&
    material.videoTextureFields === undefined &&
    material.baseColorTexture === undefined &&
    material.metallicRoughnessTexture === undefined &&
    material.normalTexture === undefined &&
    material.emissiveTexture === undefined &&
    material.occlusionTexture === undefined
  ) {
    f32.set(DEFAULT_LEGACY_TEXTURE_SCALES, textureScaleOffset);
    return;
  }
  for (let index = 0; index < LEGACY_MATERIAL_TEXTURE_SCALE_FIELDS.length; index++) {
    const field = LEGACY_MATERIAL_TEXTURE_SCALE_FIELDS[index];
    if (field === undefined) continue;
    const scale = textureUvScaleForField(world, material, field);
    const offset = textureScaleOffset + index * 2;
    f32[offset] = scale[0];
    f32[offset + 1] = scale[1];
  }
}

const BUILTIN_MATERIAL_SCHEMAS: Readonly<Record<string, readonly ParamSchemaEntry[]>> = {
  'forgeax::default-unlit': DEFAULT_UNLIT_PARAM_SCHEMA,
  'forgeax::sprite': DEFAULT_SPRITE_PARAM_SCHEMA,
  'forgeax::sprite-lit': DEFAULT_SPRITE_PARAM_SCHEMA,
  'forgeax::msdf-text': DEFAULT_MSDF_TEXT_PARAM_SCHEMA,
};

function materialParameterSchema(
  material: MaterialSnapshot,
): readonly ParamSchemaEntry[] | undefined {
  if (material.materialParamSchema !== undefined && material.materialParamSchema.length > 0) {
    return material.materialParamSchema;
  }
  if (isStandardPbrMaterialShader(material.materialShaderId)) return STANDARD_PIPELINE_PARAM_SCHEMA;
  return material.materialShaderId === undefined
    ? undefined
    : BUILTIN_MATERIAL_SCHEMAS[material.materialShaderId];
}

export function userRegionTextureFieldOrder(
  schema: Parameters<typeof derive>[0] | undefined,
): readonly string[] {
  if (schema === undefined) return BUILTIN_USER_REGION_TEXTURE_FIELDS;
  const admitted = materialTextureProjection(schema);
  return admitted?.textureFields ?? [...derive(schema).textureFieldNames];
}

const TARGET_VIEW_DIMENSION_FOR_PARAMETER: Readonly<Record<string, string>> = {
  texture2d: '2d',
  texture_cube: 'cube',
  texture3d: '3d',
  texture2d_array: '2d-array',
};

export function renderTargetSourceFitsParameter(
  binding: RenderTargetMaterialSourceBinding,
  field: string | undefined,
  schema?: readonly ParamSchemaEntry[],
): boolean {
  return renderTargetSourceFitsParameterType(binding, parameterByName(schema, field)?.type);
}

function renderTargetSourceFitsParameterType(
  binding: RenderTargetMaterialSourceBinding,
  type: ParamSchemaEntry['type'] | undefined,
): boolean {
  const expected = type === undefined ? undefined : TARGET_VIEW_DIMENSION_FOR_PARAMETER[type];
  return expected === undefined || expected === binding.view.dimension;
}

export function defaultViewForUserRegionField(
  field: string,
  pipelineState: PipelineState,
  schema?: readonly ParamSchemaEntry[],
): TextureView {
  return defaultViewForParameter(field, pipelineState, parameterByName(schema, field));
}

function defaultViewForParameter(
  field: string,
  pipelineState: PipelineState,
  parameter: ParamSchemaEntry | undefined,
): TextureView {
  if (parameter?.type === 'texture_cube') {
    return pipelineState.skylightFallback?.irradianceView ?? pipelineState.defaultWhiteTextureView;
  }
  if (parameter?.type === 'texture3d') {
    return pipelineState.defaultWhite3dTextureView ?? pipelineState.defaultWhiteTextureView;
  }
  if (parameter?.type === 'texture2d_array') {
    return pipelineState.defaultWhite2dArrayTextureView ?? pipelineState.defaultWhiteTextureView;
  }
  if (field === 'normalTexture') return pipelineState.defaultNormalTextureView;
  if (field === 'baseColorTexture') return pipelineState.fallbackTextureView;
  if (field === 'anisotropyTexture') {
    return pipelineState.defaultAnisotropyTextureView ?? pipelineState.defaultNormalTextureView;
  }
  return pipelineState.defaultWhiteTextureView;
}

/** Once-per-renderable detection of Transform.scale below the four 9-slice corner anchors. */
export function detectNineSliceScaleTooSmall(
  transformWorld: ScenePoseStorage,
  slices: readonly [number, number, number, number],
  renderableIndex: number,
  seenIndices: Set<number>,
  metrics: { increment(name: string): void },
): void {
  if (slices[0] === 0 && slices[1] === 0 && slices[2] === 0 && slices[3] === 0) return;
  const world = CapturedSceneTransform.column(transformWorld);
  const at = CapturedSceneTransform.offset(transformWorld);
  const sx = Math.hypot(world[at] ?? 1, world[at + 1] ?? 0, world[at + 2] ?? 0);
  const sy = Math.hypot(world[at + 4] ?? 0, world[at + 5] ?? 1, world[at + 6] ?? 0);
  if (
    (sx < Math.abs(slices[0]) + Math.abs(slices[2]) ||
      sy < Math.abs(slices[1]) + Math.abs(slices[3])) &&
    !seenIndices.has(renderableIndex)
  ) {
    seenIndices.add(renderableIndex);
    metrics.increment('nineslice.scale-too-small');
  }
}

/** Build one max-sized, schema-driven Standard material UBO payload. */
export function buildPbrMaterialUboPayload(material: MaterialSnapshot): Uint8Array {
  const bytes = Math.max(
    STANDARD_PBR_UBO_SIZE,
    derive(material.materialParamSchema ?? []).uboLayout.totalBytes,
  );
  const buf = new Uint8Array(bytes);
  writePbrMaterialUboPayload(buf, material);
  return buf;
}

const UNIT_MATERIAL_VEC3: readonly number[] = Object.freeze([1, 1, 1]);
const UNIT_MATERIAL_VEC2: readonly number[] = Object.freeze([1, 1]);
const ZERO_MATERIAL_VEC3: readonly number[] = Object.freeze([0, 0, 0]);

function materialNumericFallback(
  material: MaterialSnapshot,
  name: string,
  entry: { readonly name: string; readonly default?: unknown },
): unknown {
  switch (name) {
    case 'metallic':
      return material.metallic;
    case 'roughness':
      return material.roughness;
    case 'specularColor':
      return material.specularColor ?? UNIT_MATERIAL_VEC3;
    case 'normalScale':
      return material.normalScale ?? UNIT_MATERIAL_VEC2;
    case 'emissive':
      return material.emissive ?? ZERO_MATERIAL_VEC3;
    case 'emissiveIntensity':
      return material.emissiveIntensity ?? entry.default;
    case 'occlusionStrength':
      return material.occlusionStrength ?? 1;
    default:
      return entry.default;
  }
}

const BASE_COLOR_FALLBACK: [number, number, number, number] = [1, 1, 1, 1];

function schemaNumericDefault(
  schema: readonly ParamSchemaEntry[],
  name: string,
  parametersByName: ReadonlyMap<string, ParamSchemaEntry> | undefined,
): number | readonly number[] | undefined {
  const schemaEntry =
    parametersByName === undefined
      ? schema.find((item) => item.name === name)
      : parametersByName.get(name);
  const value =
    schemaEntry !== undefined && 'default' in schemaEntry ? schemaEntry.default : undefined;
  return typeof value === 'number' || Array.isArray(value)
    ? (value as number | readonly number[])
    : undefined;
}

/** Write the standard material payload into caller-owned storage. */
export function writePbrMaterialUboPayload(
  buf: Uint8Array | Float32Array,
  material: MaterialSnapshot,
  view?: DataView,
  parameters = material.paramSnapshot,
): ReturnType<typeof derive> {
  if (buf.byteLength < STANDARD_PBR_UBO_SIZE) {
    throw new RangeError(
      `writePbrMaterialUboPayload: expected at least ${STANDARD_PBR_UBO_SIZE} bytes, got ${buf.byteLength}`,
    );
  }
  buf.fill(0);
  const dataView = view ?? materialNumericView(buf);
  const schema = materialParameterSchema(material) ?? STANDARD_PIPELINE_PARAM_SCHEMA;
  const derived = derive(schema, STANDARD_PIPELINE_PARAM_SCHEMA);
  const parametersByName = materialTextureProjection(schema)?.parametersByName;
  for (const entry of derived.uboLayout.entries) {
    let value: unknown = parameters?.[entry.name];
    if (value === undefined || value === null) {
      if (entry.name === 'baseColor') {
        BASE_COLOR_FALLBACK[0] = material.baseColor[0] ?? 1;
        BASE_COLOR_FALLBACK[1] = material.baseColor[1] ?? 1;
        BASE_COLOR_FALLBACK[2] = material.baseColor[2] ?? 1;
        writeNumericParamValue(dataView, entry, BASE_COLOR_FALLBACK);
        continue;
      }
      const schemaEntry =
        (parametersByName === undefined
          ? schema.find((item) => item.name === entry.name)
          : parametersByName.get(entry.name)) ?? entry;
      value = materialNumericFallback(material, entry.name, schemaEntry);
    }
    if (typeof value === 'number') {
      writeNumericParamValue(dataView, entry, value);
    } else if (Array.isArray(value)) {
      if (value.length < entry.size / 4) {
        const declared = schemaNumericDefault(schema, entry.name, parametersByName);
        if (Array.isArray(declared)) writeNumericParamValue(dataView, entry, declared);
      }
      writeNumericParamValue(dataView, entry, value);
    }
  }
  return derived;
}

/** Generic std140 UBO overlay writer driven by `derive(paramSchema).uboLayout.entries`. */
export function applyParamSnapshotToUbo(
  payload: MaterialUboPayload,
  paramSchema: readonly ParamSchemaEntry[] | undefined,
  paramSnapshot:
    | Readonly<Record<string, number | readonly number[] | string | undefined>>
    | undefined,
  view?: DataView,
): void {
  if (paramSchema === undefined || paramSnapshot === undefined) return;
  writeMaterialUniformValues(
    view ?? materialNumericView(payload),
    derive(paramSchema).uboLayout,
    paramSnapshot,
  );
}

/** Write precisely the layout whose identity was reserved for these parameters. */
export function writeMaterialUniformValues(
  dataView: DataView,
  uboLayout: ReturnType<typeof derive>['uboLayout'],
  paramSnapshot: Readonly<Record<string, number | readonly number[] | string | undefined>>,
): void {
  for (const entry of uboLayout.entries) {
    const value = paramSnapshot[entry.name];
    if (typeof value === 'number' || Array.isArray(value)) {
      writeNumericParamValue(dataView, entry, value as number | readonly number[]);
    }
  }
}

/** Seed a schema-driven UBO with the defaults declared by its numeric contract. */
export function applyParamSchemaDefaultsToUbo(
  payload: MaterialUboPayload,
  paramSchema: readonly ParamSchemaEntry[] | undefined,
): void {
  if (paramSchema !== undefined) writePreparedMaterialUbo(payload, paramSchema, undefined);
}

/** Seed defaults and apply prepared material linear values in one walk. */
export function writePreparedMaterialUbo(
  payload: MaterialUboPayload,
  paramSchema: readonly ParamSchemaEntry[],
  values: Parameters<typeof applyParamSnapshotToUbo>[2],
): void {
  const layout = (getAdmittedParamSchemaInterface(paramSchema) ?? derive(paramSchema)).uboLayout;
  const view = materialUboDataView(payload);
  const parameters = materialTextureProjection(paramSchema)?.parametersByName;
  for (const entry of layout.entries) {
    const value = values?.[entry.name];
    if (
      typeof value === 'number' &&
      (entry.type === 'f32' || entry.type === 'i32' || entry.type === 'u32')
    ) {
      writeNumericParamValue(view, entry, value);
      continue;
    }
    const fallback = schemaNumericDefault(paramSchema, entry.name, parameters);
    if (fallback !== undefined) writeNumericParamValue(view, entry, fallback);
    if (typeof value === 'number' || Array.isArray(value))
      writeNumericParamValue(view, entry, value as number | readonly number[]);
  }
}

/** Shared per-submesh material bind-group assembly dependencies. */
export interface PerSubmeshMaterialBgDeps {
  readonly graphViews?: GraphBindingViews;
  readonly planarReflectionView?: TextureView;
  readonly runtime: RenderSystemRuntime;
  readonly pipelineState: PipelineState;
  readonly world: RenderResourceScope;
  readonly store: GpuResidencyCache;
  readonly materialSlice: number;
  readonly videoHighPerfAvailable: boolean;
  readonly skylightResources: SkylightBindGroupResources;
  /** Pure reads of the actual scene/environment owners, detached from the recording frame. */
  readonly bindingSceneCurrent?: (
    skylight: SkylightBindGroupResources,
    probeIndex: number | undefined,
    planar: boolean,
  ) => boolean;
  readonly resolveRenderTargetTextureSource?: RenderSystemRuntime['resolveRenderTargetTextureSource'];
  readonly resolveFeatureTextureSource?: (name: string) => TextureView | undefined;
  readonly resolveReflectionProbeResources?: (
    materialWorld: RenderResourceScope,
    entityKey: number | undefined,
    resourceClass?: string,
  ) => { readonly resources: SkylightBindGroupResources; readonly probeIndex: number } | undefined;
  /** Cross-frame final BG reuse keyed by the stable source material handle. */
  readonly materialBgAssemblyCache: MaterialBgAssemblyCache;
  /** Producer-owned numeric scene rows consumed by scene-index PBR draws. */
  readonly sceneMaterialBuffer?: Buffer;
  /** Active transmission backdrop; undefined/null means layout placeholder. */
  readonly transmissionBackdropView?: TextureView | null;
  /** Independent sampled raw depth for the active medium graph pass. */
  readonly surfaceRawDepthView?: TextureView | null;
  /** Nearest-layer color from the preceding medium graph pass. */
  readonly surfaceNearestLayerView?: TextureView | null;
  /** Nearest-layer depth from the preceding medium graph pass. */
  readonly surfaceNearestDepthView?: TextureView | null;
  /** Graph-owned FoamRT, required only by a reflected connected foam branch. */
  readonly surfaceFoamSimulationView?: TextureView | null;
  readonly surfaceFluidSimulation?: { readonly fields: TextureView; readonly descriptors: Buffer };
  readonly bindGroupCounts: BindGroupCounts;
  readonly frameState: RenderFrameState;
}

const nativeMaterialMapIterator = Map.prototype[Symbol.iterator];
const nativeMaterialMapForEach = Map.prototype.forEach;

interface MaterialMapComparison {
  readonly right: ReadonlyMap<string, number> | undefined;
  same: boolean;
}

function compareMaterialMapEntry(this: MaterialMapComparison, handle: number, field: string): void {
  if (this.same && this.right?.get(field) !== handle) this.same = false;
}

function sameCustomMaterialMap(
  left: ReadonlyMap<string, number>,
  right: ReadonlyMap<string, number> | undefined,
  iterator: ReadonlyMap<string, number>[typeof Symbol.iterator],
): boolean {
  // Preserve a custom iterator's receiver, single acquisition and IteratorClose.
  const entries = { [Symbol.iterator]: () => iterator.call(left) };
  for (const [field, handle] of entries) if (right?.get(field) !== handle) return false;
  return true;
}

function sameMaterialHandleMap(
  left: ReadonlyMap<string, number> | undefined,
  right: ReadonlyMap<string, number> | undefined,
): boolean {
  if (left === right) return true;
  if ((left?.size ?? 0) !== (right?.size ?? 0)) return false;
  if (left !== undefined) {
    const iterator = left[Symbol.iterator];
    if (iterator === nativeMaterialMapIterator) {
      // Native Worker maps need no iterator-result and entry-pair allocations.
      // Read live values every time; resource maps are not immutable facts.
      const comparison: MaterialMapComparison = { right, same: true };
      nativeMaterialMapForEach.call(left, compareMaterialMapEntry, comparison);
      return comparison.same;
    }
    return sameCustomMaterialMap(left, right, iterator);
  }
  return true;
}

/** Compare the resource inputs shared by synchronous draws and retained submissions. */
function sameMaterialBindingSources(
  left: MaterialBindingSources,
  right: MaterialBindingSources,
): boolean {
  return (
    left === right ||
    (left.standardTextureMask === right.standardTextureMask &&
      left.emissiveTexture === right.emissiveTexture &&
      left.occlusionTexture === right.occlusionTexture &&
      // On the minimum texture budget, declaring transmission remaps scalar slots.
      (left.paramSnapshot?.transmission === undefined) ===
        (right.paramSnapshot?.transmission === undefined) &&
      // A sparse cooked parallax root lends its metallic pair to the height by value.
      left.paramSnapshot?.displacementMode === right.paramSnapshot?.displacementMode &&
      sameMaterialHandleMap(left.textureHandles, right.textureHandles) &&
      sameMaterialHandleMap(left.samplerHandles, right.samplerHandles))
  );
}

function captureBindingInputs(
  material: MaterialSnapshot,
  retained: boolean,
): MaterialBindingSources {
  if (!retained || materialResource(material)?.ownsValues(material) === true) return material;
  const { paramSnapshot, textureHandles, samplerHandles } = material;
  return {
    standardTextureMask: material.standardTextureMask,
    emissiveTexture: material.emissiveTexture,
    occlusionTexture: material.occlusionTexture,
    paramSnapshot:
      paramSnapshot === undefined
        ? undefined
        : {
            transmission: paramSnapshot.transmission === undefined ? undefined : true,
            displacementMode: paramSnapshot.displacementMode,
          },
    textureHandles: textureHandles === undefined ? undefined : new Map(textureHandles),
    samplerHandles: samplerHandles === undefined ? undefined : new Map(samplerHandles),
  };
}

/** Accepted binding structure is distinct from numeric values and pending asset versions. */
function materialBindingCurrency(
  material: MaterialSnapshot,
  sources: MaterialBindingSources,
  shaderId: string | undefined,
  bgl: BindGroupLayout,
  perShader: BindGroupLayout | undefined,
  runtime: RenderSystemRuntime,
  pipeline: PipelineState,
  standardMaterialLayoutIndex: number,
  retained: boolean,
): (() => boolean) | undefined {
  if (!retained || (material.textureSources?.size ?? 0) > 0) return undefined;
  const owner = materialResource(material);
  // Only these values shape the binding ABI. Numeric uniforms and program payloads
  // have separate owners. Capture borrowed maps before a resolver may mutate them.
  const { materialShaderId, materialParamSchema } = material;
  const registry = runtime.shaderRegistry;
  const fallback = pipeline.skylightFallback === null ? null : { ...pipeline.skylightFallback };
  const declaration =
    shaderId === undefined ? undefined : registry?.materialArtifactDeclaration(shaderId);
  return () => {
    const value = owner?.snapshot ?? material;
    const current =
      shaderId === undefined ? undefined : registry?.materialArtifactDeclaration(shaderId);
    return (
      (value.textureSources?.size ?? 0) === 0 &&
      (value.videoTextureFields?.size ?? 0) === 0 &&
      value.materialShaderId === materialShaderId &&
      sameMaterialBindingSources(sources, value) &&
      runtime.shaderRegistry === registry &&
      sameMaterialProgramDeclaration(declaration, current) &&
      sameMaterialFallback(fallback, pipeline.skylightFallback) &&
      (perShader === undefined ||
        (shaderId !== undefined &&
          runtime.lookupMaterialBindGroupLayout?.(shaderId, materialParamSchema) === perShader)) &&
      resolveSubmeshMaterialLayout(
        pipeline.materialBindGroupLayout,
        perShader,
        standardMaterialLayoutIndex,
      ) === bgl
    );
  };
}

function sameMaterialFallback(a: SkylightFallback | null, b: SkylightFallback | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.skySh === b.skySh &&
    a.prefilterView === b.prefilterView &&
    a.brdfLutView === b.brdfLutView &&
    a.sampler === b.sampler &&
    a.intensityBuffer === b.intensityBuffer
  );
}

type MaterialProgramDeclaration = ReturnType<
  NonNullable<RenderSystemRuntime['shaderRegistry']>['materialArtifactDeclaration']
>;
function sameMaterialProgramDeclaration(
  a: MaterialProgramDeclaration,
  b: MaterialProgramDeclaration,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.kind === 'ready' && b.kind === 'ready') return a.entry === b.entry;
  return (
    a.kind === 'bytes' &&
    b.kind === 'bytes' &&
    a.paramSchema === b.paramSchema &&
    a.receipt === b.receipt
  );
}

function captureMaterialResources(
  material: MaterialSnapshot,
  world: RenderResourceScope,
  store: GpuResidencyCache,
  prepared:
    | ReadonlyMap<string, ReturnType<NonNullable<RenderSystemRuntime['preparedMaterialTexture']>>>
    | undefined,
): MaterialBgAssemblyCacheEntry['materialResources'] {
  const { textureHandles, samplerHandles, emissiveTexture, occlusionTexture } = material;
  if (
    !textureHandles?.size &&
    !samplerHandles?.size &&
    emissiveTexture === undefined &&
    occlusionTexture === undefined
  )
    return NO_MATERIAL_RESOURCES;
  const resources: MaterialBgAssemblyCacheEntry['materialResources'][number][] = [];
  const collect = (
    handles: ReadonlyMap<string, number> | undefined,
    kind: 'texture' | 'sampler',
    extra?: readonly (readonly [string, number | undefined])[],
  ) => {
    const seen = new Set<number>();
    if (handles !== undefined)
      for (const [f, h] of handles) if (prepared?.get(f) === undefined) seen.add(h);
    if (extra !== undefined)
      for (const [f, h] of extra)
        if (h !== undefined && prepared?.get(f) === undefined) seen.add(h);
    for (const handle of seen)
      resources.push({
        handle,
        kind,
        revision: renderAssetRevision(world, handle),
        view:
          kind === 'texture'
            ? store.getTextureGpuView(handle as AssetHandle<'texture' | 'gpu-texture'>, world)
            : undefined,
      });
  };
  collect(textureHandles, 'texture', [
    ['emissiveTexture', emissiveTexture],
    ['occlusionTexture', occlusionTexture],
  ]);
  collect(samplerHandles, 'sampler');
  return resources;
}

/** Revalidate only resources actually retained by this material binding. */
export function materialBindingResourcesCurrent(
  entry: Pick<
    MaterialBgAssemblyCacheEntry,
    'preparedTextureDomain' | 'preparedTextures' | 'materialResources' | 'material'
  >,
  world: RenderResourceScope,
  store: GpuResidencyCache,
  runtime?: Pick<RenderSystemRuntime, 'preparedMaterialTexture'>,
  material = entry.material,
): boolean {
  const provider = runtime?.preparedMaterialTexture;
  if (entry.preparedTextureDomain !== (provider?.parameters ?? provider)) return false;
  const prepared = entry.preparedTextures;
  for (let index = 0; index < prepared.length; index++) {
    const resource = prepared[index] as (typeof prepared)[number];
    const current = runtime?.preparedMaterialTexture?.(material, resource.parameter);
    if (current?.textureView !== resource.textureView || current?.sampler !== resource.sampler)
      return false;
  }
  const resident = entry.materialResources;
  for (let index = 0; index < resident.length; index++) {
    const resource = resident[index] as (typeof resident)[number];
    if (
      resource.revision !== renderAssetRevision(world, resource.handle) ||
      (resource.kind !== 'sampler' &&
        resource.view !==
          store.getTextureGpuView(resource.handle as AssetHandle<'texture' | 'gpu-texture'>, world))
    )
      return false;
  }
  return true;
}

function samePlanarReflection(
  retained: MaterialBgAssemblyCacheEntry['planarReflection'],
  view: TextureView | undefined,
  uniform: Buffer | undefined,
): boolean {
  return retained === undefined || (retained.view === view && retained.uniform === uniform);
}

export function sameSkylightBindings(
  a: SkylightBindGroupResources,
  b: SkylightBindGroupResources,
): boolean {
  return (
    a.skySh === b.skySh &&
    a.irradianceSampler === b.irradianceSampler &&
    a.prefilterView === b.prefilterView &&
    a.prefilterSampler === b.prefilterSampler &&
    a.brdfLutView === b.brdfLutView &&
    a.intensityBuffer === b.intensityBuffer
  );
}

/** @internal Exported only so buffer-generation invalidation stays regression-tested. */
export function isMaterialBgAssemblyCacheHit(
  cached: MaterialBgAssemblyCacheEntry | undefined,
  material: MaterialSnapshot,
  materialBgl: BindGroupLayout,
  materialBuffer: Buffer | undefined,
  skylightResources: SkylightBindGroupResources,
  resourcesCurrent: boolean,
  transmissionBackdropView?: TextureView | null,
  sceneMaterialBuffer?: Buffer,
  surfaceRawDepthView?: TextureView | null,
  planarReflectionView?: TextureView,
  planarReflectionUniform?: Buffer,
  graphViews?: GraphBindingViews,
  surfaceNearestLayerView?: TextureView | null,
  surfaceNearestDepthView?: TextureView | null,
  deps?: PerSubmeshMaterialBgDeps,
  world?: RenderResourceScope,
  schema?: readonly ParamSchemaEntry[],
): cached is MaterialBgAssemblyCacheEntry {
  // A live source must have resolved its physical views during this draw.
  if (
    !materialBindingViewsCurrent(
      graphViews,
      transmissionBackdropView,
      surfaceRawDepthView,
      surfaceNearestLayerView,
      surfaceNearestDepthView,
    ) ||
    (material.videoTextureFields?.size ?? 0) > 0
  )
    return false;
  return (
    cached !== undefined &&
    sameGraphBindingViews(cached.graphViews, graphViews) &&
    sameMaterialBindingSources(cached.inputs ?? cached.material, material) &&
    resourcesCurrent &&
    cached.materialBgl === materialBgl &&
    (cached.dynamicOffsetCount === 0 ||
      materialBuffer === undefined ||
      cached.materialBuffer === materialBuffer) &&
    cached.sceneMaterialBuffer === sceneMaterialBuffer &&
    sameSkylightBindings(cached.skylightResources, skylightResources) &&
    samePlanarReflection(cached.planarReflection, planarReflectionView, planarReflectionUniform) &&
    canvasMaterialBindingsCurrent(cached, material, deps, world, schema)
  );
}

function resolveSubmeshMaterialLayout(
  full: BindGroupLayout,
  perShader: BindGroupLayout | undefined,
  layoutIndex: number,
): BindGroupLayout {
  return projectedStandardMaterialLayout(full, layoutIndex) ?? perShader ?? full;
}

function directSceneMaterialBuffer(deps: PerSubmeshMaterialBgDeps): Buffer | undefined {
  return deps.runtime.device.caps.storageBuffer
    ? (deps.sceneMaterialBuffer ?? meshSsboBuffer(deps.pipelineState.meshStorageBuffer, 0))
    : undefined;
}

const mediumShaders = new WeakMap<PerSubmeshMaterialBgDeps, Map<string, boolean>>();

function mediumShaderOf(deps: PerSubmeshMaterialBgDeps, shaderId: string | undefined): boolean {
  if (shaderId === undefined) return false;
  if (shaderId === 'forgeax::single-layer-medium' || shaderId === 'forgeax::single-layer-water')
    return true;
  return getOrInit(
    getOrInit(mediumShaders, deps, () => new Map<string, boolean>()),
    shaderId,
    () => materialUsesSurfaceSceneInputs(deps.runtime.shaderRegistry, shaderId),
  );
}

function hasWaterMaterialBinding(
  deps: PerSubmeshMaterialBgDeps,
  shaderId: string | undefined,
  offset: number,
  requireWaterFrame3 = false,
): boolean {
  const artifact =
    shaderId === undefined
      ? undefined
      : deps.runtime.shaderRegistry?.findMaterialArtifact(shaderId);
  return (
    artifact?.ok === true &&
    (!requireWaterFrame3 || artifact.value.receipt?.systemInputs?.water === 'water-frame/3') &&
    artifact.value.program.materialBindings?.includes(
      derive(artifact.value.paramSchema ?? []).userRegionBindingEnd + offset,
    ) === true
  );
}

/** Append direct-DFG LUT and storage scene-material table bindings for standard/custom materials. */
export function appendStandardMaterialExtras(
  entries: (BindGroupEntry | number)[],
  runtime: RenderSystemRuntime,
  shaderId: string | undefined,
  usesDfgLut: boolean,
  sceneBuffer: Buffer | undefined,
) {
  if (
    usesDfgLut &&
    !isCanonicalStandardPbrMaterialShader(shaderId) &&
    sharedMaterialBindingDeclarations(runtime.shaderRegistry, shaderId)?.includes(
      STANDARD_DIRECT_DFG_LUT_BINDING,
    ) !== false
  ) {
    const lut = getOrCreateDirectDfgLut(runtime.device, recordContext(runtime).deviceScope);
    if (!lut.ok) return lut;
    entries.push(bgView(STANDARD_DIRECT_DFG_LUT_BINDING, lut.value.view));
  }
  if (sceneBuffer !== undefined) entries.push(bgBuf(46, sceneBuffer));
  return undefined;
}

function resolveSurfaceMediumResources(
  deps: PerSubmeshMaterialBgDeps,
  shaderId: string | undefined,
  skylight: SkylightBindGroupResources,
): SurfaceMediumBindGroupResources | undefined {
  const { pipelineState, surfaceRawDepthView } = deps;
  if (!mediumShaderOf(deps, shaderId)) return undefined;
  if (surfaceRawDepthView == null)
    throw RhiError.invalidDescriptor(
      'single-layer medium material bind group has producer-owned raw depth',
      'admit the Surface material only from a graph pass with an available raw-depth pair',
    );
  const nearestLayerView = deps.surfaceNearestLayerView ?? deps.transmissionBackdropView;
  const nearestDepthView = deps.surfaceNearestDepthView ?? pipelineState.shadowFallbackTextureView;
  const depthSampler = pipelineState.surfaceMediumDepthSampler;
  if (nearestLayerView == null || depthSampler === undefined)
    throw RhiError.invalidDescriptor(
      'single-layer medium material bind group has paired nearest resources and depth sampler',
      'publish the nearest-layer target and the non-filtering raw-depth sampler before recording the Surface pass',
    );
  const usesFoam = hasWaterMaterialBinding(deps, shaderId, 17);
  if (usesFoam && deps.surfaceFoamSimulationView == null)
    throw RhiError.invalidDescriptor(
      'the connected Water foam branch has its graph-produced FoamRT',
      'publish the no-simulation initializer or simulation producer before recording this Water Surface pass',
    );
  return {
    planarView: deps.planarReflectionView ?? skylight.brdfLutView,
    planarUniform: pipelineState.viewUniformBuffer,
    planarUniformOffset:
      deps.planarReflectionView === undefined
        ? PLANAR_REFLECTION_DISABLED_UNIFORM_OFFSET
        : PLANAR_REFLECTION_UNIFORM_OFFSET,
    rawDepthSampler: depthSampler,
    rawDepthView: surfaceRawDepthView,
    nearestLayerSampler: skylight.prefilterSampler,
    nearestLayerView,
    nearestDepthSampler: depthSampler,
    nearestDepthView,
    ...(usesFoam && deps.surfaceFoamSimulationView != null
      ? {
          foamSimulation: {
            view: deps.surfaceFoamSimulationView,
            sampler: skylight.irradianceSampler,
            heightSampler: pipelineState.defaultSampler,
          },
        }
      : {}),
  };
}

function resolveWaterFluidResources(
  deps: PerSubmeshMaterialBgDeps,
  shaderId: string | undefined,
): WaterFluidBindGroupResources | undefined {
  if (!hasWaterMaterialBinding(deps, shaderId, 19, true)) return;
  if (deps.surfaceFluidSimulation === undefined)
    throw RhiError.invalidDescriptor(
      'the reflected Water fluid branch has graph-owned fields and Body descriptors',
      'bind the same-frame simulation publication or its disabled neutral descriptor before every Water pass',
    );
  return deps.surfaceFluidSimulation;
}

function requireCurrentGraphViews(facts: GraphBindingViews | undefined): void {
  if (facts !== undefined && !graphBindingViewsCurrent(facts))
    throw RhiError.invalidDescriptor(
      'the original graph-owned material views after native callbacks',
      'discard this recording and prepare bindings against the current graph',
    );
}

function materialAssemblyGraphViews(
  facts: GraphBindingViews | undefined,
  hasSurfaceMedium: boolean,
): GraphBindingViews | undefined {
  if (facts === undefined || hasSurfaceMedium) return facts;
  const backdrop = facts.views.find(([role]) => role === 'backdrop');
  if (backdrop === undefined) return undefined;
  return facts.views.length === 1 ? facts : { resources: facts.resources, views: [backdrop] };
}

function storageBindingCount(derivedSchema: ReturnType<typeof derive> | undefined): number {
  let count = 0;
  if (derivedSchema !== undefined)
    for (const r of derivedSchema.resourceBindings) if (r.kind === 'storage-buffer') count++;
  return count;
}

const NO_MATERIAL_FIELDS: readonly string[] = [];
const NO_OMITTED_BINDINGS: ReadonlySet<number> = new Set();
const NO_MATERIAL_RESOURCES: MaterialBgAssemblyCacheEntry['materialResources'] = Object.freeze([]);
const NO_PREPARED_TEXTURES: MaterialBgAssemblyCacheEntry['preparedTextures'] = Object.freeze([]);

/** Synchronously filled from the exact uniform page used to issue the group. */
export interface MaterialBindingAddress {
  capture?: { current: (() => boolean) | undefined };
  byteOffset: number;
  dynamicOffsetCount: 0 | 1;
  /** Raster consumers include the field when they need the selected primitive reflection. */
  reflection?: MainPassMaterialBinding['reflection'];
}

export interface MainPassMaterialBinding {
  readonly group: BindGroup;
  readonly byteOffset: number;
  readonly dynamicOffsetCount: 0 | 1;
  readonly reflection?: PrimitiveReflection;
}

/** The recorder owns the output address until it submits this draw. */
export type MainPassMaterialBindingResolver = (
  slot: number,
  material: MaterialSnapshot,
  entityKey: number | undefined,
  world: RenderResourceScope,
  address: MaterialBindingAddress,
  shader?: string,
  standardMaterialLayoutIndex?: number,
  selectedLayout?: RasterMaterialLayout,
) => BindGroup;

type ResolvedMaterialLayout = ReturnType<typeof resolveMaterialLayoutResources>;

/** One material bind-group assembly: subject, cooked layout, resolved sources and residency. */
class MaterialBgAssembler {
  canvas?: CanvasFieldBinding[];
  preparedTextures?: Map<
    string,
    ReturnType<NonNullable<RenderSystemRuntime['preparedMaterialTexture']>>
  >;
  resident = true;
  missingBaseColor = false;
  readonly projection: MaterialTextureProjection | undefined;
  readonly inputs: MaterialBindingSources;
  readonly bindingSourcesCurrent: (() => boolean) | undefined;

  constructor(
    readonly deps: PerSubmeshMaterialBgDeps,
    readonly material: MaterialSnapshot,
    readonly entityKey: number | undefined,
    readonly world: RenderResourceScope,
    readonly shaderId: string | undefined,
    readonly layout: ResolvedMaterialLayout,
    readonly selectedLayout: RasterMaterialLayout | undefined,
    readonly skylight: SkylightBindGroupResources,
    readonly probeIndex: number | undefined,
    readonly graphViews: GraphBindingViews | undefined,
    readonly standardMaterialLayoutIndex: number,
    readonly reusable: boolean,
  ) {
    this.projection =
      layout.schema === undefined ? undefined : materialTextureProjection(layout.schema);
    this.inputs = captureBindingInputs(material, reusable);
    this.bindingSourcesCurrent = materialBindingCurrency(
      material,
      this.inputs,
      shaderId,
      layout.materialBgl,
      layout.perShaderBgl,
      deps.runtime,
      deps.pipelineState,
      standardMaterialLayoutIndex,
      reusable,
    );
  }

  private sampler(field: string | undefined): Sampler {
    const handle = field === undefined ? undefined : this.material.samplerHandles?.get(field);
    if (handle === undefined) return this.deps.pipelineState.defaultSampler;
    const s = residentSampler(this.world, this.deps.store, this.deps.runtime, handle);
    if (s === undefined) this.resident = false;
    return s ?? this.deps.pipelineState.defaultSampler;
  }

  private preparedTexture(field: string | undefined) {
    const provider = this.deps.runtime.preparedMaterialTexture;
    if (field === undefined || provider === undefined || provider.parameters?.has(field) === false)
      return undefined;
    this.preparedTextures ??= new Map();
    if (!this.preparedTextures.has(field))
      this.preparedTextures.set(field, provider(this.material, field));
    return this.preparedTextures.get(field);
  }

  private featureView(source: RenderFeatureTextureSource, fallback: TextureView): TextureView {
    const view = this.deps.runtime.viewOwner?.preparedResolver.gpuWork.resolveTexture(
      source.owner,
      source.name,
    );
    if (view !== undefined) return view;
    this.resident = false;
    return fallback;
  }

  private canvasView(
    field: string,
    source: CanvasTextureSource,
    fallback: TextureView,
  ): TextureView {
    const local = canvasSourceSlot(source);
    const view = resolveCanvasView(source, local, this.world, this.deps.runtime);
    if (view === undefined) {
      this.resident = false;
      return fallback;
    }
    if (!this.reusable || this.projection === undefined) return view;
    this.canvas ??= [];
    if (!this.canvas.some((b) => b.field === field))
      this.canvas.push({
        field,
        owner: source.owner,
        id: source.id,
        publicationKey: renderTextureSourceKey(source),
        local,
        view,
      });
    return view;
  }

  private assetView(handle: AssetHandle<'texture' | 'gpu-texture'>): TextureView | undefined {
    const view = residentTextureView(this.world, this.deps.store, this.deps.runtime, handle);
    if (view === undefined) this.resident = false;
    return view;
  }

  private physicalFieldsOf(derived: ReturnType<typeof derive> | undefined): readonly string[] {
    if (derived === undefined) return NO_MATERIAL_FIELDS;
    return (
      this.projection?.physicalFields ??
      STANDARD_PHYSICAL_TEXTURE_FIELDS.filter((f) => derived.parameterTypes.has(f))
    );
  }

  private userFieldsOf(
    derived: ReturnType<typeof derive> | undefined,
    physical: readonly string[],
  ): readonly string[] {
    if (
      this.layout.perShaderBgl === undefined ||
      isCanonicalStandardPbrMaterialShader(this.shaderId)
    )
      return BUILTIN_USER_REGION_TEXTURE_FIELDS;
    if (this.projection !== undefined) return this.projection.standardUserFields;
    return [...(derived?.textureFieldNames ?? BUILTIN_USER_REGION_TEXTURE_FIELDS)].filter(
      (f) => !physical.includes(f),
    );
  }

  private resolveFallbackSource(
    field: string | undefined,
    targetSource: RenderTargetMaterialSourceBinding | undefined,
    fallback: TextureView,
    physical: boolean,
  ): TextureView {
    if (targetSource !== undefined) {
      const fits =
        physical ||
        (this.projection === undefined
          ? renderTargetSourceFitsParameter(targetSource, field, this.layout.schema)
          : renderTargetSourceFitsParameterType(
              targetSource,
              field === undefined ? undefined : this.projection.parameterTypes.get(field),
            ));
      if (targetSource.textureView !== undefined && fits) return targetSource.textureView;
      this.resident = false;
      return fallback;
    }
    const handle = physical
      ? field === undefined
        ? undefined
        : this.material.textureHandles?.get(field)
      : materialTextureForField(this.material, field);
    if (handle === undefined) return fallback;
    const resolved = this.assetView(handle);
    if (resolved !== undefined) return resolved;
    if (
      !physical &&
      field === 'baseColorTexture' &&
      !this.deps.store.isTexturePreparing(handle, this.world)
    )
      this.missingBaseColor = true;
    return fallback;
  }

  private resolveExternalSource(
    runtimeSource: Parameters<NonNullable<RenderSystemRuntime['externalTextures']>['resolve']>[0],
    physical: boolean,
    slotExternal: boolean,
    fallback: TextureView,
  ): { readonly view: TextureView; readonly resource: RhiBindingResource | undefined } {
    const resolved = this.deps.runtime.externalTextures?.resolve(
      runtimeSource,
      !physical && slotExternal,
    );
    if (physical) {
      if (resolved?.kind === 'textureView') return { view: resolved.value, resource: undefined };
      this.resident = false;
      return { view: fallback, resource: undefined };
    }
    if (resolved === undefined) this.resident = false;
    return { view: fallback, resource: resolved };
  }

  private isSlotExternal(field: string, param: ParamSchemaEntry | undefined): boolean {
    // A caller-owned video map may edit a borrowed schema while serving get().
    return (
      (this.projection === undefined
        ? parameterByName(this.layout.schema, field, this.projection)?.type
        : param?.type) === 'texture_external'
    );
  }

  private resolveTextureBinding(
    field: string,
    physical: boolean,
    runtimeSource: ReturnType<NonNullable<MaterialSnapshot['textureSources']>['get']>,
    targetSource: RenderTargetMaterialSourceBinding | undefined,
    prepared: ReturnType<MaterialBgAssembler['preparedTexture']>,
    videoClip: AssetHandle<'video'> | undefined,
    slotExternal: boolean,
    fallback: TextureView,
  ): {
    readonly sampler: Sampler;
    readonly view: TextureView;
    readonly resource: RhiBindingResource | undefined;
  } {
    let view = fallback;
    let resource: RhiBindingResource | undefined;
    if (!physical && isRenderFeatureTextureSource(runtimeSource))
      view = this.featureView(runtimeSource, fallback);
    else if (!physical && runtimeSource?.source === 'feature')
      view = this.resolveFeatureGraphView(runtimeSource.owner);
    else if (prepared !== undefined) view = prepared.textureView;
    else if (physical && isRenderFeatureTextureSource(runtimeSource))
      view = this.featureView(runtimeSource, fallback);
    else if (isExternalTextureSource(runtimeSource))
      ({ view, resource } = this.resolveExternalSource(
        runtimeSource,
        physical,
        slotExternal,
        fallback,
      ));
    else if (isCanvasTextureSource(runtimeSource))
      view = this.canvasView(field, runtimeSource, fallback);
    else if (!physical && targetSource === undefined && videoClip !== undefined)
      resource = this.resolveVideoSource(videoClip, slotExternal);
    else view = this.resolveFallbackSource(field, targetSource, fallback, physical);
    return { sampler: prepared?.sampler ?? this.sampler(field), view, resource };
  }

  private resolveTextureField(
    field: string | undefined,
    physical: boolean,
  ): {
    readonly sampler: Sampler;
    readonly view: TextureView;
    readonly resource: RhiBindingResource | undefined;
  } {
    const { deps, material } = this;
    if (field === undefined) {
      return {
        sampler: deps.pipelineState.defaultSampler,
        view: deps.pipelineState.defaultWhiteTextureView,
        resource: undefined,
      };
    }
    const param = parameterByName(this.layout.schema, field, this.projection);
    const fallback = defaultViewForParameter(field, deps.pipelineState, param);
    const videoClip = physical ? undefined : material.videoTextureFields?.get(field);
    const slotExternal = !physical && this.isSlotExternal(field, param);
    const runtimeSource = material.textureSources?.get(field);
    const targetSource = materialRenderTargetSourceForField(
      material,
      field,
      deps.resolveRenderTargetTextureSource,
    );
    const prepared = this.preparedTexture(field);
    return this.resolveTextureBinding(
      field,
      physical,
      runtimeSource,
      targetSource,
      prepared,
      videoClip,
      slotExternal,
      fallback,
    );
  }

  private resolveFeatureGraphView(owner: string): TextureView {
    const current = this.deps.resolveFeatureTextureSource?.(owner);
    if (current === undefined)
      throw RhiError.invalidDescriptor(
        `current view graph producer for material texture ${owner}`,
        'enable the declared producer and materialSource texture in this frame and device generation',
      );
    return current;
  }

  private resolveVideoSource(
    clip: AssetHandle<'video'>,
    slotExternal: boolean,
  ): RhiBindingResource | undefined {
    if (this.entityKey === undefined)
      throw RhiError.invalidDescriptor(
        'an entity-local video binding on the direct material path',
        'route video materials through their player before assembling resources',
      );
    return videoBindingResource(
      this.world,
      this.deps.runtime,
      this.entityKey,
      clip,
      this.deps.videoHighPerfAvailable,
      slotExternal,
    );
  }

  private physicalInjection(field: string): TextureInjectionResource {
    const { sampler, view } = this.resolveTextureField(field, true);
    return {
      slot: STANDARD_PHYSICAL_TEXTURE_FIELDS.indexOf(
        field as (typeof STANDARD_PHYSICAL_TEXTURE_FIELDS)[number],
      ),
      sampler,
      view,
    };
  }

  private appendUserRegion(
    entries: BindGroupEntry[],
    fields: readonly string[],
    derived: ReturnType<typeof derive> | undefined,
    omitted: ReadonlySet<number>,
    storageBound: boolean,
    sharedSlots: boolean,
  ): void {
    const { pipelineState } = this.deps;
    for (let fi = 0; fi < fields.length; fi++) {
      const canonical = fields[fi];
      const shared = sharedSlots
        ? STANDARD_SHARED_TRANSMISSION_SLOTS.find((s) => s.host === canonical)?.resource
        : undefined;
      const dense = 1 + fi * 2;
      const samplerBinding =
        !storageBound || canonical === undefined
          ? dense
          : this.projection !== undefined
            ? (this.projection.samplerBindings?.get(canonical) ?? dense)
            : (derived?.resourceBindings.find(
                (r) => r.kind === 'sampler' && r.parameter === canonical,
              )?.binding ?? dense);
      const slot = shared ?? canonical;
      const field =
        slot !== undefined && isStandardPbrMaterialShader(this.shaderId)
          ? standardInputField(
              slot,
              this.material.standardTextureMask,
              this.material.paramSnapshot?.displacementMode,
            )
          : slot;
      if (shared === undefined && omitted.has(samplerBinding + 1)) {
        entries.push(
          bgSamp(samplerBinding, pipelineState.defaultSampler),
          bgView(samplerBinding + 1, pipelineState.defaultWhiteTextureView),
        );
        continue;
      }
      const { sampler, view, resource } = this.resolveTextureField(field, false);
      entries.push(
        bgSamp(samplerBinding, sampler),
        resource === undefined
          ? bgView(samplerBinding + 1, view)
          : { binding: samplerBinding + 1, resource },
      );
    }
  }

  private usesSharedTransmission(): boolean {
    if (this.shaderId === undefined) return false;
    const m = this.material;
    return (
      standardTransmissionAdmission(
        this.shaderId === m.materialShaderId
          ? m
          : {
              materialShaderId: this.shaderId,
              surfaceModel: m.surfaceModel,
              paramSnapshot: m.paramSnapshot,
              standardTextureMask: m.standardTextureMask,
            },
        this.deps.runtime.device.limits.maxSampledTexturesPerShaderStage,
      )?.kind === 'shared'
    );
  }

  private mergeAndAppendTables(
    baseEntries: BindGroupEntry[],
    derived: ReturnType<typeof derive> | undefined,
    lit: boolean,
    transmissionAvailable: boolean,
    physicalInjections: readonly TextureInjectionResource[],
    omitted: ReadonlySet<number>,
    uniformCount: number,
  ): BindGroupEntry[] {
    const { deps, skylight, layout } = this;
    const { runtime, pipelineState } = deps;
    const merged = lit
      ? assembleLitMaterialEntries(baseEntries, skylight, derived?.userRegionBindingEnd ?? 1)
      : assembleMaterialWithSkylightEntries(
          baseEntries,
          skylight,
          transmissionAvailable
            ? {
                sampler:
                  deps.transmissionBackdropView != null
                    ? skylight.prefilterSampler
                    : pipelineState.defaultSampler,
                backdropView:
                  deps.transmissionBackdropView === undefined
                    ? pipelineState.defaultWhiteTextureView
                    : deps.transmissionBackdropView,
              }
            : null,
          physicalInjections,
          layout.surfaceMediumResources,
          layout.fluidSimulation,
        );
    if (omitted.size > 0) {
      let retained = uniformCount;
      for (let i = uniformCount; i < merged.length; i++) {
        const entry = merged[i] as BindGroupEntry;
        if (!omitted.has(entry.binding)) merged[retained++] = entry;
      }
      merged.length = retained;
    }
    if (!lit) {
      const extras = appendStandardMaterialExtras(
        merged,
        runtime,
        this.shaderId,
        derived?.parameterTypes.get('directMultiscatteringLut') === 'u32',
        directSceneMaterialBuffer(deps),
      );
      if (extras !== undefined) unwrapRhi(extras);
    }
    return merged;
  }

  private resolveTransmissionState(
    derived: ReturnType<typeof derive> | undefined,
    userFields: readonly string[],
    lit: boolean,
    storageCount: number,
  ) {
    const { runtime } = this.deps;
    const dedicated = transmissionBackdropAvailable(
      runtime.device.limits.maxSampledTexturesPerShaderStage,
    );
    const standardLayout = this.layout.perShaderBgl === undefined;
    const declarations =
      standardLayout || (lit && dedicated)
        ? undefined
        : sharedMaterialBindingDeclarations(runtime.shaderRegistry, this.shaderId);
    const userRegionEnd = 1 + userFields.length * 2 + storageCount;
    const backdropEnd = lit
      ? 1 + this.userFieldsOf(derived, this.physicalFieldsOf(derived)).length * 2 + storageCount
      : userRegionEnd;
    const declaresBackdrop =
      !dedicated &&
      declarations !== undefined &&
      programDeclaresTransmissionBackdrop(declarations, backdropEnd);
    const transmissionAvailable =
      dedicated || this.layout.surfaceMediumResources !== undefined || declaresBackdrop;
    const omitted = lit
      ? NO_OMITTED_BINDINGS
      : omittedStandardMaterialBindings(
          userFields,
          transmissionAvailable,
          isStandardPbrMaterialShader(this.shaderId) || standardLayout,
          isCanonicalStandardPbrMaterialShader(this.shaderId) || standardLayout,
          declarations,
          userRegionEnd,
        );
    return {
      transmissionAvailable,
      omitted,
      sharedSlots: !dedicated && !declaresBackdrop && this.usesSharedTransmission(),
    };
  }

  assemble(address?: MaterialBindingAddress): BindGroup {
    const { runtime } = this.deps;
    const { schema } = this.layout;
    const derived = schema === undefined ? undefined : derive(schema);
    const lit =
      this.selectedLayout?.lit ?? materialUsesLitSceneInputs(runtime.shaderRegistry, this.shaderId);
    const emptyLit = lit && schema?.length === 0;
    const physicalFields = lit ? NO_MATERIAL_FIELDS : this.physicalFieldsOf(derived);
    const userFields = lit
      ? (this.projection?.textureFields ??
        (derived === undefined ? NO_MATERIAL_FIELDS : [...derived.textureFieldNames]))
      : this.userFieldsOf(derived, physicalFields);
    const uniformCount = emptyLit ? 0 : 1;
    const baseEntries = new Array<BindGroupEntry>(uniformCount);
    const storageCount = this.projection?.storageCount ?? storageBindingCount(derived);
    const { transmissionAvailable, omitted, sharedSlots } = this.resolveTransmissionState(
      derived,
      userFields,
      lit,
      storageCount,
    );
    this.appendUserRegion(
      baseEntries,
      userFields,
      derived,
      omitted,
      storageCount !== 0,
      sharedSlots,
    );
    const physicalInjections = physicalFields.map((f) => this.physicalInjection(f));
    const merged = this.mergeAndAppendTables(
      baseEntries,
      derived,
      lit,
      transmissionAvailable,
      physicalInjections,
      omitted,
      uniformCount,
    );
    return this.record(baseEntries, merged, physicalInjections, emptyLit, address);
  }

  private record(
    baseEntries: BindGroupEntry[],
    merged: BindGroupEntry[],
    physicalInjections: readonly TextureInjectionResource[],
    emptyLit: boolean,
    address?: MaterialBindingAddress,
  ): BindGroup {
    const { deps, layout } = this;
    const bgl = layout.materialBgl;
    let uniformResources: object | undefined;
    let uniformBuffer: Buffer | undefined;
    let absoluteOffset = 0;
    let byteOffset = 0;
    if (!emptyLit) {
      uniformResources = materialBindingUniformResources(baseEntries, physicalInjections);
      const offsets = deps.materialBgAssemblyCache.uniformOffsets;
      uniformBuffer = prepareMaterialUniform(
        deps,
        this.material,
        this.world,
        uniformResources,
        this.missingBaseColor,
        offsets,
      );
      absoluteOffset = offsets.absolute;
      byteOffset = offsets.local;
      merged[0] = bgBuf(0, uniformBuffer, 0, deps.materialSlice);
    }
    const entries = projectMaterialLayoutEntries(bgl, merged);
    requireCurrentGraphViews(deps.graphViews);
    const group = deps.materialBgAssemblyCache.issue(
      deps.runtime,
      bgl,
      entries,
      !isCanonicalStandardPbrMaterialShader(this.shaderId) && deps.transmissionBackdropView != null,
      deps.bindGroupCounts,
    );
    requireCurrentGraphViews(deps.graphViews);
    const installed = this.retain(
      uniformResources,
      uniformBuffer,
      group,
      entries,
      absoluteOffset,
      baseEntries.length,
      emptyLit ? 0 : 1,
    );
    deps.frameState.iblBindings?.bindIssued(bgl, group, entries, baseEntries.length);
    requireCurrentGraphViews(deps.graphViews);
    if (address !== undefined) {
      address.byteOffset = byteOffset;
      address.dynamicOffsetCount = emptyLit ? 0 : 1;
      if (address.capture !== undefined)
        address.capture.current = deps.materialBgAssemblyCache.captureBindingCurrent(
          this.world.identity,
          this.material.materialHandle,
          this.shaderId,
          this.probeIndex,
          this.standardMaterialLayoutIndex,
          installed,
        );
    }
    return group;
  }

  private retain(
    uniformResources: object | undefined,
    materialBuffer: Buffer | undefined,
    bindGroup: BindGroup,
    entries: readonly BindGroupEntry[],
    uniformOffset: number,
    iblStart: number,
    dynamicOffsetCount: 0 | 1,
  ): MaterialBgAssemblyCacheEntry | undefined {
    const { deps, material, world, skylight, probeIndex, layout, graphViews } = this;
    const { runtime, store, pipelineState } = deps;
    const materialHandle = material.materialHandle;
    const scopeIdentity = world.identity;
    const surfaceGraph = layout.surfaceMediumResources === undefined ? undefined : deps;
    if (
      (this.bindingSourcesCurrent === undefined && this.canvas === undefined) ||
      materialHandle === undefined ||
      (material.videoTextureFields?.size ?? 0) > 0 ||
      (material.textureSources?.size ?? 0) !== (this.canvas?.length ?? 0) ||
      !this.resident ||
      !materialBindingViewsCurrent(
        graphViews,
        isCanonicalStandardPbrMaterialShader(this.shaderId)
          ? undefined
          : deps.transmissionBackdropView,
        surfaceGraph?.surfaceRawDepthView,
        surfaceGraph?.surfaceNearestLayerView,
        surfaceGraph?.surfaceNearestDepthView,
      ) ||
      scopeIdentity === undefined
    )
      return;
    const planar = layout.surfaceMediumResources !== undefined;
    const sceneMaterialBuffer = directSceneMaterialBuffer(deps);
    const sourcesCurrent = this.bindingSourcesCurrent;
    const sceneCurrent = deps.bindingSceneCurrent;
    const bgl = layout.materialBgl;
    const resourceFacts = {
      material,
      preparedTextureDomain:
        runtime.preparedMaterialTexture?.parameters ?? runtime.preparedMaterialTexture,
      materialResources: captureMaterialResources(material, world, store, this.preparedTextures),
      preparedTextures:
        this.preparedTextures === undefined
          ? NO_PREPARED_TEXTURES
          : [...this.preparedTextures].map(([parameter, source]) => ({
              parameter,
              textureView: source?.textureView,
              sampler: source?.sampler,
            })),
    };
    return deps.materialBgAssemblyCache.set(
      scopeIdentity,
      materialHandle,
      this.shaderId,
      probeIndex,
      {
        ...resourceFacts,
        inputs: this.inputs,
        dynamicOffsetCount,
        ...(this.canvas === undefined
          ? {}
          : {
              canvas: {
                fields: this.canvas,
                schema: layout.schema,
                defaultSampler: pipelineState.defaultSampler,
              },
            }),
        ...(graphViews === undefined ? {} : { graphViews }),
        descriptor: { label: 'pbr-material-skylight-bg', layout: bgl, entries },
        bindingsCurrent: () =>
          sourcesCurrent?.() === true &&
          (graphViews === undefined || graphBindingViewsCurrent(graphViews)) &&
          (sceneCurrent?.(skylight, probeIndex, planar) ?? true) &&
          (materialBuffer === undefined ||
            meshSsboBuffer(pipelineState.materialUniformBuffer, uniformOffset) ===
              materialBuffer) &&
          materialBindingResourcesCurrent(
            resourceFacts,
            world,
            store,
            runtime,
            materialResource(material)?.snapshot ?? material,
          ),
        skylightBindingStart: iblStart,
        uniformResources,
        materialBgl: bgl,
        materialBuffer,
        ...(sceneMaterialBuffer === undefined ? {} : { sceneMaterialBuffer }),
        skylightResources: skylight,
        ...(planar
          ? {
              planarReflection: {
                view: deps.planarReflectionView,
                uniform: pipelineState.viewUniformBuffer,
              },
            }
          : {}),
        bindGroup,
      },
      this.standardMaterialLayoutIndex,
    );
  }
}

function bindInstalledMaterial(
  deps: PerSubmeshMaterialBgDeps,
  cached: MaterialBgAssemblyCacheEntry,
  material: MaterialSnapshot,
  world: RenderResourceScope,
  address?: MaterialBindingAddress,
): BindGroup | undefined {
  deps.frameState.iblBindings?.bindRetained(cached);
  let byteOffset = 0;
  if (cached.uniformResources !== undefined) {
    const offsets = deps.materialBgAssemblyCache.uniformOffsets;
    const buffer = prepareMaterialUniform(
      deps,
      material,
      world,
      cached.uniformResources,
      false,
      offsets,
    );
    if (buffer !== cached.materialBuffer) return undefined;
    byteOffset = offsets.local;
  }
  requireCurrentGraphViews(deps.graphViews);
  deps.materialBgAssemblyCache.use(cached.bindGroup);
  if (address !== undefined) {
    address.byteOffset = byteOffset;
    address.dynamicOffsetCount = cached.dynamicOffsetCount ?? 1;
  }
  return cached.bindGroup;
}

function resolveMaterialLayoutResources(
  deps: PerSubmeshMaterialBgDeps,
  raster: RasterMaterialLayout | undefined,
  shaderId: string | undefined,
  material: MaterialSnapshot,
  skylight: SkylightBindGroupResources,
  layoutIndex: number,
) {
  if (raster !== undefined)
    return {
      surfaceMediumResources: undefined,
      fluidSimulation: undefined,
      schema: raster.schema,
      perShaderBgl: raster.perShaderLayout,
      materialBgl: raster.layout,
    };
  const surfaceMediumResources = resolveSurfaceMediumResources(deps, shaderId, skylight);
  const fluidSimulation = resolveWaterFluidResources(deps, shaderId);
  const schema =
    (shaderId === undefined ? undefined : deps.runtime.getParamSchema?.(shaderId)) ??
    material.materialParamSchema;
  const perShaderBgl =
    shaderId === undefined
      ? undefined
      : deps.runtime.getMaterialBindGroupLayout?.(shaderId, schema);
  return {
    surfaceMediumResources,
    fluidSimulation,
    schema,
    perShaderBgl,
    materialBgl: resolveSubmeshMaterialLayout(
      deps.pipelineState.materialBindGroupLayout,
      perShaderBgl,
      layoutIndex,
    ),
  };
}

export function buildPerSubmeshMaterialBg(
  deps: PerSubmeshMaterialBgDeps,
  submeshMaterial: MaterialSnapshot,
  entityKey: number | undefined,
  materialWorld: RenderResourceScope = deps.world,
  materialShaderId: string | undefined = submeshMaterial.materialShaderId,
  _materialSlot = 0,
  resourceClass?: string,
  standardMaterialLayoutIndex = 0,
  reflection?: ReturnType<
    NonNullable<PerSubmeshMaterialBgDeps['resolveReflectionProbeResources']>
  > | null,
  address?: MaterialBindingAddress,
  selectedLayout?: RasterMaterialLayout,
): BindGroup {
  const raster = selectedLayout?.shader === materialShaderId ? selectedLayout : undefined;
  materialWorld = materialSourceScope(materialWorld, submeshMaterial.sourceAssets);
  const { runtime, pipelineState, store } = deps;
  const primitiveReflection = isCanonicalStandardPbrMaterialShader(materialShaderId);
  const transmissionBackdropView = primitiveReflection ? undefined : deps.transmissionBackdropView;
  const resolveProbe = () =>
    primitiveReflection && (address === undefined || !('reflection' in address))
      ? undefined
      : reflection === undefined
        ? deps.resolveReflectionProbeResources?.(materialWorld, entityKey, resourceClass)
        : (reflection ?? undefined);
  const probe = resolveProbe();
  const selectedProbe = primitiveReflection ? undefined : probe;
  const effectiveSkylight = selectedProbe?.resources ?? deps.skylightResources;
  const smMaterialHandle = submeshMaterial.materialHandle;
  const probeIndex = selectedProbe?.probeIndex;
  const materialScopeIdentity = materialWorld.identity;
  const smHasVideoFields = (submeshMaterial.videoTextureFields?.size ?? 0) > 0;
  const layout = resolveMaterialLayoutResources(
    deps,
    raster,
    materialShaderId,
    submeshMaterial,
    effectiveSkylight,
    standardMaterialLayoutIndex,
  );
  const graphViews = primitiveReflection
    ? undefined
    : materialAssemblyGraphViews(deps.graphViews, layout.surfaceMediumResources !== undefined);
  const surfaceGraph = layout.surfaceMediumResources === undefined ? undefined : deps;
  const reusable =
    smMaterialHandle !== undefined &&
    !smHasVideoFields &&
    layout.fluidSimulation === undefined &&
    materialScopeIdentity !== undefined;
  const finish = (group: BindGroup) => {
    if (address !== undefined && 'reflection' in address)
      address.reflection = probe?.resources ?? deps.skylightResources;
    return group;
  };
  if (reusable) {
    const cached = deps.materialBgAssemblyCache.get(
      materialScopeIdentity,
      smMaterialHandle,
      materialShaderId,
      probeIndex,
      graphViews,
      standardMaterialLayoutIndex,
    );
    if (
      isMaterialBgAssemblyCacheHit(
        cached,
        submeshMaterial,
        layout.materialBgl,
        undefined,
        effectiveSkylight,
        cached !== undefined &&
          materialBindingResourcesCurrent(cached, materialWorld, store, runtime, submeshMaterial),
        transmissionBackdropView,
        directSceneMaterialBuffer(deps),
        surfaceGraph?.surfaceRawDepthView,
        deps.planarReflectionView,
        pipelineState.viewUniformBuffer,
        graphViews,
        surfaceGraph?.surfaceNearestLayerView,
        surfaceGraph?.surfaceNearestDepthView,
        deps,
        materialWorld,
        layout.schema,
      )
    ) {
      const installed = bindInstalledMaterial(
        deps,
        cached,
        submeshMaterial,
        materialWorld,
        address,
      );
      if (installed !== undefined) {
        if (address?.capture !== undefined)
          address.capture.current = deps.materialBgAssemblyCache.captureBindingCurrent(
            materialScopeIdentity,
            smMaterialHandle,
            materialShaderId,
            probeIndex,
            standardMaterialLayoutIndex,
            cached,
          );
        return finish(installed);
      }
    }
    if (cached?.canvas !== undefined)
      deps.materialBgAssemblyCache.releaseBinding(smMaterialHandle, cached);
  }
  return finish(
    new MaterialBgAssembler(
      deps,
      submeshMaterial,
      entityKey,
      materialWorld,
      materialShaderId,
      layout,
      raster,
      effectiveSkylight,
      probeIndex,
      graphViews,
      standardMaterialLayoutIndex,
      reusable,
    ).assemble(address),
  );
}

function canvasMaterialBindingsCurrent(
  cached: MaterialBgAssemblyCacheEntry,
  material: MaterialSnapshot,
  deps?: PerSubmeshMaterialBgDeps,
  world?: RenderResourceScope,
  schema?: readonly ParamSchemaEntry[],
): boolean {
  const canvas = cached.canvas;
  if (canvas === undefined) return (material.textureSources?.size ?? 0) === 0;
  if (
    deps === undefined ||
    world === undefined ||
    canvas.schema !== schema ||
    canvas.defaultSampler !== deps.pipelineState.defaultSampler
  )
    return false;
  const sources = material.textureSources;
  if (sources === undefined || canvas.fields.length !== sources.size) return false;
  for (let i = 0; i < canvas.fields.length; i++) {
    const b = canvas.fields[i] as CanvasFieldBinding;
    const source = sources.get(b.field);
    if (
      !isCanvasTextureSource(source) ||
      source.owner !== b.owner ||
      source.id !== b.id ||
      resolveCanvasView(source, b.local ?? canvasSourceSlot(source), world, deps.runtime, b) !==
        b.view
    )
      return false;
  }
  return true;
}

const ZERO_SKYLIGHT_PAYLOAD = new Float32Array([
  0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0,
]);

function materialEnvironmentIbl(
  runtime: Pick<RenderSystemRuntime, 'device'>,
  skylight: SkylightSnapshot | undefined,
  environmentIbl: _InternalRenderPipelineContext['environmentIbl'],
) {
  if (skylight?.featureEnvironment) {
    const source = skylight.featureEnvironment,
      owner = recordContext(runtime as RenderSystemRuntime).sharedFeatureGpuWork;
    const skySh = owner?.resolveNamedBuffer(source.feature, source.skySh);
    const prefilter = owner?.resolveTexture(source.feature, source.prefilter);
    if (
      skySh !== undefined &&
      (skySh.size !== SKY_SH_BYTES || (skySh.physicalUsage & GPU_BUFFER_USAGE_UNIFORM) === 0)
    ) {
      throw RhiError.invalidDescriptor(
        'feature Skylight Sky SH is a 112-byte uniform buffer',
        'Publish seven packed vec4 coefficients with uniform usage before lighting.',
      );
    }
    environmentIbl =
      skySh !== undefined && prefilter !== undefined
        ? { skySh: skySh.buffer, prefilter }
        : undefined;
  }
  if (skylight?.targetEnvironment !== undefined) {
    environmentIbl = resolveTargetEnvironment(skylight.targetEnvironment, runtime.device);
    if (environmentIbl === undefined)
      throw RhiError.runtimeFailure(
        'a live renderer-owned target environment',
        'Prepare the cube environment and retain it until its consumers are removed.',
      );
  }
  return environmentIbl;
}

/** The same scene resources back material bindings in depth and color passes. */
/**
 * Resolve the renderer-owned Skylight bundle for both ordinary geometry and
 * prepared RenderFeature materials.  Feature preparation runs before the
 * main pass is encoded, so it cannot rely on the geometry pass to initialize
 * the intensity buffer or to select the current IBL views.  Keeping this
 * small argument-based helper as the single resolver makes the two paths use
 * identical resources while retaining the existing frame-local write.
 */
export function resolveMaterialSkylight(
  runtime: Pick<RenderSystemRuntime, 'device'>,
  pipelineState: Pick<PipelineState, 'skylightFallback'>,
  skylight: SkylightSnapshot | undefined,
  skylightCount: number,
  imageIbl: IblPrecomputeOutput | undefined,
  environmentIbl?: _InternalRenderPipelineContext['environmentIbl'],
) {
  const skylightFallback = pipelineState.skylightFallback;
  if (skylightFallback === null) {
    throw RhiError.runtimeFailure(
      'pipelineState.skylightFallback != null when PBR pipeline is active',
      'createRenderer must allocate skylightFallback alongside the PBR pipeline (D-5 round-4)',
    );
  }
  // Select only the completed output of this scene's authored image. Pipeline
  // caching is device-wide; image radiance is scoped to its source resource.
  let activeViews: { skySh: Buffer; pref: TextureView; brdf: TextureView } | undefined;
  const uniformPayload = ZERO_SKYLIGHT_PAYLOAD.slice();
  if (
    skylight !== undefined &&
    skylightCount >= 1 &&
    skylight.equirectHandle !== 0 &&
    imageIbl !== undefined
  ) {
    activeViews = {
      skySh: imageIbl.skySh,
      pref: imageIbl.prefilterView,
      brdf: imageIbl.brdfLutView,
    };
  }
  environmentIbl = materialEnvironmentIbl(runtime, skylight, environmentIbl);
  if (environmentIbl !== undefined && skylight !== undefined && skylight.equirectHandle === 0) {
    activeViews = {
      skySh: environmentIbl.skySh,
      pref: environmentIbl.prefilter,
      brdf: activeViews?.brdf ?? skylightFallback.brdfLutView,
    };
  }
  // White fallback is intentional solid-color ambient only without an authored
  // image. An explicit image whose IBL views are unavailable must not acquire
  // that unrelated white radiance while its resources are being prepared.
  if (
    skylight !== undefined &&
    skylightCount >= 1 &&
    ((skylight.equirectHandle === 0 && !skylight.featureEnvironment) || activeViews !== undefined)
  ) {
    const [cr, cg, cb] = skylight.color;
    const [qx, qy, qz, qw] = skylight.rotation;
    uniformPayload.set([skylight.intensity, cr, cg, cb, qx, qy, qz, qw]);
    uniformPayload.set(skylightGroundLane(skylight, true), 20);
  }
  if (skylight?.ambientIrradiance !== undefined) uniformPayload.set(skylight.ambientIrradiance, 16);
  runtime.device.queue.writeBuffer(skylightFallback.intensityBuffer, 0, uniformPayload);
  const skylightResources = skylightBindGroupResources(skylightFallback, activeViews);
  return { skylightResources, activeViews };
}

/** The same scene resources back material bindings in depth and color passes. */
export function prepareMaterialSkylight(
  c: Pick<
    _InternalRenderPipelineContext,
    | 'runtime'
    | 'pipelineState'
    | 'skylight'
    | 'skylightCount'
    | 'store'
    | 'world'
    | 'environmentIbl'
  >,
) {
  return resolveMaterialSkylight(
    c.runtime,
    c.pipelineState,
    c.skylight,
    c.skylightCount,
    c.skylight === undefined
      ? undefined
      : c.store.getCubemapIbl(c.skylight.equirectHandle, c.world),
    c.environmentIbl,
  );
}
