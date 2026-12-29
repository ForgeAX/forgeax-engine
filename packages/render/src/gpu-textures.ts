import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import {
  AssetError,
  type AssetGuid,
  type AssetHandle,
  err,
  type GeneratedTextureDescriptor,
  type GpuTextureAsset,
  type MaterialError,
  type MaterialTextureCoordinates,
  type MaterialTextureValue,
  numMipLevels,
  ok,
  type Result,
  type TextureGenerationPass,
  type TextureGenerationRead,
  type TextureGeneratorAsset,
} from '@forgeax/engine-types';

/** Minimal asset-registry capability required by `GpuTextures` helpers. */
export type GpuTextureAssetsLike = Pick<AssetRegistry, 'create' | 'release' | 'guidOf'>;

/** Live GPU procedural texture graph handles created by `GpuTextures.createGraph`. */
export interface GpuTextureGraph<Outputs extends string = string> {
  readonly generator: AssetHandle<'texture-generator'>;
  readonly outputs: Readonly<Record<Outputs, AssetHandle<'gpu-texture'>>>;
  /** Releases all created `gpu-texture` outputs and their owning `texture-generator`. Idempotent. */
  dispose(): void;
}

/** Optional shared sampler, UV coordinate transform, and scale overrides for `GpuTextures.pbrBindings`. */
export interface GpuPbrMaterialBindingsOptions {
  /** Shared sampler bound to `albedo`, `normal`, and `orm` slots. */
  readonly sampler?: AssetGuid | AssetHandle<'sampler'> | string | undefined;
  /** UV coordinate set index applied across all bound slots. */
  readonly set?: number | undefined;
  /** Uniform UV scale (`[u, v]`) applied across all bound slots. */
  readonly scale?: readonly [number, number] | undefined;
  /** Uniform UV offset (`[u, v]`) applied across all bound slots. */
  readonly offset?: readonly [number, number] | undefined;
  /** Uniform UV rotation in radians applied across all bound slots. */
  readonly rotation?: number | undefined;
  /** Optional tangent-space normal scale (`[x, y]`) passed through to `Materials.standard`. */
  readonly normalScale?: readonly [number, number] | undefined;
  /** Optional ambient occlusion strength (`[0, 1]`) passed through to `Materials.standard`. */
  readonly occlusionStrength?: number | undefined;
}

/**
 * Standard PBR slot bindings produced by `GpuTextures.pbrBindings` for direct spread into
 * `Materials.standard` or `Materials.surface`. Always sets `roughness: 1` and `metallic: 1`
 * so the packed ORM channels (`R = AO`, `G = Roughness`, `B = Metallic`) pass through unscaled.
 */
export interface GpuPbrMaterialBindings {
  readonly roughness: 1;
  readonly metallic: 1;
  readonly baseColorTexture: AssetHandle<'gpu-texture'> | MaterialTextureValue;
  readonly normalTexture: AssetHandle<'gpu-texture'> | MaterialTextureValue;
  readonly metallicRoughnessTexture: AssetHandle<'gpu-texture'> | MaterialTextureValue;
  readonly occlusionTexture: AssetHandle<'gpu-texture'> | MaterialTextureValue;
  readonly normalScale?: readonly [number, number];
  readonly occlusionStrength?: number;
}

/** Live GPU-baked PBR material texture set created by `GpuTextures.bakePbr`. */
export interface GpuPbrTextureSet {
  readonly generator: AssetHandle<'texture-generator'>;
  /** Seamless sRGB base-color texture with full GPU mipmap chain. */
  readonly albedo: AssetHandle<'gpu-texture'>;
  /** Seamless linear tangent-space normal map (OpenGL +Y, Toksvig-filtered when enabled). */
  readonly normal: AssetHandle<'gpu-texture'>;
  /** Seamless linear packed ORM map (`R = AO`, `G = Roughness`, `B = Metallic`). */
  readonly orm: AssetHandle<'gpu-texture'>;
  /** Optional linear `rgba16float` height/mask texture published when `keepHeight: true`. */
  readonly height?: AssetHandle<'gpu-texture'> | undefined;
  /** Releases all created `gpu-texture` outputs and their owning `texture-generator`. Idempotent. */
  dispose(): void;
}

/** Named studio softbox lighting presets for `GpuTextures.bakeStudioEnvironment`. */
export type GpuStudioEnvironmentPreset =
  | 'studio'
  | 'atelier'
  | 'jewelry'
  | 'warm-gallery'
  | 'cool-lab'
  | 'product-strip';

/**
 * Custom directional studio softbox / strip light card or dark negative-fill flag for
 * `GpuTextures.bakeStudioEnvironment` (up to 8 cards per environment).
 */
export interface GpuStudioLightCard {
  /** Horizontal azimuth angle in radians around the Y axis. */
  readonly azimuthRad: number;
  /** Vertical elevation angle in radians (`[-PI/2, PI/2]`). */
  readonly elevationRad: number;
  /** Full angular width of the card in radians (`> 0`). */
  readonly widthRad: number;
  /** Full angular height of the card in radians (`> 0`). */
  readonly heightRad: number;
  /** Linear RGB radiance color (default `[1, 1, 1]`; ignored for negative-fill flags). */
  readonly color?: readonly [number, number, number] | undefined;
  /**
   * HDR radiance multiplier (`>= 0` adds softbox/strip light) or negative-fill attenuation
   * (`[-1, 0)` acts as a dark studio contrast flag multiplying backdrop by `1 + intensity`).
   */
  readonly intensity: number;
  /** Edge softness fraction in `(0, 1]` (`0.03` = crisp studio strip, `0.16` = softbox default). */
  readonly softness?: number | undefined;
}

/** Options for `GpuTextures.bakeStudioEnvironment` (100% GPU `rgba16float` HDR softbox IBL). */
export interface GpuStudioEnvironmentOptions {
  /** Named studio softbox preset. Default `'studio'`. */
  readonly preset?: GpuStudioEnvironmentPreset | undefined;
  /** Equirectangular width in pixels (`128..2048`, power of two). Default `512`. */
  readonly width?: number | undefined;
  /** Equirectangular height in pixels (`64..1024`, power of two). Default `width / 2`. */
  readonly height?: number | undefined;
  /** Linear RGB color of the primary key softbox. */
  readonly keyColor?: readonly [number, number, number] | undefined;
  /** HDR radiance intensity of the primary key softbox. */
  readonly keyIntensity?: number | undefined;
  /** Azimuth in radians for the primary key softbox. */
  readonly keyAzimuth?: number | undefined;
  /** Elevation in radians for the primary key softbox. */
  readonly keyElevation?: number | undefined;
  /** Linear RGB color of the opposite fill softbox. */
  readonly fillColor?: readonly [number, number, number] | undefined;
  /** HDR radiance intensity of the fill softbox. */
  readonly fillIntensity?: number | undefined;
  /** Linear RGB color of the rear rim softbox. */
  readonly rimColor?: readonly [number, number, number] | undefined;
  /** HDR radiance intensity of the rear rim softbox. */
  readonly rimIntensity?: number | undefined;
  /** Linear RGB color of the overhead strip softbox. */
  readonly overheadColor?: readonly [number, number, number] | undefined;
  /** HDR radiance intensity of the overhead strip softbox. */
  readonly overheadIntensity?: number | undefined;
  /** Linear RGB studio zenith dome color. */
  readonly zenithColor?: readonly [number, number, number] | undefined;
  /** Linear RGB studio horizon dome color. */
  readonly horizonColor?: readonly [number, number, number] | undefined;
  /** Linear RGB studio floor bounce color. */
  readonly floorColor?: readonly [number, number, number] | undefined;
  /** Strength `[0..1]` of dark studio flank contrast cards for metallic bevel contrast. */
  readonly darkFlagStrength?: number | undefined;
  /** Global linear HDR radiance multiplier. Default `1.0`. */
  readonly exposure?: number | undefined;
  /**
   * Optional custom studio light cards and dark negative-fill flags (up to 8).
   * Overrides any preset-provided cards when specified; omit to keep the preset default.
   */
  readonly cards?: readonly GpuStudioLightCard[] | undefined;
}

/** Supported pixel formats for `GpuTextures.bake2D`. */
export type GpuTexture2DFormat =
  | 'rgba8unorm'
  | 'rgba8unorm-srgb'
  | 'rgba16float'
  | 'r8unorm'
  | 'r16float'
  | 'r32float';

/** Supported linear scalar pixel formats for `GpuTextures.bakeScalar`. */
export type GpuTextureScalarFormat =
  | 'rgba8unorm'
  | 'rgba16float'
  | 'r8unorm'
  | 'r16float'
  | 'r32float';

