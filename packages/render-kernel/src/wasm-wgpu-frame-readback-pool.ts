// Bounded in-frame pooled GPU->CPU readback ring for `WasmWgpuRenderKernel`.
// Encodes `copyBuffer` inside the active frame command stream (`0` extra `queue.submit`,
// `0` steady-state `createBuffer` / `destroy`), tracks full slot lifecycle states
// (`available`, `staged-in-frame`, `pending-map`, `mapped-unconsumed`, `retiring`),
// and never reuses or destroys a slot while `GPUBuffer.mapAsync` is pending.

import type { FrameRecorder } from './command-stream.js';
import type {
  KernelFrameReadbackPoolStats,
  KernelFrameReadbackUnavailableReason,
} from './contract.js';
import type { BufferId } from './handles.js';

export const POOLED_READBACK_TICKET_MIN = 0x7000_0001;
export const POOLED_READBACK_TICKET_MAX = 0x7fff_ffff;
const DEFAULT_MAX_SLOTS = 4;
const MIN_SLOT_BYTES = 512;
const GPU_BUFFER_USAGE_MAP_READ_COPY_DST = 0x0001 | 0x0008;
const GPU_MAP_MODE_READ = 0x0001;

type SlotState =
  | 'available'
  | 'staged-in-frame'
  | 'batch-submitted'
  | 'pending-map'
  | 'mapped-unconsumed';

interface PooledReadbackSlot {
  bufferId: BufferId;
  gpuBuffer: GPUBuffer;
  capacityBytes: number;
  state: SlotState;
  ticketId: number;
  sourceBufferId: BufferId;
  requestedBytes: number;
  copyBytes: number;
  discarded: boolean;
  retireOnSettle: boolean;
  destroyed: boolean;
  payload: Uint8Array;
}

export interface RawBufferLifecycleHooks {
  readonly createRawBuffer: (size: number, usage: number, label: string) => number | undefined;
  readonly getRawBufferHandle: (id: BufferId) => GPUBuffer | undefined;
  readonly destroyRawBuffer: (id: BufferId) => void;
  readonly isKernelAlive: () => boolean;
  readonly hasBufferHandleCapability?: () => boolean;
}

function isMappableGpuBuffer(value: unknown): value is GPUBuffer {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<GPUBuffer>;
  return (
    typeof candidate.mapAsync === 'function' &&
    typeof candidate.getMappedRange === 'function' &&
    typeof candidate.unmap === 'function'
  );
}

function align4(bytes: number): number {
  return Math.max(4, (Math.trunc(bytes) + 3) & ~3);
}

export function isPooledFrameReadbackTicket(ticketId: number): boolean {
  const norm = ticketId >>> 0;
  return norm >= POOLED_READBACK_TICKET_MIN && norm <= POOLED_READBACK_TICKET_MAX;
}

export class WasmWgpuFrameReadbackPool {
  private maxSlots = DEFAULT_MAX_SLOTS;
  private nextTicket = POOLED_READBACK_TICKET_MIN;
  private readonly slots: PooledReadbackSlot[] = [];
  private peakInFlightSlots = 0;
  private buffersCreated = 0;
  private buffersDestroyed = 0;
  private mapAsyncCalls = 0;
  private saturatedDrops = 0;
  private allocationFailures = 0;
  private lastUnavailableReason: KernelFrameReadbackUnavailableReason = 'none';

  constructor(private readonly hooks: RawBufferLifecycleHooks) {}

  private resolveUnavailableReason(): KernelFrameReadbackUnavailableReason {
    if (!this.hooks.isKernelAlive()) return 'kernel-disposed';
    if (
      this.hooks.hasBufferHandleCapability !== undefined &&
      !this.hooks.hasBufferHandleCapability()
    ) {
      return 'missing-handle-api';
    }
    return this.lastUnavailableReason;
  }

  configure(options: { readonly maxSlots?: number | undefined }): void {
    if (options.maxSlots !== undefined && Number.isFinite(options.maxSlots)) {
      this.maxSlots = Math.max(0, Math.min(16, Math.trunc(options.maxSlots)));
      this.trimExcessIdleSlots();
    }
  }

  private allocTicket(): number {
    const t = this.nextTicket >>> 0;
    this.nextTicket = t >= POOLED_READBACK_TICKET_MAX ? POOLED_READBACK_TICKET_MIN : (t + 1) >>> 0;
    return t;
  }

  private isSlotStrictlyReusable(slot: PooledReadbackSlot): boolean {
    return (
      !slot.destroyed &&
      !slot.retireOnSettle &&
      slot.state === 'available' &&
      slot.ticketId === 0 &&
      slot.gpuBuffer.mapState === 'unmapped'
    );
  }

