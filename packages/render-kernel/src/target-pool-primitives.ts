// Self-describing external render-target GPU texture pool, readback pixel cropping & swizzling,
// cubemap half-float box blur & hemisphere irradiance integration, viewport/scissor Y-flip,
// direct target clearing, and volumetric medium light-vector extraction (zero Three.js dependency).

import { float32ToHalf, halfToFloat32 } from '@forgeax/engine-shader/kernel-srp';
import { stripUndefinedProps } from './asset-primitives.js';
import type {
  KernelAssetApi,
  KernelReadbackResult,
  RenderKernelExecutionTarget,
} from './contract.js';
import { gpuTextureFormatToCode } from './dynamic-texture.js';
import { SURFACE_SWAPCHAIN_TARGET } from './graph/compiled.js';
import type { TextureId, TextureOrTempId } from './handles.js';
import type { FroxelVolumetricMediumInput } from './pipeline/features/froxel-volumetric-fog-feature.js';
import type { KernelStandardSceneRenderer } from './pipeline/standard-renderer.js';

export type PixelRectTuple = readonly [number, number, number, number];

const TYPE_FLOAT = 1015;
const TYPE_HALF_FLOAT = 1016;
const FORMAT_RED = 1028;
const FORMAT_RG = 1030;

export const CUBE_CAPTURE_FACE_DIRECTIONS = [
  [1, 0, 0, 0, -1, 0],
  [-1, 0, 0, 0, -1, 0],
  [0, 1, 0, 0, 0, 1],
  [0, -1, 0, 0, 0, -1],
  [0, 0, 1, 0, -1, 0],
  [0, 0, -1, 0, -1, 0],
] as const;

export function unwrapKernelResult<T>(res: {
  readonly ok: boolean;
  readonly value?: T;
  readonly error?: unknown;
}): T {
  if (!res.ok) throw res.error;
  return res.value as T;
}

export function resolveBackendApiLabel(backendName?: string): string | undefined {
  if (!backendName) return undefined;
  if (backendName === 'Dx12') return 'DX12';
  if (backendName === 'BrowserWebGpu') return 'WebGPU';
  if (backendName !== 'Gl') return backendName;
  const ua = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ?? '';
  return /\bandroid\b/i.test(ua) ? 'OpenGL ES' : 'OpenGL';
}

export interface ExternalAttachmentTextureLike {
  readonly type: number;
  readonly format: number;
  readonly colorSpace?: string;
  readonly generateMipmaps?: boolean;
  readonly isCubeTexture?: boolean;
}

export interface ExternalRenderTargetLike<
  TTex extends ExternalAttachmentTextureLike = ExternalAttachmentTextureLike,
  TDepth extends ExternalAttachmentTextureLike = ExternalAttachmentTextureLike,
> {
  readonly width: number;
  readonly height: number;
  readonly texture: TTex;
  readonly textures: readonly TTex[];
  readonly depthBuffer?: boolean;
  readonly depthTexture: TDepth | null;
  readonly isWebGLCubeRenderTarget?: boolean;
  addEventListener?(type: 'dispose', listener: () => void): void;
  removeEventListener?(type: 'dispose', listener: () => void): void;
}

export interface ExternalTargetBridgeHooks<TTex, TDepth> {
  registerExternalTargetTexture(
    texture: TTex | TDepth,
    key: string,
    textureId: TextureId,
    allowFlip?: boolean,
  ): void;
  unregisterExternalTargetTexture(texture: TTex | TDepth): void;
}

export interface KernelExternalTargetEntry<TTex, TDepth> {
  readonly tids: TextureId[];
  readonly texs: TTex[];
  readonly fmts: GPUTextureFormat[];
  readonly mips: number[];
  readonly mipGens: TextureId[];
  readonly depthId: TextureId | undefined;
  readonly depthRef: TDepth | null;
  readonly isCube: boolean;
  readonly w: number;
  readonly h: number;
}

export function resolveExternalTargetFormat(tex: ExternalAttachmentTextureLike): GPUTextureFormat {
  const isFloat = tex.type === TYPE_FLOAT;
  const isHalf = tex.type === TYPE_HALF_FLOAT;
  if (tex.format === FORMAT_RED) return isFloat ? 'r32float' : isHalf ? 'r16float' : 'r8unorm';
  if (tex.format === FORMAT_RG) return isFloat ? 'rg32float' : isHalf ? 'rg16float' : 'rg8unorm';
  if (isFloat) return 'rgba32float';
  if (isHalf) return 'rgba16float';
  return tex.colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm';
}

export function isCubeExternalTarget(rt: ExternalRenderTargetLike): boolean {
  return Boolean(rt.isWebGLCubeRenderTarget || rt.texture.isCubeTexture);
}