/** Options for single-map GPU 2D RGBA baking (`GpuTextures.bake2D`). */
export interface GpuTexture2DOptions {
  /** Square resolution in pixels (`1..4096`) used when `width`/`height` are omitted. Default `256`. */
  readonly size?: number | undefined;
  /** Texture width in pixels (`1..4096`). Defaults to `size ?? 256`. */
  readonly width?: number | undefined;
  /** Texture height in pixels (`1..4096`). Defaults to `size ?? 256`. */
  readonly height?: number | undefined;
  /** Output format (`colorSpace` is derived automatically: `'srgb'` for `rgba8unorm-srgb`, `'linear'` otherwise). Default `'rgba8unorm'`. */
  readonly format?: GpuTexture2DFormat | undefined;
  /** Generate a full GPU mipmap chain. Default `true` (`false` for `r32float`). */
  readonly mips?: boolean | undefined;
  /**
   * Optional alpha-cutout coverage threshold in `(0, 1)` (requires `mips !== false` and an RGBA format).
   * When set, GPU mipmap generation preserves mip-0 alpha-test coverage across all mip levels and
   * alpha-weights RGB to prevent thin cutout strands (willow fronds, pine needles, grass) from
   * evaporating or acquiring dark halos at distance.
   */
  readonly alphaCoverageThreshold?: number | undefined;
  /** Sampler address mode when creating a default sampler handle. Default `'repeat'`. */
  readonly addressMode?: 'repeat' | 'clamp-to-edge' | 'mirror-repeat' | undefined;
  /** Optional caller-owned sampler handle to attach instead of creating a new sampler. */
  readonly sampler?: AssetHandle<'sampler'> | undefined;
  /**
   * Compact WGSL fragment source for the 2D texture. Accepts any of:
   * - a fragment body using `uv: vec2<f32>` (plus optional `params.*` and all `proc*` helpers from `procedural_v1`), returning `vec4<f32>`,
   * - a function `fn fs_tex(uv: vec2<f32>) -> vec4<f32> { ... }`, or
   * - a raw `@fragment fn <entry>(...) -> @location(0) vec4<f32>` entry point.
   */
  readonly wgsl: string;
  /** Uniform parameters available as `params.<name>` and live-updatable via `assets.update(res.generator, { values })`. */
  readonly params?: Readonly<Record<string, GpuPbrParamValue>> | undefined;
  /** Optional external texture inputs (GUID strings or asset handles with runtime GUIDs). */
  readonly inputs?:
    | Readonly<Record<string, string | AssetHandle<'texture' | 'gpu-texture'>>>
    | undefined;
}

/** Options for single-map GPU linear scalar/mask baking (`GpuTextures.bakeScalar`). */
export interface GpuTextureScalarOptions {
  /** Square resolution in pixels (`1..4096`) used when `width`/`height` are omitted. Default `256`. */
  readonly size?: number | undefined;
  /** Texture width in pixels (`1..4096`). Defaults to `size ?? 256`. */
  readonly width?: number | undefined;
  /** Texture height in pixels (`1..4096`). Defaults to `size ?? 256`. */
  readonly height?: number | undefined;
  /**
   * Linear output format. Default `'rgba8unorm'` writing `vec4<f32>(v, v, v, v)` so every PBR
   * scalar slot works regardless of whether it samples `.r`, `.g`, `.b`, or `.a`.
   */
  readonly format?: GpuTextureScalarFormat | undefined;
  /** Generate a full GPU mipmap chain. Default `true` (`false` for `r32float`). */
  readonly mips?: boolean | undefined;
  /** Sampler address mode when creating a default sampler handle. Default `'repeat'`. */
  readonly addressMode?: 'repeat' | 'clamp-to-edge' | 'mirror-repeat' | undefined;
  /** Optional caller-owned sampler handle to attach instead of creating a new sampler. */
  readonly sampler?: AssetHandle<'sampler'> | undefined;
  /**
   * Compact WGSL scalar expression/body. Accepts any of:
   * - a body using `uv: vec2<f32>` (plus optional `params.*` and all `proc*` helpers from `procedural_v1`), returning `f32`,
   * - a function `fn fs_scalar(uv: vec2<f32>) -> f32 { ... }`, or
   * - a raw `@fragment fn <entry>(...) -> @location(0) vec4<f32>` entry point.
   */
  readonly wgsl: string;
  /** Uniform parameters available as `params.<name>` and live-updatable via `assets.update(res.generator, { values })`. */
  readonly params?: Readonly<Record<string, GpuPbrParamValue>> | undefined;
  /** Optional external texture inputs (GUID strings or asset handles with runtime GUIDs). */
  readonly inputs?:
    | Readonly<Record<string, string | AssetHandle<'texture' | 'gpu-texture'>>>
    | undefined;
}

/** Live GPU-baked 2D texture result returned by `GpuTextures.bake2D` and `GpuTextures.bakeScalar`. */
export interface GpuTexture2DResult {
  readonly generator: AssetHandle<'texture-generator'>;
  /** Baked `gpu-texture` handle ready for direct binding on material slots. */
  readonly texture: AssetHandle<'gpu-texture'>;
  /** Alias for `texture` for ergonomic destructuring. */
  readonly handle: AssetHandle<'gpu-texture'>;
  /**
   * Matching GPU sampler handle configured with the requested `addressMode` (or the caller-supplied
   * `sampler`), when available on `assets`.
   */
  readonly sampler?: AssetHandle<'sampler'> | undefined;
  /** Releases the texture, any owned sampler, and the owning texture-generator. Idempotent. */
  dispose(): void;
}

/** Live GPU-baked HDR equirectangular studio environment created by `GpuTextures.bakeStudioEnvironment`. */
export interface GpuStudioEnvironment {
  readonly generator: AssetHandle<'texture-generator'>;
  /** Linear `rgba16float` equirectangular environment handle for `Skylight.generatedEquirect` / `SkyboxBackground.generatedEquirect`. */
  readonly equirect: AssetHandle<'gpu-texture'>;
  /** Releases the generated equirect texture and its owning generator. Idempotent. */
  dispose(): void;
}

/** Built-in Substance-style Slope Blur pass options (`forgeax::proc-slope-blur`). */
export interface GpuPbrSlopeBlurOptions {
  /** Erosion/buildup intensity (typical `0.15`–`1.2`). Default `0.35`. */
  readonly intensity?: number | undefined;
  /** `'min'` chips convex edges, `'max'` builds up, `'blur'` smears. Default `'min'`. */
  readonly mode?: 'min' | 'max' | 'blur' | undefined;
  /** Periodic noise frequency driving the slope gradient (integer >= 2). Default `12`. */
  readonly noiseScale?: number | undefined;
  /** Deterministic seed. Default `1`. */
  readonly seed?: number | undefined;
  /** Gradient march steps (`2..16`). Default `8`. */
  readonly samples?: number | undefined;
}

/** Built-in separable Gaussian or directional blur pass options (`forgeax::proc-blur`). */
export interface GpuPbrBlurOptions {
  /** Blur radius in texels. Default `2`. */
  readonly radius?: number | undefined;
  /** Half-kernel tap count (`1..16`). Default `6`. */
  readonly samples?: number | undefined;
  /** Omit for isotropic separable H+V Gaussian blur, or supply `[dx, dy]` for single-pass directional blur. */
  readonly direction?: readonly [number, number] | undefined;
}

/** Built-in multi-radius 8-direction horizon cavity AO options (`forgeax::proc-height-to-ao`). */
export interface GpuPbrAoOptions {
  /** Search radius normalized to 512px reference width. Default `10`. */
  readonly radius?: number | undefined;
  /** Cavity darkening multiplier. Default `1.25`. */
  readonly strength?: number | undefined;
  /** Height bias suppressing flat-surface self-occlusion. Default `0.008`. */
  readonly bias?: number | undefined;
}

/** Built-in multi-scale normal-to-curvature options (`forgeax::proc-normal-to-curvature`). */
export interface GpuPbrCurvatureOptions {
  /** Base divergence radius normalized to 512px reference width. Default `2`. */
  readonly radius?: number | undefined;
  /** Curvature contrast multiplier (`0.5` flat, `>0.5` convex wear, `<0.5` crevices). Default `1.4`. */
  readonly strength?: number | undefined;
}

/** Supported uniform parameter value for `GpuTextures.bakePbr`. */
export type GpuPbrParamValue =
  | number
  | readonly [number, number]
  | readonly [number, number, number]
  | readonly [number, number, number, number];

