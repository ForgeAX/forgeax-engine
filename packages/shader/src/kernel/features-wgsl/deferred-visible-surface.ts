import { SCENE_TEMPORAL_WGSL, SURFACE_GEOMETRY_NORMAL_WGSL } from '../../embedded-wgsl.js';
import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import {
  applyCustomGroup1Wgsl,
  buildStandardVertexWgsl,
  KERNEL_WGSL_ALPHA_HASH,
  KERNEL_WGSL_SPECULAR_AA,
  KERNEL_WGSL_STANDARD_GBUFFER,
} from '../core-pipeline-wgsl.js';
import {
  KERNEL_MATERIAL_CLIP_HELPER,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_PERTURB_NORMAL_ARB,
  kernelPbrBindings,
  kernelWgslTransformUv,
} from '../shared-pbr-wgsl.js';
import { CORE_WGSL_ASSETS } from '../wgsl-slices/core.js';
import { DEFERRED_VISIBLE_SURFACE_EXPR_WGSL } from '../wgsl-slices/deferred-visible-surface.js';
import { POST_SHARED_WGSL_ASSETS } from '../wgsl-slices/post-shared.js';

// --- Deferred Visible Surface ---
const PREV_OBJECT_AND_TEMPORAL_STRUCTS_WGSL =
  CORE_WGSL_ASSETS['core/passes/temporal-group3-structs'];

export function buildKernelDeferredGbufferVisibleSurfaceWgsl(
  skinned: boolean,
  untextured: boolean,
  usePrimitiveIndex = true,
  noDiscard = false,
): string {
  const bindings = untextured
    ? applyCustomGroup1Wgsl(kernelPbrBindings(skinned), {
        skinned,
        extraVec4Count: 0,
        customGroup1BindingsWgsl: '',
        fsSurfaceWgsl: '',
      })
    : kernelPbrBindings(skinned);

  const vsExtra = skinned
    ? `  out.vs_meta = vec2<u32>(0u, 3u);
  out.clip_delta = (u_temporal_view.curr_vp - u_temporal_view.prev_vp) * wp;`
    : POST_SHARED_WGSL_ASSETS['post/shared/vs-extra'];

  const vertexWgsl = buildStandardVertexWgsl(skinned, {
    skinned,
    extraVec4Count: 0,
    fsSurfaceWgsl: '',
    extraVaryings: [
      { name: 'vs_meta', type: 'vec2<u32>', interpolate: 'flat' },
      { name: 'clip_delta', type: 'vec4<f32>' },
    ],
    vsExtraVaryingsWgsl: vsExtra,
  });

  const emitPrimitiveIndex = !skinned && usePrimitiveIndex;

  return composeWgslModules(
    [
      DEFERRED_VISIBLE_SURFACE_EXPR_WGSL,
      KERNEL_STANDARD_VIEW_UNIFORM,
      PREV_OBJECT_AND_TEMPORAL_STRUCTS_WGSL,
      bindings,
      vertexWgsl,
      kernelWgslTransformUv('u_mat', 'transform_mat_uv'),
      !untextured && KERNEL_WGSL_PERTURB_NORMAL_ARB,
      KERNEL_WGSL_HDR_GUARD,
      KERNEL_WGSL_SPECULAR_AA,
      !noDiscard && KERNEL_WGSL_ALPHA_HASH,
      !noDiscard && KERNEL_MATERIAL_CLIP_HELPER,
      KERNEL_WGSL_STANDARD_GBUFFER,
      SCENE_TEMPORAL_WGSL,
      SURFACE_GEOMETRY_NORMAL_WGSL,
    ],
    {
      defines: {
        DEFERRED_VS_SKINNED: skinned,
        DEFERRED_VS_UNTEXTURED: untextured,
        DEFERRED_VS_PRIMITIVE_INDEX: emitPrimitiveIndex,
        DEFERRED_VS_NO_DISCARD: noDiscard,
      },
    },
  );
}

export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE =
  /*#__PURE__*/ buildKernelDeferredGbufferVisibleSurfaceWgsl(false, false, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED =
  /*#__PURE__*/ buildKernelDeferredGbufferVisibleSurfaceWgsl(false, true, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID =
  /*#__PURE__*/ buildKernelDeferredGbufferVisibleSurfaceWgsl(false, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID =
  /*#__PURE__*/ buildKernelDeferredGbufferVisibleSurfaceWgsl(false, true, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED =
  /*#__PURE__*/ buildKernelDeferredGbufferVisibleSurfaceWgsl(true, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED =
  /*#__PURE__*/ buildKernelDeferredGbufferVisibleSurfaceWgsl(true, true, false);
