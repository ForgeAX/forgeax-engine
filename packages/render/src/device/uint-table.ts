import type { Result, RhiDevice, RhiError, Texture } from '@forgeax/engine-rhi';
import { ok } from '@forgeax/engine-rhi';

const TEXEL_BYTES = 16;

/** Upload a byte range from the complete CPU image of an RGBA32Uint lookup table. */
export function writeUintTableRangeWithWriter<E>(
  writeTexture: (
    data: ArrayBuffer,
    layout: {
      readonly offset: number;
      readonly bytesPerRow: number;
      readonly rowsPerImage: number;
    },
    origin: { readonly x: number; readonly y: number; readonly z: number },
    size: { readonly width: number; readonly height: number; readonly depthOrArrayLayers: number },
  ) => Result<unknown, E>,
  rowWidth: number,
  source: ArrayBuffer,
  offset: number,
  size: number,
): Result<number, E> {
  const first = Math.floor(offset / TEXEL_BYTES);
  const end = Math.ceil((offset + size) / TEXEL_BYTES);
  let texel = first;
  while (texel < end) {
    const x = texel % rowWidth;
    const y = Math.floor(texel / rowWidth);
    const lineEnd = (y + 1) * rowWidth;
    const rows = x === 0 && end >= lineEnd ? Math.floor((end - texel) / rowWidth) : 1;
    const width = Math.min(end, lineEnd) - texel;
    const written = writeTexture(
      source,
      { offset: texel * TEXEL_BYTES, bytesPerRow: rowWidth * TEXEL_BYTES, rowsPerImage: rows },
      { x, y, z: 0 },
      { width, height: rows, depthOrArrayLayers: 1 },
    );
    if (!written.ok) return written;
    texel += rows > 1 ? rows * rowWidth : width;
  }
  return ok((end - first) * TEXEL_BYTES);
}

/** Upload a byte range from the complete CPU image of an RGBA32Uint lookup table. */
export function writeUintTableRange(
  device: RhiDevice,
  texture: Texture,
  rowWidth: number,
  source: ArrayBuffer,
  offset: number,
  size: number,
): Result<number, RhiError> {
  return writeUintTableRangeWithWriter(
    (data, layout, origin, extent) =>
      device.queue.writeTexture({ texture, origin }, data, layout, extent),
    rowWidth,
    source,
    offset,
    size,
  );
}