/** Specification for Substance height-first GPU PBR texture-set baking (`GpuTextures.bakePbr`). */
export interface GpuPbrTextureSpec {
  /** Square power-of-two resolution in pixels (`64..2048`). Default `512`. */
  readonly size?: number | undefined;
  /**
   * Height-first WGSL pass writing `vec4(height, mask1, mask2, mask3)` into `rgba16float`.
   * Write `fn fs_height(uv: vec2<f32>) -> vec4<f32>` (all `proc*` atoms and `params.*` are
   * injected automatically), or provide a raw `@fragment fn fs_height(...)` entry point.
   */
  readonly heightWgsl: string;
  /**
   * PBR colorize WGSL pass writing `albedo` (linear RGB into `rgba8unorm-srgb`) and `orm`
   * (`R=AO, G=Roughness, B=Metallic`). Write either:
   * - `fn fs_pbr(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrOut`,
   * - `fn fs_pbr_alpha(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrAlphaOut`, or
   * - a raw `@fragment fn fs_colorize(...)` entry point reading `heightTex`, `normalTex`, `aoTex`, `curvTex`.
   */
  readonly colorizeWgsl: string;
  /** Uniform parameters available as `params.<name>` and live-updatable via `assets.update(set.generator, { values })`. */
  readonly params?: Readonly<Record<string, GpuPbrParamValue>> | undefined;
  /** Optional Substance Slope Blur applied to `height` before normal/AO derivation. */
  readonly slopeBlur?: GpuPbrSlopeBlurOptions | false | undefined;
  /** Optional Gaussian (H+V) or directional blur applied to `height` after `slopeBlur`. */
  readonly blur?: GpuPbrBlurOptions | false | undefined;
  /** 3x3 Scharr height-to-normal strength normalized to 512px width. Default `2.2`. */
  readonly normalStrength?: number | undefined;
  /** Multi-radius horizon AO derived from height. Enabled by default; pass `false` to skip. */
  readonly ao?: GpuPbrAoOptions | false | undefined;
  /** Multi-scale normal curvature (`0.5` flat, `>0.5` convex wear, `<0.5` concave crevice). Enabled by default; pass `false` to skip. */
  readonly curvature?: GpuPbrCurvatureOptions | false | undefined;
  /** GPU Toksvig/LEADR co-mipmap chain for `normal` + `orm` conserving grazing specular variance. Default `true`. */
  readonly toksvigMips?: boolean | undefined;
  /** Publish the final filtered `rgba16float` height/mask map as `set.height` (e.g. for parallax displacement). Default `false`. */
  readonly keepHeight?: boolean | undefined;
  /**
   * Optional alpha-cutout coverage threshold in `(0, 1)` applied to the baked `albedo` mip chain
   * (e.g. for `fn fs_pbr_alpha` leaf/frond cards) so fine foliage stays lush across all mip levels.
   */
  readonly alphaCoverageThreshold?: number | undefined;
  /** Optional external texture inputs (GUID strings or asset handles with runtime GUIDs). */
  readonly inputs?:
    | Readonly<Record<string, string | AssetHandle<'texture' | 'gpu-texture'>>>
    | undefined;
}

const RESERVED_PBR_PARAMS = new Set([
  '_textureSize',
  '_textureLayer',
  'slopeBlurIntensity',
  'slopeBlurMode',
  'slopeBlurNoiseScale',
  'slopeBlurSeed',
  'slopeBlurSamples',
  'blurDir',
  'blurRadius',
  'blurSamples',
  'normalStrength',
  'aoRadius',
  'aoStrength',
  'aoBias',
  'curvatureRadius',
  'curvatureStrength',
]);

const RESERVED_SIMPLE_PARAMS = new Set(['_textureSize', '_textureLayer']);

const WGSL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function invalidPbrSpec(expected: string): Result<never, AssetError> {
  return err(
    new AssetError({
      code: 'asset-invalid-value',
      expected,
      hint: 'check GpuTextures.bakePbr size, params, inputs, and WGSL sources',
    }),
  );
}

function isPowerOfTwoInRange(size: number): boolean {
  return Number.isInteger(size) && size >= 64 && size <= 2048 && (size & (size - 1)) === 0;
}

function wgslLayoutForParamValue(
  value: GpuPbrParamValue,
): { readonly wgslType: string; readonly align: number; readonly size: number } | undefined {
  if (typeof value === 'number')
    return Number.isFinite(value) ? { wgslType: 'f32', align: 4, size: 4 } : undefined;
  if (!Array.isArray(value) || value.length < 2 || value.length > 4) return undefined;
  if (!value.every((n) => typeof n === 'number' && Number.isFinite(n))) return undefined;
  if (value.length === 2) return { wgslType: 'vec2<f32>', align: 8, size: 8 };
  if (value.length === 3) return { wgslType: 'vec3<f32>', align: 16, size: 12 };
  return { wgslType: 'vec4<f32>', align: 16, size: 16 };
}

function buildParamsStructWgsl(
  params: Readonly<Record<string, GpuPbrParamValue>> | undefined,
  reservedNames: ReadonlySet<string> = RESERVED_PBR_PARAMS,
): Result<string, AssetError> {
  const fields: string[] = ['  _textureSize : vec2<f32>,'];
  let offset = 8;
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      if (!WGSL_IDENT_RE.test(name) || reservedNames.has(name)) {
        return invalidPbrSpec(`a non-reserved WGSL identifier parameter name (${name})`);
      }
      const layout = wgslLayoutForParamValue(value);
      if (layout === undefined) {
        return invalidPbrSpec(`finite scalar or vec2..vec4 numeric value for params.${name}`);
      }
      offset = (offset + layout.align - 1) & ~(layout.align - 1);
      offset += layout.size;
      fields.push(`  ${name} : ${layout.wgslType},`);
    }
  }
  const rem = offset % 16;
  if (rem !== 0) {
    const padCount = (16 - rem) / 4;
    for (let i = 0; i < padCount; i++) fields.push(`  _fx_pad_${i} : f32,`);
  }
  return ok(
    `struct ProcBakeParams {\n${fields.join('\n')}\n};\n@group(0) @binding(0) var<uniform> params : ProcBakeParams;`,
  );
}

function resolveInputsRecord(
  assets: GpuTextureAssetsLike,
  inputs: Readonly<Record<string, string | AssetHandle<'texture' | 'gpu-texture'>>> | undefined,
): Result<Record<string, string>, AssetError> {
  const out: Record<string, string> = {};
  if (inputs === undefined) return ok(out);
  for (const [name, ref] of Object.entries(inputs)) {
    const guid = typeof ref === 'string' ? ref : assets.guidOf(ref);
    if (guid === undefined) {
      return invalidPbrSpec(`a GUID-backed texture input for '${name}'`);
    }
    out[name] = guid;
  }
  return ok(out);
}

function buildExternalInputBindings(
  inputNames: readonly string[],
  startBinding: number,
): { readonly wgsl: string; readonly reads: Record<string, TextureGenerationRead> } {
  const lines: string[] = [];
  const reads: Record<string, TextureGenerationRead> = {};
  for (let i = 0; i < inputNames.length; i++) {
    const name = inputNames[i] as string;
    lines.push(`@group(0) @binding(${startBinding + i}) var ${name} : texture_2d<f32>;`);
    reads[name] = { kind: 'input', name };
  }
  return { wgsl: lines.join('\n'), reads };
}

function wrapHeightPassWgsl(
  source: string,
  paramsStructWgsl: string,
  inputBindingsWgsl: string,
): { readonly wgsl: string; readonly fragmentEntry: string } {
  if (/@fragment\b/.test(source)) {
    return { wgsl: source, fragmentEntry: 'fs_height' };
  }
  const wgsl = [
    paramsStructWgsl,
    inputBindingsWgsl,
    source,
    `@fragment`,
    `fn _fx_proc_height_main(@builtin(position) _fx_pos : vec4<f32>) -> @location(0) vec4<f32> {`,
    `  let _fx_uv = _fx_pos.xy / max(params._textureSize, vec2<f32>(1.0));`,
    `  return fs_height(_fx_uv);`,
    `}`,
  ]
    .filter((s) => s.length > 0)
    .join('\n');
  return { wgsl, fragmentEntry: '_fx_proc_height_main' };
}

