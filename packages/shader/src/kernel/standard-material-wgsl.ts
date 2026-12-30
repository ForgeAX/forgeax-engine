import { composeWgslModules, preprocessWgsl } from '../wgsl-slice-helpers.js';
import {
  FORWARD_PASS_ALLOWS_SSR_WGSL,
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
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_DISABLED_WGSL,
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_ONLY_WGSL,
  KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL,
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

const KERNEL_SKIN_MATRIX_U32 = preprocessWgsl(
  STANDARD_MATERIAL_WGSL_ASSETS['material/standard/skin-matrix-u32'],
  {
    macros: {
      STD_SKIN_DUAL_QUAT_STMT: skinDualQuaternionWgsl(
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
    },
  },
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
  return preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/unpack-vs-uvs'], {
    defines: {
      STD_UV_PAIRS_GE_2: uvPairs >= 2,
      STD_UV_PAIRS_GE_3: uvPairs >= 3,
      STD_UV_PAIRS_GE_4: uvPairs >= 4,
    },
    macros: {
      STD_CENTROID_ATTR: centroid,
    },
  });
}

function resolveKeyUvMask(key: StandardMaterialProgramKey, maxUv: number): number {
  return key.uvChannelMask ?? (maxUv >= 1 ? (1 << (maxUv + 1)) - 2 : 0);
}

function buildVertexFrameDecodeAndUvInitWgsl(
  key: StandardMaterialProgramKey,
  uvMask: number,
): { readonly normalTangentInputs: string; readonly decodeFrame: string; readonly uvInit: string } {
  const vcolorDefines = { STD_HAS_VERTEX_COLOR: key.hasVertexColor };
  const normalTangentInputs = preprocessWgsl(
    key.tangentFrame32
      ? STANDARD_MATERIAL_WGSL_ASSETS['material/standard/normal-tangent-inputs-key-tangent-frame32']
      : STANDARD_MATERIAL_WGSL_ASSETS['material/standard/normal-tangent-inputs-float'],
    { defines: vcolorDefines },
  );
  let decodeFrame: string;
  if (key.tangentFrame32) {
    decodeFrame = preprocessWgsl(
      STANDARD_MATERIAL_WGSL_ASSETS[
        'material/standard/normal-tangent-inputs-build-vertex-frame-decode-and'
      ],
      { defines: vcolorDefines },
    );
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

function buildWaveEVsOutAndVertexWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  vsEntry: string,
  forShadowCaster: boolean,
): string {
  const centroid = ((key.featureBits ?? 0) & 32) !== 0 ? '@interpolate(perspective, centroid)' : '';
  const uvPairs = key.uvPairCount ?? 1;
  const fallbackMaxUv = uvPairs > 1 ? (uvPairs - 1) * 2 : 0;
  const maxUv = Math.max(0, Math.min(7, key.maxUvChannel ?? fallbackMaxUv));
  const uvMask = resolveKeyUvMask(key, maxUv);
  const extraUvInputs: string[] = [];
  for (let c = 1; c <= 7; c++) {
    if ((uvMask & (1 << c)) === 0) continue;
    extraUvInputs.push(
      preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/extra-uv-inputs'], {
        macros: { STD_EXTRA_UV_LOC: 5 + c, STD_EXTRA_UV_IDENT: `uv${c}_in` },
      }),
    );
  }
  const { normalTangentInputs, decodeFrame, uvInit } = buildVertexFrameDecodeAndUvInitWgsl(
    key,
    uvMask,
  );
  const { skinInputsWgsl, skinMatrixWgsl } = buildVertexSkinSnippets(key);
  const deformWgsl = buildVertexDisplacementBlockWgsl(key, plan, surface);
  const vertexFnWgsl = preprocessWgsl(
    STANDARD_MATERIAL_WGSL_ASSETS['material/standard/extra-uv-input-block'],
    {
      defines: {
        STD_FOR_SHADOW_CASTER: forShadowCaster,
        STD_SKINNED: key.skinned,
        STD_TANGENT_FRAME32: key.tangentFrame32,
        STD_UV_PAIRS_GE_2: uvPairs >= 2,
        STD_UV_PAIRS_GE_3: uvPairs >= 3,
        STD_UV_PAIRS_GE_4: uvPairs >= 4,
      },
      macros: {
        STD_VS_ENTRY: vsEntry,
        STD_VS_NORMAL_TANGENT_INPUTS: normalTangentInputs,
        STD_VS_SKIN_INPUTS: skinInputsWgsl,
        STD_VS_EXTRA_UV_INPUTS: extraUvInputs.join('\n'),
        STD_VS_SKIN_MATRIX_STMT: skinMatrixWgsl,
        STD_VS_DECODE_FRAME_STMT: decodeFrame,
        STD_VS_UV_INIT_STMT: uvInit,
        STD_VS_DEFORM_STMT: deformWgsl,
      },
    },
  );
  return composeWgslModules([buildVsOutAndUvUnpackWgsl(centroid, uvPairs), vertexFnWgsl]);
}

