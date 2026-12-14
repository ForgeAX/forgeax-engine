// Level geometry from a tile grid: merge solid cells into few rectangles, so a
// level is tens of static colliders instead of one per tile.

/** A block of solid cells, in cell units. `row` 0 is the first row of the grid. */
export interface GridRectangle {
  readonly column: number;
  readonly row: number;
  readonly columns: number;
  readonly rows: number;
}

/**
 * Cover every solid cell of a row-major grid exactly once with rectangles.
 * A cell is solid when its value is not 0. Each rectangle is as wide as its
 * first row allows, then as tall as that width allows, so the result is
 * deterministic for a given grid; it is small, not guaranteed minimal.
 *
 * ```ts
 * for (const r of mergeGridRectangles(columns, rows, solid))
 *   spawnStaticBox(
 *     (r.column + r.columns / 2) * tile, -(r.row + r.rows / 2) * tile,
 *     (r.columns * tile) / 2, (r.rows * tile) / 2,
 *   );
 * ```
 */
export function mergeGridRectangles(
  columns: number,
  rows: number,
  solid: ArrayLike<number>,
): GridRectangle[] {
  if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 0 || rows < 0)
    throw new RangeError('mergeGridRectangles needs non-negative integer columns and rows');
  if (solid.length !== columns * rows)
    throw new RangeError(`mergeGridRectangles needs ${columns * rows} cells, got ${solid.length}`);
  const covered = new Uint8Array(columns * rows);
  const open = (column: number, row: number) =>
    solid[row * columns + column] !== 0 && covered[row * columns + column] === 0;
  const rectangles: GridRectangle[] = [];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      if (!open(column, row)) continue;
      let width = 1;
      while (column + width < columns && open(column + width, row)) width++;
      let height = 1;
      grow: while (row + height < rows) {
        for (let x = column; x < column + width; x++) if (!open(x, row + height)) break grow;
        height++;
      }
      for (let y = row; y < row + height; y++)
        covered.fill(1, y * columns + column, y * columns + column + width);
      rectangles.push({ column, row, columns: width, rows: height });
      column += width - 1;
    }
  }
  return rectangles;
}
