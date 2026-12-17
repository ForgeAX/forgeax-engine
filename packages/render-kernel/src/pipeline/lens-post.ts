import { PIPELINE_WGSL_ASSETS } from '@forgeax/engine-shader';
// Shared `post-scene-color-half` downsample pass (`POST_SCENE_COLOR_HALF_WGSL`),
// BarrelDistortion (`BARREL_DISTORTION_WGSL`), and LensFlare (guard-band prefilter,
// Vogel-spiral disc bokeh, 8-ghost optical glare + optional Bloom fusion).
//
// Chromatic aberration, vignette, film grain, and output encoding are owned solely by
// `standard-output-v2.wgsl`; deprecated pass stubs remain only for Phase 2 migration.

import {
  BARREL_DISTORTION_WGSL,
  createNeutralStandardOutputCandidateBytes,
  POST_SCENE_COLOR_HALF_WGSL,
  STANDARD_OUTPUT_V2_ENTRY_POINTS,
  STANDARD_OUTPUT_V2_WGSL,
  selectStandardOutputV2EntryPoint,
} from '@forgeax/engine-shader';
import { COLOR_DOMAIN_LINEAR_HDR, COLOR_DOMAIN_LINEAR_LDR } from '../command-stream.js';
import type { KernelAssetApi } from '../contract.js';
import { type KernelError, ok, type Result } from '../errors.js';
import type {
  KernelGraphBufferHandle,
  KernelGraphRasterEncoder,
  KernelGraphTextureHandle,
  KernelRenderGraphBuilderLike,
  MutableKernelPipelineTargets,
} from '../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId, TextureOrTempId } from '../handles.js';
import {
  createStandardOutputV2ParamsBuffer,
  FRINGE_SCALE_GREEN,
  FRINGE_SCALE_RED,
} from './output-effects.js';
import { kernelFxaaShader } from './shared-shaders.js';
import type {
  KernelStandardCameraInput,
  KernelStandardLensEffectsInput,
  KernelStandardLensFlareInput,
  KernelStandardPipelineFrame,
} from './types.js';

export { POST_SCENE_COLOR_HALF_WGSL };

const POST_SCENE_COLOR_HALF_STAGE_LABEL = 'post-scene-color-half';
const V1_CHROMATIC_MARKER_SLOT = 'standard-output-v1-chromatic' as const;

export { V1_CHROMATIC_MARKER_SLOT as V1_CHROMATIC_MARKER_KEY };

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

const GROUP1_FULLSCREEN_VS = PIPELINE_WGSL_ASSETS['lens_post/001'];

const GROUP1_FULLSCREEN_HEADER = PIPELINE_WGSL_ASSETS['lens_post/002'].replaceAll(
  '__FX_TPL_0__',
  String(GROUP1_FULLSCREEN_VS),
);

const GROUP1_FULLSCREEN_NOSAMPLER_HEADER = PIPELINE_WGSL_ASSETS['lens_post/003'].replaceAll(
  '__FX_TPL_0__',
  String(GROUP1_FULLSCREEN_VS),
);

const WGSL_CHROMATIC_ABERRATION = PIPELINE_WGSL_ASSETS['lens_post/004'].replaceAll(
  '__FX_TPL_0__',
  String(GROUP1_FULLSCREEN_HEADER),
);

const WGSL_LENS_EFFECTS = PIPELINE_WGSL_ASSETS['lens_post/005'].replaceAll(
  '__FX_TPL_0__',
  String(GROUP1_FULLSCREEN_NOSAMPLER_HEADER),
);

const WGSL_BARREL_DISTORTION = BARREL_DISTORTION_WGSL;

const LENS_FLARE_COMMON = PIPELINE_WGSL_ASSETS['lens_post/006']
  .replaceAll('__FX_TPL_0__', String(GROUP1_FULLSCREEN_HEADER))
  .replaceAll('__FX_TPL_1__', String(LENS_FLARE_GUARD_BAND))
  .replaceAll('__FX_TPL_2__', String(LENS_FLARE_GHOST_COUNT));

