import type { Buffer, RhiDevice } from '@forgeax/engine-rhi';
import { GpuBuffer } from '../gpu-resource';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_COPY_SRC,
  GPU_BUFFER_USAGE_STORAGE,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../gpu-usage';
import type { ProbeBlendBufferProjection } from '../scene/probe-blend';
import {
  PROBE_BLEND_RECORD_BYTE_SIZE,
  PROBE_BLEND_RECORD_STRIDE,
  type ProbeBlendRecord,
  probeBlendRecordOffset,
} from '../scene/probe-blend-record';
import type { ProbeBlendBufferCacheEntry, RenderFrameState } from './frame-snapshot';
import { unwrapRhi } from './helpers';

const EMPTY_PROBE_ROWS: readonly ProbeBlendBufferRecord[] = Object.freeze([]);

interface ProbeBlendBufferRecord {
  readonly cacheKey: number;
  readonly record: ProbeBlendRecord;
}

type ProbeBufferState = Pick<
  RenderFrameState,
  | 'probeBlendRecordBuffer'
  | 'probeBlendRecordBufferCapacity'
  | 'probeBlendRecordTransfer'
  | 'probeBlendBuffers'
  | 'probeBlendRecordProjection'
>;

function retireProbeBlendRecordBuffer(buffer: GpuBuffer): void {
  const destroy = (): void => {
    if (!buffer.isDestroyed) void buffer.destroy();
  };
  void buffer.device.queue.onSubmittedWorkDone().then(destroy, destroy);
}

function createCompleteProbeBlendBuffer(
  device: RhiDevice,
  requiredCapacity: number,
  records: readonly ProbeBlendBufferRecord[],
) {
  const candidate = new GpuBuffer(
    device,
    unwrapRhi(
      device.createBuffer({
        label: 'probe-blend-records',
        size: requiredCapacity * PROBE_BLEND_RECORD_STRIDE,
        usage:
          (device.caps.storageBuffer ? GPU_BUFFER_USAGE_STORAGE : GPU_BUFFER_USAGE_UNIFORM) |
          GPU_BUFFER_USAGE_COPY_DST,
        mappedAtCreation: false,
      }),
    ),
  );
  const cache = new Map<number, { readonly generation: number; readonly bytes: Uint8Array }>();
  try {
    for (const { cacheKey, record } of records) {
      unwrapRhi(
        device.queue.writeBuffer(
          candidate.handle,
          probeBlendRecordOffset(record.objectKey),
          record.bytes,
        ),
      );
      cache.set(cacheKey, { generation: record.generation, bytes: new Uint8Array(record.bytes) });
    }
  } catch (cause) {
    void candidate.destroy();
    throw cause;
  }
  return { buffer: candidate, cache };
}

/** Publish a sparse revision in one queue operation on the live destination. */
function publishProbeRows(
  device: RhiDevice,
  state: ProbeBufferState,
  destination: Buffer,
  rows: readonly ProbeBlendBufferRecord[],
): void {
  const used = rows.length * PROBE_BLEND_RECORD_BYTE_SIZE;
  let transfer = state.probeBlendRecordTransfer;
  if (transfer === undefined || transfer.bytes.byteLength < used) {
    const capacity = Math.min(
      state.probeBlendRecordBufferCapacity * PROBE_BLEND_RECORD_BYTE_SIZE,
      Math.max(used, (transfer?.bytes.byteLength ?? 0) * 2),
    );
    const created = unwrapRhi(
      device.createBuffer({
        label: 'probe-blend-transfer',
        size: capacity,
        usage: GPU_BUFFER_USAGE_COPY_SRC | GPU_BUFFER_USAGE_COPY_DST,
      }),
    );
    if (transfer !== undefined) retireProbeBlendRecordBuffer(transfer.buffer);
    transfer = { buffer: new GpuBuffer(device, created), bytes: new Uint8Array(capacity) };
    state.probeBlendRecordTransfer = transfer;
  }
  const encoder = unwrapRhi(device.createCommandEncoder({ label: 'probe-blend-update' }));
  let offset = 0;
  for (const { record } of rows) {
    if (record.bytes.byteLength !== PROBE_BLEND_RECORD_BYTE_SIZE)
      throw new Error('probe blend upload requires a complete record');
    transfer.bytes.set(record.bytes, offset);
    encoder.copyBufferToBuffer(
      transfer.buffer.handle,
      offset,
      destination,
      probeBlendRecordOffset(record.objectKey),
      PROBE_BLEND_RECORD_BYTE_SIZE,
    );
    offset += PROBE_BLEND_RECORD_BYTE_SIZE;
  }
  const commands = unwrapRhi(encoder.finish());
  unwrapRhi(device.queue.writeBuffer(transfer.buffer.handle, 0, transfer.bytes, 0, used));
  unwrapRhi(device.queue.submit([commands]));
}

