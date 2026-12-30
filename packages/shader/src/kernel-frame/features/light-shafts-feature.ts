import {
  LIGHT_SHAFTS_BLOOM_APPLY_WGSL,
  LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_MSAA_WGSL,
  LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_WGSL,
  LIGHT_SHAFTS_BLUR_BLOOM_FIXED_12_WGSL,
  LIGHT_SHAFTS_BLUR_BLOOM_WGSL,
  LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_FIXED_12_WGSL,
  LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_WGSL,
  LIGHT_SHAFTS_BLUR_OCCLUSION_FIXED_12_WGSL,
  LIGHT_SHAFTS_BLUR_OCCLUSION_WGSL,
  LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_MSAA_WGSL,
  LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_WGSL,
  LIGHT_SHAFTS_OCCLUSION_FINISH_WGSL,
} from '../../embedded-wgsl.js';
import { COLOR_DOMAIN_LINEAR_HDR } from '../command-stream.js';
import {
  DEFAULT_LIGHT_SHAFTS_PROFILE,
  LIGHT_SHAFT_OCCLUSION_EXTRA_KEY,
  LIGHT_SHAFT_OCCLUSION_FEATURE_NAME,
  PREPASS_CENTER_DEPTH_EXTRA_KEY,
  resolveLightShaftBloomFormat,
  resolveLightShaftOcclusionFormat,
} from '../feature-keys.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphFrameResources,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
  KernelOwnedAssetApi,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../kernel-primitives.js';
import { type KernelError, ok, type Result } from '../kernel-primitives.js';
import type {
  KernelLightShaftBloomInspection,
  KernelLightShaftConsumers,
  KernelLightShaftOcclusionInspection,
  KernelStandardCameraInput,
  KernelStandardLightShaftsProfile,
  KernelStandardPipelineFrame,
} from '../types.js';

export {
  DEFAULT_LIGHT_SHAFTS_PROFILE,
  LIGHT_SHAFT_OCCLUSION_EXTRA_KEY,
  LIGHT_SHAFT_OCCLUSION_FEATURE_NAME,
  resolveLightShaftBloomFormat,
  resolveLightShaftOcclusionFormat,
};
export const LIGHT_SHAFT_BLOOM_FEATURE_NAME = 'kernel.light-shaft-bloom';
export const MAX_LIGHT_SHAFT_BLOOM_LIGHTS = 4;
export const LIGHT_SHAFT_PARAMS_BYTES = 96;

const UNIFORM_ALIGN_BYTES = 256;
const UNIFORM_ALIGN_FLOATS = UNIFORM_ALIGN_BYTES / 4;
const LIGHT_SHAFT_PARAMS_FLOATS = LIGHT_SHAFT_PARAMS_BYTES / 4;
const GPU_BUFFER_COPY_DST = 0x08;
const GPU_BUFFER_UNIFORM = 0x40;
const NO_CONSUMERS: KernelLightShaftConsumers = {
  atmosphere: false,
  analyticFog: false,
  volumetricFog: false,
};
const MAX_BLURS = 6;
const APPLY_BLEND: GPUBlendState = {
  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
  alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
};

type Extent = { width: number; height: number };
type Frame = KernelStandardPipelineFrame;
type SkipReason = KernelLightShaftOcclusionInspection['skipReason'];
type EyeSource = () => BufferId | undefined;
type ScaledSize = Extent | { readonly scale: number };

function clampDownsampleFactor(value: number): number {
  return Math.max(1, Math.min(8, Math.round(value)));
}

function formatBytesPerPixel(format: GPUTextureFormat): number {
  if (format === 'r16float') return 2;
  if (format === 'rgba16float') return 8;
  if (format === 'rgba32float') return 16;
  return 4;
}

function resolveFrameOneOverPreExposure(frame: Frame): number {
  const direct = frame.oneOverPreExposure;
  if (direct !== undefined && Number.isFinite(direct) && direct > 0) {
    return direct;
  }
  const pre = frame.preExposure;
  if (pre !== undefined && Number.isFinite(pre) && pre > 0) {
    return 1 / pre;
  }
  return 1;
}

export function lightShaftScaledExtent(
  internal: Extent,
  downSampleFactor: number,
  out: Extent = { width: 0, height: 0 },
): Extent {
  const f = clampDownsampleFactor(downSampleFactor);
  out.width = Math.max(1, Math.ceil(internal.width / f));
  out.height = Math.max(1, Math.ceil(internal.height / f));
  return out;
}

export function resolveLightShaftBlurFraction(
  firstPassDistance: number,
  numSamples: number,
  passIndex: number,
): number {
  return Math.min(firstPassDistance * (0.4 * numSamples) ** passIndex, 1);
}

export function resolveLightShaftEffectiveDirection(
  direction: ArrayLike<number>,
  overrideDirection: ArrayLike<number> | undefined,
  out: Float32Array,
): Float32Array {
  let v = direction;
  if (overrideDirection !== undefined) {
    const ox = Number(overrideDirection[0]);
    const oy = Number(overrideDirection[1]);
    const oz = Number(overrideDirection[2]);
    if (ox * ox + oy * oy + oz * oz > 1e-12) v = overrideDirection;
  }
  const vx = Number(v[0]);
  const vy = Number(v[1]);
  const vz = Number(v[2]);
  const len = Math.hypot(vx, vy, vz) || 1;
  out[0] = vx / len;
  out[1] = vy / len;
  out[2] = vz / len;
  return out;
}

