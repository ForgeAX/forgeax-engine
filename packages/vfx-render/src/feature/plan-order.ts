/** Indices [start, end) one emitter group occupies in each of a plan's work arrays. */
export interface GroupDeclarationRanges {
  readonly starts: readonly number[];
  readonly ends: readonly number[];
}

/** Frame passes [start, end) one admitted tick of a stream wrote. */
export interface TickPassRange {
  readonly sequence: number;
  start: number;
  end: number;
}

export function compareKeys(left: { readonly key: string }, right: { readonly key: string }) {
  return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
}

/** Project contiguous declarations into the chosen group order. Only frame passes need an index remap. */
export function reorderDeclarations<T>(
  arrays: readonly T[][],
  ranges: readonly GroupDeclarationRanges[],
  offsets: readonly number[],
  frameIndices?: number[],
): void {
  for (const [index, array] of arrays.entries()) {
    let destination = offsets[index] as number;
    if (destination === array.length) continue;
    const source = array.slice();
    for (const range of ranges) {
      const end = range.ends[index] as number;
      for (let i = range.starts[index] as number; i < end; i++) {
        if (index === 0 && frameIndices) frameIndices[i] = destination;
        array[destination++] = source[i] as T;
      }
    }
  }
}

/** Follow restored frame passes so tick ranges keep addressing their own commands. */
export function remapTickPassRanges(
  ranges: TickPassRange[],
  frameIndices: readonly number[],
): void {
  for (const range of ranges) {
    range.start = frameIndices[range.start] ?? range.start;
    range.end = (frameIndices[range.end - 1] ?? range.end - 1) + 1;
  }
  ranges.sort((left, right) => left.start - right.start);
}

/**
 * Programs own storage, not execution order. Reorder complete tick blocks
 * only when a stream switches programs in this plan. Other stream slots and
 * the ordinary same-program compute chain retain their original order.
 */
export function reorderStreamTickBlocks<T>(
  passes: T[],
  streams: Iterable<{ readonly ranges: TickPassRange[] | undefined }>,
): void {
  let replacements: Map<number, { end: number; read: TickPassRange }> | undefined;
  for (const stream of streams) {
    if (stream.ranges === undefined) continue;
    const ranges = stream.ranges;
    if (
      ranges.every(
        (range, i) => i === 0 || range.sequence >= (ranges[i - 1] as TickPassRange).sequence,
      )
    )
      continue;
    const ordered = [...ranges].sort((left, right) => left.sequence - right.sequence);
    replacements ??= new Map();
    for (const [index, range] of ranges.entries()) {
      replacements.set(range.start, { end: range.end, read: ordered[index] as TickPassRange });
    }
  }
  if (replacements === undefined) return;
  const source = passes.slice();
  let write = 0;
  for (let index = 0; index < source.length; ) {
    const replacement = replacements.get(index);
    if (replacement === undefined) {
      passes[write++] = source[index++] as T;
    } else {
      for (let i = replacement.read.start; i < replacement.read.end; i++)
        passes[write++] = source[i] as T;
      index = replacement.end;
    }
  }
}
