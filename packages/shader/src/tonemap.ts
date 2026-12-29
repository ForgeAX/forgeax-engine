/**
 * Numeric mode IDs consumed by the built-in tonemap WGSL module.
 *
 * Native curves occupy the low block (`0..15`: `0 = none`, `1 = filmic` default,
 * `2..15` reserved for future native curves). Compatibility curves mapped by
 * `@forgeax/engine/three` start after the native block at `16`.
 */
export const TONEMAP_SHADER_MODE = {
  none: 0,
  filmic: 1,
  // 2..15 reserved for native engine curves.
  linear: 16,
  reinhard: 17,
  reinhardExtended: 18,
  cineon: 19,
  acesFilmic: 20,
  agx: 21,
  neutral: 22,
} as const;

/**
 * Byte layout of the built-in `TonemapParams` uniform (tonemap.wgsl). The
 * extract provider packs exposure/whitePoint/mode, the Output Transform pass
 * writes dither and its graph-resolved destination extent, and the renderer
 * writes the output gamut at record time.
 */
export const TONEMAP_PARAMS_LAYOUT = {
  byteSize: 32,
  exposureOffset: 0,
  whitePointOffset: 4,
  modeOffset: 8,
  ditherOffset: 12,
  outputGamutOffset: 16,
  outputWidthOffset: 24,
  outputHeightOffset: 28,
} as const;
