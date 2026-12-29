/**
 * Basis transcoder glue: lazy-init singleton (D-10) + per-mip KTX2 transcode.
 *
 * `initBasisTranscoder` dynamic-imports the self-built transcoder WASM module on
 * first call and caches it; the second call returns the same instance without
 * re-importing (D-10 main-thread lazy-init -- `Engine.create` does not preload,
 * the first Basis payload triggers this). Each realm that runs transcode tasks
 * holds its own instance (see `textureTranscodeTask`). Both node and browser
 * can `import` this module: the WASM glue is a MODULARIZE factory whose `.mjs`
 * path resolves in both.
 *
 * `transcodeKtx2` opens a parsed KTX2 container's raw bytes as a basis KTX2File,
 * starts transcoding, and transcodes every mip level (mip-major) into the target
 * `GPUTextureFormat`. It returns the block (or pixel) byte arrays per level; it
 * does not upload -- the runtime upload path (M5) consumes these with the block
 * table.
 */

import type { TaskModule } from '@forgeax/engine-types';
import type { CodecError, CodecResult } from './errors.js';
import { codecError } from './errors.js';
import {
  type Ktx2Parsed,
  ktx2ChannelLanes,
  ktx2IsNative,
  ktx2NativeTexture,
  parseKtx2,
} from './ktx2.js';
import {
  getNativeCodecHost,
  type NativeCodecHost,
  registerNativeCodecHost,
} from './native-host.js';
import { attachCodecPluginDescriptor } from './plugin-descriptor.js';
import { transcodeTargetSpecs } from './transcode.js';
import type {
  BasisFile,
  BasisModuleFactory,
  BasisTranscoderModule,
  BasisWasmHost,
  KTX2File,
} from './wasm/basis-types.js';

export interface NativeKtx2TranscodeResult {
  readonly format: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly isSrgb: boolean;
  readonly hasAlpha: boolean;
  readonly levels: readonly PackedTextureLevel[];
  readonly data: Uint8Array;
}

export interface NativeBasisTranscoderBackend {
  transcodeKtx2Async(
    bytes: Uint8Array,
    targetFormat: GPUTextureFormat,
  ): Promise<NativeKtx2TranscodeResult>;
}

const NATIVE_CODEC_SYMBOL = Symbol.for('@forgeax/engine-codec.nativeBasisTranscoder');
const nativeCodecSlot = () =>
  globalThis as unknown as { [NATIVE_CODEC_SYMBOL]?: NativeBasisTranscoderBackend };

export function registerNativeBasisTranscoder(
  backend: NativeBasisTranscoderBackend | undefined,
): void {
  const slot = nativeCodecSlot();
  if (backend === undefined) delete slot[NATIVE_CODEC_SYMBOL];
  else slot[NATIVE_CODEC_SYMBOL] = backend;
}

export function getNativeBasisTranscoder(): NativeBasisTranscoderBackend | undefined {
  const direct = nativeCodecSlot()[NATIVE_CODEC_SYMBOL];
  if (direct !== undefined) return direct;
  const host = getNativeCodecHost();
  if (host?.transcodeKtx2Async) {
    return host as NativeBasisTranscoderBackend;
  }
  return undefined;
}

export function hasNativeBasisTranscoder(): boolean {
  return getNativeBasisTranscoder() !== undefined;
}

export { getNativeCodecHost, type NativeCodecHost, registerNativeCodecHost };

/** How the transcoder WASM module is loaded. Overridable in tests. */
type TranscoderImporter = (host?: BasisWasmHost) => Promise<BasisTranscoderModule>;

function traceBasisPhase(phase: string, detail?: Readonly<Record<string, unknown>>): void {
  const sink = (
    globalThis as typeof globalThis & {
      __forgeaxAssetLoadTrace?: (event: {
        readonly phase: string;
        readonly at: number;
        readonly detail?: Readonly<Record<string, unknown>>;
      }) => void;
    }
  ).__forgeaxAssetLoadTrace;
  if (sink === undefined) return;
  try {
    sink({ phase: `codec.${phase}`, at: Date.now(), ...(detail === undefined ? {} : { detail }) });
  } catch {
    // Diagnostics must never change codec behavior.
  }
}

type BasisFactoryModule = {
  readonly default: BasisModuleFactory<BasisTranscoderModule>;
  readonly compileBasisWasm?: () => Promise<WebAssembly.Module | undefined>;
};

