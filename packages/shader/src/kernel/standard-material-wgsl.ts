import {
  forwardSsrGuard,
  linkForwardPass,
  mobileForwardBrdf,
  type SceneShaderSource,
} from './forward-pass-variant.js';
import { FORWARD_CAPTURE_FUNCS_WGSL } from './ltc-planar-wgsl.js';
import {
  ALPHA_HASH_WGSL,
  getPhysicalMaterialWgsl,
  PMREM_ARRAY_SAMPLING_WGSL,
  SPECULAR_AA_WGSL,
  STANDARD_GBUFFER_WGSL,
  skinDualQuaternionWgsl,
} from './shader-deps.js';
import {
  KERNEL_CLUSTER_LOOKUP_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_ONLY_WGSL,
  KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SCENE_OBJECT,
  KERNEL_SHADOW_CASTER_PROJECT,
  KERNEL_SKIN_INPUTS,
  KERNEL_SKIN_MATRIX,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL,
  KERNEL_VOLUMETRIC_FOG_3D_WGSL,
  KERNEL_WGSL_DIRECT_OUTPUT_ENCODE,
  KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  kernelForwardLightTraversal,
  kernelPbrLighting,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslInlineSsrHelper,
  skinnedVertexLayout,
  standardVertexLayout,
} from './shared-pbr-wgsl.js';
import {
  type AnalyzedSurfaceV1Module,
  buildClippingAndAlphaDiscardWgsl,
  buildFragmentMaterialSamplingWgsl,
  buildGbufferPackOutputsWgsl,
  buildGroup1DeclarationsWgsl,
  buildNonPbrEarlyReturnWgsl,
  buildPerLightDirectEvaluationWgsl,
  buildTier1UvAndSamplingHelpersWgsl,
  buildVertexDisplacementBlockWgsl,
  composeAuthoritativeChunkLibraryWgsl,
  type MaterialGroup1ShaderPlanLike,
  type StandardMaterialProgramKey,
  type StandardMaterialShaderPass,
  StandardMaterialTextureSlot,
  type StandardMaterialWgslOptionsLike,
} from './standard-material-lobes-wgsl.js';
import { usesUniformCoatDielectric } from './standard-material-slots.js';
import { standardNormalBasis } from './standard-pbr-helpers.js';
import { CORE_WGSL_ASSETS } from './wgsl-slices/core.js';
import { PBR_SHARED_WGSL_ASSETS } from './wgsl-slices/pbr-shared.js';
import { STANDARD_MATERIAL_WGSL_ASSETS } from './wgsl-slices/standard-material.js';

type ResolvedMaterialGroup1Plan = MaterialGroup1ShaderPlanLike;
type StandardMaterialShaderBuildInput = StandardMaterialWgslOptionsLike;

const CLEAN_SPECULAR_AA_WGSL = SPECULAR_AA_WGSL.replace(/^\s*#define_import_path\s+[^\n]*\n?/, '');
const CLEAN_STANDARD_GBUFFER_WGSL = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

const LOD_COVERAGE_WGSL = CORE_WGSL_ASSETS['core/passes/lod-coverage'];

export function resolveStandardMaterialPassEntryPoints(
  pass: StandardMaterialShaderPass,
  skinned: boolean,
): { readonly vs: string; readonly fs: string } {
  switch (pass) {
    case 'forward':
      return { vs: skinned ? 'vs_main' : 'vs_scene_index', fs: 'fs_opaque' };
    case 'forward-screen-shadow':
      return { vs: skinned ? 'vs_main' : 'vs_scene_index', fs: 'fs_forward_sun_shadow' };
    case 'deferred-gbuffer-full':
      return { vs: 'vs_main', fs: 'fs_gbuffer' };
    case 'deferred-gbuffer-compact':
      return { vs: 'vs_main', fs: 'fs_gbuffer_compact' };
    case 'depth-prepass':
      return { vs: 'vs_depth_masked', fs: 'fs_depth_masked' };
    case 'shadow-caster':
      return { vs: 'vs_shadow', fs: 'fs_shadow' };
    case 'velocity':
      return { vs: 'vs_main', fs: 'fs_temporal' };
  }
}

const KERNEL_SKIN_INPUTS_U32 = STANDARD_MATERIAL_WGSL_ASSETS['material/standard/skin-inputs-u32'];

const KERNEL_SKIN_MATRIX_U32 = STANDARD_MATERIAL_WGSL_ASSETS[
  'material/standard/skin-matrix-u32'
].replaceAll(
  '__FX_TPL_0__',
  skinDualQuaternionWgsl(
    [
      's_skin_joints[base_j + joints.x]',
      's_skin_joints[base_j + joints.y]',
      's_skin_joints[base_j + joints.z]',
      's_skin_joints[base_j + joints.w]',
    ],
    'weights',
    (matrix) => `blended = ${matrix};`,
    '    ',
  ),
);

export function buildWaveEVertexBufferLayouts(
  key: StandardMaterialProgramKey,
): readonly GPUVertexBufferLayout[] {
  const layouts: GPUVertexBufferLayout[] = [];
  if (key.tangentFrame32 && key.skinned) {
    layouts.push(
      {
        arrayStride: 24,
        stepMode: 'vertex',
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 4, offset: 12, format: 'uint16x4' },
          { shaderLocation: 5, offset: 20, format: 'unorm8x4' },
        ],
      },
      {
        arrayStride: 8,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
      },
      {
        arrayStride: 4,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 14, offset: 0, format: 'uint32' }],
      },
    );
  } else if (key.tangentFrame32) {
    layouts.push(
      {
        arrayStride: 12,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
      },
      {
        arrayStride: 8,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' }],
      },
      {
        arrayStride: 4,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 14, offset: 0, format: 'uint32' }],
      },
    );
  } else {
    layouts.push(...(key.skinned ? skinnedVertexLayout() : standardVertexLayout()));
  }
  if (key.hasVertexColor) {
    layouts.push({
      arrayStride: 16,
      stepMode: 'vertex',
      attributes: [{ shaderLocation: 13, offset: 0, format: 'float32x4' }],
    });
  }
  const maxUv = Math.max(0, Math.min(7, key.maxUvChannel ?? 0));
  const uvMask = resolveKeyUvMask(key, maxUv);
  if (uvMask !== 0) {
    const uvAttrs: GPUVertexAttribute[] = [];
    for (let c = 1; c <= 7; c++) {
      if ((uvMask & (1 << c)) === 0) continue;
      uvAttrs.push({
        shaderLocation: 5 + c,
        offset: uvAttrs.length * 8,
        format: 'float32x2',
      });
    }
    layouts.push({
      arrayStride: uvAttrs.length * 8,
      stepMode: 'vertex',
      attributes: uvAttrs,
    });
  }
  return layouts;
}

