// Single pass-state authority for Direct-to-RenderKernel rendering.
// Normalizes Main, Offscreen RenderTarget, CubeCamera face, and Reflector passes so
// viewport, RenderTarget formats, MSAA sampleCount, post-effect gating, and shadow policy
// are resolved once per render call instead of ad-hoc across callers.

import type {
  KernelStandardCameraInput,
  KernelStandardPlanarCaptureInput,
  TextureId,
  TextureOrTempId,
} from '@forgeax/engine-render-kernel';
import {
  type Color,
  CubeTexture,
  type DepthTexture,
  FloatType,
  HalfFloatType,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  RedFormat,
  type RenderTarget,
  RGFormat,
  type ShadowMapType,
  SRGBColorSpace,
  type Texture,
  type ToneMapping,
} from 'three/src/Three.Core.js';
import { ThreeCompatibilityError } from '../compatibility-error';
import type { ThreeVolumetricFogOptions } from '../volumetric-fog-validate';
import type { DirectTslPostGraphPlan } from './direct-tsl-post-compiler';

export type DirectPassKind = 'main' | 'render-target' | 'cube-face' | 'reflector';

export interface DirectRenderTargetEntry {
  readonly textureIds: readonly TextureId[];
  readonly textures: readonly Texture[];
  readonly gpuFormats: readonly GPUTextureFormat[];
  readonly mipLevelCounts: readonly number[];
  readonly mipGenTextureIds: readonly TextureId[];
  readonly depthTextureId: TextureId | undefined;
  readonly depthTextureRef: DepthTexture | null;
  readonly isCube: boolean;
  readonly width: number;
  readonly height: number;
}

export interface DirectPlanarCaptureSpec {
  readonly capture: KernelStandardPlanarCaptureInput;
  readonly rawLayerMask: number;
}

export interface DirectKernelRenderOptions {
  readonly width: number;
  readonly height: number;
  readonly pixelRatio?: number | undefined;
  readonly clearColor: Color;
  readonly clearAlpha: number;
  readonly clearColorOp?: 'clear' | 'load' | undefined;
  readonly clearDepthOp?: 'clear' | 'load' | undefined;
  readonly viewport?: readonly [number, number, number, number] | undefined;
  readonly scissor?: readonly [number, number, number, number] | undefined;
  readonly clippingPlane?: readonly [number, number, number, number] | undefined;
  readonly toneMapping: ToneMapping;
  readonly toneMappingExposure: number;
  readonly honorMaterialToneMapped?: boolean | undefined;
  readonly shadowMapEnabled: boolean;
  readonly shadowMapAutoUpdate?: boolean | undefined;
  readonly shadowMapType?: ShadowMapType | undefined;
  readonly updateMatrices: boolean;
  readonly renderTarget: RenderTarget | null;
  readonly activeCubeFace?: number | undefined;
  readonly activeMipmapLevel?: number | undefined;
  readonly sortObjects?: boolean | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly ao?: KernelStandardCameraInput['ao'] | undefined;
  readonly bloom?: KernelStandardCameraInput['bloom'] | undefined;
  readonly fxaa?: boolean | undefined;
  readonly outputEffects?: KernelStandardCameraInput['outputEffects'] | undefined;
  readonly motionBlur?: KernelStandardCameraInput['motionBlur'] | undefined;
  readonly volumetricFog?: readonly ThreeVolumetricFogOptions[] | undefined;
  readonly tslPostGraph?: DirectTslPostGraphPlan | undefined;
  readonly isReflectorPass?: boolean | undefined;
  readonly isCubeCapturePass?: boolean | undefined;
  readonly planarCaptures?: readonly DirectPlanarCaptureSpec[] | undefined;
  readonly readbackTicketId?: number | undefined;
  readonly transparentSort?:
    | ((
        a: { id: number; z: number; renderOrder: number; groupOrder: number },
        b: { id: number; z: number; renderOrder: number; groupOrder: number },
      ) => number)
    | null
    | undefined;
  readonly userData?: unknown;
}