/** Writes origin.xy, aspect.xy and inverse aspect.xy to the first six uniform lanes. */
export function projectLightShaftOrigin(
  unjitteredViewProj: ArrayLike<number>,
  effectiveDirection: ArrayLike<number>,
  downWidth: number,
  downHeight: number,
  out: Float32Array,
): boolean {
  const m = unjitteredViewProj;
  const x = -Number(effectiveDirection[0]);
  const y = -Number(effectiveDirection[1]);
  const z = -Number(effectiveDirection[2]);
  const w = Number(m[3]) * x + Number(m[7]) * y + Number(m[11]) * z;
  if (!(w > 1e-6) || !Number.isFinite(w)) return false;
  const u = (0.5 * (Number(m[0]) * x + Number(m[4]) * y + Number(m[8]) * z)) / w;
  const v = (-0.5 * (Number(m[1]) * x + Number(m[5]) * y + Number(m[9]) * z)) / w;
  const radius = Math.hypot(u, v);
  if (!Number.isFinite(radius)) return false;
  const scale = radius > 100 ? 100 / radius : 1;
  out[0] = 0.5 + u * scale;
  out[1] = ((0.5 + v * scale) * downHeight) / downWidth;
  out[2] = 1;
  out[3] = downWidth / downHeight;
  out[4] = 1;
  out[5] = downHeight / downWidth;
  return true;
}

interface ShaftLight {
  readonly lightEntityId: number;
  readonly direction: ArrayLike<number>;
  readonly overrideDirection?: ArrayLike<number> | undefined;
  readonly occlusionDepthRange: number;
}

export interface LightShaftBloomLight extends ShaftLight {
  readonly bloomScale: number;
  readonly bloomThreshold: number;
  readonly bloomMaxBrightness: number;
  readonly bloomTint: ArrayLike<number>;
}

interface ShaftParams extends Partial<KernelStandardLightShaftsProfile> {
  readonly camera?: KernelStandardCameraInput;
  readonly captureView?: boolean;
  readonly isOrtho?: boolean;
  readonly postProcessing?: boolean;
  readonly directOutput?: boolean;
}

export interface LightShaftOcclusionRuntimeParams extends ShaftParams, ShaftLight {
  readonly active: boolean;
  readonly occlusionMaskDarkness: number;
  readonly consumers: KernelLightShaftConsumers;
}

export interface LightShaftBloomRuntimeParams extends ShaftParams {
  readonly lights: readonly LightShaftBloomLight[];
  readonly manualExposure: number;
  readonly autoExposureActive: boolean;
}

type Light = LightShaftOcclusionRuntimeParams | LightShaftBloomLight;

function writeBloomLightParams(bloom: LightShaftBloomLight | undefined, out: Float32Array): void {
  if (!bloom) {
    out[13] = 0;
    out[14] = 0;
    out[16] = 1;
    out[17] = 1;
    out[18] = 1;
    out[19] = 0;
    return;
  }
  out[13] = bloom.bloomScale;
  out[14] = bloom.bloomMaxBrightness;
  out[16] = Number(bloom.bloomTint[0]);
  out[17] = Number(bloom.bloomTint[1]);
  out[18] = Number(bloom.bloomTint[2]);
  out[19] = bloom.bloomThreshold;
}

/**
 * Packs the 96-byte LightShaftParams UBO.
 * Note: lightShaftParams.w (out[15]) carries occlusionMaskDarkness in Occlusion passes
 * and oneOverPreExposure in Bloom passes (aligning with View.PreExposure without UBO bloat).
 * The projection array may alias out.
 */
export function packLightShaftParams(
  light: Light,
  origin: ArrayLike<number>,
  extent: Extent,
  near: number,
  far: number,
  blurFraction: number,
  numSamples: number,
  manualExposure: number,
  autoExposure: boolean,
  out: Float32Array,
  oneOverPreExposure = 1,
): Float32Array {
  for (let i = 0; i < 6; i++) out[i] = Number(origin[i]);
  const halfU = 0.5 / extent.width;
  const halfV = 0.5 / extent.height;
  out[6] = halfU;
  out[7] = halfV;
  out[8] = 1 - halfU;
  out[9] = 1 - halfV;
  out[10] = near;
  out[11] = Number.isFinite(far) ? far : 0;
  out[12] = 1 / light.occlusionDepthRange;
  const safeInvPreExposure =
    Number.isFinite(oneOverPreExposure) && oneOverPreExposure > 0 ? oneOverPreExposure : 1;
  out[15] = 'occlusionMaskDarkness' in light ? light.occlusionMaskDarkness : safeInvPreExposure;
  writeBloomLightParams('bloomScale' in light ? light : undefined, out);
  out[20] = blurFraction;
  out[21] = numSamples;
  out[22] = manualExposure;
  out[23] = Number(autoExposure);
  return out;
}

interface ShaftOptions {
  readonly supportsMsaaDepth?: boolean;
  readonly enabled?: boolean;
}
export interface LightShaftOcclusionKernelFeatureOptions extends ShaftOptions {
  readonly r16floatRenderable?: boolean;
}
export interface LightShaftBloomKernelFeatureOptions extends ShaftOptions {
  readonly rg11b10ufloatRenderable?: boolean;
  readonly eyeAdaptationSource?: EyeSource;
}

