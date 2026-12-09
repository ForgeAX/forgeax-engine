// LensEffects (chromatic aberration, vignette, film grain, barrel distortion, linear-LDR encoding)
// and LensFlare (half-scene downsample, guard-band prefilter, Vogel-spiral disc bokeh, 8-ghost
// optical glare + optional Bloom fusion) shaders, exact-size uniform buffers, and graph passes.

import {
  BARREL_DISTORTION_WGSL,
  buildStandardOutputKernelWgsl,
  STANDARD_OUTPUT_CORE_WGSL,
} from '@forgeax/engine-shader';
import { COLOR_DOMAIN_LINEAR_HDR, COLOR_DOMAIN_LINEAR_LDR } from '../command-stream.js';
import type { KernelAssetApi } from '../contract.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId, TextureOrTempId } from '../handles.js';
import { KERNEL_FULLSCREEN_TRIANGLE, kernelFxaaShader } from './shared-shaders.js';
import type {
  KernelStandardCameraInput,
  KernelStandardLensEffectsInput,
  KernelStandardLensFlareInput,
  KernelStandardPipelineFrame,
} from './types.js';

const GPU_BUF_UNIFORM = 0x40;
const GPU_BUF_COPY_DST = 0x08;
const GPU_BUF_COPY_SRC = 0x04;
const UNIFORM_RW_USAGE = GPU_BUF_UNIFORM | GPU_BUF_COPY_DST | GPU_BUF_COPY_SRC;

const CHROMATIC_PARAMS_BYTES = 16;
const LENS_EFFECTS_PARAMS_BYTES = 48;
const BARREL_PARAMS_BYTES = 16;
const LENS_FLARE_GHOST_COUNT = 8;
const LENS_FLARE_PARAMS_BYTES = 32 + LENS_FLARE_GHOST_COUNT * 16;
const LENS_FLARE_BOKEH_TAPS = 64;
const LENS_FLARE_GUARD_BAND = 1.25;

// Primary wavelengths in nm (UE PostProcessTonemap.cpp:724-731).
const FRINGE_SCALE_RED = 0.007 * (611.3 - 464.3);
const FRINGE_SCALE_GREEN = 0.007 * (549.1 - 464.3);

const GROUP1_FULLSCREEN_VS = /* wgsl */ `
struct Output {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> Output {
  let p = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return Output(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}
`;

const GROUP1_FULLSCREEN_HEADER = /* wgsl */ `${GROUP1_FULLSCREEN_VS}
@group(1) @binding(0) var source: texture_2d<f32>;
@group(1) @binding(1) var linearSampler: sampler;
`;

const GROUP1_FULLSCREEN_NOSAMPLER_HEADER = /* wgsl */ `${GROUP1_FULLSCREEN_VS}
@group(1) @binding(0) var source: texture_2d<f32>;
`;

const WGSL_CHROMATIC_ABERRATION = /* wgsl */ `
struct Params {
  redScale: f32,
  greenScale: f32,
  startOffset: f32,
  _pad: f32,
};
${GROUP1_FULLSCREEN_HEADER}
@group(1) @binding(2) var<uniform> params: Params;
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  let center = textureLoad(source, vec2<i32>(input.position.xy), 0);
  let lens = input.uv * 2.0 - 1.0;
  let pull = sign(lens) * saturate(abs(lens) - params.startOffset);
  let redUv = (lens - pull * params.redScale) * 0.5 + 0.5;
  let greenUv = (lens - pull * params.greenScale) * 0.5 + 0.5;
  return vec4<f32>(
    textureSampleLevel(source, linearSampler, redUv, 0.0).r,
    textureSampleLevel(source, linearSampler, greenUv, 0.0).g,
    center.b,
    center.a,
  );
}
`;

const WGSL_LENS_EFFECTS = /* wgsl */ `
struct Params {
  vignette: vec4<f32>,
  grainIntensity: f32,
  grainSize: f32,
  frame: u32,
  _pad: f32,
  color: vec4<f32>,
};
${GROUP1_FULLSCREEN_NOSAMPLER_HEADER}
@group(1) @binding(2) var<uniform> params: Params;
fn grain_hash(pixel: vec2<u32>, frame: u32) -> f32 {
  var h = (pixel.x * 1597334677u) ^ (pixel.y * 3812015801u) ^ (frame * 2798796415u);
  h = (h ^ (h >> 16u)) * 2246822519u;
  h = (h ^ (h >> 13u)) * 3266489917u;
  h = h ^ (h >> 16u);
  return f32(h & 0x00ffffffu) / 16777216.0;
}
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  let center = textureLoad(source, vec2<i32>(input.position.xy), 0);
  var color = center.rgb;
  let radius = length((input.uv - 0.5) * 2.0) / sqrt(2.0);
  let vignette = smoothstep(params.vignette.y, params.vignette.y + params.vignette.z, radius);
  color = mix(color, params.color.rgb, params.vignette.x * vignette);
  if (params.grainIntensity > 0.0) {
    let pixel = vec2<u32>(floor(input.position.xy / params.grainSize));
    let noise = clamp(0.1 + grain_hash(pixel, params.frame), 0.0, 1.0);
    color = mix(color, color + color * noise, params.grainIntensity);
  }
  return vec4<f32>(color, center.a);
}
`;

const WGSL_BARREL_DISTORTION = BARREL_DISTORTION_WGSL;

