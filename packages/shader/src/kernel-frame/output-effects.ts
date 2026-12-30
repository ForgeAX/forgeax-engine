// Single-authority standard-output-v2 layout routing, 160-byte StandardOutputV2Params packing,
// D65 white-balance chromatic adaptation, DirectOutput uniform packing + CPU reference encoding,
// and §2.2 post-scene-color-half priority resolution.

import {
  STANDARD_OUTPUT_V2_DITHER_POLICY,
  STANDARD_OUTPUT_V2_GAMUT,
  STANDARD_OUTPUT_V2_PARAMS_FLOATS,
  type StandardOutputV2EntryPoint,
  selectStandardOutputV2EntryPoint,
} from '../embedded-wgsl.js';
import { TONEMAP_SHADER_MODE } from '../tonemap.js';
import { DEFAULT_WHITE_TEMPERATURE } from './feature-keys.js';
import type { KernelStandardCameraInput, KernelTonemapMode } from './pipeline-types.js';

export const TONEMAP_OUTPUT_UBO_FLOATS = 36;
export const STANDARD_OUTPUT_V2_UBO_FLOATS = STANDARD_OUTPUT_V2_PARAMS_FLOATS;
export const DIRECT_OUTPUT_UNIFORM_FLOATS = 4;

export const DIRECT_OUTPUT_FLAG_DISPLAY_P3 = 1;
export const DIRECT_OUTPUT_FLAG_DITHER = 2;
export const DIRECT_OUTPUT_FLAG_PREMULTIPLIED_ALPHA = 4;
export const DIRECT_OUTPUT_FLAG_HONOR_MATERIAL_TONE_MAPPED = 8;

export const StandardOutputStage = {
  temporal: 1 << 0,
  bloom: 1 << 1,
  depthOfField: 1 << 2,
  lensFlare: 1 << 4,
  barrelDistortion: 1 << 6,
  fxaa: 1 << 8,
  autoExposure: 1 << 10,
  whiteBalance: 1 << 11,
  colorLut: 1 << 12,
  lightShaftBloom: 1 << 13,
  lightShaftOcclusion: 1 << 14,
} as const;

const RGB_TO_XYZ_D65 = [
  [0.4124564, 0.3575761, 0.1804375],
  [0.2126729, 0.7151522, 0.072175],
  [0.0193339, 0.119192, 0.9503041],
] as const;
const XYZ_TO_RGB_D65 = [
  [3.2404548, -1.5371389, -0.4985315],
  [-0.9692664, 1.8760109, 0.0415561],
  [0.0556434, -0.2040259, 1.0572252],
] as const;
const D65_WHITE_XY: readonly [number, number] = [0.3127, 0.329];
const WHITE_BALANCE_EPSILON = 1e-8;
const BRADFORD = [
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296],
] as const;
const BRADFORD_INVERSE = [
  [0.9869929, -0.1470543, 0.1599627],
  [0.4323053, 0.5183603, 0.0492912],
  [-0.0085287, 0.0400428, 0.9684867],
] as const;

type Triple = [number, number, number];
type Pair = [number, number];
type Rgb = readonly [number, number, number];
type Mat3 = readonly [Rgb, Rgb, Rgb];

function mul3(m: Mat3, v: Rgb): Triple {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

const toLms: readonly [Triple, Triple, Triple] = [
  mul3(BRADFORD, mul3(RGB_TO_XYZ_D65, [1, 0, 0])),
  mul3(BRADFORD, mul3(RGB_TO_XYZ_D65, [0, 1, 0])),
  mul3(BRADFORD, mul3(RGB_TO_XYZ_D65, [0, 0, 1])),
];
const fromLms: readonly [Triple, Triple, Triple] = [
  mul3(XYZ_TO_RGB_D65, mul3(BRADFORD_INVERSE, [1, 0, 0])),
  mul3(XYZ_TO_RGB_D65, mul3(BRADFORD_INVERSE, [0, 1, 0])),
  mul3(XYZ_TO_RGB_D65, mul3(BRADFORD_INVERSE, [0, 0, 1])),
];

function xyToXyz(x: number, y: number, out: Triple): void {
  const safeY = Math.max(y, 1e-10);
  out[0] = x / safeY;
  out[1] = 1;
  out[2] = (1 - x - y) / safeY;
}

function uvToXy(u: number, v: number, out: Pair): void {
  const denom = 2 * u - 8 * v + 4;
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-10) {
    out[0] = D65_WHITE_XY[0];
    out[1] = D65_WHITE_XY[1];
    return;
  }
  out[0] = (3 * u) / denom;
  out[1] = (2 * v) / denom;
}

function planckianLocusChromaticity(temp: number, out: Pair): void {
  const t2 = temp * temp;
  const u =
    (0.860117757 + 1.54118254e-4 * temp + 1.28641212e-7 * t2) /
    (1 + 8.42420235e-4 * temp + 7.08145163e-7 * t2);
  const v =
    (0.317398726 + 4.22806245e-5 * temp + 4.20481691e-8 * t2) /
    (1 - 2.89741816e-5 * temp + 1.61456053e-7 * t2);
  uvToXy(u, v, out);
}

function daylightIlluminantChromaticity(temp: number, out: Pair): void {
  // Revision of Planck's law aligns 6500 K with D65.
  const correctedTemp = temp * (1.4388 / 1.438);
  const invTemp = 1 / correctedTemp;
  const x =
    correctedTemp <= 7000
      ? 0.244063 + (0.09911e3 + (2.9678e6 - 4.607e9 * invTemp) * invTemp) * invTemp
      : 0.23704 + (0.24748e3 + (1.9018e6 - 2.0064e9 * invTemp) * invTemp) * invTemp;
  const y = -3 * x * x + 2.87 * x - 0.275;
  out[0] = x;
  out[1] = y;
}

function planckianIsothermalChromaticity(temp: number, tint: number, out: Pair): void {
  const t2 = temp * temp;
  let u =
    (0.860117757 + 1.54118254e-4 * temp + 1.28641212e-7 * t2) /
    (1 + 8.42420235e-4 * temp + 7.08145163e-7 * t2);
  let v =
    (0.317398726 + 4.22806245e-5 * temp + 4.20481691e-8 * t2) /
    (1 - 2.89741816e-5 * temp + 1.61456053e-7 * t2);
  const uDenom = 1.41213984e6 + 1189.62 * temp + t2;
  const vDenom = 6.19363586e6 - 179.456 * temp + t2;
  const ud = (-1.13758118e9 - 1.91615621e6 * temp - 1.53177 * t2) / (uDenom * uDenom);
  const vd = (1.97471536e9 - 705674 * temp - 308.607 * t2) / (vDenom * vDenom);
  const len = Math.hypot(ud, vd);
  if (Number.isFinite(len) && len > 0) {
    const uvdX = ud / len;
    const uvdY = vd / len;
    // Shift along the isothermal normal; meaningful correlated range is +/-0.05.
    u += uvdY * tint * 0.05;
    v += -uvdX * tint * 0.05;
  }
  uvToXy(u, v, out);
}

const dstWhiteXyz: Triple = [0, 0, 0];
xyToXyz(D65_WHITE_XY[0], D65_WHITE_XY[1], dstWhiteXyz);
const dstConeResp = mul3(BRADFORD, dstWhiteXyz);
const srcWhiteScratch: Triple = [0, 0, 0];
const srcDaylightScratch: Pair = [0, 0];
const srcPlanckianScratch: Pair = [0, 0];
const srcIsoScratch: Pair = [0, 0];
const scaleScratch: Triple = [1, 1, 1];

