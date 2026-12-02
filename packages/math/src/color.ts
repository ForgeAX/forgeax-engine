// color.ts — RGBA color namespace (M5 / T-032)
//
// Surface: create / clone / srgbToLinear / linearToSrgb / fromHex / fromCss / toHex, plus the
// primaries-derived RGB gamut SSOT (RGB_PRIMARIES / rgbGamutMatrix / Display-P3 conversions)
//
// Design anchors:
//   - branded Float32Array length 4 [r, g, b, a]; `as Color` casts are funneled inside factories (D-P15)
//   - sRGB ↔ linear: IEC 61966-2-1 piecewise gamma; RGB channels only, alpha pass-through
//     - srgbToLinear: cutoff 0.04045 / linear segment v/12.92 / power segment ((v+0.055)/1.055)^2.4
//     - linearToSrgb: cutoff 0.0031308 / linear segment 12.92*v / power segment 1.055*v^(1/2.4) - 0.055
//     - negatives / NaN returned verbatim (HDR-friendly + IEEE-754 NaN propagation)
//   - fromHex (D-P7): only `#RRGGBB` (7 chars) and `#RRGGBBAA` (9 chars); RGB channels are decoded
//     from sRGB to linear; illegal inputs silently fall
//     back to (0, 0, 0, 1) without throwing (D-P12 degenerate family / AC-06)
//     - #RGB / #RGBA short forms are not supported (stricter than bevy_color::Srgba::hex; less ambiguous
//       in practice; wiki/sources/2026-05-05-bevy-0-19-math-transform-color §Srgba::hex mentions short
//       forms but D-P7 actively tightens the contract)
//   - fromCss: deterministic CSS color boundary for full hex plus common rgb()/rgba()/hsl()/hsla()
//     and named colors; output is linear and illegal inputs use the same black fallback
//   - toHex: alpha=1 → `#rrggbb`; alpha<1 → `#rrggbbaa`; linear components are encoded to sRGB,
//     clamped to [0, 1], multiplied by 255 and rounded; output is lowercase
//
// Related: requirements §Surface color lower bound 6 + AC-06 silent fall-back (never raises);
//          plan-strategy D-P7 / D-P12 / §appendix A degenerate registry #14-#16;
//          wiki/sources/2026-05-05-bevy-0-19-math-transform-color §sRGB piecewise gamma;
//          wiki/glam-rs-overview §LinearRgba.

import {
  srgbChannelToLinear as decodeSrgb,
  linearChannelToSrgb as encodeSrgb,
} from '@forgeax/engine-types';
import type { Color, ColorLike } from './types';

export type { Color, ColorLike };

// === create / copy ===

/** Create a Color (default RGBA = (0, 0, 0, 1) = opaque black). */
export function create(r = 0, g = 0, b = 0, a = 1): Color {
  return Float32Array.of(r, g, b, a) as Color;
}

/** Allocate a new Color copy. */
export function clone(c: ColorLike): Color {
  return Float32Array.of(c[0] as number, c[1] as number, c[2] as number, c[3] as number) as Color;
}

// === sRGB ↔ linear (IEC 61966-2-1 piecewise gamma) ===

/**
 * Single-channel sRGB → linear (component-level helper).
 *
 * @degrade NaN input → NaN output (IEEE-754 arithmetic propagation); negatives returned verbatim
 * to preserve HDR / specialized rendering needs (same convention as bevy_color::gamma_function;
 * wiki/sources bevy-0-19-color §gamma_function).
 *
 * @example
 * ```ts
 * srgbChannelToLinear(NaN);  // → NaN (IEEE-754 propagation)
 * srgbChannelToLinear(-0.1); // → -0.1 (HDR / negative kept verbatim)
 * ```
 */
const srgbChannelToLinear = (v: number): number => (v <= 0 ? v : decodeSrgb(v));
const linearChannelToSrgb = (v: number): number => (v <= 0 ? v : encodeSrgb(v));

export function srgbToLinear(out: Color, c: ColorLike): Color {
  out[0] = srgbChannelToLinear(c[0] as number);
  out[1] = srgbChannelToLinear(c[1] as number);
  out[2] = srgbChannelToLinear(c[2] as number);
  out[3] = c[3] as number;
  return out;
}

export function linearToSrgb(out: Color, c: ColorLike): Color {
  out[0] = linearChannelToSrgb(c[0] as number);
  out[1] = linearChannelToSrgb(c[1] as number);
  out[2] = linearChannelToSrgb(c[2] as number);
  out[3] = c[3] as number;
  return out;
}

// === RGB gamut (primaries -> 3x3 conversion) ===

