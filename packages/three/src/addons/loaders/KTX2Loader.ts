/**
 * First-class Three.js-compatible `KTX2Loader` plugin powered by `@forgeax/engine-codec`.
 *
 * Keeps `@forgeax/engine-codec` as the sole transcoding authority across all targets:
 * - Native V8 hosts (macOS / Windows / iOS `--jitless` / Android): automatically routes
 *   to the Zero-WASM multi-threaded native Basis Universal transcoder running on libuv's
 *   OS worker threadpool (zero browser WebWorkers, zero `/basis/*.wasm`, zero main-thread stall).
 * - Web / WeChat hosts: routes seamlessly to `@forgeax/engine-codec`'s slim WASM transcoder.
 */

import {
  ktx2ChannelLanes,
  ktx2ColorSpace,
  ktx2IsNative,
  ktx2NativeTexture,
  parseKtx2,
  selectTranscodeTarget,
  type TranscodeCaps,
  type TranscodeModel,
  transcodeKtx2Packed,
} from '@forgeax/engine-codec';
import {
  CompressedTexture,
  DataTexture,
  FileLoader,
  HalfFloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
  Loader,
  type LoadingManager,
  NoColorSpace,
  RED_GREEN_RGTC2_Format,
  RED_RGTC1_Format,
  RedFormat,
  RGB_BPTC_UNSIGNED_Format,
  RGBA_ASTC_4x4_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBAFormat,
  RGFormat,
  SRGBColorSpace,
  UnsignedByteType,
} from 'three';

export interface KTX2WorkerConfig {
  astcSupported: boolean;
  astcHDRSupported?: boolean;
  etc1Supported: boolean;
  etc2Supported: boolean;
  dxtSupported: boolean;
  bptcSupported: boolean;
  pvrtcSupported: boolean;
}

interface KTX2RendererLike {
  readonly isWebGPURenderer?: boolean;
  hasFeature?: (name: string) => boolean;
  readonly extensions?: {
    has?: (name: string) => boolean;
  };
}

interface KTX2WorkerPoolShim {
  workers: unknown[];
  workersResolve: unknown[];
  queue: unknown[];
  workerStatus: number;
  setWorkerLimit(limit: number): void;
  postMessage(msg: unknown, transfer?: Transferable[]): Promise<MessageEvent>;
  dispose(): void;
}

interface KTX2Mipmap {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Maps a WebGPU `GPUTextureFormat` to the matching Three.js format constant + compression flag. */
function mapGpuFormatToThree(format: GPUTextureFormat): {
  readonly threeFormat: number;
  readonly compressed: boolean;
  readonly type: number;
} {
  switch (format) {
    case 'bc7-rgba-unorm':
    case 'bc7-rgba-unorm-srgb':
      return { threeFormat: RGBA_BPTC_Format, compressed: true, type: UnsignedByteType };
    case 'bc5-rg-unorm':
      return { threeFormat: RED_GREEN_RGTC2_Format, compressed: true, type: UnsignedByteType };
    case 'bc4-r-unorm':
      return { threeFormat: RED_RGTC1_Format, compressed: true, type: UnsignedByteType };
    case 'bc6h-rgb-ufloat':
      return { threeFormat: RGB_BPTC_UNSIGNED_Format, compressed: true, type: HalfFloatType };
    case 'astc-4x4-unorm':
    case 'astc-4x4-unorm-srgb':
      return { threeFormat: RGBA_ASTC_4x4_Format, compressed: true, type: UnsignedByteType };
    case 'etc2-rgba8unorm':
    case 'etc2-rgba8unorm-srgb':
      return { threeFormat: RGBA_ETC2_EAC_Format, compressed: true, type: UnsignedByteType };
    case 'rgba16float':
      return { threeFormat: RGBAFormat, compressed: false, type: HalfFloatType };
    case 'rg8unorm':
      return { threeFormat: RGFormat, compressed: false, type: UnsignedByteType };
    case 'r8unorm':
      return { threeFormat: RedFormat, compressed: false, type: UnsignedByteType };
    default:
      return { threeFormat: RGBAFormat, compressed: false, type: UnsignedByteType };
  }
}

function isSrgbGpuFormat(format: GPUTextureFormat): boolean {
  return format.endsWith('-srgb');
}

export class KTX2Loader extends Loader {
  transcoderPath = '';
  transcoderBinary: ArrayBuffer | null = null;
  transcoderPending: Promise<void> | null = null;
  workerLimit = 4;
  workerConfig: KTX2WorkerConfig | null = null;
  readonly workerPool: KTX2WorkerPoolShim;

