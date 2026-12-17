import { definePack } from '@forgeax/engine/pack/source';
import {
  AMBIENT_OCCLUSION_QUALITY_HIGH,
  BLOOM_ENABLED,
  BLOOM_QUALITY_LOW,
  DepthOfFieldQualityValue,
  DepthOfFieldSideValue,
  TONEMAP_ACES_FILMIC,
  TONEMAP_AGX,
  TONEMAP_NEUTRAL,
  TONEMAP_UE_FILMIC,
} from '@forgeax/engine/render';
import { ok, type TextureAsset } from '@forgeax/engine/types';
import { PACKAGE_IDS, POST_PROCESS_GUIDS, guidText } from '../shared/asset-refs.ts';
import {
  DEFAULT_LOOKDEV_STATE,
  type LookdevTonemapMode,
} from '../shared/lookdev-contract.ts';

/** Cubic resolution of the baked dark-gothic 3D ColorLUT (`32 x 32 x 32` rgba8unorm = 131 KB). */
export const GOTHIC_COLOR_LUT_SIZE = 32;

/** Maps symbolic Lookdev tonemap identifiers to native ForgeAX `Camera.tonemap` enum values. */
export function tonemapValueFromMode(mode: LookdevTonemapMode): number {
  switch (mode) {
    case 'agx':
      return TONEMAP_AGX;
    case 'ue-filmic':
      return TONEMAP_UE_FILMIC;
    case 'neutral':
      return TONEMAP_NEUTRAL;
    case 'aces':
    default:
      return TONEMAP_ACES_FILMIC;
  }
}