const WGSL_OUTPUT_ENCODING = /* wgsl */ `
@group(0) @binding(0) var t_lin: texture_2d<f32>;
@group(0) @binding(1) var s_lin: sampler;
${KERNEL_FULLSCREEN_TRIANGLE}
${STANDARD_OUTPUT_CORE_WGSL}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSampleLevel(t_lin, s_lin, in.uv, 0.0);
  let alpha = clamp(c.a, 0.0, 1.0);
  let srgb = encodeSrgb(clamp(c.rgb, vec3<f32>(0.0), vec3<f32>(1.0)));
  return vec4<f32>(srgb, alpha);
}
`;

const WGSL_HALF_SCENE_DOWNSAMPLE = /* wgsl */ `
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(textureSampleLevel(t_src, s_src, in.uv, 0.0).rgb, 1.0);
}
`;

const LENS_FLARE_COMMON = /* wgsl */ `${GROUP1_FULLSCREEN_HEADER}
const GUARD_BAND: f32 = ${LENS_FLARE_GUARD_BAND};
struct Params {
  control: vec4<f32>,
  tint: vec4<f32>,
  ghosts: array<vec4<f32>, ${LENS_FLARE_GHOST_COUNT}>,
};
@group(1) @binding(2) var<uniform> params: Params;
fn disc_mask(x: vec2<f32>) -> f32 {
  let r = saturate(1.0 - dot(x, x));
  return r * r;
}
`;

const WGSL_LENS_FLARE_PREFILTER = /* wgsl */ `${LENS_FLARE_COMMON}
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  let x = (input.uv * 2.0 - 1.0) * GUARD_BAND;
  let sceneUv = x * 0.5 + 0.5;
  if (any(sceneUv < vec2<f32>(0.0)) || any(sceneUv > vec2<f32>(1.0))) {
    return vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  let texel = 1.0 / vec2<f32>(textureDimensions(source));
  var sum = vec3<f32>(0.0);
  for (var j = 0u; j < 2u; j += 1u) {
    for (var i = 0u; i < 2u; i += 1u) {
      let offset = (vec2<f32>(f32(i), f32(j)) * 2.0 - 1.0) * texel;
      let uv = clamp(sceneUv + offset, texel * 0.5, 1.0 - texel * 0.5);
      let color = min(textureSampleLevel(source, linearSampler, uv, 0.0).rgb, vec3<f32>(65504.0));
      let luminance = color.r + color.g + color.b;
      sum += color * (max(luminance - params.control.x, 0.0) / max(luminance, 1e-4));
    }
  }
  return vec4<f32>(sum * (disc_mask(x * 0.5) * 0.25), 1.0);
}
`;

const WGSL_LENS_FLARE_BLUR = /* wgsl */ `${LENS_FLARE_COMMON}
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  let dimensions = vec2<f32>(textureDimensions(source));
  let radius = params.control.y * dimensions.x / GUARD_BAND;
  var sum = vec3<f32>(0.0);
  for (var i = 0u; i < ${LENS_FLARE_BOKEH_TAPS}u; i += 1u) {
    let r = sqrt((f32(i) + 0.5) / ${LENS_FLARE_BOKEH_TAPS}.0) * radius;
    let theta = f32(i) * 2.39996323;
    let uv = input.uv + vec2<f32>(cos(theta), sin(theta)) * r / dimensions;
    sum += textureSampleLevel(source, linearSampler, uv, 0.0).rgb;
  }
  return vec4<f32>(sum / ${LENS_FLARE_BOKEH_TAPS}.0, 1.0);
}
`;

const LENS_FLARE_COMPOSITE_COMMON = /* wgsl */ `${GROUP1_FULLSCREEN_NOSAMPLER_HEADER}
const GUARD_BAND: f32 = ${LENS_FLARE_GUARD_BAND};
struct Params {
  control: vec4<f32>,
  tint: vec4<f32>,
  ghosts: array<vec4<f32>, ${LENS_FLARE_GHOST_COUNT}>,
};
@group(1) @binding(2) var<uniform> params: Params;
fn disc_mask(x: vec2<f32>) -> f32 {
  let r = saturate(1.0 - dot(x, x));
  return r * r;
}
fn sample_bokeh(uv: vec2<f32>) -> vec3<f32> {
  let size = vec2<i32>(textureDimensions(source));
  let p = uv * vec2<f32>(size) - 0.5;
  let base = vec2<i32>(floor(p));
  let f = fract(p);
  let a = textureLoad(source, clamp(base, vec2<i32>(0), size - 1), 0).rgb;
  let b = textureLoad(source, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), size - 1), 0).rgb;
  let c = textureLoad(source, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), size - 1), 0).rgb;
  let d = textureLoad(source, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), size - 1), 0).rgb;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
fn ghost_radiance(uv: vec2<f32>) -> vec3<f32> {
  let p = uv * 2.0 - 1.0;
  let border = disc_mask(p) * disc_mask(p * 0.8);
  if (border <= 0.0) {
    return vec3<f32>(0.0);
  }
  var flare = vec3<f32>(0.0);
  for (var i = 0u; i < ${LENS_FLARE_GHOST_COUNT}u; i += 1u) {
    let ghost = params.ghosts[i];
    if (abs(ghost.w) < 1e-4) {
      continue;
    }
    let g = p / (ghost.w * 2.0 * GUARD_BAND) + 0.5;
    if (any(g < vec2<f32>(0.0)) || any(g > vec2<f32>(1.0))) {
      continue;
    }
    flare += ghost.rgb * sample_bokeh(g);
  }
  return flare * params.tint.rgb * border;
}
`;