export function computeExternalTargetMipCount(
  tex: ExternalAttachmentTextureLike,
  format: GPUTextureFormat,
  width: number,
  height: number,
): number {
  if (!tex.generateMipmaps || (width <= 1 && height <= 1) || format.endsWith('32float')) return 1;
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

export function isValidReadbackSubRect(
  fullWidth: number,
  fullHeight: number,
  rect: PixelRectTuple,
): boolean {
  return (
    rect.every(Number.isInteger) &&
    rect[0] >= 0 &&
    rect[1] >= 0 &&
    rect[2] > 0 &&
    rect[3] > 0 &&
    rect[0] + rect[2] <= fullWidth &&
    rect[1] + rect[3] <= fullHeight
  );
}

export function cropReadbackPixels(
  pixels: Uint8Array,
  fullWidth: number,
  fullHeight: number,
  rect: PixelRectTuple,
  pixelType: number,
  onOutOfBounds: () => never,
): Uint8Array {
  if (!isValidReadbackSubRect(fullWidth, fullHeight, rect)) onOutOfBounds();
  if (rect[0] === 0 && rect[1] === 0 && rect[2] === fullWidth && rect[3] === fullHeight) {
    return pixels;
  }
  const bpp = pixelType === TYPE_FLOAT ? 16 : pixelType === TYPE_HALF_FLOAT ? 8 : 4;
  const dstRowStride = rect[2] * bpp;
  const out = new Uint8Array(rect[3] * dstRowStride);
  for (let y = 0; y < rect[3]; y++) {
    const srcStart = ((rect[1] + y) * fullWidth + rect[0]) * bpp;
    out.set(pixels.subarray(srcStart, srcStart + dstRowStride), y * dstRowStride);
  }
  return out;
}

export class KernelExternalTargetPool<
  TRT extends ExternalRenderTargetLike<TTex, TDepth>,
  TTex extends ExternalAttachmentTextureLike,
  TDepth extends ExternalAttachmentTextureLike,
> {
  readonly entries = new Map<TRT, KernelExternalTargetEntry<TTex, TDepth>>();
  readonly cubeFaces = new WeakMap<TRT, { size: number; faces: readonly Uint16Array[] }>();
  private readonly boundDispose = new WeakSet<TRT>();
  private sequence = 1;

  private dropEntry(
    rt: TRT,
    entry: KernelExternalTargetEntry<TTex, TDepth>,
    assets: KernelAssetApi,
    bridge: ExternalTargetBridgeHooks<TTex, TDepth>,
  ): void {
    this.entries.delete(rt);
    for (const tex of entry.texs) bridge.unregisterExternalTargetTexture(tex);
    if (entry.depthRef) bridge.unregisterExternalTargetTexture(entry.depthRef);
    for (const id of entry.tids) assets.destroyTexture(id);
    if (entry.depthId !== undefined) assets.destroyTexture(entry.depthId);
  }

  private matchesExisting(
    existing: KernelExternalTargetEntry<TTex, TDepth>,
    rt: TRT,
    textures: readonly TTex[],
    width: number,
    height: number,
    isCube: boolean,
    wantDepth: boolean,
    minMips: number,
  ): boolean {
    if (
      existing.w !== width ||
      existing.h !== height ||
      existing.isCube !== isCube ||
      existing.texs.length !== textures.length ||
      existing.depthRef !== rt.depthTexture ||
      (existing.depthId !== undefined) !== wantDepth
    ) {
      return false;
    }
    return textures.every((tex, idx) => {
      const fmt = existing.fmts[idx];
      if (!fmt) return false;
      return (
        existing.texs[idx] === tex &&
        fmt === resolveExternalTargetFormat(tex) &&
        (existing.mips[idx] ?? 1) >=
          Math.max(computeExternalTargetMipCount(tex, fmt, width, height), minMips)
      );
    });
  }

  ensure(
    rt: TRT,
    assets: KernelAssetApi,
    renderer: KernelStandardSceneRenderer,
    bridge: ExternalTargetBridgeHooks<TTex, TDepth>,
    minMip = 0,
  ): KernelExternalTargetEntry<TTex, TDepth> {
    const width = Math.max(1, Math.floor(rt.width));
    const height = Math.max(1, Math.floor(rt.height));
    const minMips = Math.min(
      Math.floor(Math.log2(Math.max(1, width, height))) + 1,
      Math.max(1, Math.floor(minMip) + 1),
    );
    const textures = rt.textures.length > 0 ? rt.textures : [rt.texture];
    const isCube = isCubeExternalTarget(rt);
    const wantDepth = rt.depthBuffer !== false || rt.depthTexture !== null;
    const existing = this.entries.get(rt);
    if (
      existing &&
      this.matchesExisting(existing, rt, textures, width, height, isCube, wantDepth, minMips)
    ) {
      return existing;
    }
    if (existing) this.dropEntry(rt, existing, assets, bridge);
    return this.allocateEntry(
      rt,
      textures,
      assets,
      renderer,
      bridge,
      width,
      height,
      isCube,
      wantDepth,
      minMips,
    );
  }

  private allocateEntry(
    rt: TRT,
    textures: readonly TTex[],
    assets: KernelAssetApi,
    renderer: KernelStandardSceneRenderer,
    bridge: ExternalTargetBridgeHooks<TTex, TDepth>,
    width: number,
    height: number,
    isCube: boolean,
    wantDepth: boolean,
    minMips: number,
  ): KernelExternalTargetEntry<TTex, TDepth> {
    const fmts = textures.map(resolveExternalTargetFormat);
    const mips = textures.map((tex, idx) =>
      Math.max(
        computeExternalTargetMipCount(tex, fmts[idx] ?? 'rgba8unorm', width, height),
        minMips,
      ),
    );
    const tids: TextureId[] = [];
    try {
      for (let i = 0; i < fmts.length; i++) {
        tids.push(
          unwrapKernelResult(
            assets.createTexture({
              width,
              height,
              format: gpuTextureFormatToCode(fmts[i] ?? 'rgba8unorm'),
              arrayLayerCount: isCube ? 6 : 1,
              mipLevelCount: mips[i] ?? 1,
              usage: 0x17,
              label: `rt.${i}`,
            }),
          ),
        );
      }
      const depthId = wantDepth
        ? unwrapKernelResult(
            assets.createTexture({
              width,
              height,
              format: gpuTextureFormatToCode('depth32float'),
              arrayLayerCount: 1,
              mipLevelCount: 1,
              usage: 0x15,
              label: 'rt.d',
            }),
          )
        : undefined;
      const mipGens: TextureId[] = [];
      tids.forEach((tid, idx) => {
        const key = `three-rt-tex-${this.sequence++}`;
        renderer.registerExternalTexture(`three:${key}`, tid);
        renderer.registerExternalTexture(key, tid);
        const targetTex = textures[idx];
        if (targetTex) bridge.registerExternalTargetTexture(targetTex, key, tid);
        if ((mips[idx] ?? 1) > 1) mipGens.push(tid);
      });
      if (depthId !== undefined && rt.depthTexture) {
        const depthKey = `three-rt-depth-${this.sequence++}`;
        renderer.registerExternalTexture(`three:${depthKey}`, depthId);
        renderer.registerExternalTexture(depthKey, depthId);
        bridge.registerExternalTargetTexture(rt.depthTexture, depthKey, depthId, false);
      }
      const entry: KernelExternalTargetEntry<TTex, TDepth> = {
        tids,
        texs: [...textures],
        fmts,
        mips,
        mipGens,
        depthId,
        depthRef: rt.depthTexture,
        isCube,
        w: width,
        h: height,
      };
      this.entries.set(rt, entry);
      this.bindDisposeListener(rt, assets, bridge);
      return entry;
    } catch (err) {
      for (const id of tids) assets.destroyTexture(id);
      throw err;
    }
  }

  private bindDisposeListener(
    rt: TRT,
    assets: KernelAssetApi,
    bridge: ExternalTargetBridgeHooks<TTex, TDepth>,
  ): void {
    if (this.boundDispose.has(rt) || typeof rt.addEventListener !== 'function') return;
    this.boundDispose.add(rt);
    const onDispose = () => {
      rt.removeEventListener?.('dispose', onDispose);
      this.boundDispose.delete(rt);
      const cur = this.entries.get(rt);
      if (cur) this.dropEntry(rt, cur, assets, bridge);
    };
    rt.addEventListener('dispose', onDispose);
  }

  async readPixels(
    rt: TRT,
    rect: PixelRectTuple,
    attachmentIndex: number,
    face: number,
    mip: number,
    assets: KernelAssetApi,
    renderer: KernelStandardSceneRenderer,
    bridge: ExternalTargetBridgeHooks<TTex, TDepth>,
    kernel: RenderKernelExecutionTarget,
    nextTicket: () => number,
    onError: (kind: 'bounds' | 'mrt', detail: string) => never,
  ): Promise<Uint8Array | Uint16Array | Float32Array> {
    const captured = attachmentIndex === 0 && mip === 0 ? this.cubeFaces.get(rt) : undefined;
    const faceData = captured?.faces[face];
    if (captured && faceData) {
      const cropped = cropReadbackPixels(
        new Uint8Array(faceData.buffer, faceData.byteOffset, faceData.byteLength),
        captured.size,
        captured.size,
        rect,
        TYPE_HALF_FLOAT,
        () =>
          onError(
            'bounds',
            `RenderTarget readback rectangle (${rect.join(', ')}) out of bounds (${captured.size}x${captured.size})`,
          ),
      );
      return new Uint16Array(cropped.buffer, cropped.byteOffset, cropped.byteLength / 2);
    }
    const mipLevel = Math.max(0, Math.floor(mip));
    const entry = this.ensure(rt, assets, renderer, bridge, mipLevel);
    const tid = entry.tids[attachmentIndex];
    const tex = entry.texs[attachmentIndex];
    if (tid === undefined || !tex) {
      return onError('mrt', `RenderTarget MRT attachment index ${attachmentIndex} out of bounds`);
    }
    const mipW = Math.max(1, entry.w >>> mipLevel);
    const mipH = Math.max(1, entry.h >>> mipLevel);
    unwrapKernelResult(renderer.flushStagedSceneDelta());
    kernel.flushDeferredCommands?.();
    const ticket = nextTicket();
    const recorder = unwrapKernelResult(
      kernel.beginFrame(renderer.stats().framesSubmitted + 1, mipW, mipH),
    );
    recorder.requestReadback(tid, ticket, mipLevel, face);
    unwrapKernelResult(kernel.submitFrame(recorder));
    const readback = unwrapKernelResult(await renderer.readbackTicket(ticket));
    const bytes = cropReadbackPixels(readback.pixels, mipW, mipH, rect, tex.type, () =>
      onError(
        'bounds',
        `RenderTarget readback rectangle (${rect.join(', ')}) out of bounds (${mipW}x${mipH})`,
      ),
    );
    if (tex.type === TYPE_FLOAT && bytes.byteLength % 4 === 0) {
      return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    }
    if (tex.type === TYPE_HALF_FLOAT && bytes.byteLength % 2 === 0) {
      return new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
    }
    return bytes;
  }

  disposeAll(assets?: KernelAssetApi, bridge?: ExternalTargetBridgeHooks<TTex, TDepth>): void {
    if (assets && bridge) {
      for (const [rt, entry] of Array.from(this.entries.entries())) {
        this.dropEntry(rt, entry, assets, bridge);
      }
    }
    this.entries.clear();
  }
}

export function blurCubemapRgba16f(u16: Uint16Array, size: number, sigma: number): void {
  if (!(sigma > 1e-6) || size <= 1) return;
  const totalPixels = 6 * size * size;
  const rgb = new Float32Array(totalPixels * 3);
  const radius = Math.max(1, Math.min(4, Math.round(sigma * size * 0.5)));
  for (let i = 0; i < totalPixels * 3; i++) {
    rgb[i] = halfToFloat32(u16[((i / 3) | 0) * 4 + (i % 3)] ?? 0);
  }
  for (let p = 0; p < totalPixels; p++) {
    const face = (p / (size * size)) | 0;
    const y = ((p / size) | 0) % size;
    const x = p % size;
    let r = 0;
    let g = 0;
    let b = 0;
    let samples = 0;
    for (let dy = -radius; dy <= radius; dy++) {
      const cy = Math.max(0, Math.min(size - 1, y + dy));
      for (let dx = -radius; dx <= radius; dx++) {
        const cx = Math.max(0, Math.min(size - 1, x + dx));
        const idx = (face * size * size + cy * size + cx) * 3;
        r += rgb[idx] ?? 0;
        g += rgb[idx + 1] ?? 0;
        b += rgb[idx + 2] ?? 0;
        samples++;
      }
    }
    u16[p * 4] = float32ToHalf(r / samples);
    u16[p * 4 + 1] = float32ToHalf(g / samples);
    u16[p * 4 + 2] = float32ToHalf(b / samples);
  }
}

export function accumulateCubemapFaceIrradiance(
  pixels: Uint16Array,
  stride: number,
  face: number,
  accum: number[],
): void {
  const skyWeight = face === 2 ? 1 : face === 3 ? 0 : 0.5;
  const gndWeight = face === 2 ? 0 : face === 3 ? 1 : 0.5;
  for (let i = 0; i < stride; i += 4) {
    const r = halfToFloat32(pixels[i] ?? 0);
    const g = halfToFloat32(pixels[i + 1] ?? 0);
    const b = halfToFloat32(pixels[i + 2] ?? 0);
    accum[0] = (accum[0] ?? 0) + r * skyWeight;
    accum[1] = (accum[1] ?? 0) + g * skyWeight;
    accum[2] = (accum[2] ?? 0) + b * skyWeight;
    accum[3] = (accum[3] ?? 0) + skyWeight;
    accum[4] = (accum[4] ?? 0) + r * gndWeight;
    accum[5] = (accum[5] ?? 0) + g * gndWeight;
    accum[6] = (accum[6] ?? 0) + b * gndWeight;
    accum[7] = (accum[7] ?? 0) + gndWeight;
  }
}

export function resolveHemisphereIrradianceFromAccum(accum: readonly number[]): {
  readonly sky: readonly [number, number, number];
  readonly ground: readonly [number, number, number];
} {
  const skyW = accum[3] ?? 0;
  const skyNorm = skyW > 0 ? 1 / skyW / Math.PI : 0;
  const gndW = accum[7] ?? 0;
  const gndNorm = gndW > 0 ? 1 / gndW / Math.PI : skyNorm;
  return {
    sky: [(accum[0] ?? 0) * skyNorm, (accum[1] ?? 0) * skyNorm, (accum[2] ?? 0) * skyNorm],
    ground: [(accum[4] ?? 0) * gndNorm, (accum[5] ?? 0) * gndNorm, (accum[6] ?? 0) * gndNorm],
  };
}

export function normalizeBgraReadbackResult(readback: KernelReadbackResult): KernelReadbackResult {
  if (readback.format !== 'bgra8unorm' && readback.format !== 'bgra8unorm-srgb') return readback;
  for (let i = 0; i + 3 < readback.pixels.length; i += 4) {
    const blue = readback.pixels[i] ?? 0;
    readback.pixels[i] = readback.pixels[i + 2] ?? 0;
    readback.pixels[i + 2] = blue;
  }
  return {
    ...readback,
    format: readback.format === 'bgra8unorm-srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm',
  };
}

export function executeKernelTargetClear(
  renderer: KernelStandardSceneRenderer,
  kernel: RenderKernelExecutionTarget,
  colorTargets: readonly TextureOrTempId[],
  depthTarget: TextureId | undefined,
  width: number,
  height: number,
  clearValue: readonly [number, number, number, number],
  clearColor: boolean,
  clearDepth: boolean,
  isOffscreen: boolean,
): void {
  unwrapKernelResult(renderer.flushStagedSceneDelta());
  if (!colorTargets.length) return;
  if (kernel.executeDirectClear) {
    unwrapKernelResult(
      kernel.executeDirectClear(
        stripUndefinedProps<Parameters<NonNullable<typeof kernel.executeDirectClear>>[0]>({
          colorTargets,
          depthTarget,
          clearColor,
          clearDepth,
          clearValue,
          flush: !isOffscreen,
        }),
      ),
    );
    return;
  }
  const recorder = unwrapKernelResult(
    kernel.beginFrame(
      renderer.stats().framesSubmitted + 1,
      Math.max(1, Math.floor(width)),
      Math.max(1, Math.floor(height)),
    ),
  );
  recorder.beginRenderPass(
    stripUndefinedProps<Parameters<typeof recorder.beginRenderPass>[0]>({
      colorAttachments: colorTargets.map((texture) => ({
        texture,
        loadOp: clearColor ? 'clear' : 'load',
        storeOp: 'store',
        clearColor: clearValue,
        isSurface: !isOffscreen,
      })),
      depthAttachment:
        depthTarget !== undefined
          ? {
              texture: depthTarget,
              loadOp: clearDepth ? 'clear' : 'load',
              storeOp: 'store',
              clearDepth: 0,
            }
          : undefined,
    }),
  );
  recorder.endRenderPass();
  unwrapKernelResult(kernel.submitFrame(recorder));
}

export interface GenericVolumetricFogMediumLike {
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly extinction: readonly [number, number, number];
  readonly albedo: readonly [number, number, number];
  readonly emission: readonly [number, number, number];
  readonly anisotropy: number;
  readonly maxDistance: number;
  readonly densityTextureId?: TextureId;
  readonly samplingMode?: number;
  readonly light: {
    readonly color: { readonly r: number; readonly g: number; readonly b: number };
    readonly intensity: number;
    readonly castShadow?: boolean;
    readonly distance?: number;
    readonly decay?: number;
    readonly angle?: number;
    readonly penumbra?: number;
    readonly isSpotLight?: boolean;
    readonly isPointLight?: boolean;
    readonly matrixWorld: { readonly elements: ArrayLike<number> };
    readonly target?: {
      readonly matrixWorld: { readonly elements: ArrayLike<number> };
      updateMatrixWorld(): void;
    };
    updateMatrixWorld(): void;
  };
}

export function mapVolumetricFogMediumInput(
  medium: GenericVolumetricFogMediumLike,
): FroxelVolumetricMediumInput {
  const light = medium.light;
  light.updateMatrixWorld();
  const le = light.matrixWorld.elements;
  const lx = Number(le[12]);
  const ly = Number(le[13]);
  const lz = Number(le[14]);
  let dir: [number, number, number] = [0, -1, 0];
  let castShadow = false;
  let lightRange = 1e9;
  let lightDecay = 2;
  let lightOuterCos = -1;
  let lightInnerCos = -1;
  let lightKind: 'directional' | 'spot' | 'point' = 'directional';
  if (light.target) {
    light.target.updateMatrixWorld();
    const te = light.target.matrixWorld.elements;
    const dx = Number(te[12]) - lx;
    const dy = Number(te[13]) - ly;
    const dz = Number(te[14]) - lz;
    const len = Math.hypot(dx, dy, dz);
    if (len > 1e-5) dir = [dx / len, dy / len, dz / len];
    castShadow = light.castShadow === true;
    if (light.isSpotLight) {
      lightKind = 'spot';
      lightRange = light.distance && light.distance > 0 ? light.distance : 1e9;
      const angle = light.angle ?? 0;
      lightOuterCos = Math.cos(angle);
      lightInnerCos = Math.cos(angle * (1 - (light.penumbra ?? 0)));
      lightDecay = light.decay ?? 2;
    }
  } else if (light.isPointLight) {
    lightKind = 'point';
    lightRange = light.distance && light.distance > 0 ? light.distance : 1e9;
    lightDecay = light.decay ?? 2;
  }
  const mode = (medium.densityTextureId !== undefined ? (medium.samplingMode ?? 1) : 3) as
    | 1
    | 2
    | 3;
  return stripUndefinedProps<FroxelVolumetricMediumInput>({
    boundsMin: medium.bounds.min,
    boundsMax: medium.bounds.max,
    extinction: medium.extinction,
    albedo: medium.albedo,
    emission: medium.emission,
    anisotropy: medium.anisotropy,
    maxDistance: medium.maxDistance,
    samplingMode: mode,
    densityTextureId: medium.densityTextureId,
    lightKind,
    lightPosition: [lx, ly, lz],
    lightDirection: dir,
    lightColor: [light.color.r, light.color.g, light.color.b],
    lightIntensity: light.intensity,
    lightRange,
    lightDecay,
    lightOuterCos,
    lightInnerCos,
    castShadow,
  });
}

export { SURFACE_SWAPCHAIN_TARGET };

import type {
  KernelStandardCameraInput,
  KernelStandardExternalSceneFrameInput,
  KernelStandardOutputEffectsInput,
} from '@forgeax/engine-shader/kernel-srp';
import type { LooseProps } from './asset-primitives.js';
import type { FrameSubmitReceipt } from './contract.js';

export interface CameraLensOutputEffectsLike {
  readonly temperature?: number | undefined;
  readonly tint?: number | undefined;
  readonly fxaa?: boolean | undefined;
  readonly lens?:
    | {
        readonly vignetteIntensity?: number | undefined;
        readonly vignetteRadius?: number | undefined;
        readonly vignetteSoftness?: number | undefined;
        readonly vignetteColor?: readonly number[] | undefined;
        readonly grainIntensity?: number | undefined;
        readonly grainSize?: number | undefined;
      }
    | undefined;
}

export function mergeStandardOutputEffects(
  cameraEffects: CameraLensOutputEffectsLike | undefined,
  postEffects: KernelStandardOutputEffectsInput | undefined,
  elapsedSeconds: number,
): KernelStandardOutputEffectsInput | undefined {
  if (!cameraEffects && !postEffects) return undefined;
  return stripUndefinedProps<KernelStandardOutputEffectsInput>({
    temperature: cameraEffects?.temperature,
    tint: cameraEffects?.tint,
    ...postEffects,
    elapsedSeconds: postEffects?.elapsedSeconds ?? elapsedSeconds,
  });
}

export function hasActiveStandardOutputEffects(
  fx?: KernelStandardCameraInput['outputEffects'],
): boolean {
  return Boolean(fx && ((fx.temperature ?? 0) !== 0 || (fx.tint ?? 0) !== 0));
}

export function createKernelDisplayObservation(frameId: number, readback: KernelReadbackResult) {
  return {
    observations: [
      {
        domain: 'final-display',
        colorSpace: 'srgb',
        bytes: readback.pixels,
        metadata: {
          frameId,
          deviceGeneration: 1,
          format: readback.format,
          graphGeneration: 1,
          textureIdentity: 'direct-kernel-output',
          readbackIdentity: 'direct-kernel-readback',
          width: readback.width,
          height: readback.height,
          bytesPerRow: readback.width * 4,
          footprint: { resourceCount: 1, bindGroupCount: 0 },
        },
      },
    ],
  };
}

export function resolveOffscreenViewRects(rt: {
  readonly width: number;
  readonly height: number;
  readonly viewport: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly w: number;
  };
  readonly scissor: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly w: number;
  };
  readonly scissorTest: boolean;
}): { viewport?: PixelRectTuple | undefined; scissor?: PixelRectTuple | undefined } {
  const rw = Math.max(1, Math.floor(rt.width));
  const rh = Math.max(1, Math.floor(rt.height));
  const vp = rt.viewport;
  const sc = rt.scissor;
  const fullVp = vp.x === 0 && vp.y === 0 && vp.z === rw && vp.w === rh;
  const fullSc = sc.x === 0 && sc.y === 0 && sc.z === rw && sc.w === rh;
  return {
    viewport: fullVp ? undefined : [vp.x, rh - vp.y - vp.w, vp.z, vp.w],
    scissor: rt.scissorTest && !fullSc ? [sc.x, rh - sc.y - sc.w, sc.z, sc.w] : undefined,
  };
}