let compiled: Promise<WebAssembly.Module | undefined> | undefined;

/**
 * The transcoder WASM compiled once per realm, or `undefined` where the Host
 * loads it another way. Realms that receive the module instantiate it without
 * fetching or compiling again.
 */
export function compileBasisTranscoderWasm(): Promise<WebAssembly.Module | undefined> {
  compiled ??= import('@forgeax/engine-codec/basis-factory')
    .then((factory) => (factory as BasisFactoryModule).compileBasisWasm?.())
    .catch(() => undefined);
  return compiled;
}

/** A Host that instantiates an already compiled transcoder module. */
export function compiledBasisHost(module: WebAssembly.Module): BasisWasmHost {
  return {
    readWasm: () => Promise.reject(new Error('a compiled Basis module carries no bytes')),
    instantiate: async (imports) => ({
      instance: await WebAssembly.instantiate(module, imports as WebAssembly.Imports),
      module,
    }),
  };
}

const defaultImporter: TranscoderImporter = async (host) => {
  traceBasisPhase('basis.glue.import.start');
  const factory = (await import('@forgeax/engine-codec/basis-factory')).default;
  traceBasisPhase('basis.glue.import.complete');
  traceBasisPhase('basis.wasm.factory.start');
  if (host === undefined) {
    const module = await compileBasisTranscoderWasm();
    if (module !== undefined) host = compiledBasisHost(module);
  }
  const mod = host === undefined ? await factory() : await instantiateOnHost(factory, host);
  traceBasisPhase('basis.wasm.factory.complete');
  traceBasisPhase('basis.initialize.start');
  mod.initializeBasis();
  traceBasisPhase('basis.initialize.complete');
  return mod;
};

function instantiateOnHost(
  factory: BasisModuleFactory<BasisTranscoderModule>,
  host: BasisWasmHost,
): Promise<BasisTranscoderModule> {
  // Emscripten's callback accepts success only. Settle the owning promise on
  // asynchronous Host failure, while preserving the entire factory/finalizer.
  return new Promise((resolve, reject) => {
    factory({
      readWasm: () => host.readWasm(),
      instantiateWasm(
        imports: Parameters<BasisWasmHost['instantiate']>[0],
        receiveInstance: (
          instance: { readonly exports: Record<string, unknown> },
          module?: unknown,
        ) => void,
      ) {
        Promise.resolve()
          .then(() => host.instantiate(imports))
          .then(({ instance, module }) => receiveInstance(instance, module))
          .catch(reject);
        return {};
      },
      onAbort(cause: unknown) {
        // The generated default abort constructor uses global WebAssembly.
        // Its documented hook keeps native failure independent of that global.
        throw new Error('Basis runtime aborted', { cause });
      },
    }).then(resolve, reject);
  });
}

let importer: TranscoderImporter = defaultImporter;

/**
 * Coalesce initialization strongly; retain idle pure codec instances weakly.
 * Callers and open files keep active instances alive. The compiled WASM cache
 * above survives collection where the Host supports it, avoiding recompilation.
 * @internal
 */
let _initPromise: Promise<BasisTranscoderModule> | null = null;
/** @internal Weak initialization result retained while an active caller owns it. */
let _readyPromise: WeakRef<Promise<BasisTranscoderModule>> | undefined;
/** @internal Idle transcoder instance; open files own active instances strongly. */
let _readyModule: WeakRef<BasisTranscoderModule> | undefined;
/**
 * Native Hosts configure instantiation once before texture loading. Keep that
 * recipe independently of an idle instance so later init() calls still work.
 * @internal
 */
let _readyHost: BasisWasmHost | undefined;

/**
 * Lazy-init the Basis transcoder WASM module (D-10 main-thread singleton).
 * First call dynamic-imports + initializes; subsequent calls return the cache.
 * Native Hosts pass their immutable package instantiator before any transcode;
 * `forgeax-native` selects the generated Emscripten factory for bundling.
 */
