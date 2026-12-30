import { linearChannelToSrgb, srgbChannelToLinear } from '@forgeax/engine-types';
import type { StandardProfile } from './standard-profile.js';

export type RgbColorSpace = 'srgb' | 'display-p3';
export interface RgbPrimaries {
  readonly red: readonly [number, number];
  readonly green: readonly [number, number];
  readonly blue: readonly [number, number];
  readonly white: readonly [number, number];
}
export const D65_WHITE_XY: readonly [number, number] = Object.freeze([0.3127, 0.329] as const);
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
  const A = e * i - f * h;
  const B = f * g - d * i;
  const C = d * h - e * g;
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
export function rgbToXyzMatrix(p: RgbPrimaries): RgbMatrix3 {
  const [r, g, b, w] = [xyToXyz(p.red), xyToXyz(p.green), xyToXyz(p.blue), xyToXyz(p.white)];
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
export function rgbGamutMatrix(from: RgbColorSpace, to: RgbColorSpace): RgbMatrix3 {
  return multiply3(invert3(rgbToXyzMatrix(RGB_PRIMARIES[to])), rgbToXyzMatrix(RGB_PRIMARIES[from]));
}
export const LINEAR_SRGB_TO_LINEAR_DISPLAY_P3: RgbMatrix3 = Object.freeze(
  rgbGamutMatrix('srgb', 'display-p3'),
);
export const LINEAR_DISPLAY_P3_TO_LINEAR_SRGB: RgbMatrix3 = Object.freeze(
  rgbGamutMatrix('display-p3', 'srgb'),
);

type ColorBuf = Float32Array;
const HEX_PATTERN = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})?$/;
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
function cssFallback(out: ColorBuf): ColorBuf {
  out[0] = 0;
  out[1] = 0;
  out[2] = 0;
  out[3] = 1;
  return out;
}
function writeLinearSrgb(out: ColorBuf, r: number, g: number, b: number, a: number): ColorBuf {
  out[0] = srgbChannelToLinear(r);
  out[1] = srgbChannelToLinear(g);
  out[2] = srgbChannelToLinear(b);
  out[3] = a;
  return out;
}
function fromHex(out: ColorBuf, hex: string): ColorBuf {
  const m = typeof hex === 'string' ? HEX_PATTERN.exec(hex) : null;
  if (!m) return cssFallback(out);
  return writeLinearSrgb(
    out,
    Number.parseInt(m[1] as string, 16) / 255,
    Number.parseInt(m[2] as string, 16) / 255,
    Number.parseInt(m[3] as string, 16) / 255,
    m[4] !== undefined ? Number.parseInt(m[4], 16) / 255 : 1,
  );
}
function parseCssUnit(token: string, rawScale: number, requirePercent = false): number | undefined {
  const t = token.trim();
  const isPct = t.endsWith('%');
  if (requirePercent && !isPct) return undefined;
  const raw = isPct ? t.slice(0, -1).trim() : t;
  if (!CSS_DECIMAL_PATTERN.test(raw)) return undefined;
  const v = Number(raw);
  return Number.isFinite(v) ? clamp01(v / (isPct ? 100 : rawScale)) : undefined;
}
const HUE_UNITS: Readonly<Record<string, number>> = {
  deg: 1,
  grad: 0.9,
  rad: 180 / Math.PI,
  turn: 360,
};
function parseCssHue(token: string): number | undefined {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|grad|rad|turn)?$/i.exec(token.trim());
  const raw = m ? Number(m[1]) : Number.NaN;
  if (!Number.isFinite(raw)) return undefined;
  const deg = raw * (HUE_UNITS[(m?.[2] ?? 'deg').toLowerCase()] ?? 1);
  return ((deg % 360) + 360) % 360;
}
function splitCssColorArgs(
  body: string,
): { channels: [string, string, string]; alpha?: string } | undefined {
  const src = body.trim();
  if (!src) return undefined;
  if (src.includes(',')) {
    if (src.includes('/')) return undefined;
    const p = src.split(',').map((x) => x.trim());
    if ((p.length !== 3 && p.length !== 4) || p.some((x) => !x)) return undefined;
    return {
      channels: p.slice(0, 3) as [string, string, string],
      ...(p[3] !== undefined ? { alpha: p[3] } : {}),
    };
  }
  const t = src.replaceAll('/', ' / ').split(/\s+/);
  const slash = t.indexOf('/');
  if (slash === -1) return t.length === 3 ? { channels: t as [string, string, string] } : undefined;
  return slash === 3 && t.length === 5 && t[4] !== undefined
    ? { channels: t.slice(0, 3) as [string, string, string], alpha: t[4] }
    : undefined;
}
function hslToSrgb(hue: number, sat: number, light: number): [number, number, number] {
  const c = (1 - Math.abs(2 * light - 1)) * sat;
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
  const m = light - c / 2;
  return [r1 + m, g1 + m, b1 + m];
}
function fromCss(out: ColorBuf, css: string): ColorBuf {
  if (typeof css !== 'string') return cssFallback(out);
  const src = css.trim().toLowerCase();
  if (CSS_NAMED_COLORS[src] !== undefined) return fromHex(out, CSS_NAMED_COLORS[src]);
  const fullHex = CSS_HEX_PATTERN.exec(src);
  if (fullHex !== null) {
    const d = fullHex[1] as string;
    return fromHex(out, d.length <= 4 ? `#${[...d].map((c) => c + c).join('')}` : src);
  }
  const rgb = CSS_RGB_PATTERN.exec(src);
  const m = rgb ?? CSS_HSL_PATTERN.exec(src);
  const args = m ? splitCssColorArgs(m[1] as string) : undefined;
  const alpha = args ? (args.alpha === undefined ? 1 : parseCssUnit(args.alpha, 1)) : undefined;
  if (!args || alpha === undefined) return cssFallback(out);
  if (rgb !== null) {
    const [r, g, b] = [
      parseCssUnit(args.channels[0], 255),
      parseCssUnit(args.channels[1], 255),
      parseCssUnit(args.channels[2], 255),
    ];
    return r !== undefined && g !== undefined && b !== undefined
      ? writeLinearSrgb(out, r, g, b, alpha)
      : cssFallback(out);
  }
  const [hue, sat, light] = [
    parseCssHue(args.channels[0]),
    parseCssUnit(args.channels[1], 100, true),
    parseCssUnit(args.channels[2], 100, true),
  ];
  if (hue === undefined || sat === undefined || light === undefined) return cssFallback(out);
  const [r, g, b] = hslToSrgb(hue, sat, light);
  return writeLinearSrgb(out, r, g, b, alpha);
}
function srgbToLinear(out: ColorBuf, c: ArrayLike<number>): ColorBuf {
  return writeLinearSrgb(out, c[0] ?? 0, c[1] ?? 0, c[2] ?? 0, c[3] ?? 1);
}
function displayP3ToLinear(out: ColorBuf, c: ArrayLike<number>): ColorBuf {
  srgbToLinear(out, c);
  const [r, g, b] = [out[0] as number, out[1] as number, out[2] as number];
  const m = LINEAR_DISPLAY_P3_TO_LINEAR_SRGB;
  out[0] = m[0] * r + m[1] * g + m[2] * b;
  out[1] = m[3] * r + m[4] * g + m[5] * b;
  out[2] = m[6] * r + m[7] * g + m[8] * b;
  return out;
}
export const kernelColor = {
  create(r = 0, g = 0, b = 0, a = 1): ColorBuf {
    const out = new Float32Array(4);
    out[0] = r;
    out[1] = g;
    out[2] = b;
    out[3] = a;
    return out;
  },
  fromCss,
  srgbToLinear,
  displayP3ToLinear,
  linearChannelToSrgb,
  LINEAR_SRGB_TO_LINEAR_DISPLAY_P3,
  LINEAR_DISPLAY_P3_TO_LINEAR_SRGB,
};

