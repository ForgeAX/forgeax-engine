// Zero-GC bulk numerical hot-path accelerator backed by Rust WASM (`kernel-core::batch_accel`),
// directly consumable by `@forgeax/engine-render` (world AABB + frustum cull + transparent sort).

import type { KernelBackendMode } from './contract.js';
import { type KernelError, ok, type Result } from './errors.js';
import {
  loadRenderKernelWasm,
  type RawWasmHotPathAccel,
  type WasmKernelModule,
} from './wasm-kernel.js';

export type { KernelBackendMode };

export interface HotPathCullBuffers {
  readonly localAabbs: Float32Array;
  readonly worldMatrices: Float32Array;
  readonly flags: Uint32Array;
  readonly layerMasks: Uint32Array;
  readonly cameraVp: Float32Array;
}

export interface HotPathSortBuffers {
  readonly positions: Float32Array;
  readonly layers: Int32Array;
  readonly ties: Uint32Array;
}

export interface HotPathWorldAabbCullBuffers {
  readonly worldAabbs: Float32Array;
  readonly frustumPlanes: Float32Array;
}

export interface RenderKernelHotPath {
  readonly mode: KernelBackendMode;
  ensureCapacity(count: number): void;
  borrowCullBuffers(count: number): HotPathCullBuffers;
  runTransformAndCull(
    count: number,
    cameraLayerMask: number,
    shadowCasterOnly: boolean,
    writeWorldAabbs: boolean,
  ): Uint32Array;
  getComputedWorldAabbs(count: number): Float32Array;
  borrowWorldAabbCullBuffers(count: number, cameraCount: number): HotPathWorldAabbCullBuffers;
  /** Runs multi-camera frustum culling and returns the packed visibility bitmask (1 bit/row) and visible count. */
  runCullWorldAabbs(
    count: number,
    cameraCount: number,
  ): { readonly bits: Uint32Array; readonly visibleCount: number };
  borrowSortBuffers(count: number): HotPathSortBuffers;
  runSortTransparent(count: number, eyeX: number, eyeY: number, eyeZ: number): Uint32Array;
  dispose(): void;
}

export class WasmHotPathAccel implements RenderKernelHotPath {
  readonly mode = 'wasm' as const;
  private readonly mod: WasmKernelModule;
  private readonly raw: RawWasmHotPathAccel;
  private cachedBuf: ArrayBuffer | undefined;
  private cachedCap = 0;
  private cachedCameraCap = 0;
  private cullView: HotPathCullBuffers | undefined;
  private worldAabbView: HotPathWorldAabbCullBuffers | undefined;
  private sortView: HotPathSortBuffers | undefined;
  private outVisibleView = new Uint32Array(0);
  private outWorldAabbsView = new Float32Array(0);
  private outVisBitsView = new Uint32Array(0);
  private outSortOrderView = new Uint32Array(0);
  private readonly worldAabbResult: { bits: Uint32Array; visibleCount: number } = {
    bits: new Uint32Array(0),
    visibleCount: 0,
  };

  constructor(mod: WasmKernelModule, initialCapacity = 512) {
    this.mod = mod;
    this.raw = new mod.WasmHotPathAccel(initialCapacity);
    this.cachedCap = this.raw.capacity();
    this.cachedCameraCap = this.raw.frustum_camera_capacity();
  }

  private mem(): ArrayBuffer {
    return this.mod.wasm_memory().buffer;
  }