export function initBasisTranscoder(host?: BasisWasmHost): Promise<BasisTranscoderModule> {
  const held = _initPromise ?? _readyPromise?.deref();
  if (held !== undefined && held !== null) return held;
  const ready = _readyModule?.deref();
  if (ready !== undefined) {
    const result = Promise.resolve(ready);
    _readyPromise = new WeakRef(result);
    return result;
  }
  traceBasisPhase('basis.init.start');
  const selectedHost = host ?? _readyHost;
  const request = importer(selectedHost).then(
    (module) => {
      if (_initPromise === request) {
        _readyModule = new WeakRef(module);
        _readyPromise = new WeakRef(request);
        _readyHost = selectedHost;
        _initPromise = null;
      }
      return module;
    },
    (cause: unknown) => {
      if (_initPromise === request) _initPromise = null;
      throw new Error('codec-init-failed', { cause });
    },
  );
  _initPromise = request;
  return request;
}

/**
 * Test-only: reset the lazy singleton and optionally override the importer.
 * Call with no argument to restore the real WASM importer.
 * @internal
 */
export function _setBasisTranscoderImporter(next?: TranscoderImporter): void {
  importer = next ?? defaultImporter;
  _initPromise = null;
  _readyPromise = undefined;
  _readyModule = undefined;
  _readyHost = undefined;
}

/** One transcoded mip level (mip-major output). */
export interface TranscodedMip {
  readonly level: number;
  readonly width: number;
  readonly height: number;
  /** Transcoded block (compressed) or pixel (uncompressed) bytes for this level. */
  readonly data: Uint8Array;
}

/** Result of transcoding a KTX2 container into a target GPU format. */
export interface TranscodedTexture {
  readonly format: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  /** Mip levels, base (level 0 / largest) first. */
  readonly mips: readonly TranscodedMip[];
}

export interface BasisSourceMeta {
  readonly colorSpace: 'srgb' | 'linear';
}

export interface BasisSourceInspection {
  readonly colorSpace: BasisSourceMeta['colorSpace'];
  readonly profile: 'etc1s' | 'uastc-ldr';
  readonly width: number;
  readonly height: number;
  readonly levelCount: number;
  readonly imageCount: number;
}

/** Inspect a raw Basis source without inferring color from the binary payload. */
export function inspectBasisSource(
  file: BasisFile,
  meta: Partial<BasisSourceMeta>,
  profile: BasisSourceInspection['profile'],
): CodecResult<BasisSourceInspection> {
  if (meta.colorSpace !== 'srgb' && meta.colorSpace !== 'linear') {
    return codecError('ktx2-parse-failed', {
      reason: 'raw Basis source requires Meta.colorSpace=srgb|linear',
    });
  }
  if (file.getNumImages() <= 0 || file.getNumLevels(0) <= 0) {
    return codecError('ktx2-parse-failed', { reason: 'invalid raw Basis source shape' });
  }
  return {
    ok: true,
    value: {
      colorSpace: meta.colorSpace,
      profile,
      width: file.getImageWidth(0, 0),
      height: file.getImageHeight(0, 0),
      levelCount: file.getNumLevels(0),
      imageCount: file.getNumImages(),
    },
  };
}

const transcodeFail = (sourceFormat: string, targetFormat: GPUTextureFormat) =>
  codecError('transcode-failed', { sourceFormat, targetFormat });

const defaultChannelLanes = [0, 1] as const;

/** Keep raw Basis and KTX2 output bytes faithful to the selected GPU format; `lanes`
 * names the RGBA decode lane of each source channel. */
function projectChannels(
  data: Uint8Array,
  channels: 1 | 2 | undefined,
  lanes: readonly number[] = defaultChannelLanes,
): Uint8Array {
  if (channels === undefined) return data;
  const packed = new Uint8Array((data.length / 4) * channels);
  projectChannelsInto(data, channels, lanes, packed);
  return packed;
}

/** `projectChannels` writing into caller-owned memory. */
function projectChannelsInto(
  data: Uint8Array,
  channels: 1 | 2,
  lanes: readonly number[],
  out: Uint8Array,
): void {
  const first = lanes[0] ?? 0;
  if (channels === 1) {
    for (let i = 0; i < out.length; i++) out[i] = data[i * 4 + first] as number;
    return;
  }
  const second = lanes[1] ?? 1;
  for (let dst = 0, src = 0; dst < out.length; dst += 2, src += 4) {
    out[dst] = data[src + first] as number;
    out[dst + 1] = data[src + second] as number;
  }
}

/** One level of a packed texture; levels follow each other base first. */
export interface PackedTextureLevel {
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
}

