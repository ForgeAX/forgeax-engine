// Post-scene Ambient Occlusion KernelRenderFeature for Three.js `EffectComposer` `GTAOPass`.
// Evaluates half-resolution screen-space depth AO, bilateral depth-plane blur, and HDR color
// modulation at stage `'after-transparent'` (matching Three.js `RenderPass -> GTAOPass -> OutputPass`,
// including unlit `MeshBasicMaterial` scenes) while keeping ECS Forward `E-P0-6` untouched.

import {
  type BindingSetId,
  COLOR_DOMAIN_LINEAR_HDR,
  createKernelHdrpAoShaders,
  invertProjectionMat4,
  type KernelAssetApi,
  type KernelHdrpAoShaders,
  type KernelRenderFeature,
  type KernelStandardCameraInput,
  type KernelStandardPipelineFrame,
  ok,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';

export const DIRECT_COMPOSER_AO_FEATURE_NAME = 'three.direct.composer-gtao';

const SSAO_UNIFORM_FLOATS = 64; // 3 mat4 (48) + 4 vec4 (16) = 256 bytes
const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const COMPOSER_AO_MODULATE_WGSL = /* wgsl */ `
struct FullscreenOutput {
  @builtin(position) position : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@vertex
fn vs_ssao(@builtin(vertex_index) index : u32) -> FullscreenOutput {
  let p = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return FullscreenOutput(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var t_hdr : texture_2d<f32>;
@group(0) @binding(1) var t_ao : texture_2d<f32>;
@group(0) @binding(2) var s_lin : sampler;

@fragment
fn fs_ao_modulate(in : FullscreenOutput) -> @location(0) vec4<f32> {
  let dims = vec2<i32>(textureDimensions(t_hdr, 0));
  let px = clamp(vec2<i32>(in.position.xy), vec2<i32>(0), dims - vec2<i32>(1));
  let hdr = textureLoad(t_hdr, px, 0);
  let ao = textureSampleLevel(t_ao, s_lin, in.uv, 0.0).r;
  return vec4<f32>(hdr.rgb * ao, hdr.a);
}
`;

export class DirectComposerAoController {
  readonly featureName = DIRECT_COMPOSER_AO_FEATURE_NAME;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;

  private readonly assets: KernelAssetApi;
  private readonly hdrFormat: GPUTextureFormat;
  private readonly supportsCompute: boolean;
  private aoShaders: KernelHdrpAoShaders | undefined;
  private modulateShaderId: ShaderProgramId = 0 as ShaderProgramId;
  private activeConfig: NonNullable<KernelStandardCameraInput['ao']> | undefined;
  private enabled = false;
  private disposed = false;
  private readonly uboF32 = new Float32Array(SSAO_UNIFORM_FLOATS);
  private readonly uboBytes = new Uint8Array(this.uboF32.buffer);
  private readonly invProjScratch = new Float32Array(16);

  constructor(assets: KernelAssetApi, hdrFormat: GPUTextureFormat, supportsCompute: boolean) {
    this.assets = assets;
    this.hdrFormat = hdrFormat;
    this.supportsCompute = supportsCompute;
    this.feature = {
      name: this.featureName,
      stage: 'after-transparent',
      enabled: false,
      install: (builder, targets) => this.installPasses(builder, targets),
    };
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  sync(ao: KernelStandardCameraInput['ao'] | undefined): {
    readonly enabled: boolean;
    readonly changed: boolean;
  } {
    const wantEnabled = ao?.enabled === true;
    if (!wantEnabled) {
      const changed = this.enabled;
      this.enabled = false;
      this.activeConfig = undefined;
      return { enabled: false, changed };
    }
    if (!this.ensureResources()) {
      const changed = this.enabled;
      this.enabled = false;
      this.activeConfig = undefined;
      return { enabled: false, changed };
    }
    const changed = !this.enabled;
    this.enabled = true;
    this.activeConfig = ao;
    return { enabled: true, changed };
  }

  private ensureResources(): boolean {
    if (this.disposed) return false;
    if (this.aoShaders === undefined) {
      const res = createKernelHdrpAoShaders(this.assets, this.hdrFormat, this.supportsCompute);
      if (!res.ok) return false;
      this.aoShaders = res.value;
    }
    if (this.modulateShaderId === 0) {
      const modRes = this.assets.registerShaderProgram({
        code: COMPOSER_AO_MODULATE_WGSL,
        vertexEntryPoint: 'vs_ssao',
        fragmentEntryPoint: 'fs_ao_modulate',
        layoutFamilyId: 0,
        colorFormats: [this.hdrFormat],
        label: 'three.direct.composer-ao.modulate',
      });
      if (!modRes.ok) return false;
      this.modulateShaderId = modRes.value;
    }
    return true;
  }

  private writeUniforms(frame: KernelStandardPipelineFrame): void {
    const view = frame.camera.view;
    this.uboF32.set(
      view !== undefined && view.length >= 16 ? view.subarray(0, 16) : IDENTITY_MAT4,
      0,
    );
    const proj = frame.camera.proj;
    if (proj !== undefined && proj.length >= 16) {
      this.uboF32.set(proj.subarray(0, 16), 16);
      invertProjectionMat4(proj, this.invProjScratch);
    } else {
      this.uboF32.set(IDENTITY_MAT4, 16);
      invertProjectionMat4(undefined, this.invProjScratch);
    }
    this.uboF32.set(this.invProjScratch, 32);
    const cfg = this.activeConfig;
    this.uboF32[48] = cfg?.intensity ?? 0.5;
    this.uboF32[49] = cfg?.radius ?? 0.5;
    this.uboF32[50] = 0.025;
    this.uboF32[51] = cfg?.samples ?? 16;
    this.uboF32[52] = 1.0;
    this.uboF32[53] = cfg?.thickness ?? 0.5;
    this.uboF32[54] = 1.0;
    this.uboF32[55] = 1.0;
  }

  private installPasses(
    builder: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[0],
    targets: Parameters<KernelRenderFeature<KernelStandardPipelineFrame>['install']>[1],
  ): ReturnType<KernelRenderFeature<KernelStandardPipelineFrame>['install']> {
    const shaders = this.aoShaders;
    const depthHandle = targets.resolvedDepth ?? targets.sceneDepth;
    if (
      !this.enabled ||
      shaders === undefined ||
      this.modulateShaderId === 0 ||
      depthHandle === undefined
    ) {
      return ok(undefined);
    }
    const rawRes = builder.createTexture('three.composer-ssao-raw', {
      format: 'rgba8unorm',
      scale: 0.5,
    });
    if (!rawRes.ok) return rawRes;
    const blurRes = builder.createTexture('three.composer-ssao-blur', {
      format: 'r8unorm',
      scale: 0.5,
    });
    if (!blurRes.ok) return blurRes;
    const aoOut = builder.createTexture('three.composer-hdr-ao', {
      format: targets.hdrFormat ?? this.hdrFormat,
      colorDomain: COLOR_DOMAIN_LINEAR_HDR,
    });
    if (!aoOut.ok) return aoOut;

    const hdrIn = targets.currentColor ?? targets.sceneColor;
    const depthView = builder.view(depthHandle, { aspect: 'depth-only' });
    const useMsaaDepth = targets.resolvedDepth === undefined;

    let calcBg: BindingSetId = 0 as BindingSetId;
    const calcPass = builder.addRasterPass('three.composer-ssao-calc', {
      when: (frame) => !frame.compositeOnly,
      reads: [depthView],
      colorAttachments: [
        { target: rawRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 0.5, 0.5, 1] },
      ],
      prepare: (frame, res) => {
        this.writeUniforms(frame);
        const uSsao = res.writeUniform(this.uboBytes);
        const uKernel = res.writeUniform(shaders.kernelBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, uSsao.offset, uSsao.length);
        b.bindUniformSlice(1, uKernel.offset, uKernel.length);
        b.bindTexture(2, shaders.noiseTexture);
        b.bindSampler(3, shaders.noiseSampler);
        res.bindTexture(b, 4, depthView);
        calcBg = b.finish();
      },
      encode: (pass, frame) => {
        if (calcBg === 0) return;
        const msaa = useMsaaDepth && frame.sampleCount === 4;
        pass.drawFullscreen(msaa ? shaders.forwardDepthCalcMsaa : shaders.forwardDepthCalc, calcBg);
      },
    });
    if (!calcPass.ok) return calcPass;

    let blurBg: BindingSetId = 0 as BindingSetId;
    const blurPass = builder.addRasterPass('three.composer-ssao-blur', {
      when: (frame) => !frame.compositeOnly,
      reads: [depthView, rawRes.value],
      colorAttachments: [
        { target: blurRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [1, 1, 1, 1] },
      ],
      prepare: (_frame, res) => {
        const uSsao = res.writeUniform(this.uboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, uSsao.offset, uSsao.length);
        res.bindTexture(b, 1, depthView);
        res.bindTexture(b, 2, rawRes.value);
        blurBg = b.finish();
      },
      encode: (pass, frame) => {
        if (blurBg === 0) return;
        const msaa = useMsaaDepth && frame.sampleCount === 4;
        pass.drawFullscreen(msaa ? shaders.forwardDepthBlurMsaa : shaders.forwardDepthBlur, blurBg);
      },
    });
    if (!blurPass.ok) return blurPass;

    let modBg: BindingSetId = 0 as BindingSetId;
    const modId = this.modulateShaderId;
    const modPass = builder.addRasterPass('three.composer-ssao-apply', {
      when: (frame) => !frame.compositeOnly,
      reads: [hdrIn, blurRes.value],
      colorAttachments: [
        { target: aoOut.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      prepare: (frame, res) => {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, hdrIn);
        res.bindTexture(b, 1, blurRes.value);
        b.bindSampler(2, frame.postSampler);
        modBg = b.finish();
      },
      encode: (pass) => {
        if (modBg === 0) return;
        pass.drawFullscreen(modId, modBg);
      },
    });
    if (!modPass.ok) return modPass;

    targets.setCurrentColor?.(aoOut.value);
    return ok(undefined);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.enabled = false;
    this.activeConfig = undefined;
    if (this.modulateShaderId !== 0) {
      this.assets.destroyShaderProgram(this.modulateShaderId);
      this.modulateShaderId = 0 as ShaderProgramId;
    }
    this.aoShaders?.dispose();
    this.aoShaders = undefined;
  }
}
