export function deformationRasterExtent(count: number) {
  const verticesPerRow = Math.ceil(Math.sqrt(count / 3) / 16) * 16;
  return { width: verticesPerRow * 3, height: Math.ceil(count / verticesPerRow) };
}

/** Static vertex inputs shared by every instance of this bound mesh. */
export function deformationRasterBindings(bindings: Float32Array, stride = 12) {
  const count = bindings.length / stride;
  const { width, height } = deformationRasterExtent(count);
  const rows = new Float32Array(count * 16);
  for (let v = 0; v < count; v++) {
    const src = v * stride,
      dst = v * 16;
    rows.set(bindings.subarray(src, src + 12), dst);
    rows[dst + 12] = (2 * (((v * 3) % width) + 0.5)) / width - 1;
    rows[dst + 13] = 1 - (2 * (Math.floor((v * 3) / width) + 0.5)) / height;
    rows[dst + 14] = 2 / width;
    if (stride === 13) rows[dst + 15] = Number(bindings[src + 12]);
  }
  return rows;
}
