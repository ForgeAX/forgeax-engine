export function readU16Le(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] as number) | ((bytes[offset + 1] as number) << 8)) >>> 0;
}

export function readU32Le(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] as number) |
      ((bytes[offset + 1] as number) << 8) |
      ((bytes[offset + 2] as number) << 16) |
      ((bytes[offset + 3] as number) << 24)) >>>
    0
  );
}

// Fixed 4-byte scalar IEEE-754 codec scratch for zero-allocation f32 reads.
const f32CodecBuf = new ArrayBuffer(4);
const f32CodecU32 = new Uint32Array(f32CodecBuf);
const f32CodecF32 = new Float32Array(f32CodecBuf);

export function readF32Le(bytes: Uint8Array, offset: number): number {
  f32CodecU32[0] = readU32Le(bytes, offset);
  return f32CodecF32[0] as number;
}