export function resolveCanvasViewRects(
  pixelRatio: number,
  cssWidth: number,
  cssHeight: number,
  vp: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
  scissorEnabled: boolean,
  sc:
    | { readonly x: number; readonly y: number; readonly z: number; readonly w: number }
    | undefined,
  drawWidth: number,
  drawHeight: number,
  onInvalidScissor: () => never,
): { viewport?: PixelRectTuple | undefined; scissor?: PixelRectTuple | undefined } {
  const toPixels = (rect: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly w: number;
  }): PixelRectTuple => {
    const x = Math.max(0, Math.min(drawWidth - 1, Math.round(rect.x * pixelRatio)));
    const y = Math.max(
      0,
      Math.min(drawHeight - 1, Math.round((cssHeight - rect.y - rect.w) * pixelRatio)),
    );
    return [
      x,
      y,
      Math.max(1, Math.min(drawWidth - x, Math.round(rect.z * pixelRatio))),
      Math.max(1, Math.min(drawHeight - y, Math.round(rect.w * pixelRatio))),
    ];
  };
  const viewport =
    vp.x === 0 && vp.y === 0 && vp.z === cssWidth && vp.w === cssHeight ? undefined : toPixels(vp);
  if (!scissorEnabled || !sc) return { viewport };
  if (
    sc.x < vp.x - 1e-4 ||
    sc.y < vp.y - 1e-4 ||
    sc.x + sc.z > vp.x + vp.z + 1e-4 ||
    sc.y + sc.w > vp.y + vp.w + 1e-4
  ) {
    onInvalidScissor();
  }
  const scissor =
    sc.x === 0 && sc.y === 0 && sc.z === cssWidth && sc.w === cssHeight ? undefined : toPixels(sc);
  return { viewport, scissor };
}

