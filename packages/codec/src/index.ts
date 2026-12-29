/**
 * @forgeax/engine-codec
 *
 * Runtime-safe zstd decode + KTX2 container parse for the forgeax asset pipeline.
 * Build-time zstd encode lives in the `./encode` subpath.
 */

export type {
  BasisSourceInspection,
  BasisSourceMeta,
  NativeBasisTranscoderBackend,
  NativeKtx2TranscodeResult,
  PackedTextureLevel,
  PackedTranscodedTexture,
  TextureTranscodeRequest,
  TranscodeCheckpoint,
  TranscodedMip,
  TranscodedTexture,
} from './basis-transcoder.js';
export {
  compileBasisTranscoderWasm,
  compiledBasisHost,
  DEFAULT_MAX_TRANSCODE_OUTPUT_BYTES,
  getNativeBasisTranscoder,
  hasNativeBasisTranscoder,
  initBasisTranscoder,
  inspectBasisSource,
  ktx2BasisDecoderPlugin,
  packTranscodedTexture,
  registerNativeBasisTranscoder,
  textureTranscodeTask,
  transcodeBasis,
  transcodeKtx2,
  transcodeKtx2Packed,
  transcodeTexturePacked,
} from './basis-transcoder.js';
export * from './errors.js';
export type {
  Ktx2NativeFormat,
  Ktx2NativeInspection,
  Ktx2Parsed,
  Ktx2PrecompressedFormat,
} from './ktx2.js';
export {
  decodeBc5ToRg8,
  inspectKtx2Native,
  KTX2_IDENTIFIER,
  ktx2Bc5SourceMismatch,
  ktx2ChannelLanes,
  ktx2ColorSpace,
  ktx2ContainerPlugin,
  ktx2IsNative,
  ktx2LevelsToRGBA,
  ktx2NativeFormat,
  ktx2NativeTexture,
  ktx2PrecompressedFormat,
  parseKtx2,
  unpackKtx2Precompressed,
} from './ktx2.js';
export type {
  DracoTypedArrayName,
  MeshoptDecodeFilter,
  MeshoptDecodeMode,
  NativeCodecHost,
  NativeDracoAttribute,
  NativeDracoDecodeResult,
  NativeDracoIndex,
} from './native-host.js';
export {
  getNativeCodecHost,
  hasNativeCodecHost,
  registerNativeCodecHost,
} from './native-host.js';
export type {
  TranscodeCaps,
  TranscodeChannels,
  TranscodeModel,
  TranscodeSource,
  TranscodeTargetFormat,
} from './transcode.js';
export { selectTranscodeTarget } from './transcode.js';
export type { BasisWasmHost } from './wasm/basis-types.js';
export type { DecompressZstdOptions, RetainedZstdBytes } from './zstd.js';
export {
  copyRetainedZstdBytes,
  DEFAULT_MAX_ZSTD_OUTPUT_BYTES,
  decodeDocumentText,
  decompressRetainedZstd,
  decompressZstd,
  prepareRetainedZstdDecoder,
  retainedZstdBytes,
  zstdDecoderPlugin,
} from './zstd.js';