function wrapColorizePassWgsl(
  source: string,
  paramsStructWgsl: string,
  hasAo: boolean,
  hasCurv: boolean,
  inputNames: readonly string[],
): {
  readonly wgsl: string;
  readonly fragmentEntry: string;
  readonly reads: Record<string, TextureGenerationRead>;
} {
  const reads: Record<string, TextureGenerationRead> = {
    heightTex: { kind: 'local', name: 'height' },
    normalTex: { kind: 'local', name: 'normal' },
  };
  let nextBinding = 3;
  const headerLines = [
    paramsStructWgsl,
    '@group(0) @binding(1) var heightTex : texture_2d<f32>;',
    '@group(0) @binding(2) var normalTex : texture_2d<f32>;',
  ];
  if (hasAo) {
    headerLines.push(`@group(0) @binding(${nextBinding++}) var aoTex : texture_2d<f32>;`);
    reads.aoTex = { kind: 'local', name: 'ao_map' };
  }
  if (hasCurv) {
    headerLines.push(`@group(0) @binding(${nextBinding++}) var curvTex : texture_2d<f32>;`);
    reads.curvTex = { kind: 'local', name: 'curv_map' };
  }
  const extraInputs = buildExternalInputBindings(inputNames, nextBinding);
  if (extraInputs.wgsl.length > 0) headerLines.push(extraInputs.wgsl);
  Object.assign(reads, extraInputs.reads);

  if (/@fragment\b/.test(source)) {
    return { wgsl: source, fragmentEntry: 'fs_colorize', reads };
  }
  const usesAlpha = /\bfn\s+fs_pbr_alpha\s*\(/.test(source);
  const aoExpr = hasAo ? 'textureLoad(aoTex, _fx_p, 0).r' : '1.0';
  const curvExpr = hasCurv ? 'textureLoad(curvTex, _fx_p, 0).r' : '0.5';
  const structs = [
    'struct GpuPbrOut { albedo : vec3<f32>, ao : f32, roughness : f32, metallic : f32 };',
    'struct GpuPbrAlphaOut { albedo : vec4<f32>, ao : f32, roughness : f32, metallic : f32 };',
    'struct _FxColorizeMrtOut { @location(0) albedo : vec4<f32>, @location(1) orm : vec4<f32> };',
  ].join('\n');
  const albedoWrite = usesAlpha
    ? 'clamp(_fx_res.albedo, vec4<f32>(0.0), vec4<f32>(1.0))'
    : 'vec4<f32>(clamp(_fx_res.albedo, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0)';
  const callExpr = usesAlpha
    ? 'fs_pbr_alpha(_fx_uv, _fx_h, _fx_n, _fx_ao, _fx_curv)'
    : 'fs_pbr(_fx_uv, _fx_h, _fx_n, _fx_ao, _fx_curv)';
  const wgsl = [
    ...headerLines,
    structs,
    source,
    `@fragment`,
    `fn _fx_proc_colorize_main(@builtin(position) _fx_pos : vec4<f32>) -> _FxColorizeMrtOut {`,
    `  let _fx_p = vec2<i32>(_fx_pos.xy);`,
    `  let _fx_uv = _fx_pos.xy / max(params._textureSize, vec2<f32>(1.0));`,
    `  let _fx_h = textureLoad(heightTex, _fx_p, 0);`,
    `  let _fx_n = normalize(textureLoad(normalTex, _fx_p, 0).xyz * 2.0 - vec3<f32>(1.0));`,
    `  let _fx_ao = ${aoExpr};`,
    `  let _fx_curv = ${curvExpr};`,
    `  let _fx_res = ${callExpr};`,
    `  var _fx_out : _FxColorizeMrtOut;`,
    `  _fx_out.albedo = ${albedoWrite};`,
    `  _fx_out.orm = vec4<f32>(clamp(_fx_res.ao, 0.0, 1.0), clamp(_fx_res.roughness, 0.04, 1.0), clamp(_fx_res.metallic, 0.0, 1.0), 1.0);`,
    `  return _fx_out;`,
    `}`,
  ].join('\n');
  return { wgsl, fragmentEntry: '_fx_proc_colorize_main', reads };
}

function appendHeightFilterPasses(
  spec: GpuPbrTextureSpec,
  shape2d: GeneratedTextureDescriptor['shape'],
  transient: Record<string, Pick<GeneratedTextureDescriptor, 'shape' | 'format'>>,
  values: Record<string, number | readonly number[]>,
  passes: TextureGenerationPass[],
): void {
  const slopeOpts = spec.slopeBlur ? spec.slopeBlur : undefined;
  const blurOpts = spec.blur ? spec.blur : undefined;
  let current = slopeOpts !== undefined || blurOpts !== undefined ? 'height_raw' : 'height';

  if (slopeOpts !== undefined) {
    const modeCode = slopeOpts.mode === 'max' ? 1 : slopeOpts.mode === 'blur' ? 2 : 0;
    values.slopeBlurIntensity = slopeOpts.intensity ?? 0.35;
    values.slopeBlurMode = modeCode;
    values.slopeBlurNoiseScale = slopeOpts.noiseScale ?? 12;
    values.slopeBlurSeed = slopeOpts.seed ?? 1;
    values.slopeBlurSamples = slopeOpts.samples ?? 8;
    const next = blurOpts !== undefined ? 'height_sloped' : 'height';
    if (next !== 'height') transient[next] = { shape: shape2d, format: 'rgba16float' };
    passes.push({
      kind: 'raster',
      program: { module: 'forgeax::proc-slope-blur', fragmentEntry: 'fs_slope_blur' },
      reads: { source: { kind: 'local', name: current } },
      writes: [next],
    });
    current = next;
  }

  if (blurOpts !== undefined) {
    values.blurRadius = blurOpts.radius ?? 2;
    values.blurSamples = blurOpts.samples ?? 6;
    if (blurOpts.direction !== undefined) {
      values.blurDir = [blurOpts.direction[0], blurOpts.direction[1]];
      passes.push({
        kind: 'raster',
        program: { module: 'forgeax::proc-blur', fragmentEntry: 'fs_blur' },
        reads: { source: { kind: 'local', name: current } },
        writes: ['height'],
      });
    } else {
      values.blurDir = [1, 0];
      transient.height_blur_h = { shape: shape2d, format: 'rgba16float' };
      passes.push(
        {
          kind: 'raster',
          program: { module: 'forgeax::proc-blur', fragmentEntry: 'fs_blur_h' },
          reads: { source: { kind: 'local', name: current } },
          writes: ['height_blur_h'],
        },
        {
          kind: 'raster',
          program: { module: 'forgeax::proc-blur', fragmentEntry: 'fs_blur_v' },
          reads: { source: { kind: 'local', name: 'height_blur_h' } },
          writes: ['height'],
        },
      );
    }
  }
}

function buildPbrOutputDescriptors(
  shape2d: GeneratedTextureDescriptor['shape'],
  keepHeight: boolean,
  useToksvig: boolean,
  mipLevels: number,
  alphaCoverageThreshold?: number,
): {
  outputs: Record<string, GeneratedTextureDescriptor>;
  transient: Record<string, Pick<GeneratedTextureDescriptor, 'shape' | 'format'>>;
} {
  const normalOrmMips: GeneratedTextureDescriptor['mips'] = useToksvig
    ? { kind: 'custom', levelCount: mipLevels }
    : { kind: 'generate' };
  const outputs: Record<string, GeneratedTextureDescriptor> = {
    albedo: {
      shape: shape2d,
      format: 'rgba8unorm-srgb',
      colorSpace: 'srgb',
      mips:
        alphaCoverageThreshold === undefined
          ? { kind: 'generate' }
          : { kind: 'generate', alphaCoverageThreshold },
    },
    normal: {
      shape: shape2d,
      format: 'rgba8unorm',
      colorSpace: 'linear',
      mips: normalOrmMips,
    },
    orm: {
      shape: shape2d,
      format: 'rgba8unorm',
      colorSpace: 'linear',
      mips: normalOrmMips,
    },
  };
  const transient: Record<string, Pick<GeneratedTextureDescriptor, 'shape' | 'format'>> = {};
  if (keepHeight) {
    outputs.height = {
      shape: shape2d,
      format: 'rgba16float',
      colorSpace: 'linear',
      mips: { kind: 'none' },
    };
  } else {
    transient.height = { shape: shape2d, format: 'rgba16float' };
  }
  return { outputs, transient };
}

function appendAoAndCurvaturePasses(
  spec: GpuPbrTextureSpec,
  shape2d: GeneratedTextureDescriptor['shape'],
  transient: Record<string, Pick<GeneratedTextureDescriptor, 'shape' | 'format'>>,
  values: Record<string, number | readonly number[]>,
  passes: TextureGenerationPass[],
): { hasAo: boolean; hasCurv: boolean } {
  const hasAo = spec.ao !== false;
  if (hasAo) {
    const aoOpts = typeof spec.ao === 'object' ? spec.ao : undefined;
    values.aoRadius = aoOpts?.radius ?? 10;
    values.aoStrength = aoOpts?.strength ?? 1.25;
    values.aoBias = aoOpts?.bias ?? 0.008;
    transient.ao_map = { shape: shape2d, format: 'r8unorm' };
    passes.push({
      kind: 'raster',
      program: { module: 'forgeax::proc-height-to-ao', fragmentEntry: 'fs_height_to_ao' },
      reads: { height: { kind: 'local', name: 'height' } },
      writes: ['ao_map'],
    });
  }

  const hasCurv = spec.curvature !== false;
  if (hasCurv) {
    const curvOpts = typeof spec.curvature === 'object' ? spec.curvature : undefined;
    values.curvatureRadius = curvOpts?.radius ?? 2;
    values.curvatureStrength = curvOpts?.strength ?? 1.4;
    transient.curv_map = { shape: shape2d, format: 'r8unorm' };
    passes.push({
      kind: 'raster',
      program: {
        module: 'forgeax::proc-normal-to-curvature',
        fragmentEntry: 'fs_normal_to_curvature',
      },
      reads: { normal: { kind: 'local', name: 'normal' } },
      writes: ['curv_map'],
    });
  }
  return { hasAo, hasCurv };
}

function appendToksvigMipPasses(mipLevels: number, passes: TextureGenerationPass[]): void {
  for (let mip = 1; mip < mipLevels; mip++) {
    passes.push({
      kind: 'raster',
      mipLevel: mip,
      program: { module: 'forgeax::proc-toksvig-mip', fragmentEntry: 'fs_toksvig_mip' },
      reads: {
        prevNormal: { kind: 'local', name: 'normal', mipLevel: mip - 1 },
        prevOrm: { kind: 'local', name: 'orm', mipLevel: mip - 1 },
      },
      writes: ['normal', 'orm'],
    });
  }
}

function buildPbrGeneratorRecipe(
  spec: GpuPbrTextureSpec,
  inputs: Record<string, string>,
): Result<TextureGeneratorAsset, AssetError> {
  const size = spec.size ?? 512;
  if (!isPowerOfTwoInRange(size)) {
    return invalidPbrSpec('power-of-two size in [64, 2048]');
  }
  if (spec.heightWgsl.trim().length === 0 || spec.colorizeWgsl.trim().length === 0) {
    return invalidPbrSpec('non-empty heightWgsl and colorizeWgsl');
  }
  const paramsStruct = buildParamsStructWgsl(spec.params);
  if (!paramsStruct.ok) return paramsStruct;

  if (
    spec.alphaCoverageThreshold !== undefined &&
    (!Number.isFinite(spec.alphaCoverageThreshold) ||
      spec.alphaCoverageThreshold <= 0 ||
      spec.alphaCoverageThreshold >= 1)
  ) {
    return invalidPbrSpec('alphaCoverageThreshold strictly in (0, 1)');
  }
  const shape2d: GeneratedTextureDescriptor['shape'] = {
    viewDimension: '2d',
    extent: { width: size, height: size },
  };
  const useToksvig = spec.toksvigMips !== false;
  const mipLevels = numMipLevels({ width: size, height: size });
  const { outputs, transient } = buildPbrOutputDescriptors(
    shape2d,
    spec.keepHeight === true,
    useToksvig,
    mipLevels,
    spec.alphaCoverageThreshold,
  );

  const hasFilters = Boolean(spec.slopeBlur) || Boolean(spec.blur);
  if (hasFilters) transient.height_raw = { shape: shape2d, format: 'rgba16float' };

  const values: Record<string, number | readonly number[]> = { ...(spec.params ?? {}) };
  values.normalStrength = spec.normalStrength ?? 2.2;

  const inputNames = Object.keys(inputs);
  const heightInputs = buildExternalInputBindings(inputNames, 1);
  const heightPass = wrapHeightPassWgsl(spec.heightWgsl, paramsStruct.value, heightInputs.wgsl);

  const passes: TextureGenerationPass[] = [
    {
      kind: 'raster',
      program: {
        module: 'forgeax::proc-height-inline',
        fragmentEntry: heightPass.fragmentEntry,
        wgsl: heightPass.wgsl,
      },
      reads: heightInputs.reads,
      writes: [hasFilters ? 'height_raw' : 'height'],
    },
  ];
  appendHeightFilterPasses(spec, shape2d, transient, values, passes);

  passes.push({
    kind: 'raster',
    program: { module: 'forgeax::proc-height-to-normal', fragmentEntry: 'fs_height_to_normal' },
    reads: { height: { kind: 'local', name: 'height' } },
    writes: ['normal'],
  });

  const { hasAo, hasCurv } = appendAoAndCurvaturePasses(spec, shape2d, transient, values, passes);

  const colorize = wrapColorizePassWgsl(
    spec.colorizeWgsl,
    paramsStruct.value,
    hasAo,
    hasCurv,
    inputNames,
  );
  passes.push({
    kind: 'raster',
    program: {
      module: 'forgeax::proc-colorize-inline',
      fragmentEntry: colorize.fragmentEntry,
      wgsl: colorize.wgsl,
    },
    reads: colorize.reads,
    writes: ['albedo', 'orm'],
  });

  if (useToksvig) appendToksvigMipPasses(mipLevels, passes);

  return ok({
    kind: 'texture-generator',
    values,
    inputs,
    outputs,
    transient,
    passes,
  });
}

function createGraph<Outputs extends string = string>(
  assets: GpuTextureAssetsLike,
  recipe: TextureGeneratorAsset,
): Result<GpuTextureGraph<Outputs>, AssetError | MaterialError> {
  const createdGen = assets.create(recipe);
  if (!createdGen.ok) return createdGen;
  const generator = createdGen.value;
  const generatorGuid = assets.guidOf(generator);
  if (generatorGuid === undefined) {
    assets.release(generator);
    return invalidPbrSpec('a runtime GUID assigned to the created texture-generator');
  }

  const outputs: Record<string, AssetHandle<'gpu-texture'>> = {};
  const createdOutputs: AssetHandle<'gpu-texture'>[] = [];
  for (const [name, descriptor] of Object.entries(recipe.outputs)) {
    const gpuAsset: GpuTextureAsset = {
      kind: 'gpu-texture',
      source: { kind: 'generated', generator: generatorGuid, output: name },
      ...descriptor,
    };
    const createdOut = assets.create(gpuAsset);
    if (!createdOut.ok) {
      for (const handle of createdOutputs) assets.release(handle);
      assets.release(generator);
      return createdOut;
    }
    outputs[name] = createdOut.value;
    createdOutputs.push(createdOut.value);
  }

  let disposed = false;
  return ok({
    generator,
    outputs: outputs as Readonly<Record<Outputs, AssetHandle<'gpu-texture'>>>,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const handle of createdOutputs) assets.release(handle);
      assets.release(generator);
    },
  });
}

