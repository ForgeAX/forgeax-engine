// Independent replacements can each be locally manifold yet introduce the same
// internal diagonal. A mixed cut would then contain four faces on that edge.
// Source endpoints are immutable. Reserve each new position pair once across
// the DAG, conservatively including older cuts that might no longer coexist.
export function scanEdgeHistory(
  source: Uint32Array,
  positions: readonly number[],
  positionCount: number,
) {
  const heads = new Int32Array(positionCount).fill(-1);
  // Each block stores one destination and one next link per undirected edge.
  // Grow only with admitted geometry, without a JS object per edge.
  const capacity = source.length;
  const blocks: Int32Array[] = [];
  let count = 0;
  function insert(a: number, b: number) {
    const i = count % capacity;
    if (i === 0) blocks.push(new Int32Array(capacity * 2));
    const block = blocks[blocks.length - 1] as Int32Array;
    block[2 * i] = b;
    block[2 * i + 1] = heads[a] as number;
    heads[a] = count++;
  }
  function seen(a: number, b: number) {
    let entry = heads[a] as number;
    while (entry >= 0) {
      const block = blocks[Math.floor(entry / capacity)] as Int32Array;
      const offset = 2 * (entry % capacity);
      if (block[offset] === b) return true;
      entry = block[offset + 1] as number;
    }
    return false;
  }
  const at = (indices: Uint32Array, i: number) => positions[indices[i] as number] as number;
  for (let i = 0; i < source.length; i++) {
    const a = at(source, i),
      b = at(source, i % 3 === 2 ? i - 2 : i + 1);
    if (!seen(Math.min(a, b), Math.max(a, b))) insert(Math.min(a, b), Math.max(a, b));
  }
  return (
    before: Uint32Array,
    after: readonly Uint32Array[],
  ): readonly [number, number] | undefined => {
    const child = new Set<number>();
    for (let i = 0; i < before.length; i++) {
      const a = at(before, i),
        b = at(before, i % 3 === 2 ? i - 2 : i + 1);
      child.add(Math.min(a, b) * positionCount + Math.max(a, b));
    }
    const additions: number[] = [];
    for (const indices of after)
      for (let i = 0; i < indices.length; i++) {
        const a = at(indices, i),
          b = at(indices, i % 3 === 2 ? i - 2 : i + 1);
        // Directed boundaries already match, so new edges occur in reverse pairs.
        if (a >= b || child.has(a * positionCount + b)) continue;
        if (seen(a, b)) return [a, b];
        additions.push(a, b);
      }
    for (let i = 0; i < additions.length; i += 2)
      insert(additions[i] as number, additions[i + 1] as number);
    return undefined;
  };
}

// Only diagnose rejected candidates. Distinct attribute rows at the same
// position must still identify the same directed geometric edge.
export function repeatedScanEdge(
  out: Uint32Array,
  classes: readonly number[],
  stride: number,
): readonly [number, number] | undefined {
  const seen = new Set<number>();
  for (let i = 0; i < out.length; i++) {
    const a = classes[out[i] as number] as number;
    const b = classes[out[i % 3 === 2 ? i - 2 : i + 1] as number] as number;
    const key = a * stride + b;
    if (seen.has(key)) return [a, b];
    seen.add(key);
  }
  return undefined;
}

// A new diagonal can result from collapsing either endpoint's neighbours.
// Protect both original one-rings, including every wedge touching the edge.
// Never propagate these extra locks to another group or level.
export function pinScanConflict(
  indices: Uint32Array,
  classes: readonly number[],
  pinned: Uint8Array,
  [a, b]: readonly [number, number],
): boolean {
  const touches = (i: number) => {
    const p = classes[indices[i] as number];
    return p === a || p === b;
  };
  let changed = false;
  for (let i = 0; i < indices.length; i += 3) {
    if (!touches(i) && !touches(i + 1) && !touches(i + 2)) continue;
    for (let j = i; j < i + 3; j++) {
      const v = indices[j] as number;
      if (!pinned[v]) changed = true;
      pinned[v] = 1;
    }
  }
  return changed;
}