export interface KernelVertexStreamRange {
  readonly offset: number;
  readonly size: number;
}
export type Antialias =
  | 'none'
  | 'fxaa'
  | 'msaa'
  | 'msaa-fxaa'
  | 'taa'
  | 'smaa'
  | 'temporal-upscaler';
export type DirectionalShadowFilterLabel =
  | 'pcf1'
  | 'pcf3'
  | 'pcf5'
  | 'pcssMedium'
  | 'pcssHigh'
  | 'pcfVogel'
  | 'pcfSoft'
  | 'pcfMobile3';
export interface RenderTargetEnvironmentSource {
  readonly kind: 'render-target-environment';
}
export const PointShapeValue = Object.freeze({ square: 0, circle: 1, soft: 2 } as const);
export type PointShape = keyof typeof PointShapeValue;
export const PointSizeUnitsValue = Object.freeze({ pixels: 0, world: 1 } as const);
export type PointSizeUnits = keyof typeof PointSizeUnitsValue;
export function pointShapeFromU32(v: number): PointShape | undefined {
  return v === 0 ? 'square' : v === 1 ? 'circle' : v === 2 ? 'soft' : undefined;
}
export function pointSizeUnitsFromU32(v: number): PointSizeUnits | undefined {
  return v === 0 ? 'pixels' : v === 1 ? 'world' : undefined;
}
export const LineWidthUnitsValue = Object.freeze({ pixels: 0, world: 1 } as const);
export type LineWidthUnits = keyof typeof LineWidthUnitsValue;
export const LineCapValue = Object.freeze({ butt: 0, round: 1 } as const);
export type LineCap = keyof typeof LineCapValue;
export function lineWidthUnitsFromU32(v: number): LineWidthUnits | undefined {
  return v === 0 ? 'pixels' : v === 1 ? 'world' : undefined;
}
export function lineCapFromU32(v: number): LineCap | undefined {
  return v === 0 ? 'butt' : v === 1 ? 'round' : undefined;
}
export type RenderResult<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };
export type RenderProfile = Omit<StandardProfile, 'renderPath'> & {
  readonly contactShadows?: boolean | undefined;
  readonly renderPath: StandardProfile['renderPath'] | 'auto';
};
export type RenderPublicationFailure =
  | 'identity'
  | 'base'
  | 'revision'
  | 'shape'
  | 'unsupported'
  | 'in-flight'
  | 'disposed';