const WGSL_LENS_FLARE_COMPOSITE = /* wgsl */ `${LENS_FLARE_COMPOSITE_COMMON}
@fragment fn fs_main(input: Output) -> @location(0) vec4<f32> {
  return vec4<f32>(min(ghost_radiance(input.uv), vec3<f32>(65504.0)), 0.0);
}
`;

const WGSL_LENS_FLARE_WITH_BLOOM = /* wgsl */ `${LENS_FLARE_COMPOSITE_COMMON}
@group(1) @binding(3) var bloom: texture_2d<f32>;
@fragment fn fs_bloom(input: Output) -> @location(0) vec4<f32> {
  let accumulated = textureLoad(bloom, vec2<i32>(input.position.xy), 0).rgb;
  let radiance = accumulated * params.control.z + ghost_radiance(input.uv);
  return vec4<f32>(min(radiance, vec3<f32>(65504.0)), 0.0);
}
`;

const WGSL_FXAA_LINEAR_HDR = kernelFxaaShader(true);

export type LensFlareConsumerKind = 'white-balance' | 'portable' | 'grade';

export function resolveLensFlareConsumer(
  kind: LensFlareConsumerKind,
  portable: boolean,
): {
  readonly passName: string;
  readonly entryPoint: string;
  readonly glareBinding: 3 | 4;
} {
  if (kind === 'white-balance') {
    return {
      passName: 'standard-exposure-white-balance',
      entryPoint: 'color_stage_fs',
      glareBinding: portable ? 3 : 4,
    };
  }
  if (kind === 'portable') {
    return {
      passName: 'output-transform',
      entryPoint: 'fs_tone_glare',
      glareBinding: 3,
    };
  }
  return {
    passName: 'standard-grade',
    entryPoint: 'fs_grade_bloom',
    glareBinding: 4,
  };
}

const NEUTRAL_AE_CANDIDATE_BYTES = new Uint8Array(new Float32Array([1, 1, 1, 1]).buffer);

function buildTonemapGlareWgsl(
  linearLdr: boolean,
  entryPoint: string,
  glareBinding: 3 | 4,
  hasColorLut: boolean,
  useAeTex: boolean,
): string {
  return buildStandardOutputKernelWgsl({
    withColorLut: hasColorLut,
    linearLdr,
    entryPoint,
    glareBinding,
    aeCandidateKind: useAeTex ? 'texture' : 'uniform',
  });
}

export interface LensPostFrameHandles {
  readonly chromaticShader: ShaderProgramId | 0;
  readonly chromaticBuf: BufferId | 0;
  readonly lensEffectsShader: ShaderProgramId | 0;
  readonly lensEffectsBuf: BufferId | 0;
  readonly barrelShader: ShaderProgramId | 0;
  readonly barrelBuf: BufferId | 0;
  readonly fxaaHdrShader: ShaderProgramId | 0;
  readonly outputEncodeShader: ShaderProgramId | 0;
  readonly halfSceneShader: ShaderProgramId | 0;
  readonly flarePrefilterShader: ShaderProgramId | 0;
  readonly flareBlurShader: ShaderProgramId | 0;
  readonly flareCompositeShader: ShaderProgramId | 0;
  readonly flareWithBloomShader: ShaderProgramId | 0;
  readonly flareBuf: BufferId | 0;
  readonly tonemapGlareLinearShader: ShaderProgramId | 0;
  readonly tonemapGlareDisplayShader: ShaderProgramId | 0;
}

export const EMPTY_LENS_POST_HANDLES: LensPostFrameHandles = Object.freeze({
  chromaticShader: 0,
  chromaticBuf: 0,
  lensEffectsShader: 0,
  lensEffectsBuf: 0,
  barrelShader: 0,
  barrelBuf: 0,
  fxaaHdrShader: 0,
  outputEncodeShader: 0,
  halfSceneShader: 0,
  flarePrefilterShader: 0,
  flareBlurShader: 0,
  flareCompositeShader: 0,
  flareWithBloomShader: 0,
  flareBuf: 0,
  tonemapGlareLinearShader: 0,
  tonemapGlareDisplayShader: 0,
});

function packChromaticBytes(lens: KernelStandardLensEffectsInput, out: Uint8Array): void {
  const f = new Float32Array(out.buffer, out.byteOffset, 4);
  const start = lens.chromaticAberrationStartOffset ?? 0;
  const intensity = lens.chromaticAberration ?? 0;
  const offset = start >= 1 ? 0 : (intensity * 0.01) / (1 - start);
  f[0] = offset * FRINGE_SCALE_RED;
  f[1] = offset * FRINGE_SCALE_GREEN;
  f[2] = start;
  f[3] = 0;
}

