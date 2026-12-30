import type { MaterialValue } from './asset.js';

/** Transfer function attached to an authored material color. */
export type MaterialColorSpace = 'srgb' | 'linear';

/** Minimal schema shape needed to identify authored color values. */
export interface MaterialColorParameterSchema {
  readonly name: string;
  readonly type: string;
  readonly colorSpace?: MaterialColorSpace;
}

/** IEC 61966-2-1 sRGB electro-optical transfer function. */
export function srgbChannelToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** IEC 61966-2-1 inverse transfer function. */
export function linearChannelToSrgb(value: number): number {
  return value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
}

/**
 * Convert a color temperature in Kelvin `[1000, 15000]` to linear BT.709 RGB.
 * Uses the CIE 1960 UCS Planckian locus rational approximation (Krystek, 1985)
 * converted to linear BT.709 RGB.
 */
export function kelvinToLinearRgb(kelvin: number): [number, number, number] {
  const temp = Number.isFinite(kelvin) ? Math.min(15000, Math.max(1000, kelvin)) : 6500;
  const t2 = temp * temp;
  const u =
    (0.860117757 + 1.54118254e-4 * temp + 1.28641212e-7 * t2) /
    (1.0 + 8.42420235e-4 * temp + 7.08145163e-7 * t2);
  const v =
    (0.317398726 + 4.22806245e-5 * temp + 4.20481691e-8 * t2) /
    (1.0 - 2.89741816e-5 * temp + 1.61456053e-7 * t2);
  const denom = 2.0 * u - 8.0 * v + 4.0;
  const x = (3.0 * u) / denom;
  const y = (2.0 * v) / denom;
  const z = 1.0 - x - y;
  const X = x / y;
  const Y = 1.0;
  const Z = z / y;
  const r = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
  const g = -0.969266 * X + 1.8760108 * Y + 0.041556 * Z;
  const b = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;
  return [Math.max(0, r), Math.max(0, g), Math.max(0, b)];
}

type TrimHexWhitespace<S extends string> = S extends
  | ` ${infer R}`
  | `\t${infer R}`
  | `\n${infer R}`
  | `\r${infer R}`
  ? TrimHexWhitespace<R>
  : S extends `${infer R} ` | `${infer R}\t` | `${infer R}\n` | `${infer R}\r`
    ? TrimHexWhitespace<R>
    : S;

type StripHexHash<S extends string> =
  TrimHexWhitespace<S> extends `#${infer Hex}` ? Hex : TrimHexWhitespace<S>;

type HexCharLength<S extends string, Acc extends readonly unknown[] = []> = string extends S
  ? number
  : Acc['length'] extends 9
    ? number
    : S extends `${string}${infer Rest}`
      ? HexCharLength<Rest, [...Acc, unknown]>
      : Acc['length'];

/** Return tuple type for `srgbToLinear(hex)` inferred from literal hex length (`#rgb` / `#rrggbb` -> RGB, `#rrggbbaa` -> RGBA). */
export type SrgbHexLinearReturn<S extends string> = string extends S
  ? [number, number, number] | [number, number, number, number]
  : HexCharLength<StripHexHash<S>> extends 3 | 6
    ? [number, number, number]
    : HexCharLength<StripHexHash<S>> extends 8
      ? [number, number, number, number]
      : [number, number, number] | [number, number, number, number];

/**
 * Parse a `#rgb`, `#rrggbb`, or `#rrggbbaa` sRGB hex string or sRGB `[0..1]` tuple into linear RGB/RGBA.
 * Pass an explicit `alpha` (e.g. `srgbToLinear(hex, 1)`) to always return a 4-element linear RGBA tuple
 * even when `input` is a non-literal `string`.
 */