function bakePbr(
  assets: GpuTextureAssetsLike,
  spec: GpuPbrTextureSpec,
): Result<GpuPbrTextureSet, AssetError | MaterialError> {
  const inputs = resolveInputsRecord(assets, spec.inputs);
  if (!inputs.ok) return inputs;
  const recipe = buildPbrGeneratorRecipe(spec, inputs.value);
  if (!recipe.ok) return recipe;
  const graph = createGraph<'albedo' | 'normal' | 'orm' | 'height'>(assets, recipe.value);
  if (!graph.ok) return graph;
  const { generator, outputs, dispose } = graph.value;
  return ok({
    generator,
    albedo: outputs.albedo,
    normal: outputs.normal,
    orm: outputs.orm,
    ...(outputs.height === undefined ? {} : { height: outputs.height }),
    dispose,
  });
}

function buildPbrCoordinates(
  options: GpuPbrMaterialBindingsOptions | undefined,
): MaterialTextureCoordinates | undefined {
  if (options === undefined) return undefined;
  const hasTransform =
    options.scale !== undefined || options.offset !== undefined || options.rotation !== undefined;
  if (options.set === undefined && !hasTransform) return undefined;
  const transform = hasTransform
    ? {
        ...(options.scale === undefined ? {} : { scale: options.scale }),
        ...(options.offset === undefined ? {} : { offset: options.offset }),
        ...(options.rotation === undefined ? {} : { rotation: options.rotation }),
      }
    : undefined;
  return {
    ...(options.set === undefined ? {} : { set: options.set }),
    ...(transform === undefined ? {} : { transform }),
  };
}

function buildPbrTextureSlot(
  texture: AssetHandle<'gpu-texture'>,
  sampler: GpuPbrMaterialBindingsOptions['sampler'],
  coordinates: MaterialTextureCoordinates | undefined,
): AssetHandle<'gpu-texture'> | MaterialTextureValue {
  if (sampler === undefined && coordinates === undefined) return texture;
  return {
    texture,
    ...(sampler === undefined ? {} : { sampler }),
    ...(coordinates === undefined ? {} : { coordinates }),
  };
}

function pbrBindings(
  set: Pick<GpuPbrTextureSet, 'albedo' | 'normal' | 'orm'>,
  options?: GpuPbrMaterialBindingsOptions,
): GpuPbrMaterialBindings {
  const coordinates = buildPbrCoordinates(options);
  const sampler = options?.sampler;
  const ormSlot = buildPbrTextureSlot(set.orm, sampler, coordinates);
  return {
    roughness: 1,
    metallic: 1,
    baseColorTexture: buildPbrTextureSlot(set.albedo, sampler, coordinates),
    normalTexture: buildPbrTextureSlot(set.normal, sampler, coordinates),
    metallicRoughnessTexture: ormSlot,
    occlusionTexture: ormSlot,
    ...(options?.normalScale === undefined ? {} : { normalScale: options.normalScale }),
    ...(options?.occlusionStrength === undefined
      ? {}
      : { occlusionStrength: options.occlusionStrength }),
  };
}

const MAX_STUDIO_LIGHT_CARDS = 8;

interface StudioPresetValues {
  readonly zenithColor: readonly [number, number, number];
  readonly horizonColor: readonly [number, number, number];
  readonly floorColor: readonly [number, number, number];
  readonly keyColor: readonly [number, number, number];
  readonly keyIntensity: number;
  readonly keyConfig: readonly [number, number, number, number];
  readonly fillColor: readonly [number, number, number];
  readonly fillIntensity: number;
  readonly fillConfig: readonly [number, number, number, number];
  readonly rimColor: readonly [number, number, number];
  readonly rimIntensity: number;
  readonly rimConfig: readonly [number, number, number, number];
  readonly overheadColor: readonly [number, number, number];
  readonly overheadIntensity: number;
  readonly overheadRadius: number;
  readonly overheadSoftness: number;
  readonly darkFlagStrength: number;
  readonly cards?: readonly GpuStudioLightCard[];
}

