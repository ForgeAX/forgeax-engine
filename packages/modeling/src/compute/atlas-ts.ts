import { err, ok, type Result, type TextureAsset } from '@forgeax/engine-types';
import {
  dilateAtlasRust,
  rustAtlasBleedReport,
  rustAtlasDilateF64,
} from '@forgeax/modeling-kernel';
import { type ModelingError, modelingError } from '../errors';

/**
 * Shared 2D UV atlas operators: owner-aware chart dilation (nearest/ring gutter fill),
 * mip-bleed verification, and standalone TextureAsset atlas dilation.
 * All dilation and mip-bleed math executes in the Rust kernel (`@forgeax/modeling-kernel`).
 */
export interface AtlasGrid {
  readonly w: number;
  readonly h: number;
  readonly u: boolean;
  readonly v: boolean;
}

/** An owner / source sentinel for an empty gutter texel. */
export const UNOWNED = -1;
/** An owner sentinel for a texel bordered by more than one chart. */
export const MIXED = -2;

export function atlasNeighbor(x: number, y: number, grid: AtlasGrid): number {
  let xi = x;
  let yi = y;
  if (xi < 0 || xi >= grid.w) {
    if (!grid.u) return -1;
    xi = ((xi % grid.w) + grid.w) % grid.w;
  }
  if (yi < 0 || yi >= grid.h) {
    if (!grid.v) return -1;
    yi = ((yi % grid.h) + grid.h) % grid.h;
  }
  return yi * grid.w + xi;
}

/**
 * Dilate encoded texels into `gutter` rings of empty texels via the Rust kernel.
 */
export function dilate(
  kinds: readonly string[],
  values: readonly (Float32Array | Float64Array)[],
  covered: Uint8Array,
  owner: Int32Array,
  frame: Int32Array,
  grid: AtlasGrid,
  gutter: number,
): void {
  if (grid.w <= 0 || grid.h <= 0 || gutter <= 0 || values.length === 0) return;
  const categorical = kinds.map((k) => k === 'materialId');
  const allF32 = values.every((v) => v instanceof Float32Array);
  if (allF32) {
    const res = dilateAtlasRust({
      width: grid.w,
      height: grid.h,
      wrapU: grid.u,
      wrapV: grid.v,
      gutter,
      buffers: values as readonly Float32Array[],
      categorical,
      covered,
      owner,
      frame,
    });
    if (!res.ok) throw new Error(res.error.reason);
    return;
  }
  const f64Bufs = values.map((v) => (v instanceof Float64Array ? v : Float64Array.from(v)));
  const res = rustAtlasDilateF64({
    width: grid.w,
    height: grid.h,
    wrapU: grid.u,
    wrapV: grid.v,
    gutter,
    categorical,
    buffers: f64Bufs,
    covered,
    owner,
    frame,
  });
  if (!res.ok) throw new Error(res.error.reason);
  for (let i = 0; i < values.length; i++) {
    const dst = values[i];
    const src = f64Bufs[i];
    if (dst !== undefined && src !== undefined && dst !== src) dst.set(src);
  }
}

/**
 * Mip bleed (V4): per level 1.., the 2^level blocks of the box mip chain that hold a
 * chart texel and also a texel of another chart, a mixed gutter texel or background.
 */
export function mipBleed(owner: Int32Array, chart: Uint8Array, grid: AtlasGrid): number[] {
  const res = rustAtlasBleedReport(owner, chart, grid.w, grid.h, grid.u, grid.v);
  if (!res.ok) throw new Error(res.error.reason);
  return [...res.value.levels];
}

export interface AtlasBleedReport {
  readonly levels: readonly number[];
  readonly protectMip: number;
  readonly protectedBleed: number;
  readonly pass: boolean;
}

export interface DilateAtlasOptions {
  readonly textures: Readonly<Record<string, TextureAsset>>;
  /** Covered chart mask (1 = chart texel, 0 = empty gutter). Defaults to alpha > 0 of the first texture. */
  readonly mask?: Uint8Array;
  /** Per-texel chart owner id (-1 for uncovered gutter). Defaults to 0 where covered. */
  readonly owner?: Int32Array;
  /** Per-texel fine source frame id (-1 for uncovered gutter). Defaults to `owner`. */
  readonly frame?: Int32Array;
  /** Map names whose borders stay crisp without neighbor averaging (e.g. `['materialId']`). */
  readonly categorical?: readonly string[];
  /** Gutter width in texels, or `'fill'` (default). */
  readonly gutter?: number | 'fill';
  /** Periodic UV wrapping along atlas edges. */
  readonly wrap?: { readonly u?: boolean; readonly v?: boolean };
  /** Lowest mip levels checked for bleed (default: level of 128 texels). */
  readonly protectMip?: number;
  /** Generate packed mips on outputs (default preserves each input texture's mips setting). */
  readonly mips?: boolean;
  /** Alpha cutoff for opacity-style mip preservation (default unused). */
  readonly alphaCutoff?: number;
  /** Execution backend selector (retained for API compatibility; CPU dilation runs in Rust). */
  readonly backend?: 'auto' | 'rust' | 'ts';
}

export interface DilateAtlasResult {
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly bleed: AtlasBleedReport;
  readonly backend: 'ts' | 'rust' | 'webgpu';
}

