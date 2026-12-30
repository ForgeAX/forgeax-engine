import { LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL } from '@forgeax/engine-shader';
import type { KernelStandardLightInput } from '@forgeax/engine-shader/kernel-frame';
import {
  type DerivedMaterialInterface,
  derive,
  LIGHT_FUNCTION_ATLAS_FORMATS,
  LIGHT_FUNCTION_SCREEN_PASS_NAME,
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
import { RhiError } from '@forgeax/engine-types/internal/rhi';
import {
  type BindingSetId,
  type BufferId,
  type KernelAssetApi,
  type KernelError,
  type KernelRenderFeature,
  type KernelSceneLighting,
  type KernelStandardPipelineFrame,
  type KernelStandardSceneRenderer,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_R8_UNORM,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '../core-index.js';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from './contracts/gpu-texture-usage.js';
import type {
  LightFunctionAtlasSettingsData,
  LightFunctionAtlasStatsData,
} from './contracts/index.js';
import { MaterialDomainMismatchError } from './contracts/index.js';
import { kernelBindGroupLayout } from './feature-bridge/kernel-bind-group-layout.js';
import { FEATURE_MATERIAL_TEXTURE_PREFIX } from './feature-bridge/resources.js';
import {
  LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS,
  LIGHT_FUNCTION_INFO_STRIDE_BYTES,
  LIGHT_FUNCTION_INFO_STRIDE_FLOATS,
  LightFunctionAtlasAllocator,
  type LightFunctionAtlasBakeSlot,
  type LightFunctionAtlasCandidate,
  type LightFunctionAtlasFramePlan,
  LightFunctionAtlasLightType,
  type LightFunctionScreenSpaceLightRecord,
  type LightFunctionScreenViewInput,
  type LightFunctionSnapshot,
  lightFunctionAtlasFormatFlags,
  lightFunctionInfoBufferLightCapacity,
  packLightFunctionBakeUniforms,
  packLightFunctionInfoBuffer,
  sanitizeLightFunctionFields,
} from './light-function-atlas-allocator.js';
import {
  createDeferredLightFunctionScreenFeature,
  LIGHT_FUNCTION_SCREEN_FEATURE,
  type ScreenLightFunctionDraw,
} from './light-function-screen.js';

const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_STORAGE = 0x0080;

export interface LightFunctionPrepareHooks {
  readonly hasAssets: boolean;
  readonly settings: LightFunctionAtlasSettingsData;
  publishStats(stats: LightFunctionAtlasStatsData): void;
  resolveMaterial(handle: number): MaterialAsset | undefined;
  resolveSampler(handle: number): SamplerAsset | undefined;
  resolveRuntimeShaderId?(moduleId: string, passName?: string): string | undefined;
  findMaterialArtifact(key: string):
    | {
        readonly ok: true;
        readonly value: {
          readonly source: string;
          readonly paramSchema?: readonly ParamSchemaEntry[] | undefined;
        };
      }
    | { readonly ok: false }
    | undefined;
}

export const LIGHT_FUNCTION_ATLAS_BAKE_LABEL = 'light-function-atlas-bake';
export const LIGHT_FUNCTION_ATLAS_DEBUG_PIP_LABEL = 'light-function-atlas-debug-pip';

/** Typed views over one material uniform block's bytes. */
interface MaterialUboViews {
  readonly floats: Float32Array;
  readonly ints: Int32Array;
  readonly uints: Uint32Array;
}

const EMPTY_PARAM_DEFAULTS: ReadonlyMap<string, MaterialValue | undefined> = new Map();
const PARAM_DEFAULTS_CACHE = new WeakMap<
  NonNullable<MaterialAsset['parameters']>,
  ReadonlyMap<string, MaterialValue | undefined>
>();

export function getParamDefaults(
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

export function isTextureValueRecord(value: unknown): value is MaterialTextureValue {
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

export function writeNumericValue(
  ubo: MaterialUboViews,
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

export function writeMaterialTextureCoordinateRecord(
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

export function resolveBakeShaderKey(
  material: MaterialAsset,
  format: LightFunctionAtlasFormat,
  explicitKey: string | undefined,
  resolveRuntimeShaderId: (moduleId: string, passName?: string) => string | undefined = (m) => m,
): string | undefined {
  if (explicitKey !== undefined) return explicitKey;
  const passName = lightFunctionBakePassName(format);
  const pass = material.passes?.find((p) => p.name === passName);
  if (pass !== undefined) {
    return resolveRuntimeShaderId(pass.program.module, pass.name);
  }
  return undefined;
}

export function resolveScreenShaderKey(
  material: MaterialAsset,
  explicitKey: string | undefined,
  resolveRuntimeShaderId: (moduleId: string, passName?: string) => string | undefined = (m) => m,
): string | undefined {
  if (explicitKey !== undefined) return explicitKey;
  const pass = material.passes?.find((p) => p.name === LIGHT_FUNCTION_SCREEN_PASS_NAME);
  if (pass !== undefined) {
    return resolveRuntimeShaderId(pass.program.module, pass.name);
  }
  return undefined;
}

export function bakeParameterSchema(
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

/** Whether `light-function-atlas-bake` should execute on this frame/view. */

/** Graph extra under which the bake feature publishes the atlas for later passes. */
export const LIGHT_FUNCTION_ATLAS_RESOURCE = 'light-function-atlas';
const PREVIEW_FEATURE = 'kernel.light-function-atlas-preview';

export interface LightFunctionAtlasDisplay {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
}

export interface VolumeLightFunctionBindings {
  readonly atlasTextureId: TextureId | undefined;
  readonly uvSpan: number;
  readonly formatFlags: number;
  readonly primaryDirLfIndex: number;
  readonly infoBytes: Uint8Array | undefined;
  readonly revision: number;
  indexForEntity(entityKey: number): number;
}

/**
 * Per-frame atlas planning shared by every atlas store: which lights take part, the
 * brightness of those that lost their slot, and the debug preview pass.
 */
export abstract class LightFunctionAtlasFrame {
  protected readonly allocator = new LightFunctionAtlasAllocator();
  protected readonly slotByLight = new Map<number, number>();
  protected readonly selected: LightFunctionAtlasCandidate[] = [];
  protected preview:
    | (LightFunctionAtlasDisplay & { readonly settings: LightFunctionAtlasSettingsData })
    | undefined;
  private previewProgram: ShaderProgramId | undefined;
  private previewSampler: SamplerId | undefined;
  private readonly previewUniform = new Float32Array(8);

  constructor(
    protected readonly assets: KernelAssetApi,
    protected readonly renderer: KernelStandardSceneRenderer,
  ) {}

  protected selectEligibleLights(
    lights: readonly KernelStandardLightInput[],
    candidates: readonly LightFunctionAtlasCandidate[] | undefined,
  ): number {
    const lightCount = lights.length;
    this.slotByLight.clear();
    for (let i = 0; i < lightCount; i++) {
      const light = lights[i];
      if (light !== undefined) this.slotByLight.set(light.id, i + 1);
    }
    this.selected.length = 0;
    for (const candidate of candidates ?? []) {
      if (this.slotByLight.has(candidate.entityKey)) this.selected.push(candidate);
    }
    return lightCount;
  }

  protected applyFallback(
    lights: readonly KernelStandardLightInput[],
    fallback: ReadonlyMap<number, number>,
  ): readonly KernelStandardLightInput[] {
    if (fallback.size === 0) return lights;
    return lights.map((light) => {
      const scale = fallback.get(light.id);
      return scale === undefined ? light : { ...light, intensity: light.intensity * scale };
    });
  }

  /** Every selected light at its disabled brightness, for a frame whose bake cannot run. */
  protected applyDisabledBrightness(
    lights: readonly KernelStandardLightInput[],
  ): readonly KernelStandardLightInput[] {
    return lights.map((light) => {
      const fallback = this.selected.find((candidate) => candidate.entityKey === light.id);
      return fallback === undefined
        ? light
        : { ...light, intensity: light.intensity * fallback.lightFunction.disabledBrightness };
    });
  }

  protected enablePreview(format: GPUTextureFormat): Result<void, KernelError> {
    if (this.previewProgram !== undefined) return ok(undefined);
    const program = this.assets.registerShaderProgram({
      label: LIGHT_FUNCTION_ATLAS_DEBUG_PIP_LABEL,
      code: LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [format],
    });
    if (!program.ok) return program;
    const sampler = this.assets.createSampler({ minFilter: 'linear', magFilter: 'linear' });
    if (!sampler.ok) {
      this.assets.destroyShaderProgram(program.value);
      return sampler;
    }
    const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: PREVIEW_FEATURE,
      stage: 'after-post',
      install: (builder, targets) => {
        const atlas = targets.extras?.[LIGHT_FUNCTION_ATLAS_RESOURCE];
        if (atlas === undefined) return ok(undefined);
        let bindings: BindingSetId | undefined;
        const added = builder.addRasterPass(LIGHT_FUNCTION_ATLAS_DEBUG_PIP_LABEL, {
          when: () => this.preview !== undefined,
          reads: [atlas],
          colorAttachments: [{ target: targets.outputTarget, loadOp: 'load', storeOp: 'store' }],
          prepare: (_frame, resources) => {
            const preview = this.preview;
            if (preview === undefined) return;
            const { width, height, settings } = preview;
            const layout = settings.debugPreviewLayout;
            const u = this.previewUniform;
            const rectH = Math.min(1, layout.sizePx / height);
            u[0] = Math.max(0, 1 - (layout.rightPx + layout.sizePx) / width);
            u[1] = Math.min(Math.max(0, 1 - rectH), layout.topPx / height);
            u[2] = Math.min(1, layout.sizePx / width);
            u[3] = rectH;
            u[4] = settings.edgeSize;
            u[5] = lightFunctionAtlasFormatFlags(settings.format);
            u[6] = layout.gridOpacity;
            u[7] = preview.format.endsWith('-srgb') ? 0 : 1;
            const uniform = resources.writeUniform(u);
            const set = resources.beginBindingSet();
            set.bindUniformSlice(0, uniform.offset, uniform.length);
            resources.bindTexture(set, 1, atlas);
            set.bindSampler(2, sampler.value);
            bindings = set.finish();
          },
          encode: (pass) => {
            if (bindings === undefined) return;
            pass.setShaderPipeline(program.value);
            pass.setBindGroup(0, bindings);
            pass.draw(6);
          },
        });
        return added.ok ? ok(undefined) : added;
      },
    };
    const installed = this.renderer.registerFeature(feature);
    if (!installed.ok) {
      this.assets.destroySampler(sampler.value);
      this.assets.destroyShaderProgram(program.value);
      return installed;
    }
    this.previewProgram = program.value;
    this.previewSampler = sampler.value;
    return ok(undefined);
  }

  protected disposePreview(): void {
    if (this.previewProgram !== undefined) {
      this.renderer.unregisterFeature(PREVIEW_FEATURE);
      this.assets.destroyShaderProgram(this.previewProgram);
    }
    if (this.previewSampler !== undefined) this.assets.destroySampler(this.previewSampler);
  }

  /** Returns the current Light Function Atlas bindings & entity->index map for canonical froxel volumetric fog. */
  getVolumeLightFunctionBindings(): VolumeLightFunctionBindings {
    return {
      atlasTextureId: undefined,
      uvSpan: 0,
      formatFlags: 0,
      primaryDirLfIndex: 0,
      infoBytes: undefined,
      revision: 0,
      indexForEntity: () => 0,
    };
  }
}

const BAKE_FEATURE = 'kernel.light-function-atlas';

const ATLAS_FORMAT_CODE = {
  rgba8unorm: TEXTURE_FORMAT_RGBA8_UNORM,
  r8unorm: TEXTURE_FORMAT_R8_UNORM,
  rgba16float: TEXTURE_FORMAT_RGBA16_FLOAT,
} as const satisfies Record<LightFunctionAtlasFormat, number>;

/** Resolves a light-function material texture to the kernel texture it samples. */
export type LightFunctionTextureIdResolver = (
  texture: MaterialTextureValue,
  parameterType: string,
  entity: number,
  materialHandle: number,
) => TextureId | undefined;

type FallbackDimension = '2d' | 'cube' | '3d' | '2d-array';

interface BakeProgram {
  readonly program: ShaderProgramId;
  readonly derived: DerivedMaterialInterface;
  readonly artifactRef: object;
  readonly parametersRef: MaterialAsset['parameters'];
  readonly staticSwitchesRef: MaterialAsset['staticSwitches'];
}

interface MaterialUniform {
  readonly bytes: Uint8Array;
  readonly floats: Float32Array;
  readonly ints: Int32Array;
  readonly uints: Uint32Array;
}

/** One atlas slot's draw; the arrays are reused across frames. */
interface BakeDraw {
  slot: LightFunctionAtlasBakeSlot;
  uniformIndex: number;
  program: BakeProgram;
  uniform: MaterialUniform | undefined;
  readonly textureBindings: number[];
  readonly textureIds: TextureId[];
  readonly textureCube: boolean[];
  readonly samplerBindings: number[];
  readonly samplerIds: SamplerId[];
  viewSet: BindingSetId | undefined;
  materialSet: BindingSetId | undefined;
}

function fallbackDimension(type: string): FallbackDimension {
  return type === 'texture_cube'
    ? 'cube'
    : type === 'texture3d' || type === 'texture_3d'
      ? '3d'
      : type === 'texture2d_array' || type === 'texture_2d_array'
        ? '2d-array'
        : '2d';
}

/**
 * Light-function atlas whose texture, info buffer, bake programs and material bindings are
 * kernel resources, for an executor that binds by id. The bake is an ordinary graph pass.
 */
function isLightFunctionPlanRenderable(
  plan: LightFunctionAtlasFramePlan,
  hasAssets: boolean,
): boolean {
  return plan.enabled && !plan.degraded && plan.slotsToBake.length > 0 && hasAssets;
}

export interface LightFunctionPrepareOptions {
  readonly deferredScreenSpaceAvailable?: boolean | undefined;
  readonly screenView?: LightFunctionScreenViewInput | undefined;
  readonly maxTextureDimension2D?: number | undefined;
}

export class KernelIdLightFunctionAtlas extends LightFunctionAtlasFrame {
  private atlas:
    | { readonly id: TextureId; readonly format: LightFunctionAtlasFormat; readonly size: number }
    | undefined;
  private installedAtlas: TextureId | undefined;
  private info: { readonly id: BufferId; readonly capacityLights: number } | undefined;
  private infoStaging = new Float32Array(0);
  private bakeStaging = new Float32Array(0);
  private readonly draws: BakeDraw[] = [];
  private drawCount = 0;
  private activeBake:
    | {
        readonly frame: number;
        readonly time: number;
        readonly supersample: boolean;
        readonly slotResolution: number;
      }
    | undefined;
  private bakedFrame = -1;
  private bakedTime = Number.NaN;
  private bakedSupersample = false;
  private bakedSlotResolution = 0;
  private readonly bakedSlots: number[] = [];
  private featureInstalled = false;
  private readonly programs = new Map<string, BakeProgram>();
  private readonly programsByShader = new Map<string, BakeProgram>();
  private readonly screenPrograms = new Map<string, BakeProgram>();
  private readonly screenProgramsByShader = new Map<string, BakeProgram>();
  private readonly screenDraws: ScreenLightFunctionDraw[] = [];
  private screenDrawCount = 0;
  private screenFrameTime = 0;
  private readonly activeScreenEntityKeys = new Set<number>();
  private installedScreenCapacity = 0;
  private readonly uniforms = new Map<string, MaterialUniform>();
  private readonly samplers = new WeakMap<SamplerAsset, SamplerId>();
  private readonly ownedSamplers: SamplerId[] = [];
  private defaultSampler: SamplerId | undefined;
  private readonly white = new Map<FallbackDimension, TextureId>();
  private volumeLfRevision = 0;
  private lastUvSpan = 0;
  private lastFormatFlags = 0;
  private lastPrimaryDirLfIndex = 0;
  private lastInfoBytes: Uint8Array | undefined;
  private lastInfoHash = 0;
  private readonly lastLfIndexByEntity = new Map<number, number>();

  constructor(
    assets: KernelAssetApi,
    private readonly lighting: KernelSceneLighting,
    renderer: KernelStandardSceneRenderer,
  ) {
    super(assets, renderer);
  }

  private recordVolumeLightFunctionPlan(plan: LightFunctionAtlasFramePlan): void {
    let primaryDirIdx = 0;
    let mapChanged = false;
    let activeCount = 0;
    for (const rec of plan.lightRecords) {
      const idx = this.slotByLight.get(rec.entityKey) ?? 0;
      if (idx > 0) {
        activeCount += 1;
        if (this.lastLfIndexByEntity.get(rec.entityKey) !== idx) mapChanged = true;
        if (rec.lightType === LightFunctionAtlasLightType.DIRECTIONAL && primaryDirIdx === 0) {
          primaryDirIdx = idx;
        }
      }
    }
    if (activeCount !== this.lastLfIndexByEntity.size) mapChanged = true;

    let infoHash = 2166136261 >>> 0;
    if (this.lastInfoBytes !== undefined) {
      for (let i = 0; i < this.lastInfoBytes.length; i++) {
        infoHash = Math.imul(infoHash ^ (this.lastInfoBytes[i] ?? 0), 16777619) >>> 0;
      }
    }

    const changed =
      mapChanged ||
      this.lastUvSpan !== plan.uvScale ||
      this.lastFormatFlags !== plan.formatFlags ||
      this.lastPrimaryDirLfIndex !== primaryDirIdx ||
      this.lastInfoHash !== infoHash;
    if (!changed) return;

    this.lastUvSpan = plan.uvScale;
    this.lastFormatFlags = plan.formatFlags;
    this.lastPrimaryDirLfIndex = primaryDirIdx;
    this.lastInfoHash = infoHash;
    if (mapChanged) {
      this.lastLfIndexByEntity.clear();
      for (const rec of plan.lightRecords) {
        const idx = this.slotByLight.get(rec.entityKey) ?? 0;
        if (idx > 0) this.lastLfIndexByEntity.set(rec.entityKey, idx);
      }
    }
    this.volumeLfRevision += 1;
  }

  private abortFramePrepare(
    lights: readonly KernelStandardLightInput[],
  ): Result<readonly KernelStandardLightInput[], KernelError> {
    this.screenDrawCount = 0;
    this.activeScreenEntityKeys.clear();
    this.lighting.setLightFunctionAtlas(undefined);
    this.clearVolumeLightFunctionState();
    return ok(this.applyDisabledBrightness(lights));
  }

  private prepareAtlasForFrame(
    hooks: LightFunctionPrepareHooks,
    plan: LightFunctionAtlasFramePlan,
    frame: number,
    time: number,
    resolveTexture: LightFunctionTextureIdResolver,
  ): Result<TextureId | undefined, KernelError> {
    const atlas = this.ensureAtlas(plan);
    if (atlas === undefined) return ok(undefined);
    // A later view of the same frame reuses the bake when it plans the same slots & quality.
    if (!this.bakedFor(frame, time, plan.slotsToBake, plan.supersample, plan.slotResolution)) {
      this.prepareDraws(hooks, plan, time, resolveTexture);
      if (this.drawCount !== plan.slotsToBake.length) return ok(undefined);
      this.activeBake = {
        frame,
        time,
        supersample: plan.supersample,
        slotResolution: plan.slotResolution,
      };
    }
    if (this.installedAtlas !== atlas) {
      const installed = this.installBake(atlas, plan);
      if (!installed.ok) return installed;
    }
    return ok(atlas);
  }

  private publishPreparedOutputs(
    plan: LightFunctionAtlasFramePlan,
    atlas: TextureId,
    info: BufferId,
    atlasRenderable: boolean,
    settings: LightFunctionAtlasSettingsData,
    display: LightFunctionAtlasDisplay | undefined,
  ): Result<void, KernelError> {
    this.lighting.setLightFunctionAtlas({ atlas, info });
    if (atlasRenderable) {
      this.recordVolumeLightFunctionPlan(plan);
    } else {
      this.clearVolumeLightFunctionState();
    }
    if (atlasRenderable && settings.debugPreview && display !== undefined) {
      const installed = this.enablePreview(display.format);
      if (!installed.ok) return installed;
      this.preview = { ...display, settings };
    }
    return ok(undefined);
  }

  prepare(
    hooks: LightFunctionPrepareHooks,
    lights: readonly KernelStandardLightInput[],
    candidates: readonly LightFunctionAtlasCandidate[] | undefined,
    cameraPosition: readonly [number, number, number],
    frame: number,
    time: number,
    cameraPositions: readonly (readonly [number, number, number])[] | undefined,
    resolveTexture: LightFunctionTextureIdResolver,
    display?: LightFunctionAtlasDisplay,
    options?: LightFunctionPrepareOptions,
  ): Result<readonly KernelStandardLightInput[], KernelError> {
    this.activeBake = undefined;
    this.preview = undefined;
    this.screenDrawCount = 0;
    this.activeScreenEntityKeys.clear();
    if (
      candidates === undefined &&
      this.atlas === undefined &&
      this.installedScreenCapacity === 0
    ) {
      return ok(lights);
    }

    const settings = hooks.settings;
    const lightCount = this.selectEligibleLights(lights, candidates);
    const plan = this.allocator.planFrame({
      settings,
      cameraPosition,
      cameraPositions,
      candidates: this.selected,
      extendedLightingAvailable: true,
      deferredScreenSpaceAvailable: options?.deferredScreenSpaceAvailable,
      screenView: options?.screenView,
      maxTextureDimension2D: options?.maxTextureDimension2D,
    });

    const atlasRenderable = isLightFunctionPlanRenderable(plan, hooks.hasAssets);
    if (plan.enabled && !plan.degraded && hooks.hasAssets && plan.screenSpaceLights.length > 0) {
      this.prepareScreenDraws(hooks, plan, time, resolveTexture);
    }
    const screenRenderable = this.screenDrawCount > 0;

    hooks.publishStats(
      this.screenDrawCount === plan.stats.screenSpaceCount
        ? plan.stats
        : { ...plan.stats, screenSpaceCount: this.screenDrawCount },
    );

    if (!atlasRenderable && !screenRenderable) {
      this.lighting.setLightFunctionAtlas(undefined);
      this.clearVolumeLightFunctionState();
      return ok(this.applyFallback(lights, plan.fallbackBrightnessByEntity));
    }

    let atlas: TextureId | undefined;
    if (atlasRenderable) {
      const preparedAtlas = this.prepareAtlasForFrame(hooks, plan, frame, time, resolveTexture);
      if (!preparedAtlas.ok) return preparedAtlas;
      atlas = preparedAtlas.value;
    } else {
      atlas = this.whiteTexture('2d');
    }
    if (atlas === undefined) return this.abortFramePrepare(lights);

    if (screenRenderable) {
      const installedScreen = this.ensureScreenFeature(this.screenDrawCount);
      if (!installedScreen.ok) return installedScreen;
    }

    const info = this.uploadInfo(plan, lightCount);
    if (info === undefined) return this.abortFramePrepare(lights);
    const published = this.publishPreparedOutputs(
      plan,
      atlas,
      info,
      atlasRenderable,
      settings,
      display,
    );
    if (!published.ok) return published;
    return ok(this.applyFallback(lights, plan.fallbackBrightnessByEntity));
  }

  submitted(): void {
    const active = this.activeBake;
    if (active === undefined) return;
    this.bakedFrame = active.frame;
    this.bakedTime = active.time;
    this.bakedSupersample = active.supersample;
    this.bakedSlotResolution = active.slotResolution;
    this.bakedSlots.length = 0;
    for (let i = 0; i < this.drawCount; i++) {
      const slot = this.draws[i]?.slot;
      if (slot !== undefined) this.bakedSlots.push(slot.slotIndex, slot.materialHandle);
    }
    this.activeBake = undefined;
  }

  invalidateBaked(): void {
    this.activeBake = undefined;
    this.bakedFrame = -1;
    this.bakedTime = Number.NaN;
    this.bakedSupersample = false;
    this.bakedSlotResolution = 0;
    this.bakedSlots.length = 0;
  }

  override getVolumeLightFunctionBindings(): VolumeLightFunctionBindings {
    const active = this.lastLfIndexByEntity.size > 0;
    return {
      atlasTextureId: active ? this.atlas?.id : undefined,
      uvSpan: this.lastUvSpan,
      formatFlags: this.lastFormatFlags,
      primaryDirLfIndex: this.lastPrimaryDirLfIndex,
      infoBytes: active ? this.lastInfoBytes : undefined,
      revision: this.volumeLfRevision,
      indexForEntity: (entityKey: number) => this.lastLfIndexByEntity.get(entityKey) ?? 0,
    };
  }

  private clearVolumeLightFunctionState(): void {
    if (this.lastLfIndexByEntity.size > 0 || this.lastPrimaryDirLfIndex !== 0) {
      this.lastLfIndexByEntity.clear();
      this.lastPrimaryDirLfIndex = 0;
      this.lastUvSpan = 0;
      this.lastFormatFlags = 0;
      this.lastInfoBytes = undefined;
      this.lastInfoHash = 0;
      this.volumeLfRevision += 1;
    }
  }

  dispose(): void {
    this.lighting.setLightFunctionAtlas(undefined);
    if (this.featureInstalled) this.renderer.unregisterFeature(BAKE_FEATURE);
    if (this.installedScreenCapacity > 0) {
      this.renderer.unregisterFeature(LIGHT_FUNCTION_SCREEN_FEATURE);
    }
    this.disposePreview();
    if (this.atlas !== undefined) this.assets.destroyTexture(this.atlas.id);
    if (this.info !== undefined) this.assets.destroyBuffer(this.info.id);
    for (const { program } of this.programs.values()) this.assets.destroyShaderProgram(program);
    for (const { program } of this.screenPrograms.values()) {
      this.assets.destroyShaderProgram(program);
    }
    for (const sampler of this.ownedSamplers) this.assets.destroySampler(sampler);
    for (const texture of this.white.values()) this.assets.destroyTexture(texture);
  }

  private bakedFor(
    frame: number,
    time: number,
    slots: readonly LightFunctionAtlasBakeSlot[],
    supersample: boolean,
    slotResolution: number,
  ): boolean {
    if (
      this.bakedFrame !== frame ||
      !Object.is(this.bakedTime, time) ||
      this.bakedSupersample !== supersample ||
      this.bakedSlotResolution !== slotResolution
    ) {
      return false;
    }
    if (this.bakedSlots.length !== slots.length * 2) return false;
    for (const [i, slot] of slots.entries()) {
      if (this.bakedSlots[i * 2] !== slot.slotIndex) return false;
      if (this.bakedSlots[i * 2 + 1] !== slot.materialHandle) return false;
    }
    return true;
  }

  private ensureAtlas(plan: LightFunctionAtlasFramePlan): TextureId | undefined {
    const current = this.atlas;
    if (
      current !== undefined &&
      current.format === plan.format &&
      current.size === plan.atlasResolution
    ) {
      return current.id;
    }
    if (current !== undefined) this.assets.destroyTexture(current.id);
    this.atlas = undefined;
    this.bakedFrame = -1;
    const texture = this.assets.createTexture({
      label: `light-function-atlas-${plan.format}-${plan.atlasResolution}`,
      width: plan.atlasResolution,
      height: plan.atlasResolution,
      format: ATLAS_FORMAT_CODE[plan.format],
      usage:
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        GPU_TEXTURE_USAGE_COPY_SRC,
    });
    if (!texture.ok) return undefined;
    this.atlas = { id: texture.value, format: plan.format, size: plan.atlasResolution };
    return texture.value;
  }

  private uploadInfo(plan: LightFunctionAtlasFramePlan, lightCount: number): BufferId | undefined {
    const capacityLights = lightFunctionInfoBufferLightCapacity(lightCount);
    if (this.info === undefined || this.info.capacityLights < capacityLights) {
      if (this.info !== undefined) this.assets.destroyBuffer(this.info.id);
      this.info = undefined;
      const buffer = this.assets.createBuffer({
        label: 'light-function-atlas-info',
        size: capacityLights * LIGHT_FUNCTION_INFO_STRIDE_BYTES,
        usage: GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST,
      });
      if (!buffer.ok) return undefined;
      this.info = { id: buffer.value, capacityLights };
      this.infoStaging = new Float32Array(capacityLights * LIGHT_FUNCTION_INFO_STRIDE_FLOATS);
    }
    const packed = packLightFunctionInfoBuffer(plan.lightRecords, this.infoStaging, {
      slotByLight: this.slotByLight,
      lightCount,
      uvScale: plan.uvScale,
      formatFlags: plan.formatFlags,
      screenSpaceEntityKeys:
        this.activeScreenEntityKeys.size > 0 ? this.activeScreenEntityKeys : undefined,
    });
    const bytes = new Uint8Array(packed.floats.buffer, packed.floats.byteOffset, packed.byteLength);
    if (!this.assets.writeBuffer(this.info.id, 0, bytes).ok) return undefined;
    this.lastInfoBytes = bytes;
    return this.info.id;
  }

  private ensureScreenFeature(requiredDraws: number): Result<void, KernelError> {
    if (requiredDraws <= this.installedScreenCapacity) return ok(undefined);
    const nextCapacity = Math.max(8, Math.ceil(requiredDraws / 8) * 8);
    if (this.installedScreenCapacity > 0) {
      this.renderer.unregisterFeature(LIGHT_FUNCTION_SCREEN_FEATURE);
    }
    const feature = createDeferredLightFunctionScreenFeature(nextCapacity, {
      getDrawCount: () => this.screenDrawCount,
      getDraw: (slot) => this.screenDraws[slot],
      getFrameTime: () => this.screenFrameTime,
    });
    const res = this.renderer.registerFeature(feature);
    if (res.ok) this.installedScreenCapacity = nextCapacity;
    return res;
  }

  private prepareScreenDraws(
    hooks: LightFunctionPrepareHooks,
    plan: LightFunctionAtlasFramePlan,
    time: number,
    resolveTexture: LightFunctionTextureIdResolver,
  ): void {
    this.screenDrawCount = 0;
    this.screenFrameTime = time;
    this.activeScreenEntityKeys.clear();
    for (const rec of plan.screenSpaceLights) {
      const slotOneBased = this.slotByLight.get(rec.entityKey);
      if (slotOneBased === undefined || slotOneBased <= 0) continue;
      const material = hooks.resolveMaterial(rec.materialHandle);
      if (material === undefined || material.kind !== 'material') continue;
      const key = resolveScreenShaderKey(
        material,
        rec.screenShaderKey,
        hooks.resolveRuntimeShaderId,
      );
      if (key === undefined) continue;
      const found = hooks.findMaterialArtifact(key);
      if (found === undefined || !found.ok) continue;
      const program = this.screenProgram(key, found.value, material);
      if (program === undefined) continue;

      const draw: ScreenLightFunctionDraw = this.screenDraws[this.screenDrawCount] ?? {
        lightIndex: slotOneBased - 1,
        lightType: rec.lightType,
        uvMode: rec.uvMode,
        formatFlags: plan.formatFlags,
        fadeDistance: rec.fadeDistance,
        disabledBrightness: rec.disabledBrightness,
        fadeFraction: rec.fadeFraction,
        tanOuter: rec.tanOuter,
        boundsCenterX: rec.boundsCenter[0],
        boundsCenterY: rec.boundsCenter[1],
        boundsCenterZ: rec.boundsCenter[2],
        boundsRadius: rec.boundsRadius,
        worldToLight: new Float32Array(16),
        program: program.program,
        uniformBytes: undefined,
        textureBindings: [],
        textureIds: [],
        textureCube: [],
        samplerBindings: [],
        samplerIds: [],
        viewSet: undefined,
        materialSet: undefined,
        gbufSet: undefined,
        scissorX: 0,
        scissorY: 0,
        scissorW: 0,
        scissorH: 0,
      };
      draw.lightIndex = slotOneBased - 1;
      draw.lightType = rec.lightType;
      draw.uvMode = rec.uvMode;
      draw.formatFlags = plan.formatFlags;
      draw.fadeDistance = rec.fadeDistance;
      draw.disabledBrightness = rec.disabledBrightness;
      draw.fadeFraction = rec.fadeFraction;
      draw.tanOuter = rec.tanOuter;
      draw.boundsCenterX = rec.boundsCenter[0];
      draw.boundsCenterY = rec.boundsCenter[1];
      draw.boundsCenterZ = rec.boundsCenter[2];
      draw.boundsRadius = rec.boundsRadius;
      draw.worldToLight.set(rec.worldToLight);
      draw.program = program.program;

      if (!this.bindScreenMaterial(hooks, draw, program.derived, material, rec, resolveTexture)) {
        continue;
      }
      this.screenDraws[this.screenDrawCount] = draw;
      this.screenDrawCount += 1;
      this.activeScreenEntityKeys.add(rec.entityKey);
    }
  }

  private screenProgram(
    shaderKey: string,
    artifact: {
      readonly source: string;
      readonly paramSchema?: Parameters<typeof bakeParameterSchema>[1];
    },
    material: MaterialAsset,
  ): BakeProgram | undefined {
    const fast = this.screenProgramsByShader.get(shaderKey);
    if (
      fast !== undefined &&
      fast.artifactRef === artifact &&
      ((artifact.paramSchema?.length ?? 0) > 0 ||
        (fast.parametersRef === material.parameters &&
          fast.staticSwitchesRef === material.staticSwitches))
    ) {
      return fast;
    }
    const derived = derive(bakeParameterSchema(material, artifact.paramSchema, shaderKey));
    const cacheKey = `${shaderKey}|${derived.layoutIdentity}`;
    const existing = this.screenPrograms.get(cacheKey);
    if (existing !== undefined) {
      if (existing.artifactRef === artifact) this.screenProgramsByShader.set(shaderKey, existing);
      return existing;
    }
    const program = this.assets.registerShaderProgram({
      label: `light-function-screen-${shaderKey}`,
      code: artifact.source,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      bindGroupLayouts: [
        [
          { binding: 0, buffer: { type: 'uniform' } },
          { binding: 1, texture: { sampleType: 'depth' } },
        ],
        ...(derived.bglEntries.length > 0
          ? [kernelBindGroupLayout(derived.bglEntries, 'declared')]
          : []),
      ],
      colorFormats: ['rgba16float'],
      cullMode: 'none',
    });
    if (!program.ok) return undefined;
    const created: BakeProgram = {
      program: program.value,
      derived,
      artifactRef: artifact,
      parametersRef: material.parameters,
      staticSwitchesRef: material.staticSwitches,
    };
    this.screenPrograms.set(cacheKey, created);
    this.screenProgramsByShader.set(shaderKey, created);
    return created;
  }

  private bindScreenMaterial(
    hooks: LightFunctionPrepareHooks,
    draw: ScreenLightFunctionDraw,
    derived: DerivedMaterialInterface,
    material: MaterialAsset,
    rec: LightFunctionScreenSpaceLightRecord,
    resolveTexture: LightFunctionTextureIdResolver,
  ): boolean {
    const values = (material.values ?? {}) as Readonly<Record<string, MaterialValue | null>>;
    const defaults = getParamDefaults(material.parameters);
    const value = (name: string): MaterialValue | undefined => values[name] ?? defaults.get(name);

    draw.uniformBytes = undefined;
    const totalBytes = derived.uboLayout.totalBytes;
    if (totalBytes > 0) {
      const key = `${rec.materialHandle}:${derived.layoutIdentity}:${totalBytes}`;
      let uniform = this.uniforms.get(key);
      if (uniform === undefined) {
        const bytes = new Uint8Array(totalBytes);
        uniform = {
          bytes,
          floats: new Float32Array(bytes.buffer),
          ints: new Int32Array(bytes.buffer),
          uints: new Uint32Array(bytes.buffer),
        };
        this.uniforms.set(key, uniform);
      }
      uniform.bytes.fill(0);
      for (const member of derived.numericMembers) {
        writeNumericValue(uniform, member.offset, member.type, value(member.name));
      }
      for (const coord of derived.coordinateRecords) {
        const raw = value(coord.parameter);
        writeMaterialTextureCoordinateRecord(
          uniform.floats,
          coord.offset >>> 2,
          isTextureValueRecord(raw) ? raw.coordinates : undefined,
        );
      }
      draw.uniformBytes = uniform.bytes;
    }

    draw.textureBindings.length = 0;
    draw.textureIds.length = 0;
    draw.textureCube.length = 0;
    draw.samplerBindings.length = 0;
    draw.samplerIds.length = 0;
    for (const binding of derived.resourceBindings) {
      if (binding.kind === 'sampler') {
        const raw = value(binding.parameter ?? binding.name);
        const sampler = this.materialSampler(
          hooks,
          isTextureValueRecord(raw) ? raw.sampler : undefined,
        );
        if (sampler === undefined) return false;
        draw.samplerBindings.push(binding.binding);
        draw.samplerIds.push(sampler);
      } else if (binding.kind === 'texture') {
        const type = derived.parameterTypes.get(binding.name) ?? 'texture2d';
        if (type === 'texture_external') return false;
        const raw = value(binding.name);
        const dimension = fallbackDimension(type);
        const texture =
          (isTextureValueRecord(raw)
            ? resolveTexture(raw, type, rec.sourceEntity, rec.materialHandle)
            : undefined) ?? this.whiteTexture(dimension);
        if (texture === undefined) return false;
        draw.textureBindings.push(binding.binding);
        draw.textureIds.push(texture);
        draw.textureCube.push(dimension === 'cube');
      }
    }
    return true;
  }

  private prepareDraws(
    hooks: LightFunctionPrepareHooks,
    plan: LightFunctionAtlasFramePlan,
    time: number,
    resolveTexture: LightFunctionTextureIdResolver,
  ): void {
    this.drawCount = 0;
    if (!hooks.hasAssets) return;
    const required = plan.slotsToBake.length * LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS;
    if (this.bakeStaging.length < required) this.bakeStaging = new Float32Array(required);
    packLightFunctionBakeUniforms(
      plan.slotsToBake,
      time,
      plan.formatFlags,
      this.bakeStaging,
      plan.supersample,
    );
    for (const [index, slot] of plan.slotsToBake.entries()) {
      const material = hooks.resolveMaterial(slot.materialHandle);
      if (material === undefined || material.kind !== 'material') continue;
      const key = resolveBakeShaderKey(
        material,
        plan.format,
        slot.bakeShaderKey,
        hooks.resolveRuntimeShaderId,
      );
      if (key === undefined) continue;
      const found = hooks.findMaterialArtifact(key);
      if (found === undefined || !found.ok) continue;
      const program = this.bakeProgram(plan.format, key, found.value, material);
      if (program === undefined) continue;
      const draw = this.draws[this.drawCount] ?? {
        slot,
        uniformIndex: index,
        program,
        uniform: undefined,
        textureBindings: [],
        textureIds: [],
        textureCube: [],
        samplerBindings: [],
        samplerIds: [],
        viewSet: undefined,
        materialSet: undefined,
      };
      draw.slot = slot;
      draw.uniformIndex = index;
      draw.program = program;
      if (!this.bindMaterial(hooks, draw, material, slot, resolveTexture)) continue;
      this.draws[this.drawCount] = draw;
      this.drawCount += 1;
    }
  }

  private bakeProgram(
    format: LightFunctionAtlasFormat,
    shaderKey: string,
    artifact: {
      readonly source: string;
      readonly paramSchema?: Parameters<typeof bakeParameterSchema>[1];
    },
    material: MaterialAsset,
  ): BakeProgram | undefined {
    const fastKey = `${format}|${shaderKey}`;
    const fast = this.programsByShader.get(fastKey);
    if (
      fast !== undefined &&
      fast.artifactRef === artifact &&
      ((artifact.paramSchema?.length ?? 0) > 0 ||
        (fast.parametersRef === material.parameters &&
          fast.staticSwitchesRef === material.staticSwitches))
    ) {
      return fast;
    }
    const derived = derive(bakeParameterSchema(material, artifact.paramSchema, shaderKey));
    const cacheKey = `${fastKey}|${derived.layoutIdentity}`;
    const existing = this.programs.get(cacheKey);
    if (existing !== undefined) {
      if (existing.artifactRef === artifact) this.programsByShader.set(fastKey, existing);
      return existing;
    }
    const program = this.assets.registerShaderProgram({
      label: `light-function-bake-${format}-${shaderKey}`,
      code: artifact.source,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      // A material variant need not read every parameter it declares, so the layout is the
      // declaration: the bake uniform, then the material's derived group.
      bindGroupLayouts: [
        [{ binding: 0, buffer: { type: 'uniform' } }],
        ...(derived.bglEntries.length > 0
          ? [kernelBindGroupLayout(derived.bglEntries, 'declared')]
          : []),
      ],
      colorFormats: [format],
      cullMode: 'none',
    });
    if (!program.ok) return undefined;
    const created: BakeProgram = {
      program: program.value,
      derived,
      artifactRef: artifact,
      parametersRef: material.parameters,
      staticSwitchesRef: material.staticSwitches,
    };
    this.programs.set(cacheKey, created);
    this.programsByShader.set(fastKey, created);
    return created;
  }

  /** Fills the draw's material uniform, textures and samplers; false when one cannot resolve. */
  private bindMaterial(
    hooks: LightFunctionPrepareHooks,
    draw: BakeDraw,
    material: MaterialAsset,
    slot: LightFunctionAtlasBakeSlot,
    resolveTexture: LightFunctionTextureIdResolver,
  ): boolean {
    const { derived } = draw.program;
    const values = (material.values ?? {}) as Readonly<Record<string, MaterialValue | null>>;
    const defaults = getParamDefaults(material.parameters);
    const value = (name: string): MaterialValue | undefined => values[name] ?? defaults.get(name);

    draw.uniform = undefined;
    const totalBytes = derived.uboLayout.totalBytes;
    if (totalBytes > 0) {
      const key = `${slot.materialHandle}:${derived.layoutIdentity}:${totalBytes}`;
      let uniform = this.uniforms.get(key);
      if (uniform === undefined) {
        const bytes = new Uint8Array(totalBytes);
        uniform = {
          bytes,
          floats: new Float32Array(bytes.buffer),
          ints: new Int32Array(bytes.buffer),
          uints: new Uint32Array(bytes.buffer),
        };
        this.uniforms.set(key, uniform);
      }
      uniform.bytes.fill(0);
      for (const member of derived.numericMembers) {
        writeNumericValue(uniform, member.offset, member.type, value(member.name));
      }
      for (const coord of derived.coordinateRecords) {
        const raw = value(coord.parameter);
        writeMaterialTextureCoordinateRecord(
          uniform.floats,
          coord.offset >>> 2,
          isTextureValueRecord(raw) ? raw.coordinates : undefined,
        );
      }
      draw.uniform = uniform;
    }

    draw.textureBindings.length = 0;
    draw.textureIds.length = 0;
    draw.textureCube.length = 0;
    draw.samplerBindings.length = 0;
    draw.samplerIds.length = 0;
    for (const binding of derived.resourceBindings) {
      if (binding.kind === 'sampler') {
        const raw = value(binding.parameter ?? binding.name);
        const sampler = this.materialSampler(
          hooks,
          isTextureValueRecord(raw) ? raw.sampler : undefined,
        );
        if (sampler === undefined) return false;
        draw.samplerBindings.push(binding.binding);
        draw.samplerIds.push(sampler);
      } else if (binding.kind === 'texture') {
        const type = derived.parameterTypes.get(binding.name) ?? 'texture2d';
        // A video source reaches this executor as a kernel copy, never as an external texture.
        if (type === 'texture_external') return false;
        const raw = value(binding.name);
        const dimension = fallbackDimension(type);
        const texture =
          (isTextureValueRecord(raw)
            ? resolveTexture(raw, type, slot.primaryEntityKey, slot.materialHandle)
            : undefined) ?? this.whiteTexture(dimension);
        if (texture === undefined) return false;
        draw.textureBindings.push(binding.binding);
        draw.textureIds.push(texture);
        draw.textureCube.push(dimension === 'cube');
      }
    }
    return true;
  }

  private materialSampler(
    hooks: LightFunctionPrepareHooks,
    samplerRef: unknown,
  ): SamplerId | undefined {
    if (typeof samplerRef === 'number' && samplerRef > 0) {
      const asset = hooks.resolveSampler(samplerRef);
      if (asset !== undefined && asset.kind === 'sampler') {
        const cached = this.samplers.get(asset);
        if (cached !== undefined) return cached;
        const { kind: _kind, lodMinClamp: _min, lodMaxClamp: _max, ...desc } = asset;
        const sampler = this.assets.createSampler(desc);
        if (sampler.ok) {
          this.samplers.set(asset, sampler.value);
          this.ownedSamplers.push(sampler.value);
          return sampler.value;
        }
      }
    }
    if (this.defaultSampler === undefined) {
      const sampler = this.assets.createSampler({ minFilter: 'linear', magFilter: 'linear' });
      if (!sampler.ok) return undefined;
      this.defaultSampler = sampler.value;
      this.ownedSamplers.push(sampler.value);
    }
    return this.defaultSampler;
  }

  private whiteTexture(dimension: FallbackDimension): TextureId | undefined {
    const existing = this.white.get(dimension);
    if (existing !== undefined) return existing;
    const layers = dimension === 'cube' ? 6 : dimension === '2d-array' ? 2 : 1;
    const texture = this.assets.createTexture(
      {
        label: `light-function-fallback-white-${dimension}`,
        width: 1,
        height: 1,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
        arrayLayerCount: layers,
        usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
        ...(dimension === '3d' ? { dimension: '3d' as const } : {}),
        ...(dimension === 'cube' ? { textureBindingViewDimension: 'cube' as const } : {}),
      },
      new Uint8Array(layers * 4).fill(255),
    );
    if (!texture.ok) return undefined;
    this.white.set(dimension, texture.value);
    return texture.value;
  }

  private installBake(
    atlasId: TextureId,
    plan: LightFunctionAtlasFramePlan,
  ): Result<void, KernelError> {
    if (this.featureInstalled) this.renderer.unregisterFeature(BAKE_FEATURE);
    this.featureInstalled = false;
    const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: BAKE_FEATURE,
      stage: 'before-opaque',
      install: (builder, targets) => {
        const atlas = builder.importTexture(
          LIGHT_FUNCTION_ATLAS_RESOURCE,
          { width: plan.atlasResolution, height: plan.atlasResolution, format: plan.format },
          () => atlasId,
        );
        if (!atlas.ok) return atlas;
        targets.setExtra?.(LIGHT_FUNCTION_ATLAS_RESOURCE, atlas.value);
        const materialTextures = Object.entries(targets.extras ?? {})
          .filter(([name]) => name.startsWith(FEATURE_MATERIAL_TEXTURE_PREFIX))
          .map(([, texture]) => texture);
        const added = builder.addRasterPass(LIGHT_FUNCTION_ATLAS_BAKE_LABEL, {
          when: () => this.activeBake !== undefined,
          reads: materialTextures,
          colorAttachments: [
            { target: atlas.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare: (_frame, resources) => {
            for (let i = 0; i < this.drawCount; i++) {
              const draw = this.draws[i];
              if (draw === undefined) continue;
              const start = draw.uniformIndex * LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS;
              const bake = resources.writeUniform(
                this.bakeStaging.subarray(start, start + LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS),
              );
              draw.viewSet = resources
                .beginBindingSet()
                .bindUniformSlice(0, bake.offset, bake.length)
                .finish();
              draw.materialSet = undefined;
              if (draw.uniform === undefined && draw.textureIds.length === 0) continue;
              const set = resources.beginBindingSet();
              if (draw.uniform !== undefined) {
                const uniform = resources.writeUniform(draw.uniform.bytes);
                set.bindUniformSlice(0, uniform.offset, uniform.length);
              }
              for (const [t, texture] of draw.textureIds.entries()) {
                const slot = draw.textureBindings[t] ?? 0;
                if (draw.textureCube[t] === true) {
                  set.bindTextureView(slot, texture, { dimension: 'cube' });
                } else {
                  set.bindTexture(slot, texture);
                }
              }
              for (const [s, sampler] of draw.samplerIds.entries()) {
                set.bindSampler(draw.samplerBindings[s] ?? 0, sampler);
              }
              draw.materialSet = set.finish();
            }
          },
          encode: (pass) => {
            for (let i = 0; i < this.drawCount; i++) {
              const draw = this.draws[i];
              if (draw?.viewSet === undefined) continue;
              const { slot } = draw;
              const size = slot.slotResolution;
              pass.setViewport(slot.originX, slot.originY, size, size);
              pass.setScissor(slot.originX, slot.originY, size, size);
              pass.setShaderPipeline(draw.program.program);
              pass.setBindGroup(0, draw.viewSet);
              if (draw.materialSet !== undefined) pass.setBindGroup(1, draw.materialSet);
              pass.draw(3);
            }
          },
        });
        return added.ok ? ok(undefined) : added;
      },
    };
    const result = this.renderer.registerFeature(feature);
    this.featureInstalled = result.ok;
    if (result.ok) this.installedAtlas = atlasId;
    return result;
  }
}

export class KernelLightFunctionAtlas extends LightFunctionAtlasFrame {
  prepare(
    hooks: LightFunctionPrepareHooks,
    lights: readonly KernelStandardLightInput[],
    candidates: readonly LightFunctionAtlasCandidate[] | undefined,
    cameraPosition: readonly [number, number, number],
    _frame: number,
    _time: number,
    cameraPositions: readonly (readonly [number, number, number])[] | undefined,
    _resolveTexture?: LightFunctionTextureIdResolver,
    _display?: LightFunctionAtlasDisplay,
    _options?: LightFunctionPrepareOptions,
  ): Result<readonly KernelStandardLightInput[], KernelError> {
    if (candidates === undefined) return ok(lights);
    this.selectEligibleLights(lights, candidates);
    const plan = this.allocator.planFrame({
      settings: hooks.settings,
      cameraPosition,
      cameraPositions,
      candidates: this.selected,
      extendedLightingAvailable: false,
    });
    hooks.publishStats(plan.stats);
    return ok(this.applyFallback(lights, plan.fallbackBrightnessByEntity));
  }

  submitted(): void {}
  invalidateBaked(): void {}
  dispose(): void {}
}

function extractLightFnBakeShaderKeys(
  passes:
    | readonly {
        readonly name: string;
        readonly programs: readonly { readonly specializationKey?: string }[];
      }[]
    | undefined,
): Partial<Record<LightFunctionAtlasFormat, string>> | undefined {
  if (!passes) return undefined;
  let out: Partial<Record<LightFunctionAtlasFormat, string>> | undefined;
  for (const fmt of LIGHT_FUNCTION_ATLAS_FORMATS) {
    const k = passes.find((p) => p.name === lightFunctionBakePassName(fmt))?.programs[0]
      ?.specializationKey;
    if (k !== undefined) {
      out ??= {};
      out[fmt] = k;
    }
  }
  return out;
}

function extractLightFnScreenShaderKey(
  passes:
    | readonly {
        readonly name: string;
        readonly programs: readonly { readonly specializationKey?: string }[];
      }[]
    | undefined,
): string | undefined {
  return passes?.find((p) => p.name === LIGHT_FUNCTION_SCREEN_PASS_NAME)?.programs[0]
    ?.specializationKey;
}

function checkMaterialUsesVideo(
  mat: MaterialAsset,
  isVideoHandle: (h: number) => boolean,
): boolean {
  const rawUses = (raw: unknown): boolean => {
    const h =
      typeof raw === 'number'
        ? raw
        : raw && typeof raw === 'object' && 'texture' in raw
          ? Number((raw as { readonly texture?: unknown }).texture)
          : 0;
    return Number.isFinite(h) && h > 0 && isVideoHandle(h);
  };
  const paramVid =
    mat.parameters?.some(
      (p) => p.type === 'texture_external' || (p.default !== undefined && rawUses(p.default)),
    ) ?? false;
  return paramVid || Object.values(mat.values ?? {}).some((v) => v !== null && rawUses(v));
}

export function resolveKernelDirectLightFunctionSnapshot(params: {
  readonly entityNum: number;
  readonly matH: number;
  readonly resolved:
    | { readonly ok: true; readonly value: { readonly kind: string } }
    | { readonly ok: false; readonly error: unknown };
  readonly rawFields: Parameters<typeof sanitizeLightFunctionFields>[0];
  readonly getProjectionPasses: (mat: MaterialAsset) =>
    | readonly {
        readonly name: string;
        readonly programs: readonly { readonly specializationKey?: string }[];
      }[]
    | undefined;
  readonly guidOf: (matH: number) => string | undefined;
  readonly isVideoHandle: (h: number) => boolean;
  readonly onError: (err: unknown) => void;
}): LightFunctionSnapshot | undefined {
  const { entityNum, matH, resolved } = params;
  if (!resolved.ok || resolved.value.kind !== 'material') {
    params.onError(
      !resolved.ok
        ? resolved.error
        : new RhiError({
            code: 'asset-not-registered',
            expected: "LightFunction.material resolves to a 'light-function'-domain MaterialAsset",
            hint: "assign a cooked MaterialAsset with domain: 'light-function' to LightFunction.material",
            detail: { assetHandle: matH },
          }),
    );
    return undefined;
  }
  const mat = resolved.value as MaterialAsset;
  if (
    mat.domain !== 'light-function' ||
    !('lightFunction' in mat) ||
    mat.lightFunction === undefined
  ) {
    params.onError(
      new MaterialDomainMismatchError({
        entity: entityNum,
        materialHandle: matH,
        consumer: 'LightFunction',
        expectedDomains: ['light-function'],
        actualDomain: mat.domain ?? 'surface',
      }),
    );
    return undefined;
  }
  const fields = sanitizeLightFunctionFields(params.rawFields);
  const projectionPasses = params.getProjectionPasses(mat);
  const bakeShaderKeys = extractLightFnBakeShaderKeys(projectionPasses);
  const screenShaderKey = extractLightFnScreenShaderKey(projectionPasses);
  const usesVid = checkMaterialUsesVideo(mat, params.isVideoHandle);
  return {
    materialHandle: matH,
    materialInstanceId: matH,
    ...(mat.lightFunction.atlasCompatible === false ? { atlasCompatible: false } : {}),
    ...(usesVid ? { usesEntityVideo: true } : {}),
    materialGuid: params.guidOf(matH),
    ...(bakeShaderKeys ? { bakeShaderKeys } : {}),
    ...(screenShaderKey ? { screenShaderKey } : {}),
    ...fields,
  };
}
