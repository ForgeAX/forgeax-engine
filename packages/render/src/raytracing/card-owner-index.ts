/** Card geometry, owner/state, and the two in-place directory/link words. */
export const CARD_LOOKUP_PROJECTION_BYTES = 80;
export const CARD_OWNER_EMPTY = 0xffffffff;
/** Magic words marking a self-validating trailing per-owner Card BVH in the same storage buffer. */
export const CARD_BVH_MAGIC = 0x43425648;
const CARD_BVH_DIRTY_MAGIC = 0x43425644;
const CARD_BVH_NODE_TAG = 0x42564800;
const CARD_BVH_MIN_CARDS = 8;

interface CardBvhItem {
  readonly tile: number;
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly halfDiag: number;
  readonly depthEps: number;
}

/** Allocate a Card projection buffer with space for a trailing per-owner BVH. */
export function cardProjectionBufferBytes(cardCapacity: number): Uint8Array {
  const cap = Math.max(1, cardCapacity);
  const bytes = new Uint8Array((cap * 4 + 1) * CARD_LOOKUP_PROJECTION_BYTES);
  const view = new DataView(bytes.buffer);
  for (let tile = 0; tile < cap; tile++)
    view.setUint32(tile * CARD_LOOKUP_PROJECTION_BYTES + 64, CARD_OWNER_EMPTY, true);
  const trailer = cap * 4 * CARD_LOOKUP_PROJECTION_BYTES;
  view.setUint32(trailer + 64, CARD_BVH_DIRTY_MAGIC, true);
  view.setUint32(trailer + 68, cap, true);
  return bytes;
}

function detectBvhCapacity(view: DataView, totalSlots: number): number | undefined {
  if (totalSlots < 5 || (totalSlots - 1) % 4 !== 0) return undefined;
  const cap = (totalSlots - 1) / 4;
  if (cap >= 0x400000) return undefined;
  const trailer = cap * 4 * CARD_LOOKUP_PROJECTION_BYTES;
  const magic = view.getUint32(trailer + 64, true);
  if (magic !== CARD_BVH_MAGIC && magic !== CARD_BVH_DIRTY_MAGIC) return undefined;
  return view.getUint32(trailer + 68, true) === cap ? cap : undefined;
}

function readCardBvhItem(view: DataView, tile: number): CardBvhItem {
  const o = tile * CARD_LOOKUP_PROJECTION_BYTES;
  const ox = view.getFloat32(o, true),
    oy = view.getFloat32(o + 4, true),
    oz = view.getFloat32(o + 8, true);
  const ux = view.getFloat32(o + 16, true),
    uy = view.getFloat32(o + 20, true),
    uz = view.getFloat32(o + 24, true),
    uw = view.getFloat32(o + 28, true);
  const vx = view.getFloat32(o + 32, true),
    vy = view.getFloat32(o + 36, true),
    vz = view.getFloat32(o + 40, true),
    vw = view.getFloat32(o + 44, true);
  const nx = view.getFloat32(o + 48, true),
    ny = view.getFloat32(o + 52, true),
    nz = view.getFloat32(o + 56, true),
    nw = view.getFloat32(o + 60, true);
  const dux = ux * uw,
    duy = uy * uw,
    duz = uz * uw;
  const dvx = vx * vw,
    dvy = vy * vw,
    dvz = vz * vw;
  const dnx = -nx * nw,
    dny = -ny * nw,
    dnz = -nz * nw;
  const minX = ox + Math.min(0, dux) + Math.min(0, dvx) + Math.min(0, dnx);
  const maxX = ox + Math.max(0, dux) + Math.max(0, dvx) + Math.max(0, dnx);
  const minY = oy + Math.min(0, duy) + Math.min(0, dvy) + Math.min(0, dny);
  const maxY = oy + Math.max(0, duy) + Math.max(0, dvy) + Math.max(0, dny);
  const minZ = oz + Math.min(0, duz) + Math.min(0, dvz) + Math.min(0, dnz);
  const maxZ = oz + Math.max(0, duz) + Math.max(0, dvz) + Math.max(0, dnz);
  return {
    tile,
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    cx: 0.5 * (minX + maxX),
    cy: 0.5 * (minY + maxY),
    cz: 0.5 * (minZ + maxZ),
    nx,
    ny,
    nz,
    halfDiag: 0.5 * Math.hypot(uw, vw),
    depthEps: nw / 1024,
  };
}