function buildVsOutAndUvUnpackWgsl(centroid: string, uvPairs: number): string {
  const extraUvStruct: string[] = [];
  if (uvPairs >= 2)
    extraUvStruct.push(
      STANDARD_MATERIAL_WGSL_ASSETS[
        'material/standard/extra-uv-struct-build-vs-out-and-uv-unpack'
      ].replaceAll('__FX_TPL_0__', String(centroid)),
    );
  if (uvPairs >= 3)
    extraUvStruct.push(
      STANDARD_MATERIAL_WGSL_ASSETS[
        'material/standard/extra-uv-struct-standard-material'
      ].replaceAll('__FX_TPL_0__', String(centroid)),
    );
  if (uvPairs >= 4)
    extraUvStruct.push(
      STANDARD_MATERIAL_WGSL_ASSETS['material/standard/build-vs-out-and-uv-unpack'].replaceAll(
        '__FX_TPL_0__',
        String(centroid),
      ),
    );
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/unpack-vs-uvs']
    .replaceAll('__FX_TPL_0__', String(centroid))
    .replaceAll('__FX_TPL_1__', String(centroid))
    .replaceAll('__FX_TPL_2__', String(centroid))
    .replaceAll('__FX_TPL_3__', String(centroid))
    .replaceAll('__FX_TPL_4__', String(centroid))
    .replaceAll('__FX_TPL_5__', String(centroid))
    .replaceAll(
      '__FX_TPL_6__',
      String(extraUvStruct.length > 0 ? `\n${extraUvStruct.join('\n')}` : ''),
    )
    .replaceAll('__FX_TPL_7__', String(uvPairs >= 2 ? 'in.uv_pair1.xy' : 'in.uv_pair0.xy'))
    .replaceAll('__FX_TPL_8__', String(uvPairs >= 2 ? 'in.uv_pair1.zw' : 'in.uv_pair0.xy'))
    .replaceAll('__FX_TPL_9__', String(uvPairs >= 3 ? 'in.uv_pair2.xy' : 'in.uv_pair0.xy'))
    .replaceAll('__FX_TPL_10__', String(uvPairs >= 3 ? 'in.uv_pair2.zw' : 'in.uv_pair0.xy'))
    .replaceAll('__FX_TPL_11__', String(uvPairs >= 4 ? 'in.uv_pair3.xy' : 'in.uv_pair0.xy'))
    .replaceAll('__FX_TPL_12__', String(uvPairs >= 4 ? 'in.uv_pair3.zw' : 'in.uv_pair0.xy'));
}

function resolveKeyUvMask(key: StandardMaterialProgramKey, maxUv: number): number {
  return key.uvChannelMask ?? (maxUv >= 1 ? (1 << (maxUv + 1)) - 2 : 0);
}

function buildVertexFrameDecodeAndUvInitWgsl(
  key: StandardMaterialProgramKey,
  uvMask: number,
): { readonly normalTangentInputs: string; readonly decodeFrame: string; readonly uvInit: string } {
  const vcolorInput = key.hasVertexColor ? '\n  @location(13) vcolor_in: vec4<f32>,' : '';
  const normalTangentInputs = key.tangentFrame32
    ? STANDARD_MATERIAL_WGSL_ASSETS[
        'material/standard/normal-tangent-inputs-key-tangent-frame32'
      ].replaceAll('__FX_TPL_0__', String(vcolorInput))
    : STANDARD_MATERIAL_WGSL_ASSETS['material/standard/normal-tangent-inputs-float'].replaceAll(
        '__FX_TPL_0__',
        String(vcolorInput),
      );
  let decodeFrame: string;
  if (key.tangentFrame32) {
    decodeFrame = STANDARD_MATERIAL_WGSL_ASSETS[
      'material/standard/normal-tangent-inputs-build-vertex-frame-decode-and'
    ].replaceAll('__FX_TPL_0__', String(key.hasVertexColor ? 'vcolor_in' : 'vec4<f32>(1.0)'));
  } else if (key.hasVertexColor) {
    decodeFrame =
      STANDARD_MATERIAL_WGSL_ASSETS[
        'material/standard/tangent-build-vertex-frame-decode-and-uv-init'
      ];
  } else {
    decodeFrame = STANDARD_MATERIAL_WGSL_ASSETS['material/standard/tangent-standard-material'];
  }
  const uvSlots = Array.from({ length: 7 }, (_, idx) =>
    (uvMask & (1 << (idx + 1))) !== 0 ? `uv${idx + 1}_in` : 'uv',
  );
  const uvInit = /* wgsl */ `
  var uv_arr = array<vec2<f32>, 8>(uv, ${uvSlots.join(', ')});`;
  return { normalTangentInputs, decodeFrame, uvInit };
}

function buildVertexSkinSnippets(key: StandardMaterialProgramKey): {
  readonly skinInputsWgsl: string;
  readonly skinMatrixWgsl: string;
} {
  if (!key.skinned) return { skinInputsWgsl: '', skinMatrixWgsl: '' };
  return {
    skinInputsWgsl: key.tangentFrame32 ? KERNEL_SKIN_INPUTS_U32 : KERNEL_SKIN_INPUTS,
    skinMatrixWgsl: key.tangentFrame32 ? KERNEL_SKIN_MATRIX_U32 : KERNEL_SKIN_MATRIX,
  };
}

function buildExtraUvPairWritesWgsl(uvPairs: number): string {
  const lines: string[] = [];
  if (uvPairs >= 2) lines.push('  out.uv_pair1 = vec4<f32>(uv_arr[2], uv_arr[3]);');
  if (uvPairs >= 3) lines.push('  out.uv_pair2 = vec4<f32>(uv_arr[4], uv_arr[5]);');
  if (uvPairs >= 4) lines.push('  out.uv_pair3 = vec4<f32>(uv_arr[6], uv_arr[7]);');
  return lines.length > 0 ? `\n${lines.join('\n')}` : '';
}

function buildWaveEVsOutAndVertexWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  vsEntry: string,
  forShadowCaster: boolean,
): string {
  const centroid =
    ((key.featureBits ?? 0) & 32) !== 0 ? ' @interpolate(perspective, centroid)' : '';
  const uvPairs = key.uvPairCount ?? 1;
  const fallbackMaxUv = uvPairs > 1 ? (uvPairs - 1) * 2 : 0;
  const maxUv = Math.max(0, Math.min(7, key.maxUvChannel ?? fallbackMaxUv));
  const uvMask = resolveKeyUvMask(key, maxUv);
  const extraUvInputs: string[] = [];
  for (let c = 1; c <= 7; c++) {
    if ((uvMask & (1 << c)) === 0) continue;
    extraUvInputs.push(
      STANDARD_MATERIAL_WGSL_ASSETS['material/standard/extra-uv-inputs']
        .replaceAll('__FX_TPL_0__', String(5 + c))
        .replaceAll('__FX_TPL_1__', String(c)),
    );
  }
  const { normalTangentInputs, decodeFrame, uvInit } = buildVertexFrameDecodeAndUvInitWgsl(
    key,
    uvMask,
  );
  const { skinInputsWgsl, skinMatrixWgsl } = buildVertexSkinSnippets(key);
  const frameTimeExpr = forShadowCaster ? 'u_view.light_dir_pad.w' : 'u_view.frame_time_viewport.x';
  const deformWgsl = buildVertexDisplacementBlockWgsl(key, plan, surface);
  const modelMatExpr = key.skinned ? 'skin_mat' : 'obj.world';
  const clipPosExpr = forShadowCaster
    ? 'project_shadow_clip(u_view.light_vp, u_view.caster_meta, u_view.light_dir_pad, wp, shadow_n)'
    : 'u_view.view_proj * wp';
  const shadowNormalExpr = key.tangentFrame32 ? '_tf.normal' : 'normal';
  const shadowNormalStmt = forShadowCaster
    ? `  let shadow_n = shadow_transform_normal(model_mat, ${shadowNormalExpr});`
    : '';
  const extraUvInputBlock = extraUvInputs.length > 0 ? `\n${extraUvInputs.join('\n')}` : '';

  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/extra-uv-input-block']
    .replaceAll('__FX_TPL_0__', String(buildVsOutAndUvUnpackWgsl(centroid, uvPairs)))
    .replaceAll('__FX_TPL_1__', String(vsEntry))
    .replaceAll('__FX_TPL_2__', String(normalTangentInputs))
    .replaceAll('__FX_TPL_3__', String(skinInputsWgsl))
    .replaceAll('__FX_TPL_4__', String(extraUvInputBlock))
    .replaceAll('__FX_TPL_5__', String(skinMatrixWgsl))
    .replaceAll('__FX_TPL_6__', String(frameTimeExpr))
    .replaceAll('__FX_TPL_7__', String(decodeFrame))
    .replaceAll('__FX_TPL_8__', String(uvInit))
    .replaceAll('__FX_TPL_9__', String(deformWgsl))
    .replaceAll('__FX_TPL_10__', String(modelMatExpr))
    .replaceAll('__FX_TPL_11__', String(shadowNormalStmt))
    .replaceAll('__FX_TPL_12__', String(clipPosExpr))
    .replaceAll('__FX_TPL_13__', String(buildExtraUvPairWritesWgsl(uvPairs)));
}

function buildFragmentGeometryHeaderWgsl(
  forShadowCaster: boolean,
  key: StandardMaterialProgramKey,
): string {
  const camExpr = forShadowCaster ? 'vec3<f32>(0.0, 0.0, 1.0)' : 'u_view.camera_pos_exposure.xyz';
  const mipBiasExpr = forShadowCaster ? '0.0' : 'bitcast<f32>(u_view.view_flags.z)';
  const frameTimeExpr = forShadowCaster ? 'u_view.light_dir_pad.w' : 'u_view.frame_time_viewport.x';
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/frame-time-expr']
    .replaceAll('__FX_TPL_0__', String(camExpr))
    .replaceAll('__FX_TPL_1__', String(mipBiasExpr))
    .replaceAll('__FX_TPL_2__', String(frameTimeExpr))
    .replaceAll(
      '__FX_TPL_3__',
      standardNormalBasis(
        key.flatShading,
        'raw_mat_flags',
        false,
        key.twoSidedNormalFlip === false,
      ),
    );
}

function buildForwardOutputFinalizerWgsl(
  unfoggedOpaque: boolean,
  key: StandardMaterialProgramKey,
): string {
  const opaqueFogExpr = unfoggedOpaque
    ? 'true'
    : `((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u) != 0u)`;
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/opaque-fog-expr']
    .replaceAll('__FX_TPL_0__', opaqueFogExpr)
    .replaceAll('__FX_TPL_1__', key.opaqueForwardOutput ? 'false' : '(mat_flags & 1u) != 0u');
}

function resolveForwardDfgExpressions(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
) {
  const S = StandardMaterialTextureSlot;
  const hasBrdfLut = plan.textureBindingBySlot.has(S.brdfLut);
  const brdfSmp = plan.samplerIdentBySlot.get(S.brdfLut) ?? 's_mat_0';
  const hasDirectDfg = plan.textureBindingBySlot.has(S.directDfgLut);
  const dfgSmp = plan.samplerIdentBySlot.get(S.directDfgLut) ?? 's_mat_0';
  const shareDfg = !key.mobileBrdf && !hasBrdfLut && !hasDirectDfg;
  const envDfgExpr = key.mobileBrdf
    ? 'mobile_env_dfg(roughness, ndotv)'
    : hasBrdfLut
      ? `environmentDfgLut(ndotv, roughness, t_brdf_lut, ${brdfSmp})`
      : shareDfg
        ? 'dfgFromTerms(shared_dfg)'
        : 'approximateDirectDfg(roughness, ndotv)';
  const directEnergyExpr = key.mobileBrdf
    ? '1.0'
    : hasDirectDfg
      ? `dot(sampleDirectDfg(roughness, ndotv, true, t_direct_dfg_lut, ${dfgSmp}), vec2<f32>(1.0))`
      : shareDfg
        ? 'shared_dfg.energy'
        : 'directDfgTerms(roughness, ndotv).energy';

  return { shareDfg, envDfgExpr, directEnergyExpr };
}

function buildForwardPreLoopHooks(key: StandardMaterialProgramKey): string[] {
  const m = key.shadingModel;
  const layers = key.layerBits;
  const phys = getPhysicalMaterialWgsl();
  const hooks: string[] = [];
  if ((layers & 16) !== 0 && phys.iridescence) {
    hooks.push(
      '  if (irid_strength > 0.0) { f0_dielectric_ibl = evaluateIridescenceIblF0(f0_dielectric, spec_f90, irid_strength, irid_ior, irid_thickness_nm, ndotv); f0_metallic_ibl = evaluateIridescenceIblF0(base, 1.0, irid_strength, irid_ior, irid_thickness_nm, ndotv); ms_comp = vec3<f32>(1.0) + mix(f0_dielectric_ibl, f0_metallic_ibl, metallic) * max(1.0 / max(_direct_ess, 1e-4) - 1.0, 0.0); }',
    );
  }
  if ((layers & 8) !== 0 && phys.anisotropy) {
    hooks.push(
      '  let aniso_lobe = prepareAnisotropicLobe(n, geom_n, in.world_t, abs(in.world_t.w) > 1e-4, dpos_dx, dpos_dy, dpdx(uv_arr[0]), dpdy(uv_arr[0]), v, roughness * roughness, aniso_dir, aniso_strength, u_mat.physical2.y);',
    );
  }
  if (m === 'hair' && phys.hair) {
    hooks.push(
      '  hairFiber = prepareHairFiber(hair_tangent_ws, in.world_t.xyz, uv_arr[0], in.world_pos, base, roughness, hair_backlit);',
    );
  }
  if (m === 'eye' && phys.eye) {
    hooks.push('  irisLighting = prepareIris(eye_iris, n, eye_caustic_depth);');
  }
  if (
    (m === 'subsurface' && phys.subsurface) ||
    (m === 'preintegrated-skin' && phys.preintegratedSkin)
  ) {
    hooks.push(
      `  setSubsurfaceMaterial(sss_color, sss_opacity, ao, ${m === 'preintegrated-skin' ? 'true' : 'false'});`,
    );
  }
  return hooks;
}

function buildForwardPbrShadeBodyWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  screenShadowPass: boolean,
  forwardExtras: boolean,
): string {
  const m = key.shadingModel;
  if (m === 'unlit' || m === 'matcap' || m === 'depth' || m === 'distance') {
    return '';
  }
  const { shareDfg, envDfgExpr, directEnergyExpr } = resolveForwardDfgExpressions(key, plan);
  const preLoopHooks = buildForwardPreLoopHooks(key);

  const lightLoopWgsl = screenShadowPass
    ? buildScreenShadowLightLoopWgsl(key, plan)
    : buildScene4BglLightLoopWgsl(key, plan);
  const indirectWgsl = buildForwardIndirectAndFinishWgsl(
    key,
    plan,
    surface,
    envDfgExpr,
    screenShadowPass,
    forwardExtras,
  );

  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/indirect']
    .replaceAll(
      '__FX_SHARED_DFG__',
      shareDfg ? '  let shared_dfg = directDfgTerms(roughness, ndotv);' : '',
    )
    .replaceAll(
      '__FX_DIELECTRIC__',
      usesUniformCoatDielectric(key)
        ? 'u_mat.extra[7].xyz'
        : 'min(vec3<f32>(ior_r * ior_r) * specular_color, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0)',
    )
    .replaceAll(
      '__FX_BASE_DIFF__',
      m === 'two-sided-foliage'
        ? 'base * (1.0 - transmission_factor)'
        : 'base * (1.0 - transmission_factor) * (1.0 - diff_trans_factor)',
    )
    .replaceAll('__FX_TPL_0__', directEnergyExpr)
    .replaceAll('__FX_TPL_1__', String(preLoopHooks.join('\n')))
    .replaceAll('__FX_TPL_2__', String(lightLoopWgsl))
    .replaceAll('__FX_TPL_3__', String(indirectWgsl));
}

function buildScene4BglLightLoopWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const perLight = buildPerLightDirectEvaluationWgsl(key, plan);
  const noSpec = key.shadingModel === 'lambert' || key.shadingModel === 'toon';
  const radiance =
    key.shadingModel === 'subsurface' && getPhysicalMaterialWgsl().subsurface
      ? `    if (light.direction_intensity.w > 0.0) {
      let l_mod = kernel_light_modulation(i, light, in.world_pos);
      if (any(l_mod > vec3<f32>(0.0))) {
        let _unshadowed_rad = light.color_outer_cos.rgb * light.direction_intensity.w * l_mod * solar_trans;
        if (atten > 0.0) {
          let radiance = _unshadowed_rad * atten;
${perLight}
        }
        if (sss_trans_vis > atten) {
          let _sss_nl = dot(n, l);
          let _sss_vl = dot(v, l);
          let _sss_delta = subsurfaceTransmission(_sss_nl, _sss_vl, sss_trans_vis) * sss_trans_vis
            - subsurfaceTransmission(_sss_nl, _sss_vl, 1.0) * atten;
          direct_diffuse = direct_diffuse + max(_sss_delta, vec3<f32>(0.0)) * _unshadowed_rad;
        }
      }
    }`
      : STANDARD_MATERIAL_WGSL_ASSETS['material/standard/forward-radiance'].replaceAll(
          '__FX_TPL_0__',
          perLight,
        );
  const directional = STANDARD_MATERIAL_WGSL_ASSETS['material/standard/forward-directional']
    .replaceAll('__FX_TPL_1__', String(key.shadingModel === 'hair' ? 'dot(n, l) > 0.0' : 'true'))
    .replaceAll(
      '__FX_TPL_2__',
      String(
        (key.layerBits & 64) !== 0 || key.shadingModel === 'two-sided-foliage'
          ? 'select(geom_n, -geom_n, diff_trans_factor > 0.0 && dot(geom_n, l) < 0.0)'
          : 'geom_n',
      ),
    )
    .replaceAll('__FX_TPL_3__', String(KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE))
    .replaceAll('__FX_TPL_4__', radiance)
    .replaceAll(
      '__FX_TPL_5__',
      String(
        key.shadingModel === 'shadow-catcher'
          ? '\n          min_shadow_vis = min(min_shadow_vis, _d_sh_vis);'
          : '',
      ),
    )
    .replaceAll(
      '__FX_TPL_6__',
      String(
        key.shadingModel === 'subsurface'
          ? '\n          sss_trans_vis = mix(1.0, eval_dir_subsurface_transmission(in.world_pos, cam_dist, sss_opacity, is_primary, d_slot), d_sh.x);'
          : '',
      ),
    );
  const local = STANDARD_MATERIAL_WGSL_ASSETS['material/standard/forward-local']
    .replaceAll(
      '__FX_TPL_0__',
      String(
        noSpec
          ? ''
          : `
      let r_tot = eval_rect_area_ltc_standard(n, v, in.world_pos, base_diff, f0, spec_f90, roughness, metallic, light.position_range.xyz, half_w, half_h, lcol, two_sided);
      direct_specular = direct_specular + max(r_tot - r_diff, vec3<f32>(0.0));`,
      ),
    )
    .replaceAll('__FX_TPL_4__', radiance)
    .replaceAll(
      '__FX_TPL_6__',
      String(
        key.shadingModel === 'shadow-catcher'
          ? '\n            min_shadow_vis = min(min_shadow_vis, _p_sh_vis);'
          : '',
      ),
    )
    .replaceAll(
      '__FX_TPL_7__',
      String(
        key.shadingModel === 'shadow-catcher'
          ? '\n              min_shadow_vis = min(min_shadow_vis, _sp_sh_vis);'
          : '',
      ),
    );
  return `
  let recv_shadow = in.obj_meta.x != 0u;
  let shadow_idx = u_view.light_meta.z;
  let is_transparent_mat = (mat_flags & 1u) != 0u;
  var contact_applied = false;
${kernelForwardLightTraversal(directional, local, true)}`;
}

function buildScreenShadowLightLoopWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const perLight = buildPerLightDirectEvaluationWgsl(key, plan);
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/per-light']
    .replaceAll('__FX_TPL_0__', String(key.shadingModel === 'hair' ? 'dot(n, l) > 0.0 && ' : ''))
    .replaceAll('__FX_TPL_1__', String(perLight))
    .replaceAll(
      '__FX_TPL_2__',
      String(
        key.shadingModel === 'shadow-catcher'
          ? '\n        min_shadow_vis = min(min_shadow_vis, screen_vis.r);'
          : '',
      ),
    )
    .replaceAll(
      '__FX_TPL_3__',
      String(
        key.shadingModel === 'shadow-catcher'
          ? '\n          min_shadow_vis = min(min_shadow_vis, p_vis);'
          : '',
      ),
    );
}

function buildForwardEnvAndSsrLookupWgsl(
  screenShadowPass: boolean,
  forwardExtras: boolean,
  isOpaqueForward = false,
): { readonly ssaoSsrBlock: string; readonly envLookupWgsl: string } {
  const ssaoSsrBlock =
    !screenShadowPass && forwardExtras
      ? isOpaqueForward
        ? `
  if (!/*__FX_SIMPLE_VIEW__*/false) {
    if (u_view.ssr_proj_meta.w > 0.5) {
      let _ao_dims = vec2<i32>(textureDimensions(t_ssao_mask, 0));
      let _ao_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _ao_dims - vec2<i32>(1));
      ao = min(ao, textureLoad(t_ssao_mask, _ao_px, 0).r);
    }
  }
  let _lumen_tr_gi = vec4<f32>(0.0);
  var ssr_hit = vec4<f32>(0.0);
  let _ssr_rough = mix(roughness, clearcoat_rough, clearcoat_factor);
  let _ssr_n_raw = mix(n, clearcoat_n, clearcoat_factor);
  let _ssr_n = select(clearcoat_n, normalize(_ssr_n_raw), dot(_ssr_n_raw, _ssr_n_raw) > 1e-6);
  if (${forwardSsrGuard(true)}u_view.ssr_params.x > 0.5 && _ssr_rough < u_view.ssr_params.w) {
    let _raw_ssr = kernel_trace_inline_ssr(in.world_pos, _ssr_n, normalize(reflect(-v, _ssr_n)), _ssr_rough, u_view.view_proj, u_view.ssr_prev_view_proj, u_view.ssr_params, u_view.ssr_proj_meta);
    ssr_hit = vec4<f32>(_raw_ssr.rgb / select(1.0, u_view.camera_pos_exposure.w, u_view.camera_pos_exposure.w > 0.0), _raw_ssr.a);
  }`
        : STANDARD_MATERIAL_WGSL_ASSETS['material/standard/ssao-ssr-block'].replaceAll(
            '__FX_ALLOW_SSR__',
            forwardSsrGuard(true),
          )
      : '  let _lumen_tr_gi = vec4<f32>(0.0);\n  let ssr_hit = vec4<f32>(0.0);';
  if (screenShadowPass) {
    return {
      ssaoSsrBlock,
      envLookupWgsl: STANDARD_MATERIAL_WGSL_ASSETS['material/standard/env-lookup-clearcoat'],
    };
  }
  return {
    ssaoSsrBlock,
    envLookupWgsl: STANDARD_MATERIAL_WGSL_ASSETS['material/standard/env-lookup-planar-refl'],
  };
}

function buildForwardFoliageIndirectWgsl(hasFoliage: boolean, screenShadowPass: boolean): string {
  if (!hasFoliage) return '';
  if (!screenShadowPass) {
    return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/build-forward-indirect-and-finish'];
  }
  return /* wgsl */ `
  if (diff_trans_factor > 0.0) {
    var _back_irr = mix(u_view.ground_color_bias.rgb, sky_col, dot(-n, hemi_up) * 0.5 + 0.5) * sky_i;
    if (u_view.env_meta.x > 0.0) {
      let _back_ibl_s = u_view.env_meta.x * u_mat.normal_extra.z;
      if (u_view.env_sky_sh[6].w > 0.5) {
        _back_irr = forward_sky_irradiance(-n, u_view.env_sky_sh) * _back_ibl_s;
      } else {
        _back_irr = samplePmrem(prefilterMap, s_env_cube, vec3<f32>(-n.x, n.y, -n.z), 1.0) * _back_ibl_s;
      }
    }
    indirect_diffuse = indirect_diffuse + (diff_trans_color * diff_trans_factor * (1.0 - metallic)) * _back_irr * ao;
  }`;
}

function resolveActiveIndirectLobes(key: StandardMaterialProgramKey) {
  const m = key.shadingModel;
  const layers = key.layerBits;
  const phys = getPhysicalMaterialWgsl();
  const wantsCloth = (layers & 4) !== 0 || m === 'cloth';
  return {
    hasAniso: (layers & 8) !== 0 && Boolean(phys.anisotropy),
    hasClearcoat: (layers & 1) !== 0 && Boolean(phys.clearcoat),
    hasCloth: wantsCloth && Boolean(phys.cloth),
    hasSheen: !wantsCloth && (layers & 2) !== 0 && Boolean(phys.sheen),
    hasTransmission: (layers & 32) !== 0,
    hasFoliage: (layers & 64) !== 0 || m === 'two-sided-foliage',
  };
}