export interface DirectCanvasFrame {
  readonly id: TextureId;
  readonly width: number;
  readonly height: number;
}

export interface DirectRenderPassContext {
  readonly kind: DirectPassKind;
  readonly rtEntry: DirectRenderTargetEntry | undefined;
  readonly canvasFrame?: DirectCanvasFrame | undefined;
  readonly width: number;
  readonly height: number;
  readonly viewport: readonly [number, number, number, number];
  readonly explicitViewport: readonly [number, number, number, number] | undefined;
  readonly outputTextureIds: readonly TextureId[] | undefined;
  readonly activeColorFormats: readonly GPUTextureFormat[];
  readonly isOffscreen: boolean;
  readonly allowPostEffects: boolean;
  readonly effectiveSampleCount: 1 | 4 | undefined;
  readonly activeCubeFace: number | undefined;
  readonly activeMipmapLevel: number;
  readonly shadowEnabled: boolean;
  readonly shadowAutoUpdate: boolean | undefined;
  readonly shadowMapType: ShadowMapType | undefined;
}

export function resolveDirectTextureFormat(texture: Texture): GPUTextureFormat {
  const { format, type, colorSpace } = texture;
  if (format === RedFormat) {
    if (type === FloatType) return 'r32float';
    if (type === HalfFloatType) return 'r16float';
    return 'r8unorm';
  }
  if (format === RGFormat) {
    if (type === FloatType) return 'rg32float';
    if (type === HalfFloatType) return 'rg16float';
    return 'rg8unorm';
  }
  if (type === FloatType) return 'rgba32float';
  if (type === HalfFloatType) return 'rgba16float';
  return colorSpace === SRGBColorSpace ? 'rgba8unorm-srgb' : 'rgba8unorm';
}

export function isCubeRenderTarget(target: RenderTarget): boolean {
  if ((target as { readonly isWebGLCubeRenderTarget?: boolean }).isWebGLCubeRenderTarget === true) {
    return true;
  }
  const tex = target.texture;
  return (
    tex instanceof CubeTexture ||
    (tex as { readonly isCubeTexture?: boolean } | undefined)?.isCubeTexture === true
  );
}

function textureUsesMipmapFilter(texture: Texture): boolean {
  const f = texture.minFilter;
  return (
    f === LinearMipmapLinearFilter ||
    f === LinearMipmapNearestFilter ||
    f === NearestMipmapLinearFilter ||
    f === NearestMipmapNearestFilter
  );
}