function writeIdentityRows(out: Float32Array, offset: number): void {
  out[offset] = 1;
  out[offset + 1] = 0;
  out[offset + 2] = 0;
  out[offset + 4] = 0;
  out[offset + 5] = 1;
  out[offset + 6] = 0;
  out[offset + 8] = 0;
  out[offset + 9] = 0;
  out[offset + 10] = 1;
}

/**
 * Write 3 padded `vec4<f32>` D65 white-balance matrix rows into `out[offset..offset+11]`.
 * Uses CIE Daylight Locus at/above 4000 K, Planckian locus below 4000 K, and a 0.05*tint
 * isothermal normal offset around neutral 6500 K / 0 tint.
 */
function resolveWhiteBalanceChromaticity(
  safeTemp: number,
  safeTint: number,
): readonly [number, number] | undefined {
  daylightIlluminantChromaticity(safeTemp, srcDaylightScratch);
  planckianLocusChromaticity(safeTemp, srcPlanckianScratch);
  let srcX = safeTemp < 4000 ? srcPlanckianScratch[0] : srcDaylightScratch[0];
  let srcY = safeTemp < 4000 ? srcPlanckianScratch[1] : srcDaylightScratch[1];
  if (Math.abs(safeTint) > WHITE_BALANCE_EPSILON) {
    planckianIsothermalChromaticity(safeTemp, safeTint, srcIsoScratch);
    srcX += srcIsoScratch[0] - srcPlanckianScratch[0];
    srcY += srcIsoScratch[1] - srcPlanckianScratch[1];
  }
  return Number.isFinite(srcX) && Number.isFinite(srcY) && srcY > 1e-6 ? [srcX, srcY] : undefined;
}

export function writeWhiteBalanceRows(
  out: Float32Array,
  offset: number,
  temperature: number,
  tint: number,
): void {
  out[offset + 3] = 0;
  out[offset + 7] = 0;
  out[offset + 11] = 0;
  const safeTemp = Number.isFinite(temperature)
    ? Math.min(40000, Math.max(1000, temperature))
    : DEFAULT_WHITE_TEMPERATURE;
  const safeTint = Number.isFinite(tint) ? Math.min(1, Math.max(-1, tint)) : 0;
  if (
    Math.abs(safeTemp - DEFAULT_WHITE_TEMPERATURE) <= WHITE_BALANCE_EPSILON &&
    Math.abs(safeTint) <= WHITE_BALANCE_EPSILON
  ) {
    writeIdentityRows(out, offset);
    return;
  }
  const chromaticity = resolveWhiteBalanceChromaticity(safeTemp, safeTint);
  if (chromaticity === undefined) {
    writeIdentityRows(out, offset);
    return;
  }
  xyToXyz(chromaticity[0], chromaticity[1], srcWhiteScratch);
  for (let i = 0; i < 3; i++) {
    const b = BRADFORD[i] as Rgb;
    const srcCone =
      b[0] * srcWhiteScratch[0] + b[1] * srcWhiteScratch[1] + b[2] * srcWhiteScratch[2];
    if (!Number.isFinite(srcCone) || Math.abs(srcCone) < 1e-10) {
      writeIdentityRows(out, offset);
      return;
    }
    scaleScratch[i] = (dstConeResp[i] ?? 1) / srcCone;
  }
  for (let r = 0; r < 3; r++) {
    const f0 = fromLms[0][r] ?? 0;
    const f1 = fromLms[1][r] ?? 0;
    const f2 = fromLms[2][r] ?? 0;
    for (let c = 0; c < 3; c++) {
      const col = toLms[c] as Triple;
      const value =
        f0 * scaleScratch[0] * col[0] +
        f1 * scaleScratch[1] * col[1] +
        f2 * scaleScratch[2] * col[2];
      out[offset + r * 4 + c] = Number.isFinite(value) ? value : Number(r === c);
    }
  }
}

function resolvePositiveWhitePoint(whitePoint: number | undefined, fallback = 4.0): number {
  return whitePoint !== undefined && Number.isFinite(whitePoint) && whitePoint > 0
    ? whitePoint
    : fallback;
}

// === Authoritative standard-output-v2 routing layout (9f09ae2490~1:standard-output/layout.ts) ===

export interface StandardOutputV2RouteInput {
  /** Fixed scene extent before an independent spatial upscale. */
  readonly spatialUpscale?: boolean;
  readonly hasLdrReadback?: boolean | undefined;
  readonly barrelDistortion?: boolean | undefined;
  readonly fxaa?: boolean | undefined;
  readonly hasBloom?: boolean | undefined;
  readonly hasLensFlare?: boolean | undefined;
  readonly hasColorLut?: boolean | undefined;
  readonly outputDither?: boolean | undefined;
  readonly surfaceFormat?: GPUTextureFormat | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly postProcessing?: boolean | undefined;
}

export type StandardOutputV2RouteCase =
  | 'direct-grade'
  | 'grade-spatial'
  | 'grade-final-fxaa'
  | 'linear-ldr-seam';

export interface StandardOutputV2RoutePlan {
  readonly caseKind: StandardOutputV2RouteCase;
  readonly needsLinearLdrSeam: boolean;
  readonly usesFxaa: boolean;
  readonly compactFxaaIntermediate: boolean;
  readonly linearGrade: boolean;
  readonly finishInGrade: boolean;
  readonly ditherPolicy: 0 | 1 | 2;
  readonly gradeEntryPoint: StandardOutputV2EntryPoint;
  readonly gradeTargetKind: 'surface' | 'scene-encoded' | 'fxaa-intermediate' | 'linear-ldr-seam';
  readonly linearSeamFormat: GPUTextureFormat | undefined;
  readonly fxaaIntermediateFormat: GPUTextureFormat | undefined;
  readonly encodePassName: 'standard-encode' | undefined;
  readonly encodeEntryPoint: 'fs_encode' | undefined;
  readonly encodeTargetKind: 'surface' | 'fxaa-intermediate' | undefined;
  readonly finalPassName: 'standard-final' | undefined;
  readonly finalEntryPoint: 'fs_final_fxaa' | 'fs_spatial_finish' | undefined;
  readonly passNames: readonly string[];
}

export function isUnorm8DisplayFormat(format: GPUTextureFormat | undefined): boolean {
  return format === 'rgba8unorm' || format === 'bgra8unorm';
}

/** Consumers that require a separately addressable linear-LDR image after `standard-grade`. */
export function needsStandardOutputLinearLdrSeam(
  input: Pick<StandardOutputV2RouteInput, 'hasLdrReadback' | 'barrelDistortion' | 'postProcessing'>,
): boolean {
  const post = input.postProcessing !== false;
  return input.hasLdrReadback === true || (post && input.barrelDistortion === true);
}

/** Geometric distortion changes overlay order only across a physical linear-LDR seam boundary. */
export function nativeGradeOverlaysLinearImage(
  input: Pick<StandardOutputV2RouteInput, 'hasLdrReadback' | 'barrelDistortion' | 'postProcessing'>,
): boolean {
  return (
    input.postProcessing !== false &&
    input.barrelDistortion === true &&
    needsStandardOutputLinearLdrSeam(input)
  );
}

function resolveV2DitherPolicy(
  outputDither: boolean,
  compactEncodedIntermediate: boolean,
): 0 | 1 | 2 {
  if (!outputDither) return STANDARD_OUTPUT_V2_DITHER_POLICY.off;
  return compactEncodedIntermediate
    ? STANDARD_OUTPUT_V2_DITHER_POLICY.atEncoding
    : STANDARD_OUTPUT_V2_DITHER_POLICY.atFinish;
}