function buildForwardIndirectAndFinishWgsl(
  key: StandardMaterialProgramKey,
  _plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  envDfgExpr: string,
  screenShadowPass: boolean,
  forwardExtras: boolean,
): string {
  const m = key.shadingModel;
  if (m === 'shadow-catcher') {
    return '  return finalize_forward_output(base, saturate((1.0 - min_shadow_vis) * alpha), in.world_pos, in.pos.xy, mat_flags, true);';
  }
  const { hasAniso, hasClearcoat, hasCloth, hasSheen, hasTransmission, hasFoliage } =
    resolveActiveIndirectLobes(key);
  const noEnvSpec = m === 'lambert' || m === 'toon' || m === 'phong';

  const isOpaqueForward = key.alphaMode !== 'blend' && m !== 'thin-translucent';
  const { ssaoSsrBlock, envLookupWgsl } = buildForwardEnvAndSsrLookupWgsl(
    screenShadowPass,
    forwardExtras,
    isOpaqueForward,
  );

  const finishHookWgsl = surface.hasFinishSurface
    ? surface.finishReturnsVec4
      ? STANDARD_MATERIAL_WGSL_ASSETS['material/standard/finish-hook']
      : /* wgsl */ `
  lit_sum = finish_surface(_surf_in, _surf_data, SurfaceLighting(lit_sum, direct_diffuse, direct_specular, indirect_diffuse, indirect_specular, emissive_out));`
    : '';

  const tailModelWgsl =
    m === 'thin-translucent'
      ? buildThinTranslucentTailWgsl(key)
      : /* wgsl */ `
  let lit_hdr = lit_sum * u_view.camera_pos_exposure.w;
  return finalize_forward_output(lit_hdr, alpha, in.world_pos, in.pos.xy, mat_flags, false);`;

  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/lit-hdr']
    .replaceAll('__FX_TPL_0__', String(ssaoSsrBlock))
    .replaceAll(
      '__FX_TPL_1__',
      String(hasAniso ? 'anisotropicReflectionNormal(n, v, roughness, aniso_lobe)' : 'n'),
    )
    .replaceAll(
      '__FX_TPL_2__',
      String(
        envLookupWgsl.replaceAll(
          '__FX_SSR_BASE_ATTEN__',
          hasAniso ? ' * (1.0 - saturate(abs(aniso_strength)))' : '',
        ),
      ),
    )
    .replaceAll('__FX_TPL_3__', String(envDfgExpr))
    .replaceAll(
      '__FX_TPL_4__',
      String(
        noEnvSpec
          ? 'vec3<f32>(0.0)'
          : 'select(env_rad * _single * _spec_ao + _spec_irr * _multi * ao, vec3<f32>(0.0), (u_view.view_flags.x & 256u) != 0u && u_view.env_meta.x <= 0.0)',
      ),
    )
    .replaceAll('__FX_TPL_5__', buildForwardFoliageIndirectWgsl(hasFoliage, screenShadowPass))
    .replaceAll(
      '__FX_TPL_6__',
      String(
        hasCloth
          ? '\n  if (cloth_weight > 0.0) { ambient = evaluateSheenLayer(indirect_diffuse, indirect_specular, SheenLayer(sheen_tint, sheen_rough, cloth_weight), ndotv, env_irr * ao); }'
          : hasSheen
            ? '\n  if (sheen_weight > 0.0) { ambient = evaluateSheenLayer(indirect_diffuse, indirect_specular, SheenLayer(sheen_tint * sheen_weight, sheen_rough), ndotv, env_irr * ao); }'
            : '',
      ),
    )
    .replaceAll(
      '__FX_TPL_7__',
      String(hasClearcoat ? STANDARD_MATERIAL_WGSL_ASSETS['material/standard/clearcoat'] : ''),
    )
    .replaceAll(
      '__FX_TPL_8__',
      buildForwardTransmissionWgsl(!screenShadowPass && hasTransmission, hasClearcoat),
    )
    .replaceAll('__FX_TPL_9__', String(finishHookWgsl))
    .replaceAll('__FX_TPL_10__', String(tailModelWgsl))
    .replaceAll('__FX_TPL_11__', buildForwardIndirectDiffuseAlbedoExpr(m));
}

function buildForwardTransmissionWgsl(enabled: boolean, hasClearcoat: boolean): string {
  if (!enabled || !getPhysicalMaterialWgsl().transmission) return '';
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/transmission'].replaceAll(
    '__FX_CC_ATTEN__',
    hasClearcoat ? ' * _cc_base_atten' : '',
  );
}

function buildForwardIndirectDiffuseAlbedoExpr(
  m: StandardMaterialProgramKey['shadingModel'],
): string {
  return m === 'subsurface'
    ? '(base_diff + (vec3<f32>(1.0) - base_diff) * subsurfaceMaterial.color * (0.5 * (1.0 - subsurfaceMaterial.opacity)) * (1.0 - metallic))'
    : 'base_diff';
}

function buildThinTranslucentTailWgsl(key: StandardMaterialProgramKey): string {
  const isFilter = ((key.featureBits ?? 0) & 64) !== 0;
  if (isFilter) {
    return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/is-filter-transmission'];
  }
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/is-filter-world-pos'];
}

function buildForwardPassWgsl(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  vsEntry: string,
  fsEntry: string,
): SceneShaderSource {
  const pointShadow = input.pointShadow !== false;
  const ltcManual = input.ltcManualBilinear === true;
  const forwardExtras = input.forwardExtras !== false;
  const unfoggedOpaque = input.unfoggedOpaque === true;

  const shade = buildForwardPbrShadeBodyWgsl(key, plan, surface, false, forwardExtras);
  const rawPbrLib = kernelPbrLighting('textureSampleCompareLevel', {
    passShadowFilter: shade.length > 0,
    typedShadowArrays: true,
    pointShadow,
    ltcManualBilinear: ltcManual,
    ltcSamplerIdent: 's_env_cube',
  }).replaceAll(/\bf_schlick\(/g, 'kernel_f_schlick(');

  const skinBinding = key.skinned
    ? '\n@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;'
    : '';
  const pointBinding = pointShadow
    ? '\n@group(2) @binding(23) var t_shadow_point: texture_depth_cube_array;'
    : '';
  const extrasBindings = forwardExtras
    ? CORE_WGSL_ASSETS['core/passes/forward-extras-bindings']
    : '';
  const probesWgsl = forwardExtras
    ? KERNEL_REFLECTION_PROBE_ARRAY_WGSL
    : KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL;
  const isOpaqueForward = key.alphaMode !== 'blend' && key.shadingModel !== 'thin-translucent';
  const hasTransmission = (key.layerBits & 32) !== 0;
  const hasFoliage = (key.layerBits & 64) !== 0 || key.shadingModel === 'two-sided-foliage';
  const lumenTrLib = !forwardExtras
    ? KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL
    : isOpaqueForward
      ? hasFoliage
        ? KERNEL_LUMEN_TRANSLUCENCY_GI_ONLY_WGSL
        : ''
      : KERNEL_LUMEN_TRANSLUCENCY_GI_WGSL;
  const ssrHelper = forwardExtras
    ? `${kernelWgslInlineSsrHelper('s_env_cube')}\n${lumenTrLib}\n${KERNEL_VOLUMETRIC_FOG_3D_WGSL}`
    : `${KERNEL_LUMEN_TRANSLUCENCY_GI_DISABLED_WGSL}\n${KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL}`;

  const body = STANDARD_MATERIAL_WGSL_ASSETS['material/standard/ssr-helper']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_2__', String(KERNEL_PLANAR_REFLECTION_STRUCT_WGSL))
    .replaceAll('__FX_TPL_3__', String(buildGroup1DeclarationsWgsl(plan)))
    .replaceAll('__FX_TPL_4__', String(skinBinding))
    .replaceAll('__FX_TPL_5__', String(extrasBindings))
    .replaceAll('__FX_TPL_6__', String(pointBinding))
    .replaceAll('__FX_TPL_7__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_8__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_9__', String(rawPbrLib))
    .replaceAll(
      '__FX_TPL_10__',
      shade.length > 0 ? FORWARD_CAPTURE_FUNCS_WGSL : KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
    )
    .replaceAll('__FX_TPL_11__', String(KERNEL_CLUSTER_LOOKUP_WGSL))
    .replaceAll('__FX_TPL_12__', String(probesWgsl))
    .replaceAll(
      '__FX_TPL_13__',
      hasTransmission ? String(getPhysicalMaterialWgsl().transmission ?? '') : '',
    )
    .replaceAll('__FX_TPL_14__', String(ssrHelper))
    .replaceAll('__FX_TPL_15__', String(kernelWgslApplyFog('u_view', 'apply_view_fog', true)))
    .replaceAll(
      '__FX_TPL_16__',
      String(kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial')),
    )
    .replaceAll('__FX_TPL_17__', String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE))
    .replaceAll('__FX_TPL_18__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_19__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_20__', String(CLEAN_SPECULAR_AA_WGSL))
    .replaceAll('__FX_TPL_21__', String(LOD_COVERAGE_WGSL))
    .replaceAll('__FX_TPL_22__', String(KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES))
    .replaceAll(
      '__FX_TPL_23__',
      String(composeAuthoritativeChunkLibraryWgsl(key, surface, 'forward')),
    )
    .replaceAll('__FX_TPL_24__', String(buildTier1UvAndSamplingHelpersWgsl(key, plan)))
    .replaceAll('__FX_TPL_25__', String(buildForwardOutputFinalizerWgsl(unfoggedOpaque, key)))
    .replaceAll(
      '__FX_TPL_26__',
      String(buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false)),
    )
    .replaceAll('__FX_TPL_27__', String(fsEntry))
    .replaceAll('__FX_TPL_28__', String(buildFragmentGeometryHeaderWgsl(false, key)))
    .replaceAll(
      '__FX_TPL_29__',
      String(buildFragmentMaterialSamplingWgsl(input, key, plan, surface)),
    )
    .replaceAll('__FX_TPL_30__', String(buildClippingAndAlphaDiscardWgsl(key, false)))
    .replaceAll('__FX_TPL_31__', String(buildNonPbrEarlyReturnWgsl(key, plan)))
    .replaceAll('__FX_TPL_32__', shade);
  return shade.length > 0 ? { forwardBody: key.mobileBrdf ? mobileForwardBrdf(body) : body } : body;
}

