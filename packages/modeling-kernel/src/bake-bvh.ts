import { getModelingKernelWasm } from '@forgeax/modeling-kernel-wasm';
import { stageReadOnlyChannels } from './wasm-io';

export interface GpuBakeBvhInput {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly indices: Uint32Array;
  readonly slots: Int32Array;
  readonly floater: Uint8Array;
  readonly stray: Uint8Array;
  readonly groupTris: Uint32Array;
  readonly groupRanges: Uint32Array;
}

export interface GpuBakeBvhBuffers {
  readonly nodesU32: Uint32Array;
  readonly trisU32: Uint32Array;
  readonly triNormalsF32: Float32Array;
  readonly groupRootsI32: Int32Array;
  readonly release: () => void;
}

/**
 * Build binned-SAH stackless preorder GPU BVHs for all bake groups in one Rust WASM call.
 * Returns zero-copy views directly into WASM linear memory; call `release()` once copied
 * into WebGPU mapped buffers. Returns `undefined` if WASM is not initialized.
 */
export function buildGpuBakeBvhGroups(input: GpuBakeBvhInput): GpuBakeBvhBuffers | undefined {
  const wasm = getModelingKernelWasm();
  if (wasm === undefined) return undefined;

  const { positions, normals, indices, slots, floater, stray, groupTris, groupRanges } = input;
  const { span, tail: metaPtr } = stageReadOnlyChannels(
    wasm,
    [positions, normals, indices, slots, floater, stray, groupTris, groupRanges],
    32,
  );
  const rc = wasm.mk_bake_build_bvh_groups(
    ...span(positions),
    ...span(normals),
    ...span(indices),
    ...span(slots),
    ...span(floater),
    ...span(stray),
    ...span(groupTris),
    ...span(groupRanges),
  );
  if (rc !== 0) return undefined;

  if (wasm.mk_bake_bvh_meta(metaPtr) !== 0) {
    wasm.mk_bake_bvh_clear();
    return undefined;
  }
  const freshMem = wasm.memory.buffer;
  const meta = new Uint32Array(freshMem, metaPtr, 8);
  const [nodesPtr, nodesLen, trisPtr, trisLen, triNormPtr, triNormLen, rootsPtr, rootsLen] = meta;

  return {
    nodesU32: new Uint32Array(freshMem, nodesPtr, nodesLen),
    trisU32: new Uint32Array(freshMem, trisPtr, trisLen),
    triNormalsF32: new Float32Array(freshMem, triNormPtr, triNormLen),
    groupRootsI32: new Int32Array(freshMem, rootsPtr, rootsLen),
    release: () => {
      wasm.mk_bake_bvh_clear();
    },
  };
}
