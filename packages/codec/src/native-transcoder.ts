/**
 * Optional native (Zero-WASM) multi-threaded Basis Universal KTX2 transcoder hook for
 * `@forgeax/engine-codec`.
 *
 * Keeps `@forgeax/engine-codec` as the single codec authority across Web (WASM) and
 * Native V8 N-API (macOS/Windows/iOS/Android) without introducing Node-only imports
 * into browser bundles.
 */

import type { PackedTextureLevel } from './basis-transcoder.js';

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
  /** Async multi-threaded OS worker-pool KTX2 transcode (never blocks JS main thread). */
  transcodeKtx2Async(
    bytes: Uint8Array,
    targetFormat: GPUTextureFormat,
  ): Promise<NativeKtx2TranscodeResult>;
}

const NATIVE_CODEC_SYMBOL = Symbol.for('@forgeax/engine-codec.nativeBasisTranscoder');

function globalSlot(): { [NATIVE_CODEC_SYMBOL]?: NativeBasisTranscoderBackend } {
  return globalThis as unknown as { [NATIVE_CODEC_SYMBOL]?: NativeBasisTranscoderBackend };
}

/** Register the process-wide native multi-threaded Basis transcoder backend (Zero-WASM). */
export function registerNativeBasisTranscoder(
  backend: NativeBasisTranscoderBackend | undefined,
): void {
  const slot = globalSlot();
  if (backend === undefined) {
    delete slot[NATIVE_CODEC_SYMBOL];
  } else {
    slot[NATIVE_CODEC_SYMBOL] = backend;
  }
}

/** Return the registered native Basis transcoder backend, or `undefined` on Web/WASM hosts. */
export function getNativeBasisTranscoder(): NativeBasisTranscoderBackend | undefined {
  return globalSlot()[NATIVE_CODEC_SYMBOL];
}

/** True when a native Zero-WASM Basis transcoder is active in this realm. */
export function hasNativeBasisTranscoder(): boolean {
  return getNativeBasisTranscoder() !== undefined;
}