function buildFragmentGeometryHeaderWgsl(
  forShadowCaster: boolean,
  key: StandardMaterialProgramKey,
): string {
  return preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/frame-time-expr'], {
    defines: { STD_FOR_SHADOW_CASTER: forShadowCaster },
    macros: {
      STD_NORMAL_BASIS_STMT: standardNormalBasis(
        key.flatShading,
        'raw_mat_flags',
        false,
        key.twoSidedNormalFlip === false,
      ),
    },
  });
}

function buildForwardOutputFinalizerWgsl(
  unfoggedOpaque: boolean,
  key: StandardMaterialProgramKey,
): string {
  return preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/opaque-fog-expr'], {
    defines: {
      STD_UNFOGGED_OPAQUE: unfoggedOpaque,
      STD_OPAQUE_FORWARD_OUTPUT: key.opaqueForwardOutput === true,
    },
  });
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

  const indirectHead = preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/indirect'], {
    defines: {
      STD_SHARE_DFG: shareDfg,
      STD_UNIFORM_COAT_DIELECTRIC: usesUniformCoatDielectric(key),
      STD_TWO_SIDED_FOLIAGE: m === 'two-sided-foliage',
    },
    macros: { STD_DIRECT_ENERGY_EXPR: directEnergyExpr },
  });
  return composeWgslModules([indirectHead, preLoopHooks.join('\n'), lightLoopWgsl, indirectWgsl]);
}

function buildScene4BglLightLoopWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const perLight = buildPerLightDirectEvaluationWgsl(key, plan);
  const noSpec = key.shadingModel === 'lambert' || key.shadingModel === 'toon';
  const radiance = preprocessWgsl(
    STANDARD_MATERIAL_WGSL_ASSETS['material/standard/forward-radiance'],
    {
      defines: {
        STD_HAS_SUBSURFACE_RADIANCE:
          key.shadingModel === 'subsurface' && Boolean(getPhysicalMaterialWgsl().subsurface),
      },
      macros: { STD_PER_LIGHT_DIRECT_STMT: perLight },
    },
  );
  const directional = preprocessWgsl(
    STANDARD_MATERIAL_WGSL_ASSETS['material/standard/forward-directional'],
    {
      defines: {
        STD_HAIR_MODEL: key.shadingModel === 'hair',
        STD_FOLIAGE_SHADOW_NORMAL:
          (key.layerBits & 64) !== 0 || key.shadingModel === 'two-sided-foliage',
        STD_SHADOW_CATCHER: key.shadingModel === 'shadow-catcher',
        STD_SUBSURFACE_MODEL: key.shadingModel === 'subsurface',
      },
      macros: { STD_FORWARD_RADIANCE_STMT: radiance },
    },
  );
  const local = preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/forward-local'], {
    defines: {
      STD_NO_SPECULAR: noSpec,
      STD_SHADOW_CATCHER: key.shadingModel === 'shadow-catcher',
    },
    macros: { STD_FORWARD_RADIANCE_STMT: radiance },
  });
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
  return preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/per-light'], {
    defines: {
      STD_HAIR_MODEL: key.shadingModel === 'hair',
      STD_SHADOW_CATCHER: key.shadingModel === 'shadow-catcher',
    },
    macros: { STD_PER_LIGHT_DIRECT_STMT: perLight },
  });
}