export async function executeLastDisplayReadback(
  kernel: RenderKernelExecutionTarget | undefined,
  sceneRenderer: KernelStandardSceneRenderer | undefined,
  lastDisplay:
    | { readonly id: TextureId; readonly width: number; readonly height: number }
    | undefined,
  ticketId: number,
): Promise<KernelReadbackResult | undefined> {
  if (!lastDisplay || !sceneRenderer || !kernel) return undefined;
  const recorder = unwrapKernelResult(
    kernel.beginFrame(
      sceneRenderer.stats().framesSubmitted + 1,
      lastDisplay.width,
      lastDisplay.height,
    ),
  );
  recorder.requestReadback(lastDisplay.id, ticketId, 0, 0);
  unwrapKernelResult(kernel.submitFrame(recorder));
  return unwrapKernelResult(await sceneRenderer.readbackTicket(ticketId));
}

export function computeKernelMemoryStats(
  disposed: boolean,
  sceneRenderer: KernelStandardSceneRenderer | undefined,
  externalTargetCount: number,
) {
  if (disposed || !sceneRenderer) {
    return { geometries: 0, textures: 0, programs: 0, renderTargets: 0, total: 0 };
  }
  const stats = sceneRenderer.stats();
  const programs = stats.customShaderCount ?? 0;
  return {
    geometries: stats.meshCount,
    textures: stats.textureCount + externalTargetCount,
    programs,
    renderTargets: externalTargetCount,
    total: stats.meshCount + stats.textureCount + programs + externalTargetCount * 2,
  };
}