function rememberProbeRow(
  receipts: Map<number, ProbeBlendBufferCacheEntry>,
  { cacheKey, record }: ProbeBlendBufferRecord,
): void {
  const previous = receipts.get(cacheKey);
  if (previous !== undefined && previous.bytes.byteLength === record.bytes.byteLength) {
    previous.bytes.set(record.bytes);
    previous.generation = record.generation;
  } else {
    receipts.set(cacheKey, { generation: record.generation, bytes: new Uint8Array(record.bytes) });
  }
}

/**
 * Retain one device buffer for direct and scene-index ProbeBlend consumers.
 * Slot zero remains the producer sentinel; RenderScene object slot N occupies aligned record N+1.
 */
export function ensureProbeBlendRecordBuffer(
  device: RhiDevice,
  frameState: ProbeBufferState,
  input: ProbeBlendBufferProjection | readonly ProbeBlendBufferRecord[] | undefined,
): Buffer {
  let buffer = frameState.probeBlendRecordBuffer;
  if (input === undefined && buffer?.device === device && !buffer.isDestroyed) return buffer.handle;
  const projection =
    input !== undefined && !Array.isArray(input)
      ? (input as ProbeBlendBufferProjection)
      : undefined;
  const direct: readonly ProbeBlendBufferRecord[] =
    input !== undefined && Array.isArray(input) ? input : EMPTY_PROBE_ROWS;
  const accepted = frameState.probeBlendRecordProjection;
  if (
    projection !== undefined &&
    accepted?.projection === projection &&
    accepted.device === device &&
    accepted.buffer === buffer &&
    buffer !== undefined &&
    !buffer.isDestroyed
  )
    return buffer.handle;
  const requiredCapacity = Math.max(
    1,
    projection?.capacity ??
      direct.reduce((cap, { record }) => Math.max(cap, record.objectKey + 2), 1),
  );
  const replacesBuffer =
    buffer === undefined ||
    buffer.isDestroyed ||
    buffer.device !== device ||
    frameState.probeBlendRecordBufferCapacity < requiredCapacity ||
    (projection !== undefined &&
      requiredCapacity * 4 < frameState.probeBlendRecordBufferCapacity) ||
    (input !== undefined &&
      requiredCapacity === 1 &&
      frameState.probeBlendRecordBufferCapacity > 1);
  const hasAcceptedBaseline =
    projection !== undefined &&
    accepted !== undefined &&
    accepted.device === device &&
    accepted.buffer === buffer &&
    buffer !== undefined &&
    !buffer.isDestroyed &&
    accepted.projection.sourceIdentity === projection.sourceIdentity &&
    accepted.projection.revision === projection.baseRevision;
  if (replacesBuffer || (projection !== undefined && !hasAcceptedBaseline)) {
    const candidate = createCompleteProbeBlendBuffer(
      device,
      requiredCapacity,
      projection?.records ?? direct,
    );
    const previous = buffer;
    buffer = candidate.buffer;
    frameState.probeBlendRecordBuffer = candidate.buffer;
    frameState.probeBlendRecordBufferCapacity = requiredCapacity;
    frameState.probeBlendBuffers.clear();
    for (const [key, value] of candidate.cache) frameState.probeBlendBuffers.set(key, value);
    if (projection === undefined) delete frameState.probeBlendRecordProjection;
    else frameState.probeBlendRecordProjection = { projection, device, buffer: candidate.buffer };
    if (frameState.probeBlendRecordTransfer !== undefined) {
      retireProbeBlendRecordBuffer(frameState.probeBlendRecordTransfer.buffer);
      delete frameState.probeBlendRecordTransfer;
    }
    if (previous !== undefined) retireProbeBlendRecordBuffer(previous);
    return candidate.buffer.handle;
  }
  if (buffer === undefined) throw new Error('probe blend record buffer allocation failed');
  if (input === undefined) return buffer.handle;
  const changed = projection?.dirtyRecords ?? direct;
  if (projection !== undefined && changed.length > 1) {
    publishProbeRows(device, frameState, buffer.handle, changed);
    for (const row of changed) rememberProbeRow(frameState.probeBlendBuffers, row);
  } else {
    for (const row of changed) {
      const { cacheKey, record } = row;
      const cached = frameState.probeBlendBuffers.get(cacheKey);
      if (
        cached !== undefined &&
        cached.generation === record.generation &&
        cached.bytes.length === record.bytes.length &&
        cached.bytes.every((v, i) => v === record.bytes[i])
      )
        continue;
      unwrapRhi(
        device.queue.writeBuffer(
          buffer.handle,
          probeBlendRecordOffset(record.objectKey),
          record.bytes,
        ),
      );
      rememberProbeRow(frameState.probeBlendBuffers, row);
      if (projection === undefined) delete frameState.probeBlendRecordProjection;
    }
  }
  for (const cacheKey of projection?.removedCacheKeys ?? [])
    frameState.probeBlendBuffers.delete(cacheKey);
  if (projection !== undefined)
    frameState.probeBlendRecordProjection = { projection, device, buffer };
  return buffer.handle;
}