function packLensEffectsBytes(lens: KernelStandardLensEffectsInput, out: Uint8Array): void {
  const f = new Float32Array(out.buffer, out.byteOffset, 12);
  const dv = new DataView(out.buffer, out.byteOffset, LENS_EFFECTS_PARAMS_BYTES);
  f[0] = lens.vignetteIntensity ?? 0;
  f[1] = lens.vignetteRadius ?? 0.5;
  f[2] = lens.vignetteSoftness ?? 0.5;
  f[3] = 0;
  f[4] = lens.grainIntensity ?? 0;
  f[5] = lens.grainSize ?? 1;
  f[6] = 0;
  f[7] = 0;
  f[8] = lens.vignetteColor?.[0] ?? 0;
  f[9] = lens.vignetteColor?.[1] ?? 0;
  f[10] = lens.vignetteColor?.[2] ?? 0;
  f[11] = 0;
  dv.setUint32(24, (lens.frameIndex ?? 0) >>> 0, true);
}

function packLensFlareBytes(
  flare: KernelStandardLensFlareInput,
  bloomIntensity: number,
  out: Uint8Array,
): void {
  const f = new Float32Array(out.buffer, out.byteOffset, LENS_FLARE_PARAMS_BYTES / 4);
  f.fill(0);
  f[0] = flare.threshold;
  f[1] = flare.bokehSize / 100;
  f[2] = bloomIntensity;
  const intensity = flare.intensity;
  for (let c = 0; c < 3; c++) {
    f[4 + c] = (flare.tint[c] ?? 1) * intensity;
  }
  for (let g = 0; g < LENS_FLARE_GHOST_COUNT; g++) {
    for (let c = 0; c < 3; c++) {
      f[8 + g * 4 + c] = flare.ghostTints[g * 3 + c] ?? 0;
    }
    f[8 + g * 4 + 3] = flare.ghostScales[g] ?? 0;
  }
}

export class LensPostResources {
  private readonly assets: KernelAssetApi;
  private readonly hdrFormat: GPUTextureFormat;
  private readonly shaders = new Map<string, ShaderProgramId>();
  private chromaticBuf: BufferId | undefined;
  private lensEffectsBuf: BufferId | undefined;
  private barrelBuf: BufferId | undefined;
  private flareBuf: BufferId | undefined;
  private readonly chromaticBytes = new Uint8Array(CHROMATIC_PARAMS_BYTES);
  private readonly lensEffectsBytes = new Uint8Array(LENS_EFFECTS_PARAMS_BYTES);
  private readonly barrelBytes = new Uint8Array(BARREL_PARAMS_BYTES);
  private readonly flareBytes = new Uint8Array(LENS_FLARE_PARAMS_BYTES);

  constructor(assets: KernelAssetApi, hdrFormat: GPUTextureFormat) {
    this.assets = assets;
    this.hdrFormat = hdrFormat;
  }

  private ensureShader(
    key: string,
    code: string,
    fragmentEntryPoint: string,
    colorFormat: GPUTextureFormat,
  ): ShaderProgramId | 0 {
    const cached = this.shaders.get(key);
    if (cached !== undefined) return cached;
    const res = this.assets.registerShaderProgram({
      code,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint,
      layoutFamilyId: 0,
      colorFormats: [colorFormat],
      label: `standard.${key}`,
    });
    if (!res.ok) return 0;
    this.shaders.set(key, res.value);
    return res.value;
  }

  private ensureBuffer(
    current: BufferId | undefined,
    size: number,
    label: string,
  ): BufferId | undefined {
    if (current !== undefined) return current;
    const res = this.assets.createBuffer({ size, usage: UNIFORM_RW_USAGE, label });
    return res.ok ? res.value : undefined;
  }

  private prepareChromatic(lens: KernelStandardLensEffectsInput | undefined): {
    readonly shader: ShaderProgramId | 0;
    readonly buf: BufferId | 0;
  } {
    if (lens === undefined || (lens.chromaticAberration ?? 0) <= 0) return { shader: 0, buf: 0 };
    const shader = this.ensureShader(
      'chromatic-aberration',
      WGSL_CHROMATIC_ABERRATION,
      'fs_main',
      this.hdrFormat,
    );
    this.chromaticBuf = this.ensureBuffer(
      this.chromaticBuf,
      CHROMATIC_PARAMS_BYTES,
      'standard.chromatic.params',
    );
    if (this.chromaticBuf === undefined) return { shader, buf: 0 };
    packChromaticBytes(lens, this.chromaticBytes);
    this.assets.writeBuffer(this.chromaticBuf, 0, this.chromaticBytes);
    return { shader, buf: this.chromaticBuf };
  }

  private prepareLensOutput(
    camera: KernelStandardCameraInput,
    outputFormat: GPUTextureFormat,
  ): {
    readonly lensEffectsShader: ShaderProgramId | 0;
    readonly lensEffectsBuf: BufferId | 0;
    readonly fxaaHdrShader: ShaderProgramId | 0;
    readonly outputEncodeShader: ShaderProgramId | 0;
  } {
    const lens = camera.lensEffects;
    const active =
      lens !== undefined && ((lens.vignetteIntensity ?? 0) > 0 || (lens.grainIntensity ?? 0) > 0);
    if (!active) {
      return { lensEffectsShader: 0, lensEffectsBuf: 0, fxaaHdrShader: 0, outputEncodeShader: 0 };
    }
    const lensEffectsShader = this.ensureShader(
      'lens-effects',
      WGSL_LENS_EFFECTS,
      'fs_main',
      this.hdrFormat,
    );
    this.lensEffectsBuf = this.ensureBuffer(
      this.lensEffectsBuf,
      LENS_EFFECTS_PARAMS_BYTES,
      'standard.lens-effects.params',
    );
    let lensEffectsBuf: BufferId | 0 = 0;
    if (this.lensEffectsBuf !== undefined) {
      packLensEffectsBytes(lens, this.lensEffectsBytes);
      this.assets.writeBuffer(this.lensEffectsBuf, 0, this.lensEffectsBytes);
      lensEffectsBuf = this.lensEffectsBuf;
    }
    const fxaaHdrShader =
      camera.fxaa === true
        ? this.ensureShader('fxaa-hdr', WGSL_FXAA_LINEAR_HDR, 'fs_final_fxaa', this.hdrFormat)
        : 0;
    const outputEncodeShader = this.ensureShader(
      `output-encode:${outputFormat}`,
      WGSL_OUTPUT_ENCODING,
      'fs_main',
      outputFormat,
    );
    return { lensEffectsShader, lensEffectsBuf, fxaaHdrShader, outputEncodeShader };
  }