function writeBvhNode(
  view: DataView,
  nodeIndex: number,
  items: readonly CardBvhItem[],
  start: number,
  end: number,
  left: number,
  right: number,
  isLeaf: number,
): void {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  let nMinX = Infinity,
    nMinY = Infinity,
    nMinZ = Infinity;
  let nMaxX = -Infinity,
    nMaxY = -Infinity,
    nMaxZ = -Infinity;
  let halfDiag = 0,
    depthEps = 0;
  for (let i = start; i < end; i++) {
    const it = items[i];
    if (it === undefined) continue;
    if (it.minX < minX) minX = it.minX;
    if (it.minY < minY) minY = it.minY;
    if (it.minZ < minZ) minZ = it.minZ;
    if (it.maxX > maxX) maxX = it.maxX;
    if (it.maxY > maxY) maxY = it.maxY;
    if (it.maxZ > maxZ) maxZ = it.maxZ;
    if (it.nx < nMinX) nMinX = it.nx;
    if (it.ny < nMinY) nMinY = it.ny;
    if (it.nz < nMinZ) nMinZ = it.nz;
    if (it.nx > nMaxX) nMaxX = it.nx;
    if (it.ny > nMaxY) nMaxY = it.ny;
    if (it.nz > nMaxZ) nMaxZ = it.nz;
    if (it.halfDiag > halfDiag) halfDiag = it.halfDiag;
    if (it.depthEps > depthEps) depthEps = it.depthEps;
  }
  const o = nodeIndex * CARD_LOOKUP_PROJECTION_BYTES;
  view.setFloat32(o, minX, true);
  view.setFloat32(o + 4, minY, true);
  view.setFloat32(o + 8, minZ, true);
  view.setFloat32(o + 12, halfDiag, true);
  view.setFloat32(o + 16, maxX, true);
  view.setFloat32(o + 20, maxY, true);
  view.setFloat32(o + 24, maxZ, true);
  view.setFloat32(o + 28, depthEps, true);
  view.setFloat32(o + 32, nMinX, true);
  view.setFloat32(o + 36, nMinY, true);
  view.setFloat32(o + 40, nMinZ, true);
  view.setFloat32(o + 44, 0, true);
  view.setFloat32(o + 48, nMaxX, true);
  view.setFloat32(o + 52, nMaxY, true);
  view.setFloat32(o + 56, nMaxZ, true);
  view.setFloat32(o + 60, isLeaf === 1 ? 0 : right, true);
  view.setUint32(o + 64, CARD_BVH_NODE_TAG | isLeaf, true);
  view.setUint32(o + 68, left, true);
  view.setUint32(o + 72, 0, true);
  view.setUint32(o + 76, isLeaf, true);
}

function cardDirectionBucket(it: CardBvhItem): number {
  const ax = Math.abs(it.nx),
    ay = Math.abs(it.ny),
    az = Math.abs(it.nz);
  if (ax >= ay && ax >= az) return it.nx >= 0 ? 0 : 1;
  if (ay >= az) return it.ny >= 0 ? 2 : 3;
  return it.nz >= 0 ? 4 : 5;
}

function boxSurfaceArea(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): number {
  const dx = Math.max(0, maxX - minX);
  const dy = Math.max(0, maxY - minY);
  const dz = Math.max(0, maxZ - minZ);
  return dx * dy + dy * dz + dz * dx;
}

function itemAxisCenter(it: CardBvhItem, axis: number): number {
  if (axis === 0) return it.cx;
  return axis === 1 ? it.cy : it.cz;
}