const STUDIO_ENV_PRESETS: Readonly<Record<GpuStudioEnvironmentPreset, StudioPresetValues>> = {
  studio: {
    zenithColor: [0.34, 0.37, 0.42],
    horizonColor: [0.22, 0.21, 0.2],
    floorColor: [0.06, 0.055, 0.05],
    keyColor: [1.0, 0.96, 0.9],
    keyIntensity: 6.5,
    keyConfig: [0.85, 0.58, 0.42, 0.32],
    fillColor: [0.76, 0.86, 1.0],
    fillIntensity: 2.6,
    fillConfig: [-1.75, 0.38, 0.55, 0.42],
    rimColor: [1.0, 0.93, 0.84],
    rimIntensity: 3.4,
    rimConfig: [-2.65, 0.48, 0.34, 0.26],
    overheadColor: [0.98, 0.99, 1.0],
    overheadIntensity: 4.2,
    overheadRadius: 0.72,
    overheadSoftness: 0.16,
    darkFlagStrength: 0.65,
  },
  atelier: {
    zenithColor: [0.28, 0.3, 0.34],
    horizonColor: [0.24, 0.2, 0.16],
    floorColor: [0.07, 0.055, 0.04],
    keyColor: [1.0, 0.9, 0.76],
    keyIntensity: 7.5,
    keyConfig: [0.95, 0.64, 0.38, 0.28],
    fillColor: [0.7, 0.82, 0.98],
    fillIntensity: 2.2,
    fillConfig: [-1.85, 0.42, 0.52, 0.38],
    rimColor: [1.0, 0.88, 0.72],
    rimIntensity: 3.8,
    rimConfig: [-2.55, 0.44, 0.3, 0.22],
    overheadColor: [1.0, 0.96, 0.9],
    overheadIntensity: 4.8,
    overheadRadius: 0.65,
    overheadSoftness: 0.14,
    darkFlagStrength: 0.78,
  },
  jewelry: {
    zenithColor: [0.2, 0.22, 0.27],
    horizonColor: [0.16, 0.16, 0.18],
    floorColor: [0.04, 0.04, 0.045],
    keyColor: [1.0, 0.98, 0.95],
    keyIntensity: 10.5,
    keyConfig: [0.78, 0.66, 0.32, 0.22],
    fillColor: [0.8, 0.9, 1.0],
    fillIntensity: 3.6,
    fillConfig: [-1.7, 0.48, 0.4, 0.26],
    rimColor: [1.0, 0.95, 0.88],
    rimIntensity: 6.2,
    rimConfig: [-2.6, 0.52, 0.26, 0.18],
    overheadColor: [1.0, 1.0, 1.0],
    overheadIntensity: 7.5,
    overheadRadius: 0.54,
    overheadSoftness: 0.1,
    darkFlagStrength: 0.9,
  },
  'warm-gallery': {
    zenithColor: [0.38, 0.35, 0.31],
    horizonColor: [0.3, 0.24, 0.18],
    floorColor: [0.09, 0.068, 0.048],
    keyColor: [1.0, 0.87, 0.7],
    keyIntensity: 6.2,
    keyConfig: [0.82, 0.55, 0.46, 0.34],
    fillColor: [0.88, 0.86, 0.84],
    fillIntensity: 2.3,
    fillConfig: [-1.8, 0.36, 0.56, 0.44],
    rimColor: [1.0, 0.84, 0.64],
    rimIntensity: 3.0,
    rimConfig: [-2.7, 0.46, 0.36, 0.28],
    overheadColor: [1.0, 0.92, 0.82],
    overheadIntensity: 3.8,
    overheadRadius: 0.78,
    overheadSoftness: 0.2,
    darkFlagStrength: 0.5,
  },
  'cool-lab': {
    zenithColor: [0.32, 0.39, 0.48],
    horizonColor: [0.22, 0.25, 0.29],
    floorColor: [0.055, 0.06, 0.07],
    keyColor: [0.92, 0.97, 1.0],
    keyIntensity: 6.8,
    keyConfig: [0.88, 0.6, 0.4, 0.3],
    fillColor: [0.7, 0.85, 1.0],
    fillIntensity: 3.1,
    fillConfig: [-1.75, 0.4, 0.52, 0.4],
    rimColor: [0.86, 0.94, 1.0],
    rimIntensity: 3.6,
    rimConfig: [-2.6, 0.5, 0.32, 0.24],
    overheadColor: [0.95, 0.98, 1.0],
    overheadIntensity: 5.0,
    overheadRadius: 0.68,
    overheadSoftness: 0.14,
    darkFlagStrength: 0.72,
  },
  'product-strip': {
    zenithColor: [0.14, 0.15, 0.18],
    horizonColor: [0.1, 0.105, 0.115],
    floorColor: [0.03, 0.032, 0.038],
    keyColor: [1.0, 0.98, 0.95],
    keyIntensity: 0,
    keyConfig: [0.9, 0.45, 0.3, 0.3],
    fillColor: [0.85, 0.92, 1.0],
    fillIntensity: 0.9,
    fillConfig: [-1.75, 0.35, 0.55, 0.4],
    rimColor: [1.0, 0.96, 0.9],
    rimIntensity: 0,
    rimConfig: [-2.65, 0.45, 0.3, 0.25],
    overheadColor: [1.0, 0.99, 0.97],
    overheadIntensity: 5.2,
    overheadRadius: 0.48,
    overheadSoftness: 0.06,
    darkFlagStrength: 0.85,
    cards: [
      {
        azimuthRad: 1.05,
        elevationRad: 0.18,
        widthRad: 0.22,
        heightRad: 1.45,
        color: [1.0, 0.98, 0.95],
        intensity: 11.0,
        softness: 0.04,
      },
      {
        azimuthRad: -1.15,
        elevationRad: 0.22,
        widthRad: 0.18,
        heightRad: 1.35,
        color: [0.86, 0.93, 1.0],
        intensity: 7.2,
        softness: 0.05,
      },
      {
        azimuthRad: -2.75,
        elevationRad: 0.35,
        widthRad: 0.45,
        heightRad: 0.95,
        color: [1.0, 0.95, 0.88],
        intensity: 6.5,
        softness: 0.06,
      },
      {
        azimuthRad: 0.42,
        elevationRad: 0.05,
        widthRad: 0.38,
        heightRad: 1.35,
        color: [0, 0, 0],
        intensity: -0.82,
        softness: 0.05,
      },
      {
        azimuthRad: -0.45,
        elevationRad: 0.05,
        widthRad: 0.38,
        heightRad: 1.35,
        color: [0, 0, 0],
        intensity: -0.82,
        softness: 0.05,
      },
    ],
  },
};

function isFiniteRgb(c: readonly [number, number, number]): boolean {
  return (
    c.length === 3 &&
    Number.isFinite(c[0]) &&
    Number.isFinite(c[1]) &&
    Number.isFinite(c[2]) &&
    c[0] >= 0 &&
    c[1] >= 0 &&
    c[2] >= 0
  );
}

function isPowerOfTwoInBounds(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max && (value & (value - 1)) === 0;
}

interface ResolvedStudioEnvValues {
  readonly zenithColor: readonly [number, number, number];
  readonly horizonColor: readonly [number, number, number];
  readonly floorColor: readonly [number, number, number];
  readonly keyColor: readonly [number, number, number];
  readonly fillColor: readonly [number, number, number];
  readonly rimColor: readonly [number, number, number];
  readonly overheadColor: readonly [number, number, number];
  readonly keyIntensity: number;
  readonly fillIntensity: number;
  readonly rimIntensity: number;
  readonly overheadIntensity: number;
  readonly keyAzimuth: number;
  readonly keyElevation: number;
  readonly darkFlagStrength: number;
  readonly exposure: number;
}

function resolveStudioEnvColors(
  options: GpuStudioEnvironmentOptions,
  preset: (typeof STUDIO_ENV_PRESETS)[GpuStudioEnvironmentPreset],
): Result<
  Pick<
    ResolvedStudioEnvValues,
    | 'zenithColor'
    | 'horizonColor'
    | 'floorColor'
    | 'keyColor'
    | 'fillColor'
    | 'rimColor'
    | 'overheadColor'
  >,
  AssetError
> {
  const colors = {
    zenithColor: options.zenithColor ?? preset.zenithColor,
    horizonColor: options.horizonColor ?? preset.horizonColor,
    floorColor: options.floorColor ?? preset.floorColor,
    keyColor: options.keyColor ?? preset.keyColor,
    fillColor: options.fillColor ?? preset.fillColor,
    rimColor: options.rimColor ?? preset.rimColor,
    overheadColor: options.overheadColor ?? preset.overheadColor,
  };
  for (const rgb of Object.values(colors)) {
    if (!isFiniteRgb(rgb)) {
      return invalidPbrSpec('non-negative finite linear RGB tuples for studio environment colors');
    }
  }
  return ok(colors);
}

function resolveStudioEnvScalars(
  options: GpuStudioEnvironmentOptions,
  preset: (typeof STUDIO_ENV_PRESETS)[GpuStudioEnvironmentPreset],
): Result<
  Pick<
    ResolvedStudioEnvValues,
    | 'keyIntensity'
    | 'fillIntensity'
    | 'rimIntensity'
    | 'overheadIntensity'
    | 'keyAzimuth'
    | 'keyElevation'
    | 'darkFlagStrength'
    | 'exposure'
  >,
  AssetError