export class RenderPublicationError extends Error {
  readonly code = 'render-publication-invalid' as const;
  readonly expected = 'one valid publication for the bound source session and accepted base';
  readonly hint =
    'inspect detail.reason; repair the source or start a new session with a complete current baseline';
  constructor(
    readonly detail: { readonly reason: RenderPublicationFailure; readonly subject: string },
  ) {
    super(`render-publication-invalid: ${detail.reason}: ${detail.subject}`);
    this.name = 'RenderPublicationError';
  }
}
export const PARTICLE_MESH_DEFAULTS = {
  position: [0, 0, 0],
  normal: [0, 0, 1],
  uv: [0, 0],
  tangent: [1, 0, 0, 1],
  uv1: [0, 0],
  color: [1, 1, 1, 1],
} as const;
export const PARTICLE_MESH_GEOMETRY = Object.freeze({
  schemaVersion: 1,
  attributes: Object.freeze([
    Object.freeze({
      key: 'position',
      shaderLocation: 0,
      offset: 0,
      format: 'float32x3',
      byteLength: 12,
    }),
    Object.freeze({
      key: 'normal',
      shaderLocation: 1,
      offset: 12,
      format: 'float32x3',
      byteLength: 12,
    }),
    Object.freeze({ key: 'uv', shaderLocation: 2, offset: 24, format: 'float32x2', byteLength: 8 }),
    Object.freeze({
      key: 'tangent',
      shaderLocation: 3,
      offset: 32,
      format: 'float32x4',
      byteLength: 16,
    }),
    Object.freeze({
      key: 'uv1',
      shaderLocation: 6,
      offset: 48,
      format: 'float32x2',
      byteLength: 8,
    }),
    Object.freeze({
      key: 'color',
      shaderLocation: 13,
      offset: 56,
      format: 'float32x4',
      byteLength: 16,
    }),
  ]),
  mask: 8271,
  arrayStride: 72,
  digest: 'vlp-v1-dbb08f25',
});
export const PARTICLE_MESH_VERTEX_BUFFER = {
  arrayStride: 72,
  stepMode: 'vertex' as const,
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x3' as const },
    { shaderLocation: 1, offset: 12, format: 'float32x3' as const },
    { shaderLocation: 2, offset: 24, format: 'float32x2' as const },
    { shaderLocation: 3, offset: 32, format: 'float32x4' as const },
    { shaderLocation: 15, offset: 48, format: 'float32x2' as const },
    { shaderLocation: 14, offset: 56, format: 'float32x4' as const },
  ],
};
