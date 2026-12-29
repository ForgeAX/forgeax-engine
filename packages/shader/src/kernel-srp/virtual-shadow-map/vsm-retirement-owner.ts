import type { KernelAssetApi, RenderKernelExecutionTarget } from '../kernel-interfaces.js';
import type { BufferId } from '../kernel-primitives.js';
import type { VsmDeferredBufferRetirementQueue } from './vsm-budget-feedback.js';
import type { VirtualShadowMapClipmapLevelCount } from './vsm-types.js';

export interface PoolBuffers {
  clipmapLevels: VirtualShadowMapClipmapLevelCount;
  tableEntries: number;
  pageTableBytes: number;
  maxPhysicalPages: number;
  maxRasterWindows: number;
  frameUniformBuffer: BufferId;
  invalidRectsBuffer: BufferId;
  pageTableBuffer: BufferId;
  pageFlagsBuffer: BufferId;
  slotMetaBuffer: BufferId;
  depthPoolBuffer: BufferId;
  staticDepthPoolBuffer?: BufferId | undefined;
  countersBuffer: BufferId;
  workListsBuffer: BufferId;
  windowsBuffer: BufferId;
  clearIndirectBuffer: BufferId;
  poolBytes: number;
  coreBytes: number;
  usedInSubmittedFrame: boolean;
  lastCommittedSerial: number;
}

export function poolBufferIds(pool: PoolBuffers): BufferId[] {
  return [
    pool.frameUniformBuffer,
    pool.invalidRectsBuffer,
    pool.pageTableBuffer,
    pool.pageFlagsBuffer,
    pool.slotMetaBuffer,
    pool.depthPoolBuffer,
    ...(pool.staticDepthPoolBuffer !== undefined ? [pool.staticDepthPoolBuffer] : []),
    pool.countersBuffer,
    pool.workListsBuffer,
    pool.windowsBuffer,
    pool.clearIndirectBuffer,
  ];
}

export const REGULAR_SLICE = 1;
export const CLUSTER_SLICE = 2;
export const RASTER_SLICE = 4;
export const ALL_WORK_SLICES = REGULAR_SLICE | CLUSTER_SLICE | RASTER_SLICE;

export interface DynamicWorkBuffers {
  submittedSlices: number;
  regularCap: number;
  regularMaxWindows: number;
  regularCastersBuffer: BufferId;
  regularIndirectArgsBuffer: BufferId;
  regularBytes: number;
  clusterPairCap: number;
  clusterDrawCap: number;
  clusterPoolWordsU32: number;
  clusterWindowCountersBuffer: BufferId;
  clusterWindowIndicesBuffer: BufferId;
  clusterIndirectArgsBuffer: BufferId;
  clusterBytes: number;
  rasterDrawCap: number;
  rasterDrawsBuffer: BufferId;
  rasterDrawBytes: number;
}

type VsmRetirementRequest = Parameters<VsmDeferredBufferRetirementQueue['retireBuffers']>[0];

interface PendingRetirementEntry {
  readonly id: number;
  readonly deviceEpoch: number;
  readonly buffers: readonly BufferId[];
  readonly bytes: number;
  readonly countAsPoolRetirement: boolean;
}

export class VsmRetirementOwner {
  private nextEntryId = 1;
  private generation = 0;
  private deviceGeneration = 0;
  private readonly entries = new Map<number, PendingRetirementEntry>();
  private totalRetiringBytes = 0;

  get pendingCount(): number {
    return this.entries.size;
  }

  get retiringBytes(): number {
    return this.totalRetiringBytes;
  }

  private add(entry: PendingRetirementEntry): void {
    this.entries.set(entry.id, entry);
    this.totalRetiringBytes += entry.bytes;
  }

  private take(id: number): PendingRetirementEntry | undefined {
    const entry = this.entries.get(id);
    if (entry) {
      this.entries.delete(id);
      this.totalRetiringBytes = Math.max(0, this.totalRetiringBytes - entry.bytes);
    }
    return entry;
  }

  private canTransfer(device: number, generation: number, canPublish?: () => boolean): boolean {
    if (device !== this.deviceGeneration) return false;
    return !canPublish || (generation === this.generation && canPublish());
  }

