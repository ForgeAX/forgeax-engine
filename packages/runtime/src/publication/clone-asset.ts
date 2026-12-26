/**
 * Maximum gap (bytes) between two views into the same container `ArrayBuffer` that will be
 * coalesced into a single tight slice so interleaved/adjacent views preserve buffer sharing
 * while distant views inside a large bundle never copy multi-megabyte gaps.
 */
const COALESCE_GAP_BYTES = 4096;

interface ByteRange {
  start: number;
  end: number;
}

interface SlicedChunk {
  readonly start: number;
  readonly end: number;
  readonly buffer: ArrayBuffer;
}

function isPlainTraversableObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasSlicedInCollection(value: object, seen: Set<object>): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasSlicedArrayBufferView(item, seen));
  }
  if (value instanceof Map) {
    for (const [k, v] of value) {
      if (hasSlicedArrayBufferView(k, seen) || hasSlicedArrayBufferView(v, seen)) return true;
    }
    return false;
  }
  if (value instanceof Set) {
    for (const item of value) {
      if (hasSlicedArrayBufferView(item, seen)) return true;
    }
    return false;
  }
  if (isPlainTraversableObject(value)) {
    return Object.values(value).some((child) => hasSlicedArrayBufferView(child, seen));
  }
  return false;
}

/**
 * Fast pre-check that avoids allocating slice maps for the common case where every
 * `ArrayBufferView` already owns its full backing `ArrayBuffer`.
 */
function hasSlicedArrayBufferView(value: unknown, visited?: Set<object>): boolean {
  if (value === null || typeof value !== 'object' || value instanceof ArrayBuffer) return false;
  if (ArrayBuffer.isView(value)) {
    return (
      value.buffer instanceof ArrayBuffer &&
      (value.byteOffset > 0 || value.byteLength < value.buffer.byteLength)
    );
  }
  const seen = visited ?? new Set<object>();
  if (seen.has(value)) return false;
  seen.add(value);
  return hasSlicedInCollection(value, seen);
}

function recordViewRange(
  rangesByBuffer: Map<ArrayBuffer, ByteRange[]>,
  fullBuffers: Set<ArrayBuffer>,
  buffer: ArrayBuffer,
  start: number,
  end: number,
): void {
  if (fullBuffers.has(buffer) || start >= end) return;
  let list = rangesByBuffer.get(buffer);
  if (list === undefined) {
    list = [];
    rangesByBuffer.set(buffer, list);
  }
  // Align start down to 8 bytes so every TypedArray (1/2/4/8B element size) keeps valid alignment.
  const alignedStart = start - (start % 8);
  list.push({ start: alignedStart, end });
}

function scanBufferRanges(
  value: unknown,
  rangesByBuffer: Map<ArrayBuffer, ByteRange[]>,
  fullBuffers: Set<ArrayBuffer>,
  visited: Set<object>,
): void {
  if (value === null || typeof value !== 'object') return;
  if (value instanceof ArrayBuffer) {
    fullBuffers.add(value);
    rangesByBuffer.delete(value);
    return;
  }
  if (ArrayBuffer.isView(value)) {
    if (value.buffer instanceof ArrayBuffer) {
      recordViewRange(
        rangesByBuffer,
        fullBuffers,
        value.buffer,
        value.byteOffset,
        value.byteOffset + value.byteLength,
      );
    }
    return;
  }
  if (visited.has(value)) return;
  visited.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanBufferRanges(value[i], rangesByBuffer, fullBuffers, visited);
    }
    return;
  }
  if (value instanceof Map) {
    for (const [k, v] of value) {
      scanBufferRanges(k, rangesByBuffer, fullBuffers, visited);
      scanBufferRanges(v, rangesByBuffer, fullBuffers, visited);
    }
    return;
  }
  if (value instanceof Set) {
    for (const item of value) {
      scanBufferRanges(item, rangesByBuffer, fullBuffers, visited);
    }
    return;
  }
  if (isPlainTraversableObject(value)) {
    for (const child of Object.values(value)) {
      scanBufferRanges(child, rangesByBuffer, fullBuffers, visited);
    }
  }
}

function buildBufferSlicePlan(
  rangesByBuffer: ReadonlyMap<ArrayBuffer, ByteRange[]>,
  fullBuffers: ReadonlySet<ArrayBuffer>,
): Map<ArrayBuffer, readonly SlicedChunk[]> {
  const plan = new Map<ArrayBuffer, readonly SlicedChunk[]>();
  for (const buffer of fullBuffers) {
    plan.set(buffer, [{ start: 0, end: buffer.byteLength, buffer: buffer.slice(0) }]);
  }
  for (const [buffer, rawRanges] of rangesByBuffer) {
    if (rawRanges.length === 0) continue;
    rawRanges.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: ByteRange[] = [];
    for (const range of rawRanges) {
      const prev = merged[merged.length - 1];
      if (prev !== undefined && range.start <= prev.end + COALESCE_GAP_BYTES) {
        if (range.end > prev.end) prev.end = range.end;
      } else {
        merged.push({ start: range.start, end: range.end });
      }
    }
    plan.set(
      buffer,
      merged.map((range) => ({
        start: range.start,
        end: range.end,
        buffer:
          range.start > 0 || range.end < buffer.byteLength
            ? buffer.slice(range.start, range.end)
            : buffer.slice(0),
      })),
    );
  }
  return plan;
}