interface ShaftHandle<P, I> {
  readonly feature: KernelRenderFeature<Frame>;
  getTopologyKey(): number;
  prepareView(camera: KernelStandardCameraInput, directOutput: boolean): number;
  setParams(params: P | undefined): void;
  inspect(): I;
  dispose(): void;
}
export type LightShaftOcclusionKernelFeatureHandle = ShaftHandle<
  LightShaftOcclusionRuntimeParams,
  KernelLightShaftOcclusionInspection
>;
export interface LightShaftBloomKernelFeatureHandle
  extends ShaftHandle<LightShaftBloomRuntimeParams, KernelLightShaftBloomInspection> {
  setEyeAdaptationSource(source: EyeSource | undefined): void;
}

interface UniformOffsets {
  baseOffset: number;
  blurBaseOffset: number;
}

interface BlurShaderSpec {
  readonly code: string;
  readonly stage: string;
}

function isUnsupportedView(
  params: ShaftParams,
  camera: KernelStandardCameraInput | undefined,
  direct: boolean,
): boolean {
  if (direct || params.directOutput || params.captureView || params.isOrtho) return true;
  if (params.postProcessing === false || camera?.postProcessing === false) return true;
  return camera?.projection === 'orthographic' || camera?.proj?.[15] === 1;
}

function isPositiveBloomLight(light: LightShaftBloomLight): boolean {
  if (!(light.bloomScale > 0 && light.bloomMaxBrightness > 0)) return false;
  const t = light.bloomTint;
  return Math.max(Number(t[0]) || 0, Number(t[1]) || 0, Number(t[2]) || 0) > 0;
}

function resolveDepthTarget(
  targets: KernelPipelineTargets,
  supportsMsaaDepth: boolean | undefined,
): { readonly depth: KernelGraphTextureHandle | undefined; readonly msaa: boolean } {
  const ex = targets.extras;
  const resolved =
    targets.resolvedDepth ??
    ex?.resolvedDepth ??
    ex?.['opaque-depth'] ??
    ex?.[PREPASS_CENTER_DEPTH_EXTRA_KEY];
  const msaa = Boolean(ex?.msaaColor) && supportsMsaaDepth !== false && !ex?.['msaa-center-only'];
  const depth = msaa ? targets.sceneDepth : (resolved ?? targets.sceneDepth);
  return { depth, msaa };
}

interface LightShaftTopologyViewOwner {
  consumeOrPrepareView(camera: KernelStandardCameraInput, directOutput: boolean): number;
}

const LIGHT_SHAFT_PASSES_BY_FEATURE = new WeakMap<
  KernelRenderFeature<Frame>,
  LightShaftTopologyViewOwner
>();

export function prepareLightShaftFeatureView(
  feature: KernelRenderFeature<Frame>,
  camera: KernelStandardCameraInput,
  directOutput: boolean,
): number | undefined {
  return LIGHT_SHAFT_PASSES_BY_FEATURE.get(feature)?.consumeOrPrepareView(camera, directOutput);
}

abstract class ShaftPassBase<TParams extends ShaftParams> implements LightShaftTopologyViewOwner {
  abstract readonly feature: KernelRenderFeature<Frame>;

  protected readonly programs = new Map<string, ShaderProgramId>();
  protected readonly dir = new Float32Array(3);
  protected readonly selectOrigin = new Float32Array(6);
  protected readonly packedUniforms = new Float32Array((1 + MAX_BLURS) * UNIFORM_ALIGN_FLOATS);
  protected readonly uniforms = new Float32Array(
    this.packedUniforms.buffer,
    0,
    LIGHT_SHAFT_PARAMS_FLOATS,
  );
  protected readonly packedViews = Array.from(
    { length: 1 + MAX_BLURS },
    (_, extraSlices) =>
      new Uint8Array(
        this.packedUniforms.buffer,
        0,
        extraSlices * UNIFORM_ALIGN_BYTES + LIGHT_SHAFT_PARAMS_BYTES,
      ),
  );
  protected readonly extent: Extent = { width: 0, height: 0 };
  protected params: TParams | undefined;
  protected reason: SkipReason = 'disabled';
  protected format: GPUTextureFormat = 'rgba16float';
  protected count = 0;
  protected blurs = 0;
  protected divisor = 2;
  protected fixed12 = true;
  protected disposed = false;

  private lastCamera: KernelStandardCameraInput | undefined;
  private lastDirectOutput = false;
  private lastTopologyKey = 0;
  private topologyCacheFresh = false;

  constructor(
    protected readonly assets: KernelOwnedAssetApi,
    protected readonly baseOptions: ShaftOptions,
  ) {}

  getTopologyKey(): number {
    return this.lastTopologyKey;
  }

  prepareView(camera: KernelStandardCameraInput, directOutput: boolean): number {
    this.lastTopologyKey = this.select(camera, directOutput);
    this.lastCamera = camera;
    this.lastDirectOutput = directOutput;
    this.topologyCacheFresh = false;
    return this.lastTopologyKey;
  }

  consumeOrPrepareView(camera: KernelStandardCameraInput, directOutput: boolean): number {
    if (
      this.topologyCacheFresh &&
      camera === this.lastCamera &&
      directOutput === this.lastDirectOutput
    ) {
      this.topologyCacheFresh = false;
      return this.lastTopologyKey;
    }
    return this.prepareView(camera, directOutput);
  }

