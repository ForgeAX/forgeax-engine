/** Join adjacent rows with two triangles per cell. The torus winds from the lower row. */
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

/** Stitch latitude rings, omitting the collapsed triangle at each pole. */
export function poleGridIndices(columns: number, rows: number): Uint32Array {
  const indices = new Uint32Array(columns * (rows - 2) * 6);
  const stride = columns + 1;
  let index = 0;
  for (let row = 0; row < rows - 1; row++) {
    for (let column = 0; column < columns; column++) {
      const a = row * stride + column + 1;
      const b = a - 1;
      const c = (row + 1) * stride + column;
      const d = c + 1;
      if (row !== 0) {
        indices[index++] = a;
        indices[index++] = b;
        indices[index++] = d;
      }
      if (row !== rows - 2) {
        indices[index++] = b;
        indices[index++] = c;
        indices[index++] = d;
      }
    }
  }
  return indices;
}