  transfer(args: VsmRetirementRequest, canPublish?: () => boolean, publish?: () => void): void {
    const generation = this.generation;
    const device = this.deviceGeneration;
    const buffers = args.buffers.filter((b) => b !== 0);
    const isPool = args.countAsPoolRetirement;
    if (buffers.length === 0) {
      if (!this.canTransfer(device, generation, canPublish)) return;
      publish?.();
      if (isPool && device === this.deviceGeneration) args.onRetired(true);
      return;
    }

    const kernel = args.usedInSubmittedFrame ? args.kernel : undefined;
    const waitWorkDone = kernel?.onSubmittedWorkDone;
    const assets = args.assets;
    if (!kernel || typeof waitWorkDone !== 'function') {
      if (!this.canTransfer(device, generation, canPublish)) return;
      publish?.();
      if (device === this.deviceGeneration && this.destroyBuffers(assets, buffers)) {
        args.onRetired(isPool);
      }
      return;
    }

    const entry: PendingRetirementEntry = {
      id: this.nextEntryId++,
      deviceEpoch: args.deviceEpoch,
      bytes: Math.max(0, args.bytes),
      buffers,
      countAsPoolRetirement: isPool,
    };
    if (!this.canTransfer(device, generation, canPublish)) return;
    this.register(entry, args, kernel, waitWorkDone, assets, canPublish, publish);
  }

  private register(
    entry: PendingRetirementEntry,
    args: VsmRetirementRequest,
    kernel: RenderKernelExecutionTarget,
    waitWorkDone: () => Promise<void>,
    assets: KernelAssetApi,
    canPublish?: () => boolean,
    publish?: () => void,
  ): void {
    const { id } = entry;
    const generation = this.generation;
    // Public requests already belong to the queue. A synchronous flush in
    // the completion hook must see them. A controller replacement stays
    // with the controller until the handoff is accepted.
    let registered = canPublish === undefined;
    let completed = false;
    const finalize = (): void => {
      completed = true;
      if (!registered) return;
      const current = this.take(id);
      if (current && this.destroyBuffers(assets, current.buffers)) {
        args.onRetired(current.countAsPoolRetirement);
      }
    };

    if (registered) this.add(entry);
    try {
      void waitWorkDone.call(kernel).then(finalize, finalize);
    } catch (error) {
      // A flush or a synchronous completion may already have consumed it.
      if (registered) this.take(id);
      throw error;
    }
    if (!canPublish?.() || generation !== this.generation) return;
    publish?.();
    if (generation !== this.generation) return;
    this.add(entry);
    registered = true;
    if (completed) finalize();
  }

  private destroyBuffers(assets: KernelAssetApi, buffers: readonly BufferId[]): boolean {
    const device = this.deviceGeneration;
    for (const buffer of buffers) {
      assets.destroyBuffer(buffer);
      // A nested dispose on the same device still owes the rest of this list.
      // A replacement device may already have reused the same numeric IDs.
      if (device !== this.deviceGeneration) return false;
    }
    return true;
  }

  /** Drops handles after device loss without invoking `destroyBuffer` on dead device handles. */
  dropOnDeviceRecovery(): void {
    this.deviceGeneration++;
    this.generation++;
    this.entries.clear();
    this.totalRetiringBytes = 0;
  }

  /** Immediately destroys all remaining queued buffers on controller `dispose()`. */
  flushImmediate(
    assets: KernelAssetApi,
    onRetired: (countAsPoolRetirement: boolean) => void,
  ): void {
    this.generation++;
    if (this.entries.size === 0) return;
    const remaining = [...this.entries.values()];
    this.entries.clear();
    this.totalRetiringBytes = 0;
    const device = this.deviceGeneration;
    for (const entry of remaining) {
      if (device !== this.deviceGeneration) return;
      if (!this.destroyBuffers(assets, entry.buffers)) return;
      onRetired(entry.countAsPoolRetirement);
    }
  }
}

// Run only on a resize or retirement. One group has exactly one last-reader policy.
export function workBufferGroup(
  cur: DynamicWorkBuffers,
  slices: number,
): { buffers: BufferId[]; bytes: number } {
  const retired: BufferId[] = [];
  let retiredBytes = 0;
  if ((slices & REGULAR_SLICE) !== 0) {
    retired.push(cur.regularCastersBuffer, cur.regularIndirectArgsBuffer);
    retiredBytes += cur.regularBytes;
  }
  if ((slices & CLUSTER_SLICE) !== 0) {
    retired.push(
      cur.clusterWindowCountersBuffer,
      cur.clusterWindowIndicesBuffer,
      cur.clusterIndirectArgsBuffer,
    );
    retiredBytes += cur.clusterBytes;
  }
  if ((slices & RASTER_SLICE) !== 0) {
    retired.push(cur.rasterDrawsBuffer);
    retiredBytes += cur.rasterDrawBytes;
  }
  return { buffers: retired, bytes: retiredBytes };
}