  private destroyIdleSlot(slot: PooledReadbackSlot): void {
    if (slot.destroyed) return;
    if (slot.gpuBuffer.mapState === 'pending') {
      slot.retireOnSettle = true;
      slot.discarded = true;
      return;
    }
    if (slot.gpuBuffer.mapState === 'mapped') {
      try {
        slot.gpuBuffer.unmap();
      } catch {
        // Ignore unmap errors on lost/disposed devices.
      }
    }
    slot.destroyed = true;
    slot.ticketId = 0;
    slot.state = 'available';
    this.buffersDestroyed += 1;
    if (this.hooks.isKernelAlive()) {
      this.hooks.destroyRawBuffer(slot.bufferId);
    }
    const idx = this.slots.indexOf(slot);
    if (idx >= 0) this.slots.splice(idx, 1);
  }

  private trimExcessIdleSlots(): void {
    for (let i = this.slots.length - 1; i >= 0 && this.slots.length > this.maxSlots; i--) {
      const slot = this.slots[i];
      if (slot !== undefined && this.isSlotStrictlyReusable(slot)) {
        this.destroyIdleSlot(slot);
      }
    }
  }

  private createSlot(minBytes: number): PooledReadbackSlot | undefined {
    if (this.resolveUnavailableReason() !== 'none') return undefined;
    const capacityBytes = Math.max(MIN_SLOT_BYTES, align4(minBytes));
    const rawId = this.hooks.createRawBuffer(
      capacityBytes,
      GPU_BUFFER_USAGE_MAP_READ_COPY_DST,
      `kernel.frame-readback.${this.buffersCreated}`,
    );
    if (rawId === undefined || rawId <= 0) {
      this.allocationFailures += 1;
      this.lastUnavailableReason = 'create-failed';
      return undefined;
    }
    const handle = this.hooks.getRawBufferHandle(rawId as BufferId);
    if (!isMappableGpuBuffer(handle)) {
      this.hooks.destroyRawBuffer(rawId as BufferId);
      this.allocationFailures += 1;
      this.lastUnavailableReason = 'missing-buffer-handle';
      return undefined;
    }
    this.buffersCreated += 1;
    const slot: PooledReadbackSlot = {
      bufferId: rawId as BufferId,
      gpuBuffer: handle,
      capacityBytes,
      state: 'available',
      ticketId: 0,
      sourceBufferId: 0 as BufferId,
      requestedBytes: 0,
      copyBytes: 0,
      discarded: false,
      retireOnSettle: false,
      destroyed: false,
      payload: new Uint8Array(capacityBytes),
    };
    this.slots.push(slot);
    return slot;
  }

  private updatePeakInFlight(): void {
    let active = 0;
    for (const s of this.slots) {
      if (!s.destroyed && s.state !== 'available') active += 1;
    }
    if (active > this.peakInFlightSlots) this.peakInFlightSlots = active;
  }

  scheduleFrameReadBuffer(sourceBufferId: BufferId, size: number): number | undefined {
    if (
      !this.hooks.isKernelAlive() ||
      this.maxSlots <= 0 ||
      sourceBufferId <= 0 ||
      size <= 0 ||
      this.resolveUnavailableReason() !== 'none'
    ) {
      return undefined;
    }
    const requestedBytes = Math.trunc(size);
    const copyBytes = align4(requestedBytes);
    let chosen: PooledReadbackSlot | undefined;
    for (const slot of this.slots) {
      if (this.isSlotStrictlyReusable(slot) && slot.capacityBytes >= copyBytes) {
        chosen = slot;
        break;
      }
    }
    if (chosen === undefined) {
      for (const slot of this.slots) {
        if (this.isSlotStrictlyReusable(slot) && slot.capacityBytes < copyBytes) {
          this.destroyIdleSlot(slot);
          break;
        }
      }
      if (this.slots.length < this.maxSlots) {
        chosen = this.createSlot(copyBytes);
        if (chosen === undefined) {
          return undefined;
        }
      }
    }
    if (chosen === undefined) {
      this.saturatedDrops += 1;
      return undefined;
    }
    const ticketId = this.allocTicket();
    chosen.state = 'staged-in-frame';
    chosen.ticketId = ticketId;
    chosen.sourceBufferId = sourceBufferId;
    chosen.requestedBytes = requestedBytes;
    chosen.copyBytes = copyBytes;
    chosen.discarded = false;
    this.updatePeakInFlight();
    return ticketId;
  }