function resolveV2FxaaFormat(
  usesFxaa: boolean,
  compactFxaaIntermediate: boolean,
  rgba16f: boolean,
): GPUTextureFormat | undefined {
  if (!usesFxaa) return undefined;
  if (compactFxaaIntermediate || !rgba16f) return 'rgba8unorm';
  return 'rgba16float';
}

function buildLinearSeamRoutePlan(
  usesFxaa: boolean,
  compactFxaaIntermediate: boolean,
  rgba16f: boolean,
  ditherPolicy: 0 | 1 | 2,
  gradeEntryPoint: StandardOutputV2EntryPoint,
  fxaaIntermediateFormat: GPUTextureFormat | undefined,
): StandardOutputV2RoutePlan {
  return {
    caseKind: 'linear-ldr-seam',
    needsLinearLdrSeam: true,
    usesFxaa,
    compactFxaaIntermediate,
    linearGrade: true,
    finishInGrade: !usesFxaa,
    ditherPolicy,
    gradeEntryPoint,
    gradeTargetKind: 'linear-ldr-seam',
    linearSeamFormat: rgba16f ? 'rgba16float' : 'rgba8unorm',
    fxaaIntermediateFormat,
    encodePassName: 'standard-encode',
    encodeEntryPoint: 'fs_encode',
    encodeTargetKind: usesFxaa ? 'fxaa-intermediate' : 'surface',
    finalPassName: usesFxaa ? 'standard-final' : undefined,
    finalEntryPoint: usesFxaa ? 'fs_final_fxaa' : undefined,
    passNames: usesFxaa
      ? ['standard-grade', 'standard-encode', 'standard-final']
      : ['standard-grade', 'standard-encode'],
  };
}

function canFinishSpatially(input: StandardOutputV2RouteInput, unorm: boolean): boolean {
  return (
    input.postProcessing !== false &&
    input.spatialUpscale === true &&
    input.hasLensFlare !== true &&
    (input.fxaa === true || unorm)
  );
}

/**
 * Resolves the exact `standard-output-v2` pass topology:
 * - `direct-grade`: 1 pass (`standard-grade`) directly to output surface.
 * - An encoded scene target can feed spatial upscaling with or without FXAA.
 * - Native-size FXAA combines filtering and finishing in the final pass.
 * - `linear-ldr-seam`: `standard-grade` -> linear-LDR seam -> `standard-encode` (+ optional `standard-final`).
 */
export function planStandardOutputV2Route(
  input: StandardOutputV2RouteInput,
): StandardOutputV2RoutePlan {
  const post = input.postProcessing !== false;
  const needsLinearLdrSeam = needsStandardOutputLinearLdrSeam(input);
  const usesFxaa = post && input.fxaa === true;
  const rgba16f = input.rgba16floatRenderable !== false;
  const unorm = isUnorm8DisplayFormat(input.surfaceFormat);
  const spatial = !needsLinearLdrSeam && canFinishSpatially(input, unorm);
  const compactFxaaIntermediate = usesFxaa && unorm;
  const ditherPolicy = resolveV2DitherPolicy(
    input.outputDither !== false,
    unorm && (usesFxaa || spatial),
  );
  const gradeEntryPoint = selectStandardOutputV2EntryPoint({
    kind: 'grade',
    bloom: post && (input.hasBloom === true || input.hasLensFlare === true),
    lut: post && input.hasColorLut === true,
  });
  const fxaaIntermediateFormat = resolveV2FxaaFormat(usesFxaa, compactFxaaIntermediate, rgba16f);

  if (needsLinearLdrSeam) {
    return buildLinearSeamRoutePlan(
      usesFxaa,
      compactFxaaIntermediate,
      rgba16f,
      ditherPolicy,
      gradeEntryPoint,
      fxaaIntermediateFormat,
    );
  }
  if (!usesFxaa && !spatial) {
    return {
      caseKind: 'direct-grade',
      needsLinearLdrSeam: false,
      usesFxaa: false,
      compactFxaaIntermediate: false,
      linearGrade: false,
      finishInGrade: true,
      ditherPolicy,
      gradeEntryPoint,
      gradeTargetKind: 'surface',
      linearSeamFormat: undefined,
      fxaaIntermediateFormat: undefined,
      encodePassName: undefined,
      encodeEntryPoint: undefined,
      encodeTargetKind: undefined,
      finalPassName: undefined,
      finalEntryPoint: undefined,
      passNames: ['standard-grade'],
    };
  }
  return {
    caseKind: usesFxaa ? 'grade-final-fxaa' : 'grade-spatial',
    needsLinearLdrSeam: false,
    usesFxaa,
    compactFxaaIntermediate,
    linearGrade: false,
    finishInGrade: false,
    ditherPolicy,
    gradeEntryPoint,
    gradeTargetKind: usesFxaa ? 'fxaa-intermediate' : 'scene-encoded',
    linearSeamFormat: undefined,
    fxaaIntermediateFormat,
    encodePassName: undefined,
    encodeEntryPoint: undefined,
    encodeTargetKind: undefined,
    finalPassName: 'standard-final',
    finalEntryPoint: spatial ? 'fs_spatial_finish' : 'fs_final_fxaa',
    passNames:
      spatial && usesFxaa
        ? ['standard-grade', 'standard-scene-fxaa', 'standard-final']
        : ['standard-grade', 'standard-final'],
  };
}

// === 160-byte StandardOutputV2Params packing (STANDARD_OUTPUT_V2_PARAMS_LAYOUT) ===

export interface StandardOutputV2ParamsPolicy {
  /** `0` disabled, `1` pre-scaled glare (lens flare), or `'camera'` to read `camera.bloom.intensity`. */
  readonly bloomIntensity: 0 | 1 | 'camera';
  readonly tonemapCode: number;
  /** Reciprocal of View.PreExposure (`1 / PreExposure`) applied in `gradeScene` so `PreExposure` cancels algebraically. */
  readonly oneOverPreExposure?: number | undefined;
  readonly outputGamut?: 0 | 1 | 'srgb' | 'display-p3' | undefined;
  readonly linearGrade?: boolean | undefined;
  readonly ditherPolicy?: 0 | 1 | 2 | undefined;
  readonly finishInGrade?: boolean | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly lutStrength?: number | undefined;
  readonly sharpen?: number | undefined;
  readonly sampleTimeSeconds?: number | undefined;
}

export interface StandardOutputV2ParamsScratch {
  readonly bytes: Uint8Array;
  readonly f32: Float32Array;
  readonly u32: Uint32Array;
}

/** Create one pre-allocated 160-byte scratch bank for zero-allocation per-frame V2 packing. */
export function createStandardOutputV2ParamsBuffer(): StandardOutputV2ParamsScratch {
  const bytes = new Uint8Array(STANDARD_OUTPUT_V2_PARAMS_FLOATS * 4);
  return {
    bytes,
    f32: new Float32Array(bytes.buffer, bytes.byteOffset, STANDARD_OUTPUT_V2_PARAMS_FLOATS),
    u32: new Uint32Array(bytes.buffer, bytes.byteOffset, STANDARD_OUTPUT_V2_PARAMS_FLOATS),
  };
}