  setParams(params: TParams | undefined): void {
    this.params = params;
    this.onParamsUpdated(params);
    const directOutput = params?.directOutput === true;
    this.lastTopologyKey = this.select(params?.camera, directOutput);
    this.lastCamera = params?.camera;
    this.lastDirectOutput = directOutput;
    this.topologyCacheFresh = params?.camera !== undefined;
  }

  protected onParamsUpdated(_params: TParams | undefined): void {}
  protected abstract resolveFormat(): GPUTextureFormat;
  protected abstract selectVisibleLights(
    params: TParams,
    camera: KernelStandardCameraInput | undefined,
    direct: boolean,
  ): SkipReason;

  protected project(
    light: ShaftLight,
    camera: KernelStandardCameraInput,
    out: Float32Array,
  ): boolean {
    resolveLightShaftEffectiveDirection(light.direction, light.overrideDirection, this.dir);
    return projectLightShaftOrigin(
      camera.unjitteredViewProj ?? camera.viewProj,
      this.dir,
      this.extent.width || 1,
      this.extent.height || 1,
      out,
    );
  }

  private filter(
    params: TParams | undefined,
    camera: KernelStandardCameraInput | undefined,
    direct: boolean,
  ): SkipReason {
    if (this.disposed || this.baseOptions.enabled === false || params?.enabled === false) {
      return 'profile-disabled';
    }
    if (!params) return 'disabled';
    return this.selectVisibleLights(params, camera, direct);
  }

  protected select(camera: KernelStandardCameraInput | undefined, direct: boolean): number {
    const p = this.params;
    const defaults = DEFAULT_LIGHT_SHAFTS_PROFILE;
    this.count = 0;
    this.reason = this.filter(p, camera, direct);
    this.divisor = clampDownsampleFactor(p?.downSampleFactor ?? defaults.downSampleFactor);
    this.blurs = Math.min(MAX_BLURS, Math.max(0, Math.round(p?.blurPasses ?? defaults.blurPasses)));
    this.fixed12 = Math.round(p?.numSamples ?? defaults.numSamples) === 12;
    this.format = this.resolveFormat();
    if (this.count === 0) return 0;
    // Only graph shape dimensions participate in the graph cache key.
    return (
      this.count |
      (this.divisor << 3) |
      (this.blurs << 7) |
      (Number(this.format === 'rgba16float') << 10) |
      (Number(this.fixed12) << 11)
    );
  }

  protected program(
    code: string,
    format: GPUTextureFormat,
    stage: string,
    apply = false,
  ): Result<ShaderProgramId, KernelError> {
    const key = `${stage}.${format}`;
    const existing = this.programs.get(key);
    if (existing !== undefined) return ok(existing);
    const res = this.assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorTargets: [apply ? { format, blendState: APPLY_BLEND, writeMask: 0x7 } : { format }],
      label: `${this.feature.name}.${key}`,
    });
    if (res.ok) this.programs.set(key, res.value);
    return res;
  }

  protected writePackedLightUniforms(
    light: Light,
    frame: Frame,
    res: KernelGraphFrameResources,
    offsets: UniformOffsets,
    manualExposure: number,
    autoExposure: boolean,
    oneOverPreExposure: number,
  ): void {
    const p = this.params;
    if (!p) return;
    const camera = frame.camera;
    this.project(light, camera, this.uniforms);
    const samples = p.numSamples ?? DEFAULT_LIGHT_SHAFTS_PROFILE.numSamples;
    packLightShaftParams(
      light,
      this.uniforms,
      this.extent,
      camera.near ?? 0.1,
      camera.far ?? 0,
      0,
      samples,
      manualExposure,
      autoExposure,
      this.uniforms,
      oneOverPreExposure,
    );
    if (this.blurs > 0) {
      const firstDist = p.firstPassDistance ?? DEFAULT_LIGHT_SHAFTS_PROFILE.firstPassDistance;
      for (let b = 0; b < this.blurs; b++) {
        const dstBase = (b + 1) * UNIFORM_ALIGN_FLOATS;
        this.packedUniforms.set(this.uniforms, dstBase);
        this.packedUniforms[dstBase + 20] = resolveLightShaftBlurFraction(firstDist, samples, b);
      }
      offsets.baseOffset = res.writeUniform(this.packedViews[this.blurs] as Uint8Array).offset;
      offsets.blurBaseOffset = offsets.baseOffset + UNIFORM_ALIGN_BYTES;
    } else {
      offsets.baseOffset = res.writeUniform(this.packedViews[0] as Uint8Array).offset;
    }
  }

  protected addRadialBlurPass(
    builder: KernelRenderGraphBuilderLike<Frame>,
    passName: string,
    spec: BlurShaderSpec,
    input: KernelGraphTextureHandle,
    output: KernelGraphTextureHandle,
    offsets: UniformOffsets,
    blurIndex: number,
  ): Result<void, KernelError> {
    const shader = this.program(spec.code, this.format, spec.stage);
    if (!shader.ok) return shader;
    let bg: BindingSetId;
    return builder.addRasterPass(passName, {
      reads: [input],
      colorAttachments: [{ target: output, loadOp: 'clear', storeOp: 'store' }],
      prepare: (frame, res) => {
        const bind = res.beginBindingSet();
        bind.bindUniformSlice(
          0,
          offsets.blurBaseOffset + blurIndex * UNIFORM_ALIGN_BYTES,
          LIGHT_SHAFT_PARAMS_BYTES,
        );
        res.bindTexture(bind, 1, input);
        bind.bindSampler(2, frame.postSampler);
        bg = bind.finish() as BindingSetId;
      },
      encode: (pass) => pass.drawFullscreen(shader.value, bg),
    });
  }

  protected resolveScaledSize(targets: KernelPipelineTargets): ScaledSize {
    const extent =
      targets.sceneExtent ??
      (targets.sceneScale === undefined || targets.sceneScale >= 0.999
        ? targets.surfaceExtent
        : undefined);
    if (extent) {
      const scaled = lightShaftScaledExtent(extent, this.divisor);
      Object.assign(this.extent, scaled);
      return scaled;
    }
    return { scale: (targets.sceneScale ?? 1) / this.divisor };
  }

  protected updateFrameExtent(size: ScaledSize, frame: Frame): void {
    if ('width' in size) {
      this.extent.width = size.width;
      this.extent.height = size.height;
      return;
    }
    this.extent.width = Math.max(1, Math.round(frame.width * size.scale));
    this.extent.height = Math.max(1, Math.round(frame.height * size.scale));
  }

  protected inspectBase(passNames: readonly string[]) {
    const bpp = formatBytesPerPixel(this.format);
    return {
      status: this.reason === null ? ('active' as const) : ('skipped' as const),
      skipReason: this.reason,
      extent: { ...this.extent },
      format: this.format,
      passNames,
      estimatedTransientBytes: this.count ? this.extent.width * this.extent.height * bpp * 2 : 0,
    };
  }

  protected disposeBase(): void {
    for (const id of this.programs.values()) this.assets.destroyShaderProgram(id);
    this.programs.clear();
    this.params = undefined;
    this.lastCamera = undefined;
    this.lastTopologyKey = 0;
    this.topologyCacheFresh = false;
    this.select(undefined, false);
  }
}

