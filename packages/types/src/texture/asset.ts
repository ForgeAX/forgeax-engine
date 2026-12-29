/** Public sampled texture contract shared by producers and GPU consumers. */

/** Canonical face layer order for native `'cube'` textures. */
export const CUBE_TEXTURE_FACES = ['+X', '-X', '+Y', '-Y', '+Z', '-Z'] as const;
export type CubeTextureFace = (typeof CUBE_TEXTURE_FACES)[number];

export type TextureShape =
  | {
      readonly viewDimension: '2d';
      readonly extent: { readonly width: number; readonly height: number };
    }
  | {
      readonly viewDimension: '2d-array';
      readonly extent: { readonly width: number; readonly height: number; readonly layers: number };
    }
  | {
      readonly viewDimension: 'cube';
      readonly extent: { readonly width: number; readonly height: number; readonly layers: 6 };
    }
  | {
      readonly viewDimension: '3d';
      readonly extent: { readonly width: number; readonly height: number; readonly depth: number };
    };

export interface CustomTextureMipPolicy {
  readonly kind: 'custom';
  readonly levelCount: number;
}

export type TextureMipPolicy =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'generate';
      /**
       * Optional alpha-cutout coverage threshold in `(0, 1)`. When set on a 2D or 2D-array
       * RGBA texture, GPU mipmap generation preserves mip-0 alpha-test coverage at this cutoff
       * across generated mip levels and alpha-weights RGB to avoid dark cutout fringes.
       */
      readonly alphaCoverageThreshold?: number;
    }
  | { readonly kind: 'packed'; readonly levelCount: number };

/** One logical texture identity; shape and mips are the only dimension facts. */
export interface TextureAsset {
  readonly kind: 'texture';
  readonly shape: TextureShape;
  readonly format: GPUTextureFormat;
  readonly data: Uint8Array;
  /** Encoded source bytes. Omitted means native texel/block bytes in `format`.
   * The Renderer derives device-specific storage without replacing this source. */
  readonly encoding?: 'basis' | 'ktx2';
  readonly colorSpace: 'srgb' | 'linear';
  readonly mips: TextureMipPolicy;
  /**
   * Opt-in for the Renderer's `textureMipSkip` option: a packed 2D or 2D-array
   * chain may start below its authored base level on the GPU. Leave unset for
   * lookup tables, texel-addressed data and any texture whose texel extent is
   * part of its meaning. Omitted means the full authored chain is uploaded.
   */
  readonly skippableMips?: boolean;
}
