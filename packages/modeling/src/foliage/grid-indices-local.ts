/** Join adjacent rows with two triangles per cell. */
export function writeQuadGrid(
  indices: Uint32Array,
  columns: number,
  rows: number,
  fromLowerRow = false,
): number {
  const stride = columns + 1;
  const across = fromLowerRow ? -stride : stride;
  let start = fromLowerRow ? stride : 0;
  let index = 0;
  for (let row = 0; row < rows; row++, start += stride) {
    for (let a = start; a < start + columns; a++) {
      const b = a + across;
      indices[index++] = a;
      indices[index++] = b;
      indices[index++] = a + 1;
      indices[index++] = b;
      indices[index++] = b + 1;
      indices[index++] = a + 1;
    }
  }
  return index;
}
