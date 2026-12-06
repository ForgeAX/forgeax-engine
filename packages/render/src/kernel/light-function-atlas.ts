import { runtimeAssetRegistry } from '@forgeax/engine-assets-runtime/internal';
import type { World } from '@forgeax/engine-ecs';
import { videoSourceExtent } from '@forgeax/engine-graphics-extras';
import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelRenderFeature,
  type KernelSceneLightFunctions,
  type KernelStandardLightInput,
  type KernelStandardPipelineFrame,
  type KernelStandardSceneRenderer,
  MAX_KERNEL_LIGHTS,
  ok,
  type PipelineId,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type {
  BindGroupEntry,
  ExternalTexture,
  RenderPipeline,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import { LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL } from '@forgeax/engine-shader';
import {
  type LightFunctionAtlasSettingsData,
  lightFunctionAtlasFormatFlags,
  publishLightFunctionAtlasStats,
  readLightFunctionAtlasSettings,
} from '../components/light-function';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { LightFunctionAtlasAllocator } from '../prepare/light-function-atlas/allocator';
import { LightFunctionAtlasGpuResources } from '../prepare/light-function-atlas/resources';
import type {
  LightFunctionAtlasCandidate,
  LightFunctionAtlasFramePlan,
} from '../prepare/light-function-atlas/types';
import { worldRenderResources } from '../publication/resource-scope';
import { LIGHT_FUNCTION_BAKE_UBO_STRIDE_BYTES } from '../record/light-function-atlas';
import { FEATURE_MATERIAL_TEXTURE_PREFIX } from './feature-bridge-resources';
import {
  type BakeContext,
  LIGHT_FUNCTION_ATLAS_BAKE_LABEL,
  LIGHT_FUNCTION_ATLAS_DEBUG_PIP_LABEL,
  type PreparedAtlasBakeDraw,
  prepareAtlasBakeDraws,
} from './light-function-atlas-bake';

const BAKE_FEATURE = 'kernel.light-function-atlas';
const ATLAS_RESOURCE = 'light-function-atlas';
const PREVIEW_FEATURE = 'kernel.light-function-atlas-preview';

interface AtlasDisplay {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
}

interface ActiveBake {
  readonly frame: number;
  readonly plan: LightFunctionAtlasFramePlan;
}

interface VideoCopy {
  readonly texture: Texture;
  readonly view: TextureView;
  readonly width: number;
  readonly height: number;
  frame: number;
}

/** Owns the current view's atlas bake and the borrowed texture registered in the graph. */
export class KernelLightFunctionAtlas {
  private readonly allocator = new LightFunctionAtlasAllocator();
  private readonly draws: PreparedAtlasBakeDraw[] = [];
  private readonly slotByLight = new Map<number, number>();
  private readonly selected: LightFunctionAtlasCandidate[] = [];
  private readonly pipelineIds = new WeakMap<RenderPipeline, PipelineId>();
  private readonly offsets: Uint32Array[] = [];
  private readonly materialSets: (BindingSetId | undefined)[] = [];
  private readonly videoCopies = new Map<string, VideoCopy>();
  private readonly usedVideoCopies = new Set<string>();
  private frameImports = new WeakMap<HTMLVideoElement | VideoFrame, ExternalTexture>();
  private videoFrameNumber = -1;
  private readonly rhi: KernelSceneLightFunctions | undefined;
  private gpu: LightFunctionAtlasGpuResources | undefined;
  private atlasId: TextureId | undefined;
  private atlasView: TextureView | undefined;
  private activeBake: ActiveBake | undefined;
  private featureInstalled = false;
  private preview:
    | (AtlasDisplay & { readonly settings: LightFunctionAtlasSettingsData })
    | undefined;
  private previewProgram: ShaderProgramId | undefined;
  private previewSampler: SamplerId | undefined;
  private readonly previewUniform = new Float32Array(8);

  constructor(
    private readonly assets: KernelAssetApi,
    private readonly renderer: KernelStandardSceneRenderer,
  ) {
    this.rhi = assets.sceneLightFunctions;
  }

  prepare(
    world: World,
    lights: readonly KernelStandardLightInput[],
    candidates: readonly LightFunctionAtlasCandidate[] | undefined,
    cameraPosition: readonly [number, number, number],
    frame: number,
    time: number,
    cameraPositions: readonly (readonly [number, number, number])[] | undefined,
    resolveTexture: BakeContext['resolveTexture'],
    display?: AtlasDisplay,
  ): Result<readonly KernelStandardLightInput[], KernelError> {
    this.activeBake = undefined;
    this.preview = undefined;
    const rhi = this.rhi;
    if (candidates === undefined && this.gpu === undefined) return ok(lights);

    const settings = readLightFunctionAtlasSettings(world);
    const lightCount = this.selectEligibleLights(lights, candidates);
    const plan = this.allocator.planFrame({
      settings,
      cameraPosition,
      cameraPositions,
      candidates: this.selected,
      extendedLightingAvailable:
        rhi !== undefined && this.assets.registerBorrowedTexture !== undefined,
    });
    publishLightFunctionAtlasStats(world, plan.stats);

    if (rhi === undefined || plan.slotsToBake.length === 0 || world.assets === undefined) {
      rhi?.setBindings(undefined);
      return ok(this.applyFallback(lights, plan.fallbackBrightnessByEntity));
    }
    rhi.flush();
    this.gpu ??= new LightFunctionAtlasGpuResources(rhi.device);
    const gpu = this.gpu;
    const prepared = gpu.prepareForFrame(frame, plan, time, {
      slotByLight: this.slotByLight,
      lightCount,
      uvScale: plan.uvScale,
      formatFlags: plan.formatFlags,
    });
    const target = prepared.atlasTarget;
    if (target === undefined) return ok(lights);
    if (prepared.shouldBake) {
      if (this.videoFrameNumber !== frame) {
        this.videoFrameNumber = frame;
        this.frameImports = new WeakMap();
      }
      this.usedVideoCopies.clear();
      prepareAtlasBakeDraws(
        {
          rhi,
          registry: runtimeAssetRegistry(world.assets),
          whiteTexture: gpu.fallbackAtlasView,
          resolveTexture,
        },
        plan,
        gpu.group0BakeBindGroupLayout,
        this.draws,
      );
      if (this.draws.length !== plan.slotsToBake.length) {
        rhi.setBindings(undefined);
        return ok(
          lights.map((light) => {
            const fallback = this.selected.find((candidate) => candidate.entityKey === light.id);
            return fallback === undefined
              ? light
              : {
                  ...light,
                  intensity: light.intensity * fallback.lightFunction.disabledBrightness,
                };
          }),
        );
      }
      this.activeBake = { frame, plan };
    }
    if (this.atlasView !== target.view) {
      if (this.atlasId !== undefined) this.assets.unregisterBorrowedTexture?.(this.atlasId);
      this.atlasView = target.view;
      this.atlasId = this.assets.registerBorrowedTexture?.(
        target.texture,
        target.view,
        plan.atlasResolution,
        plan.atlasResolution,
        plan.format,
      );
      const installed = this.installBake(plan);
      if (!installed.ok) return installed;
    }
    rhi.setBindings(prepared.bindings);
    if (settings.debugPreview && display !== undefined) {
      const installed = this.enablePreview(display.format);
      if (!installed.ok) return installed;
      this.preview = { ...display, settings };
    }
    return ok(this.applyFallback(lights, plan.fallbackBrightnessByEntity));
  }

  private selectEligibleLights(
    lights: readonly KernelStandardLightInput[],
    candidates: readonly LightFunctionAtlasCandidate[] | undefined,
  ): number {
    const lightCount = Math.min(lights.length, MAX_KERNEL_LIGHTS);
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

  videoBinding(
    world: World,
    entity: number,
    clip: number,
    parameterType: string,
  ): BindGroupEntry['resource'] | undefined {
    const device = this.rhi?.device;
    if (device === undefined) return undefined;
    const source = worldRenderResources(world).videoFrame(entity, clip);
    const extent = source === undefined ? undefined : videoSourceExtent(source);
    if (source === undefined || extent === undefined) return undefined;
    if (parameterType === 'texture_external') {
      const existing = this.frameImports.get(source);
      if (existing !== undefined) return { kind: 'externalTexture', value: existing };
      const result = device.importExternalTexture({ source, label: 'light-function-video' });
      if (!result.ok) return undefined;
      this.frameImports.set(source, result.value);
      return { kind: 'externalTexture', value: result.value };
    }
    if (parameterType !== 'texture' && parameterType !== 'texture2d') return undefined;

    const key = `${entity}:${clip}`;
    this.usedVideoCopies.add(key);
    const { width, height } = extent;
    let entry = this.videoCopies.get(key);
    if (entry === undefined || entry.width !== width || entry.height !== height) {
      const texture = device.createTexture({
        label: 'light-function-video-copy',
        size: { width, height, depthOrArrayLayers: 1 },
        format: 'rgba8unorm',
        usage:
          GPU_TEXTURE_USAGE_COPY_DST |
          GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
          GPU_TEXTURE_USAGE_TEXTURE_BINDING,
      });
      if (!texture.ok) return undefined;
      const view = device.createTextureView(texture.value, {});
      if (!view.ok) {
        device.destroyTexture(texture.value);
        return undefined;
      }
      if (entry !== undefined) device.destroyTexture(entry.texture);
      entry = { texture: texture.value, view: view.value, width, height, frame: -1 };
      this.videoCopies.set(key, entry);
    }
    if (entry.frame !== this.videoFrameNumber) {
      const copied = device.queue.copyExternalImageToTexture(
        { source, flipY: false },
        { texture: entry.texture },
        { width, height },
      );
      if (!copied.ok) return undefined;
      entry.frame = this.videoFrameNumber;
    }
    return { kind: 'textureView', value: entry.view };
  }

  private applyFallback(
    lights: readonly KernelStandardLightInput[],
    fallback: ReadonlyMap<number, number>,
  ): readonly KernelStandardLightInput[] {
    if (fallback.size === 0) return lights;
    return lights.map((light) => {
      const scale = fallback.get(light.id);
      return scale === undefined ? light : { ...light, intensity: light.intensity * scale };
    });
  }

  private enablePreview(format: GPUTextureFormat): Result<void, KernelError> {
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
        const atlas = targets.extras?.[ATLAS_RESOURCE];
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

  private installBake(plan: LightFunctionAtlasFramePlan): Result<void, KernelError> {
    if (this.featureInstalled) this.renderer.unregisterFeature(BAKE_FEATURE);
    const atlasId = this.atlasId;
    const gpu = this.gpu;
    const rhi = this.rhi;
    if (atlasId === undefined || gpu === undefined || rhi === undefined) return ok(undefined);
    const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: BAKE_FEATURE,
      stage: 'before-opaque',
      install: (builder, targets) => {
        const atlas = builder.importTexture(
          ATLAS_RESOURCE,
          {
            width: plan.atlasResolution,
            height: plan.atlasResolution,
            format: plan.format,
          },
          () => atlasId,
        );
        if (!atlas.ok) return atlas;
        targets.setExtra?.(ATLAS_RESOURCE, atlas.value);
        const materialTextures = Object.entries(targets.extras ?? {})
          .filter(([name]) => name.startsWith(FEATURE_MATERIAL_TEXTURE_PREFIX))
          .map(([, texture]) => texture);
        let viewSet: BindingSetId | undefined;
        const added = builder.addRasterPass(LIGHT_FUNCTION_ATLAS_BAKE_LABEL, {
          when: () => this.activeBake !== undefined,
          reads: materialTextures,
          colorAttachments: [
            { target: atlas.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
          ],
          prepare: (_frame, resources) => {
            viewSet = resources.beginBindingSet().finish();
            rhi.bindGroupForFrame(viewSet, gpu.group0BakeBindGroup);
            for (const [i, draw] of this.draws.entries()) {
              const materialSet =
                draw.materialBindings === undefined
                  ? undefined
                  : resources.beginBindingSet().finish();
              if (materialSet !== undefined && draw.materialBindings !== undefined) {
                rhi.bindGroupForFrame(materialSet, draw.materialBindings);
              }
              this.materialSets[i] = materialSet;
            }
          },
          encode: (pass) => {
            if (viewSet === undefined) return;
            for (const [i, draw] of this.draws.entries()) {
              const { slot } = draw;
              let pipeline = this.pipelineIds.get(draw.pipeline);
              if (pipeline === undefined) {
                pipeline = this.assets.registerExternalPipeline(draw.pipeline);
                this.pipelineIds.set(draw.pipeline, pipeline);
              }
              this.offsets[i] ??= new Uint32Array(1);
              const offset = this.offsets[i];
              offset[0] = draw.uniformIndex * LIGHT_FUNCTION_BAKE_UBO_STRIDE_BYTES;
              pass.setViewport(
                slot.originX,
                slot.originY,
                slot.slotResolution,
                slot.slotResolution,
              );
              pass.setScissor(slot.originX, slot.originY, slot.slotResolution, slot.slotResolution);
              pass.setPipeline(pipeline);
              pass.setBindGroup(0, viewSet, offset);
              const materialSet = this.materialSets[i];
              if (materialSet !== undefined) pass.setBindGroup(1, materialSet);
              pass.draw(3);
            }
          },
        });
        return added.ok ? ok(undefined) : added;
      },
    };
    const result = this.renderer.registerFeature(feature);
    this.featureInstalled = result.ok;
    return result;
  }

  submitted(): void {
    const active = this.activeBake;
    if (active === undefined) return;
    this.gpu?.markBaked(active.frame, active.plan.format, active.plan.atlasResolution);
    for (const [key, copy] of this.videoCopies) {
      if (this.usedVideoCopies.has(key)) continue;
      this.rhi?.device.destroyTexture(copy.texture);
      this.videoCopies.delete(key);
    }
    this.activeBake = undefined;
  }

  dispose(): void {
    this.rhi?.flush();
    this.rhi?.setBindings(undefined);
    if (this.featureInstalled) this.renderer.unregisterFeature(BAKE_FEATURE);
    if (this.atlasId !== undefined) this.assets.unregisterBorrowedTexture?.(this.atlasId);
    if (this.previewProgram !== undefined) {
      this.renderer.unregisterFeature(PREVIEW_FEATURE);
      this.assets.destroyShaderProgram(this.previewProgram);
    }
    if (this.previewSampler !== undefined) this.assets.destroySampler(this.previewSampler);
    for (const copy of this.videoCopies.values()) this.rhi?.device.destroyTexture(copy.texture);
    this.videoCopies.clear();
    this.gpu?.dispose();
  }
}
