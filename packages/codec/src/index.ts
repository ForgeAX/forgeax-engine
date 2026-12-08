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
  getNativeBasisTranscoder,
  hasNativeBasisTranscoder,
  initBasisTranscoder,
  inspectBasisSource,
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
} from './ktx2.js';
export {
  decodeBc5ToRg8,
  inspectKtx2Native,
  KTX2_IDENTIFIER,
  ktx2Bc5SourceMismatch,
  ktx2ChannelLanes,
  ktx2ColorSpace,
  ktx2IsNative,
  ktx2LevelsToRGBA,
  ktx2NativeFormat,
  ktx2NativeTexture,
  parseKtx2,
} from './ktx2.js';
export type {
  TranscodeCaps,
  TranscodeChannels,
  TranscodeModel,
  TranscodeSource,
  TranscodeTargetFormat,
} from './transcode.js';
export { selectTranscodeTarget } from './transcode.js';
export type { BasisWasmHost } from './wasm/basis-types.js';
export type { RetainedZstdBytes } from './zstd.js';
export {
  copyRetainedZstdBytes,
  decodeDocumentText,
  decompressRetainedZstd,
  decompressZstd,
  prepareRetainedZstdDecoder,
  retainedZstdBytes,
} from './zstd.js';