export function resolveKernelAsyncFrameCounts(
  kernel: RenderKernelExecutionTarget | undefined,
  asyncSubmitted: boolean,
  asyncFrameId: number,
  cachedAsyncFrameId: number,
  syncCounts: { readonly calls: number; readonly triangles: number },
  cachedAsyncCounts: { readonly calls: number; readonly triangles: number },
): {
  readonly counts: { readonly calls: number; readonly triangles: number };
  readonly updatedCachedFrameId: number;
  readonly updatedAsyncCounts: { readonly calls: number; readonly triangles: number };
} {
  if (!asyncSubmitted) {
    return {
      counts: syncCounts,
      updatedCachedFrameId: cachedAsyncFrameId,
      updatedAsyncCounts: cachedAsyncCounts,
    };
  }
  if (cachedAsyncFrameId !== asyncFrameId) {
    const threadStats = (
      kernel as
        | {
            getThreadStats?: () => {
              ok: boolean;
              value?: {
                lastCompletedFrameId?: number;
                lastSceneDrawCount?: number;
                lastTriangleCount?: number;
              };
            };
          }
        | undefined
    )?.getThreadStats?.();
    if (
      threadStats?.ok &&
      threadStats.value?.lastCompletedFrameId === asyncFrameId &&
      threadStats.value.lastSceneDrawCount !== undefined
    ) {
      const next = {
        calls: threadStats.value.lastSceneDrawCount,
        triangles: threadStats.value.lastTriangleCount ?? 0,
      };
      return { counts: next, updatedCachedFrameId: asyncFrameId, updatedAsyncCounts: next };
    }
    return {
      counts: syncCounts,
      updatedCachedFrameId: cachedAsyncFrameId,
      updatedAsyncCounts: cachedAsyncCounts,
    };
  }
  return {
    counts: cachedAsyncCounts,
    updatedCachedFrameId: cachedAsyncFrameId,
    updatedAsyncCounts: cachedAsyncCounts,
  };
}

