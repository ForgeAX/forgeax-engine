// Static stands are spatially bounded so the renderer can cull each cell
// and submit its trees as a single standard mesh. All placements survive.
export function* forestCells(
  data: ArrayBuffer,
  vertices: number,
  indexCount: number,
  placements: number[],
) {
  const raw = new Float32Array(data, 0, vertices * 12);
  const triangles = new Uint32Array(data, vertices * 48, indexCount);
  const cells = new Map<string, number[]>();
  if (placements.length % 8) throw Error('Invalid forest placement data');
  for (let i = 0; i < placements.length; i += 8) {
    const x = read(placements, i),
      z = read(placements, i + 2);
    const key = `${Math.floor(x / 105)}_${Math.floor(z / 105)}`;
    const cell = cells.get(key) ?? [];
    cell.push(i);
    cells.set(key, cell);
  }
  for (const cell of cells.values()) {
    const n = vertices * cell.length,
      indices = indexCount * cell.length;
    const bytes = new ArrayBuffer(n * 48 + indices * 4);
    const dst = new Float32Array(bytes, 0, n * 12),
      ix = new Uint32Array(bytes, n * 48, indices);
    let off = 0;
    for (const [k, i] of cell.entries()) {
      const x = read(placements, i),
        y = read(placements, i + 1),
        z = read(placements, i + 2);
      const s = read(placements, i + 3),
        cs = read(placements, i + 4),
        sn = read(placements, i + 5),
        shade = read(placements, i + 7);
      const height = s * (0.84 + 0.54 * (shade - 0.69));
      for (let j = 0; j < raw.length; j += 12) {
        const dx = read(raw, j),
          dz = read(raw, j + 2),
          nx = read(raw, j + 3),
          nz = read(raw, j + 5);
        dst[off++] = x + s * (dx * cs - dz * sn);
        dst[off++] = y + height * read(raw, j + 1);
        dst[off++] = z + s * (dx * sn + dz * cs);
        const ny = (read(raw, j + 4) * s) / height,
          norm = Math.hypot(nx, ny, nz);
        dst[off++] = (nx * cs - nz * sn) / norm;
        dst[off++] = ny / norm;
        dst[off++] = (nx * sn + nz * cs) / norm;
        dst[off++] = read(raw, j + 6);
        dst[off++] = read(raw, j + 7);
        for (let c = 0; c < 3; c++) dst[off++] = read(raw, j + 8 + c) * shade;
        dst[off++] = read(raw, j + 11);
      }
      for (let j = 0; j < indexCount; j++)
        ix[k * indexCount + j] = read(triangles, j) + k * vertices;
    }
    yield { bytes, vertices: n, indices };
  }
}
function read(values: ArrayLike<number>, i: number) {
  const x = values[i];
  if (x === undefined) throw Error('Invalid tree geometry');
  return x;
}