export function resolveRenderTargetMipCount(
  texture: Texture,
  format: GPUTextureFormat,
  width: number,
  height: number,
): number {
  if (texture.generateMipmaps !== true && !textureUsesMipmapFilter(texture)) return 1;
  if (width <= 1 && height <= 1) return 1;
  if (format === 'rgba32float' || format === 'rg32float' || format === 'r32float') return 1;
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

export function renderTargetMatchesEntry(
  entry: DirectRenderTargetEntry,
  target: RenderTarget,
  w: number,
  h: number,
  textures: readonly Texture[],
  isCube: boolean,
  minMipCount = 1,
): boolean {
  if (entry.width !== w || entry.height !== h || entry.isCube !== isCube) return false;
  if (entry.textures.length !== textures.length) return false;
  if (entry.depthTextureRef !== target.depthTexture) return false;
  const wantDepth = target.depthBuffer !== false || target.depthTexture !== null;
  if ((entry.depthTextureId !== undefined) !== wantDepth) return false;
  for (let i = 0; i < textures.length; i++) {
    const texture = textures[i] as Texture;
    const fmt = resolveDirectTextureFormat(texture);
    const neededMips = Math.max(resolveRenderTargetMipCount(texture, fmt, w, h), minMipCount);
    if (
      entry.textures[i] !== texture ||
      entry.gpuFormats[i] !== fmt ||
      (entry.mipLevelCounts[i] ?? 1) < neededMips
    ) {
      return false;
    }
  }
  return true;
}

export function validateReadbackRect(
  x: number,
  y: number,
  width: number,
  height: number,
  maxW: number,
  maxH: number,
): void {
  const valid =
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    x >= 0 &&
    y >= 0 &&
    width > 0 &&
    height > 0 &&
    x + width <= maxW &&
    y + height <= maxH;
  if (!valid) {
    throw new ThreeCompatibilityError(
      'three-invalid-value',
      `RenderTarget readback rectangle (${x}, ${y}, ${width}, ${height}) out of bounds (${maxW}x${maxH})`,
      'Use a rectangle within the mip-0 render target extent.',
    );
  }
}

export function cropReadbackPixels(
  pixels: Uint8Array,
  fullW: number,
  fullH: number,
  x: number,
  y: number,
  width: number,
  height: number,
  texType: number,
): Uint8Array {
  if (x === 0 && y === 0 && width === fullW && height === fullH) return pixels;
  const bpp = texType === FloatType ? 16 : texType === HalfFloatType ? 8 : 4;
  const cropped = new Uint8Array(width * height * bpp);
  const srcStride = fullW * bpp;
  const dstStride = width * bpp;
  for (let row = 0; row < height; row++) {
    const srcOff = (y + row) * srcStride + x * bpp;
    cropped.set(pixels.subarray(srcOff, srcOff + dstStride), row * dstStride);
  }
  return cropped;
}

export function hasNonAlphaOutputEffects(
  effects: KernelStandardCameraInput['outputEffects'],
): boolean {
  if (effects === undefined) return false;
  for (const key of Object.keys(effects) as (keyof NonNullable<typeof effects>)[]) {
    if (key === 'propagateAlpha') continue;
    const value = effects[key];
    if (value !== undefined && value !== false) return true;
  }
  return false;
}

export function isDirectSwapchainLdrOptionsEligible(
  options: DirectKernelRenderOptions,
  isOffscreen: boolean,
): boolean {
  if (isOffscreen) return false;
  if (options.sampleCount === 4) return false;
  if (options.clearColorOp === 'load' || options.clearDepthOp === 'load') return false;
  if (options.readbackTicketId !== undefined) return false;
  if (options.tslPostGraph !== undefined) return false;
  if (options.ao?.enabled === true || options.bloom?.enabled === true || options.fxaa === true) {
    return false;
  }
  if (options.motionBlur !== undefined) return false;
  if (hasNonAlphaOutputEffects(options.outputEffects)) return false;
  return options.volumetricFog === undefined || options.volumetricFog.length === 0;
}

function isDirectSwapchainLoad(
  options: DirectKernelRenderOptions,
  isOffscreen: boolean,
  headless: boolean,
): boolean {
  if (isOffscreen || headless || options.clearColorOp !== 'load') return false;
  if (options.sampleCount === 4) return false;
  if (options.ao?.enabled === true || options.bloom?.enabled === true || options.fxaa === true) {
    return false;
  }
  if (options.outputEffects !== undefined || options.motionBlur !== undefined) return false;
  return options.volumetricFog === undefined || options.volumetricFog.length === 0;
}

function classifyDirectPassKind(
  options: DirectKernelRenderOptions,
  rtEntry: DirectRenderTargetEntry | undefined,
): DirectPassKind {
  if (options.isReflectorPass === true) return 'reflector';
  if (options.isCubeCapturePass === true || rtEntry?.isCube === true) return 'cube-face';
  return rtEntry !== undefined ? 'render-target' : 'main';
}

export function resolveDirectPassContext(
  options: DirectKernelRenderOptions,
  rtEntry: DirectRenderTargetEntry | undefined,
  surfaceId: TextureOrTempId | undefined,
  headless: boolean,
  outputFormat: GPUTextureFormat,
  hdrFormat: GPUTextureFormat,
  canvasFrame?: DirectCanvasFrame,
): DirectRenderPassContext {
  const maxMip = rtEntry !== undefined ? Math.max(0, (rtEntry.mipLevelCounts[0] ?? 1) - 1) : 0;
  const activeMipmapLevel =
    rtEntry !== undefined
      ? Math.max(0, Math.min(maxMip, Math.floor(options.activeMipmapLevel ?? 0)))
      : 0;
  const width =
    rtEntry !== undefined
      ? Math.max(1, rtEntry.width >>> activeMipmapLevel)
      : Math.max(1, Math.floor(options.width));
  const height =
    rtEntry !== undefined
      ? Math.max(1, rtEntry.height >>> activeMipmapLevel)
      : Math.max(1, Math.floor(options.height));
  const outputTextureIds: readonly TextureId[] | undefined =
    rtEntry !== undefined
      ? rtEntry.textureIds
      : canvasFrame !== undefined
        ? [canvasFrame.id]
        : surfaceId === undefined
          ? undefined
          : [surfaceId as TextureId];
  const isOffscreen = rtEntry !== undefined;
  const activeColorFormats: readonly GPUTextureFormat[] = isOffscreen
    ? rtEntry.gpuFormats
    : canvasFrame === undefined &&
        (isDirectSwapchainLoad(options, isOffscreen, headless) ||
          isDirectSwapchainLdrOptionsEligible(options, isOffscreen))
      ? [outputFormat]
      : [hdrFormat];

  const kind = classifyDirectPassKind(options, rtEntry);
  return {
    kind,
    rtEntry,
    ...(canvasFrame === undefined ? {} : { canvasFrame }),
    width,
    height,
    viewport: options.viewport ?? [0, 0, width, height],
    explicitViewport: options.viewport,
    outputTextureIds,
    activeColorFormats,
    isOffscreen,
    allowPostEffects: !isOffscreen,
    effectiveSampleCount: rtEntry?.isCube === true ? 1 : options.sampleCount,
    activeCubeFace: options.activeCubeFace,
    activeMipmapLevel,
    shadowEnabled: options.shadowMapEnabled,
    shadowAutoUpdate: kind === 'reflector' ? false : options.shadowMapAutoUpdate,
    shadowMapType: options.shadowMapType,
  };
}

export function buildDirectPassOutputFields(ctx: DirectRenderPassContext): {
  readonly outputTextureId?: TextureOrTempId;
  readonly outputTextureIds?: readonly TextureOrTempId[];
  readonly outputTextureFormats?: readonly GPUTextureFormat[];
  readonly outputColorLayer?: number;
  readonly outputColorMipLevel?: number;
  readonly outputDepthTextureId?: TextureId;
  readonly postMipGenTextureIds?: readonly TextureId[];
} {
  const firstId = ctx.outputTextureIds?.[0];
  if (ctx.outputTextureIds === undefined || firstId === undefined) return {};
  if (ctx.rtEntry === undefined) {
    return { outputTextureId: firstId };
  }
  const activeMipGen: TextureId[] = [];
  if (ctx.activeMipmapLevel === 0) {
    for (let i = 0; i < ctx.rtEntry.textureIds.length; i++) {
      if (
        (ctx.rtEntry.mipLevelCounts[i] ?? 1) > 1 &&
        ctx.rtEntry.textures[i]?.generateMipmaps === true
      ) {
        activeMipGen.push(ctx.rtEntry.textureIds[i] as TextureId);
      }
    }
  }
  const cubeLayer = ctx.rtEntry.isCube
    ? Math.max(0, Math.min(5, Math.floor(ctx.activeCubeFace ?? 0)))
    : undefined;
  return {
    outputTextureId: firstId,
    outputTextureIds: ctx.outputTextureIds,
    outputTextureFormats: ctx.rtEntry.gpuFormats,
    ...(cubeLayer === undefined ? {} : { outputColorLayer: cubeLayer }),
    ...(ctx.activeMipmapLevel > 0 ? { outputColorMipLevel: ctx.activeMipmapLevel } : {}),
    ...(ctx.rtEntry.depthTextureId === undefined || ctx.activeMipmapLevel > 0
      ? {}
      : { outputDepthTextureId: ctx.rtEntry.depthTextureId }),
    ...(activeMipGen.length === 0 ? {} : { postMipGenTextureIds: activeMipGen }),
  };
}