  private prepareBarrel(
    camera: KernelStandardCameraInput,
    outputFormat: GPUTextureFormat,
  ): {
    readonly shader: ShaderProgramId | 0;
    readonly buf: BufferId | 0;
    readonly outputEncodeShader: ShaderProgramId | 0;
    readonly fxaaHdrShader: ShaderProgramId | 0;
  } {
    const bd = camera.barrelDistortion;
    const strength = bd?.strength ?? camera.barrelDistortionStrength ?? 0;
    if (Math.abs(strength) <= 1e-6) {
      return { shader: 0, buf: 0, outputEncodeShader: 0, fxaaHdrShader: 0 };
    }
    const shader = this.ensureShader(
      'barrel-distortion',
      WGSL_BARREL_DISTORTION,
      'fs_main',
      this.hdrFormat,
    );
    this.barrelBuf = this.ensureBuffer(
      this.barrelBuf,
      BARREL_PARAMS_BYTES,
      'standard.barrel.params',
    );
    const outputEncodeShader = this.ensureShader(
      `output-encode:${outputFormat}`,
      WGSL_OUTPUT_ENCODING,
      'fs_main',
      outputFormat,
    );
    const fxaaHdrShader =
      camera.fxaa === true
        ? this.ensureShader('fxaa-hdr', WGSL_FXAA_LINEAR_HDR, 'fs_final_fxaa', this.hdrFormat)
        : 0;
    if (this.barrelBuf === undefined) {
      return { shader, buf: 0, outputEncodeShader, fxaaHdrShader };
    }
    const centerX = bd?.centerX ?? 0.5;
    const centerY = bd?.centerY ?? 0.5;
    const radiusSquared = bd?.radiusSquared ?? 2.0;
    new Float32Array(this.barrelBytes.buffer).set([strength, centerX, centerY, radiusSquared]);
    this.assets.writeBuffer(this.barrelBuf, 0, this.barrelBytes);
    return { shader, buf: this.barrelBuf, outputEncodeShader, fxaaHdrShader };
  }

  private prepareFlare(
    camera: KernelStandardCameraInput,
    outputFormat: GPUTextureFormat,
    consumerKind: LensFlareConsumerKind,
    portable: boolean,
    useAeTex = false,
  ): Pick<
    LensPostFrameHandles,
    | 'halfSceneShader'
    | 'flarePrefilterShader'
    | 'flareBlurShader'
    | 'flareCompositeShader'
    | 'flareWithBloomShader'
    | 'flareBuf'
    | 'tonemapGlareLinearShader'
    | 'tonemapGlareDisplayShader'
  > {
    const flare = camera.lensFlare;
    if (flare === undefined) {
      return {
        halfSceneShader: 0,
        flarePrefilterShader: 0,
        flareBlurShader: 0,
        flareCompositeShader: 0,
        flareWithBloomShader: 0,
        flareBuf: 0,
        tonemapGlareLinearShader: 0,
        tonemapGlareDisplayShader: 0,
      };
    }
    const halfSceneShader = this.ensureShader(
      'half-scene',
      WGSL_HALF_SCENE_DOWNSAMPLE,
      'fs_main',
      this.hdrFormat,
    );
    const flarePrefilterShader = this.ensureShader(
      'lens-flare-prefilter',
      WGSL_LENS_FLARE_PREFILTER,
      'fs_main',
      this.hdrFormat,
    );
    const flareBlurShader = this.ensureShader(
      'lens-flare-blur',
      WGSL_LENS_FLARE_BLUR,
      'fs_main',
      this.hdrFormat,
    );
    const flareCompositeShader = this.ensureShader(
      'lens-flare-composite',
      WGSL_LENS_FLARE_COMPOSITE,
      'fs_main',
      this.hdrFormat,
    );
    const flareWithBloomShader = this.ensureShader(
      'lens-flare-with-bloom',
      WGSL_LENS_FLARE_WITH_BLOOM,
      'fs_bloom',
      this.hdrFormat,
    );
    this.flareBuf = this.ensureBuffer(
      this.flareBuf,
      LENS_FLARE_PARAMS_BYTES,
      'standard.lens-flare.params',
    );
    let flareBuf: BufferId | 0 = 0;
    if (this.flareBuf !== undefined) {
      const bloomIntensity = camera.bloom?.enabled === true ? (camera.bloom.intensity ?? 0) : 0;
      packLensFlareBytes(flare, bloomIntensity, this.flareBytes);
      this.assets.writeBuffer(this.flareBuf, 0, this.flareBytes);
      flareBuf = this.flareBuf;
    }
    const consumer = resolveLensFlareConsumer(consumerKind, portable);
    const hasColorLut = camera.colorLutTextureId !== undefined;
    const lutTag = hasColorLut ? ':lut' : '';
    const aeTag = useAeTex ? ':aetex' : '';
    const tonemapGlareLinearShader = this.ensureShader(
      `tonemap-glare-linear:${consumer.entryPoint}:b${consumer.glareBinding}${lutTag}${aeTag}`,
      buildTonemapGlareWgsl(
        true,
        consumer.entryPoint,
        consumer.glareBinding,
        hasColorLut,
        useAeTex,
      ),
      consumer.entryPoint,
      this.hdrFormat,
    );
    const tonemapGlareDisplayShader = this.ensureShader(
      `tonemap-glare-display:${consumer.entryPoint}:b${consumer.glareBinding}:${outputFormat}${lutTag}${aeTag}`,
      buildTonemapGlareWgsl(
        false,
        consumer.entryPoint,
        consumer.glareBinding,
        hasColorLut,
        useAeTex,
      ),
      consumer.entryPoint,
      outputFormat,
    );
    return {
      halfSceneShader,
      flarePrefilterShader,
      flareBlurShader,
      flareCompositeShader,
      flareWithBloomShader,
      flareBuf,
      tonemapGlareLinearShader,
      tonemapGlareDisplayShader,
    };
  }

