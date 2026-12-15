import { type EquirectAsset, err, ok, type Result, type TextureAsset } from '@forgeax/engine-types';
import {
  rustTexCoverage,
  rustTexMipChain,
  rustTexNormalFromHeight,
  rustTexPackFloat32,
  rustTexR16Mips,
  rustTexStudioEnvF16,
} from '@forgeax/modeling-kernel/poly';
import type { Region2 } from './compute/boolean-ts';
import { invalidArgument, type ModelingError } from './errors';
import { kernelErrorToModelingError } from './mesh-store-rust';
import { type RegionInput, toRegion } from './region2d';

/**
 * Procedural textures (design 13): deterministic RGBA8 `TextureAsset`s backed by
 * `@forgeax/modeling-kernel` Rust/WASM mip, normal, coverage, and studio-environment kernels.
 * Noise is an integer hash of the lattice cell and seed; every generator tiles seamlessly.
 */

/** Linear RGBA in [0, 1]. */
export type Rgba = readonly [number, number, number, number];

export interface TextureOptions {
  /** 'srgb' for colors, 'linear' (default) for data such as normals and roughness. */
  readonly colorSpace?: 'srgb' | 'linear';
  /** A box-filtered mip chain packed with the texture (default true). */
  readonly mips?: boolean;
  /**
   * Alpha-test cutoff: each mip level scales its alpha so the fraction of texels at or
   * above the cutoff matches level 0 (the `mask` filter of `mipChain`).
   */
  readonly alphaCutoff?: number;
}

function requireSize(name: string, value: number): Result<number, ModelingError> {
  if (!Number.isInteger(value) || value < 1 || value > 4096) {
    return invalidArgument(`${name} is an integer in [1, 4096]`, {
      [name]: value,
    });
  }
  return ok(value);
}

/** `x^e` for x in (0, 1] and e in [0, 1): a product of exact square-root chains (24 bits of e). */
function powFraction(x: number, e: number): number {
  let out = 1;
  let root = x;
  let rest = e;
  for (let k = 0; k < 24; k++) {
    root = Math.sqrt(root);
    rest *= 2;
    if (rest >= 1) {
      out *= root;
      rest -= 1;
    }
  }
  return out;
}

export function encodeSrgb(v: number): number {
  return v <= 0.0031308 ? 12.92 * v : 1.055 * powFraction(v, 1 / 2.4) - 0.055;
}

/** @internal Linear value of an sRGB-encoded channel in [0, 1]. */
export function decodeSrgb(v: number): number {
  if (v <= 0.04045) return v / 12.92;
  const t = (v + 0.055) / 1.055;
  return t * t * powFraction(t, 0.4);
}

function packedAsset(
  width: number,
  height: number,
  srgb: boolean,
  data: Uint8Array,
  levelCount: number,
): TextureAsset {
  return {
    kind: 'texture',
    format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
    colorSpace: srgb ? 'srgb' : 'linear',
    shape: { viewDimension: '2d', extent: { width, height } },
    mips: levelCount === 1 ? { kind: 'none' } : { kind: 'packed', levelCount },
    data,
  };
}

/** Fast texture pack directly from flat linear RGBA Float32Array via `@forgeax/modeling-kernel`. */
export function packFloat32Texture(
  width: number,
  height: number,
  values: Float32Array,
  options: TextureOptions = {},
  content: 'color' | 'normal' | 'id' = 'color',
): Result<TextureAsset, ModelingError> {
  const w = requireSize('width', width);
  if (!w.ok) return w;
  const h = requireSize('height', height);
  if (!h.ok) return h;
  const srgb = options.colorSpace === 'srgb';
  const wantMips = options.mips !== false;
  if (wantMips && content === 'color' && options.alphaCutoff !== undefined) {
    const base = rustTexPackFloat32(width, height, values, { srgb, wantMips: false, content });
    if (!base.ok) return err(kernelErrorToModelingError(base.error));
    const chain = rustTexMipChain(width, height, base.value.data, {
      layout: 'mask',
      srgb,
      alphaCutoff: options.alphaCutoff,
    });
    if (!chain.ok) return err(kernelErrorToModelingError(chain.error));
    return ok(packedAsset(width, height, srgb, chain.value.data, chain.value.levels.length));
  }
  const packed = rustTexPackFloat32(width, height, values, { srgb, wantMips, content });
  if (!packed.ok) return err(kernelErrorToModelingError(packed.error));
  return ok(packedAsset(width, height, srgb, packed.value.data, packed.value.levelCount));
}

