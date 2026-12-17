import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelRenderFeature,
  type KernelStandardLightInput,
  type KernelStandardPipelineFrame,
  type KernelStandardSceneRenderer,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { LIGHT_FUNCTION_ATLAS_DEBUG_PIP_WGSL } from '@forgeax/engine-shader';
import {
  type LightFunctionAtlasSettingsData,
  lightFunctionAtlasFormatFlags,
} from '../components/light-function';
import { LightFunctionAtlasAllocator } from '../prepare/light-function-atlas/allocator';
import type { LightFunctionAtlasCandidate } from '../prepare/light-function-atlas/types';
import { LIGHT_FUNCTION_ATLAS_DEBUG_PIP_LABEL } from './light-function-atlas-bake';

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