export function srgbToLinear(
  input: string | readonly [number, number, number] | readonly [number, number, number, number],
  alpha: number,
): [number, number, number, number];
export function srgbToLinear(input: readonly [number, number, number]): [number, number, number];
export function srgbToLinear(
  input: readonly [number, number, number, number],
): [number, number, number, number];
export function srgbToLinear<S extends string>(input: S): SrgbHexLinearReturn<S>;
export function srgbToLinear(
  input: string | readonly [number, number, number] | readonly [number, number, number, number],
  alpha?: number,
): [number, number, number] | [number, number, number, number] {
  if (typeof input === 'string') {
    const hex = input.trim().replace(/^#/, '');
    if (hex.length === 3) {
      const r = Number.parseInt(hex.slice(0, 1).repeat(2), 16) / 255;
      const g = Number.parseInt(hex.slice(1, 2).repeat(2), 16) / 255;
      const b = Number.parseInt(hex.slice(2, 3).repeat(2), 16) / 255;
      const lr = srgbChannelToLinear(r);
      const lg = srgbChannelToLinear(g);
      const lb = srgbChannelToLinear(b);
      return alpha !== undefined ? [lr, lg, lb, alpha] : [lr, lg, lb];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16) / 255;
      const g = Number.parseInt(hex.slice(2, 4), 16) / 255;
      const b = Number.parseInt(hex.slice(4, 6), 16) / 255;
      const lr = srgbChannelToLinear(r);
      const lg = srgbChannelToLinear(g);
      const lb = srgbChannelToLinear(b);
      if (alpha !== undefined) return [lr, lg, lb, alpha];
      if (hex.length === 8) {
        const a = Number.parseInt(hex.slice(6, 8), 16) / 255;
        return [lr, lg, lb, a];
      }
      return [lr, lg, lb];
    }
    throw new RangeError(`Invalid sRGB hex color: "${input}"`);
  }
  const r = srgbChannelToLinear(input[0]);
  const g = srgbChannelToLinear(input[1]);
  const b = srgbChannelToLinear(input[2]);
  if (alpha !== undefined) return [r, g, b, alpha];
  return input.length === 4 ? [r, g, b, input[3]] : [r, g, b];
}

/**
 * Decode an authored RGB/RGBA value for linear runtime use.
 *
 * Only the first three color channels are transformed. Alpha and any
 * additional lanes are data and pass through unchanged.
 */
export function authoredColorToLinear(
  value: readonly number[],
  colorSpace: MaterialColorSpace = 'srgb',
): number[] {
  if (colorSpace === 'linear') return [...value];
  return value.map((channel, index) => (index < 3 ? srgbChannelToLinear(channel) : channel));
}

/**
 * Resolve a material parameter's asset-side transfer-function contract.
 * `color` is an authored color and therefore defaults to sRGB. Numeric
 * vectors remain linear unless their schema explicitly marks them as colors.
 */
function materialParameterColorSpace(
  parameter: MaterialColorParameterSchema,
  assetColorSpace?: MaterialColorSpace,
): MaterialColorSpace | undefined {
  const isColor = parameter.type === 'color' || parameter.colorSpace !== undefined;
  if (!isColor) return undefined;
  return assetColorSpace ?? parameter.colorSpace ?? 'srgb';
}

/**
 * Project authored MaterialAsset values into a fresh runtime value map.
 * Asset values are never mutated, so repeated extraction cannot compound the
 * transfer function.
 */
export function materialValuesToLinearRuntime(
  values: Readonly<Record<string, MaterialValue | null>> | undefined,
  parameters: readonly MaterialColorParameterSchema[],
  assetColorSpace?: MaterialColorSpace,
  overrides?: readonly MaterialColorParameterSchema[],
): Readonly<Record<string, MaterialValue | null>> {
  if (values === undefined) return {};
  return compileMaterialColorProjection(parameters, assetColorSpace, overrides)(values);
}

/** Bind authored transfer functions to their declaration once. Each call reads current values. */
export function compileMaterialColorProjection(
  parameters: readonly MaterialColorParameterSchema[],
  assetColorSpace?: MaterialColorSpace,
  overrides?: readonly MaterialColorParameterSchema[],
): (
  values: Readonly<Record<string, MaterialValue | null>>,
) => Readonly<Record<string, MaterialValue | null>> {
  const colorSpaces = new Map<string, MaterialColorSpace>();
  for (const parameter of parameters) {
    const colorSpace = materialParameterColorSpace(parameter, assetColorSpace);
    if (colorSpace !== undefined) colorSpaces.set(parameter.name, colorSpace);
  }

  // An authored declaration replaces the shader declaration, including a color
  // redeclared as a plain numeric vector. Undeclared fields inherit the shader.
  if (overrides !== undefined) {
    for (const parameter of overrides) {
      const colorSpace = materialParameterColorSpace(parameter, assetColorSpace);
      if (colorSpace === undefined) colorSpaces.delete(parameter.name);
      else colorSpaces.set(parameter.name, colorSpace);
    }
  }
  return (values) => {
    const runtimeValues: Record<string, MaterialValue | null> = {};
    for (const name in values) {
      if (!Object.hasOwn(values, name)) continue;
      const value = values[name] as MaterialValue | null;
      const colorSpace = colorSpaces.get(name);
      runtimeValues[name] =
        colorSpace !== undefined && Array.isArray(value)
          ? authoredColorToLinear(value, colorSpace)
          : value;
    }
    return runtimeValues;
  };
}