const WGSL_LENS_FLARE_PREFILTER = PIPELINE_WGSL_ASSETS['lens_post/007'].replaceAll(
  '__FX_TPL_0__',
  String(LENS_FLARE_COMMON),
);

const WGSL_LENS_FLARE_BLUR = PIPELINE_WGSL_ASSETS['lens_post/008']
  .replaceAll('__FX_TPL_0__', String(LENS_FLARE_COMMON))
  .replaceAll('__FX_TPL_1__', String(LENS_FLARE_BOKEH_TAPS))
  .replaceAll('__FX_TPL_2__', String(LENS_FLARE_BOKEH_TAPS))
  .replaceAll('__FX_TPL_3__', String(LENS_FLARE_BOKEH_TAPS));

const LENS_FLARE_COMPOSITE_COMMON = PIPELINE_WGSL_ASSETS['lens_post/009']
  .replaceAll('__FX_TPL_0__', String(GROUP1_FULLSCREEN_NOSAMPLER_HEADER))
  .replaceAll('__FX_TPL_1__', String(LENS_FLARE_GUARD_BAND))
  .replaceAll('__FX_TPL_2__', String(LENS_FLARE_GHOST_COUNT))
  .replaceAll('__FX_TPL_3__', String(LENS_FLARE_GHOST_COUNT));

const WGSL_LENS_FLARE_COMPOSITE = PIPELINE_WGSL_ASSETS['lens_post/010'].replaceAll(
  '__FX_TPL_0__',
  String(LENS_FLARE_COMPOSITE_COMMON),
);

const WGSL_LENS_FLARE_WITH_BLOOM = PIPELINE_WGSL_ASSETS['lens_post/011'].replaceAll(
  '__FX_TPL_0__',
  String(LENS_FLARE_COMPOSITE_COMMON),
);

const WGSL_FXAA_LINEAR_HDR = kernelFxaaShader(true);

const NEUTRAL_AE_CANDIDATE_BYTES = createNeutralStandardOutputCandidateBytes();
const NEUTRAL_V2_ENCODE_BYTES = (() => {
  const scratch = createStandardOutputV2ParamsBuffer();
  scratch.f32[0] = 1;
  scratch.f32[1] = 1;
  scratch.f32[2] = 4;
  scratch.f32[4] = 1;
  scratch.f32[9] = 1;
  scratch.f32[14] = 1;
  return scratch.bytes;
})();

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
    entryPoint: STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeBloom,
    glareBinding: 4,
  };
}