export interface KernelFrameDispatchParams<TTex, TDepth> {
  readonly width: number;
  readonly height: number;
  readonly mip: number;
  readonly face: number;
  readonly rtEntry: KernelExternalTargetEntry<TTex, TDepth> | undefined;
  readonly hostFrame:
    | { readonly id: TextureId; readonly width: number; readonly height: number }
    | undefined;
  readonly postOn: boolean;
  readonly vfOn: boolean;
  readonly hasExtFeatures: boolean;
  readonly hasDepthExtFeatures?: boolean | undefined;
  readonly elapsedSeconds?: number | undefined;
  readonly useAux: boolean;
  readonly sampleCount: 1 | 4;
  readonly colorOp: 'clear' | 'load';
  readonly depthOp: 'clear' | 'load';
  readonly ticket: number | undefined;
  readonly usedDepth: boolean;
  readonly postUsesGBuffer: boolean;
  readonly postUsesDepth: boolean;
  readonly postGBufferNormalMode: 'view' | 'view-packed' | 'world' | undefined;
  readonly surfaceSize: { readonly width: number; readonly height: number } | undefined;
  readonly camera: KernelStandardCameraInput;
  readonly sync: {
    readonly skylight: KernelStandardExternalSceneFrameInput['skylight'];
    readonly lights: KernelStandardExternalSceneFrameInput['lights'];
    readonly stencilRef: number | undefined;
    readonly hasTransparent: boolean;
    readonly hasUnfoggedOpaque: boolean;
    readonly hasTransmission: boolean;
    readonly skinnedObjectCount: number;
    readonly shadowCastersRevision: number;
    readonly skipShadowRender: boolean;
    readonly overrideMode: 'normal' | 'depth' | undefined;
    readonly fallbackDraws: KernelStandardExternalSceneFrameInput['fallbackDraws'];
  };
  readonly envFields: Partial<LooseProps<KernelStandardExternalSceneFrameInput>>;
}

