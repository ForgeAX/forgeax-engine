// Bradford chromatic adaptation and output-effects uniform packing for WGSL_KERNEL_TONEMAP_OUTPUT.
// Matches packages/render/src/pipeline/standard-output/auto-exposure/oracle.ts identically.

import type { KernelStandardCameraInput, KernelTonemapMode } from './types.js';

export const TONEMAP_OUTPUT_UBO_FLOATS = 36;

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
const D65_XYZ = [0.95047, 1, 1.08883] as const;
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
type Mat3 = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];

function mul3(m: Mat3, v: readonly [number, number, number]): Triple {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

const d65Lms = mul3(BRADFORD, D65_XYZ);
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

function blackbodyXyz(temperature: number, out: Triple): void {
  if (temperature === 6504) {
    out[0] = D65_XYZ[0];
    out[1] = D65_XYZ[1];
    out[2] = D65_XYZ[2];
    return;
  }
  const t = Math.min(40000, Math.max(1000, temperature));
  const x =
    t <= 4000
      ? -0.2661239e9 / t ** 3 - 0.234358e6 / t ** 2 + 0.8776956e3 / t + 0.17991
      : -3.0258469e9 / t ** 3 + 2.1070379e6 / t ** 2 + 0.2226347e3 / t + 0.24039;
  const y =
    t <= 2222
      ? -1.1063814 * x ** 3 - 1.3481102 * x ** 2 + 2.18555832 * x - 0.20219683
      : t <= 4000
        ? -0.9549476 * x ** 3 - 1.37418593 * x ** 2 + 2.09137015 * x - 0.16748867
        : 3.081758 * x ** 3 - 5.8733867 * x ** 2 + 3.75112997 * x - 0.37001483;
  out[0] = x / y;
  out[1] = 1;
  out[2] = (1 - x - y) / y;
}

const whiteScratch: Triple = [0, 0, 0];
const scaleScratch: Triple = [1, 1, 1];

function writeWhiteBalanceRows(
  out: Float32Array,
  offset: number,
  temperature: number,
  tint: number,
): void {
  if (temperature === 6504 && tint === 0) {
    out[offset] = 1;
    out[offset + 1] = 0;
    out[offset + 2] = 0;
    out[offset + 4] = 0;
    out[offset + 5] = 1;
    out[offset + 6] = 0;
    out[offset + 8] = 0;
    out[offset + 9] = 0;
    out[offset + 10] = 1;
    return;
  }
  if (temperature !== 6504) {
    blackbodyXyz(temperature, whiteScratch);
    for (let i = 0; i < 3; i++) {
      const b = BRADFORD[i] as readonly [number, number, number];
      scaleScratch[i] =
        (b[0] * whiteScratch[0] + b[1] * whiteScratch[1] + b[2] * whiteScratch[2]) /
        (d65Lms[i] ?? 1);
    }
  }
  for (let r = 0; r < 3; r++) {
    const gain = Math.max(0, r === 1 ? 1 - tint : 1 + tint);
    const f0 = fromLms[0][r] ?? 0;
    const f1 = fromLms[1][r] ?? 0;
    const f2 = fromLms[2][r] ?? 0;
    for (let c = 0; c < 3; c++) {
      const col = toLms[c] as Triple;
      const coeff =
        temperature === 6504
          ? Number(r === c)
          : f0 * scaleScratch[0] * col[0] +
            f1 * scaleScratch[1] * col[1] +
            f2 * scaleScratch[2] * col[2];
      out[offset + r * 4 + c] = coeff * gain;
    }
  }
}

function resolveVignetteParams(camera: KernelStandardCameraInput): {
  readonly intensity: number;
  readonly radius: number;
  readonly softness: number;
} {
  const fx = camera.outputEffects;
  const legacy = camera.vignette;
  const legacyOn = legacy?.enabled === true;
  const legacySmooth = legacy?.smoothness ?? 0.45;
  return {
    intensity: fx?.vignetteIntensity ?? (legacyOn ? (legacy?.intensity ?? 0.35) : 0),
    radius: fx?.vignetteRadius ?? (legacyOn ? 1.0 - legacySmooth : 0.5),
    softness: fx?.vignetteSoftness ?? (legacyOn ? legacySmooth + 0.414 : 0.5),
  };
}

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

function writeVignetteGrainAndGrade(
  out: Float32Array,
  fx: KernelStandardCameraInput['outputEffects'],
  outputColorSpace?: 'srgb' | 'display-p3' | undefined,
  propagateAlpha = false,
  whitePoint?: number | undefined,
  hasDedicatedBarrelPass = false,
): void {
  const vc = fx?.vignetteColor;
  out[16] = vc !== undefined ? vc[0] : 0;
  out[17] = vc !== undefined ? vc[1] : 0;
  out[18] = vc !== undefined ? vc[2] : 0;
  out[19] = fx?.grainIntensity ?? 0;

  out[20] = fx?.grainSize ?? 1.0;
  out[21] = fx?.elapsedSeconds ?? 0;
  const wp =
    whitePoint !== undefined && Number.isFinite(whitePoint) && whitePoint > 0 ? whitePoint : 4.0;
  out[22] = outputColorSpace === 'display-p3' ? 1 : 0;
  // UE 5.8.1 PostProcessTonemap.usf (FLAG_ALPHA_CHANNEL): only propagate SceneColor.a when
  // the camera clears with alpha < 1.0; opaque backbuffers force OutColor.a = 1.0.
  out[23] = propagateAlpha ? 1 : 0;

  const st = fx?.shadowTint;
  out[24] = st !== undefined ? st[0] : 0;
  out[25] = st !== undefined ? st[1] : 0;
  out[26] = st !== undefined ? st[2] : 0;
  // Pass whitePoint directly into `@forgeax/engine-shader` `tone-mapping.wgsl` `mapTone` (#5709).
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
  // Preserve alpha when the caller explicitly requests straight-alpha output (ECS post chain),
  // routes through the linear-LDR barrel chain, or clears with alpha < 1.0.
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
 * Display P3 output. Opaque `straightAlphaOutput` ECS cameras still have scene alpha = 1.0 and
 * keep packed `rg11b10ufloat`.
 */
export function supportsPackedSceneHdrFormat(camera: KernelStandardCameraInput): boolean {
  const clearAlpha = camera.clearColor?.[3] ?? 1.0;
  const needsSceneAlpha =
    camera.outputEffects?.propagateAlpha === true ||
    (Number.isFinite(clearAlpha) && clearAlpha < 0.999);
  return !needsSceneAlpha && camera.outputColorSpace !== 'display-p3';
}

export function packTonemapOutputUbo(
  out: Float32Array,
  camera: KernelStandardCameraInput,
  tonemapCode: number,
  _tonemapMode?: KernelTonemapMode,
): void {
  const fx = camera.outputEffects;
  const vig = resolveVignetteParams(camera);
  const hasDedicatedBarrelPass =
    Math.abs(camera.barrelDistortion?.strength ?? camera.barrelDistortionStrength ?? 0) > 1e-6;
  const propagateAlpha = cameraPropagatesSceneAlpha(camera);

  out[0] = tonemapCode;
  out[1] = vig.intensity;
  out[2] = vig.softness;
  out[3] = camera.exposure ?? 1.0;

  writeWhiteBalanceRows(out, 4, fx?.temperature ?? 6504, fx?.tint ?? 0);
  out[7] = vig.radius;
  out[11] = fx?.saturation ?? 1.0;
  out[15] = fx?.contrast ?? 0.0;
  writeVignetteGrainAndGrade(
    out,
    fx,
    camera.outputColorSpace,
    propagateAlpha,
    camera.whitePoint,
    hasDedicatedBarrelPass,
  );
}