function buildForwardEnvAndSsrLookupWgsl(
  screenShadowPass: boolean,
  forwardExtras: boolean,
  hasAniso: boolean,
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
  let _dynamic_gi_tr_gi = vec4<f32>(0.0);
  var ssr_hit = vec4<f32>(0.0);
  let _ssr_rough = mix(roughness, clearcoat_rough, clearcoat_factor);
  let _ssr_n_raw = mix(n, clearcoat_n, clearcoat_factor);
  let _ssr_n = select(clearcoat_n, normalize(_ssr_n_raw), dot(_ssr_n_raw, _ssr_n_raw) > 1e-6);
  if (${forwardSsrGuard(true)}u_view.ssr_params.x > 0.5 && _ssr_rough < u_view.ssr_params.w) {
    let _raw_ssr = kernel_trace_inline_ssr(in.world_pos, _ssr_n, normalize(reflect(-v, _ssr_n)), _ssr_rough, u_view.view_proj, u_view.ssr_prev_view_proj, u_view.ssr_params, u_view.ssr_proj_meta);
    ssr_hit = vec4<f32>(_raw_ssr.rgb / select(1.0, u_view.camera_pos_exposure.w, u_view.camera_pos_exposure.w > 0.0), _raw_ssr.a);
  }`
        : preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/ssao-ssr-block'], {
            macros: { STD_ALLOW_SSR_GUARD: FORWARD_PASS_ALLOWS_SSR_WGSL },
          })
      : '  let _dynamic_gi_tr_gi = vec4<f32>(0.0);\n  let ssr_hit = vec4<f32>(0.0);';
  if (screenShadowPass) {
    return {
      ssaoSsrBlock,
      envLookupWgsl: STANDARD_MATERIAL_WGSL_ASSETS['material/standard/env-lookup-clearcoat'],
    };
  }
  return {
    ssaoSsrBlock,
    envLookupWgsl: preprocessWgsl(
      STANDARD_MATERIAL_WGSL_ASSETS['material/standard/env-lookup-planar-refl'],
      { defines: { STD_HAS_ANISO: hasAniso } },
    ),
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
    hasAniso,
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

  const litHdrCore = preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/lit-hdr'], {
    defines: {
      STD_HAS_ANISO: hasAniso,
      STD_SUBSURFACE_MODEL: m === 'subsurface',
      STD_NO_ENV_SPEC: noEnvSpec,
      STD_HAS_CLOTH: hasCloth,
      STD_HAS_SHEEN: hasSheen,
    },
    macros: {
      STD_ENV_LOOKUP_STMT: envLookupWgsl,
      STD_ENV_DFG_EXPR: envDfgExpr,
      STD_FOLIAGE_INDIRECT_STMT: buildForwardFoliageIndirectWgsl(hasFoliage, screenShadowPass),
      STD_CLEARCOAT_INDIRECT_STMT: hasClearcoat
        ? STANDARD_MATERIAL_WGSL_ASSETS['material/standard/clearcoat']
        : '',
    },
  });
  return composeWgslModules([
    ssaoSsrBlock,
    litHdrCore,
    buildForwardTransmissionWgsl(!screenShadowPass && hasTransmission, hasClearcoat),
    finishHookWgsl,
    tailModelWgsl,
  ]);
}

function buildForwardTransmissionWgsl(enabled: boolean, hasClearcoat: boolean): string {
  if (!enabled || !getPhysicalMaterialWgsl().transmission) return '';
  return preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/transmission'], {
    defines: { STD_HAS_CLEARCOAT: hasClearcoat },
  });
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

  const isOpaqueForward = key.alphaMode !== 'blend' && key.shadingModel !== 'thin-translucent';
  const hasTransmission = (key.layerBits & 32) !== 0;
  const hasFoliage = (key.layerBits & 64) !== 0 || key.shadingModel === 'two-sided-foliage';
  const dynamicGiTrLib = !forwardExtras
    ? KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_DISABLED_WGSL
    : isOpaqueForward
      ? hasFoliage
        ? KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_ONLY_WGSL
        : ''
      : KERNEL_DYNAMIC_GI_TRANSLUCENCY_GI_WGSL;

  const forwardMain = preprocessWgsl(
    STANDARD_MATERIAL_WGSL_ASSETS['material/standard/ssr-helper'],
    {
      defines: { STD_SKINNED: key.skinned, STD_POINT_SHADOW: pointShadow },
      macros: {
        STD_FS_ENTRY: fsEntry,
        STD_FS_GEOM_HEADER_STMT: buildFragmentGeometryHeaderWgsl(false, key),
        STD_FS_MATERIAL_SAMPLE_STMT: buildFragmentMaterialSamplingWgsl(input, key, plan, surface),
        STD_FS_CLIP_ALPHA_STMT: buildClippingAndAlphaDiscardWgsl(key, false),
        STD_FS_NON_PBR_RETURN_STMT: buildNonPbrEarlyReturnWgsl(key, plan),
        STD_FS_SHADE_BODY_STMT: shade,
      },
    },
  );

  const body = composeWgslModules(
    [
      KERNEL_STANDARD_VIEW_UNIFORM,
      KERNEL_SCENE_OBJECT,
      KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
      buildGroup1DeclarationsWgsl(plan),
      forwardExtras && CORE_WGSL_ASSETS['core/passes/forward-extras-bindings'],
      KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
      KERNEL_WGSL_IBL_ENERGY_COMP,
      rawPbrLib,
      shade.length > 0 ? FORWARD_CAPTURE_FUNCS_WGSL : KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
      KERNEL_CLUSTER_LOOKUP_WGSL,
      forwardExtras
        ? KERNEL_REFLECTION_PROBE_ARRAY_WGSL
        : KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
      hasTransmission && getPhysicalMaterialWgsl().transmission,
      forwardExtras ? kernelWgslInlineSsrHelper('s_env_cube') : null,
      dynamicGiTrLib,
      forwardExtras ? KERNEL_VOLUMETRIC_FOG_3D_WGSL : KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL,
      kernelWgslApplyFog('u_view', 'apply_view_fog', true),
      kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial'),
      KERNEL_WGSL_DIRECT_OUTPUT_ENCODE,
      KERNEL_WGSL_HDR_GUARD,
      ALPHA_HASH_WGSL,
      CLEAN_SPECULAR_AA_WGSL,
      LOD_COVERAGE_WGSL,
      KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
      composeAuthoritativeChunkLibraryWgsl(key, surface, 'forward'),
      buildTier1UvAndSamplingHelpersWgsl(key, plan),
      buildForwardOutputFinalizerWgsl(unfoggedOpaque, key),
      buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false),
      forwardMain,
    ],
    {
      constants: {
        STD_VIEW_FLAG_EXTERNAL_OPAQUE_FOG: `${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u`,
        STD_VIEW_FLAG_SOLAR_TRANSMITTANCE: `${KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE}u`,
      },
    },
  );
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
  const unfoggedOpaque = input.unfoggedOpaque === true;
  const fssMain = preprocessWgsl(
    STANDARD_MATERIAL_WGSL_ASSETS['material/standard/unfogged-opaque'],
    {
      defines: { STD_SKINNED: key.skinned },
      macros: {
        STD_FS_ENTRY: fsEntry,
        STD_FS_GEOM_HEADER_STMT: buildFragmentGeometryHeaderWgsl(false, key),
        STD_FS_MATERIAL_SAMPLE_STMT: buildFragmentMaterialSamplingWgsl(input, key, plan, surface),
        STD_FS_CLIP_ALPHA_STMT: buildClippingAndAlphaDiscardWgsl(key, false),
        STD_FS_NON_PBR_RETURN_STMT: buildNonPbrEarlyReturnWgsl(key, plan),
        STD_FS_SHADE_BODY_STMT: buildForwardPbrShadeBodyWgsl(key, plan, surface, true, false),
      },
    },
  );
  return composeWgslModules(
    [
      KERNEL_STANDARD_VIEW_UNIFORM,
      KERNEL_SCENE_OBJECT,
      PBR_SHARED_WGSL_ASSETS['pbr/shared/lighting-channels-match'],
      buildGroup1DeclarationsWgsl(plan),
      KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
      KERNEL_WGSL_IBL_ENERGY_COMP,
      PMREM_ARRAY_SAMPLING_WGSL,
      kernelWgslApplyFog('u_view', 'apply_view_fog', true),
      kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial'),
      KERNEL_VOLUMETRIC_FOG_3D_DISABLED_WGSL,
      KERNEL_WGSL_DIRECT_OUTPUT_ENCODE,
      KERNEL_WGSL_HDR_GUARD,
      ALPHA_HASH_WGSL,
      CLEAN_SPECULAR_AA_WGSL,
      LOD_COVERAGE_WGSL,
      composeAuthoritativeChunkLibraryWgsl(key, surface, 'fss'),
      buildTier1UvAndSamplingHelpersWgsl(key, plan),
      buildForwardOutputFinalizerWgsl(unfoggedOpaque, key),
      buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false),
      fssMain,
    ],
    {
      constants: {
        STD_VIEW_FLAG_EXTERNAL_OPAQUE_FOG: `${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u`,
      },
    },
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
  const { structWgsl, packWgsl } = buildGbufferPackOutputsWgsl(
    key,
    plan,
    compact,
    input.compactChannels === true,
    input.withTemporal === true,
  );
  const iridescenceWgsl = (key.layerBits & 16) !== 0 ? getPhysicalMaterialWgsl().iridescence : null;
  const gbufferMain = preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/tier1'], {
    defines: {
      STD_SKINNED: key.skinned,
      STD_HAS_IRIDESCENCE: Boolean(iridescenceWgsl),
      STD_TIER1: plan.tierIndex === 1,
    },
    macros: {
      STD_FS_ENTRY: fsEntry,
      STD_FS_GEOM_HEADER_STMT: buildFragmentGeometryHeaderWgsl(false, key),
      STD_FS_MATERIAL_SAMPLE_STMT: buildFragmentMaterialSamplingWgsl(input, key, plan, surface),
      STD_FS_CLIP_ALPHA_STMT: buildClippingAndAlphaDiscardWgsl(key, false),
      STD_GBUFFER_PACK_STMT: packWgsl,
    },
  });
  return composeWgslModules(
    [
      KERNEL_STANDARD_VIEW_UNIFORM,
      KERNEL_SCENE_OBJECT,
      buildGroup1DeclarationsWgsl(plan),
      KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
      KERNEL_WGSL_HDR_GUARD,
      kernelWgslApplyFog('u_view', 'apply_view_fog', true),
      ALPHA_HASH_WGSL,
      CLEAN_SPECULAR_AA_WGSL,
      LOD_COVERAGE_WGSL,
      CLEAN_STANDARD_GBUFFER_WGSL,
      composeAuthoritativeChunkLibraryWgsl(key, surface, 'gbuffer'),
      iridescenceWgsl,
      buildTier1UvAndSamplingHelpersWgsl(key, plan),
      buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false),
      structWgsl,
      gbufferMain,
    ],
    {
      constants: {
        STD_VIEW_FLAG_EXTERNAL_OPAQUE_FOG: `${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u`,
      },
    },
  );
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
  const depthMain = preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/fx-tpl-11'], {
    defines: {
      STD_SKINNED: key.skinned,
      STD_WITH_VELOCITY_OUTPUT: withVelocityOutput,
    },
    macros: {
      STD_FS_ENTRY: fsEntry,
      STD_FS_GEOM_HEADER_STMT: buildFragmentGeometryHeaderWgsl(false, key),
      STD_FS_MATERIAL_SAMPLE_STMT: buildFragmentMaterialSamplingWgsl(input, key, plan, surface),
      STD_FS_CLIP_ALPHA_STMT: buildClippingAndAlphaDiscardWgsl(key, false),
      ...(withVelocityOutput
        ? {
            STD_FS_VELOCITY_RETURN_STMT:
              STANDARD_MATERIAL_WGSL_ASSETS['material/standard/world-pos'],
          }
        : {}),
    },
  });
  return composeWgslModules([
    KERNEL_STANDARD_VIEW_UNIFORM,
    KERNEL_SCENE_OBJECT,
    buildGroup1DeclarationsWgsl(plan),
    KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
    ALPHA_HASH_WGSL,
    CLEAN_SPECULAR_AA_WGSL,
    LOD_COVERAGE_WGSL,
    composeAuthoritativeChunkLibraryWgsl(key, surface, 'depth'),
    buildTier1UvAndSamplingHelpersWgsl(key, plan),
    buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false),
    depthMain,
  ]);
}

function buildShadowCasterPassWgsl(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  vsEntry: string,
  fsEntry: string,
): string {
  const shadowClip = preprocessWgsl(
    STANDARD_MATERIAL_WGSL_ASSETS['material/standard/shadow-clip'],
    { defines: { STD_HAS_LOCAL_CLIP: key.localClipPlaneCount > 0 } },
  );
  const shadowClipAndAlpha =
    input.shadowAlphaMode === 'opaque'
      ? shadowClip
      : input.shadowAlphaMode === 'texture'
        ? `${shadowClip}\n  let _sh_tex_alpha = saturate(tex_albedo.a * split_alpha);\n  if (alpha_cutoff > 0.0 && _sh_tex_alpha <= alpha_cutoff) { discard; }`
        : preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/shadow-clip-and-alpha'], {
            defines: {
              STD_HAS_LOCAL_CLIP: key.localClipPlaneCount > 0,
              STD_ALPHA_MASK_ALWAYS: key.alphaMode === 'mask',
              STD_ALPHA_HASH_ALWAYS: key.alphaMode === 'hash',
            },
          });

  const shadowMain = preprocessWgsl(STANDARD_MATERIAL_WGSL_ASSETS['material/standard/fx-tpl-10'], {
    defines: { STD_SKINNED: key.skinned },
    macros: {
      STD_FS_ENTRY: fsEntry,
      STD_FS_GEOM_HEADER_STMT: buildFragmentGeometryHeaderWgsl(true, key),
      STD_FS_MATERIAL_SAMPLE_STMT: buildFragmentMaterialSamplingWgsl(input, key, plan, surface),
      STD_SHADOW_CLIP_ALPHA_STMT: shadowClipAndAlpha,
    },
  });
  return composeWgslModules([
    KERNEL_SCENE_OBJECT,
    buildGroup1DeclarationsWgsl(plan),
    KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
    KERNEL_SHADOW_CASTER_PROJECT,
    ALPHA_HASH_WGSL,
    CLEAN_SPECULAR_AA_WGSL,
    composeAuthoritativeChunkLibraryWgsl(key, surface, 'depth'),
    buildTier1UvAndSamplingHelpersWgsl(key, plan),
    buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, true),
    shadowMain,
  ]);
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