  prepareFrame(
    camera: KernelStandardCameraInput,
    outputFormat: GPUTextureFormat,
    consumerKind: LensFlareConsumerKind,
    portable: boolean,
    needsOutputEncode = false,
    useAeTex = false,
  ): LensPostFrameHandles {
    const barrelStrength =
      camera.barrelDistortion?.strength ?? camera.barrelDistortionStrength ?? 0;
    const needEncodeOnly = needsOutputEncode === true;
    if (
      camera.lensEffects === undefined &&
      camera.lensFlare === undefined &&
      Math.abs(barrelStrength) <= 1e-6 &&
      !needEncodeOnly
    ) {
      return EMPTY_LENS_POST_HANDLES;
    }
    const chrom = this.prepareChromatic(camera.lensEffects);
    const out = this.prepareLensOutput(camera, outputFormat);
    const barrel = this.prepareBarrel(camera, outputFormat);
    const flare = this.prepareFlare(camera, outputFormat, consumerKind, portable, useAeTex);
    const encodeShader =
      out.outputEncodeShader ||
      barrel.outputEncodeShader ||
      (needEncodeOnly
        ? this.ensureShader(
            `output-encode:${outputFormat}`,
            WGSL_OUTPUT_ENCODING,
            'fs_main',
            outputFormat,
          )
        : 0);
    return {
      chromaticShader: chrom.shader,
      chromaticBuf: chrom.buf,
      lensEffectsShader: out.lensEffectsShader,
      lensEffectsBuf: out.lensEffectsBuf,
      barrelShader: barrel.shader,
      barrelBuf: barrel.buf,
      fxaaHdrShader: out.fxaaHdrShader || barrel.fxaaHdrShader,
      outputEncodeShader: encodeShader,
      ...flare,
    };
  }

  resetForRecovery(): void {
    this.shaders.clear();
    this.chromaticBuf = undefined;
    this.lensEffectsBuf = undefined;
    this.barrelBuf = undefined;
    this.flareBuf = undefined;
  }

  dispose(): void {
    for (const id of this.shaders.values()) {
      this.assets.destroyShaderProgram(id);
    }
    this.shaders.clear();
    if (this.chromaticBuf !== undefined) this.assets.destroyBuffer(this.chromaticBuf);
    if (this.lensEffectsBuf !== undefined) this.assets.destroyBuffer(this.lensEffectsBuf);
    if (this.barrelBuf !== undefined) this.assets.destroyBuffer(this.barrelBuf);
    if (this.flareBuf !== undefined) this.assets.destroyBuffer(this.flareBuf);
    this.chromaticBuf = undefined;
    this.lensEffectsBuf = undefined;
    this.barrelBuf = undefined;
    this.flareBuf = undefined;
  }
}

