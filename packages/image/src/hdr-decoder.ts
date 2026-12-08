import type { ImageError, Result } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import { imageError } from './errors.js';

/**
 * Decoded HDR image POD.
 *
 * `data` is an interleaved RGBA Float32Array (4 floats per pixel, row-major).
 * Color space is always linear (RGBE is radiance).
 */
export interface HdrDecoded {
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array;
}

const LF = 0x0a;

function hdrDecodeError(reason: string) {
  return err<ImageError>(imageError({ code: 'image-hdr-decode-failed', reason }));
}

function asciiSubstring(bytes: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i] ?? 0);
  return s;
}

/** Decode four RLE channel streams into a reusable interleaved RGBE row; returns next cursor or -1. */
function decodeNewRleScanline(
  bytes: Uint8Array,
  start: number,
  width: number,
  row: Uint8Array,
): number {
  let cursor = start;
  for (let ch = 0; ch < 4; ch++) {
    let x = 0;
    while (x < width) {
      if (cursor >= bytes.length) return -1;
      const code = bytes[cursor++] ?? 0;
      if (code > 128) {
        const count = code - 128;
        if (cursor >= bytes.length || x + count > width) return -1;
        const val = bytes[cursor++] ?? 0;
        for (let k = 0; k < count; k++) row[(x + k) * 4 + ch] = val;
        x += count;
      } else {
        if (code === 0) continue;
        if (cursor + code > bytes.length || x + code > width) return -1;
        for (let k = 0; k < code; k++) row[(x + k) * 4 + ch] = bytes[cursor + k] ?? 0;
        cursor += code;
        x += code;
      }
    }
  }
  return cursor;
}

/**
 * Decode a Radiance RGBE (.hdr) byte stream into linear RGBA float pixels.
 * Old-RLE scanlines return image-hdr-decode-failed.
 */
export function decodeHdr(bytes: Uint8Array): Result<HdrDecoded, ImageError> {
  if (bytes.length < 11) return hdrDecodeError('file too short for Radiance HDR header');
  const magic = asciiSubstring(bytes, 0, 11);
  if (magic !== '#?RADIANCE\n' && magic !== '#?RGBE\n') {
    return hdrDecodeError('missing or invalid Radiance HDR magic; expected #?RADIANCE or #?RGBE');
  }
  let pos = 11;

  // Step 1b: key=value lines until empty line
  let formatFound = false;
  while (pos < bytes.length) {
    const lineEnd = bytes.indexOf(LF, pos);
    if (lineEnd === -1) return hdrDecodeError('header truncated before empty line');
    const line = asciiSubstring(bytes, pos, lineEnd);
    pos = lineEnd + 1;
    if (line === '') break;
    if (line === 'FORMAT=32-bit_rle_rgbe') formatFound = true;
  }
  if (!formatFound) {
    return hdrDecodeError('missing or unsupported FORMAT; expected FORMAT=32-bit_rle_rgbe');
  }

  // Step 1c: resolution line (-Y height +X width)
  if (pos >= bytes.length) return hdrDecodeError('missing resolution line');
  const resLineEnd = bytes.indexOf(LF, pos);
  if (resLineEnd === -1) return hdrDecodeError('resolution line truncated');
  const resLine = asciiSubstring(bytes, pos, resLineEnd);
  pos = resLineEnd + 1;
  const resMatch = /^-Y\s+(\d+)\s+\+X\s+(\d+)\s*$/.exec(resLine);
  if (resMatch === null) {
    return hdrDecodeError(`unexpected resolution line format: "${resLine}"; expected "-Y H +X W"`);
  }
  const height = Number(resMatch[1]);
  const width = Number(resMatch[2]);
  if (height <= 0 || width <= 0) return hdrDecodeError(`invalid dimensions: ${width}x${height}`);

  // Step 2: decode per-scanline new-RLE pixel data into one reusable row scratch buffer
  const out = new Float32Array(width * height * 4);
  const scanlineBytes = width * 4;
  const row = new Uint8Array(scanlineBytes);

  for (let y = 0; y < height; y++) {
    if (pos + 4 > bytes.length) {
      return hdrDecodeError(`truncated at scanline ${y}: expected 4-byte prefix`);
    }
    const p0 = bytes[pos] ?? 0;
    const p1 = bytes[pos + 1] ?? 0;
    const prefixWidth = ((bytes[pos + 2] ?? 0) << 8) | (bytes[pos + 3] ?? 0);
    if (p0 !== 0x02 || p1 !== 0x02 || prefixWidth !== width || width < 8 || width > 32767) {
      return hdrDecodeError(
        'old-RLE format is not supported; only new-RLE (32-bit_rle_rgbe) is accepted',
      );
    }
    const nextPos = decodeNewRleScanline(bytes, pos + 4, width, row);
    if (nextPos === -1) return hdrDecodeError(`RLE decode failed at scanline ${y}`);
    const base = y * scanlineBytes;
    for (let x = 0; x < width; x++) {
      const pixel = x * 4;
      const exponent = row[pixel + 3] ?? 0;
      out[base + pixel + 3] = 1;
      if (exponent === 0) continue;
      const factor = 2 ** (exponent - 136);
      out[base + pixel] = ((row[pixel] ?? 0) + 0.5) * factor;
      out[base + pixel + 1] = ((row[pixel + 1] ?? 0) + 0.5) * factor;
      out[base + pixel + 2] = ((row[pixel + 2] ?? 0) + 0.5) * factor;
    }
    pos = nextPos;
  }

  return ok({ width, height, data: out });
}