/** A transcoded texture whose levels share one contiguous buffer. */
export interface PackedTranscodedTexture {
  readonly format: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly levels: readonly PackedTextureLevel[];
  /** Every level, base first, without padding. */
  readonly data: Uint8Array;
}

/** Default upper bound for one transcoded texture output buffer (256 MiB). */
export const DEFAULT_MAX_TRANSCODE_OUTPUT_BYTES = 256 * 1024 * 1024;

/** Cooperative checkpoint offered between levels. */
export interface TranscodeCheckpoint {
  readonly aborted: boolean;
  yield(): Promise<void>;
}

const transcodeAborted = (): Error =>
  Object.assign(new Error('texture transcode cancelled'), { name: 'AbortError' });

/** Concatenate per-level output into one buffer. */
export function packTranscodedTexture(texture: TranscodedTexture): PackedTranscodedTexture {
  const data = new Uint8Array(texture.mips.reduce((t, m) => t + m.data.byteLength, 0));
  let offset = 0;
  const levels = texture.mips.map((mip) => {
    data.set(mip.data, offset);
    offset += mip.data.byteLength;
    return { width: mip.width, height: mip.height, byteLength: mip.data.byteLength };
  });
  return { format: texture.format, width: texture.width, height: texture.height, levels, data };
}

function compactNativeChannelLanes(
  res: NativeKtx2TranscodeResult,
  channels: 1 | 2,
  lanes: readonly number[],
  targetFormat: GPUTextureFormat,
): PackedTranscodedTexture {
  let totalBytes = 0;
  const levels = res.levels.map(({ width, height, byteLength }) => {
    const out = (byteLength / 4) * channels;
    totalBytes += out;
    return { width, height, byteLength: out };
  });
  const data = new Uint8Array(totalBytes);
  projectChannelsInto(res.data, channels, lanes, data);
  return { format: targetFormat, width: res.width, height: res.height, levels, data };
}