class OcclusionShaftPasses extends ShaftPassBase<LightShaftOcclusionRuntimeParams> {
  readonly feature: KernelRenderFeature<Frame>;
  private visibleLight: LightShaftOcclusionRuntimeParams | undefined;

  constructor(
    assets: KernelOwnedAssetApi,
    private readonly options: LightShaftOcclusionKernelFeatureOptions,
  ) {
    super(assets, options);
    this.feature = {
      name: LIGHT_SHAFT_OCCLUSION_FEATURE_NAME,
      stage: 'after-opaque',
      samplesSceneColorOnly: true,
      before: [
        'kernel.atmosphere-sky',
        'kernel.atmosphere-sky.aerial',
        'kernel.opaque-fog',
        'kernel.volumetric-cloud',
        'kernel.water-advanced',
      ],
      enabled: options.enabled ?? true,
      install: (builder, targets) => this.install(builder, targets),
      consumeOrPrepareView: (camera: KernelStandardCameraInput, directOutput: boolean) =>
        this.consumeOrPrepareView(camera, directOutput),
    } as KernelRenderFeature<Frame>;
    LIGHT_SHAFT_PASSES_BY_FEATURE.set(this.feature, this);
  }

  protected override resolveFormat(): GPUTextureFormat {
    return resolveLightShaftOcclusionFormat(this.options.r16floatRenderable ?? false);
  }

  protected override selectVisibleLights(
    params: LightShaftOcclusionRuntimeParams,
    camera: KernelStandardCameraInput | undefined,
    direct: boolean,
  ): SkipReason {
    this.visibleLight = undefined;
    if (!params.active || params.occlusionMaskDarkness === 1) return 'disabled';
    const c = params.consumers;
    if (!c.atmosphere && !c.analyticFog && !c.volumetricFog) return 'no-scattering-consumer';
    if (isUnsupportedView(params, camera, direct)) return 'unsupported-view';
    if (camera && !this.project(params, camera, this.selectOrigin)) return 'behind-camera';
    this.visibleLight = params;
    this.count = 1;
    return null;
  }

  private blurSpec(fusedFinish: boolean): BlurShaderSpec {
    if (fusedFinish) {
      return {
        code: this.fixed12
          ? LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_FIXED_12_WGSL
          : LIGHT_SHAFTS_BLUR_OCCLUSION_FINISH_WGSL,
        stage: this.fixed12 ? 'blur-finish-12' : 'blur-finish',
      };
    }
    return {
      code: this.fixed12
        ? LIGHT_SHAFTS_BLUR_OCCLUSION_FIXED_12_WGSL
        : LIGHT_SHAFTS_BLUR_OCCLUSION_WGSL,
      stage: this.fixed12 ? 'blur-12' : 'blur',
    };
  }

