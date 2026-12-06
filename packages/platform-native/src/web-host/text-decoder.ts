// Chunked UTF-8 TextDecoder and Response text/json override for V8 Hosts.
// Prevents per-byte ConsString heap blowup when decoding multi-MB JSON payloads.

function toUint8Array(input: AllowSharedBufferSource): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input);
}

const DECODE_CHUNK_SIZE = 8192;

function flushCodeUnits(codes: number[], count: number, parts: string[]): void {
  if (count === 0) return;
  const slice = count === DECODE_CHUNK_SIZE ? codes : codes.slice(0, count);
  parts.push(String.fromCharCode.apply(null, slice));
}

function decodeMultiByteCodePoint(
  bytes: Uint8Array,
  b0: number,
  index: number,
  len: number,
): { codePoint: number; nextIndex: number } {
  if ((b0 & 0xe0) === 0xc0 && index < len) {
    return { codePoint: ((b0 & 0x1f) << 6) | ((bytes[index] ?? 0) & 0x3f), nextIndex: index + 1 };
  }
  if ((b0 & 0xf0) === 0xe0 && index + 1 < len) {
    const b1 = bytes[index] ?? 0;
    const b2 = bytes[index + 1] ?? 0;
    return {
      codePoint: ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f),
      nextIndex: index + 2,
    };
  }
  if ((b0 & 0xf8) === 0xf0 && index + 2 < len) {
    const b1 = bytes[index] ?? 0;
    const b2 = bytes[index + 1] ?? 0;
    const b3 = bytes[index + 2] ?? 0;
    return {
      codePoint: ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f),
      nextIndex: index + 3,
    };
  }
  return { codePoint: 0xfffd, nextIndex: index };
}

function decodeUtf8Bytes(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return '';
  const codes = new Array<number>(DECODE_CHUNK_SIZE);
  const parts: string[] = [];
  let count = 0;
  let i = 0;

  while (i < len) {
    const b0 = bytes[i++] ?? 0;
    if (b0 < 0x80) {
      codes[count++] = b0;
    } else {
      const { codePoint, nextIndex } = decodeMultiByteCodePoint(bytes, b0, i, len);
      i = nextIndex;
      if (codePoint > 0xffff) {
        const cp = codePoint - 0x10000;
        if (count + 2 > DECODE_CHUNK_SIZE) {
          flushCodeUnits(codes, count, parts);
          count = 0;
        }
        codes[count++] = 0xd800 + (cp >> 10);
        codes[count++] = 0xdc00 + (cp & 0x3ff);
        continue;
      }
      codes[count++] = codePoint;
    }
    if (count >= DECODE_CHUNK_SIZE) {
      flushCodeUnits(codes, count, parts);
      count = 0;
    }
  }
  flushCodeUnits(codes, count, parts);
  return parts.length === 1 ? (parts[0] ?? '') : parts.join('');
}

export class FastChunkedTextDecoder {
  readonly encoding: string;
  readonly fatal = false;
  readonly ignoreBOM = false;

  constructor(encoding = 'utf-8') {
    this.encoding = String(encoding).toLowerCase();
  }

  decode(input?: AllowSharedBufferSource | null): string {
    if (!input) return '';
    return decodeUtf8Bytes(toUint8Array(input));
  }
}

export interface TextDecoderLike {
  readonly encoding: string;
  decode(input?: AllowSharedBufferSource | null): string;
}

export function installFastTextDecoder(
  target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): TextDecoderLike {
  // Preserve native C++ TextDecoder when the host exposes `__forgeaxUtf8Decode`.
  if (
    typeof target.__forgeaxUtf8Decode === 'function' &&
    typeof target.TextDecoder === 'function'
  ) {
    const NativeDecoder = target.TextDecoder as new (encoding?: string) => TextDecoderLike;
    return new NativeDecoder();
  }

  Object.defineProperty(target, 'TextDecoder', {
    value: FastChunkedTextDecoder,
    configurable: true,
    writable: true,
  });
  const decoder = new FastChunkedTextDecoder();
  const responseCtor = target.Response as
    | (((...args: unknown[]) => unknown) & { prototype?: Record<string, unknown> })
    | undefined;
  if (typeof responseCtor === 'function' && responseCtor.prototype) {
    responseCtor.prototype.text = async function (this: {
      arrayBuffer: () => Promise<ArrayBuffer>;
    }) {
      return decoder.decode(await this.arrayBuffer());
    };
    responseCtor.prototype.json = async function (this: { text: () => Promise<string> }) {
      return JSON.parse(await this.text());
    };
  }
  return decoder;
}