/** Pack per-texel colors into a texture; `texel(x, y)` returns linear RGBA. */
export function textureFrom(
  width: number,
  height: number,
  texel: (x: number, y: number) => Rgba,
  options: TextureOptions = {},
): Result<TextureAsset, ModelingError> {
  const w = requireSize('width', width);
  if (!w.ok) return w;
  const h = requireSize('height', height);
  if (!h.ok) return h;
  const values = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) values.set(texel(x, y), (y * width + x) * 4);
  }
  return packFloat32Texture(width, height, values, options, 'color');
}

/**
 * A material-ID texture (sRGB palette colors): its mips point-sample level 0, so every
 * level holds only the IDs of level 0; a box filter would blend neighbouring IDs into
 * colors that match no slot.
 * @internal
 */
export function idTexture(
  width: number,
  height: number,
  texel: (x: number, y: number) => Rgba,
  mips: boolean,
): Result<TextureAsset, ModelingError> {
  const w = requireSize('width', width);
  if (!w.ok) return w;
  const h = requireSize('height', height);
  if (!h.ok) return h;
  const values = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) values.set(texel(x, y), (y * width + x) * 4);
  }
  return packFloat32Texture(width, height, values, { colorSpace: 'srgb', mips }, 'id');
}

// ---- noise ----------------------------------------------------------------------------

/** Hash of an integer lattice point and seed to [0, 1). */
export function hash2(x: number, y: number, seed = 0): number {
  let h =
    Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const smooth = (t: number) => t * t * (3 - 2 * t);
const wrap = (i: number, n: number) => ((i % n) + n) % n;

/** Tileable value noise with `period` lattice cells per tile, at tile coordinates in [0, 1). */
export function valueNoise(u: number, v: number, period: number, seed = 0): number {
  const x = u * period;
  const y = v * period;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = smooth(x - ix);
  const fy = smooth(y - iy);
  const at = (i: number, j: number) => hash2(wrap(i, period), wrap(j, period), seed);
  const a = at(ix, iy) + (at(ix + 1, iy) - at(ix, iy)) * fx;
  const b = at(ix, iy + 1) + (at(ix + 1, iy + 1) - at(ix, iy + 1)) * fx;
  return a + (b - a) * fy;
}

/** Sum of octaves of value noise, normalized to [0, 1]. */
export function fractalNoise(
  u: number,
  v: number,
  period: number,
  octaves: number,
  seed = 0,
): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let p = period;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise(u, v, p, seed + o * 101);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

/** Tangent-space normal map from unit normals per texel (each mip level renormalized). */
export function normalTexture(
  width: number,
  height: number,
  normalAt: (x: number, y: number) => readonly [number, number, number],
  options: Pick<TextureOptions, 'mips'> = {},
): Result<TextureAsset, ModelingError> {
  const w = requireSize('width', width);
  if (!w.ok) return w;
  const h = requireSize('height', height);
  if (!h.ok) return h;
  const values = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [nx, ny, nz] = normalAt(x, y);
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      values.set(
        [(nx / len) * 0.5 + 0.5, (ny / len) * 0.5 + 0.5, (nz / len) * 0.5 + 0.5, 1],
        (y * width + x) * 4,
      );
    }
  }
  return packFloat32Texture(width, height, values, options, 'normal');
}

/**
 * Tangent-space normal map (glTF convention: +X right, +Y toward increasing v) from a
 * tileable height field in texels; `strength` scales the slope.
 */