  private install(
    builder: KernelRenderGraphBuilderLike<Frame>,
    targets: KernelPipelineTargets,
  ): Result<void, KernelError> {
    if (this.reason !== null || this.disposed) return ok(undefined);
    const { depth, msaa } = resolveDepthTarget(targets, this.options.supportsMsaaDepth);
    if (!depth) {
      this.reason = 'unsupported-view';
      this.count = 0;
      this.visibleLight = undefined;
      return ok(undefined);
    }
    const depthView = builder.view(depth, { aspect: 'depth-only' });
    const size = this.resolveScaledSize(targets);
    const desc = { ...size, format: this.format, colorDomain: COLOR_DOMAIN_LINEAR_HDR };
    const scratchRes = builder.createTexture('ls-occ-a', desc);
    if (!scratchRes.ok) return scratchRes;
    const finalRes = builder.createTexture('ls-occ-final', desc);
    if (!finalRes.ok) return finalRes;
    const scratch = scratchRes.value;
    const finalTarget = finalRes.value;
    const downRes = this.program(
      msaa ? LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_MSAA_WGSL : LIGHT_SHAFTS_OCCLUSION_DOWNSAMPLE_WGSL,
      this.format,
      msaa ? 'downsample-msaa' : 'downsample',
    );
    if (!downRes.ok) return downRes;
    const downShader = downRes.value;
    const prefix = LIGHT_SHAFT_OCCLUSION_EXTRA_KEY;
    const dsTarget = this.blurs > 0 && (this.blurs & 1) === 0 ? finalTarget : scratch;
    const offsets: UniformOffsets = { baseOffset: 0, blurBaseOffset: 0 };

    let downBg: BindingSetId;
    const dsPass = builder.addRasterPass(`${prefix}-downsample`, {
      reads: [depthView],
      colorAttachments: [{ target: dsTarget, loadOp: 'clear', storeOp: 'store' }],
      prepare: (frame, res) => {
        this.updateFrameExtent(size, frame);
        if (this.visibleLight) {
          this.writePackedLightUniforms(this.visibleLight, frame, res, offsets, 1, false, 1);
        }
        const bind = res.beginBindingSet();
        bind.bindUniformSlice(0, offsets.baseOffset, LIGHT_SHAFT_PARAMS_BYTES);
        res.bindTexture(bind, 1, depthView);
        downBg = bind.finish() as BindingSetId;
      },
      encode: (pass) => pass.drawFullscreen(downShader, downBg),
    });
    if (!dsPass.ok) return dsPass;

    let source = dsTarget;
    for (let i = 0; i < this.blurs; i++) {
      const remaining = this.blurs - 1 - i;
      const output = (remaining & 1) === 0 ? finalTarget : scratch;
      const blurPass = this.addRadialBlurPass(
        builder,
        `${prefix}-blur-${i}`,
        this.blurSpec(remaining === 0),
        source,
        output,
        offsets,
        i,
      );
      if (!blurPass.ok) return blurPass;
      source = output;
    }

    if (this.blurs === 0) {
      const finishRes = this.program(LIGHT_SHAFTS_OCCLUSION_FINISH_WGSL, this.format, 'finish');
      if (!finishRes.ok) return finishRes;
      const finishShader = finishRes.value;
      const finishInput = source;
      let finishBg: BindingSetId;
      const finishPass = builder.addRasterPass(`${prefix}-finish`, {
        reads: [finishInput],
        colorAttachments: [{ target: finalTarget, loadOp: 'clear', storeOp: 'store' }],
        prepare: (frame, res) => {
          const bind = res.beginBindingSet();
          bind.bindUniformSlice(0, offsets.baseOffset, LIGHT_SHAFT_PARAMS_BYTES);
          res.bindTexture(bind, 1, finishInput);
          bind.bindSampler(2, frame.postSampler);
          finishBg = bind.finish() as BindingSetId;
        },
        encode: (pass) => pass.drawFullscreen(finishShader, finishBg),
      });
      if (!finishPass.ok) return finishPass;
    }

    targets.setExtra?.(LIGHT_SHAFT_OCCLUSION_EXTRA_KEY, finalTarget);
    return ok(undefined);
  }

  inspect(): KernelLightShaftOcclusionInspection {
    const passNames: string[] = [];
    if (this.count > 0) {
      const prefix = LIGHT_SHAFT_OCCLUSION_EXTRA_KEY;
      passNames.push(`${prefix}-downsample`);
      for (let i = 0; i < this.blurs; i++) passNames.push(`${prefix}-blur-${i}`);
      if (this.blurs === 0) passNames.push(`${prefix}-finish`);
    }
    return {
      ...this.inspectBase(passNames),
      lightEntityId: this.params?.lightEntityId ?? null,
      consumers: { ...(this.params?.consumers ?? NO_CONSUMERS) },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.visibleLight = undefined;
    this.disposeBase();
  }
}

class BloomShaftPasses extends ShaftPassBase<LightShaftBloomRuntimeParams> {
  readonly feature: KernelRenderFeature<Frame>;
  private readonly visibleLights: LightShaftBloomLight[] = [];
  private neutralExposureBuffer = 0 as BufferId;
  private eyeAdaptationBuffer: BufferId | undefined;
  eyeSource: EyeSource | undefined;

  constructor(
    assets: KernelOwnedAssetApi,
    private readonly options: LightShaftBloomKernelFeatureOptions,
  ) {
    super(assets, options);
    this.eyeSource = options.eyeAdaptationSource;
    this.feature = {
      name: LIGHT_SHAFT_BLOOM_FEATURE_NAME,
      stage: 'after-transparent',
      samplesSceneColorOnly: true,
      after: ['kernel.oit', 'kernel.vfx', 'kernel.water-advanced', 'kernel.volumetric-fog'],
      before: ['kernel.depth-of-field', 'kernel.debug-draw'],
      enabled: options.enabled ?? true,
      install: (builder, targets) => this.install(builder, targets),
      consumeOrPrepareView: (camera: KernelStandardCameraInput, directOutput: boolean) =>
        this.consumeOrPrepareView(camera, directOutput),
    } as KernelRenderFeature<Frame>;
    LIGHT_SHAFT_PASSES_BY_FEATURE.set(this.feature, this);
  }