function canRenderDirectToSurface<TTex, TDepth>(
  p: KernelFrameDispatchParams<TTex, TDepth>,
): boolean {
  if (
    p.rtEntry !== undefined ||
    p.hostFrame !== undefined ||
    p.postOn ||
    p.vfOn ||
    p.hasExtFeatures ||
    p.sampleCount !== 1 ||
    p.colorOp === 'load' ||
    p.depthOp === 'load' ||
    p.ticket !== undefined
  ) {
    return false;
  }
  const cam = p.camera;
  return (
    !cam.ao?.enabled &&
    !cam.bloom?.enabled &&
    !cam.fxaa &&
    !p.sync.hasTransmission &&
    !hasActiveStandardOutputEffects(cam.outputEffects)
  );
}

function resolveExternalOutputFields<TTex, TDepth>(p: KernelFrameDispatchParams<TTex, TDepth>) {
  const rt = p.rtEntry;
  return {
    outputTextureId: p.hostFrame ? p.hostFrame.id : rt?.tids.length === 1 ? rt.tids[0] : undefined,
    outputTextureIds: rt && rt.tids.length > 1 ? rt.tids : undefined,
    outputDepthTextureId: rt?.depthId,
    outputTextureFormats: rt ? rt.fmts : undefined,
    outputColorLayer: rt?.isCube ? p.face : undefined,
    outputColorMipLevel: rt && p.mip > 0 ? p.mip : undefined,
    postMipGenTextureIds: rt && rt.mipGens.length > 0 && p.mip === 0 ? rt.mipGens : undefined,
  };
}

