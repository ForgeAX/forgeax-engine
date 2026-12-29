import {
  type BindingSetBuilder,
  type KernelAssetApi,
  type KernelBindGroupLayoutEntry,
  type KernelColorTargetDesc,
  type KernelError,
  type KernelGraphFrameResources,
  type KernelPipelineTargets,
  type KernelShaderProgramDesc,
  type KernelStandardPipelineFrame,
  kernelErr,
  ok,
  type Result,
  type SamplerId,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import {
  CLOUD_KERNEL_FEATURE,
  type CloudKernelLayer,
  type CloudPrograms,
  type CloudRenderContext,
} from './kernel-types';
import { cloudVolumeLayout, cloudVolumeWgsl } from './kernel-wgsl';
import { CloudFrameUniform } from './tracing/frame';

/** One registration owner per enabled layer. The scene registry owns all material
 * textures, including STBN. No texture here outlives its asset version. */
export class CloudResources implements CloudRenderContext, CloudPrograms {
  private readonly handles = new Map<string, ShaderProgramId>();
  private readonly auxiliaryUniforms = new CloudFrameUniform();
  private wrap: SamplerId | undefined;
  private linear: SamplerId | undefined;
  layer: CloudKernelLayer | undefined;
  readonly programs = this;

  constructor(private readonly assets: KernelAssetApi) {}

  get programCount(): number {
    return this.handles.size;
  }

  activate(next: CloudKernelLayer): Result<void, KernelError> {
    if (this.layer?.material.programIdentity !== next.material.programIdentity)
      this.releasePrograms();
    if (next.textures.length > 0 && this.wrap === undefined) {
      const sampler = this.assets.createSampler({
        label: 'cloud.volume.sampler',
        minFilter: 'linear',
        magFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        addressModeW: 'repeat',
      });
      if (!sampler.ok) return sampler;
      this.wrap = sampler.value;
    } else if (next.textures.length === 0 && this.wrap !== undefined) {
      this.assets.destroySampler(this.wrap);
      this.wrap = undefined;
    }
    this.layer = next;
    return ok(undefined);
  }

  linearSampler(): Result<SamplerId, KernelError> {
    if (this.linear !== undefined) return ok(this.linear);
    const sampler = this.assets.createSampler({
      label: 'cloud.vrt.sampler',
      minFilter: 'linear',
      magFilter: 'linear',
    });
    if (sampler.ok) this.linear = sampler.value;
    return sampler;
  }

  register(
    key: string,
    describe: () => KernelShaderProgramDesc,
  ): Result<ShaderProgramId, KernelError> {
    const cached = this.handles.get(key);
    if (cached !== undefined) return ok(cached);
    const registered = this.assets.registerShaderProgram({
      ...describe(),
      label: `${CLOUD_KERNEL_FEATURE}.${key}`,
    });
    if (registered.ok) this.handles.set(key, registered.value);
    return registered;
  }

  raster(
    key: string,
    code: () => string,
    colorFormats: readonly GPUTextureFormat[],
    colorTargets?: readonly KernelColorTargetDesc[],
    vertexEntryPoint = 'vs_main',
    sampleCount: 1 | 4 = 1,
    volumeBindings?: readonly KernelBindGroupLayoutEntry[],
  ): Result<ShaderProgramId, KernelError> {
    const layer = this.layer;
    if (volumeBindings && !layer)
      return kernelErr(
        'kernel-handle-invalid',
        CLOUD_KERNEL_FEATURE,
        'an active material',
        'install the volume layer before compiling its passes',
      );
    return this.register(key, () => ({
      code: code(),
      layoutFamilyId: 0,
      vertexEntryPoint,
      fragmentEntryPoint: 'fs_main',
      sampleCount,
      ...(colorTargets ? { colorTargets } : { colorFormats }),
      ...(volumeBindings && layer
        ? { bindGroupLayouts: [cloudVolumeLayout(layer.material, volumeBindings, false)] }
        : {}),
    }));
  }

  compute(key: string, code: () => string, volumeBindings?: readonly KernelBindGroupLayoutEntry[]) {
    const layer = this.layer;
    return this.register(key, () => ({
      code: code(),
      layoutFamilyId: 0,
      computeEntryPoint: 'cs_main',
      ...(volumeBindings && layer
        ? { bindGroupLayouts: [cloudVolumeLayout(layer.material, volumeBindings, true)] }
        : {}),
    }));
  }

  volumeWgsl(view: 'shadow' | 'capture', targets?: KernelPipelineTargets): string {
    return cloudVolumeWgsl((this.layer as CloudKernelLayer).material, view, false, targets);
  }

  bindMaterial(
    set: BindingSetBuilder,
    resources: KernelGraphFrameResources,
    current: CloudKernelLayer,
  ): void {
    const slice = resources.writeUniform(current.material.parameters);
    set.bindUniformSlice(32, slice.offset, slice.length);
    const textures = current.textures;
    for (let i = 0; i < textures.length; i++) {
      set.bindTexture(33 + i, textures[i] as (typeof textures)[number]);
    }
    if (textures.length > 0 && this.wrap !== undefined)
      set.bindSampler(33 + textures.length, this.wrap);
  }

  bindVolume(
    set: BindingSetBuilder,
    resources: KernelGraphFrameResources,
    frame: KernelStandardPipelineFrame,
    view: 'shadow' | 'capture',
    position?: readonly [number, number, number],
  ): void {
    const current = this.layer as CloudKernelLayer;
    this.auxiliaryUniforms.auxiliary(frame, current, view, position);
    const slice = resources.writeUniform(this.auxiliaryUniforms.bytes);
    set.bindUniformSlice(0, slice.offset, slice.length);
    this.bindMaterial(set, resources, current);
  }

  private releasePrograms(): void {
    for (const id of this.handles.values()) this.assets.destroyShaderProgram(id);
    this.handles.clear();
  }

  release(): void {
    this.releasePrograms();
    if (this.wrap !== undefined) this.assets.destroySampler(this.wrap);
    if (this.linear !== undefined) this.assets.destroySampler(this.linear);
    this.wrap = this.linear = undefined;
    this.layer = undefined;
  }
}