  protected override onParamsUpdated(params: LightShaftBloomRuntimeParams | undefined): void {
    if (!params?.autoExposureActive) {
      this.eyeAdaptationBuffer = undefined;
    }
  }

  protected override resolveFormat(): GPUTextureFormat {
    return resolveLightShaftBloomFormat(this.options.rg11b10ufloatRenderable ?? false);
  }

  private containsLight(id: number): boolean {
    for (let i = 0; i < this.count; i++) {
      if (this.visibleLights[i]?.lightEntityId === id) return true;
    }
    return false;
  }

  protected override selectVisibleLights(
    params: LightShaftBloomRuntimeParams,
    camera: KernelStandardCameraInput | undefined,
    direct: boolean,
  ): SkipReason {
    if (isUnsupportedView(params, camera, direct)) {
      this.visibleLights.length = 0;
      return 'unsupported-view';
    }
    let behind = false;
    for (let i = 0; i < params.lights.length && this.count < MAX_LIGHT_SHAFT_BLOOM_LIGHTS; i++) {
      const light = params.lights[i];
      if (!light || !isPositiveBloomLight(light)) continue;
      if (camera && !this.project(light, camera, this.selectOrigin)) {
        behind = true;
        continue;
      }
      if (!this.containsLight(light.lightEntityId)) {
        this.visibleLights[this.count++] = light;
      }
    }
    this.visibleLights.length = this.count;
    return this.count ? null : behind ? 'behind-camera' : 'disabled';
  }

  private blurSpec(): BlurShaderSpec {
    return {
      code: this.fixed12 ? LIGHT_SHAFTS_BLUR_BLOOM_FIXED_12_WGSL : LIGHT_SHAFTS_BLUR_BLOOM_WGSL,
      stage: this.fixed12 ? 'blur-12' : 'blur',
    };
  }

  private ensureNeutralBuffer(): Result<void, KernelError> {
    if (this.neutralExposureBuffer) return ok(undefined);
    const buffer = this.assets.createBuffer(
      {
        size: 16,
        usage: GPU_BUFFER_UNIFORM | GPU_BUFFER_COPY_DST,
        label: 'light-shaft-bloom.neutral',
      },
      new Uint8Array(new Float32Array([1, 0, 0, 0]).buffer),
    );
    if (!buffer.ok) return buffer;
    this.neutralExposureBuffer = buffer.value;
    return ok(undefined);
  }

  private resolveEyeBufferId(): BufferId {
    const resolved = this.params?.autoExposureActive ? this.eyeSource?.() : undefined;
    return resolved || this.neutralExposureBuffer;
  }

  private lightPrefix(index: number): string {
    return index === 0 ? 'light-shaft-bloom' : `light-shaft-bloom-${index}`;
  }

  private installLightChain(
    builder: KernelRenderGraphBuilderLike<Frame>,
    index: number,
    size: ScaledSize,
    sceneColor: KernelGraphTextureHandle,
    depthView: KernelGraphTextureRef,
    ping: KernelGraphTextureHandle,
    pong: KernelGraphTextureHandle,
    downShader: ShaderProgramId,
    applyShader: ShaderProgramId,
    blurSpec: BlurShaderSpec,
    eyeBufferReads: { readonly bufferReads?: readonly KernelGraphBufferHandle[] },
  ): Result<void, KernelError> {
    const prefix = this.lightPrefix(index);
    const offsets: UniformOffsets = { baseOffset: 0, blurBaseOffset: 0 };

    let downBg: BindingSetId;
    const dsPass = builder.addRasterPass(`${prefix}-downsample`, {
      reads: [sceneColor, depthView],
      ...eyeBufferReads,
      colorAttachments: [{ target: ping, loadOp: 'clear', storeOp: 'store' }],
      prepare: (frame, res) => {
        this.updateFrameExtent(size, frame);
        const light = this.visibleLights[index];
        const p = this.params;
        if (light && p) {
          if (index === 0) {
            this.eyeAdaptationBuffer = p.autoExposureActive ? this.eyeSource?.() : undefined;
          }
          this.writePackedLightUniforms(
            light,
            frame,
            res,
            offsets,
            p.manualExposure,
            !!this.eyeAdaptationBuffer,
            resolveFrameOneOverPreExposure(frame),
          );
        }
        const bind = res.beginBindingSet();
        bind.bindUniformSlice(0, offsets.baseOffset, LIGHT_SHAFT_PARAMS_BYTES);
        res.bindTexture(bind, 1, sceneColor);
        res.bindTexture(bind, 2, depthView);
        bind.bindBuffer(3, this.eyeAdaptationBuffer || this.neutralExposureBuffer);
        downBg = bind.finish() as BindingSetId;
      },
      encode: (pass) => pass.drawFullscreen(downShader, downBg),
    });
    if (!dsPass.ok) return dsPass;

    let source = ping;
    for (let i = 0; i < this.blurs; i++) {
      const output = i % 2 === 0 ? pong : ping;
      const blurPass = this.addRadialBlurPass(
        builder,
        `${prefix}-blur-${i}`,
        blurSpec,
        source,
        output,
        offsets,
        i,
      );
      if (!blurPass.ok) return blurPass;
      source = output;
    }

    const applyInput = source;
    let applyBg: BindingSetId;
    return builder.addRasterPass(`${prefix}-apply`, {
      reads: [applyInput],
      ...eyeBufferReads,
      colorAttachments: [{ target: sceneColor, loadOp: 'load', storeOp: 'store' }],
      prepare: (frame, res) => {
        const bind = res.beginBindingSet();
        bind.bindUniformSlice(0, offsets.baseOffset, LIGHT_SHAFT_PARAMS_BYTES);
        res.bindTexture(bind, 1, applyInput);
        bind.bindSampler(2, frame.postSampler);
        bind.bindBuffer(3, this.eyeAdaptationBuffer || this.neutralExposureBuffer);
        applyBg = bind.finish() as BindingSetId;
      },
      encode: (pass) => pass.drawFullscreen(applyShader, applyBg),
    });
  }

