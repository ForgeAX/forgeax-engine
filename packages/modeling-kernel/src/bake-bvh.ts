import { requireFullBakeWasm } from './ffi-codec';
import { err, KernelError, type KernelResult, ok } from './result';
import { stageReadOnlyChannels } from './wasm-io';
import { getModelingKernelWasm } from './wasm-state';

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
 * Checked variant of `buildGpuBakeBvhGroups` returning a structured `KernelResult`
 * (`kernel-capability-unavailable` when only the `runtime-poly` WASM tier is loaded).
 */
export function buildGpuBakeBvhGroupsChecked(
  input: GpuBakeBvhInput,
): KernelResult<GpuBakeBvhBuffers> {
  const wasm = requireFullBakeWasm('mk_bake_build_bvh_groups');
  if (wasm instanceof KernelError) return err(wasm);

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
  if (rc !== 0) {
    return err(new KernelError('kernel-internal', 'mk_bake_build_bvh_groups', 'BVH build failed'));
  }
  if (wasm.mk_bake_bvh_meta(metaPtr) !== 0) {
    wasm.mk_bake_bvh_clear();
    return err(new KernelError('kernel-internal', 'mk_bake_bvh_meta', 'BVH metadata read failed'));
  }
  const freshMem = wasm.memory.buffer;
  const meta = new Uint32Array(freshMem, metaPtr, 8);
  const [nodesPtr, nodesLen, trisPtr, trisLen, triNormPtr, triNormLen, rootsPtr, rootsLen] = meta;

  return ok({
    nodesU32: new Uint32Array(freshMem, nodesPtr, nodesLen),
    trisU32: new Uint32Array(freshMem, trisPtr, trisLen),
    triNormalsF32: new Float32Array(freshMem, triNormPtr, triNormLen),
    groupRootsI32: new Int32Array(freshMem, rootsPtr, rootsLen),
    release: () => {
      wasm.mk_bake_bvh_clear();
    },
  });
}

/**
 * Build binned-SAH stackless preorder GPU BVHs for all bake groups in one Rust WASM call.
 * Returns zero-copy views directly into WASM linear memory; call `release()` once copied
 * into WebGPU mapped buffers. Returns `undefined` if WASM is uninitialized or on the `poly` tier.
 */
export function buildGpuBakeBvhGroups(input: GpuBakeBvhInput): GpuBakeBvhBuffers | undefined {
  const wasm = getModelingKernelWasm();
  if (wasm === undefined || typeof wasm.mk_bake_build_bvh_groups !== 'function') return undefined;
  const res = buildGpuBakeBvhGroupsChecked(input);
  return res.ok ? res.value : undefined;
}