export function normalFromHeight(
  width: number,
  height: number,
  heightAt: (x: number, y: number) => number,
  strength: number,
  options: Pick<TextureOptions, 'mips'> = {},
): Result<TextureAsset, ModelingError> {
  const w = requireSize('width', width);
  if (!w.ok) return w;
  const h0 = requireSize('height', height);
  if (!h0.ok) return h0;
  const field = new Float64Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) field[y * width + x] = heightAt(x, y);
  const packed = rustTexNormalFromHeight(width, height, field, strength, options.mips !== false);
  if (!packed.ok) return err(kernelErrorToModelingError(packed.error));
  return ok(packedAsset(width, height, false, packed.value.data, packed.value.levelCount));
}

// ---- raster ---------------------------------------------------------------------------

/** Coverage in [0, 1] per texel of a region drawn into `rect` = [x0, y0, x1, y1] (region units). */
export function coverage(
  input: RegionInput,
  width: number,
  height: number,
  rect: readonly [number, number, number, number],
  supersample = 4,
): Float32Array {
  const region: Region2 = toRegion(input);
  const ringOffsets: number[] = [0];
  const pts: number[] = [];
  let pointCount = 0;
  for (const shape of region) {
    for (const ring of [shape.outer, ...(shape.holes ?? [])]) {
      for (const p of ring) {
        pts.push(p[0], p[1]);
        pointCount++;
      }
      ringOffsets.push(pointCount);
    }
  }
  const raster = rustTexCoverage(width, height, {
    ringOffsets: Uint32Array.from(ringOffsets),
    pointsXy: Float64Array.from(pts),
    rect,
    supersample,
  });
  if (!raster.ok) throw kernelErrorToModelingError(raster.error);
  return raster.value;
}

export interface DecalLayer {
  readonly region: RegionInput;
  /** Linear RGBA; alpha scales the layer's coverage. */
  readonly color: Rgba;
}

export interface DecalTextureOptions extends TextureOptions {
  readonly width: number;
  readonly height: number;
  /** Linear RGBA under every layer. */
  readonly background: Rgba;
  /** Drawn in order, each over the previous ones. */
  readonly layers: readonly DecalLayer[];
  /** Region units covered by the texture (default [0, 0, 1, 1]: the normalized uv1 domain). */
  readonly rect?: readonly [number, number, number, number];
  /** Samples per texel side for coverage (default 4). */
  readonly supersample?: number;
}

/** A decal sheet: anti-aliased regions composited over a background (sRGB by default). */
export function decalTexture(options: DecalTextureOptions): Result<TextureAsset, ModelingError> {
  const w = requireSize('width', options.width);
  if (!w.ok) return w;
  const h = requireSize('height', options.height);
  if (!h.ok) return h;
  const rect = options.rect ?? [0, 0, 1, 1];
  const pixels = new Float32Array(options.width * options.height * 4);
  for (let i = 0; i < options.width * options.height; i++) pixels.set(options.background, i * 4);
  for (const layer of options.layers) {
    const cover = coverage(
      layer.region,
      options.width,
      options.height,
      rect,
      options.supersample ?? 4,
    );
    for (let i = 0; i < cover.length; i++) {
      const a = Math.min(1, cover[i] as number) * layer.color[3];
      if (a === 0) continue;
      for (let k = 0; k < 3; k++) {
        pixels[i * 4 + k] =
          (pixels[i * 4 + k] as number) * (1 - a) + (layer.color[k] as number) * a;
      }
      pixels[i * 4 + 3] = (pixels[i * 4 + 3] as number) * (1 - a) + a;
    }
  }
  return packFloat32Texture(options.width, options.height, pixels, {
    colorSpace: options.colorSpace ?? 'srgb',
    ...(options.mips === undefined ? {} : { mips: options.mips }),
    ...(options.alphaCutoff === undefined ? {} : { alphaCutoff: options.alphaCutoff }),
  });
}

export interface StudioEnvironmentOptions {
  /** Equirect width (height is half; default 256). */
  readonly width?: number;
  /** Linear radiance of the soft boxes (default 6). */
  readonly softbox?: number;
  /** Linear radiance of the horizon walls (default 0.35). */
  readonly wall?: number;
  /** Linear radiance of the floor (default 0.06). */
  readonly floor?: number;
}