  private install(
    builder: KernelRenderGraphBuilderLike<Frame>,
    targets: KernelPipelineTargets,
  ): Result<void, KernelError> {
    if (this.reason !== null || this.disposed) return ok(undefined);
    const { depth, msaa } = resolveDepthTarget(targets, this.options.supportsMsaaDepth);
    if (!depth) {
      this.reason = 'unsupported-view';
      this.count = 0;
      this.visibleLights.length = 0;
      return ok(undefined);
    }
    const depthView = builder.view(depth, { aspect: 'depth-only' });
    const sceneColor = targets.currentColor ?? targets.sceneColor;
    const size = this.resolveScaledSize(targets);
    const desc = { ...size, format: this.format, colorDomain: COLOR_DOMAIN_LINEAR_HDR };
    const pingRes = builder.createTexture('ls-bloom-a', desc);
    if (!pingRes.ok) return pingRes;
    const pongRes = builder.createTexture('ls-bloom-b', desc);
    if (!pongRes.ok) return pongRes;
    const neutral = this.ensureNeutralBuffer();
    if (!neutral.ok) return neutral;
    const eyeBufferRes =
      typeof builder.importBuffer === 'function'
        ? builder.importBuffer('ls-bloom-eye', () => this.resolveEyeBufferId())
        : ok(undefined);
    if (!eyeBufferRes.ok) return eyeBufferRes;
    const downRes = this.program(
      msaa ? LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_MSAA_WGSL : LIGHT_SHAFTS_BLOOM_DOWNSAMPLE_WGSL,
      this.format,
      msaa ? 'downsample-msaa' : 'downsample',
    );
    if (!downRes.ok) return downRes;
    const applyRes = this.program(LIGHT_SHAFTS_BLOOM_APPLY_WGSL, sceneColor.format, 'apply', true);
    if (!applyRes.ok) return applyRes;

    const blurSpec = this.blurSpec();
    const eyeBufferReads =
      eyeBufferRes.value !== undefined ? { bufferReads: [eyeBufferRes.value] as const } : {};

    for (let index = 0; index < this.count; index++) {
      const chainRes = this.installLightChain(
        builder,
        index,
        size,
        sceneColor,
        depthView,
        pingRes.value,
        pongRes.value,
        downRes.value,
        applyRes.value,
        blurSpec,
        eyeBufferReads,
      );
      if (!chainRes.ok) return chainRes;
    }

    return ok(undefined);
  }

  inspect(): KernelLightShaftBloomInspection {
    const passNames: string[] = [];
    for (let i = 0; i < this.count; i++) {
      const prefix = this.lightPrefix(i);
      passNames.push(`${prefix}-downsample`);
      for (let j = 0; j < this.blurs; j++) passNames.push(`${prefix}-blur-${j}`);
      passNames.push(`${prefix}-apply`);
    }
    return {
      ...this.inspectBase(passNames),
      activeLightCount: this.count,
      exposureSource: this.eyeAdaptationBuffer ? 'auto' : 'manual',
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.visibleLights.length = 0;
    if (this.neutralExposureBuffer) this.assets.destroyBuffer(this.neutralExposureBuffer);
    this.eyeAdaptationBuffer = undefined;
    this.disposeBase();
  }
}

export function createLightShaftOcclusionKernelFeature(
  assets: KernelOwnedAssetApi,
  options: LightShaftOcclusionKernelFeatureOptions = {},
): Result<LightShaftOcclusionKernelFeatureHandle, KernelError> {
  const passes = new OcclusionShaftPasses(assets, options);
  return ok({
    feature: passes.feature,
    getTopologyKey: () => passes.getTopologyKey(),
    prepareView: (camera, directOutput) => passes.prepareView(camera, directOutput),
    setParams: (p) => passes.setParams(p),
    inspect: () => passes.inspect(),
    dispose: () => passes.dispose(),
  });
}

export function createLightShaftBloomKernelFeature(
  assets: KernelOwnedAssetApi,
  options: LightShaftBloomKernelFeatureOptions = {},
): Result<LightShaftBloomKernelFeatureHandle, KernelError> {
  const passes = new BloomShaftPasses(assets, options);
  return ok({
    feature: passes.feature,
    getTopologyKey: () => passes.getTopologyKey(),
    prepareView: (camera, directOutput) => passes.prepareView(camera, directOutput),
    setParams: (p) => passes.setParams(p),
    setEyeAdaptationSource: (source) => {
      passes.eyeSource = source;
    },
    inspect: () => passes.inspect(),
    dispose: () => passes.dispose(),
  });
}