  constructor(manager?: LoadingManager) {
    super(manager);
    // Lightweight pool facade so Three.js host hooks (e.g., idle-dispose trackers) remain
    // 100% API-compatible while real concurrency runs on the OS worker threadpool via codec.
    this.workerPool = {
      workers: [],
      workersResolve: [],
      queue: [],
      workerStatus: 0,
      setWorkerLimit: (limit: number) => {
        this.workerLimit = Math.max(1, limit | 0);
      },
      postMessage: async () => ({ data: null }) as unknown as MessageEvent,
      dispose: () => {
        this.workerPool.workers.length = 0;
        this.workerPool.workersResolve.length = 0;
        this.workerPool.queue.length = 0;
        this.workerPool.workerStatus = 0;
      },
    };
  }

  setTranscoderPath(path: string): this {
    this.transcoderPath = path;
    return this;
  }

  setWorkerLimit(workerLimit: number): this {
    this.workerLimit = Math.max(1, workerLimit | 0);
    this.workerPool.setWorkerLimit(this.workerLimit);
    return this;
  }

  async detectSupportAsync(renderer: KTX2RendererLike): Promise<this> {
    return this.detectSupport(renderer);
  }

  detectSupport(renderer: KTX2RendererLike): this {
    const hasGpuFeature = (feature: string): boolean => {
      try {
        return typeof renderer.hasFeature === 'function'
          ? Boolean(renderer.hasFeature(feature))
          : false;
      } catch {
        return false;
      }
    };
    const hasGlExt = (ext: string): boolean => {
      try {
        return typeof renderer.extensions?.has === 'function'
          ? Boolean(renderer.extensions.has(ext))
          : false;
      } catch {
        return false;
      }
    };

    const bptc =
      hasGpuFeature('texture-compression-bc') || hasGlExt('EXT_texture_compression_bptc');
    const astc =
      hasGpuFeature('texture-compression-astc') || hasGlExt('WEBGL_compressed_texture_astc');
    const etc2 =
      hasGpuFeature('texture-compression-etc2') || hasGlExt('WEBGL_compressed_texture_etc');

    this.workerConfig = {
      astcSupported: astc,
      astcHDRSupported: false,
      etc1Supported: false,
      etc2Supported: etc2,
      dxtSupported: false,
      bptcSupported: bptc,
      pvrtcSupported: false,
    };
    return this;
  }

  init(): Promise<this> {
    this.transcoderPending ??= Promise.resolve();
    return this.transcoderPending.then(() => this);
  }

  override load(
    url: string,
    onLoad?: (texture: CompressedTexture) => void,
    onProgress?: (event: ProgressEvent) => void,
    onError?: (err: unknown) => void,
  ): CompressedTexture {
    const texture = new CompressedTexture([], 0, 0);
    texture.flipY = false;
    texture.generateMipmaps = false;

    const loader = new FileLoader(this.manager);
    loader.setPath(this.path);
    loader.setResponseType('arraybuffer');
    loader.setRequestHeader(this.requestHeader);
    loader.setWithCredentials(this.withCredentials);

    loader.load(
      url,
      (buffer) => {
        if (!(buffer instanceof ArrayBuffer)) {
          onError?.(new Error(`KTX2Loader: expected ArrayBuffer for ${url}`));
          return;
        }
        this.transcodeBuffer(buffer)
          .then((decoded) => {
            this.copyIntoTexture(texture, decoded);
            onLoad?.(texture);
          })
          .catch((err) => {
            onError?.(err);
          });
      },
      onProgress,
      onError,
    );

    return texture;
  }

  override async loadAsync(
    url: string,
    onProgress?: (event: ProgressEvent) => void,
  ): Promise<CompressedTexture> {
    return new Promise<CompressedTexture>((resolve, reject) => {
      this.load(url, resolve, onProgress, reject);
    });
  }

  parse(
    buffer: ArrayBuffer,
    onLoad: (texture: CompressedTexture) => void,
    onError?: (err: unknown) => void,
  ): Promise<void> {
    return this.transcodeBuffer(buffer).then(onLoad, (err) => {
      if (onError) {
        onError(err);
      } else {
        throw err;
      }
    });
  }

  dispose(): this {
    this.workerPool.dispose();
    return this;
  }

  private caps(): TranscodeCaps {
    const cfg = this.workerConfig;
    return {
      bc: Boolean(cfg?.bptcSupported),
      astc: Boolean(cfg?.astcSupported),
      etc2: Boolean(cfg?.etc2Supported),
    };
  }