> {
  const nonNegative = {
    keyIntensity: options.keyIntensity ?? preset.keyIntensity,
    fillIntensity: options.fillIntensity ?? preset.fillIntensity,
    rimIntensity: options.rimIntensity ?? preset.rimIntensity,
    overheadIntensity: options.overheadIntensity ?? preset.overheadIntensity,
    exposure: options.exposure ?? 1.0,
  };
  for (const val of Object.values(nonNegative)) {
    if (!Number.isFinite(val) || val < 0) {
      return invalidPbrSpec('finite non-negative intensities/exposure for studio environment');
    }
  }
  const keyAzimuth = options.keyAzimuth ?? preset.keyConfig[0];
  const keyElevation = options.keyElevation ?? preset.keyConfig[1];
  const darkFlagStrength = options.darkFlagStrength ?? preset.darkFlagStrength;
  if (
    !Number.isFinite(keyAzimuth) ||
    !Number.isFinite(keyElevation) ||
    !Number.isFinite(darkFlagStrength)
  ) {
    return invalidPbrSpec('finite angles and darkFlagStrength for studio environment');
  }
  return ok({ ...nonNegative, keyAzimuth, keyElevation, darkFlagStrength });
}

interface PackedStudioCards {
  readonly cardMeta: readonly [number, number, number, number];
  readonly cardColors: readonly number[];
  readonly cardConfigs: readonly number[];
  readonly cardSoftness: readonly number[];
}

function validateStudioLightCard(card: GpuStudioLightCard): Result<void, AssetError> {
  if (
    !Number.isFinite(card.azimuthRad) ||
    !Number.isFinite(card.elevationRad) ||
    !Number.isFinite(card.widthRad) ||
    card.widthRad <= 0 ||
    !Number.isFinite(card.heightRad) ||
    card.heightRad <= 0
  ) {
    return invalidPbrSpec(
      'finite azimuth/elevation and positive widthRad/heightRad on studio cards',
    );
  }
  if (!Number.isFinite(card.intensity) || card.intensity < -1) {
    return invalidPbrSpec('finite intensity >= -1 on studio cards (negative = dark flag)');
  }
  if (card.color !== undefined && !isFiniteRgb(card.color)) {
    return invalidPbrSpec('non-negative finite linear RGB color tuple on studio cards');
  }
  if (
    card.softness !== undefined &&
    (!Number.isFinite(card.softness) || card.softness <= 0 || card.softness > 1)
  ) {
    return invalidPbrSpec('finite softness in (0, 1] on studio cards');
  }
  return ok(undefined);
}

function packStudioEnvCards(
  cards: readonly GpuStudioLightCard[] | undefined,
): Result<PackedStudioCards, AssetError> {
  const list = cards ?? [];
  if (list.length > MAX_STUDIO_LIGHT_CARDS) {
    return invalidPbrSpec(`at most ${MAX_STUDIO_LIGHT_CARDS} studio light cards`);
  }
  const cardColors = new Array<number>(MAX_STUDIO_LIGHT_CARDS * 4).fill(0);
  const cardConfigs = new Array<number>(MAX_STUDIO_LIGHT_CARDS * 4).fill(0);
  const cardSoftness = new Array<number>(MAX_STUDIO_LIGHT_CARDS).fill(0.16);
  for (let i = 0; i < list.length; i++) {
    const card = list[i] as GpuStudioLightCard;
    const valid = validateStudioLightCard(card);
    if (!valid.ok) return valid;
    const rgb = card.color ?? [1, 1, 1];
    const base = i * 4;
    cardColors[base] = rgb[0];
    cardColors[base + 1] = rgb[1];
    cardColors[base + 2] = rgb[2];
    cardColors[base + 3] = card.intensity;
    cardConfigs[base] = card.azimuthRad;
    cardConfigs[base + 1] = card.elevationRad;
    cardConfigs[base + 2] = card.widthRad * 0.5;
    cardConfigs[base + 3] = card.heightRad * 0.5;
    cardSoftness[i] = card.softness ?? 0.16;
  }
  return ok({
    cardMeta: [list.length, 0, 0, 0],
    cardColors,
    cardConfigs,
    cardSoftness,
  });
}

function bakeStudioEnvironment(
  assets: GpuTextureAssetsLike,
  options: GpuStudioEnvironmentOptions = {},
): Result<GpuStudioEnvironment, AssetError | MaterialError> {
  const presetName = options.preset ?? 'studio';
  const preset = STUDIO_ENV_PRESETS[presetName];
  if (preset === undefined) {
    return invalidPbrSpec(`a valid studio environment preset (${String(presetName)})`);
  }
  const width = options.width ?? 512;
  const height = options.height ?? width / 2;
  if (!isPowerOfTwoInBounds(width, 128, 2048) || !isPowerOfTwoInBounds(height, 64, 1024)) {
    return invalidPbrSpec('power-of-two width in [128, 2048] and height in [64, 1024]');
  }
  const colorRes = resolveStudioEnvColors(options, preset);
  if (!colorRes.ok) return colorRes;
  const scalarRes = resolveStudioEnvScalars(options, preset);
  if (!scalarRes.ok) return scalarRes;
  const cardsRes = packStudioEnvCards(options.cards ?? preset.cards);
  if (!cardsRes.ok) return cardsRes;
  const c = colorRes.value;
  const s = scalarRes.value;
  const cards = cardsRes.value;

  const recipe: TextureGeneratorAsset = {
    kind: 'texture-generator',
    values: {
      zenithColor: [c.zenithColor[0], c.zenithColor[1], c.zenithColor[2], 1],
      horizonColor: [c.horizonColor[0], c.horizonColor[1], c.horizonColor[2], 1],
      floorColor: [c.floorColor[0], c.floorColor[1], c.floorColor[2], 1],
      keyColor: [c.keyColor[0], c.keyColor[1], c.keyColor[2], s.keyIntensity],
      keyConfig: [s.keyAzimuth, s.keyElevation, preset.keyConfig[2], preset.keyConfig[3]],
      fillColor: [c.fillColor[0], c.fillColor[1], c.fillColor[2], s.fillIntensity],
      fillConfig: [...preset.fillConfig],
      rimColor: [c.rimColor[0], c.rimColor[1], c.rimColor[2], s.rimIntensity],
      rimConfig: [...preset.rimConfig],
      overheadColor: [
        c.overheadColor[0],
        c.overheadColor[1],
        c.overheadColor[2],
        s.overheadIntensity,
      ],
      overheadConfig: [
        preset.overheadRadius,
        preset.overheadSoftness,
        s.darkFlagStrength,
        s.exposure,
      ],
      cardMeta: cards.cardMeta,
      cardColors: cards.cardColors,
      cardConfigs: cards.cardConfigs,
      cardSoftness: cards.cardSoftness,
    },
    inputs: {},
    outputs: {
      equirect: {
        shape: { viewDimension: '2d', extent: { width, height } },
        format: 'rgba16float',
        colorSpace: 'linear',
        mips: { kind: 'none' },
      },
    },
    transient: {},
    passes: [
      {
        kind: 'raster',
        program: { module: 'forgeax::proc-studio-env', fragmentEntry: 'fs_studio_env' },
        reads: {},
        writes: ['equirect'],
      },
    ],
  };

  const graph = createGraph<'equirect'>(assets, recipe);
  if (!graph.ok) return graph;
  return ok({
    generator: graph.value.generator,
    equirect: graph.value.outputs.equirect,
    dispose: graph.value.dispose,
  });
}

const VALID_2D_FORMATS = new Set<GpuTexture2DFormat>([
  'rgba8unorm',
  'rgba8unorm-srgb',
  'rgba16float',
  'r8unorm',
  'r16float',
  'r32float',
]);

const VALID_SCALAR_FORMATS = new Set<GpuTextureScalarFormat>([
  'rgba8unorm',
  'rgba16float',
  'r8unorm',
  'r16float',
  'r32float',
]);

const VALID_ADDRESS_MODES = new Set<GPUAddressMode>(['repeat', 'clamp-to-edge', 'mirror-repeat']);

function extractRawFragmentEntry(source: string, fallback: string): string {
  const match = /@fragment\b[\s\S]*?\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(source);
  return match?.[1] ?? fallback;
}

function stripImportDirectives(source: string): string {
  return source
    .split('\n')
    .filter(
      (line) =>
        !line.trimStart().startsWith('#import') &&
        !line.trimStart().startsWith('#define_import_path'),
    )
    .join('\n');
}