/** Closed set of RGB colour spaces the engine converts between. Both share D65 and the sRGB transfer curve. */
export type RgbColorSpace = 'srgb' | 'display-p3';

/** CIE 1931 xy chromaticities of one RGB colour space. */
export interface RgbPrimaries {
  readonly red: readonly [number, number];
  readonly green: readonly [number, number];
  readonly blue: readonly [number, number];
  readonly white: readonly [number, number];
}

/** CIE 1931 xy of the D65 white point (IEC 61966-2-1 / SMPTE EG 432-1). */
export const D65_WHITE_XY: readonly [number, number] = Object.freeze([0.3127, 0.329] as const);

/**
 * Primaries SSOT. Rec.709/sRGB per IEC 61966-2-1; Display P3 is DCI-P3
 * primaries with the D65 white point (SMPTE EG 432-1). Every gamut matrix in
 * TS and the generated WGSL block derives from these numbers.
 */
export const RGB_PRIMARIES: Readonly<Record<RgbColorSpace, RgbPrimaries>> = Object.freeze({
  srgb: Object.freeze({
    red: [0.64, 0.33],
    green: [0.3, 0.6],
    blue: [0.15, 0.06],
    white: D65_WHITE_XY,
  } as const),
  'display-p3': Object.freeze({
    red: [0.68, 0.32],
    green: [0.265, 0.69],
    blue: [0.15, 0.06],
    white: D65_WHITE_XY,
  } as const),
});

/** Row-major 3x3 matrix in float64: `out = M * rgb`. */
export type RgbMatrix3 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

const xyToXyz = (xy: readonly [number, number]): [number, number, number] => [
  xy[0] / xy[1],
  1,
  (1 - xy[0] - xy[1]) / xy[1],
];

function multiply3(a: RgbMatrix3, b: RgbMatrix3): RgbMatrix3 {
  const out: number[] = [];
  for (let row = 0; row < 3; row++)
    for (let col = 0; col < 3; col++)
      out.push(
        (a[row * 3] as number) * (b[col] as number) +
          (a[row * 3 + 1] as number) * (b[3 + col] as number) +
          (a[row * 3 + 2] as number) * (b[6 + col] as number),
      );
  return out as unknown as RgbMatrix3;
}

function invert3(m: RgbMatrix3): RgbMatrix3 {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h,
    B = f * g - d * i,
    C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    A / det,
    (c * h - b * i) / det,
    (b * f - c * e) / det,
    B / det,
    (a * i - c * g) / det,
    (c * d - a * f) / det,
    C / det,
    (b * g - a * h) / det,
    (a * e - b * d) / det,
  ];
}

export function rgbToXyzMatrix(primaries: RgbPrimaries): RgbMatrix3 {
  const r = xyToXyz(primaries.red),
    g = xyToXyz(primaries.green),
    b = xyToXyz(primaries.blue),
    w = xyToXyz(primaries.white);
  const inv = invert3([r[0], g[0], b[0], r[1], g[1], b[1], r[2], g[2], b[2]]);
  const s0 = inv[0] * w[0] + inv[1] * w[1] + inv[2] * w[2];
  const s1 = inv[3] * w[0] + inv[4] * w[1] + inv[5] * w[2];
  const s2 = inv[6] * w[0] + inv[7] * w[1] + inv[8] * w[2];
  return [
    r[0] * s0,
    g[0] * s1,
    b[0] * s2,
    r[1] * s0,
    g[1] * s1,
    b[1] * s2,
    r[2] * s0,
    g[2] * s1,
    b[2] * s2,
  ];
}

/** Linear RGB `from` -> linear RGB `to` (same white point, so no adaptation). */
export function rgbGamutMatrix(from: RgbColorSpace, to: RgbColorSpace): RgbMatrix3 {
  return multiply3(invert3(rgbToXyzMatrix(RGB_PRIMARIES[to])), rgbToXyzMatrix(RGB_PRIMARIES[from]));
}

/** Linear Rec.709/sRGB -> linear Display P3, derived from {@link RGB_PRIMARIES}. */
export const LINEAR_SRGB_TO_LINEAR_DISPLAY_P3: RgbMatrix3 = Object.freeze(
  rgbGamutMatrix('srgb', 'display-p3'),
);

/** Linear Display P3 -> linear Rec.709/sRGB; components outside sRGB become negative or > 1. */
export const LINEAR_DISPLAY_P3_TO_LINEAR_SRGB: RgbMatrix3 = Object.freeze(
  rgbGamutMatrix('display-p3', 'srgb'),
);

