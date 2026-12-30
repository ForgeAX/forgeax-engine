// Deferred visible-surface (rgba32uint) + temporal velocity/reactive (rgba16float)
// G-Buffer shaders and two-phase Reverse-Z HZB GPU occlusion culling shaders.
// Consumes canonical WGSL codecs from `@forgeax/engine-shader`.

/** 112 bytes/candidate: prev_world (64B) + bounds_min (16B) + bounds_max (16B) + temporal_meta (16B). */
export const VISIBLE_SURFACE_PREV_OBJ_FLOATS = 28;
export const VISIBLE_SURFACE_PREV_OBJ_BYTES = VISIBLE_SURFACE_PREV_OBJ_FLOATS * 4;

/** 144 bytes: curr_vp (64B) + prev_vp (64B) + temporal_projection (16B). */
export const VISIBLE_SURFACE_TEMPORAL_VIEW_FLOATS = 36;
export const VISIBLE_SURFACE_TEMPORAL_VIEW_BYTES = VISIBLE_SURFACE_TEMPORAL_VIEW_FLOATS * 4;

/** Maximum indirect draws handled by two-phase G-buffer HZB occlusion culling. */
export const MAX_GBUFFER_OCCLUSION_DRAWS = 4096;

export interface KernelVisibleSurfaceData {
  /** Dense 1-based visible-surface row IDs for candidates 0..N-1 (uploaded to group(3) binding(7)). */
  readonly visibleSurfaceRows: Uint32Array;
  /** (N + 1) * 112-byte PrevObjectTemporalGpu table (slot 0 = fallback identity, slots 1..N = candidates). */
  readonly prevObjectsBytes: Uint8Array;
  /** 144-byte TemporalViewUniform (`curr_vp`, `prev_vp`, `temporal_projection`). */
  readonly temporalViewBytes: Uint8Array;
  /** Maps KernelRenderObjectId -> 1-based candidate index (stored into SceneObjectGpu.params1.w). */
  readonly candidateByObjectId: ReadonlyMap<number, number>;
  /** True on cold start, resize, or device recovery so early occlusion pass draws conservatively. */
  readonly resetHzb?: boolean | undefined;
}

export {
  buildKernelDeferredGbufferVisibleSurfaceWgsl,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID,
  WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED,
} from '../kernel/features-wgsl/deferred-visible-surface.js';
export {
  WGSL_GBUFFER_HZB_DOWNSAMPLE,
  WGSL_GBUFFER_HZB_MIP0,
  WGSL_GBUFFER_OCCLUSION_CULL,
} from '../kernel/features-wgsl/hzb-occlusion.js';