function resolveV2OutputGamut(
  policyGamut: StandardOutputV2ParamsPolicy['outputGamut'],
  cameraColorSpace: KernelStandardCameraInput['outputColorSpace'],
): 0 | 1 {
  if (policyGamut === 1 || policyGamut === 'display-p3') return STANDARD_OUTPUT_V2_GAMUT.displayP3;
  if (policyGamut === 0 || policyGamut === 'srgb') return STANDARD_OUTPUT_V2_GAMUT.srgb;
  return cameraColorSpace === 'display-p3'
    ? STANDARD_OUTPUT_V2_GAMUT.displayP3
    : STANDARD_OUTPUT_V2_GAMUT.srgb;
}

function resolveV2BloomIntensity(
  camera: KernelStandardCameraInput,
  bloomIntensity: StandardOutputV2ParamsPolicy['bloomIntensity'],
): number {
  if (bloomIntensity !== 'camera') return bloomIntensity;
  return camera.bloom?.enabled === true ? (camera.bloom.intensity ?? 0) : 0;
}

function writeV2BloomAndReserved(
  outF32: Float32Array,
  camera: KernelStandardCameraInput,
  policy: StandardOutputV2ParamsPolicy,
): void {
  // [80..95] bloom: intensity, radius, pass-stamped quantization step, premultipliedAlpha
  outF32[20] = resolveV2BloomIntensity(camera, policy.bloomIntensity);
  outF32[21] = camera.bloom?.radius ?? 0.4;
  outF32[22] = 0;
  outF32[23] = policy.premultipliedAlpha === true ? 1.0 : 0.0;

  // [96..127] Lens attenuation. A zero intensity keeps the plain sRGB route eligible.
  const lens = camera.postProcessing === false ? undefined : camera.lensEffects;
  outF32[24] = lens?.vignetteIntensity ?? 0;
  outF32[25] = lens?.vignetteRadius ?? 0.5;
  outF32[26] = lens?.vignetteSoftness ?? 0.5;
  outF32[27] = lens?.vignetteCosineFourth ? 1 : 0;
  outF32[28] = lens?.vignetteColor[0] ?? 0;
  outF32[29] = lens?.vignetteColor[1] ?? 0;
  outF32[30] = lens?.vignetteColor[2] ?? 0;
  const gamma = camera.outputGamma ?? 0;
  outF32[31] =
    camera.postProcessing !== false && gamma > 0 && Number.isFinite(gamma) ? Math.max(1, gamma) : 0;
}

function writeV2FinishAndPolicy(
  outF32: Float32Array,
  outU32: Uint32Array,
  camera: KernelStandardCameraInput,
  policy: StandardOutputV2ParamsPolicy,
): void {
  const fx = camera.outputEffects;
  // [128..143] finish: reserved (0), reserved (1), sharpen, sampleTimeSeconds
  outF32[32] = 0;
  outF32[33] = 1.0;
  outF32[34] = policy.sharpen ?? 0;
  outF32[35] = policy.sampleTimeSeconds ?? fx?.elapsedSeconds ?? 0;

  // [144..159] policy: outputGamut, linearGrade, ditherPolicy, finishInGrade
  outU32[36] = resolveV2OutputGamut(policy.outputGamut, camera.outputColorSpace);
  outU32[37] = policy.linearGrade === true ? 1 : 0;
  outU32[38] = policy.ditherPolicy ?? STANDARD_OUTPUT_V2_DITHER_POLICY.atFinish;
  outU32[39] = policy.finishInGrade === true ? 1 : 0;
}

/**
 * Zero-allocation 160-byte `StandardOutputV2Params` packer matching `standard-output-v2.wgsl`
 * and `STANDARD_OUTPUT_V2_PARAMS_LAYOUT` verbatim.
 */
export function packStandardOutputV2Params(
  outF32: Float32Array,
  outU32: Uint32Array,
  camera: KernelStandardCameraInput,
  policy: StandardOutputV2ParamsPolicy,
): void {
  const fx = camera.outputEffects;

  // [0..15] exposureTone: oneOverPreExposure (1.0 when un-pre-exposed), manual exposure, white point, tone mode
  outF32[0] =
    policy.oneOverPreExposure !== undefined &&
    Number.isFinite(policy.oneOverPreExposure) &&
    policy.oneOverPreExposure > 0
      ? policy.oneOverPreExposure
      : 1.0;
  outF32[1] = camera.exposure ?? 1.0;
  outF32[2] = resolvePositiveWhitePoint(camera.whitePoint, 4.0);
  outF32[3] = policy.tonemapCode;

  // [16..63] whiteBalanceR/G/B (D65 chromatic adaptation rows, w = 0)
  writeWhiteBalanceRows(outF32, 4, fx?.temperature ?? DEFAULT_WHITE_TEMPERATURE, fx?.tint ?? 0);
  outF32[7] = 0;
  outF32[11] = 0;
  outF32[15] = 0;

  // [64..79] fringeLut: reserved neutral slots (0, 0, 0) + lutStrength
  outF32[16] = 0;
  outF32[17] = 0;
  outF32[18] = 0;
  outF32[19] = policy.lutStrength ?? fx?.colorLutStrength ?? 0;

  writeV2BloomAndReserved(outF32, camera, policy);
  writeV2FinishAndPolicy(outF32, outU32, camera, policy);
}

// === DirectOutput Uniform Packing & CPU Reference Encoding (9f09ae2490~1:direct-output.ts) ===

export interface DirectOutputUniformInput {
  readonly enabled: boolean;
  readonly tonemapCode: number;
  readonly encodeSrgb: boolean;
  readonly whitePoint?: number | undefined;
  readonly outputColorSpace?: 'srgb' | 'display-p3' | undefined;
  readonly outputDither?: boolean | undefined;
  readonly premultipliedAlpha?: boolean | undefined;
  readonly honorMaterialToneMapped?: boolean | undefined;
}

export interface DirectOutputViewControl {
  readonly tonemapMode: number;
  readonly exposure: number;
  readonly whitePoint: number;
  readonly outputGamut: 0 | 1;
}

const TONEMAP_MODE_BY_NAME: Readonly<Record<KernelTonemapMode, number>> = {
  filmic: TONEMAP_SHADER_MODE.filmic,
  none: TONEMAP_SHADER_MODE.none,
  reinhard: TONEMAP_SHADER_MODE.reinhard,
  'reinhard-extended': TONEMAP_SHADER_MODE.reinhardExtended,
  linear: TONEMAP_SHADER_MODE.linear,
  cineon: TONEMAP_SHADER_MODE.cineon,
  aces: TONEMAP_SHADER_MODE.acesFilmic,
  agx: TONEMAP_SHADER_MODE.agx,
  neutral: TONEMAP_SHADER_MODE.neutral,
};

/** Shared curve selector for Standard grading and direct output. */
export function tonemapModeToCode(mode: KernelTonemapMode | 'aces-filmic' | undefined): number {
  if (mode === 'aces-filmic') return TONEMAP_SHADER_MODE.acesFilmic;
  // Omission inherits the native Filmic curve. Render targets and compatibility
  // cameras pass an explicit mode, including 'none' for untonemapped output.
  if (mode === undefined) return TONEMAP_SHADER_MODE.filmic;
  return TONEMAP_MODE_BY_NAME[mode] ?? TONEMAP_SHADER_MODE.none;
}