function buildForwardScreenShadowPassWgsl(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  vsEntry: string,
  fsEntry: string,
): string {
  const skinBinding = key.skinned
    ? '\n@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;'
    : '';
  const unfoggedOpaque = input.unfoggedOpaque === true;
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/unfogged-opaque']
    .replaceAll(
      '__FX_CHANNELS_MATCH__',
      PBR_SHARED_WGSL_ASSETS['pbr/shared/lighting-channels-match'],
    )
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_2__', String(buildGroup1DeclarationsWgsl(plan)))
    .replaceAll('__FX_TPL_3__', String(skinBinding))
    .replaceAll('__FX_TPL_4__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_5__', String(KERNEL_WGSL_IBL_ENERGY_COMP))
    .replaceAll('__FX_TPL_6__', String(PMREM_ARRAY_SAMPLING_WGSL))
    .replaceAll('__FX_TPL_7__', String(kernelWgslApplyFog('u_view', 'apply_view_fog', true)))
    .replaceAll(
      '__FX_TPL_8__',
      `${kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial')}\n${KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL}`,
    )
    .replaceAll('__FX_TPL_9__', String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE))
    .replaceAll('__FX_TPL_10__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_11__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_12__', String(CLEAN_SPECULAR_AA_WGSL))
    .replaceAll('__FX_TPL_13__', String(LOD_COVERAGE_WGSL))
    .replaceAll('__FX_TPL_14__', String(composeAuthoritativeChunkLibraryWgsl(key, surface, 'fss')))
    .replaceAll('__FX_TPL_15__', String(buildTier1UvAndSamplingHelpersWgsl(key, plan)))
    .replaceAll('__FX_TPL_16__', String(buildForwardOutputFinalizerWgsl(unfoggedOpaque, key)))
    .replaceAll(
      '__FX_TPL_17__',
      String(buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false)),
    )
    .replaceAll('__FX_TPL_18__', String(fsEntry))
    .replaceAll('__FX_TPL_19__', String(buildFragmentGeometryHeaderWgsl(false, key)))
    .replaceAll(
      '__FX_TPL_20__',
      String(buildFragmentMaterialSamplingWgsl(input, key, plan, surface)),
    )
    .replaceAll('__FX_TPL_21__', String(buildClippingAndAlphaDiscardWgsl(key, false)))
    .replaceAll('__FX_TPL_22__', String(buildNonPbrEarlyReturnWgsl(key, plan)))
    .replaceAll(
      '__FX_TPL_23__',
      String(buildForwardPbrShadeBodyWgsl(key, plan, surface, true, false)),
    );
}

function buildDeferredGbufferPassWgsl(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  vsEntry: string,
  fsEntry: string,
  compact: boolean,
): string {
  const skinBinding = key.skinned
    ? '\n@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;'
    : '';
  const { structWgsl, packWgsl } = buildGbufferPackOutputsWgsl(
    key,
    plan,
    compact,
    input.compactChannels === true,
    input.withTemporal === true,
  );
  const tier1 = plan.tierIndex === 1;
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/tier1']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_2__', String(buildGroup1DeclarationsWgsl(plan)))
    .replaceAll('__FX_TPL_3__', String(skinBinding))
    .replaceAll('__FX_TPL_4__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_5__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_6__', String(kernelWgslApplyFog('u_view', 'apply_view_fog', true)))
    .replaceAll('__FX_TPL_7__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_8__', String(CLEAN_SPECULAR_AA_WGSL))
    .replaceAll('__FX_TPL_9__', String(LOD_COVERAGE_WGSL))
    .replaceAll('__FX_TPL_10__', String(CLEAN_STANDARD_GBUFFER_WGSL))
    .replaceAll(
      '__FX_TPL_11__',
      String(composeAuthoritativeChunkLibraryWgsl(key, surface, 'gbuffer')),
    )
    .replaceAll(
      '__FX_TPL_12__',
      String((key.layerBits & 16) !== 0 ? (getPhysicalMaterialWgsl().iridescence ?? '') : ''),
    )
    .replaceAll('__FX_TPL_13__', String(buildTier1UvAndSamplingHelpersWgsl(key, plan)))
    .replaceAll(
      '__FX_TPL_14__',
      String(buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false)),
    )
    .replaceAll('__FX_TPL_15__', String(structWgsl))
    .replaceAll('__FX_TPL_16__', String(fsEntry))
    .replaceAll('__FX_TPL_17__', String(buildFragmentGeometryHeaderWgsl(false, key)))
    .replaceAll(
      '__FX_TPL_18__',
      String(buildFragmentMaterialSamplingWgsl(input, key, plan, surface)),
    )
    .replaceAll('__FX_TPL_19__', String(buildClippingAndAlphaDiscardWgsl(key, false)))
    .replaceAll('__FX_TPL_20__', String(KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG))
    .replaceAll(
      '__FX_TPL_21__',
      String(
        (key.layerBits & 16) !== 0 && getPhysicalMaterialWgsl().iridescence
          ? '\n  if (irid_strength > 0.0) { let _ir_to_cam = u_view.camera_pos_exposure.xyz - in.world_pos; let _ir_v = _ir_to_cam / max(length(_ir_to_cam), 1e-5); let _ir_ndotv = max(dot(n, _ir_v), 0.001); f0_dielectric = evaluateIridescenceIblF0(f0_dielectric, saturate(specular_intensity), irid_strength, irid_ior, irid_thickness_nm, _ir_ndotv); }'
          : '',
      ),
    )
    .replaceAll('__FX_TPL_22__', String(tier1 ? 'true' : 'false'))
    .replaceAll('__FX_TPL_23__', String(packWgsl));
}