export interface LensPostFrameHandles {
  /** @deprecated Chromatic aberration is fused into `standard-output-v2.wgsl` `sampleScene`. */
  readonly chromaticShader: ShaderProgramId | 0;
  /** @deprecated Chromatic aberration uses `StandardOutputV2Params.fringeLut`. */
  readonly chromaticBuf: BufferId | 0;
  /** @deprecated Vignette and grain are fused into `standard-output-v2.wgsl`. */
  readonly lensEffectsShader: ShaderProgramId | 0;
  /** @deprecated Vignette and grain use `StandardOutputV2Params`. */
  readonly lensEffectsBuf: BufferId | 0;
  readonly barrelShader: ShaderProgramId | 0;
  readonly barrelBuf: BufferId | 0;
  readonly fxaaHdrShader: ShaderProgramId | 0;
  readonly outputEncodeShader: ShaderProgramId | 0;
  /** Single shared `POST_SCENE_COLOR_HALF_WGSL` (4-texel clamped box filter) shader program. */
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

function buildPortableGlareWgsl(
  entryPoint: string,
  glareBinding: 3 | 4,
  hasColorLut: boolean,
): string {
  let code = STANDARD_OUTPUT_V2_WGSL;
  if (glareBinding === 3) {
    code = code.replace(
      /@group\(0\)\s+@binding\(3\)\s+var<uniform>\s+candidate:\s*vec4<f32>;\r?\n@group\(0\)\s+@binding\(4\)\s+var\s+secondaryImage:\s*texture_2d<f32>;/,
      '@group(0) @binding(3) var secondaryImage: texture_2d<f32>;\n@group(0) @binding(4) var<uniform> candidate: vec4<f32>;',
    );
  }
  const baseEntry = hasColorLut
    ? STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeLutBloom
    : STANDARD_OUTPUT_V2_ENTRY_POINTS.gradeBloom;
  if (entryPoint !== baseEntry) {
    code = code.replace(
      PIPELINE_WGSL_ASSETS['lens_post/012'].replaceAll('__FX_TPL_0__', String(baseEntry)),
      PIPELINE_WGSL_ASSETS['lens_post/013'].replaceAll('__FX_TPL_0__', String(entryPoint)),
    );
  }
  return code;
}

function packChromaticBytes(lens: KernelStandardLensEffectsInput, f: Float32Array): void {
  const start = lens.chromaticAberrationStartOffset ?? 0;
  const intensity = lens.chromaticAberration ?? 0;
  const offset = start >= 1 ? 0 : (intensity * 0.01) / (1 - start);
  f[0] = offset * FRINGE_SCALE_RED;
  f[1] = offset * FRINGE_SCALE_GREEN;
  f[2] = start;
  f[3] = 0;
}

function packLensEffectsBytes(
  lens: KernelStandardLensEffectsInput,
  f: Float32Array,
  u: Uint32Array,
): void {
  f[0] = lens.vignetteIntensity ?? 0;
  f[1] = lens.vignetteRadius ?? 0.5;
  f[2] = lens.vignetteSoftness ?? 0.5;
  f[3] = 0;
  f[4] = lens.grainIntensity ?? 0;
  f[5] = lens.grainSize ?? 1;
  u[6] = (lens.frameIndex ?? 0) >>> 0;
  f[7] = 0;
  f[8] = lens.vignetteColor?.[0] ?? 0;
  f[9] = lens.vignetteColor?.[1] ?? 0;
  f[10] = lens.vignetteColor?.[2] ?? 0;
  f[11] = 0;
}

function packLensFlareBytes(
  flare: KernelStandardLensFlareInput,
  bloomIntensity: number,
  f: Float32Array,
): void {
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
  private readonly linearLdrFormat: GPUTextureFormat;
  private readonly shaders = new Map<string, ShaderProgramId>();
  private chromaticBuf: BufferId | undefined;
  private lensEffectsBuf: BufferId | undefined;
  private barrelBuf: BufferId | undefined;
  private flareBuf: BufferId | undefined;
  private readonly chromaticBytes = new Uint8Array(CHROMATIC_PARAMS_BYTES);
  private readonly chromaticF32 = new Float32Array(
    this.chromaticBytes.buffer,
    this.chromaticBytes.byteOffset,
    CHROMATIC_PARAMS_BYTES / 4,
  );
  private readonly lensEffectsBytes = new Uint8Array(LENS_EFFECTS_PARAMS_BYTES);
  private readonly lensEffectsF32 = new Float32Array(
    this.lensEffectsBytes.buffer,
    this.lensEffectsBytes.byteOffset,
    LENS_EFFECTS_PARAMS_BYTES / 4,
  );
  private readonly lensEffectsU32 = new Uint32Array(
    this.lensEffectsBytes.buffer,
    this.lensEffectsBytes.byteOffset,
    LENS_EFFECTS_PARAMS_BYTES / 4,
  );
  private readonly barrelBytes = new Uint8Array(BARREL_PARAMS_BYTES);
  private readonly barrelF32 = new Float32Array(
    this.barrelBytes.buffer,
    this.barrelBytes.byteOffset,
    BARREL_PARAMS_BYTES / 4,
  );
  private readonly flareBytes = new Uint8Array(LENS_FLARE_PARAMS_BYTES);
  private readonly flareF32 = new Float32Array(
    this.flareBytes.buffer,
    this.flareBytes.byteOffset,
    LENS_FLARE_PARAMS_BYTES / 4,
  );

  constructor(assets: KernelAssetApi, hdrFormat: GPUTextureFormat) {
    this.assets = assets;
    this.hdrFormat = hdrFormat;
    this.linearLdrFormat = hdrFormat === 'rg11b10ufloat' ? 'rgba16float' : hdrFormat;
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

  /** Compile or reuse the single shared `POST_SCENE_COLOR_HALF_WGSL` program for `hdrFormat`. */
  ensurePostSceneColorHalfShader(
    hdrFormat: GPUTextureFormat = this.hdrFormat,
  ): ShaderProgramId | 0 {
    return this.ensureShader(
      `post-scene-color-half:${hdrFormat}`,
      POST_SCENE_COLOR_HALF_WGSL,
      'fs_main',
      hdrFormat,
    );
  }

  private prepareChromatic(
    camera: KernelStandardCameraInput,
    isV1: boolean,
  ): { readonly shader: ShaderProgramId | 0; readonly buf: BufferId | 0 } {
    const lens = camera.lensEffects;
    if (!isV1 || lens === undefined || (lens.chromaticAberration ?? 0) <= 0) {
      return { shader: 0, buf: 0 };
    }
    const shader = this.ensureShader(
      `chromatic-aberration:${this.linearLdrFormat}`,
      WGSL_CHROMATIC_ABERRATION,
      'fs_main',
      this.linearLdrFormat,
    );
    this.chromaticBuf = this.ensureBuffer(
      this.chromaticBuf,
      CHROMATIC_PARAMS_BYTES,
      'standard.chromatic.params',
    );
    if (this.chromaticBuf === undefined) return { shader, buf: 0 };
    packChromaticBytes(lens, this.chromaticF32);
    this.assets.writeBuffer(this.chromaticBuf, 0, this.chromaticBytes);
    return { shader, buf: this.chromaticBuf };
  }

  private prepareLensEffects(
    camera: KernelStandardCameraInput,
    isV1: boolean,
  ): { readonly shader: ShaderProgramId | 0; readonly buf: BufferId | 0 } {
    const lens = camera.lensEffects;
    if (
      !isV1 ||
      lens === undefined ||
      ((lens.vignetteIntensity ?? 0) <= 0 && (lens.grainIntensity ?? 0) <= 0)
    ) {
      return { shader: 0, buf: 0 };
    }
    const shader = this.ensureShader(
      `lens-effects:${this.linearLdrFormat}`,
      WGSL_LENS_EFFECTS,
      'fs_main',
      this.linearLdrFormat,
    );
    this.lensEffectsBuf = this.ensureBuffer(
      this.lensEffectsBuf,
      LENS_EFFECTS_PARAMS_BYTES,
      'standard.lens-effects.params',
    );
    if (this.lensEffectsBuf === undefined) return { shader, buf: 0 };
    packLensEffectsBytes(lens, this.lensEffectsF32, this.lensEffectsU32);
    this.assets.writeBuffer(this.lensEffectsBuf, 0, this.lensEffectsBytes);
    return { shader, buf: this.lensEffectsBuf };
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
      `barrel-distortion:${this.linearLdrFormat}`,
      WGSL_BARREL_DISTORTION,
      'fs_main',
      this.linearLdrFormat,
    );
    this.barrelBuf = this.ensureBuffer(
      this.barrelBuf,
      BARREL_PARAMS_BYTES,
      'standard.barrel.params',
    );
    const outputEncodeShader = this.ensureShader(
      `standard-encode:${outputFormat}`,
      STANDARD_OUTPUT_V2_WGSL,
      STANDARD_OUTPUT_V2_ENTRY_POINTS.encode,
      outputFormat,
    );
    const fxaaHdrShader =
      camera.fxaa === true
        ? this.ensureShader(
            `fxaa-hdr:${this.linearLdrFormat}`,
            WGSL_FXAA_LINEAR_HDR,
            'fs_final_fxaa',
            this.linearLdrFormat,
          )
        : 0;
    if (this.barrelBuf === undefined) {
      return { shader, buf: 0, outputEncodeShader, fxaaHdrShader };
    }
    this.barrelF32[0] = strength;
    this.barrelF32[1] = bd?.centerX ?? 0.5;
    this.barrelF32[2] = bd?.centerY ?? 0.5;
    this.barrelF32[3] = bd?.radiusSquared ?? 2.0;
    this.assets.writeBuffer(this.barrelBuf, 0, this.barrelBytes);
    return { shader, buf: this.barrelBuf, outputEncodeShader, fxaaHdrShader };
  }

  private prepareFlare(
    camera: KernelStandardCameraInput,
    outputFormat: GPUTextureFormat,
    consumerKind: LensFlareConsumerKind,
    portable: boolean,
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
    if (flare === undefined || !Number.isFinite(flare.intensity) || flare.intensity <= 0) {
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
    const halfSceneShader = this.ensurePostSceneColorHalfShader(this.hdrFormat);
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
      packLensFlareBytes(flare, bloomIntensity, this.flareF32);
      this.assets.writeBuffer(this.flareBuf, 0, this.flareBytes);
      flareBuf = this.flareBuf;
    }
    const hasColorLut = (camera.colorLutTextureId ?? 0) !== 0;
    const useCustomGlareConsumer = portable || consumerKind === 'white-balance';
    const consumer = resolveLensFlareConsumer(consumerKind, portable);
    const gradeEntry = useCustomGlareConsumer
      ? consumer.entryPoint
      : selectStandardOutputV2EntryPoint({
          kind: 'grade',
          bloom: true,
          lut: hasColorLut,
        });
    const glareWgsl = useCustomGlareConsumer
      ? buildPortableGlareWgsl(consumer.entryPoint, consumer.glareBinding, hasColorLut)
      : STANDARD_OUTPUT_V2_WGSL;
    const keyTag = useCustomGlareConsumer
      ? `${gradeEntry}:b${consumer.glareBinding}:${hasColorLut ? 'lut' : 'nolut'}`
      : gradeEntry;
    const tonemapGlareLinearShader = this.ensureShader(
      `standard-grade-glare-linear:${keyTag}:${this.linearLdrFormat}`,
      glareWgsl,
      gradeEntry,
      this.linearLdrFormat,
    );
    const tonemapGlareDisplayShader = this.ensureShader(
      `standard-grade-glare-display:${keyTag}:${outputFormat}`,
      glareWgsl,
      gradeEntry,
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

  private hasPendingWork(
    camera: KernelStandardCameraInput,
    isV1: boolean,
    needsOutputEncode: boolean,
    needsPostSceneColorHalf: boolean,
  ): boolean {
    if (needsOutputEncode || needsPostSceneColorHalf) return true;
    const barrelStrength =
      camera.barrelDistortion?.strength ?? camera.barrelDistortionStrength ?? 0;
    if (Math.abs(barrelStrength) > 1e-6) return true;
    const flare = camera.lensFlare;
    if (flare !== undefined && Number.isFinite(flare.intensity) && flare.intensity > 0) return true;
    if (!isV1) return false;
    const lens = camera.lensEffects;
    return (
      (lens?.chromaticAberration ?? 0) > 0 ||
      (lens?.vignetteIntensity ?? 0) > 0 ||
      (lens?.grainIntensity ?? 0) > 0
    );
  }

  private resolveOutputEncodeShader(
    barrelEncode: ShaderProgramId | 0,
    needed: boolean,
    outputFormat: GPUTextureFormat,
  ): ShaderProgramId | 0 {
    if (barrelEncode !== 0) return barrelEncode;
    if (!needed) return 0;
    return this.ensureShader(
      `standard-encode:${outputFormat}`,
      STANDARD_OUTPUT_V2_WGSL,
      STANDARD_OUTPUT_V2_ENTRY_POINTS.encode,
      outputFormat,
    );
  }

  private resolveLinearFxaaShader(
    barrelFxaa: ShaderProgramId | 0,
    needed: boolean,
  ): ShaderProgramId | 0 {
    if (barrelFxaa !== 0) return barrelFxaa;
    if (!needed) return 0;
    return this.ensureShader(
      `fxaa-hdr:${this.linearLdrFormat}`,
      WGSL_FXAA_LINEAR_HDR,
      'fs_final_fxaa',
      this.linearLdrFormat,
    );
  }

  prepareFrame(
    camera: KernelStandardCameraInput,
    outputFormat: GPUTextureFormat,
    consumerKind: LensFlareConsumerKind,
    portable: boolean,
    needsOutputEncode = false,
    _useAeTex = false,
    needsPostSceneColorHalf = false,
  ): LensPostFrameHandles {
    const isV1 = camera.outputContract === 'standard-output-v1' || portable === true;
    if (!this.hasPendingWork(camera, isV1, needsOutputEncode, needsPostSceneColorHalf)) {
      return EMPTY_LENS_POST_HANDLES;
    }
    const chromatic = this.prepareChromatic(camera, isV1);
    const lensEffects = this.prepareLensEffects(camera, isV1);
    const barrel = this.prepareBarrel(camera, outputFormat);
    const flare = this.prepareFlare(camera, outputFormat, consumerKind, portable);
    const needEncode = needsOutputEncode || lensEffects.shader !== 0;
    const encodeShader = this.resolveOutputEncodeShader(
      barrel.outputEncodeShader,
      needEncode,
      outputFormat,
    );
    const fxaaHdrShader = this.resolveLinearFxaaShader(
      barrel.fxaaHdrShader,
      isV1 && camera.fxaa === true && needEncode,
    );
    const halfSceneShader =
      flare.halfSceneShader ||
      (needsPostSceneColorHalf ? this.ensurePostSceneColorHalfShader(this.hdrFormat) : 0);
    return {
      chromaticShader: chromatic.shader,
      chromaticBuf: chromatic.buf,
      lensEffectsShader: lensEffects.shader,
      lensEffectsBuf: lensEffects.buf,
      barrelShader: barrel.shader,
      barrelBuf: barrel.buf,
      fxaaHdrShader,
      outputEncodeShader: encodeShader,
      ...flare,
      halfSceneShader,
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

/**
 * Single shared post-temporal / post-motion-blur half-resolution scene-color downsample pass
 * backed by `POST_SCENE_COLOR_HALF_WGSL` (4-texel `textureLoad` clamped box filter, `hdrFormat`-aware).
 * Publishes the result onto `targets.extras['post-scene-color-half']` when `targets` is provided.
 */
export function addPostSceneColorHalfPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcHdr: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  surfaceWidth: number,
  surfaceHeight: number,
  passName = POST_SCENE_COLOR_HALF_STAGE_LABEL,
  targets?: MutableKernelPipelineTargets,
): Result<KernelGraphTextureHandle, KernelError> {
  const halfW = Math.max(1, Math.ceil(surfaceWidth / 2));
  const halfH = Math.max(1, Math.ceil(surfaceHeight / 2));
  const dstRes = builder.createTexture(passName, {
    format: hdrFormat,
    width: halfW,
    height: halfH,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!dstRes.ok) return dstRes;
  let bg1 = 0;
  const passRes = builder.addRasterPass(passName, {
    reads: [srcHdr],
    colorAttachments: [
      { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(_frame, res) {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcHdr);
      bg1 = b.finish();
    },
    encode(pass, frame) {
      const shader = frame.lensPost.halfSceneShader || frame.shaders.bloomDownsampleRaster || 0;
      if (bg1 === 0 || shader === 0) return;
      pass.setShaderPipeline(shader, 0, 1, 0);
      pass.setBindGroup(1, bg1 as BindingSetId);
      pass.draw(3, 1, 0, 0);
    },
  });
  if (!passRes.ok) return passRes;
  if (targets !== undefined) {
    targets.extras['post-scene-color-half'] = dstRes.value;
  }
  return ok(dstRes.value);
}

/**
 * @deprecated Use `addPostSceneColorHalfPass` directly. Retained as a Phase 2 migration wrapper.
 */
export function addHalfSceneDownsamplePass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcHdr: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  surfaceWidth: number,
  surfaceHeight: number,
): Result<KernelGraphTextureHandle, KernelError> {
  return addPostSceneColorHalfPass(
    builder,
    srcHdr,
    hdrFormat,
    surfaceWidth,
    surfaceHeight,
    'post-scene-color-half',
  );
}

/**
 * Emits standalone V1 `chromatic-aberration` pass ONLY when `standard-output-v1` requested it
 * via `targets.extras[V1_CHROMATIC_MARKER_SLOT]`. Under `standard-output-v2`, remains zero-pass
 * because chromatic aberration is fused into `standard-output-v2.wgsl` (`sampleScene`).
 */
export function addChromaticAberrationPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  targets: MutableKernelPipelineTargets,
  hdrFormat: GPUTextureFormat,
): Result<void, KernelError> {
  if (targets.extras[V1_CHROMATIC_MARKER_SLOT] === undefined) {
    return ok(undefined);
  }
  const src = targets.currentColor;
  const fmt: GPUTextureFormat = hdrFormat === 'rg11b10ufloat' ? 'rgba16float' : hdrFormat;
  const dstRes = builder.createTexture('standard-chromatic-aberration', {
    format: fmt,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!dstRes.ok) return dstRes;
  let bg1 = 0;
  const passRes = builder.addRasterPass('chromatic-aberration', {
    when: (frame) => !frame.compositeOnly,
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

/**
 * Emits standalone V1 `lens-effects` pass (FilmShader vignette + grain) when `emitV1Pass === true`.
 * Under `standard-output-v2` (default `emitV1Pass === false`), remains zero-pass because vignette
 * and grain are fused into `standard-output-v2.wgsl`.
 */
export function addLensEffectsPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  src: KernelGraphTextureHandle,
  hdrFormat: GPUTextureFormat,
  emitV1Pass = false,
): Result<KernelGraphTextureHandle, KernelError> {
  if (!emitV1Pass) return ok(src);
  const dstRes = builder.createTexture('standard-lens-effects', {
    format: hdrFormat,
    colorDomain: COLOR_DOMAIN_LINEAR_LDR,
  });
  if (!dstRes.ok) return dstRes;
  let bg1 = 0;
  const passRes = builder.addRasterPass('lens-effects', {
    when: (frame) => !frame.compositeOnly,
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

export interface TonemapGlarePassOptions {
  readonly ditherPolicy?: 0 | 1 | 2 | undefined;
  readonly finishInGrade?: 0 | 1 | undefined;
  readonly stripV1InlineLens?: boolean | undefined;
  readonly preserveOutsidePixels?: boolean | undefined;
  readonly applyViewportScissor?:
    | ((pass: KernelGraphRasterEncoder, frame: KernelStandardPipelineFrame) => void)
    | undefined;
}

function stampGlareParamsBytes(
  frame: KernelStandardPipelineFrame,
  dstBytes: Uint8Array,
  dstF32: Float32Array,
  dstU32: Uint32Array,
  linearLdr: boolean,
  options?: TonemapGlarePassOptions,
): void {
  const srcBytes =
    frame.standardOutputV2GradeUboBytes ??
    (frame.tonemapUboBytes.byteLength === dstBytes.byteLength
      ? frame.tonemapUboBytes
      : NEUTRAL_V2_ENCODE_BYTES);
  if (srcBytes.byteLength === dstBytes.byteLength) {
    dstBytes.set(srcBytes);
  } else {
    dstBytes.fill(0);
    const n = Math.min(srcBytes.byteLength, dstBytes.byteLength);
    for (let i = 0; i < n; i++) dstBytes[i] = srcBytes[i] ?? 0;
  }
  dstU32[37] = linearLdr ? 1 : 0;
  if (options?.ditherPolicy !== undefined) dstU32[38] = options.ditherPolicy;
  if (options?.finishInGrade !== undefined) dstU32[39] = options.finishInGrade;
  if (options?.stripV1InlineLens === true) {
    dstF32[16] = 0;
    dstF32[17] = 0;
    dstF32[18] = 0;
    dstF32[24] = 0;
    dstF32[25] = 0;
    dstF32[26] = 0;
    dstF32[32] = 0;
  }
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
  options?: TonemapGlarePassOptions,
): Result<void, KernelError> {
  const aeBuf = ae?.candidateBuffer;
  const candidateBinding = glareBinding === 3 ? 4 : 3;
  const passUboBytes = new Uint8Array(NEUTRAL_V2_ENCODE_BYTES.byteLength);
  const passUboF32 = new Float32Array(
    passUboBytes.buffer,
    passUboBytes.byteOffset,
    passUboBytes.byteLength / 4,
  );
  const passUboU32 = new Uint32Array(
    passUboBytes.buffer,
    passUboBytes.byteOffset,
    passUboBytes.byteLength / 4,
  );
  let bg0 = 0;
  let bg1 = 0;
  return builder.addRasterPass(passName, {
    when: (frame) => !frame.compositeOnly,
    reads: [srcHdr, glareTex],
    ...(aeBuf !== undefined ? { bufferReads: [aeBuf] } : {}),
    colorAttachments: [
      {
        target: dstTarget,
        loadOp:
          options?.preserveOutsidePixels === true
            ? (frame) => (frame.camera.scissor !== undefined ? 'load' : 'clear')
            : 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare(frame, res) {
      stampGlareParamsBytes(frame, passUboBytes, passUboF32, passUboU32, linearLdr, options);
      const u = res.writeUniform(passUboBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcHdr);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      res.bindTexture(b, glareBinding, glareTex);
      const aeBufId = ae?.resolveCandidateBufferId?.() ?? (0 as BufferId);
      const candidateBuf = aeBufId !== 0 ? aeBufId : frame.neutralAutoExposureCandidateBuf;
      if (candidateBuf !== undefined && candidateBuf !== 0) {
        b.bindBuffer(candidateBinding, candidateBuf, 0);
      } else {
        const neutral = res.writeUniform(NEUTRAL_AE_CANDIDATE_BYTES);
        b.bindUniformSlice(candidateBinding, neutral.offset, neutral.length);
      }
      bg0 = b.finish();
      if (frame.colorLutTextureId > 0) {
        const lut = res.beginBindingSet();
        lut.bindTexture(0, frame.colorLutTextureId).bindSampler(1, frame.postSampler);
        bg1 = lut.finish();
      } else {
        bg1 = 0;
      }
    },
    encode(pass, frame) {
      const shader = linearLdr
        ? frame.lensPost.tonemapGlareLinearShader
        : frame.lensPost.tonemapGlareDisplayShader;
      if (bg0 === 0 || shader === 0) return;
      if (options?.preserveOutsidePixels === true) {
        options.applyViewportScissor?.(pass, frame);
      }
      if (bg1 !== 0) {
        pass.setShaderPipeline(shader, 0, 1, 0);
        pass.setBindGroup(0, bg0 as BindingSetId);
        pass.setBindGroup(1, bg1 as BindingSetId);
        pass.draw(3, 1, 0, 0);
        return;
      }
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

/**
 * @deprecated Phase 2 `standard-graph.ts` routes linear-LDR encoding directly via `standard-output-v2`
 * (`standard-encode` / `smaa-blend`). Uses `STANDARD_OUTPUT_V2_WGSL` `fs_encode` directly.
 */
export function addOutputEncodingPass(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  srcLinearLdr: KernelGraphTextureHandle,
  dstOutput: KernelGraphTextureHandle,
): Result<void, KernelError> {
  let bg0 = 0;
  return builder.addRasterPass('standard-encode', {
    reads: [srcLinearLdr],
    colorAttachments: [
      { target: dstOutput, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
    ],
    prepare(frame, res) {
      const paramsBytes =
        frame.tonemapUboBytes.byteLength === NEUTRAL_V2_ENCODE_BYTES.byteLength
          ? frame.tonemapUboBytes
          : NEUTRAL_V2_ENCODE_BYTES;
      const u = res.writeUniform(paramsBytes);
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, srcLinearLdr);
      b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
      bg0 = b.finish();
    },
    encode(pass, frame) {
      if (bg0 === 0 || frame.lensPost.outputEncodeShader === 0) return;
      pass.drawFullscreen(frame.lensPost.outputEncodeShader, bg0 as BindingSetId);
    },
  });
}
