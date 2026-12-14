import { describe, expect, it } from 'vitest';
import { type GridRectangle, mergeGridRectangles } from '../grid-rectangles.js';

const grid = (...lines: string[]) => ({
  columns: lines[0]?.length ?? 0,
  rows: lines.length,
  solid: Uint8Array.from(lines.join(''), (cell) => (cell === '#' ? 1 : 0)),
});

/** How many rectangles cover each cell. */
function coverage(columns: number, rows: number, rectangles: readonly GridRectangle[]) {
  const count = new Uint8Array(columns * rows);
  for (const r of rectangles)
    for (let y = r.row; y < r.row + r.rows; y++)
      for (let x = r.column; x < r.column + r.columns; x++)
        count[y * columns + x] = (count[y * columns + x] ?? 0) + 1;
  return count;
}

describe('mergeGridRectangles', () => {
  it('covers a floor, a wall and a ledge with three rectangles', () => {
    const level = grid('#.......', '#...##..', '#.......', '########', '########');
    expect(mergeGridRectangles(level.columns, level.rows, level.solid)).toEqual([
      { column: 0, row: 0, columns: 1, rows: 5 },
      { column: 4, row: 1, columns: 2, rows: 1 },
      { column: 1, row: 3, columns: 7, rows: 2 },
    ]);
  });

  it('covers every solid cell exactly once and no empty cell', () => {
    // A fixed pseudo-random grid: the property must hold for any layout.
    let seed = 12345;
    const columns = 37;
    const rows = 23;
    const solid = Uint8Array.from({ length: columns * rows }, () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % 3 === 0 ? 0 : 1;
    });
    const rectangles = mergeGridRectangles(columns, rows, solid);
    expect(Array.from(coverage(columns, rows, rectangles))).toEqual(Array.from(solid));
    expect(rectangles.length).toBeLessThan(solid.reduce((sum, cell) => sum + cell, 0));
  });

  it('returns one rectangle for a full grid and none for an empty one', () => {
    expect(mergeGridRectangles(64, 32, new Uint8Array(64 * 32).fill(1))).toEqual([
      { column: 0, row: 0, columns: 64, rows: 32 },
    ]);
    expect(mergeGridRectangles(64, 32, new Uint8Array(64 * 32))).toEqual([]);
    expect(mergeGridRectangles(0, 0, [])).toEqual([]);
  });

  it('treats any non-zero value as solid', () => {
    expect(mergeGridRectangles(3, 1, [7, 0, 2])).toEqual([
      { column: 0, row: 0, columns: 1, rows: 1 },
      { column: 2, row: 0, columns: 1, rows: 1 },
    ]);
  });

  it('rejects a grid whose size does not match its cells', () => {
    expect(() => mergeGridRectangles(4, 4, new Uint8Array(15))).toThrow(RangeError);
    expect(() => mergeGridRectangles(2.5, 4, new Uint8Array(10))).toThrow(RangeError);
    expect(() => mergeGridRectangles(-1, 4, [])).toThrow(RangeError);
  });
});
