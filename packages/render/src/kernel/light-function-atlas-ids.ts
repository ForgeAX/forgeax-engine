import { runtimeAssetRegistry, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import {
  type BindingSetId,
  type BufferId,
  type KernelAssetApi,
  type KernelError,
  type KernelRenderFeature,
  type KernelSceneLighting,
  type KernelStandardLightInput,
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
} from '@forgeax/engine-render-kernel';
import {
  type AssetHandle,
  type DerivedMaterialInterface,
  derive,
  type LightFunctionAtlasFormat,
  type MaterialAsset,
  type MaterialTextureValue,
  type MaterialValue,
  type SamplerAsset,
} from '@forgeax/engine-types';
import {
  publishLightFunctionAtlasStats,
  readLightFunctionAtlasSettings,
} from '../components/light-function';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_STORAGE } from '../gpu-usage';
import {
  type LightFunctionAtlasBakeSlot,
  type LightFunctionAtlasCandidate,
  type LightFunctionAtlasFramePlan,
  LightFunctionAtlasLightType,
} from '../prepare/light-function-atlas/types';
import {
  LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS,
  LIGHT_FUNCTION_INFO_STRIDE_BYTES,
  LIGHT_FUNCTION_INFO_STRIDE_FLOATS,
  lightFunctionInfoBufferLightCapacity,
  packLightFunctionBakeUniforms,
  packLightFunctionInfoBuffer,
} from '../record/light-function-atlas';
import { FEATURE_MATERIAL_TEXTURE_PREFIX } from './feature-bridge-resources';
import { kernelBindGroupLayout } from './kernel-bind-group-layout';
import {
  bakeParameterSchema,
  getParamDefaults,
  isTextureValueRecord,
  LIGHT_FUNCTION_ATLAS_BAKE_LABEL,
  resolveBakeShaderKey,
  writeMaterialTextureCoordinateRecord,
  writeNumericValue,
} from './light-function-atlas-bake';
import {
  LIGHT_FUNCTION_ATLAS_RESOURCE,
  type LightFunctionAtlasDisplay,
  LightFunctionAtlasFrame,
  type VolumeLightFunctionBindings,
} from './light-function-atlas-frame';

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
  private activeBake: { readonly frame: number; readonly time: number } | undefined;
  private bakedFrame = -1;
  private bakedTime = Number.NaN;
  private readonly bakedSlots: number[] = [];
  private featureInstalled = false;
  private readonly programs = new Map<string, BakeProgram>();
  private readonly programsByShader = new Map<string, BakeProgram>();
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
  private readonly lastLfIndexByEntity = new Map<number, number>();

  constructor(
    assets: KernelAssetApi,
    private readonly lighting: KernelSceneLighting,
    renderer: KernelStandardSceneRenderer,
  ) {
    super(assets, renderer);
  }

  prepare(
    world: World,
    lights: readonly KernelStandardLightInput[],
    candidates: readonly LightFunctionAtlasCandidate[] | undefined,
    cameraPosition: readonly [number, number, number],
    frame: number,
    time: number,
    cameraPositions: readonly (readonly [number, number, number])[] | undefined,
    resolveTexture: LightFunctionTextureIdResolver,
    display?: LightFunctionAtlasDisplay,
  ): Result<readonly KernelStandardLightInput[], KernelError> {
    this.activeBake = undefined;
    this.preview = undefined;
    if (candidates === undefined && this.atlas === undefined) return ok(lights);

    const settings = readLightFunctionAtlasSettings(world);
    const lightCount = this.selectEligibleLights(lights, candidates);
    const plan = this.allocator.planFrame({
      settings,
      cameraPosition,
      cameraPositions,
      candidates: this.selected,
      extendedLightingAvailable: true,
    });
    publishLightFunctionAtlasStats(world, plan.stats);

    if (
      !plan.enabled ||
      plan.degraded ||
      plan.slotsToBake.length === 0 ||
      world.assets === undefined
    ) {
      this.lighting.setLightFunctionAtlas(undefined);
      this.clearVolumeLightFunctionState();
      return ok(this.applyFallback(lights, plan.fallbackBrightnessByEntity));
    }
    const atlas = this.ensureAtlas(plan);
    const info = this.uploadInfo(plan, lightCount);
    if (atlas === undefined || info === undefined) {
      this.lighting.setLightFunctionAtlas(undefined);
      this.clearVolumeLightFunctionState();
      return ok(this.applyDisabledBrightness(lights));
    }
    // A later view of the same frame reuses the bake when it plans the same slots.
    if (!this.bakedFor(frame, time, plan.slotsToBake)) {
      this.prepareDraws(world, plan, time, resolveTexture);
      if (this.drawCount !== plan.slotsToBake.length) {
        this.lighting.setLightFunctionAtlas(undefined);
        this.clearVolumeLightFunctionState();
        return ok(this.applyDisabledBrightness(lights));
      }
      this.activeBake = { frame, time };
    }
    if (this.installedAtlas !== atlas) {
      const installed = this.installBake(atlas, plan);
      if (!installed.ok) return installed;
    }
    this.lighting.setLightFunctionAtlas({ atlas, info });
    this.lastUvSpan = plan.uvScale;
    this.lastFormatFlags = plan.formatFlags;
    this.lastLfIndexByEntity.clear();
    let primaryDirIdx = 0;
    for (const rec of plan.lightRecords) {
      const idx = this.slotByLight.get(rec.entityKey) ?? 0;
      if (idx > 0) {
        this.lastLfIndexByEntity.set(rec.entityKey, idx);
        if (rec.lightType === LightFunctionAtlasLightType.DIRECTIONAL && primaryDirIdx === 0) {
          primaryDirIdx = idx;
        }
      }
    }
    this.lastPrimaryDirLfIndex = primaryDirIdx;
    this.volumeLfRevision += 1;
    if (settings.debugPreview && display !== undefined) {
      const installed = this.enablePreview(display.format);
      if (!installed.ok) return installed;
      this.preview = { ...display, settings };
    }
    return ok(this.applyFallback(lights, plan.fallbackBrightnessByEntity));
  }

  submitted(): void {
    const active = this.activeBake;
    if (active === undefined) return;
    this.bakedFrame = active.frame;
    this.bakedTime = active.time;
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
      this.volumeLfRevision += 1;
    }
  }

  dispose(): void {
    this.lighting.setLightFunctionAtlas(undefined);
    if (this.featureInstalled) this.renderer.unregisterFeature(BAKE_FEATURE);
    this.disposePreview();
    if (this.atlas !== undefined) this.assets.destroyTexture(this.atlas.id);
    if (this.info !== undefined) this.assets.destroyBuffer(this.info.id);
    for (const { program } of this.programs.values()) this.assets.destroyShaderProgram(program);
    for (const sampler of this.ownedSamplers) this.assets.destroySampler(sampler);
    for (const texture of this.white.values()) this.assets.destroyTexture(texture);
  }

  private bakedFor(
    frame: number,
    time: number,
    slots: readonly LightFunctionAtlasBakeSlot[],
  ): boolean {
    if (this.bakedFrame !== frame || !Object.is(this.bakedTime, time)) return false;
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
    });
    const bytes = new Uint8Array(packed.floats.buffer, packed.floats.byteOffset, packed.byteLength);
    if (!this.assets.writeBuffer(this.info.id, 0, bytes).ok) return undefined;
    this.lastInfoBytes = bytes;
    return this.info.id;
  }

  private prepareDraws(
    world: World,
    plan: LightFunctionAtlasFramePlan,
    time: number,
    resolveTexture: LightFunctionTextureIdResolver,
  ): void {
    this.drawCount = 0;
    if (world.assets === undefined) return;
    const required = plan.slotsToBake.length * LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS;
    if (this.bakeStaging.length < required) this.bakeStaging = new Float32Array(required);
    packLightFunctionBakeUniforms(plan.slotsToBake, time, plan.formatFlags, this.bakeStaging);
    const registry = runtimeAssetRegistry(world.assets);
    for (const [index, slot] of plan.slotsToBake.entries()) {
      const resolved = runtimeAssets(registry).resolveAsset<MaterialAsset>(
        slot.materialHandle as AssetHandle<'material'>,
      );
      if (!resolved.ok || resolved.value.kind !== 'material') continue;
      const material = resolved.value;
      const key = resolveBakeShaderKey(material, plan.format, slot.bakeShaderKey);
      if (key === undefined) continue;
      const found = registry.shaderRegistry?.findMaterialArtifact(key);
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
      if (!this.bindMaterial(registry, draw, material, slot, resolveTexture)) continue;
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
    registry: ReturnType<typeof runtimeAssetRegistry>,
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
          registry,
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
    registry: ReturnType<typeof runtimeAssetRegistry>,
    samplerRef: unknown,
  ): SamplerId | undefined {
    if (typeof samplerRef === 'number' && samplerRef > 0) {
      const resolved = runtimeAssets(registry).resolveAsset<SamplerAsset>(
        samplerRef as AssetHandle<'sampler'>,
      );
      if (resolved.ok && resolved.value.kind === 'sampler') {
        const asset = resolved.value;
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