  private async transcodeBuffer(buffer: ArrayBuffer): Promise<CompressedTexture> {
    const bytes = new Uint8Array(buffer);
    const parsedRes = parseKtx2(bytes);
    if (!parsedRes.ok) {
      throw new Error(`KTX2Loader: parse failed (${parsedRes.error.code})`);
    }
    const parsed = parsedRes.value;

    // 1. Pre-compressed native GPU KTX2 (no Basis supercompression).
    if (ktx2IsNative(parsed)) {
      const nativeRes = await ktx2NativeTexture(parsed);
      if (!nativeRes.ok) {
        throw new Error(`KTX2Loader: native KTX2 unpack failed (${nativeRes.error.code})`);
      }
      const tex = nativeRes.value;
      const mips: KTX2Mipmap[] = tex.mips.map((m) => ({
        data: m.data,
        width: m.width,
        height: m.height,
      }));
      return this.buildTexture(tex.format, tex.width, tex.height, mips);
    }

    // 2. Basis Universal KTX2 (ETC1S / UASTC-LDR / UASTC-HDR) -> @forgeax/engine-codec.
    const colorModel = parsed.dfd?.colorModel;
    const model: TranscodeModel =
      colorModel === 163
        ? 'etc1s'
        : colorModel === 166
          ? 'uastc-ldr'
          : colorModel === 167
            ? 'uastc-hdr'
            : 'uastc-ldr';
    const srgb = ktx2ColorSpace(parsed) === 'srgb';
    const { channels } = ktx2ChannelLanes(parsed);
    const targetFormat = selectTranscodeTarget({ model, srgb, channels }, this.caps());

    const transcodedRes = await transcodeKtx2Packed(parsed, targetFormat);
    if (!transcodedRes.ok) {
      throw new Error(
        `KTX2Loader: transcode failed (${transcodedRes.error.code} -> ${targetFormat})`,
      );
    }
    const packed = transcodedRes.value;
    const mips: KTX2Mipmap[] = [];
    let offset = 0;
    for (const lvl of packed.levels) {
      mips.push({
        data: packed.data.subarray(offset, offset + lvl.byteLength),
        width: lvl.width,
        height: lvl.height,
      });
      offset += lvl.byteLength;
    }
    return this.buildTexture(packed.format, packed.width, packed.height, mips);
  }

  private buildTexture(
    gpuFormat: GPUTextureFormat,
    width: number,
    height: number,
    mipmaps: KTX2Mipmap[],
  ): CompressedTexture {
    const mapped = mapGpuFormatToThree(gpuFormat);
    const colorSpace = isSrgbGpuFormat(gpuFormat) ? SRGBColorSpace : NoColorSpace;
    const minFilter = mipmaps.length > 1 ? LinearMipmapLinearFilter : LinearFilter;

    if (!mapped.compressed) {
      const baseData = mipmaps[0]?.data ?? new Uint8Array(width * height * 4);
      const dataTex = new DataTexture(
        baseData,
        width,
        height,
        mapped.threeFormat as never,
        mapped.type as never,
      );
      dataTex.mipmaps = mipmaps as never;
      dataTex.colorSpace = colorSpace;
      dataTex.minFilter = minFilter;
      dataTex.magFilter = LinearFilter;
      dataTex.generateMipmaps = false;
      dataTex.flipY = false;
      dataTex.needsUpdate = true;
      return dataTex as unknown as CompressedTexture;
    }

    const compressedTex = new CompressedTexture(
      mipmaps as never,
      width,
      height,
      mapped.threeFormat as never,
      mapped.type as never,
    );
    compressedTex.colorSpace = colorSpace;
    compressedTex.minFilter = minFilter;
    compressedTex.magFilter = LinearFilter;
    compressedTex.generateMipmaps = false;
    compressedTex.flipY = false;
    compressedTex.needsUpdate = true;
    return compressedTex;
  }

  private copyIntoTexture(dst: CompressedTexture, src: CompressedTexture): void {
    const dstAny = dst as unknown as {
      isCompressedTexture: boolean;
      image: unknown;
      mipmaps: unknown[];
      format: number;
      type: number;
      colorSpace: string;
      minFilter: number;
      magFilter: number;
      generateMipmaps: boolean;
      flipY: boolean;
      needsUpdate: boolean;
    };
    const srcAny = src as unknown as typeof dstAny;
    dstAny.isCompressedTexture = srcAny.isCompressedTexture;
    dstAny.image = srcAny.image;
    dstAny.mipmaps = srcAny.mipmaps;
    dstAny.format = srcAny.format;
    dstAny.type = srcAny.type;
    dstAny.colorSpace = srcAny.colorSpace;
    dstAny.minFilter = srcAny.minFilter;
    dstAny.magFilter = srcAny.magFilter;
    dstAny.generateMipmaps = srcAny.generateMipmaps;
    dstAny.flipY = srcAny.flipY;
    dstAny.needsUpdate = true;
  }
}
