import { length, sub, type Tuple3 } from '../../geom';

const LINK = 1.5;
const NEIGHBORS = [0, -1, 1] as const;

/** @internal Over-tolerance samples linked within LINK spacings, largest area first. */
export function coverageRegions(
  samples: readonly Tuple3[],
  distance: Float64Array,
  weight: Float64Array,
  excluded: Int32Array,
  tolerance: number,
  spacing: number,
): number[][] {
  const over: number[] = [];
  for (let i = 0; i < samples.length; i++) if ((distance[i] as number) > tolerance) over.push(i);
  const parent = new Int32Array(over.length).map((_, k) => k);
  const find = (k: number): number => {
    while (parent[k] !== k) {
      parent[k] = parent[parent[k] as number] as number;
      k = parent[k] as number;
    }
    return k;
  };
  const link = LINK * spacing;
  const cells = new Map<string, number[][]>();
  const cellOf = (p: Tuple3) => p.map((x) => Math.floor(x / link)) as Tuple3;
  for (const [k, i] of over.entries()) {
    const p = samples[i] as Tuple3;
    const c = cellOf(p);
    let root = k;
    for (const dx of NEIGHBORS)
      for (const dy of NEIGHBORS)
        for (const dz of NEIGHBORS)
          for (const members of cells.get(`${c[0] + dx},${c[1] + dy},${c[2] + dz}`) ?? []) {
            const other = find(members[0] as number);
            if (root === other) continue;
            for (const m of members) {
              if (!(length(sub(samples[over[m] as number] as Tuple3, p)) <= link)) continue;
              const previous = root;
              root = Math.min(root, other);
              parent[Math.max(previous, other)] = root;
              break;
            }
          }
    const key = `${c[0]},${c[1]},${c[2]}`;
    const bucket = cells.get(key) ?? [];
    // Every list is already connected, so one new edge joins all its members.
    const members = bucket.find((list) => find(list[0] as number) === root);
    if (members === undefined) bucket.push([k]);
    else members.push(k);
    cells.set(key, bucket);
  }
  const groups = new Map<number, number[]>();
  for (const [k, i] of over.entries()) {
    const r = find(k);
    const g = groups.get(r);
    if (g === undefined) groups.set(r, [i]);
    else g.push(i);
  }
  const size = (g: readonly number[]) => g.reduce((s, i) => s + (weight[i] as number), 0);
  const open = (g: readonly number[]) => g.some((i) => (excluded[i] as number) < 0);
  return [...groups.values()].sort(
    (a, b) =>
      Number(open(b)) - Number(open(a)) || size(b) - size(a) || (a[0] as number) - (b[0] as number),
  );
}
