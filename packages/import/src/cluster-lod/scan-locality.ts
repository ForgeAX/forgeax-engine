// Weak links connect disconnected cluster islands without reweighting shared edges.
const MAX_RUN_EXCLUSIVE = 128;
const SEARCH_STEPS_PER_DIRECTION = 16;
const NEAREST_LINKS = 5;

type Adjacency = Map<number, number>[];

function labelIslands(edges: Adjacency): Int32Array {
  const labels = new Int32Array(edges.length).fill(-1);
  const pending: number[] = [];
  for (let root = 0; root < edges.length; root++) {
    if (labels[root] !== -1) continue;
    labels[root] = root;
    pending.push(root);
    while (pending.length) {
      const id = pending.pop() as number;
      for (const other of (edges[id] as Map<number, number>).keys()) {
        if (labels[other] !== -1) continue;
        labels[other] = root;
        pending.push(other);
      }
    }
  }
  return labels;
}

interface Run {
  start: number;
  end: number;
}

function islandRuns(order: readonly number[], labels: Int32Array): Run[] {
  const runs = new Array<Run>(order.length);
  let start = 0;
  while (start < order.length) {
    const label = labels[order[start] as number];
    let end = start + 1;
    while (end < order.length && labels[order[end] as number] === label) end++;
    runs.fill({ start, end }, start, end);
    start = end;
  }
  return runs;
}

function nearestAcrossRuns(
  order: readonly number[],
  runs: readonly Run[],
  labels: Int32Array,
  centers: Float64Array,
  index: number,
): number[] {
  const id = order[index] as number;
  const candidates: { id: number; distance: number }[] = [];
  for (const step of [-1, 1]) {
    let cursor = index;
    for (let visit = 0; visit < SEARCH_STEPS_PER_DIRECTION; visit++) {
      cursor += step;
      const other = order[cursor];
      if (other === undefined) break;
      if (labels[other] === labels[id]) {
        const run = runs[cursor] as Run;
        cursor = step < 0 ? run.start : run.end - 1;
        continue;
      }
      let distance = 0;
      for (let axis = 0; axis < 3; axis++) {
        const delta = (centers[id * 3 + axis] as number) - (centers[other * 3 + axis] as number);
        distance += delta * delta;
      }
      candidates.push({ id: other, distance });
    }
  }
  return candidates
    .sort((a, b) => a.distance - b.distance)
    .slice(0, NEAREST_LINKS)
    .map((c) => c.id);
}

export function linkScanIslands(
  edges: Adjacency,
  spatialOrder: () => { order: readonly number[]; centers: Float64Array },
  weight: number,
): void {
  const labels = labelIslands(edges);
  if (labels.every((label) => label === 0)) return;
  const { order, centers } = spatialOrder();
  const runs = islandRuns(order, labels);
  for (let i = 0; i < order.length; i++) {
    const run = runs[i] as Run;
    if (run.end - run.start >= MAX_RUN_EXCLUSIVE) continue;
    const id = order[i] as number;
    for (const other of nearestAcrossRuns(order, runs, labels, centers, i)) {
      (edges[id] as Map<number, number>).set(other, weight);
      (edges[other] as Map<number, number>).set(id, weight);
    }
  }
}