/** Maps native ForgeAX `Camera.tonemap` enum values back to symbolic Lookdev identifiers. */
export function tonemapModeFromValue(value: number): LookdevTonemapMode {
  if (value === TONEMAP_AGX) return 'agx';
  if (value === TONEMAP_UE_FILMIC) return 'ue-filmic';
  if (value === TONEMAP_NEUTRAL) return 'neutral';
  return 'aces';
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / Math.max(1e-6, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Evaluates one sample of the deterministic Bloodborne-inspired cold dark-gothic 3D ColorLUT.
 * Input `(r, g, b)` is post-tonemap display-referred `[0, 1]`:
 * - Shadows: gently deepen contrast and infuse cold midnight slate-blue (`#0B1220` bias).
 * - Midtones: crisp neutral-cool stone micro-contrast with slightly restrained saturation.
 * - Highlights: preserve warm amber candle luminance and silver-blue moonlight separation.
 */
export function evaluateGothicColorLut(
  rIn: number,
  gIn: number,
  bIn: number,
): readonly [number, number, number] {
  const r0 = clamp01(rIn);
  const g0 = clamp01(gIn);
  const b0 = clamp01(bIn);

  const luma = r0 * 0.2126 + g0 * 0.7152 + b0 * 0.0722;

  // Subtle filmic S-curve: deepen shadows cleanly without crushing near-black detail,
  // and gently roll off high mids to keep stained-glass highlights rich.
  const shadowWeight = 1.0 - smoothstep(0.05, 0.45, luma);
  const midWeight = smoothstep(0.08, 0.35, luma) * (1.0 - smoothstep(0.55, 0.90, luma));
  const highWeight = smoothstep(0.58, 0.96, luma);

  // Warmth detector so candlelight golds stay warm instead of turning muddy cyan.
  const warmth = clamp01((r0 - b0) * 1.65) * smoothstep(0.18, 0.72, luma);

  // Apply gentle contrast curve around pivot 0.38.
  const contrastPivot = 0.38;
  let r = clamp01(contrastPivot + (r0 - contrastPivot) * 1.09 - shadowWeight * 0.018);
  let g = clamp01(contrastPivot + (g0 - contrastPivot) * 1.09 - shadowWeight * 0.014);
  let b = clamp01(contrastPivot + (b0 - contrastPivot) * 1.09 - shadowWeight * 0.008);

  // Split-tone: cool midnight blue-cyan into shadows & cool midtones, protected warm gold in candle highs.
  const coolFactor = (shadowWeight * 0.85 + midWeight * 0.40) * (1.0 - warmth * 0.82);
  r = clamp01(r * (1.0 - coolFactor * 0.085) + warmth * highWeight * 0.025);
  g = clamp01(g * (1.0 - coolFactor * 0.020) + warmth * highWeight * 0.010);
  b = clamp01(b * (1.0 + coolFactor * 0.095) + shadowWeight * 0.010 * (1.0 - warmth));

  // Slight global gothic desaturation (-6%) except on warm candle highlights & deep jewel blues.
  const nextLuma = r * 0.2126 + g * 0.7152 + b * 0.0722;
  const satScale = 0.94 + warmth * 0.08 + highWeight * 0.03;
  r = clamp01(nextLuma + (r - nextLuma) * satScale);
  g = clamp01(nextLuma + (g - nextLuma) * satScale);
  b = clamp01(nextLuma + (b - nextLuma) * satScale);

  return [r, g, b];
}

/** Builds the deterministic `32 x 32 x 32` `rgba8unorm` 3D `TextureAsset` consumed by `Camera.colorLut`. */
export function buildGothicColorLutTexture(size = GOTHIC_COLOR_LUT_SIZE): TextureAsset {
  const data = new Uint8Array(size * size * size * 4);
  const inv = 1 / Math.max(1, size - 1);
  let offset = 0;

  // Standard 3D LUT memory order: Z = Blue, Y = Green, X = Red.
  for (let bz = 0; bz < size; bz += 1) {
    const b = bz * inv;
    for (let gy = 0; gy < size; gy += 1) {
      const g = gy * inv;
      for (let rx = 0; rx < size; rx += 1) {
        const r = rx * inv;
        const [ro, go, bo] = evaluateGothicColorLut(r, g, b);
        data[offset] = Math.round(ro * 255);
        data[offset + 1] = Math.round(go * 255);
        data[offset + 2] = Math.round(bo * 255);
        data[offset + 3] = 255;
        offset += 4;
      }
    }
  }

  return {
    kind: 'texture',
    format: 'rgba8unorm',
    colorSpace: 'linear',
    shape: {
      viewDimension: '3d',
      extent: { width: size, height: size, depth: size },
    },
    mips: { kind: 'none' },
    data,
  };
}

/** Canonical post-processing component defaults mounted on the display camera in `scene.pack.ts`. */
export const DEFAULT_SANCTUARY_POST_FX_CONFIG = Object.freeze({
  camera: Object.freeze({
    tonemap: tonemapValueFromMode(DEFAULT_LOOKDEV_STATE.tonemap),
    exposure: DEFAULT_LOOKDEV_STATE.exposure,
    whitePoint: 4.0,
    temperature: DEFAULT_LOOKDEV_STATE.temperature,
    tint: DEFAULT_LOOKDEV_STATE.tint,
    colorLut: guidText(POST_PROCESS_GUIDS.gothicColorLut),
    colorLutStrength: DEFAULT_LOOKDEV_STATE.colorLutStrength,
    bloom: DEFAULT_LOOKDEV_STATE.bloomEnabled ? BLOOM_ENABLED : 0,
    bloomQuality: BLOOM_QUALITY_LOW,
    bloomThreshold: DEFAULT_LOOKDEV_STATE.bloomThreshold,
    bloomIntensity: DEFAULT_LOOKDEV_STATE.bloomIntensity,
    bloomSmoothWidth: 0.2,
    bloomRadius: DEFAULT_LOOKDEV_STATE.bloomRadius,
  }),
  ambientOcclusion: Object.freeze({
    enabled: DEFAULT_LOOKDEV_STATE.aoEnabled,
    quality: AMBIENT_OCCLUSION_QUALITY_HIGH,
    radius: DEFAULT_LOOKDEV_STATE.aoRadius,
    intensity: DEFAULT_LOOKDEV_STATE.aoIntensity,
    power: 1.4,
    bias: 0.025,
  }),
  lensEffects: Object.freeze({
    vignetteIntensity: DEFAULT_LOOKDEV_STATE.vignetteIntensity,
    vignetteRadius: DEFAULT_LOOKDEV_STATE.vignetteRadius,
    vignetteSoftness: 0.45,
    vignetteColor: Object.freeze([0.01, 0.016, 0.032] as const),
    chromaticAberration: DEFAULT_LOOKDEV_STATE.chromaticAberration,
    chromaticAberrationStartOffset: 0.55,
    grainIntensity: DEFAULT_LOOKDEV_STATE.grainIntensity,
    grainSize: 1.2,
  }),
  depthOfField: Object.freeze({
    focusDistance: DEFAULT_LOOKDEV_STATE.dofFocusDistance,
    fStop: DEFAULT_LOOKDEV_STATE.dofFStop,
    sensorHeight: 0.024,
    maxRadiusPixels: 10,
    quality: DepthOfFieldQualityValue.medium,
    blurSide: DepthOfFieldSideValue.both,
  }),
});

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.postProcess,
  name: 'Astral Clocktower / Gothic Post-Processing LUT & Defaults',
  build: () =>
    ok({
      'texture/gothic-color-lut': buildGothicColorLutTexture(GOTHIC_COLOR_LUT_SIZE),
    }),
});