function buildDepthOrVelocityPassWgsl(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  vsEntry: string,
  fsEntry: string,
  withVelocityOutput: boolean,
): string {
  const skinBinding = key.skinned
    ? '\n@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;'
    : '';
  const retSig = withVelocityOutput ? ' -> @location(0) vec4<f32>' : '';
  const retBody = withVelocityOutput
    ? STANDARD_MATERIAL_WGSL_ASSETS['material/standard/world-pos']
    : '';
  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/fx-tpl-11']
    .replaceAll('__FX_TPL_0__', String(KERNEL_STANDARD_VIEW_UNIFORM))
    .replaceAll('__FX_TPL_1__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_2__', String(buildGroup1DeclarationsWgsl(plan)))
    .replaceAll('__FX_TPL_3__', String(skinBinding))
    .replaceAll('__FX_TPL_4__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_5__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_6__', String(CLEAN_SPECULAR_AA_WGSL))
    .replaceAll('__FX_TPL_7__', String(LOD_COVERAGE_WGSL))
    .replaceAll('__FX_TPL_8__', String(composeAuthoritativeChunkLibraryWgsl(key, surface, 'depth')))
    .replaceAll('__FX_TPL_9__', String(buildTier1UvAndSamplingHelpersWgsl(key, plan)))
    .replaceAll(
      '__FX_TPL_10__',
      String(buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false)),
    )
    .replaceAll('__FX_TPL_11__', String(fsEntry))
    .replaceAll('__FX_TPL_12__', String(retSig))
    .replaceAll('__FX_TPL_13__', String(buildFragmentGeometryHeaderWgsl(false, key)))
    .replaceAll(
      '__FX_TPL_14__',
      String(buildFragmentMaterialSamplingWgsl(input, key, plan, surface)),
    )
    .replaceAll('__FX_TPL_15__', String(buildClippingAndAlphaDiscardWgsl(key, false)))
    .replaceAll('__FX_TPL_16__', String(retBody));
}

function buildShadowCasterPassWgsl(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  vsEntry: string,
  fsEntry: string,
): string {
  const skinBinding = key.skinned
    ? '\n@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;'
    : '';
  const viewClipFn = key.localClipPlaneCount > 0 ? 'applyViewClipping' : 'applySceneClipping';
  const shadowClip = STANDARD_MATERIAL_WGSL_ASSETS['material/standard/shadow-clip'].replaceAll(
    '__FX_TPL_0__',
    String(viewClipFn),
  );
  const shadowClipAndAlpha =
    input.shadowAlphaMode === 'opaque'
      ? shadowClip
      : input.shadowAlphaMode === 'texture'
        ? `${shadowClip}\n  let _sh_tex_alpha = saturate(tex_albedo.a * split_alpha);\n  if (alpha_cutoff > 0.0 && _sh_tex_alpha <= alpha_cutoff) { discard; }`
        : STANDARD_MATERIAL_WGSL_ASSETS['material/standard/shadow-clip-and-alpha']
            .replaceAll('__FX_TPL_0__', String(viewClipFn))
            .replaceAll(
              '__FX_TPL_1__',
              String(key.alphaMode === 'mask' ? 'true' : '(mat_flags & 2u) != 0u'),
            )
            .replaceAll(
              '__FX_TPL_2__',
              String(key.alphaMode === 'hash' ? 'true' : '(mat_flags & 256u) != 0u'),
            );

  return STANDARD_MATERIAL_WGSL_ASSETS['material/standard/fx-tpl-10']
    .replaceAll('__FX_TPL_0__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_1__', String(buildGroup1DeclarationsWgsl(plan)))
    .replaceAll('__FX_TPL_2__', String(skinBinding))
    .replaceAll('__FX_TPL_3__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_4__', String(KERNEL_SHADOW_CASTER_PROJECT))
    .replaceAll('__FX_TPL_5__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_6__', String(CLEAN_SPECULAR_AA_WGSL))
    .replaceAll('__FX_TPL_7__', String(composeAuthoritativeChunkLibraryWgsl(key, surface, 'depth')))
    .replaceAll('__FX_TPL_8__', String(buildTier1UvAndSamplingHelpersWgsl(key, plan)))
    .replaceAll(
      '__FX_TPL_9__',
      String(buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, true)),
    )
    .replaceAll('__FX_TPL_10__', String(fsEntry))
    .replaceAll('__FX_TPL_11__', String(buildFragmentGeometryHeaderWgsl(true, key)))
    .replaceAll(
      '__FX_TPL_12__',
      String(buildFragmentMaterialSamplingWgsl(input, key, plan, surface)),
    )
    .replaceAll('__FX_TPL_13__', String(shadowClipAndAlpha));
}

export function synthesizeStandardMaterialPass(
  pass: StandardMaterialShaderPass,
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  vertexEntryPoint: string,
  fragmentEntryPoint: string,
): SceneShaderSource {
  switch (pass) {
    case 'forward':
      return buildForwardPassWgsl(input, key, plan, surface, vertexEntryPoint, fragmentEntryPoint);
    case 'forward-screen-shadow':
      return buildForwardScreenShadowPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
      );
    case 'deferred-gbuffer-full':
      return buildDeferredGbufferPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
        false,
      );
    case 'deferred-gbuffer-compact':
      return buildDeferredGbufferPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
        true,
      );
    case 'depth-prepass':
      return buildDepthOrVelocityPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
        false,
      );
    case 'velocity':
      return buildDepthOrVelocityPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
        true,
      );
    case 'shadow-caster':
      return buildShadowCasterPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
      );
  }
}

/** Standalone WGSL does not require a pipeline specialization constant. */
export function synthesizeStandardMaterialPassWgsl(
  ...args: Parameters<typeof synthesizeStandardMaterialPass>
): string {
  return linkForwardPass(synthesizeStandardMaterialPass(...args), false).code;
}