export function buildKernelExternalFrameInput<TTex, TDepth>(
  p: KernelFrameDispatchParams<TTex, TDepth>,
): KernelStandardExternalSceneFrameInput {
  const canDirect = canRenderDirectToSurface(p);
  const skipPrepass =
    p.sampleCount === 1 && !p.hasDepthExtFeatures && !p.camera.ao?.enabled && !p.camera.motionBlur;
  const needsPresentBlit = Boolean(
    canDirect &&
      p.surfaceSize &&
      (Math.floor(p.surfaceSize.width) !== p.width ||
        Math.floor(p.surfaceSize.height) !== p.height),
  );
  return stripUndefinedProps<KernelStandardExternalSceneFrameInput>({
    width: p.width,
    height: p.height,
    camera: p.camera,
    skylight: p.sync.skylight,
    lights: p.sync.lights,
    stencilRef: p.sync.stencilRef,
    hasTransparent: p.sync.hasTransparent,
    unfoggedOpaque: p.sync.hasUnfoggedOpaque,
    skinnedObjectCount: p.sync.skinnedObjectCount,
    shadowCastersRevision: p.sync.shadowCastersRevision,
    fallbackDraws: p.sync.fallbackDraws,
    ...p.envFields,
    elapsedSeconds: p.elapsedSeconds,
    needOpaqueDepthSnapshot: p.usedDepth || undefined,
    directOutput: canDirect || undefined,
    directNeedsPresentBlit: needsPresentBlit || undefined,
    forwardPrepass: skipPrepass ? false : undefined,
    skipShadowRender: p.useAux || p.sync.skipShadowRender || undefined,
    overrideMode: p.sync.overrideMode,
    mrtGBuffer: p.postUsesGBuffer || undefined,
    gbufferNormalMode: p.postUsesGBuffer ? p.postGBufferNormalMode : undefined,
    readbackTicketId: p.ticket,
    ...resolveExternalOutputFields(p),
  });
}

export function resolveSubmittedFrameDrawCounts(
  receipt: FrameSubmitReceipt,
  useAsync: boolean,
  supportsScene4Bgl: boolean,
  fallbackDrawCount: number,
  syncTriangleCount: number,
): { readonly calls: number; readonly triangles: number } {
  if (useAsync) {
    return {
      calls: receipt.submittedSceneDrawCount ?? 0,
      triangles: receipt.submittedTriangleCount ?? 0,
    };
  }
  return {
    calls:
      (receipt.submittedSceneDrawCount ?? receipt.submittedDrawCount) +
      (supportsScene4Bgl ? 0 : fallbackDrawCount),
    triangles: receipt.submittedTriangleCount ?? (supportsScene4Bgl ? 0 : syncTriangleCount),
  };
}
