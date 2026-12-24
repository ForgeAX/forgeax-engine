import type { RegisteredClusterLodAsset } from './cluster-lod-controller.js';
import {
  CLUSTER_LOD_CLUSTER_STRIDE_BYTES,
  CLUSTER_LOD_GROUP_STRIDE_BYTES,
} from './cluster-lod-types.js';

type CutAsset = Pick<RegisteredClusterLodAsset, 'tables' | 'maxLodLevel' | 'groupLevelZeroBased'>;

interface Summary {
  signature: number;
  selectedClusters: number;
  selectedIndices: number;
  overflow: boolean;
  levelHistogram: number[];
}

export interface OrthographicSummaryTable {
  readonly errors: Float32Array;
  readonly summaries: readonly Summary[];
}

// Budget numeric slots per live VSM cut, including the sort and inverse order.
// At most 4096 summaries and histograms. Larger tables keep the direct scan.
const MAX_SUMMARY_WORDS = 32 * 1024;

function emptySummary(levels: number, signature: number): Summary {
  return {
    signature,
    selectedClusters: 0,
    selectedIndices: 0,
    overflow: false,
    levelHistogram: new Array<number>(levels).fill(0),
  };
}

function accumulateClusters(asset: CutAsset, rank: Uint32Array, summaries: Summary[]): void {
  const { clustersBytes, groupsBytes, clusterCount } = asset.tables;
  const clusters = new DataView(
    clustersBytes.buffer,
    clustersBytes.byteOffset,
    clustersBytes.byteLength,
  );
  const groups = new DataView(groupsBytes.buffer, groupsBytes.byteOffset, groupsBytes.byteLength);
  for (let c = 0; c < clusterCount; c++) {
    const offset = c * CLUSTER_LOD_CLUSTER_STRIDE_BYTES;
    const producer = clusters.getUint32(offset, true);
    const start = rank[producer] as number;
    const end = rank[clusters.getUint32(offset + 4, true)] as number;
    // Rank zero means never accepted, including disabled chains and beyond-root.
    if (!start || (end && start >= end)) continue;
    const count = clusters.getUint32(offset + 12, true);
    const level =
      producer === 0
        ? 0
        : (groups.getUint32((producer - 1) * CLUSTER_LOD_GROUP_STRIDE_BYTES + 28, true) & 0xffff) +
          Number(asset.groupLevelZeroBased);
    const add = summaries[start] as Summary;
    add.selectedClusters++;
    add.selectedIndices += count;
    add.levelHistogram[level] = (add.levelHistogram[level] as number) + 1;
    if (end) {
      const remove = summaries[end] as Summary;
      remove.selectedClusters--;
      remove.selectedIndices -= count;
      remove.levelHistogram[level] = (remove.levelHistogram[level] as number) - 1;
    }
  }
}

// A cluster contributes iff its producer passes and its consumer fails.
// Sort the immutable closure errors, coalesce exact ties and record each
// interval's two endpoints once. No division or rounded scale keys.
export function buildOrthographicSummaryTable(
  asset: CutAsset,
  errors: Float32Array,
  signature: number,
): OrthographicSummaryTable | null {
  const levels = asset.maxLodLevel + 1;
  // Each possible prefix has four scalar fields and a histogram. Three
  // typed arrays hold order, rank and threshold for each input error.
  if ((errors.length + 1) * (levels + 4) + errors.length * 3 > MAX_SUMMARY_WORDS) return null;
  const order = new Uint32Array(errors.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  order.sort((a, b) => (errors[a] as number) - (errors[b] as number));
  const rank = new Uint32Array(errors.length);
  const thresholds = new Float32Array(errors.length);
  const summaries = [emptySummary(levels, signature)];
  let n = 0;
  for (const i of order) {
    const e = errors[i] as number;
    if (e < 0) continue;
    if (n === 0 || e !== thresholds[n - 1]) {
      thresholds[n++] = e;
      summaries.push(emptySummary(levels, signature));
    }
    rank[i] = n;
  }
  accumulateClusters(asset, rank, summaries);
  for (let i = 1; i < summaries.length; i++) {
    const prev = summaries[i - 1] as Summary;
    const row = summaries[i] as Summary;
    row.selectedIndices += prev.selectedIndices;
    row.selectedClusters += prev.selectedClusters;
    for (let l = 0; l < levels; l++)
      row.levelHistogram[l] =
        (row.levelHistogram[l] as number) + (prev.levelHistogram[l] as number);
  }
  return { errors: thresholds.subarray(0, n), summaries };
}

export function selectOrthographicSummary(table: OrthographicSummaryTable, scale: number): Summary {
  let lo = 0;
  let hi = table.errors.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (1 > Math.fround(scale * (table.errors[mid] as number))) lo = mid + 1;
    else hi = mid;
  }
  return table.summaries[lo] as Summary;
}