export function atlasBleedReport(
  owner: Int32Array,
  chart: Uint8Array,
  grid: AtlasGrid,
  protectMip?: number,
): AtlasBleedReport {
  const res = rustAtlasBleedReport(owner, chart, grid.w, grid.h, grid.u, grid.v, protectMip);
  if (!res.ok) throw new Error(res.error.reason);
  return res.value;
}

/** Validate and normalize inputs for `dilateAtlas` / `dilateAtlasWithGpu`. */
export function prepareAtlasDilation(options: DilateAtlasOptions): Result<
  {
    readonly entries: readonly (readonly [string, TextureAsset])[];
    readonly grid: AtlasGrid;
    readonly mask: Uint8Array;
    readonly owner: Int32Array;
    readonly frame: Int32Array;
    readonly gutter: number;
    readonly protectMip: number;
    readonly categorical: ReadonlySet<string>;
  },
  ModelingError
> {
  const entries = Object.entries(options.textures);
  if (entries.length === 0) {
    return err(
      modelingError(
        'model-invalid-argument',
        'dilateAtlas expects at least one 2d TextureAsset',
        {},
      ),
    );
  }
  const first = entries[0]?.[1] as TextureAsset;
  const w = first.shape.extent.width;
  const h = first.shape.extent.height;
  if (!(w >= 1 && h >= 1) || first.shape.viewDimension !== '2d') {
    return err(
      modelingError('model-invalid-argument', 'every atlas texture is a non-empty 2d texture', {
        width: w,
        height: h,
        viewDimension: first.shape.viewDimension,
      }),
    );
  }
  const texels = w * h;
  for (const [name, tex] of entries) {
    if (
      tex.shape.viewDimension !== '2d' ||
      tex.shape.extent.width !== w ||
      tex.shape.extent.height !== h
    ) {
      return err(
        modelingError(
          'model-invalid-argument',
          'all textures in dilateAtlas share the same 2d dimensions',
          { name, expected: [w, h], actual: [tex.shape.extent.width, tex.shape.extent.height] },
        ),
      );
    }
    const bytesPerTexel = tex.format === 'r16unorm' ? 2 : 4;
    if (
      (tex.format !== 'rgba8unorm' &&
        tex.format !== 'rgba8unorm-srgb' &&
        tex.format !== 'r16unorm') ||
      tex.data.length < texels * bytesPerTexel
    ) {
      return err(
        modelingError(
          'model-invalid-argument',
          'dilateAtlas supports rgba8unorm, rgba8unorm-srgb, or r16unorm level-0 buffers',
          { name, format: tex.format, bytes: tex.data.length },
        ),
      );
    }
  }
  const gutter =
    options.gutter === undefined || options.gutter === 'fill'
      ? Math.max(w, h)
      : Math.floor(options.gutter);
  if (
    options.gutter !== undefined &&
    options.gutter !== 'fill' &&
    (!Number.isFinite(options.gutter) || options.gutter < 0)
  ) {
    return err(
      modelingError('model-invalid-argument', "gutter is 'fill' or a non-negative integer", {
        gutter: options.gutter,
      }),
    );
  }
  if (options.mask !== undefined && options.mask.length !== texels) {
    return err(
      modelingError('model-invalid-argument', 'mask length matches width * height', {
        expected: texels,
        actual: options.mask.length,
      }),
    );
  }
  if (options.owner !== undefined && options.owner.length !== texels) {
    return err(
      modelingError('model-invalid-argument', 'owner length matches width * height', {
        expected: texels,
        actual: options.owner.length,
      }),
    );
  }
  if (options.frame !== undefined && options.frame.length !== texels) {
    return err(
      modelingError('model-invalid-argument', 'frame length matches width * height', {
        expected: texels,
        actual: options.frame.length,
      }),
    );
  }
  const mask = new Uint8Array(texels);
  if (options.mask !== undefined) {
    for (let i = 0; i < texels; i++) mask[i] = (options.mask[i] as number) !== 0 ? 1 : 0;
  } else if (options.owner !== undefined) {
    for (let i = 0; i < texels; i++) mask[i] = (options.owner[i] as number) >= 0 ? 1 : 0;
  } else if (first.format === 'r16unorm') {
    const view = new Uint16Array(first.data.buffer, first.data.byteOffset, texels);
    for (let i = 0; i < texels; i++) mask[i] = (view[i] as number) > 0 ? 1 : 0;
  } else {
    for (let i = 0; i < texels; i++) mask[i] = (first.data[i * 4 + 3] as number) > 0 ? 1 : 0;
  }
  const owner = new Int32Array(texels);
  for (let i = 0; i < texels; i++) {
    owner[i] =
      mask[i] === 1
        ? options.owner !== undefined
          ? Math.max(0, options.owner[i] as number)
          : 0
        : UNOWNED;
  }
  const frame = new Int32Array(texels);
  for (let i = 0; i < texels; i++) {
    frame[i] =
      mask[i] === 1
        ? options.frame !== undefined
          ? Math.max(0, options.frame[i] as number)
          : (owner[i] as number)
        : UNOWNED;
  }
  const grid: AtlasGrid = {
    w,
    h,
    u: options.wrap?.u === true,
    v: options.wrap?.v === true,
  };
  let protectMip = options.protectMip;
  if (protectMip === undefined) {
    const minSide = Math.min(w, h);
    protectMip = 0;
    while (minSide / (1 << (protectMip + 1)) >= 128) protectMip++;
  }
  const categorical = new Set(options.categorical ?? ['materialId']);
  return ok({ entries, grid, mask, owner, frame, gutter, protectMip, categorical });
}