/**
 * A procedural HDR studio for image-based lighting (rgba16float equirect): a dark
 * floor, graded walls, a soft top light and two long soft boxes, so metals and clear
 * coats have something to reflect without an image file.
 */
export function studioEnvironment(
  options: StudioEnvironmentOptions = {},
): Result<EquirectAsset, ModelingError> {
  const width = options.width ?? 256;
  const w = requireSize('width', width);
  if (!w.ok) return w;
  const env = rustTexStudioEnvF16({
    width,
    ...(options.softbox === undefined ? {} : { softbox: options.softbox }),
    ...(options.wall === undefined ? {} : { wall: options.wall }),
    ...(options.floor === undefined ? {} : { floor: options.floor }),
  });
  if (!env.ok) return err(kernelErrorToModelingError(env.error));
  return ok({
    kind: 'equirect',
    width: env.value.width,
    height: env.value.height,
    format: 'rgba16float',
    colorSpace: 'linear',
    data: env.value.data,
  });
}

// ---- the mip filter: raw textures and block-compressed deliveries ----------

/**
 * Channel layout of a delivery texture: `normal` keeps tangent-space X and Y
 * (Z is rebuilt by the shader), `ormh` packs occlusion, roughness, metalness and height
 * (glTF order, linear), `color` is a base color in its own color space, `mask` is a
 * color whose alpha is an alpha-tested cutout keeping its coverage on every level.
 */
export type DeliveryLayout = 'normal' | 'ormh' | 'color' | 'mask';

export interface MipChainOptions {
  readonly layout: DeliveryLayout;
  /**
   * `ormh` only: the tangent-space normal map of the same surface and size. Each level's
   * roughness (G) is widened by the normal variance the level averages away (Toksvig:
   * the shortening of the mean normal), so distant bumps read rougher instead of
   * sparkling.
   */
  readonly roughnessFromNormal?: TextureAsset;
  /** `mask` only: the material's alpha cutoff (default 0.5). */
  readonly alphaCutoff?: number;
}

export interface MipChain {
  readonly layout: DeliveryLayout;
  readonly width: number;
  readonly height: number;
  /** Tight RGBA8 levels, level 0 first, each `max(1, size >> k)`. */
  readonly levels: readonly Uint8Array[];
  /** `rg` for normal maps: X in R, Y in G (B holds Z for uncompressed previews). */
  readonly channels: 'rg' | 'rgba';
  readonly colorSpace: 'srgb' | 'linear';
  /** Versioned filter policy; a change re-encodes every texture (part of the encode key). */
  readonly policy: string;
}

/** Bump on any change to the filtering below: it is part of every encode key. */
export const MIP_POLICY = {
  normal: 'normal-rg-renorm/1',
  ormh: 'ormh-box/1',
  ormhToksvig: 'ormh-box-toksvig/2',
  color: 'color-box-linear/1',
  mask: 'mask-coverage/1',
} as const;

/**
 * A single-channel r16unorm texture (the 16-bit height source) with the linear box
 * chain packed mip-major, so 16-bit maps share the one Rust mip filter.
 * @internal
 */
export function r16Texture(
  width: number,
  height: number,
  value: (x: number, y: number) => number,
  mips: boolean,
): TextureAsset {
  const values = new Float32Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) values[y * width + x] = value(x, y);
  const packed = rustTexR16Mips(width, height, values, mips);
  if (!packed.ok) throw kernelErrorToModelingError(packed.error);
  return {
    kind: 'texture',
    format: 'r16unorm',
    colorSpace: 'linear',
    shape: { viewDimension: '2d', extent: { width, height } },
    mips:
      packed.value.levelCount === 1
        ? { kind: 'none' }
        : { kind: 'packed', levelCount: packed.value.levelCount },
    data: packed.value.data,
  };
}