  recordStagedCopies(recorder: FrameRecorder): void {
    for (const slot of this.slots) {
      if (!slot.destroyed && slot.state === 'staged-in-frame' && !slot.discarded) {
        recorder.copyBuffer(slot.sourceBufferId, 0, slot.bufferId, 0, slot.copyBytes);
      } else if (!slot.destroyed && slot.state === 'staged-in-frame' && slot.discarded) {
        slot.state = 'available';
        slot.ticketId = 0;
      }
    }
  }

  onFrameSubmitted(inOpenBatch: boolean): void {
    for (const slot of this.slots) {
      if (slot.destroyed || slot.state !== 'staged-in-frame') continue;
      slot.state = 'batch-submitted';
    }
    if (!inOpenBatch) {
      this.startBatchMaps();
    }
  }

  onFrameSubmitFailed(): void {
    for (let i = this.slots.length - 1; i >= 0; i--) {
      const slot = this.slots[i];
      if (slot !== undefined && !slot.destroyed && slot.state === 'staged-in-frame') {
        slot.state = 'available';
        slot.ticketId = 0;
        slot.discarded = false;
        if (slot.retireOnSettle) this.destroyIdleSlot(slot);
      }
    }
  }

  onBatchFlushed(): void {
    this.startBatchMaps();
  }

  onBatchAborted(): void {
    for (let i = this.slots.length - 1; i >= 0; i--) {
      const slot = this.slots[i];
      if (
        slot !== undefined &&
        !slot.destroyed &&
        (slot.state === 'staged-in-frame' || slot.state === 'batch-submitted')
      ) {
        slot.state = 'available';
        slot.ticketId = 0;
        slot.discarded = false;
        if (slot.retireOnSettle) this.destroyIdleSlot(slot);
      }
    }
  }

  private startBatchMaps(): void {
    if (this.slots.length === 0) return;
    const snapshot = [...this.slots];
    for (const slot of snapshot) {
      if (slot.destroyed || slot.state !== 'batch-submitted') continue;
      if (slot.discarded) {
        slot.state = 'available';
        slot.ticketId = 0;
        slot.discarded = false;
        if (slot.retireOnSettle) {
          this.destroyIdleSlot(slot);
        } else {
          this.trimExcessIdleSlots();
        }
        continue;
      }
      this.beginSlotMapAsync(slot);
    }
  }

  private beginSlotMapAsync(slot: PooledReadbackSlot): void {
    if (!this.hooks.isKernelAlive() || slot.gpuBuffer.mapState !== 'unmapped') {
      slot.state = 'available';
      slot.ticketId = 0;
      slot.discarded = false;
      return;
    }
    const mappedTicket = slot.ticketId;
    const copyBytes = slot.copyBytes;
    slot.state = 'pending-map';
    this.mapAsyncCalls += 1;
    this.updatePeakInFlight();
    void slot.gpuBuffer.mapAsync(GPU_MAP_MODE_READ, 0, copyBytes).then(
      () => {
        if (slot.destroyed) return;
        let copiedOk = false;
        try {
          if (!slot.discarded && slot.ticketId === mappedTicket) {
            const range = slot.gpuBuffer.getMappedRange(0, copyBytes);
            slot.payload.set(new Uint8Array(range, 0, copyBytes), 0);
            copiedOk = true;
          }
        } catch {
          copiedOk = false;
        } finally {
          if (slot.gpuBuffer.mapState === 'mapped') {
            try {
              slot.gpuBuffer.unmap();
            } catch {
              // Ignore unmap errors on lost/disposed devices.
            }
          }
        }
        if (slot.retireOnSettle) {
          this.destroyIdleSlot(slot);
          return;
        }
        if (!copiedOk || slot.discarded || slot.ticketId !== mappedTicket) {
          slot.state = 'available';
          slot.ticketId = 0;
          slot.discarded = false;
          this.trimExcessIdleSlots();
          return;
        }
        slot.state = 'mapped-unconsumed';
      },
      () => {
        if (slot.destroyed) return;
        if (slot.gpuBuffer.mapState === 'mapped') {
          try {
            slot.gpuBuffer.unmap();
          } catch {
            // Ignore unmap errors.
          }
        }
        if (slot.retireOnSettle) {
          this.destroyIdleSlot(slot);
          return;
        }
        slot.state = 'available';
        slot.ticketId = 0;
        slot.discarded = false;
      },
    );
  }