async function transcodeKtx2PackedNative(
  nativeBackend: NonNullable<ReturnType<typeof getNativeBasisTranscoder>>,
  parsed: Ktx2Parsed,
  targetFormat: GPUTextureFormat,
  channels: 1 | 2 | undefined,
  checkpoint?: TranscodeCheckpoint,
): Promise<CodecResult<PackedTranscodedTexture>> {
  if (checkpoint?.aborted) throw transcodeAborted();
  const lanes = channels === undefined ? defaultChannelLanes : ktx2ChannelLanes(parsed).lanes;
  const custom = channels !== undefined && (lanes[0] !== 0 || (channels === 2 && lanes[1] !== 1));
  try {
    const res = await nativeBackend.transcodeKtx2Async(
      parsed.rawBytes,
      custom ? 'rgba8unorm' : targetFormat,
    );
    if (checkpoint?.aborted) throw transcodeAborted();
    return {
      ok: true,
      value:
        custom && channels !== undefined
          ? compactNativeChannelLanes(res, channels, lanes, targetFormat)
          : {
              format: targetFormat,
              width: res.width,
              height: res.height,
              levels: res.levels,
              data: res.data,
            },
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return transcodeFail(`native-ktx2-${parsed.dfd?.colorModel ?? 'unknown'}`, targetFormat);
  }
}

function startKtx2Levels(file: KTX2File, targetFormat: GPUTextureFormat): number | CodecError {
  traceBasisPhase('ktx2.file.start');
  if (!file.isValid()) return transcodeFail('invalid-ktx2-file', targetFormat);
  if (file.startTranscoding() === 0) return transcodeFail('start-transcoding-failed', targetFormat);
  const levels = file.getLevels();
  traceBasisPhase('ktx2.file.ready', { levels });
  return levels;
}

async function loadTranscoder(): Promise<CodecResult<BasisTranscoderModule>> {
  try {
    return { ok: true, value: await initBasisTranscoder() };
  } catch {
    return codecError('codec-init-failed', { stage: 'dynamic-import-basis-transcoder' });
  }
}

export async function transcodeKtx2Packed(
  parsed: Ktx2Parsed,
  targetFormat: GPUTextureFormat,
  checkpoint?: TranscodeCheckpoint,
): Promise<CodecResult<PackedTranscodedTexture>> {
  traceBasisPhase('ktx2.transcode.start', { targetFormat });
  const target = transcodeTargetSpecs[targetFormat];
  const model = `dfd-model-${parsed.dfd?.colorModel ?? 'unknown'}`;
  if (target === undefined) return transcodeFail(model, targetFormat);

  const nativeBackend = getNativeBasisTranscoder();
  if (nativeBackend !== undefined)
    return transcodeKtx2PackedNative(
      nativeBackend,
      parsed,
      targetFormat,
      target.channels,
      checkpoint,
    );

  const loaded = await loadTranscoder();
  if (!loaded.ok) return loaded;
  const mod = loaded.value;
  const targetEnum = mod.transcoder_texture_format[target.basis].value;
  const channels = target.channels;
  const lanes = channels === undefined ? defaultChannelLanes : ktx2ChannelLanes(parsed).lanes;
  const file = new mod.KTX2File(parsed.rawBytes);
  try {
    const count = startKtx2Levels(file, targetFormat);
    if (typeof count !== 'number') return count;
    if (!Number.isInteger(count) || count <= 0)
      return transcodeFail('invalid-ktx2-level-count', targetFormat);
    const levels: PackedTextureLevel[] = [];
    let length = 0;
    let scratch = 0;
    for (let level = 0; level < count; level++) {
      const info = file.getImageLevelInfo(level, 0, 0);
      const size = file.getImageTranscodedSizeInBytes(level, 0, 0, targetEnum);
      if (!Number.isSafeInteger(size) || size < 0)
        return transcodeFail('invalid-ktx2-level-size', targetFormat);
      const byteLength = channels === undefined ? size : (size / 4) * channels;
      if (!Number.isSafeInteger(byteLength) || byteLength < 0)
        return transcodeFail('invalid-ktx2-level-size', targetFormat);
      levels.push({ width: info.origWidth, height: info.origHeight, byteLength });
      length += byteLength;
      scratch = Math.max(scratch, size);
      if (
        length > DEFAULT_MAX_TRANSCODE_OUTPUT_BYTES ||
        scratch > DEFAULT_MAX_TRANSCODE_OUTPUT_BYTES
      )
        return transcodeFail('decoded-output-limit-exceeded', targetFormat);
    }
    const data = new Uint8Array(length);
    const rgba = channels === undefined ? undefined : new Uint8Array(scratch);
    const decodeStride = channels === undefined ? 1 : 4 / channels;
    let offset = 0;
    for (let level = 0; level < count; level++) {
      if (level > 0) await checkpoint?.yield();
      if (checkpoint?.aborted) throw transcodeAborted();
      const { byteLength } = levels[level] as PackedTextureLevel;
      const slice = data.subarray(offset, offset + byteLength);
      const dst = rgba === undefined ? slice : rgba.subarray(0, byteLength * decodeStride);
      if (file.transcodeImage(dst, level, 0, 0, targetEnum, 0, -1, -1) === 0)
        return transcodeFail(`${model}-level-${level}`, targetFormat);
      if (channels !== undefined) projectChannelsInto(dst, channels, lanes, slice);
      traceBasisPhase('ktx2.mip.complete', { level });
      offset += byteLength;
    }
    return {
      ok: true,
      value: {
        format: targetFormat,
        width: file.getWidth(),
        height: file.getHeight(),
        levels,
        data,
      },
    };
  } finally {
    file.close();
    file.delete();
  }
}

export async function transcodeKtx2(
  parsed: Ktx2Parsed,
  targetFormat: GPUTextureFormat,
): Promise<CodecResult<TranscodedTexture>> {
  const packed = await transcodeKtx2Packed(parsed, targetFormat);
  if (!packed.ok) return packed;
  const { format, width, height, levels, data } = packed.value;
  let offset = 0;
  const mips = levels.map(({ width: w, height: h, byteLength }, level) => {
    const slice = data.subarray(offset, offset + byteLength);
    offset += byteLength;
    return { level, width: w, height: h, data: slice };
  });
  return { ok: true, value: { format, width, height, mips } };
}

/** Transcode a raw `.basis` file; source color remains a Meta author fact. */
export async function transcodeBasis(
  bytes: Uint8Array,
  targetFormat: GPUTextureFormat,
  checkpoint?: TranscodeCheckpoint,
): Promise<CodecResult<TranscodedTexture>> {
  const loaded = await loadTranscoder();
  if (!loaded.ok) return loaded;
  const mod = loaded.value;
  const target = transcodeTargetSpecs[targetFormat];
  if (target === undefined || mod.BasisFile === undefined)
    return transcodeFail('raw-basis', targetFormat);
  const targetEnum = mod.transcoder_texture_format[target.basis].value;
  const file = new mod.BasisFile(bytes);
  try {
    const levelCount = file.getNumLevels(0);
    if (file.getNumImages() <= 0 || !Number.isInteger(levelCount) || levelCount <= 0)
      return transcodeFail('invalid-basis-file', targetFormat);
    if (file.startTranscoding() === 0)
      return transcodeFail('start-transcoding-failed', targetFormat);
    const mips: TranscodedMip[] = [];
    let totalBytes = 0;
    for (let level = 0; level < levelCount; level++) {
      if (level > 0) await checkpoint?.yield();
      if (checkpoint?.aborted) throw transcodeAborted();
      const size = file.getImageTranscodedSizeInBytes(0, level, targetEnum);
      if (!Number.isSafeInteger(size) || size < 0)
        return transcodeFail(`raw-basis-level-${level}-size`, targetFormat);
      const outputBytes = target.channels === undefined ? size : (size / 4) * target.channels;
      totalBytes += outputBytes;
      if (
        size > DEFAULT_MAX_TRANSCODE_OUTPUT_BYTES ||
        totalBytes > DEFAULT_MAX_TRANSCODE_OUTPUT_BYTES
      ) {
        return transcodeFail('decoded-output-limit-exceeded', targetFormat);
      }
      const data = new Uint8Array(size);
      if (file.transcodeImage(data, 0, level, targetEnum, 0) === 0)
        return transcodeFail(`raw-basis-level-${level}`, targetFormat);
      mips.push({
        level,
        width: file.getImageWidth(0, level),
        height: file.getImageHeight(0, level),
        data: projectChannels(data, target.channels),
      });
    }
    return {
      ok: true,
      value: {
        format: targetFormat,
        width: mips[0]?.width ?? 0,
        height: mips[0]?.height ?? 0,
        mips,
      },
    };
  } finally {
    file.close();
    file.delete();
  }
}

export interface TextureTranscodeRequest {
  readonly encoding: 'basis' | 'ktx2';
  readonly data: Uint8Array;
  readonly target: GPUTextureFormat;
}

/** Derive `request.target` from encoded Basis or KTX2 bytes, levels packed base first. */
export async function transcodeTexturePacked(
  request: TextureTranscodeRequest,
  checkpoint?: TranscodeCheckpoint,
): Promise<CodecResult<PackedTranscodedTexture>> {
  let result: CodecResult<TranscodedTexture>;
  if (request.encoding === 'basis') {
    result = await transcodeBasis(request.data, request.target, checkpoint);
  } else {
    const parsed = parseKtx2(request.data);
    if (!parsed.ok) return parsed;
    if (!ktx2IsNative(parsed.value))
      return transcodeKtx2Packed(parsed.value, request.target, checkpoint);
    result = await ktx2NativeTexture(parsed.value, request.target);
  }
  return result.ok ? { ok: true, value: packTranscodedTexture(result.value) } : result;
}

export const textureTranscodeTask: TaskModule<
  TextureTranscodeRequest,
  CodecResult<PackedTranscodedTexture>,
  WebAssembly.Module
> = {
  shared: () => compileBasisTranscoderWasm(),
  async init({ shared }) {
    await initBasisTranscoder(shared === undefined ? undefined : compiledBasisHost(shared)).catch(
      () => undefined,
    );
  },
  async run(request, context) {
    const result = await transcodeTexturePacked(request, context);
    return result.ok ? { value: result, transfer: [result.value.data.buffer] } : { value: result };
  },
};

/**
 * Cordis descriptor plugin owning the lazy Basis Universal KTX2 WASM transcoder
 * (`basis_transcoder.wasm` ~1.06 MB + JS glue ~59 KB).
 */
export function ktx2BasisDecoderPlugin() {
  return attachCodecPluginDescriptor(
    {
      id: 'forgeax.codec.ktx2-basis',
      displayName: 'KTX2 Basis WASM Transcoder',
      realm: 'shared',
      dependsOn: ['forgeax.codec.ktx2-container'],
      origin: 'engine',
      summary: 'Lazy Basis Universal KTX2 transcoder owning basis_transcoder.wasm.',
    },
    {
      name: 'codec-ktx2-basis',
      apply() {
        // Basis WASM instantiates lazily on first transcode call.
      },
    },
  );
}
