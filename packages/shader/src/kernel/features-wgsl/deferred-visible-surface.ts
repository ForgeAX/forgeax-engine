import { SCENE_TEMPORAL_WGSL, SURFACE_GEOMETRY_NORMAL_WGSL } from '../../embedded-wgsl.js';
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

function deferredGbufferVisibleSurfaceShader(
  skinned: boolean,
  untextured: boolean,
  usePrimitiveIndex = true,
): string {
  const bindings = untextured
    ? applyCustomGroup1Wgsl(kernelPbrBindings(skinned), {
        skinned,
        extraVec4Count: 0,
        customGroup1BindingsWgsl: '',
        fsSurfaceWgsl: '',
      })
    : kernelPbrBindings(skinned);

  const textureSamplingBlock = untextured
    ? POST_SHARED_WGSL_ASSETS['post/shared/gbuffer-untextured-sample']
    : POST_SHARED_WGSL_ASSETS['post/shared/gbuffer-textured-sample'];

  const normalPerturbBlock = untextured
    ? ''
    : POST_SHARED_WGSL_ASSETS['post/shared/normal-perturb-block'];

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
  const entryPoint = skinned ? 'fs_gbuffer_uncovered' : 'fs_gbuffer';
  const fragParams = emitPrimitiveIndex
    ? 'in: VsOut, @builtin(front_facing) is_front: bool, @builtin(primitive_index) prim_idx: u32'
    : 'in: VsOut, @builtin(front_facing) is_front: bool';
  const visibleSurfaceExpr = skinned
    ? 'vec4<u32>(0u, 0u, 0u, 0u)'
    : POST_SHARED_WGSL_ASSETS['post/shared/visible-surface-expr'].replaceAll(
        '__FX_TPL_0__',
        String(emitPrimitiveIndex ? 'prim_idx' : '0u'),
      );

  return DEFERRED_VISIBLE_SURFACE_EXPR_WGSL.replaceAll(
    '__FX_TPL_0__',
    String(emitPrimitiveIndex ? 'enable primitive_index;\n' : ''),
  )
    .replaceAll('__FX_TPL_1__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_2__', String(PREV_OBJECT_AND_TEMPORAL_STRUCTS_WGSL))
    .replaceAll('__FX_TPL_3__', String(bindings))
    .replaceAll('__FX_TPL_4__', String(vertexWgsl))
    .replaceAll('__FX_TPL_5__', String(kernelWgslTransformUv('u_mat', 'transform_mat_uv')))
    .replaceAll('__FX_TPL_6__', String(untextured ? '' : KERNEL_WGSL_PERTURB_NORMAL_ARB))
    .replaceAll('__FX_TPL_7__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_8__', String(KERNEL_WGSL_SPECULAR_AA))
    .replaceAll('__FX_TPL_9__', String(KERNEL_WGSL_ALPHA_HASH))
    .replaceAll('__FX_TPL_10__', String(KERNEL_MATERIAL_CLIP_HELPER))
    .replaceAll('__FX_TPL_11__', String(KERNEL_WGSL_STANDARD_GBUFFER))
    .replaceAll('__FX_TPL_12__', String(SCENE_TEMPORAL_WGSL))
    .replaceAll('__FX_TPL_13__', String(SURFACE_GEOMETRY_NORMAL_WGSL))
    .replaceAll('__FX_TPL_14__', String(entryPoint))
    .replaceAll('__FX_TPL_15__', String(fragParams))
    .replaceAll('__FX_TPL_16__', String(textureSamplingBlock))
    .replaceAll('__FX_TPL_17__', String(normalPerturbBlock))
    .replaceAll('__FX_TPL_18__', String(visibleSurfaceExpr));
}

export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE =
  /*#__PURE__*/ deferredGbufferVisibleSurfaceShader(false, false, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED =
  /*#__PURE__*/ deferredGbufferVisibleSurfaceShader(false, true, true);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_NO_PRIM_ID =
  /*#__PURE__*/ deferredGbufferVisibleSurfaceShader(false, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_NO_PRIM_ID =
  /*#__PURE__*/ deferredGbufferVisibleSurfaceShader(false, true, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_SKINNED =
  /*#__PURE__*/ deferredGbufferVisibleSurfaceShader(true, false, false);
export const WGSL_KERNEL_DEFERRED_GBUFFER_VISIBLE_SURFACE_UNTEXTURED_SKINNED =
  /*#__PURE__*/ deferredGbufferVisibleSurfaceShader(true, true, false);