/** Build the DirectOutput view control from camera settings and negotiated output gamut. */
export function directOutputViewControl(
  camera: {
    readonly tonemap?: KernelTonemapMode | 'aces-filmic' | undefined;
    readonly exposure?: number | undefined;
    readonly whitePoint?: number | undefined;
  },
  effectiveColorSpace: 'srgb' | 'display-p3' | undefined,
): DirectOutputViewControl {
  return {
    tonemapMode: tonemapModeToCode(camera.tonemap),
    exposure: camera.exposure ?? 1.0,
    whitePoint: resolvePositiveWhitePoint(camera.whitePoint, 4.0),
    outputGamut: effectiveColorSpace === 'display-p3' ? 1 : 0,
  };
}

/** Pack direct-output control flags matching `9f09ae2490~1:pipeline/direct-output.ts`. */
export function packDirectOutputFlags(control: DirectOutputViewControl): number {
  return (control.tonemapMode & 15) | 16 | ((control.outputGamut & 1) << 5);
}

/**
 * Zero-allocation 16-byte `DirectOutputUniform` packer (`vec4<f32>` drop-in for
 * `direct_output_params`):
 * - `x`: `enabled ? (tonemapCode + 1) : 0`
 * - `y`: `encodeSrgb ? 1 : 0`
 * - `z`: real `whitePoint` (never hardcoded `4.0` when caller supplies a valid value)
 * - `w`: bitmask (`1=Display-P3`, `2=outputDither`, `4=premultipliedAlpha`)
 */
export function packDirectOutputUniform(
  out: Float32Array,
  offset: number,
  input: DirectOutputUniformInput,
): void {
  if (!input.enabled) {
    out[offset] = 0;
    out[offset + 1] = 0;
    out[offset + 2] = resolvePositiveWhitePoint(input.whitePoint, 4.0);
    out[offset + 3] = 0;
    return;
  }
  const flags =
    (input.outputColorSpace === 'display-p3' ? DIRECT_OUTPUT_FLAG_DISPLAY_P3 : 0) |
    (input.outputDither === true ? DIRECT_OUTPUT_FLAG_DITHER : 0) |
    (input.premultipliedAlpha === true ? DIRECT_OUTPUT_FLAG_PREMULTIPLIED_ALPHA : 0) |
    (input.honorMaterialToneMapped === true ? DIRECT_OUTPUT_FLAG_HONOR_MATERIAL_TONE_MAPPED : 0);
  out[offset] = (input.tonemapCode | 0) + 1;
  out[offset + 1] = input.encodeSrgb ? 1 : 0;
  out[offset + 2] = resolvePositiveWhitePoint(input.whitePoint, 4.0);
  out[offset + 3] = flags;
}

