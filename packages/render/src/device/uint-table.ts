import type { Result, RhiDevice, RhiError, Texture } from '@forgeax/engine-rhi';
import { ok } from '@forgeax/engine-rhi';

const TEXEL_BYTES = 16;

/** Upload a byte range from the complete CPU image of an RGBA32Uint lookup table. */
export function writeUintTableRange(
  device: RhiDevice,
  texture: Texture,
  rowWidth: number,
  source: ArrayBuffer,
  offset: number,
  size: number,
): Result<number, RhiError> {
  const first = Math.floor(offset / TEXEL_BYTES);
  const end = Math.ceil((offset + size) / TEXEL_BYTES);
  let texel = first;
  while (texel < end) {
    const x = texel % rowWidth;
    const y = Math.floor(texel / rowWidth);
    const lineEnd = (y + 1) * rowWidth;
    const rows = x === 0 && end >= lineEnd ? Math.floor((end - texel) / rowWidth) : 1;
    const width = Math.min(end, lineEnd) - texel;
    const written = device.queue.writeTexture(
      { texture, origin: { x, y, z: 0 } },
      source,
      { offset: texel * TEXEL_BYTES, bytesPerRow: rowWidth * TEXEL_BYTES, rowsPerImage: rows },
      { width, height: rows, depthOrArrayLayers: 1 },
    );
    if (!written.ok) return written;
    texel += rows > 1 ? rows * rowWidth : width;
  }
  return ok((end - first) * TEXEL_BYTES);
}