function wrapSingle2dPassWgsl(
  source: string,
  paramsStructWgsl: string,
  inputBindingsWgsl: string,
): { readonly wgsl: string; readonly fragmentEntry: string } {
  const clean = stripImportDirectives(source);
  if (/@fragment\b/.test(clean)) {
    return { wgsl: clean, fragmentEntry: extractRawFragmentEntry(clean, 'fs_tex') };
  }
  const hasFn = /\bfn\s+fs_tex\s*\(/.test(clean);
  const body = hasFn ? clean : `fn _fx_proc_2d_body(uv : vec2<f32>) -> vec4<f32> {\n${clean}\n}`;
  const callExpr = hasFn ? 'fs_tex(_fx_uv)' : '_fx_proc_2d_body(_fx_uv)';
  const wgsl = [
    paramsStructWgsl,
    inputBindingsWgsl,
    body,
    `@fragment`,
    `fn _fx_proc_2d_main(@builtin(position) _fx_pos : vec4<f32>) -> @location(0) vec4<f32> {`,
    `  let _fx_uv = _fx_pos.xy / max(params._textureSize, vec2<f32>(1.0));`,
    `  return ${callExpr};`,
    `}`,
  ]
    .filter((s) => s.length > 0)
    .join('\n');
  return { wgsl, fragmentEntry: '_fx_proc_2d_main' };
}

function wrapSingleScalarPassWgsl(
  source: string,
  paramsStructWgsl: string,
  inputBindingsWgsl: string,
  clampUnit: boolean,
): { readonly wgsl: string; readonly fragmentEntry: string } {
  const clean = stripImportDirectives(source);
  if (/@fragment\b/.test(clean)) {
    return { wgsl: clean, fragmentEntry: extractRawFragmentEntry(clean, 'fs_scalar') };
  }
  const hasFn = /\bfn\s+fs_scalar\s*\(/.test(clean);
  const body = hasFn ? clean : `fn _fx_proc_scalar_body(uv : vec2<f32>) -> f32 {\n${clean}\n}`;
  const callExpr = hasFn ? 'fs_scalar(_fx_uv)' : '_fx_proc_scalar_body(_fx_uv)';
  const valueExpr = clampUnit ? `clamp(${callExpr}, 0.0, 1.0)` : callExpr;
  const wgsl = [
    paramsStructWgsl,
    inputBindingsWgsl,
    body,
    `@fragment`,
    `fn _fx_proc_scalar_main(@builtin(position) _fx_pos : vec4<f32>) -> @location(0) vec4<f32> {`,
    `  let _fx_uv = _fx_pos.xy / max(params._textureSize, vec2<f32>(1.0));`,
    `  let _fx_v = ${valueExpr};`,
    `  return vec4<f32>(_fx_v, _fx_v, _fx_v, _fx_v);`,
    `}`,
  ]
    .filter((s) => s.length > 0)
    .join('\n');
  return { wgsl, fragmentEntry: '_fx_proc_scalar_main' };
}

function isValid2dExtent(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 4096;
}

interface ValidatedSingle2dSpec {
  readonly width: number;
  readonly height: number;
  readonly format: GpuTexture2DFormat;
  readonly addressMode: GPUAddressMode;
}

function validateSingle2dSpec(
  options: GpuTexture2DOptions | GpuTextureScalarOptions,
  mode: 'rgba' | 'scalar',
): Result<ValidatedSingle2dSpec, AssetError> {
  const defaultSize = options.size ?? 256;
  const width = options.width ?? defaultSize;
  const height = options.height ?? defaultSize;
  if (!isValid2dExtent(width) || !isValid2dExtent(height)) {
    return invalidPbrSpec('integer texture dimensions in [1, 4096]');
  }
  const format = (options.format ?? 'rgba8unorm') as GpuTexture2DFormat;
  const allowed = mode === 'scalar' ? VALID_SCALAR_FORMATS : VALID_2D_FORMATS;
  if (!allowed.has(format as GpuTextureScalarFormat)) {
    return invalidPbrSpec(`a supported ${mode} GPU texture format (${String(format)})`);
  }
  const addressMode = options.addressMode ?? 'repeat';
  if (!VALID_ADDRESS_MODES.has(addressMode)) {
    return invalidPbrSpec(`a valid sampler addressMode (${String(addressMode)})`);
  }
  if (options.wgsl.trim().length === 0) {
    return invalidPbrSpec('non-empty WGSL fragment source');
  }
  return ok({ width, height, format, addressMode });
}

function buildSingle2dRecipe(
  assets: GpuTextureAssetsLike,
  options: GpuTexture2DOptions | GpuTextureScalarOptions,
  spec: ValidatedSingle2dSpec,
  mode: 'rgba' | 'scalar',
): Result<TextureGeneratorAsset, AssetError> {
  const paramsStruct = buildParamsStructWgsl(options.params, RESERVED_SIMPLE_PARAMS);
  if (!paramsStruct.ok) return paramsStruct;
  const inputsRes = resolveInputsRecord(assets, options.inputs);
  if (!inputsRes.ok) return inputsRes;

  const extInputs = buildExternalInputBindings(Object.keys(inputsRes.value), 1);
  const isUnorm = spec.format === 'rgba8unorm' || spec.format === 'r8unorm';
  const pass =
    mode === 'scalar'
      ? wrapSingleScalarPassWgsl(options.wgsl, paramsStruct.value, extInputs.wgsl, isUnorm)
      : wrapSingle2dPassWgsl(options.wgsl, paramsStruct.value, extInputs.wgsl);

  const useMips = options.mips ?? spec.format !== 'r32float';
  const alphaCov =
    mode === 'rgba' ? (options as GpuTexture2DOptions).alphaCoverageThreshold : undefined;
  if (alphaCov !== undefined) {
    if (!useMips) {
      return invalidPbrSpec('mips enabled when alphaCoverageThreshold is set');
    }
    if (
      !Number.isFinite(alphaCov) ||
      alphaCov <= 0 ||
      alphaCov >= 1 ||
      (spec.format !== 'rgba8unorm' &&
        spec.format !== 'rgba8unorm-srgb' &&
        spec.format !== 'rgba16float')
    ) {
      return invalidPbrSpec('alphaCoverageThreshold strictly in (0, 1) with an RGBA format');
    }
  }
  return ok({
    kind: 'texture-generator',
    values: { ...(options.params ?? {}) },
    inputs: inputsRes.value,
    outputs: {
      tex: {
        shape: { viewDimension: '2d', extent: { width: spec.width, height: spec.height } },
        format: spec.format,
        colorSpace: spec.format === 'rgba8unorm-srgb' ? 'srgb' : 'linear',
        mips: !useMips
          ? { kind: 'none' }
          : alphaCov === undefined
            ? { kind: 'generate' }
            : { kind: 'generate', alphaCoverageThreshold: alphaCov },
      },
    },
    transient: {},
    passes: [
      {
        kind: 'raster',
        program: {
          module: mode === 'scalar' ? 'forgeax::proc-scalar-inline' : 'forgeax::proc-2d-inline',
          fragmentEntry: pass.fragmentEntry,
          wgsl: pass.wgsl,
        },
        reads: extInputs.reads,
        writes: ['tex'],
      },
    ],
  });
}

function bakeSingle2dCore(
  assets: GpuTextureAssetsLike,
  options: GpuTexture2DOptions | GpuTextureScalarOptions,
  mode: 'rgba' | 'scalar',
): Result<GpuTexture2DResult, AssetError | MaterialError> {
  const specRes = validateSingle2dSpec(options, mode);
  if (!specRes.ok) return specRes;
  const spec = specRes.value;

  const recipeRes = buildSingle2dRecipe(assets, options, spec, mode);
  if (!recipeRes.ok) return recipeRes;

  const graph = createGraph<'tex'>(assets, recipeRes.value);
  if (!graph.ok) return graph;

  let sampler: AssetHandle<'sampler'> | undefined = options.sampler;
  let ownsSampler = false;
  if (sampler === undefined) {
    const filterMode: GPUFilterMode = spec.format === 'r32float' ? 'nearest' : 'linear';
    const samplerRes = assets.create({
      kind: 'sampler',
      magFilter: filterMode,
      minFilter: filterMode,
      mipmapFilter: filterMode,
      addressModeU: spec.addressMode,
      addressModeV: spec.addressMode,
    });
    if (samplerRes.ok) {
      sampler = samplerRes.value;
      ownsSampler = true;
    }
  }
  let disposed = false;
  const texture = graph.value.outputs.tex;
  return ok({
    generator: graph.value.generator,
    texture,
    handle: texture,
    ...(sampler === undefined ? {} : { sampler }),
    dispose() {
      if (disposed) return;
      disposed = true;
      if (ownsSampler && sampler !== undefined) assets.release(sampler);
      graph.value.dispose();
    },
  });
}

function bake2D(
  assets: GpuTextureAssetsLike,
  options: GpuTexture2DOptions,
): Result<GpuTexture2DResult, AssetError | MaterialError> {
  return bakeSingle2dCore(assets, options, 'rgba');
}

function bakeScalar(
  assets: GpuTextureAssetsLike,
  options: GpuTextureScalarOptions,
): Result<GpuTexture2DResult, AssetError | MaterialError> {
  return bakeSingle2dCore(assets, options, 'scalar');
}

/**
 * Ergonomic GPU-native procedural texture, HDR studio environment, & Substance-style PBR
 * texture-set builders backed by `TextureGeneratorAsset` and `GpuTextureAsset` (zero CPU pixel
 * loops, hardware mipmaps, and GPU Toksvig/LEADR roughness conservation across WebGPU, Dawn,
 * WebGL2, and Worker realms).
 */
export const GpuTextures = {
  createGraph,
  bake2D,
  bakeScalar,
  bakePbr,
  pbrBindings,
  bakeStudioEnvironment,
} as const;
