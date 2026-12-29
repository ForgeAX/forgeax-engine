import type { CodecResult } from './errors.js';
import { attachCodecPluginDescriptor } from './plugin-descriptor.js';
import { _setZstdImporter, decompressZstd } from './zstd.js';

type ZstdDecompress = (dat: Uint8Array) => Uint8Array;

async function loadWasmZstdDecompressor(): Promise<ZstdDecompress> {
  try {
    const { Zstd } = await import('@hpcc-js/wasm-zstd');
    const decoder = await Zstd.load();
    return (bytes) => {
      if (bytes.length === 0) return new Uint8Array(0);
      // Keep decoded output outside the growing WASM arena. Each session is synchronous.
      decoder.resetDecompression();
      const output = decoder.decompressChunk(bytes);
      decoder.decompressEnd();
      return output;
    };
  } catch {
    // Hosts that cannot initialize WASM retain the lightweight pure-JS decoder.
    return import('fzstd').then((mod) => mod.decompress);
  }
}

/**
 * Opt in to the `@hpcc-js/wasm-zstd` (~246 KB) streaming WASM decoder with
 * automatic fallback to pure-JS `fzstd` when WASM initialization fails.
 */
export function enableWasmZstdDecoder(): void {
  _setZstdImporter(loadWasmZstdDecompressor);
}

/** Decompress using the opt-in WASM Zstd decoder (fallback: pure-JS `fzstd`). */
export async function decompressZstdWasm(
  bytes: Uint8Array,
  options?: { readonly maxOutputBytes?: number },
): Promise<CodecResult<Uint8Array>> {
  enableWasmZstdDecoder();
  return decompressZstd(bytes, options);
}

/**
 * Cordis descriptor plugin activating the opt-in `@hpcc-js/wasm-zstd` decoder.
 * Projects that only need lightweight document/pack decompression use `zstdDecoderPlugin`.
 */
export function zstdWasmDecoderPlugin() {
  return attachCodecPluginDescriptor(
    {
      id: 'forgeax.codec.zstd-wasm',
      displayName: 'Zstd WASM Decoder',
      realm: 'shared',
      fallbackGroup: 'forgeax.codec.zstd',
      priority: 10,
      origin: 'engine',
      summary: 'Opt-in @hpcc-js/wasm-zstd streaming decoder with fzstd fallback.',
    },
    {
      name: 'codec-zstd-wasm',
      apply() {
        enableWasmZstdDecoder();
      },
    },
  );
}
