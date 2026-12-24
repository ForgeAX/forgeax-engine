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
import * as THREE from 'three';

export interface KTX2WorkerConfig {
  astcSupported: boolean;
  astcHDRSupported?: boolean;
  etc1Supported: boolean;
  etc2Supported: boolean;
  dxtSupported: boolean;
  bptcSupported: boolean;
  pvrtcSupported: boolean;
}
type Mip = { data: Uint8Array; width: number; height: number };
const U8 = THREE.UnsignedByteType;
const F16 = THREE.HalfFloatType;
const FMT = new Map<string, readonly [number, boolean, number]>();
for (const [k, f, c, t, sr] of [
  ['bc7-rgba-unorm', THREE.RGBA_BPTC_Format, true, U8, 1],
  ['bc1-rgba-unorm', THREE.RGBA_S3TC_DXT1_Format, true, U8, 1],
  ['bc2-rgba-unorm', THREE.RGBA_S3TC_DXT3_Format, true, U8, 1],
  ['bc3-rgba-unorm', THREE.RGBA_S3TC_DXT5_Format, true, U8, 1],
  ['bc5-rg-unorm', THREE.RED_GREEN_RGTC2_Format, true, U8, 0],
  ['bc4-r-unorm', THREE.RED_RGTC1_Format, true, U8, 0],
  ['bc6h-rgb-ufloat', THREE.RGB_BPTC_UNSIGNED_Format, true, F16, 0],
  ['astc-4x4-unorm', THREE.RGBA_ASTC_4x4_Format, true, U8, 1],
  ['astc-6x6-unorm', THREE.RGBA_ASTC_6x6_Format, true, U8, 1],
  ['etc2-rgb8unorm', THREE.RGB_ETC2_Format, true, U8, 1],
  ['etc2-rgba8unorm', THREE.RGBA_ETC2_EAC_Format, true, U8, 1],
  ['rgba16float', THREE.RGBAFormat, false, F16, 0],
  ['rgba8unorm', THREE.RGBAFormat, false, U8, 1],
  ['rg8unorm', THREE.RGFormat, false, U8, 0],
  ['r8unorm', THREE.RedFormat, false, U8, 0],
] as const) {
  FMT.set(k, [f, c, t]);
  if (sr) FMT.set(`${k}-srgb`, [f, c, t]);
}
const probe = (fn?: () => unknown): boolean => {
  try {
    return Boolean(fn?.());
  } catch {
    return false;
  }
};
export class KTX2Loader extends THREE.Loader {
  transcoderPath = '';
  transcoderBinary: ArrayBuffer | null = null;
  transcoderPending: Promise<void> | null = null;
  workerLimit = 4;
  maxMipDimension = 0;
  workerConfig: KTX2WorkerConfig | null = null;
  readonly workerPool = {
    workers: [] as unknown[],
    workersResolve: [] as unknown[],
    queue: [] as unknown[],
    workerStatus: 0,
    setWorkerLimit: (l: number) => {
      this.workerLimit = Math.max(1, l | 0);
    },
    postMessage: async (_m: unknown, _t?: Transferable[]) =>
      ({ data: null }) as unknown as MessageEvent,
    dispose: () => {
      this.workerPool.workers.length =
        this.workerPool.workersResolve.length =
        this.workerPool.queue.length =
          0;
      this.workerPool.workerStatus = 0;
    },
  };
  setTranscoderPath(p: string): this {
    this.transcoderPath = p;
    return this;
  }
  setWorkerLimit(l: number): this {
    this.workerPool.setWorkerLimit(l);
    return this;
  }
  setMaxMipDimension(m: number): this {
    this.maxMipDimension = Number.isFinite(m) && m > 0 ? Math.floor(m) : 0;
    return this;
  }
  async detectSupportAsync(r: {
    hasFeature?: (n: string) => boolean;
    extensions?: { has?: (n: string) => boolean };
  }): Promise<this> {
    return this.detectSupport(r);
  }
  detectSupport(r: {
    hasFeature?: (n: string) => boolean;
    extensions?: { has?: (n: string) => boolean };
  }): this {
    const has = (g: string, gl: string) =>
      probe(() => r.hasFeature?.(g)) || probe(() => r.extensions?.has?.(gl));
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
    onLoad?: (t: THREE.CompressedTexture) => void,
    onProgress?: (e: ProgressEvent) => void,
    onError?: (e: unknown) => void,
  ): THREE.CompressedTexture {
    const tex = new THREE.CompressedTexture([], 0, 0);
    tex.flipY = tex.generateMipmaps = false;
    const fl = new THREE.FileLoader(this.manager);
    fl.setPath(this.path);
    fl.setResponseType('arraybuffer');
    fl.setRequestHeader(this.requestHeader);
    fl.setWithCredentials(this.withCredentials);
    fl.load(
      url,
      (buf) => {
        if (!(buf instanceof ArrayBuffer))
          return onError?.(new Error(`KTX2Loader: expected ArrayBuffer for ${url}`));
        this.transcodeBuffer(buf).then(
          (dec) => {
            const s = dec as unknown as Record<string, unknown>,
              d = tex as unknown as Record<string, unknown>;
            for (const k of [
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
            ])
              d[k] = s[k];
            tex.needsUpdate = true;
            onLoad?.(tex);
          },
          (e) => onError?.(e),
        );
      },
      onProgress,
      onError,
    );
    return tex;
  }
  override loadAsync(
    url: string,
    onProgress?: (e: ProgressEvent) => void,
  ): Promise<THREE.CompressedTexture> {
    return new Promise((res, rej) => this.load(url, res, onProgress, rej));
  }
  parse(
    buf: ArrayBuffer,
    onLoad: (t: THREE.CompressedTexture) => void,
    onError?: (e: unknown) => void,
  ): Promise<void> {
    return this.transcodeBuffer(buf).then(onLoad, (e) => {
      if (onError) onError(e);
      else throw e;
    });
  }
  dispose(): this {
    this.workerPool.dispose();
    return this;
  }
  private caps(): TranscodeCaps {
    return {
      bc: Boolean(this.workerConfig?.bptcSupported),
      astc: Boolean(this.workerConfig?.astcSupported),
      etc2: Boolean(this.workerConfig?.etc2Supported),
    };
  }
  private okPre(f: GPUTextureFormat): boolean {
    if (!this.workerConfig) return true;
    const c = this.caps();
    if (f.startsWith('bc'))
      return /^bc[123]-/.test(f) ? c.bc || Boolean(this.workerConfig.dxtSupported) : c.bc;
    return f.startsWith('astc-')
      ? c.astc
      : f.startsWith('etc2-') || f.startsWith('eac-')
        ? c.etc2
        : true;
  }
  private async transcodeBuffer(buffer: ArrayBuffer): Promise<THREE.CompressedTexture> {
    const pr = parseKtx2(new Uint8Array(buffer));
    if (!pr.ok) throw new Error(`KTX2Loader: parse failed (${pr.error.code})`);
    const p = pr.value;
    if (ktx2IsNative(p)) {
      const nr = await unpackKtx2Precompressed(p);
      if (!nr.ok) throw new Error(`KTX2Loader: native KTX2 unpack failed (${nr.error.code})`);
      if (!this.okPre(nr.value.format))
        throw new Error(`KTX2Loader: GPU does not support precompressed format ${nr.value.format}`);
      return this.buildTex(
        nr.value.format,
        nr.value.width,
        nr.value.height,
        nr.value.mips.map(({ data, width, height }) => ({ data, width, height })),
      );
    }
    const cm = p.dfd?.colorModel;
    const model: TranscodeModel = cm === 163 ? 'etc1s' : cm === 167 ? 'uastc-hdr' : 'uastc-ldr';
    const hasAlpha =
      model === 'etc1s' ? (p.dfd?.samples.some((s) => s.channelType === 15) ?? false) : true;
    const tf = selectTranscodeTarget(
      {
        model,
        srgb: ktx2ColorSpace(p) === 'srgb',
        channels: ktx2ChannelLanes(p).channels,
        hasAlpha,
      },
      this.caps(),
    );
    const tr = await transcodeKtx2Packed(p, tf);
    if (!tr.ok) throw new Error(`KTX2Loader: transcode failed (${tr.error.code} -> ${tf})`);
    const mips: Mip[] = [];
    let off = 0;
    for (const l of tr.value.levels) {
      mips.push({
        data: tr.value.data.subarray(off, off + l.byteLength),
        width: l.width,
        height: l.height,
      });
      off += l.byteLength;
    }
    return this.buildTex(tr.value.format, tr.value.width, tr.value.height, mips);
  }
  private buildTex(
    gpuFmt: GPUTextureFormat,
    w: number,
    h: number,
    mips: Mip[],
  ): THREE.CompressedTexture {
    const gc = (globalThis as { __forgeaxMaxKtx2Dimension?: unknown }).__forgeaxMaxKtx2Dimension;
    const maxD =
      this.maxMipDimension > 0
        ? this.maxMipDimension
        : typeof gc === 'number' && gc > 0
          ? Math.floor(gc)
          : 0;
    if (maxD > 0 && mips.length > 1) {
      const idx = mips.findIndex((m) => Math.max(m.width, m.height) <= maxD);
      const st = idx < 0 ? mips.length - 1 : idx;
      if (st > 0 && mips[st]) {
        const kept = mips.slice(st);
        const buf = new Uint8Array(kept.reduce((s, m) => s + m.data.byteLength, 0));
        let off = 0;
        mips = kept.map((m) => {
          buf.set(m.data, off);
          const data = buf.subarray(off, off + m.data.byteLength);
          off += m.data.byteLength;
          return { ...m, data };
        });
        w = mips[0]?.width ?? w;
        h = mips[0]?.height ?? h;
      }
    }
    const [tf, comp, tp] = FMT.get(gpuFmt) ?? [THREE.RGBAFormat, false, THREE.UnsignedByteType];
    const tex = comp
      ? new THREE.CompressedTexture(mips as never, w, h, tf as never, tp as never)
      : new THREE.DataTexture(
          mips[0]?.data ?? new Uint8Array(w * h * 4),
          w,
          h,
          tf as never,
          tp as never,
        );
    if (!comp) tex.mipmaps = mips as never;
    tex.colorSpace = gpuFmt.endsWith('-srgb') ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.minFilter = mips.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = tex.flipY = false;
    tex.needsUpdate = true;
    return tex as unknown as THREE.CompressedTexture;
  }
}