function applyMatrix(out: Color, m: RgbMatrix3, c: ColorLike): Color {
  const r = c[0] as number;
  const g = c[1] as number;
  const b = c[2] as number;
  out[0] = m[0] * r + m[1] * g + m[2] * b;
  out[1] = m[3] * r + m[4] * g + m[5] * b;
  out[2] = m[6] * r + m[7] * g + m[8] * b;
  out[3] = c[3] as number;
  return out;
}

/** out = linear sRGB -> linear Display P3 (alpha passed through, no clamping). */
export function linearSrgbToLinearDisplayP3(out: Color, c: ColorLike): Color {
  return applyMatrix(out, LINEAR_SRGB_TO_LINEAR_DISPLAY_P3, c);
}

/** out = linear Display P3 -> linear sRGB (alpha passed through; out-of-sRGB colours keep negatives). */
export function linearDisplayP3ToLinearSrgb(out: Color, c: ColorLike): Color {
  return applyMatrix(out, LINEAR_DISPLAY_P3_TO_LINEAR_SRGB, c);
}

/**
 * out = CSS `color(display-p3 r g b)` (sRGB transfer curve, P3 primaries) ->
 * linear Rec.709 working colour. Colours outside sRGB keep negative components
 * so a Display-P3 output can reproduce them.
 */
export function displayP3ToLinear(out: Color, c: ColorLike): Color {
  return linearDisplayP3ToLinearSrgb(out, srgbToLinear(out, c));
}

// === Hex parse / serialize ===

const HEX_PATTERN = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})?$/;

/**
 * Write a Color from a hex string.
 *
 * Only supports the two forms `#RRGGBB` (7 chars) and `#RRGGBBAA` (9 chars) (D-P7);
 * the CSS-style `#RGB` / `#RGBA` short forms are not supported.
 *
 * @degrade Any illegal input (short form / non-hex chars / missing # / wrong length / empty string,
 * etc.) silently falls back to (0, 0, 0, 1); never throws (D-P12 / AC-06).
 *
 * @example
 * ```ts
 * color.fromHex(out, '#ff8000');   // → (1, ~0.216, 0, 1)
 * color.fromHex(out, '#ff800080'); // → (1, ~0.216, 0, 0.502)
 * color.fromHex(out, '#fff');      // → (0, 0, 0, 1) short form unsupported → silent fall-back
 * ```
 */
function writeLinearSrgb(out: Color, r: number, g: number, b: number, a: number): Color {
  out[0] = srgbChannelToLinear(r);
  out[1] = srgbChannelToLinear(g);
  out[2] = srgbChannelToLinear(b);
  out[3] = a;
  return out;
}

export function fromHex(out: Color, hex: string): Color {
  const match = typeof hex === 'string' ? HEX_PATTERN.exec(hex) : null;
  if (match === null) return cssFallback(out);
  return writeLinearSrgb(
    out,
    Number.parseInt(match[1] as string, 16) / 255,
    Number.parseInt(match[2] as string, 16) / 255,
    Number.parseInt(match[3] as string, 16) / 255,
    match[4] !== undefined ? Number.parseInt(match[4], 16) / 255 : 1,
  );
}

const CSS_HEX_PATTERN = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const CSS_RGB_PATTERN = /^rgba?\(([^()]*)\)$/i;
const CSS_HSL_PATTERN = /^hsla?\(([^()]*)\)$/i;
const CSS_DECIMAL_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

const CSS_NAMED_COLORS: Readonly<Record<string, string>> = {
  black: '#000000',
  blue: '#0000ff',
  cyan: '#00ffff',
  fuchsia: '#ff00ff',
  gray: '#808080',
  green: '#008000',
  grey: '#808080',
  lime: '#00ff00',
  magenta: '#ff00ff',
  maroon: '#800000',
  navy: '#000080',
  olive: '#808000',
  orange: '#ffa500',
  purple: '#800080',
  red: '#ff0000',
  silver: '#c0c0c0',
  teal: '#008080',
  transparent: '#00000000',
  white: '#ffffff',
  yellow: '#ffff00',
};

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

function parseCssUnit(token: string, rawScale: number, requirePercent = false): number | undefined {
  const trimmed = token.trim();
  const isPct = trimmed.endsWith('%');
  if (requirePercent && !isPct) return undefined;
  const raw = isPct ? trimmed.slice(0, -1).trim() : trimmed;
  if (!CSS_DECIMAL_PATTERN.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? clamp01(value / (isPct ? 100 : rawScale)) : undefined;
}

const HUE_UNITS: Readonly<Record<string, number>> = {
  deg: 1,
  grad: 0.9,
  rad: 180 / Math.PI,
  turn: 360,
};

function parseCssHue(token: string): number | undefined {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|grad|rad|turn)?$/i.exec(token.trim());
  const raw = match ? Number(match[1]) : Number.NaN;
  if (!Number.isFinite(raw)) return undefined;
  const degrees = raw * (HUE_UNITS[(match?.[2] ?? 'deg').toLowerCase()] ?? 1);
  return ((degrees % 360) + 360) % 360;
}