  pollReadBuffer(ticketId: number): Uint8Array | undefined {
    const norm = ticketId >>> 0;
    for (const slot of this.slots) {
      if (slot.destroyed || slot.ticketId !== norm) continue;
      if (slot.state !== 'mapped-unconsumed' || slot.discarded) return undefined;
      const out = slot.payload.slice(0, slot.requestedBytes);
      slot.state = 'available';
      slot.ticketId = 0;
      slot.discarded = false;
      if (slot.retireOnSettle) {
        this.destroyIdleSlot(slot);
      } else {
        this.trimExcessIdleSlots();
      }
      return out;
    }
    return undefined;
  }

  abandonStagedTicket(ticketId: number, retireSlot = false): void {
    const norm = ticketId >>> 0;
    for (const slot of this.slots) {
      if (slot.destroyed || slot.ticketId !== norm) continue;
      if (slot.state === 'staged-in-frame') {
        slot.state = 'available';
        slot.ticketId = 0;
        slot.discarded = false;
        if (retireSlot || slot.retireOnSettle) {
          this.destroyIdleSlot(slot);
        } else {
          this.trimExcessIdleSlots();
        }
        return;
      }
      this.discardTicket(norm, retireSlot);
      return;
    }
  }

  discardTicket(ticketId: number, retireSlot = false): void {
    const norm = ticketId >>> 0;
    for (const slot of this.slots) {
      if (slot.destroyed || slot.ticketId !== norm) continue;
      if (slot.state === 'staged-in-frame' || slot.state === 'mapped-unconsumed') {
        slot.state = 'available';
        slot.ticketId = 0;
        slot.discarded = false;
        if (retireSlot || slot.retireOnSettle) {
          this.destroyIdleSlot(slot);
        } else {
          this.trimExcessIdleSlots();
        }
        return;
      }
      slot.discarded = true;
      if (retireSlot) {
        slot.retireOnSettle = true;
      }
      return;
    }
  }

  /** Destroys only strictly idle (`available`) slots, preserving every active consumer's slots. */
  trimIdleSlots(): void {
    if (this.slots.length === 0) return;
    const snapshot = [...this.slots];
    for (const slot of snapshot) {
      if (this.isSlotStrictlyReusable(slot)) {
        this.destroyIdleSlot(slot);
      }
    }
  }

  releaseAll(kernelDisposing = false): void {
    if (this.slots.length === 0) return;
    const snapshot = [...this.slots];
    for (const slot of snapshot) {
      if (slot.destroyed) continue;
      if (slot.state === 'pending-map' || slot.gpuBuffer.mapState === 'pending') {
        slot.discarded = true;
        slot.retireOnSettle = true;
        if (kernelDisposing) {
          slot.destroyed = true;
          const idx = this.slots.indexOf(slot);
          if (idx >= 0) this.slots.splice(idx, 1);
        }
        continue;
      }
      this.destroyIdleSlot(slot);
    }
  }

  stats(): KernelFrameReadbackPoolStats {
    let availableSlots = 0;
    let stagedInFrameSlots = 0;
    let pendingMapSlots = 0;
    let mappedUnconsumedSlots = 0;
    let retiringSlots = 0;
    let residentBytes = 0;
    for (const slot of this.slots) {
      if (slot.destroyed) continue;
      residentBytes += slot.capacityBytes;
      if (slot.retireOnSettle) retiringSlots += 1;
      if (
        slot.state === 'available' &&
        !slot.retireOnSettle &&
        slot.gpuBuffer.mapState === 'unmapped'
      ) {
        availableSlots += 1;
      } else if (slot.state === 'staged-in-frame' || slot.state === 'batch-submitted') {
        stagedInFrameSlots += 1;
      } else if (slot.state === 'pending-map') {
        pendingMapSlots += 1;
      } else if (slot.state === 'mapped-unconsumed') {
        mappedUnconsumedSlots += 1;
      }
    }
    const unavailableReason = this.resolveUnavailableReason();
    return {
      maxSlots: this.maxSlots,
      totalSlots: this.slots.length,
      availableSlots,
      stagedInFrameSlots,
      pendingMapSlots,
      mappedUnconsumedSlots,
      retiringSlots,
      residentBytes,
      peakInFlightSlots: this.peakInFlightSlots,
      buffersCreated: this.buffersCreated,
      buffersDestroyed: this.buffersDestroyed,
      mapAsyncCalls: this.mapAsyncCalls,
      saturatedDrops: this.saturatedDrops,
      allocationFailures: this.allocationFailures,
      capabilityAvailable: unavailableReason === 'none' && this.maxSlots > 0,
      unavailableReason,
    };
  }
}
