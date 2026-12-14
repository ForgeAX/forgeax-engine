// The level is text: one character per one-metre tile, top row first.
//   # solid ground   = solid platform   o coin   G goal   P player start
export const LEVEL = [
  '........................',
  '........................',
  '........................',
  '........................',
  '........................',
  '........====............',
  '........................',
  '...................o..G.',
  '..............o..#######',
  '.P....o.....############',
  '########################',
  '########################',
] as const;

export interface Cell {
  readonly x: number;
  readonly y: number;
}

export interface Level {
  readonly columns: number;
  readonly rows: number;
  /** Row-major, top row first: 1 where a tile blocks movement. */
  readonly solid: Uint8Array;
  /** Row-major, top row first: the character of each tile. */
  readonly cells: string;
  readonly start: Cell;
  readonly goal: Cell;
  readonly coins: readonly Cell[];
}

/** World position of the centre of a tile: x grows right, y grows up, row 0 is the top row. */
export function tileCentre(level: Pick<Level, 'rows'>, column: number, row: number): Cell {
  return { x: column + 0.5, y: level.rows - row - 0.5 };
}

export function parseLevel(rows: readonly string[]): Level {
  const columns = rows[0]?.length ?? 0;
  if (columns === 0 || rows.some((row) => row.length !== columns))
    throw new Error('every level row needs the same, non-zero length');
  const cells = rows.join('');
  const size = { rows: rows.length };
  const find = (tile: string): Cell[] => {
    const found: Cell[] = [];
    for (let index = 0; index < cells.length; index++)
      if (cells[index] === tile)
        found.push(tileCentre(size, index % columns, Math.floor(index / columns)));
    return found;
  };
  const [start] = find('P');
  const [goal] = find('G');
  if (start === undefined || goal === undefined)
    throw new Error('a level needs one P (player start) and one G (goal)');
  return {
    columns,
    rows: rows.length,
    solid: Uint8Array.from(cells, (tile) => (tile === '#' || tile === '=' ? 1 : 0)),
    cells,
    start,
    goal,
    coins: find('o'),
  };
}