  private syncViews(minCount: number, minCameras = 0): void {
    let grown = false;
    if (minCount > this.cachedCap) {
      this.raw.ensure_capacity(minCount);
      this.cachedCap = this.raw.capacity();
      grown = true;
    }
    if (minCameras > this.cachedCameraCap) {
      this.raw.ensure_frustum_cameras(minCameras);
      this.cachedCameraCap = this.raw.frustum_camera_capacity();
      grown = true;
    }
    const buf = this.mem();
    if (!grown && this.cachedBuf === buf && this.cullView !== undefined) return;
    this.cachedBuf = buf;
    const cap = this.cachedCap;
    const camCap = this.cachedCameraCap;
    this.cullView = {
      localAabbs: new Float32Array(buf, this.raw.local_aabbs_ptr(), cap * 6),
      worldMatrices: new Float32Array(buf, this.raw.world_matrices_ptr(), cap * 16),
      flags: new Uint32Array(buf, this.raw.flags_ptr(), cap),
      layerMasks: new Uint32Array(buf, this.raw.layer_masks_ptr(), cap),
      cameraVp: new Float32Array(buf, this.raw.camera_vp_ptr(), 16),
    };
    this.worldAabbView = {
      worldAabbs: new Float32Array(buf, this.raw.world_aabbs_ptr(), cap * 6),
      frustumPlanes: new Float32Array(buf, this.raw.frustum_planes_ptr(), camCap * 24),
    };
    this.sortView = {
      positions: new Float32Array(buf, this.raw.sort_positions_ptr(), cap * 3),
      layers: new Int32Array(buf, this.raw.sort_layers_ptr(), cap),
      ties: new Uint32Array(buf, this.raw.sort_ties_ptr(), cap),
    };
    this.outVisibleView = new Uint32Array(buf, this.raw.out_visible_ptr(), cap);
    this.outWorldAabbsView = new Float32Array(buf, this.raw.out_world_aabbs_ptr(), cap * 6);
    this.outVisBitsView = new Uint32Array(buf, this.raw.out_vis_bits_ptr(), Math.ceil(cap / 32));
    this.outSortOrderView = new Uint32Array(buf, this.raw.out_sort_order_ptr(), cap);
  }

  ensureCapacity(count: number): void {
    this.syncViews(count);
  }

  borrowCullBuffers(count: number): HotPathCullBuffers {
    this.syncViews(count);
    return this.cullView as HotPathCullBuffers;
  }

  borrowWorldAabbCullBuffers(count: number, cameraCount: number): HotPathWorldAabbCullBuffers {
    this.syncViews(count, cameraCount);
    return this.worldAabbView as HotPathWorldAabbCullBuffers;
  }

  runCullWorldAabbs(
    count: number,
    cameraCount: number,
  ): { readonly bits: Uint32Array; readonly visibleCount: number } {
    this.syncViews(count, cameraCount);
    const visibleCount = this.raw.run_cull_world_aabbs(count, cameraCount);
    if (this.cachedBuf !== this.mem()) this.syncViews(count, cameraCount);
    this.worldAabbResult.bits = this.outVisBitsView;
    this.worldAabbResult.visibleCount = visibleCount;
    return this.worldAabbResult;
  }

  runTransformAndCull(
    count: number,
    cameraLayerMask: number,
    shadowCasterOnly: boolean,
    writeWorldAabbs: boolean,
  ): Uint32Array {
    this.syncViews(count);
    const outCount = this.raw.run_transform_and_cull(
      count,
      cameraLayerMask >>> 0,
      shadowCasterOnly,
      writeWorldAabbs,
    );
    if (this.cachedBuf !== this.mem()) this.syncViews(count);
    return this.outVisibleView.subarray(0, outCount);
  }

  getComputedWorldAabbs(count: number): Float32Array {
    if (this.cachedBuf !== this.mem()) this.syncViews(count);
    return this.outWorldAabbsView.subarray(0, count * 6);
  }

  borrowSortBuffers(count: number): HotPathSortBuffers {
    this.syncViews(count);
    return this.sortView as HotPathSortBuffers;
  }

  runSortTransparent(count: number, eyeX: number, eyeY: number, eyeZ: number): Uint32Array {
    this.syncViews(count);
    this.raw.run_sort_transparent(count, eyeX, eyeY, eyeZ);
    if (this.cachedBuf !== this.mem()) this.syncViews(count);
    return this.outSortOrderView.subarray(0, count);
  }

  dispose(): void {
    this.cachedBuf = undefined;
    this.cullView = undefined;
    this.worldAabbView = undefined;
    this.sortView = undefined;
    this.raw.free();
  }
}

export async function createRenderKernelHotPath(
  initialCapacity = 512,
  wasmBytes?: BufferSource,
): Promise<Result<RenderKernelHotPath, KernelError>> {
  const wasm = await loadRenderKernelWasm(wasmBytes);
  if (!wasm.ok) return wasm;
  return ok(new WasmHotPathAccel(wasm.value, initialCapacity));
}
