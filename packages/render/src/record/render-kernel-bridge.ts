// Renderer-owned Rust WASM RenderKernel hot-path bridge for `@forgeax/engine-render`.
//
// Owns the Rust-WASM `RenderKernelHotPath` for bulk numerical hot paths (batch multi-camera
// AABB frustum culling and transparent draw sorting) with bounded scratch storage and clean
// disposal on `Renderer.dispose()`. Before WASM finishes initializing (or when unavailable in
// a host environment), callers fall back cleanly to their scalar traversal path.

import {
  createRenderKernelHotPath,
  type KernelBackendMode,
  type RenderKernelHotPath,
} from '@forgeax/engine-render-kernel/hot-path';

export type RenderKernelSelection = 'auto' | KernelBackendMode;

export interface RenderKernelBridgeInspection {
  readonly requestedMode: RenderKernelSelection;
  readonly activeMode: KernelBackendMode | 'pending';
  readonly wasmReady: boolean;
  readonly batchCullCalls: number;
  readonly batchCullCandidates: number;
  readonly sortCalls: number;
  readonly disposed: boolean;
}

export class RenderKernelBridge {
  readonly requestedMode: RenderKernelSelection;
  private wasmHotPath: RenderKernelHotPath | undefined;
  private wasmReadyPromise: Promise<boolean> | undefined;
  private disposed = false;
  private batchCullCalls = 0;
  private batchCullCandidates = 0;
  private sortCalls = 0;
  private readonly initialCapacity: number;

  constructor(requestedMode: RenderKernelSelection = 'auto', initialCapacity = 1024) {
    this.requestedMode = requestedMode;
    this.initialCapacity = initialCapacity;
    if (requestedMode === 'wasm') {
      void this.ready();
    }
  }

  /** Ensures Rust WASM initialization has started and resolves `true` once ready. */
  ready(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.wasmHotPath !== undefined) return Promise.resolve(true);
    if (this.wasmReadyPromise === undefined) {
      this.wasmReadyPromise = this.initWasm(this.initialCapacity);
    }
    return this.wasmReadyPromise;
  }

  private async initWasm(initialCapacity: number): Promise<boolean> {
    try {
      const accelRes = await createRenderKernelHotPath(initialCapacity);
      if (!accelRes.ok) return false;
      if (this.disposed) {
        accelRes.value.dispose();
        return false;
      }
      this.wasmHotPath = accelRes.value;
      return true;
    } catch {
      return false;
    }
  }

  /** Starts lazy WASM init if needed and returns the active WASM hot path once ready. */
  acquireHotPath(): RenderKernelHotPath | undefined {
    if (this.disposed) return undefined;
    if (this.wasmHotPath === undefined && this.wasmReadyPromise === undefined) {
      this.wasmReadyPromise = this.initWasm(this.initialCapacity);
    }
    return this.wasmHotPath;
  }

  get hotPath(): RenderKernelHotPath | undefined {
    return this.wasmHotPath;
  }

  get activeMode(): KernelBackendMode | 'pending' {
    return this.wasmHotPath !== undefined ? 'wasm' : 'pending';
  }

  get wasmReady(): boolean {
    return this.wasmHotPath !== undefined;
  }

  /**
   * Batch-culls `count` pre-computed world AABBs against `cameraPlanes` (each 24 floats =
   * 6 planes x 4 floats) using the Rust-WASM hot-path accelerator.
   * Requires `wasmReady === true` (caller must check `acquireHotPath()` or `await ready()`).
   */
  cullWorldAabbs(
    count: number,
    cameraPlanes: readonly Float32Array[],
    fillWorldAabbs: (dstAabbs: Float32Array) => void,
  ): { readonly bits: Uint32Array; readonly visibleCount: number } {
    const hotPath = this.acquireHotPath();
    if (hotPath === undefined) {
      throw new Error('RenderKernelBridge.cullWorldAabbs called before WASM hot-path is ready');
    }
    const camCount = cameraPlanes.length;
    const buffers = hotPath.borrowWorldAabbCullBuffers(count, camCount);
    const dstPlanes = buffers.frustumPlanes;
    for (let c = 0; c < camCount; c++) {
      const planes = cameraPlanes[c];
      if (planes !== undefined) {
        dstPlanes.set(planes, c * 24);
      }
    }
    fillWorldAabbs(buffers.worldAabbs);
    this.batchCullCalls += 1;
    this.batchCullCandidates += count;
    return hotPath.runCullWorldAabbs(count, camCount);
  }

  /** Batch-sorts transparent draw entries back-to-front by `(layer ASC, distSq DESC, tie ASC)`. */
  sortTransparentIndices(
    count: number,
    eyeX: number,
    eyeY: number,
    eyeZ: number,
    fill: (positions: Float32Array, layers: Int32Array, ties: Uint32Array) => void,
  ): Uint32Array {
    const hotPath = this.acquireHotPath();
    if (hotPath === undefined) {
      throw new Error(
        'RenderKernelBridge.sortTransparentIndices called before WASM hot-path is ready',
      );
    }
    const buffers = hotPath.borrowSortBuffers(count);
    fill(buffers.positions, buffers.layers, buffers.ties);
    this.sortCalls += 1;
    return hotPath.runSortTransparent(count, eyeX, eyeY, eyeZ);
  }

  inspect(): RenderKernelBridgeInspection {
    return {
      requestedMode: this.requestedMode,
      activeMode: this.activeMode,
      wasmReady: this.wasmHotPath !== undefined,
      batchCullCalls: this.batchCullCalls,
      batchCullCandidates: this.batchCullCandidates,
      sortCalls: this.sortCalls,
      disposed: this.disposed,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.wasmHotPath?.dispose();
    this.wasmHotPath = undefined;
  }
}

export function createRenderKernelBridge(
  requestedMode?: RenderKernelSelection,
  initialCapacity = 1024,
): RenderKernelBridge {
  return new RenderKernelBridge(requestedMode ?? 'auto', initialCapacity);
}