function findChunkForView(
  chunks: readonly SlicedChunk[],
  start: number,
  end: number,
): SlicedChunk | undefined {
  let lo = 0;
  let hi = chunks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const chunk = chunks[mid];
    if (chunk === undefined) return undefined;
    if (start < chunk.start) {
      hi = mid - 1;
    } else if (end > chunk.end) {
      lo = mid + 1;
    } else {
      return chunk;
    }
  }
  return undefined;
}

function cloneViewIntoChunk(view: ArrayBufferView, chunk: SlicedChunk): ArrayBufferView {
  const byteOffset = view.byteOffset - chunk.start;
  if (view instanceof DataView) {
    return new DataView(chunk.buffer, byteOffset, view.byteLength);
  }
  const Ctor = view.constructor as new (
    buffer: ArrayBuffer,
    byteOffset: number,
    length: number,
  ) => ArrayBufferView;
  const typed = view as ArrayBufferView & { readonly length: number };
  return new Ctor(chunk.buffer, byteOffset, typed.length);
}

function cloneEmptyView(view: ArrayBufferView): ArrayBufferView {
  const empty = new ArrayBuffer(0);
  if (view instanceof DataView) {
    return new DataView(empty, 0, 0);
  }
  const Ctor = view.constructor as new (
    buffer: ArrayBuffer,
    byteOffset: number,
    length: number,
  ) => ArrayBufferView;
  return new Ctor(empty, 0, 0);
}

function cloneGraphWithPlan(
  value: unknown,
  plan: ReadonlyMap<ArrayBuffer, readonly SlicedChunk[]>,
  seen: WeakMap<object, unknown>,
): unknown {
  if (value === null || typeof value !== 'object') return value;
  const cached = seen.get(value);
  if (cached !== undefined) return cached;
  if (value instanceof ArrayBuffer) {
    const copied = plan.get(value)?.[0]?.buffer ?? value.slice(0);
    seen.set(value, copied);
    return copied;
  }
  if (ArrayBuffer.isView(value)) {
    let copied: ArrayBufferView;
    if (!(value.buffer instanceof ArrayBuffer)) {
      copied = structuredClone(value);
    } else if (value.byteLength === 0) {
      copied = cloneEmptyView(value);
    } else {
      const chunks = plan.get(value.buffer);
      const chunk =
        chunks !== undefined
          ? findChunkForView(chunks, value.byteOffset, value.byteOffset + value.byteLength)
          : undefined;
      copied = chunk !== undefined ? cloneViewIntoChunk(value, chunk) : structuredClone(value);
    }
    seen.set(value, copied);
    return copied;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) out[i] = cloneGraphWithPlan(value[i], plan, seen);
    return out;
  }
  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [k, v] of value) {
      out.set(cloneGraphWithPlan(k, plan, seen), cloneGraphWithPlan(v, plan, seen));
    }
    return out;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const item of value) out.add(cloneGraphWithPlan(item, plan, seen));
    return out;
  }
  if (isPlainTraversableObject(value)) {
    const out: Record<string, unknown> =
      Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, out);
    for (const [k, v] of Object.entries(value)) {
      out[k] = cloneGraphWithPlan(v, plan, seen);
    }
    return out;
  }
  const cloned = structuredClone(value);
  seen.set(value, cloned);
  return cloned;
}

/**
 * Clones an asset payload into owned buffers for cross-Worker publication transfer.
 *
 * Fast-paths straight to native `structuredClone` when every view already owns its entire
 * backing `ArrayBuffer`. When views reference sub-slices of a larger shared bundle buffer,
 * copies only 8-byte-aligned coalesced byte ranges referenced by this asset instead of
 * duplicating the full container buffer (or large gaps between sparse views), while preserving
 * intra-asset sharing across contiguous views.
 */
export function cloneOwnedPublicationAsset<T>(value: T): T {
  if (!hasSlicedArrayBufferView(value)) return structuredClone(value);
  const rangesByBuffer = new Map<ArrayBuffer, ByteRange[]>();
  const fullBuffers = new Set<ArrayBuffer>();
  scanBufferRanges(value, rangesByBuffer, fullBuffers, new Set());
  const plan = buildBufferSlicePlan(rangesByBuffer, fullBuffers);
  return cloneGraphWithPlan(value, plan, new WeakMap()) as T;
}