export function unpackDirectOutputFlags(flags: number): {
  readonly outputGamut: 0 | 1;
  readonly outputDither: boolean;
  readonly premultipliedAlpha: boolean;
} {
  const bits = Math.round(flags) | 0;
  return {
    outputGamut: (bits & DIRECT_OUTPUT_FLAG_DISPLAY_P3) !== 0 ? 1 : 0,
    outputDither: (bits & DIRECT_OUTPUT_FLAG_DITHER) !== 0,
    premultipliedAlpha: (bits & DIRECT_OUTPUT_FLAG_PREMULTIPLIED_ALPHA) !== 0,
  };
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const clampRgb01 = (r: number, g: number, b: number): Rgb => [clamp01(r), clamp01(g), clamp01(b)];
const dot3 = (a0: number, a1: number, a2: number, c: Rgb): number =>
  a0 * c[0] + a1 * c[1] + a2 * c[2];
const mixScalar = (a: number, b: number, t: number): number => a + (b - a) * t;
const smoothstepScalar = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

function toOutputGamutCpu(c: Rgb, gamut: 0 | 1): Rgb {
  if (gamut !== 1) return c;
  return [
    0.822461963 * c[0] + 0.177538037 * c[1],
    0.0331941992 * c[0] + 0.966805816 * c[1],
    0.0170826316 * c[0] + 0.0723974407 * c[1] + 0.910519958 * c[2],
  ];
}

function clampToOutputGamutCpu(c: Rgb, gamut: 0 | 1): Rgb {
  if (gamut !== 1) return clampRgb01(c[0], c[1], c[2]);
  const p3 = toOutputGamutCpu(c, 1);
  const clamped = clampRgb01(p3[0], p3[1], p3[2]);
  return [
    1.22494018 * clamped[0] - 0.224940181 * clamped[1],
    -0.0420569554 * clamped[0] + 1.04205692 * clamped[1],
    -0.0196375549 * clamped[0] - 0.0786360428 * clamped[1] + 1.09827363 * clamped[2],
  ];
}

function linearToSrgbChannelCpu(value: number): number {
  const safe = value > 0 ? value : 0;
  return safe <= 0.0031308 ? safe * 12.92 : safe ** 0.41666 * 1.055 - 0.055;
}

function tonemapReinhardExtendedCpu(c: Rgb, whitePoint: number): Rgb {
  const luma = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const lwSq = whitePoint * whitePoint;
  const lumaPrime = (luma * (1 + luma / lwSq)) / (1 + luma);
  const scale = lumaPrime / Math.max(luma, 1e-5);
  return [c[0] * scale, c[1] * scale, c[2] * scale];
}

function tonemapCineonCpu(c: Rgb): Rgb {
  const map = (v: number): number => {
    const x = Math.max(v - 0.004, 0);
    return ((x * (6.2 * x + 0.5)) / (x * (6.2 * x + 1.7) + 0.06)) ** 2.2;
  };
  return [map(c[0]), map(c[1]), map(c[2])];
}

function tonemapAcesFilmicCpu(c: Rgb): Rgb {
  const s: Rgb = [c[0] / 0.6, c[1] / 0.6, c[2] / 0.6];
  const inp: Rgb = [
    dot3(0.59719, 0.35458, 0.04823, s),
    dot3(0.076, 0.90834, 0.01566, s),
    dot3(0.0284, 0.13383, 0.83777, s),
  ];
  const curve = (x: number) =>
    (x * (x + 0.0245786) - 0.000090537) / (x * (0.983729 * x + 0.432951) + 0.238081);
  const m: Rgb = [curve(inp[0]), curve(inp[1]), curve(inp[2])];
  return clampRgb01(
    dot3(1.60475, -0.53108, -0.07367, m),
    dot3(-0.10208, 1.10813, -0.00605, m),
    dot3(-0.00327, -0.07276, 1.07602, m),
  );
}

function tonemapAgxCpu(c: Rgb): Rgb {
  const r2020: Rgb = [
    dot3(0.6274, 0.3293, 0.0433, c),
    dot3(0.0691, 0.9195, 0.0113, c),
    dot3(0.0164, 0.088, 0.8956, c),
  ];
  const inset: Rgb = [
    dot3(0.856627153, 0.095121241, 0.048251606, r2020),
    dot3(0.137318973, 0.761241991, 0.101439036, r2020),
    dot3(0.111898213, 0.076799419, 0.811302368, r2020),
  ];
  const poly = (v: number): number => {
    const x = clamp01((Math.log2(Math.max(v, 1e-10)) + 12.47393) / (4.026069 + 12.47393));
    const x2 = x * x;
    const x4 = x2 * x2;
    return (
      15.5 * x4 * x2 -
      40.14 * x4 * x +
      31.96 * x4 -
      6.868 * x2 * x +
      0.4298 * x2 +
      0.1191 * x -
      0.00232
    );
  };
  const k: Rgb = [poly(inset[0]), poly(inset[1]), poly(inset[2])];
  const outset: Rgb = [
    Math.max(dot3(1.127100582, -0.110606643, -0.016493939, k), 0) ** 2.2,
    Math.max(dot3(-0.141329763, 1.157823702, -0.016493939, k), 0) ** 2.2,
    Math.max(dot3(-0.141329763, -0.110606643, 1.251936407, k), 0) ** 2.2,
  ];
  return clampRgb01(
    dot3(1.6605, -0.5876, -0.0728, outset),
    dot3(-0.1246, 1.1329, -0.0083, outset),
    dot3(-0.0182, -0.1006, 1.1187, outset),
  );
}

function tonemapNeutralCpu(c: Rgb): Rgb {
  const startCompression = 0.76;
  const x = Math.min(c[0], c[1], c[2]);
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  let r = c[0] - offset;
  let g = c[1] - offset;
  let b = c[2] - offset;
  const peak = Math.max(r, g, b);
  if (peak < startCompression) return [r, g, b];
  const d = 1 - startCompression;
  const newPeak = 1 - (d * d) / (peak + d - startCompression);
  const scale = newPeak / peak;
  r *= scale;
  g *= scale;
  b *= scale;
  const blend = 1 - 1 / (0.15 * (peak - newPeak) + 1);
  return [mixScalar(r, newPeak, blend), mixScalar(g, newPeak, blend), mixScalar(b, newPeak, blend)];
}

function filmCurveCpu(v: number): number {
  const toeScale = 0.45;
  const shoulderScale = 0.78;
  const bt = 0.18 / toeScale - 1;
  const toeMatch =
    Math.log2(0.18) * (Math.LN2 / Math.LN10) -
    0.5 * Math.log((1 + bt) / (1 - bt)) * (toeScale / 0.88);
  const straightMatch = 0.45 / 0.88 - toeMatch;
  const shoulderMatch = 0.26 / 0.88 - straightMatch;
  const logC = Math.log2(Math.max(v, 1e-10)) * (Math.LN2 / Math.LN10);
  const straightC = 0.88 * (logC + straightMatch);
  const toeC =
    logC < toeMatch
      ? (2 * toeScale) / (1 + Math.exp(((-2 * 0.88) / toeScale) * (logC - toeMatch)))
      : straightC;
  const shoulderC =
    logC > shoulderMatch
      ? 1.04 -
        (2 * shoulderScale) / (1 + Math.exp(((2 * 0.88) / shoulderScale) * (logC - shoulderMatch)))
      : straightC;
  let t = clamp01((logC - toeMatch) / (shoulderMatch - toeMatch));
  if (shoulderMatch < toeMatch) t = 1 - t;
  t = (3 - 2 * t) * t * t;
  return mixScalar(toeC, shoulderC, t);
}

function tonemapFilmicCpu(c: Rgb): Rgb {
  const ap1Raw: Rgb = [
    dot3(0.6130974024, 0.3395231461, 0.0473794514, c),
    dot3(0.0701937225, 0.9163538791, 0.0134523986, c),
    dot3(0.0206155929, 0.1095697729, 0.8698146341, c),
  ];
  const luma = dot3(0.2722287168, 0.6740817658, 0.0536895174, ap1Raw);
  const cr = luma > 0 ? ap1Raw[0] / luma - 1 : 0;
  const cg = luma > 0 ? ap1Raw[1] / luma - 1 : 0;
  const cb = luma > 0 ? ap1Raw[2] / luma - 1 : 0;
  const amount = (1 - 2 ** (-4 * (cr * cr + cg * cg + cb * cb))) * (1 - 2 ** (-4 * luma * luma));
  const expAp1: Rgb = [
    mixScalar(ap1Raw[0], dot3(1.3704124, -0.3292921877, -0.0636831194, ap1Raw), amount),
    mixScalar(ap1Raw[1], dot3(-0.0834334917, 1.097092748, -0.0108613795, ap1Raw), amount),
    mixScalar(ap1Raw[2], dot3(-0.0257933209, -0.0986257988, 1.2036949526, ap1Raw), amount),
  ];
  const ap1: Rgb = [
    mixScalar(expAp1[0], dot3(0.9386393778, 0, 0.0613606221, expAp1), 0.6),
    mixScalar(expAp1[1], dot3(0, 0.830794133, 0.1692058671, expAp1), 0.6),
    expAp1[2],
  ];
  const ap0: Triple = [
    dot3(0.6954522414, 0.1406786965, 0.1638690622, ap1),
    dot3(0.0447945634, 0.8596711185, 0.0955343182, ap1),
    dot3(-0.0055258826, 0.0040252103, 1.0015006723, ap1),
  ];
  const lo = Math.min(ap0[0], ap0[1], ap0[2]);
  const hi = Math.max(ap0[0], ap0[1], ap0[2]);
  const sat = (Math.max(hi, 1e-10) - Math.max(lo, 1e-10)) / Math.max(hi, 1e-2);
  const sx = (sat - 0.4) / 0.2;
  const st = Math.max(1 - Math.abs(0.5 * sx), 0);
  const shaper = 0.5 * (1 + Math.sign(sx) * (1 - st * st));
  const yc =
    (ap0[0] +
      ap0[1] +
      ap0[2] +
      1.75 *
        Math.sqrt(
          Math.max(
            ap0[2] * (ap0[2] - ap0[1]) + ap0[1] * (ap0[1] - ap0[0]) + ap0[0] * (ap0[0] - ap0[2]),
            0,
          ),
        )) /
    3;
  const glow =
    yc <= (2 / 3) * 0.08 ? 0.05 * shaper : yc >= 0.16 ? 0 : 0.05 * shaper * (0.08 / yc - 0.5);
  ap0[0] *= 1 + glow;
  ap0[1] *= 1 + glow;
  ap0[2] *= 1 + glow;
  let hue =
    ap0[0] === ap0[1] && ap0[1] === ap0[2]
      ? 0
      : (Math.atan2(Math.sqrt(3) * (ap0[1] - ap0[2]), 2 * ap0[0] - ap0[1] - ap0[2]) * 180) /
        Math.PI;
  if (hue < 0) hue += 360;
  if (hue > 180) hue -= 360;
  const hw = smoothstepScalar(0, 1, 1 - Math.abs((2 * hue) / 135));
  ap0[0] += hw * hw * sat * (0.03 - ap0[0]) * 0.18;
  const wr: Rgb = [
    Math.max(dot3(1.4514393, -0.2365107469, -0.2149285693, ap0), 0),
    Math.max(dot3(-0.0765537734, 1.1762296998, -0.0996759264, ap0), 0),
    Math.max(dot3(0.0083161484, -0.0060324498, 0.9977163014, ap0), 0),
  ];
  const wy = dot3(0.2722287168, 0.6740817658, 0.0536895174, wr);
  const tr: Rgb = [
    filmCurveCpu(mixScalar(wy, wr[0], 0.96)),
    filmCurveCpu(mixScalar(wy, wr[1], 0.96)),
    filmCurveCpu(mixScalar(wy, wr[2], 0.96)),
  ];
  const ty = dot3(0.2722287168, 0.6740817658, 0.0536895174, tr);
  const filmed: Rgb = [
    Math.max(mixScalar(ty, tr[0], 0.93), 0),
    Math.max(mixScalar(ty, tr[1], 0.93), 0),
    Math.max(mixScalar(ty, tr[2], 0.93), 0),
  ];
  const finalAp1: Rgb = [
    mixScalar(filmed[0], dot3(1.0653748755, 0.0000014467, -0.0653710053, filmed), 0.6),
    mixScalar(filmed[1], dot3(-0.0000003456, 1.2036635245, -0.2036677199, filmed), 0.6),
    mixScalar(filmed[2], dot3(0.0000000198, 0.0000000212, 0.9999996001, filmed), 0.6),
  ];
  return clampRgb01(
    dot3(1.705051, -0.6217921205, -0.0832588722, finalAp1),
    dot3(-0.1302564175, 1.1408047365, -0.010548319, finalAp1),
    dot3(-0.0240033568, -0.1289689761, 1.1529723328, finalAp1),
  );
}

function mapToneCpu(sample: Rgb, control: DirectOutputViewControl): Rgb {
  const exposed: Rgb = [
    sample[0] * control.exposure,
    sample[1] * control.exposure,
    sample[2] * control.exposure,
  ];
  switch (control.tonemapMode) {
    case TONEMAP_SHADER_MODE.reinhardExtended:
      return tonemapReinhardExtendedCpu(exposed, Math.max(control.whitePoint, 1e-5));
    case TONEMAP_SHADER_MODE.linear:
      return clampToOutputGamutCpu(exposed, control.outputGamut);
    case TONEMAP_SHADER_MODE.cineon:
      return tonemapCineonCpu(exposed);
    case TONEMAP_SHADER_MODE.acesFilmic:
      return tonemapAcesFilmicCpu(exposed);
    case TONEMAP_SHADER_MODE.agx:
      return tonemapAgxCpu(exposed);
    case TONEMAP_SHADER_MODE.neutral:
      return tonemapNeutralCpu(exposed);
    case TONEMAP_SHADER_MODE.reinhard:
      return clampRgb01(
        exposed[0] / (exposed[0] + 1),
        exposed[1] / (exposed[1] + 1),
        exposed[2] / (exposed[2] + 1),
      );
    case TONEMAP_SHADER_MODE.filmic:
      return tonemapFilmicCpu(exposed);
    default:
      return clampToOutputGamutCpu(sample, control.outputGamut);
  }
}

/**
 * Tone-map and display-encode a linear RGBA color identically to `tone-mapping.wgsl` +
 * `output-encoding.wgsl`, supporting real `whitePoint`, Display-P3, and premultiplied alpha.
 */
export function encodeDirectOutputColor(
  rgba: readonly [number, number, number, number],
  control: DirectOutputViewControl,
  options?: { readonly encodeSrgb?: boolean; readonly premultipliedAlpha?: boolean },
): readonly [number, number, number, number] {
  const mapped = mapToneCpu([rgba[0], rgba[1], rgba[2]], control);
  const gamutRgb = toOutputGamutCpu(mapped, control.outputGamut);
  const encode = options?.encodeSrgb !== false;
  const r = clamp01(encode ? linearToSrgbChannelCpu(gamutRgb[0]) : gamutRgb[0]);
  const g = clamp01(encode ? linearToSrgbChannelCpu(gamutRgb[1]) : gamutRgb[1]);
  const b = clamp01(encode ? linearToSrgbChannelCpu(gamutRgb[2]) : gamutRgb[2]);
  const a = rgba[3];
  return options?.premultipliedAlpha === true ? [r * a, g * a, b * a, a] : [r, g, b, a];
}

export function encodeDirectOutputClearColor(
  color: readonly [number, number, number, number],
  exposure: number,
  tonemapCode: number,
  encodeSrgb: boolean,
  output?: Pick<
    KernelStandardCameraInput,
    'whitePoint' | 'outputColorSpace' | 'premultipliedAlpha'
  >,
): readonly [number, number, number, number] {
  // Match the forward fragment's non-negative input for film curves. Linear and
  // untonemapped samples retain signed working-space channels until gamut conversion.
  const signed =
    tonemapCode === TONEMAP_SHADER_MODE.none || tonemapCode === TONEMAP_SHADER_MODE.linear;
  return encodeDirectOutputColor(
    signed
      ? color
      : [Math.max(0, color[0]), Math.max(0, color[1]), Math.max(0, color[2]), color[3]],
    {
      tonemapMode: tonemapCode,
      exposure: Number.isFinite(exposure) ? exposure : 1,
      whitePoint: resolvePositiveWhitePoint(output?.whitePoint),
      outputGamut: output?.outputColorSpace === 'display-p3' ? 1 : 0,
    },
    { encodeSrgb, premultipliedAlpha: output?.premultipliedAlpha ?? false },
  );
}

// === Shared `post-scene-color-half` Producer Priority Chain (§2.2) ===

export type PostSceneColorHalfSource =
  | 'none'
  | 'temporal-upscaler-half-color'
  | 'ssr-half-color'
  | 'post-scene-color-half';

export interface PostSceneColorHalfResolutionInput {
  readonly outputWidth: number;
  readonly outputHeight: number;
  readonly internalWidth?: number | undefined;
  readonly internalHeight?: number | undefined;
  readonly autoExposureEnabled: boolean;
  readonly autoExposureHalfRes?: boolean | undefined;
  readonly bloomEnabled: boolean;
  readonly lensFlareEnabled: boolean;
  readonly temporalUpscalerActive: boolean;
  readonly temporalUpscalerUsingCompute: boolean;
  readonly taaActive: boolean;
  readonly motionBlurActive: boolean;
  readonly cameraPostEffectsActive: boolean;
  readonly hdrOutputEffectsActive?: boolean | undefined;
  readonly ssrHalfAvailable: boolean;
  readonly ssrHalfWidth?: number | undefined;
  readonly ssrHalfHeight?: number | undefined;
}

export interface PostSceneColorHalfResolution {
  readonly needsPostHalf: boolean;
  readonly hasPreHalfPostMutation: boolean;
  readonly halfWidth: number;
  readonly halfHeight: number;
  readonly source: PostSceneColorHalfSource;
  readonly emitTemporalUpscalerHalfOutput: boolean;
  readonly reuseSsrHalf: boolean;
  readonly emitPostSceneColorHalfPass: boolean;
}

function optionalDimMatches(dim: number | undefined, expected: number): boolean {
  return dim === undefined || Math.trunc(dim) === expected;
}

function canReuseSsrHalfScene(
  input: PostSceneColorHalfResolutionInput,
  hasPreHalfPostMutation: boolean,
  outW: number,
  outH: number,
  halfWidth: number,
  halfHeight: number,
): boolean {
  if (
    !input.ssrHalfAvailable ||
    hasPreHalfPostMutation ||
    input.taaActive ||
    input.temporalUpscalerActive
  ) {
    return false;
  }
  if (outW % 2 !== 0 || outH % 2 !== 0) return false;
  return (
    optionalDimMatches(input.internalWidth, outW) &&
    optionalDimMatches(input.internalHeight, outH) &&
    optionalDimMatches(input.ssrHalfWidth, halfWidth) &&
    optionalDimMatches(input.ssrHalfHeight, halfHeight)
  );
}

function makePostHalfResolution(
  source: PostSceneColorHalfSource,
  needsPostHalf: boolean,
  hasPreHalfPostMutation: boolean,
  halfWidth: number,
  halfHeight: number,
): PostSceneColorHalfResolution {
  return {
    needsPostHalf,
    hasPreHalfPostMutation,
    halfWidth,
    halfHeight,
    source,
    emitTemporalUpscalerHalfOutput: source === 'temporal-upscaler-half-color',
    reuseSsrHalf: source === 'ssr-half-color',
    emitPostSceneColorHalfPass: source === 'post-scene-color-half',
  };
}

/**
 * Authoritative §2.2 producer priority chain for `post-scene-color-half`:
 * 1. TemporalUpscaler fused half (`temporal-upscaler-half-color`) ONLY when `needsPostHalf && temporalUpscalerActive && temporalUpscalerUsingCompute && !hasPreHalfPostMutation`.
 * 2. SSR half (`ssr-half-color`) ONLY when `!emitTemporalUpscalerHalfOutput && ssrHalfAvailable && !hasPreHalfPostMutation && !taaActive && !temporalUpscalerActive` and dims match even output half extent.
 * 3. Single shared raster downsample pass (`post-scene-color-half`) otherwise when `needsPostHalf`.
 */
export function resolvePostSceneColorHalfSource(
  input: PostSceneColorHalfResolutionInput,
): PostSceneColorHalfResolution {
  const outW = Math.max(1, Math.trunc(input.outputWidth));
  const outH = Math.max(1, Math.trunc(input.outputHeight));
  const halfWidth = Math.max(1, Math.ceil(outW / 2));
  const halfHeight = Math.max(1, Math.ceil(outH / 2));
  const meterHalf = input.autoExposureEnabled && input.autoExposureHalfRes !== false;
  const lensNeedsHalf =
    (input.bloomEnabled || input.lensFlareEnabled) && input.hdrOutputEffectsActive !== true;
  const needsPostHalf = meterHalf || lensNeedsHalf;
  const hasPreHalfPostMutation = input.motionBlurActive || input.cameraPostEffectsActive;

  if (!needsPostHalf) {
    return makePostHalfResolution('none', false, hasPreHalfPostMutation, halfWidth, halfHeight);
  }
  if (
    input.temporalUpscalerActive &&
    input.temporalUpscalerUsingCompute &&
    !hasPreHalfPostMutation
  ) {
    return makePostHalfResolution(
      'temporal-upscaler-half-color',
      true,
      hasPreHalfPostMutation,
      halfWidth,
      halfHeight,
    );
  }
  if (canReuseSsrHalfScene(input, hasPreHalfPostMutation, outW, outH, halfWidth, halfHeight)) {
    return makePostHalfResolution(
      'ssr-half-color',
      true,
      hasPreHalfPostMutation,
      halfWidth,
      halfHeight,
    );
  }
  return makePostHalfResolution(
    'post-scene-color-half',
    true,
    hasPreHalfPostMutation,
    halfWidth,
    halfHeight,
  );
}

// === Legacy V1 Tonemap UBO Packing (retained until Phase 2 BCD-Core retires V1 tonemap) ===

function writeBarrelAndLutParams(
  out: Float32Array,
  fx: KernelStandardCameraInput['outputEffects'],
  hasDedicatedBarrelPass: boolean,
): void {
  const bd = hasDedicatedBarrelPass ? undefined : fx?.barrelDistortion;
  out[28] = bd !== undefined ? bd.strength : 0;
  out[29] = bd !== undefined ? bd.centerX : 0.5;
  out[30] = bd !== undefined ? bd.centerY : 0.5;
  out[31] = bd !== undefined && bd.radiusSquared > 0 ? 1 / bd.radiusSquared : 0;

  out[32] = bd !== undefined && bd.aspect > 0 ? bd.aspect : 1;
  out[33] = fx?.colorLutStrength ?? 0;
  out[34] = fx?.colorLutSize ?? 0;
  out[35] = fx?.straightAlphaOutput === true ? 1 : 0;
}

function writeGradeOutputParams(
  out: Float32Array,
  fx: KernelStandardCameraInput['outputEffects'],
  outputColorSpace?: 'srgb' | 'display-p3' | undefined,
  propagateAlpha = false,
  whitePoint?: number | undefined,
  hasDedicatedBarrelPass = false,
): void {
  out[16] = 0;
  out[17] = 0;
  out[18] = 0;
  out[19] = 0;

  out[20] = 1.0;
  out[21] = fx?.elapsedSeconds ?? 0;
  const wp = resolvePositiveWhitePoint(whitePoint, 4.0);
  out[22] = outputColorSpace === 'display-p3' ? 1 : 0;
  out[23] = propagateAlpha ? 1 : 0;

  const st = fx?.shadowTint;
  out[24] = st !== undefined ? st[0] : 0;
  out[25] = st !== undefined ? st[1] : 0;
  out[26] = st !== undefined ? st[2] : 0;
  out[27] = wp;

  writeBarrelAndLutParams(out, fx, hasDedicatedBarrelPass);
  if (hasDedicatedBarrelPass && propagateAlpha) {
    out[35] = 1;
  }
}

export function cameraPropagatesSceneAlpha(camera: KernelStandardCameraInput): boolean {
  const fx = camera.outputEffects;
  const clearAlpha = camera.clearColor?.[3] ?? 1.0;
  const hasDedicatedBarrelPass =
    Math.abs(camera.barrelDistortion?.strength ?? camera.barrelDistortionStrength ?? 0) > 1e-6;
  return (
    hasDedicatedBarrelPass ||
    fx?.propagateAlpha === true ||
    fx?.straightAlphaOutput === true ||
    (Number.isFinite(clearAlpha) && clearAlpha < 0.999)
  );
}

/**
 * Packed `rg11b10ufloat` carries no alpha channel (sampling `.a` always yields `1.0`) and is
 * unsigned (cannot represent out-of-sRGB Display P3 values). Require `rgba16float` whenever
 * the scene clears with alpha < 1.0, explicitly requests scene alpha propagation, or targets
 * Display P3 output.
 */
export function supportsPackedSceneHdrFormat(camera: KernelStandardCameraInput): boolean {
  const clearAlpha = camera.clearColor?.[3] ?? 1.0;
  const needsSceneAlpha =
    camera.outputEffects?.propagateAlpha === true ||
    (Number.isFinite(clearAlpha) && clearAlpha < 0.999);
  return !needsSceneAlpha && camera.outputColorSpace !== 'display-p3';
}

export function resolveOutputPremultipliedAlpha(
  camera: KernelStandardCameraInput,
  override?: boolean | undefined,
): boolean {
  if (override !== undefined) return override;
  if (camera.premultipliedAlpha !== undefined) return camera.premultipliedAlpha;
  const fx = camera.outputEffects;
  if (fx?.straightAlphaOutput === true) return false;
  const clearAlpha = camera.clearColor?.[3] ?? 1.0;
  return fx?.propagateAlpha === true || (Number.isFinite(clearAlpha) && clearAlpha < 0.999);
}

export function packTonemapOutputUbo(
  out: Float32Array,
  camera: KernelStandardCameraInput,
  tonemapCode: number,
  _tonemapMode?: KernelTonemapMode,
): void {
  const fx = camera.outputEffects;
  const hasDedicatedBarrelPass =
    Math.abs(camera.barrelDistortion?.strength ?? camera.barrelDistortionStrength ?? 0) > 1e-6;
  const propagateAlpha = cameraPropagatesSceneAlpha(camera);

  out[0] = tonemapCode;
  out[1] = 0;
  out[2] = 0.5;
  out[3] = camera.exposure ?? 1.0;

  writeWhiteBalanceRows(out, 4, fx?.temperature ?? DEFAULT_WHITE_TEMPERATURE, fx?.tint ?? 0);
  out[7] = 0.5;
  out[11] = fx?.saturation ?? 1.0;
  out[15] = fx?.contrast ?? 0.0;
  writeGradeOutputParams(
    out,
    fx,
    camera.outputColorSpace,
    propagateAlpha,
    camera.whitePoint,
    hasDedicatedBarrelPass,
  );
}