function splitCssColorArgs(
  body: string,
): { channels: [string, string, string]; alpha?: string } | undefined {
  const source = body.trim();
  if (!source) return undefined;
  if (source.includes(',')) {
    if (source.includes('/')) return undefined;
    const p = source.split(',').map((part) => part.trim());
    if ((p.length !== 3 && p.length !== 4) || p.some((part) => !part)) return undefined;
    return {
      channels: p.slice(0, 3) as [string, string, string],
      ...(p[3] !== undefined ? { alpha: p[3] } : {}),
    };
  }
  const t = source.replaceAll('/', ' / ').split(/\s+/);
  const slash = t.indexOf('/');
  if (slash === -1) return t.length === 3 ? { channels: t as [string, string, string] } : undefined;
  return slash === 3 && t.length === 5 && t[4] !== undefined
    ? { channels: t.slice(0, 3) as [string, string, string], alpha: t[4] }
    : undefined;
}

function hslToSrgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const c = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const h = hue / 60;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const [r1, g1, b1] = (
    [
      [c, x, 0],
      [x, c, 0],
      [0, c, x],
      [0, x, c],
      [x, 0, c],
      [c, 0, x],
    ] as const
  )[Math.min(5, Math.floor(h))] as readonly [number, number, number];
  const m = lightness - c / 2;
  return [r1 + m, g1 + m, b1 + m];
}

function cssFallback(out: Color): Color {
  out[0] = out[1] = out[2] = 0;
  out[3] = 1;
  return out;
}

export function fromCss(out: Color, css: string): Color {
  if (typeof css !== 'string') return cssFallback(out);
  const source = css.trim().toLowerCase();
  if (CSS_NAMED_COLORS[source] !== undefined) return fromHex(out, CSS_NAMED_COLORS[source]);
  const fullHex = CSS_HEX_PATTERN.exec(source);
  if (fullHex !== null) {
    const d = fullHex[1] as string;
    return fromHex(out, d.length <= 4 ? `#${[...d].map((c) => c + c).join('')}` : source);
  }
  const rgb = CSS_RGB_PATTERN.exec(source);
  const match = rgb ?? CSS_HSL_PATTERN.exec(source);
  const args = match ? splitCssColorArgs(match[1] as string) : undefined;
  const alpha = args ? (args.alpha === undefined ? 1 : parseCssUnit(args.alpha, 1)) : undefined;
  if (!args || alpha === undefined) return cssFallback(out);
  if (rgb !== null) {
    const r = parseCssUnit(args.channels[0], 255),
      g = parseCssUnit(args.channels[1], 255),
      b = parseCssUnit(args.channels[2], 255);
    return r !== undefined && g !== undefined && b !== undefined
      ? writeLinearSrgb(out, r, g, b, alpha)
      : cssFallback(out);
  }
  const hue = parseCssHue(args.channels[0]),
    sat = parseCssUnit(args.channels[1], 100, true),
    light = parseCssUnit(args.channels[2], 100, true);
  if (hue === undefined || sat === undefined || light === undefined) return cssFallback(out);
  const [r, g, b] = hslToSrgb(hue, sat, light);
  return writeLinearSrgb(out, r, g, b, alpha);
}

function toHexByte(v: number, encodeLinear = true): string {
  if (Number.isNaN(v)) return '00';
  return Math.round(clamp01(encodeLinear ? linearChannelToSrgb(v) : v) * 255)
    .toString(16)
    .padStart(2, '0');
}

export function toHex(c: ColorLike): string {
  const rgb = `#${toHexByte(c[0] as number)}${toHexByte(c[1] as number)}${toHexByte(c[2] as number)}`;
  const a = c[3] as number;
  return a >= 1 || Number.isNaN(a) ? rgb : `${rgb}${toHexByte(a, false)}`;
}

const LINEAR_RGB_SCRATCH = new Float32Array(4) as Color;

export function linearRgb(source: string | number): [number, number, number] {
  const out = LINEAR_RGB_SCRATCH;
  if (typeof source === 'number') {
    if (!Number.isFinite(source)) return [0, 0, 0];
    fromHex(out, `#${(Math.trunc(source) & 0xffffff).toString(16).padStart(6, '0')}`);
  } else fromCss(out, source);
  return [out[0] as number, out[1] as number, out[2] as number];
}