interface SahBin {
  count: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

function emptySahBin(): SahBin {
  return {
    count: 0,
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
  };
}

function expandSahBin(
  dst: SahBin,
  src: {
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
  },
): void {
  dst.minX = Math.min(dst.minX, src.minX);
  dst.minY = Math.min(dst.minY, src.minY);
  dst.minZ = Math.min(dst.minZ, src.minZ);
  dst.maxX = Math.max(dst.maxX, src.maxX);
  dst.maxY = Math.max(dst.maxY, src.maxY);
  dst.maxZ = Math.max(dst.maxZ, src.maxZ);
}

function sahBinArea(b: SahBin): number {
  return b.count > 0 ? boxSurfaceArea(b.minX, b.minY, b.minZ, b.maxX, b.maxY, b.maxZ) : 0;
}

function axisCenterRange(items: readonly CardBvhItem[], start: number, end: number, axis: number) {
  let cMin = Infinity,
    cMax = -Infinity;
  for (let i = start; i < end; i++) {
    const it = items[i];
    if (it === undefined) continue;
    const c = itemAxisCenter(it, axis);
    cMin = Math.min(cMin, c);
    cMax = Math.max(cMax, c);
  }
  return { cMin, span: cMax - cMin };
}

function buildSahAxisBins(
  items: readonly CardBvhItem[],
  start: number,
  end: number,
  axis: number,
  cMin: number,
  invSpan: number,
  binCount: number,
): SahBin[] {
  const bins: SahBin[] = Array.from({ length: binCount }, emptySahBin);
  for (let i = start; i < end; i++) {
    const it = items[i];
    if (it === undefined) continue;
    const idx = Math.min(
      binCount - 1,
      Math.max(0, Math.floor((itemAxisCenter(it, axis) - cMin) * invSpan)),
    );
    const bin = bins[idx];
    if (bin === undefined) continue;
    bin.count++;
    expandSahBin(bin, it);
  }
  return bins;
}

function bestSahSplitOnAxis(
  items: readonly CardBvhItem[],
  start: number,
  end: number,
  axis: number,
  maxSide: number,
): { readonly cost: number; readonly splitPos: number } {
  const BINS = 8;
  const { cMin, span } = axisCenterRange(items, start, end, axis);
  if (!(span > 1e-6)) return { cost: Infinity, splitPos: 0 };
  const bins = buildSahAxisBins(items, start, end, axis, cMin, BINS / span, BINS);
  const leftArea = new Float64Array(BINS - 1);
  const leftCount = new Int32Array(BINS - 1);
  const leftAcc = emptySahBin();
  for (let b = 0; b < BINS - 1; b++) {
    const bin = bins[b];
    if (bin !== undefined && bin.count > 0) {
      leftAcc.count += bin.count;
      expandSahBin(leftAcc, bin);
    }
    leftCount[b] = leftAcc.count;
    leftArea[b] = sahBinArea(leftAcc);
  }
  let bestCost = Infinity,
    bestSplitPos = 0;
  const rightAcc = emptySahBin();
  for (let b = BINS - 1; b >= 1; b--) {
    const bin = bins[b];
    if (bin !== undefined && bin.count > 0) {
      rightAcc.count += bin.count;
      expandSahBin(rightAcc, bin);
    }
    const l = leftCount[b - 1] ?? 0;
    const r = rightAcc.count;
    if (l === 0 || r === 0 || l > maxSide || r > maxSide) continue;
    const cost = l * (leftArea[b - 1] ?? 0) + r * sahBinArea(rightAcc);
    if (cost < bestCost) {
      bestCost = cost;
      bestSplitPos = cMin + (b * span) / BINS;
    }
  }
  return { cost: bestCost, splitPos: bestSplitPos };
}

function chooseSahSplit(
  items: readonly CardBvhItem[],
  start: number,
  end: number,
  maxSide: number,
): { readonly axis: number; readonly splitPos: number; readonly useMedian: boolean } {
  let bestCost = Infinity,
    bestAxis = 0,
    bestSplitPos = 0;
  for (let axis = 0; axis < 3; axis++) {
    const cand = bestSahSplitOnAxis(items, start, end, axis, maxSide);
    if (cand.cost < bestCost) {
      bestCost = cand.cost;
      bestAxis = axis;
      bestSplitPos = cand.splitPos;
    }
  }
  return {
    axis: bestAxis,
    splitPos: bestSplitPos,
    useMedian: !Number.isFinite(bestCost) || end - start <= 4,
  };
}

function partitionCardItems(
  items: CardBvhItem[],
  start: number,
  end: number,
  depth: number,
): number {
  const count = end - start;
  // Guarantees tree depth <= 14 (fits WGSL 16-entry traversal stack with zero overflow).
  const maxSide = 1 << Math.max(1, 14 - depth);
  const split = chooseSahSplit(items, start, end, maxSide);
  if (!split.useMedian) {
    const left: CardBvhItem[] = [];
    const right: CardBvhItem[] = [];
    for (let i = start; i < end; i++) {
      const it = items[i];
      if (it === undefined) continue;
      if (itemAxisCenter(it, split.axis) < split.splitPos) left.push(it);
      else right.push(it);
    }
    if (left.length > 0 && right.length > 0 && left.length <= maxSide && right.length <= maxSide) {
      for (let i = 0; i < left.length; i++) {
        const it = left[i];
        if (it !== undefined) items[start + i] = it;
      }
      for (let i = 0; i < right.length; i++) {
        const it = right[i];
        if (it !== undefined) items[start + left.length + i] = it;
      }
      return start + left.length;
    }
  }
  const slice = items.slice(start, end);
  slice.sort((a, b) => itemAxisCenter(a, split.axis) - itemAxisCenter(b, split.axis));
  for (let i = 0; i < slice.length; i++) {
    const moved = slice[i];
    if (moved !== undefined) items[start + i] = moved;
  }
  return start + (count >> 1);
}

function buildCardBvhSubtree(
  view: DataView,
  items: CardBvhItem[],
  start: number,
  end: number,
  cursor: { next: number },
  depth: number,
): number {
  const nodeIndex = cursor.next++;
  const count = end - start;
  if (count <= 2) {
    const c0 = items[start]?.tile ?? CARD_OWNER_EMPTY;
    const c1 = count === 2 ? (items[start + 1]?.tile ?? CARD_OWNER_EMPTY) : CARD_OWNER_EMPTY;
    writeBvhNode(view, nodeIndex, items, start, end, c0, c1, count);
    return nodeIndex;
  }
  const mid = partitionCardItems(items, start, end, depth);
  const left = buildCardBvhSubtree(view, items, start, mid, cursor, depth + 1);
  const right = buildCardBvhSubtree(view, items, mid, end, cursor, depth + 1);
  writeBvhNode(view, nodeIndex, items, start, end, left, right, 0);
  return nodeIndex;
}

interface BucketSubtree {
  readonly root: number;
  readonly items: readonly CardBvhItem[];
}

function joinDirectionBuckets(
  view: DataView,
  buckets: readonly BucketSubtree[],
  start: number,
  end: number,
  cursor: { next: number },
): number {
  const count = end - start;
  if (count === 1) return buckets[start]?.root ?? CARD_OWNER_EMPTY;
  const mid = start + (count >> 1);
  const nodeIndex = cursor.next++;
  const left = joinDirectionBuckets(view, buckets, start, mid, cursor);
  const right = joinDirectionBuckets(view, buckets, mid, end, cursor);
  const combined: CardBvhItem[] = [];
  for (let i = start; i < end; i++) {
    const b = buckets[i];
    if (b !== undefined) combined.push(...b.items);
  }
  writeBvhNode(view, nodeIndex, combined, 0, combined.length, left, right, 0);
  return nodeIndex;
}

/** Partition by 6 dominant normal directions first so top-level normal cones prune ~83% of cards. */
function buildDirectionBucketedCardBvh(
  view: DataView,
  items: readonly CardBvhItem[],
  cursor: { next: number },
): number {
  const groups: CardBvhItem[][] = [[], [], [], [], [], []];
  for (const it of items) groups[cardDirectionBucket(it)]?.push(it);
  const nonEmpty = groups.filter((g) => g.length > 0);
  if (nonEmpty.length <= 1) {
    const flat = [...items];
    return buildCardBvhSubtree(view, flat, 0, flat.length, cursor, 0);
  }
  const topDepth = nonEmpty.length <= 2 ? 1 : nonEmpty.length <= 4 ? 2 : 3;
  const subtrees: BucketSubtree[] = nonEmpty.map((bucketItems) => ({
    root: buildCardBvhSubtree(view, bucketItems, 0, bucketItems.length, cursor, topDepth),
    items: bucketItems,
  }));
  return joinDirectionBuckets(view, subtrees, 0, subtrees.length, cursor);
}

function buildTrailingCardBvh(
  bytes: Uint8Array,
  view: DataView,
  sorted: readonly [
    number,
    { first: number; last: number; tiles: number[]; staleMaxOneBased: number },
  ][],
  cardCapacity: number,
  cardCount: number,
): void {
  bytes.fill(
    0,
    cardCapacity * CARD_LOOKUP_PROJECTION_BYTES,
    cardCapacity * 4 * CARD_LOOKUP_PROJECTION_BYTES,
  );
  for (let slot = cardCapacity; slot < cardCapacity * 4; slot++)
    view.setUint32(slot * CARD_LOOKUP_PROJECTION_BYTES + 64, CARD_OWNER_EMPTY, true);
  const ownerBase = cardCapacity;
  const cursor = { next: cardCapacity * 2 };
  for (let rank = 0; rank < sorted.length; rank++) {
    const pair = sorted[rank];
    if (pair === undefined) continue;
    const entry = pair[1];
    let root = CARD_OWNER_EMPTY;
    if (entry.tiles.length >= CARD_BVH_MIN_CARDS) {
      const items = entry.tiles.map((tile) => readCardBvhItem(view, tile));
      root = buildDirectionBucketedCardBvh(view, items, cursor);
    }
    const row = (ownerBase + rank) * CARD_LOOKUP_PROJECTION_BYTES;
    view.setUint32(row + 64, root, true);
    view.setUint32(row + 68, entry.staleMaxOneBased, true);
    view.setUint32(row + 72, 0, true);
    view.setUint32(row + 76, 0, true);
  }
  const trailer = cardCapacity * 4 * CARD_LOOKUP_PROJECTION_BYTES;
  view.setUint32(trailer + 64, CARD_BVH_MAGIC, true);
  view.setUint32(trailer + 68, cardCapacity, true);
  view.setUint32(trailer + 72, 0, true);
  view.setUint32(trailer + 76, cardCount, true);
}

/** Uses the directory already stored in Card.ids.z; no atlas-order assumption. */
export const CARD_OWNER_LOOKUP_WGSL = `
fn firstOwnerCardRank(instanceId: u32, count: u32) -> u32 {
 var lo=0u;var hi=count;
 while(lo<hi){
  let mid=lo+(hi-lo)/2u;let head=cards[mid].ids.z;
  if(head==0u){hi=mid;continue;}
  if(head>count){return 0xffffffffu;}
  if(cards[head-1u].ids.x<instanceId){lo=mid+1u;}else{hi=mid;}
 }
 if(lo>=count){return 0xffffffffu;}
 let head=cards[lo].ids.z;
 if(head==0u||head>count){return 0xffffffffu;}
 return select(0xffffffffu,lo,cards[head-1u].ids.x==instanceId&&instanceId!=0xffffffffu);
}
fn firstOwnerCard(instanceId: u32, count: u32) -> u32 {
 let rank=firstOwnerCardRank(instanceId,count);
 return select(cards[rank].ids.z,0u,rank==0xffffffffu);
}
`;

/**
 * Keeps physical atlas tiles unchanged. ids.z contains the owner-sorted head
 * directory (one-based tile, zero suffix); ids.w links that owner's tiles in
 * physical order. State is deliberately irrelevant: stale/pending rows belong
 * to their owner until that owner explicitly frees the slot with ids.x = -1u.
 */
export function rebuildCardOwnerIndex(bytes: Uint8Array, cardCount: number): void {
  const totalSlots = bytes.byteLength / CARD_LOOKUP_PROJECTION_BYTES;
  if (
    bytes.byteLength % CARD_LOOKUP_PROJECTION_BYTES !== 0 ||
    !Number.isInteger(cardCount) ||
    cardCount < 0
  )
    throw new Error('Card owner index requires complete rows and an admitted tile count');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const bvhCap = detectBvhCapacity(view, totalSlots);
  const slotLimit = bvhCap ?? totalSlots;
  if (cardCount > slotLimit || cardCount > CARD_OWNER_EMPTY)
    throw new Error('Card owner index requires complete rows and an admitted tile count');
  const owners = new Map<
    number,
    { first: number; last: number; tiles: number[]; staleMaxOneBased: number }
  >();
  for (let tile = 0; tile < slotLimit; tile++) {
    const row = tile * CARD_LOOKUP_PROJECTION_BYTES;
    view.setUint32(row + 72, 0, true);
    view.setUint32(row + 76, 0, true);
    if (tile >= cardCount) continue;
    const owner = view.getUint32(row + 64, true);
    if (owner === CARD_OWNER_EMPTY) continue;
    const valid = view.getUint32(row + 68, true) === 1;
    const prior = owners.get(owner);
    if (prior === undefined) {
      owners.set(owner, {
        first: tile,
        last: tile,
        tiles: [tile],
        staleMaxOneBased: valid ? 0 : tile + 1,
      });
    } else {
      view.setUint32(prior.last * CARD_LOOKUP_PROJECTION_BYTES + 76, tile + 1, true);
      prior.last = tile;
      prior.tiles.push(tile);
      if (!valid) prior.staleMaxOneBased = tile + 1;
    }
  }
  const sorted = [...owners].sort(([a], [b]) => a - b);
  for (let rank = 0; rank < sorted.length; rank++)
    view.setUint32(
      rank * CARD_LOOKUP_PROJECTION_BYTES + 72,
      (sorted[rank]?.[1].first ?? 0) + 1,
      true,
    );
  if (bvhCap !== undefined) buildTrailingCardBvh(bytes, view, sorted, bvhCap, cardCount);
}

/** Geometry/state edits preserve the resident table's directory and chain. */
export function updateCardProjectionRows(image: Uint8Array, first: number, rows: Uint8Array): void {
  const offset = first * CARD_LOOKUP_PROJECTION_BYTES;
  if (
    image.byteLength % CARD_LOOKUP_PROJECTION_BYTES !== 0 ||
    !Number.isSafeInteger(first) ||
    first < 0 ||
    rows.byteLength % CARD_LOOKUP_PROJECTION_BYTES !== 0 ||
    offset + rows.byteLength > image.byteLength
  )
    throw new Error('Card projection write must name complete owned slots');
  for (let row = 0; row < rows.byteLength; row += CARD_LOOKUP_PROJECTION_BYTES)
    rows.set(image.subarray(offset + row + 72, offset + row + 80), row + 72);
  image.set(rows, offset);
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  const bvhCap = detectBvhCapacity(view, image.byteLength / CARD_LOOKUP_PROJECTION_BYTES);
  if (bvhCap !== undefined)
    view.setUint32(bvhCap * 4 * CARD_LOOKUP_PROJECTION_BYTES + 64, CARD_BVH_DIRTY_MAGIC, true);
}