function level0(texture: TextureAsset, name: string): Result<Uint8Array, ModelingError> {
  const { width, height } = texture.shape.extent;
  if (
    texture.shape.viewDimension !== '2d' ||
    texture.encoding !== undefined ||
    (texture.format !== 'rgba8unorm' && texture.format !== 'rgba8unorm-srgb') ||
    texture.data.length < width * height * 4
  ) {
    return invalidArgument(
      `${name} is an unencoded 2d rgba8unorm(-srgb) texture with its level 0 texels`,
      { format: texture.format, encoding: texture.encoding, input: name },
    );
  }
  if (width % 4 !== 0 || height % 4 !== 0) {
    return invalidArgument(`${name} has a size divisible by 4 (block-compressed level 0)`, {
      width,
      height,
      input: name,
    });
  }
  return ok(texture.data.subarray(0, width * height * 4));
}

/**
 * Toksvig: a mean normal of length `len` widens a lobe of perceptual roughness `r`.
 * With alpha = r^2 and the matching Blinn-Phong power s = 2 / alpha^2 - 2, the
 * filtered power is s * len / (len + s * (1 - len)); returns its perceptual roughness.
 */
export function toksvigRoughness(r: number, len: number): number {
  const alpha = Math.max(r * r, 1e-4);
  const s = 2 / (alpha * alpha) - 2;
  const l = Math.max(1e-6, Math.min(1, len));
  const filtered = (s * l) / (l + s * (1 - l));
  return Math.min(1, Math.sqrt(Math.sqrt(2 / (filtered + 2))));
}

/**
 * The delivery mip chain of a baked or procedural texture, filtered in float from its
 * level 0 by the same Rust filter as every packed TextureAsset: normals average the unit
 * level-0 normals and renormalize every level; `ormh` and linear colors box-filter,
 * sRGB colors filter in linear light, masks keep their alpha-test coverage; with
 * `roughnessFromNormal` each `ormh` level widens its roughness by Toksvig. Encoders take
 * the levels as they are (`basisEncode({ levels })`), so no encoder filter shortens
 * normals.
 */
export function mipChain(
  texture: TextureAsset,
  options: MipChainOptions,
): Result<MipChain, ModelingError> {
  const { layout } = options;
  const bytes = level0(texture, layout);
  if (!bytes.ok) return bytes;
  if (options.roughnessFromNormal !== undefined && layout !== 'ormh') {
    return invalidArgument('roughnessFromNormal belongs to an ormh layout', {
      layout,
    });
  }
  const cutoff = options.alphaCutoff ?? 0.5;
  if (options.alphaCutoff !== undefined && (layout !== 'mask' || !(cutoff > 0 && cutoff < 1))) {
    return invalidArgument('alphaCutoff is in (0, 1) on a mask layout', {
      layout,
      alphaCutoff: options.alphaCutoff,
    });
  }
  const { width, height } = texture.shape.extent;
  const srgb = (layout === 'color' || layout === 'mask') && texture.colorSpace === 'srgb';
  let normalLevel0: Uint8Array | undefined;
  if (options.roughnessFromNormal !== undefined) {
    const n = options.roughnessFromNormal.shape.extent;
    if (n.width !== width || n.height !== height) {
      return invalidArgument('roughnessFromNormal has the ormh size', {
        ormh: [width, height],
        normal: [n.width, n.height],
      });
    }
    const normalBytes = level0(options.roughnessFromNormal, 'roughnessFromNormal');
    if (!normalBytes.ok) return normalBytes;
    normalLevel0 = normalBytes.value;
  }
  const chain = rustTexMipChain(width, height, bytes.value, {
    layout,
    srgb,
    alphaCutoff: cutoff,
    ...(normalLevel0 === undefined ? {} : { normalLevel0 }),
  });
  if (!chain.ok) return err(kernelErrorToModelingError(chain.error));
  return ok({
    layout,
    width,
    height,
    levels: chain.value.levels,
    channels: layout === 'normal' ? 'rg' : 'rgba',
    colorSpace: srgb ? 'srgb' : 'linear',
    policy:
      layout === 'ormh' && normalLevel0 !== undefined ? MIP_POLICY.ormhToksvig : MIP_POLICY[layout],
  });
}
