import {
  ktx2ChannelLanes,
  ktx2ColorSpace,
  ktx2IsNative,
  parseKtx2,
  selectTranscodeTarget,
  type TranscodeCaps,
  type TranscodeModel,
  transcodeKtx2Packed,
  unpackKtx2Precompressed,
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
  RGB_ETC2_Format,
  RGBA_ASTC_4x4_Format,
  RGBA_ASTC_6x6_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBA_S3TC_DXT1_Format,
  RGBA_S3TC_DXT3_Format,
  RGBA_S3TC_DXT5_Format,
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
  readonly extensions?: { has?: (name: string) => boolean };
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

type ThreeFormatInfo = readonly [threeFormat: number, compressed: boolean, type: number];

const GPU_FORMAT_MAP: Readonly<Record<string, ThreeFormatInfo>> = {
  'bc7-rgba-unorm': [RGBA_BPTC_Format, true, UnsignedByteType],
  'bc7-rgba-unorm-srgb': [RGBA_BPTC_Format, true, UnsignedByteType],
  'bc1-rgba-unorm': [RGBA_S3TC_DXT1_Format, true, UnsignedByteType],
  'bc1-rgba-unorm-srgb': [RGBA_S3TC_DXT1_Format, true, UnsignedByteType],
  'bc2-rgba-unorm': [RGBA_S3TC_DXT3_Format, true, UnsignedByteType],
  'bc2-rgba-unorm-srgb': [RGBA_S3TC_DXT3_Format, true, UnsignedByteType],
  'bc3-rgba-unorm': [RGBA_S3TC_DXT5_Format, true, UnsignedByteType],
  'bc3-rgba-unorm-srgb': [RGBA_S3TC_DXT5_Format, true, UnsignedByteType],
  'bc5-rg-unorm': [RED_GREEN_RGTC2_Format, true, UnsignedByteType],
  'bc4-r-unorm': [RED_RGTC1_Format, true, UnsignedByteType],
  'bc6h-rgb-ufloat': [RGB_BPTC_UNSIGNED_Format, true, HalfFloatType],
  'astc-4x4-unorm': [RGBA_ASTC_4x4_Format, true, UnsignedByteType],
  'astc-4x4-unorm-srgb': [RGBA_ASTC_4x4_Format, true, UnsignedByteType],
  'astc-6x6-unorm': [RGBA_ASTC_6x6_Format, true, UnsignedByteType],
  'astc-6x6-unorm-srgb': [RGBA_ASTC_6x6_Format, true, UnsignedByteType],
  'etc2-rgb8unorm': [RGB_ETC2_Format, true, UnsignedByteType],
  'etc2-rgb8unorm-srgb': [RGB_ETC2_Format, true, UnsignedByteType],
  'etc2-rgba8unorm': [RGBA_ETC2_EAC_Format, true, UnsignedByteType],
  'etc2-rgba8unorm-srgb': [RGBA_ETC2_EAC_Format, true, UnsignedByteType],
  rgba16float: [RGBAFormat, false, HalfFloatType],
  rgba8unorm: [RGBAFormat, false, UnsignedByteType],
  'rgba8unorm-srgb': [RGBAFormat, false, UnsignedByteType],
  rg8unorm: [RGFormat, false, UnsignedByteType],
  r8unorm: [RedFormat, false, UnsignedByteType],
};

function probeBool(fn: (() => unknown) | undefined): boolean {
  try {
    return Boolean(fn?.());
  } catch {
    return false;
  }
}

export class KTX2Loader extends Loader {
  transcoderPath = '';
  transcoderBinary: ArrayBuffer | null = null;
  transcoderPending: Promise<void> | null = null;
  workerLimit = 4;
  maxMipDimension = 0;
  workerConfig: KTX2WorkerConfig | null = null;
  readonly workerPool: KTX2WorkerPoolShim;

  constructor(manager?: LoadingManager) {
    super(manager);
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

  /** Caps the largest uploaded mip dimension when a multi-mip chain is present (0 = uncapped). */
  setMaxMipDimension(maxDim: number): this {
    this.maxMipDimension = Number.isFinite(maxDim) && maxDim > 0 ? Math.floor(maxDim) : 0;
    return this;
  }

  private resolveMaxMipDimension(): number {
    if (this.maxMipDimension > 0) return this.maxMipDimension;
    const globalCap = (globalThis as { __forgeaxMaxKtx2Dimension?: unknown })
      .__forgeaxMaxKtx2Dimension;
    return typeof globalCap === 'number' && Number.isFinite(globalCap) && globalCap > 0
      ? Math.floor(globalCap)
      : 0;
  }

  async detectSupportAsync(renderer: KTX2RendererLike): Promise<this> {
    return this.detectSupport(renderer);
  }

  detectSupport(renderer: KTX2RendererLike): this {
    const has = (gpu: string, gl: string) =>
      probeBool(() => renderer.hasFeature?.(gpu)) ||
      probeBool(() => renderer.extensions?.has?.(gl));
    this.workerConfig = {
      astcSupported: has('texture-compression-astc', 'WEBGL_compressed_texture_astc'),
      astcHDRSupported: false,
      etc1Supported: false,
      etc2Supported: has('texture-compression-etc2', 'WEBGL_compressed_texture_etc'),
      dxtSupported: has('texture-compression-bc', 'WEBGL_compressed_texture_s3tc'),
      bptcSupported: has('texture-compression-bc', 'EXT_texture_compression_bptc'),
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
        this.transcodeBuffer(buffer).then(
          (decoded) => {
            this.copyIntoTexture(texture, decoded);
            onLoad?.(texture);
          },
          (err) => onError?.(err),
        );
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
      if (onError) onError(err);
      else throw err;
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

  private isPrecompressedFormatSupported(format: GPUTextureFormat): boolean {
    if (this.workerConfig === null) return true;
    const caps = this.caps();
    if (format.startsWith('bc')) {
      return format.startsWith('bc1-') || format.startsWith('bc2-') || format.startsWith('bc3-')
        ? caps.bc || Boolean(this.workerConfig?.dxtSupported)
        : caps.bc;
    }
    if (format.startsWith('astc-')) return caps.astc;
    if (format.startsWith('etc2-') || format.startsWith('eac-')) return caps.etc2;
    return true;
  }

  private async transcodeBuffer(buffer: ArrayBuffer): Promise<CompressedTexture> {
    const parsedRes = parseKtx2(new Uint8Array(buffer));
    if (!parsedRes.ok) throw new Error(`KTX2Loader: parse failed (${parsedRes.error.code})`);
    const parsed = parsedRes.value;

    if (ktx2IsNative(parsed)) {
      const nativeRes = await unpackKtx2Precompressed(parsed);
      if (!nativeRes.ok) {
        throw new Error(`KTX2Loader: native KTX2 unpack failed (${nativeRes.error.code})`);
      }
      const { format, width, height, mips } = nativeRes.value;
      if (!this.isPrecompressedFormatSupported(format)) {
        throw new Error(`KTX2Loader: GPU does not support precompressed format ${format}`);
      }
      return this.buildTexture(
        format,
        width,
        height,
        mips.map(({ data, width: w, height: h }) => ({ data, width: w, height: h })),
      );
    }

    const colorModel = parsed.dfd?.colorModel;
    const model: TranscodeModel =
      colorModel === 163 ? 'etc1s' : colorModel === 167 ? 'uastc-hdr' : 'uastc-ldr';
    const hasAlpha =
      model === 'etc1s' ? (parsed.dfd?.samples.some((s) => s.channelType === 15) ?? false) : true;
    const targetFormat = selectTranscodeTarget(
      {
        model,
        srgb: ktx2ColorSpace(parsed) === 'srgb',
        channels: ktx2ChannelLanes(parsed).channels,
        hasAlpha,
      },
      this.caps(),
    );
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
    const maxDim = this.resolveMaxMipDimension();
    if (maxDim > 0 && mipmaps.length > 1) {
      const eligible = mipmaps.findIndex((mip) => Math.max(mip.width, mip.height) <= maxDim);
      const start = eligible < 0 ? mipmaps.length - 1 : eligible;
      const first = mipmaps[start];
      if (start > 0 && first !== undefined) {
        const kept = mipmaps.slice(start);
        const totalBytes = kept.reduce((sum, mip) => sum + mip.data.byteLength, 0);
        const compact = new Uint8Array(totalBytes);
        let offset = 0;
        mipmaps = kept.map((mip) => {
          compact.set(mip.data, offset);
          const data = compact.subarray(offset, offset + mip.data.byteLength);
          offset += mip.data.byteLength;
          return { ...mip, data };
        });
        width = first.width;
        height = first.height;
      }
    }
    const [threeFormat, compressed, type] = GPU_FORMAT_MAP[gpuFormat] ?? [
      RGBAFormat,
      false,
      UnsignedByteType,
    ];
    const tex = compressed
      ? new CompressedTexture(mipmaps as never, width, height, threeFormat as never, type as never)
      : new DataTexture(
          mipmaps[0]?.data ?? new Uint8Array(width * height * 4),
          width,
          height,
          threeFormat as never,
          type as never,
        );
    if (!compressed) tex.mipmaps = mipmaps as never;
    tex.colorSpace = gpuFormat.endsWith('-srgb') ? SRGBColorSpace : NoColorSpace;
    tex.minFilter = mipmaps.length > 1 ? LinearMipmapLinearFilter : LinearFilter;
    tex.magFilter = LinearFilter;
    tex.generateMipmaps = false;
    tex.flipY = false;
    tex.needsUpdate = true;
    return tex as unknown as CompressedTexture;
  }

  private copyIntoTexture(dst: CompressedTexture, src: CompressedTexture): void {
    const s = src as unknown as Record<string, unknown>;
    const d = dst as unknown as Record<string, unknown>;
    for (const key of [
      'isCompressedTexture',
      'image',
      'mipmaps',
      'format',
      'type',
      'colorSpace',
      'minFilter',
      'magFilter',
      'generateMipmaps',
      'flipY',
    ]) {
      d[key] = s[key];
    }
    dst.needsUpdate = true;
  }
}