export function addChromaticAberrationPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: MutableKernelPipelineTargets,
  hdrFormat: GPUTextureFormat,
): Result<void, KernelError> {
  const src = targets.currentColor;
  const dstRes = builder.createTexture('standard-chromatic-aberration', {
    format: hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!dstRes.ok) return dstRes;
  let bg1 = 0;
  const passRes = builder.addRasterPass('chromatic-aberration', {
    reads: [src],
    colorAttachments: [
      { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const lp = frame.lensPost;
      if (lp.chromaticShader === 0 || lp.chromaticBuf === 0) {
        bg1 = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      b.bindSampler(1, frame.postSampler);
      b.bindBuffer(2, lp.chromaticBuf, 0);
      bg1 = b.finish();
    },
    encode(pass, frame) {
      if (bg1 === 0 || frame.lensPost.chromaticShader === 0) return;
      pass.setShaderPipeline(frame.lensPost.chromaticShader, 0, 1, 0);
      pass.setBindGroup(1, bg1 as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
  if (!passRes.ok) return passRes;
  targets.setCurrentColor(dstRes.value);
  return ok(undefined);
}

export function addHalfSceneDownsamplePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcHdr: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  surfaceWidth: number,
  surfaceHeight: number,
): Result<KernelGraphTextureHandle, KernelError> {
  const halfW = Math.max(1, Math.ceil(surfaceWidth / 2));
  const halfH = Math.max(1, Math.ceil(surfaceHeight / 2));
  const dstRes = builder.createTexture('standard-half-scene', {
    format: hdrFormat,
    width: halfW,
    height: halfH,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!dstRes.ok) return dstRes;
  let bg0 = 0;
  const passRes = builder.addRasterPass('standard-half-scene', {
    reads: [srcHdr],
    colorAttachments: [
      { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcHdr);
      b.bindSampler(1, frame.postSampler);
      bg0 = b.finish();
    },
    encode(pass, frame) {
      if (bg0 === 0 || frame.lensPost.halfSceneShader === 0) return;
      pass.drawFullscreen(frame.lensPost.halfSceneShader, bg0 as BindingSetId);
    },
  });
  return passRes.ok ? ok(dstRes.value) : passRes;
}

export function addLensFlarePasses(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  halfScene: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  bloomAccum: KernelGraphTextureHandle | undefined,
  surfaceWidth: number,
  surfaceHeight: number,
): Result<KernelGraphTextureHandle, KernelError> {
  const guardW = Math.max(1, Math.ceil((surfaceWidth * LENS_FLARE_GUARD_BAND) / 8));
  const guardH = Math.max(1, Math.ceil((surfaceHeight * LENS_FLARE_GUARD_BAND) / 8));
  const halfW = Math.max(1, Math.ceil(surfaceWidth / 2));
  const halfH = Math.max(1, Math.ceil(surfaceHeight / 2));

  const preTex = builder.createTexture('standard-lens-flare-prefilter', {
    format: hdrFormat,
    width: guardW,
    height: guardH,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!preTex.ok) return preTex;
  const bokehTex = builder.createTexture('standard-lens-flare-bokeh', {
    format: hdrFormat,
    width: guardW,
    height: guardH,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!bokehTex.ok) return bokehTex;
  const outTex = builder.createTexture('standard-lens-flare', {
    format: hdrFormat,
    width: halfW,
    height: halfH,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!outTex.ok) return outTex;

  let bgPre = 0;
  const p1 = builder.addRasterPass('standard-lens-flare-prefilter', {
    reads: [halfScene],
    colorAttachments: [
      { target: preTex.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const lp = frame.lensPost;
      if (lp.flarePrefilterShader === 0 || lp.flareBuf === 0) {
        bgPre = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, halfScene);
      b.bindSampler(1, frame.postSampler);
      b.bindBuffer(2, lp.flareBuf, 0);
      bgPre = b.finish();
    },
    encode(pass, frame) {
      if (bgPre === 0 || frame.lensPost.flarePrefilterShader === 0) return;
      pass.setShaderPipeline(frame.lensPost.flarePrefilterShader, 0, 1, 0);
      pass.setBindGroup(1, bgPre as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
  if (!p1.ok) return p1;

  let bgBokeh = 0;
  const p2 = builder.addRasterPass('standard-lens-flare-bokeh', {
    reads: [preTex.value],
    colorAttachments: [
      { target: bokehTex.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const lp = frame.lensPost;
      if (lp.flareBlurShader === 0 || lp.flareBuf === 0) {
        bgBokeh = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, preTex.value);
      b.bindSampler(1, frame.postSampler);
      b.bindBuffer(2, lp.flareBuf, 0);
      bgBokeh = b.finish();
    },
    encode(pass, frame) {
      if (bgBokeh === 0 || frame.lensPost.flareBlurShader === 0) return;
      pass.setShaderPipeline(frame.lensPost.flareBlurShader, 0, 1, 0);
      pass.setBindGroup(1, bgBokeh as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
  if (!p2.ok) return p2;

  let bgComp = 0;
  const reads = bloomAccum === undefined ? [bokehTex.value] : [bokehTex.value, bloomAccum];
  const p3 = builder.addRasterPass('standard-lens-flare', {
    reads,
    colorAttachments: [
      { target: outTex.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare(frame, res) {
      const lp = frame.lensPost;
      if (lp.flareBuf === 0) {
        bgComp = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, bokehTex.value);
      b.bindBuffer(2, lp.flareBuf, 0);
      if (bloomAccum !== undefined) {
        res.bindTexture(b, 3, bloomAccum);
      }
      bgComp = b.finish();
    },
    encode(pass, frame) {
      const shader =
        bloomAccum === undefined
          ? frame.lensPost.flareCompositeShader
          : frame.lensPost.flareWithBloomShader;
      if (bgComp === 0 || shader === 0) return;
      pass.setShaderPipeline(shader, 0, 1, 0);
      pass.setBindGroup(1, bgComp as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
  return p3.ok ? ok(outTex.value) : p3;
}

export interface TonemapAutoExposureBinding {
  readonly candidateBuffer?: KernelGraphBufferHandle | undefined;
  readonly resolveCandidateBufferId?: (() => BufferId) | undefined;
  readonly candidateTexture?: KernelGraphTextureHandle | undefined;
}

export function addTonemapGlarePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  passName: string,
  srcHdr: KernelGraphTextureHandle,
  glareTex: KernelGraphTextureHandle,
  dstTarget: KernelGraphTextureHandle,
  glareBinding: 3 | 4,
  linearLdr: boolean,
  ae?: TonemapAutoExposureBinding,
): Result<void, KernelError> {
  const aeTex = ae?.candidateTexture;
  const aeBuf = aeTex === undefined ? ae?.candidateBuffer : undefined;
  let bg0 = 0;
  return builder.addRasterPass(passName, {
    reads: aeTex !== undefined ? [srcHdr, glareTex, aeTex] : [srcHdr, glareTex],
    ...(aeBuf !== undefined ? { bufferReads: [aeBuf] } : {}),
    colorAttachments: [
      { target: dstTarget, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.tonemapUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcHdr);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      if (glareBinding === 3) {
        res.bindTexture(b, 3, glareTex);
      } else {
        b.bindSampler(3, frame.postSampler);
        res.bindTexture(b, 4, glareTex);
      }
      if (frame.colorLutTextureId !== 0) b.bindTexture(5, frame.colorLutTextureId);
      if (aeTex !== undefined) {
        res.bindTexture(b, 6, aeTex);
      } else {
        const aeBufId = ae?.resolveCandidateBufferId?.() ?? (0 as BufferId);
        if (aeBufId !== 0) {
          b.bindBuffer(6, aeBufId);
        } else {
          const neutral = res.writeUniform(NEUTRAL_AE_CANDIDATE_BYTES);
          b.bindUniformSlice(6, neutral.offset, neutral.length);
        }
      }
      bg0 = b.finish();
    },
    encode(pass, frame) {
      const shader = linearLdr
        ? frame.lensPost.tonemapGlareLinearShader
        : frame.lensPost.tonemapGlareDisplayShader;
      if (bg0 === 0 || shader === 0) return;
      pass.drawFullscreen(shader, bg0 as BindingSetId);
    },
  });
}

export function addBarrelDistortionPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  src: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
): Result<KernelGraphTextureHandle, KernelError> {
  const dstRes = builder.importTexture(
    'standard-barrel-distortion',
    { format: hdrFormat },
    (frame) => frame.barrelDistortionTextureId ?? (0 as TextureOrTempId),
  );
  if (!dstRes.ok) return dstRes;
  let bg1 = 0;
  const passRes = builder.addRasterPass('barrel-distortion', {
    reads: [src],
    colorAttachments: [
      { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const lp = frame.lensPost;
      if (lp.barrelShader === 0 || lp.barrelBuf === 0) {
        bg1 = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      b.bindSampler(1, frame.postSampler);
      b.bindBuffer(2, lp.barrelBuf, 0);
      bg1 = b.finish();
    },
    encode(pass, frame) {
      if (bg1 === 0 || frame.lensPost.barrelShader === 0) return;
      pass.setShaderPipeline(frame.lensPost.barrelShader, 0, 1, 0);
      pass.setBindGroup(1, bg1 as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
  return passRes.ok ? ok(dstRes.value) : passRes;
}

export function addLinearFxaaPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  src: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
): Result<KernelGraphTextureHandle, KernelError> {
  const dstRes = builder.createTexture('standard-fxaa-linear', {
    format: hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_LDR,
  });
  if (!dstRes.ok) return dstRes;
  let bg0 = 0;
  const passRes = builder.addRasterPass('standard-fxaa', {
    reads: [src],
    colorAttachments: [
      { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const u = res.writeUniform(frame.fxaaUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      bg0 = b.finish();
    },
    encode(pass, frame) {
      if (bg0 === 0 || frame.lensPost.fxaaHdrShader === 0) return;
      pass.drawFullscreen(frame.lensPost.fxaaHdrShader, bg0 as BindingSetId);
    },
  });
  return passRes.ok ? ok(dstRes.value) : passRes;
}

export function addLensEffectsPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  src: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
): Result<KernelGraphTextureHandle, KernelError> {
  const dstRes = builder.createTexture('standard-lens-effects-out', {
    format: hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_LDR,
  });
  if (!dstRes.ok) return dstRes;
  let bg1 = 0;
  const passRes = builder.addRasterPass('lens-effects', {
    reads: [src],
    colorAttachments: [
      { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const lp = frame.lensPost;
      if (lp.lensEffectsShader === 0 || lp.lensEffectsBuf === 0) {
        bg1 = 0;
        return;
      }
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, src);
      b.bindBuffer(2, lp.lensEffectsBuf, 0);
      bg1 = b.finish();
    },
    encode(pass, frame) {
      if (bg1 === 0 || frame.lensPost.lensEffectsShader === 0) return;
      pass.setShaderPipeline(frame.lensPost.lensEffectsShader, 0, 1, 0);
      pass.setBindGroup(1, bg1 as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
  return passRes.ok ? ok(dstRes.value) : passRes;
}

export function addOutputEncodingPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcLinearLdr: KernelGraphTextureHandle,
  dstOutput: KernelGraphTextureHandle,
): Result<void, KernelError> {
  let bg0 = 0;
  return builder.addRasterPass('standard-output-encoding', {
    reads: [srcLinearLdr],
    colorAttachments: [
      { target: dstOutput, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcLinearLdr);
      b.bindSampler(1, frame.postSampler);
      bg0 = b.finish();
    },
    encode(pass, frame) {
      if (bg0 === 0 || frame.lensPost.outputEncodeShader === 0) return;
      pass.drawFullscreen(frame.lensPost.outputEncodeShader, bg0 as BindingSetId);
    },
  });
}
