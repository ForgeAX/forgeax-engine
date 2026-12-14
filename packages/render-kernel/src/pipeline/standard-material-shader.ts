// Wave E Stream E2: Unified Two-Tier @group(1) 4-BGL Material WGSL Program Builder (All 7 Passes).
import {
  ALPHA_HASH_WGSL,
  PHYSICAL_IRIDESCENCE_WGSL,
  PIPELINE_WGSL_ASSETS,
  PMREM_ARRAY_SAMPLING_WGSL,
  SPECULAR_AA_WGSL,
  STANDARD_GBUFFER_WGSL,
  skinDualQuaternionWgsl,
} from '@forgeax/engine-shader';
import {
  KERNEL_CLUSTER_LOOKUP_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL,
  KERNEL_REFLECTION_PROBE_ARRAY_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SCENE_OBJECT,
  KERNEL_SKIN_INPUTS,
  KERNEL_SKIN_MATRIX,
  KERNEL_STANDARD_TRANSMISSION_WGSL,
  KERNEL_STANDARD_VIEW_UNIFORM,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_WGSL_DIRECT_OUTPUT_ENCODE,
  KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES,
  KERNEL_WGSL_HDR_GUARD,
  KERNEL_WGSL_IBL_ENERGY_COMP,
  kernelPbrLighting,
  kernelWgslApplyFog,
  kernelWgslApplyTransparentAerial,
  kernelWgslInlineSsrHelper,
  skinnedVertexLayout,
  standardVertexLayout,
} from './shared-shaders.js';
import {
  type StandardMaterialProgramKey,
  StandardMaterialTextureSlot,
} from './standard-material-contract.js';
import {
  collectExtendedMapSlotsFromMaterialInput,
  computeMaterialRenderStateBits,
  deriveStandardMaterialProgramKey,
  type ExtendedCustomMaterialLayoutEntry,
  MaterialResourceBudgetError,
  packWaveETier1MaterialParams,
  type ResolvedMaterialGroup1Plan,
  resolveCompanionPassList,
  resolveMaterialGroup1Plan,
  resolvePassLayoutFamilyId,
  resolveWaveETier1CustomBindings,
  type StandardMaterialShaderBuildInput,
  type StandardMaterialShaderPass,
  WAVE_E_TIER1_SCALAR_FLOATS,
} from './standard-material-shader-layout.js';
import {
  type AnalyzedSurfaceV1Module,
  analyzeSurfaceV1Module,
  buildClippingAndAlphaDiscardWgsl,
  buildFragmentMaterialSamplingWgsl,
  buildGbufferPackOutputsWgsl,
  buildGroup1DeclarationsWgsl,
  buildNonPbrEarlyReturnWgsl,
  buildPerLightDirectEvaluationWgsl,
  buildTier1UvAndSamplingHelpersWgsl,
  buildVertexDisplacementBlockWgsl,
  composeAuthoritativeChunkLibraryWgsl,
} from './standard-material-shader-lobes.js';

export {
  collectExtendedMapSlotsFromMaterialInput,
  computeMaterialRenderStateBits,
  deriveStandardMaterialProgramKey,
  type ExtendedCustomMaterialLayoutEntry,
  MaterialResourceBudgetError,
  packWaveETier1MaterialParams,
  type ResolvedMaterialGroup1Plan,
  resolveCompanionPassList,
  resolveMaterialGroup1Plan,
  resolvePassLayoutFamilyId,
  resolveWaveETier1CustomBindings,
  type StandardMaterialShaderBuildInput,
  type StandardMaterialShaderPass,
  WAVE_E_TIER1_SCALAR_FLOATS,
};

export interface BuiltStandardMaterial4BglProgram {
  readonly wgsl: string;
  readonly tier: 0 | 1;
  readonly pass: StandardMaterialShaderPass;
  readonly programKey: StandardMaterialProgramKey;
  readonly layoutFamilyId: number;
  readonly customMaterialLayout: readonly ExtendedCustomMaterialLayoutEntry[];
  readonly kernelCustomMaterialLayout: readonly ExtendedCustomMaterialLayoutEntry[];
  readonly activeSlots: readonly number[];
  readonly extraVec4Count: number;
  readonly totalUboFloats: number;
  readonly fragmentTextureCount: number;
  readonly fragmentSamplerCount: number;
  readonly vertexEntryPoint: string;
  readonly fragmentEntryPoint: string;
  readonly requiresMaskedPrepass: boolean;
  readonly companionPasses: readonly StandardMaterialShaderPass[];
  readonly vertexBufferLayouts: readonly GPUVertexBufferLayout[];
}

const CLEAN_SPECULAR_AA_WGSL = SPECULAR_AA_WGSL.replace(/^\s*#define_import_path\s+[^\n]*\n?/, '');
const CLEAN_STANDARD_GBUFFER_WGSL = STANDARD_GBUFFER_WGSL.replace(
  /^\s*#define_import_path\s+[^\n]*\n?/,
  '',
);

const LOD_COVERAGE_WGSL = PIPELINE_WGSL_ASSETS['standard_material_shader/001'];

const SHADOW_CASTER_PROJECT_WGSL = PIPELINE_WGSL_ASSETS['standard_material_shader/002'];

function resolvePassEntryPoints(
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

const KERNEL_SKIN_INPUTS_U32 = PIPELINE_WGSL_ASSETS['standard_material_shader/003'];

const KERNEL_SKIN_MATRIX_U32 = /* wgsl */ `
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    var blended =
      s_skin_joints[base_j + joints.x] * weights.x +
      s_skin_joints[base_j + joints.y] * weights.y +
      s_skin_joints[base_j + joints.z] * weights.z +
      s_skin_joints[base_j + joints.w] * weights.w;
${skinDualQuaternionWgsl(
  [
    's_skin_joints[base_j + joints.x]',
    's_skin_joints[base_j + joints.y]',
    's_skin_joints[base_j + joints.z]',
    's_skin_joints[base_j + joints.w]',
  ],
  'weights',
  (matrix) => `blended = ${matrix};`,
  '    ',
)}
    let w_sum = weights.x + weights.y + weights.z + weights.w;
    if (w_sum > 1e-5) {
      skin_mat = obj.world * blended;
    }
  }`;

function buildWaveEVertexBufferLayouts(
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
  if (maxUv >= 1) {
    const uvAttrs: GPUVertexAttribute[] = [];
    for (let c = 1; c <= maxUv; c++) {
      uvAttrs.push({
        shaderLocation: 5 + c,
        offset: (c - 1) * 8,
        format: 'float32x2',
      });
    }
    layouts.push({
      arrayStride: maxUv * 8,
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
      PIPELINE_WGSL_ASSETS['standard_material_shader/004'].replaceAll(
        '__FX_TPL_0__',
        String(centroid),
      ),
    );
  if (uvPairs >= 3)
    extraUvStruct.push(
      PIPELINE_WGSL_ASSETS['standard_material_shader/005'].replaceAll(
        '__FX_TPL_0__',
        String(centroid),
      ),
    );
  if (uvPairs >= 4)
    extraUvStruct.push(
      PIPELINE_WGSL_ASSETS['standard_material_shader/006'].replaceAll(
        '__FX_TPL_0__',
        String(centroid),
      ),
    );
  return PIPELINE_WGSL_ASSETS['standard_material_shader/018']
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

function buildVertexFrameDecodeAndUvInitWgsl(
  key: StandardMaterialProgramKey,
  maxUv: number,
): { readonly normalTangentInputs: string; readonly decodeFrame: string; readonly uvInit: string } {
  const vcolorInput = key.hasVertexColor ? '\n  @location(13) vcolor_in: vec4<f32>,' : '';
  const normalTangentInputs = key.tangentFrame32
    ? PIPELINE_WGSL_ASSETS['standard_material_shader/007'].replaceAll(
        '__FX_TPL_0__',
        String(vcolorInput),
      )
    : PIPELINE_WGSL_ASSETS['standard_material_shader/008'].replaceAll(
        '__FX_TPL_0__',
        String(vcolorInput),
      );
  let decodeFrame: string;
  if (key.tangentFrame32) {
    decodeFrame = /* wgsl */ `
  let _tf = decodeTangentFrame32(packed_frame);
  var local_n = _tf.normal;
  let raw_tangent = _tf.tangent;
  let has_vcolor = false;
  let v_rgba = ${key.hasVertexColor ? 'vcolor_in' : 'vec4<f32>(1.0)'};`;
  } else if (key.hasVertexColor) {
    decodeFrame = /* wgsl */ `
  var local_n = normal;
  let raw_tangent = tangent;
  let has_vcolor = false;
  let v_rgba = vcolor_in;`;
  } else {
    decodeFrame = /* wgsl */ `
  var local_n = normal;
  let raw_tangent = tangent;
  let has_vcolor = tangent.w > 1.5;
  let v_rgb = select(vec3<f32>(1.0), tangent.xyz, has_vcolor);
  let v_a = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  let v_rgba = vec4<f32>(v_rgb, v_a);`;
  }
  const uvSlots = Array.from({ length: 7 }, (_, idx) =>
    maxUv >= idx + 1 ? `uv${idx + 1}_in` : 'uv',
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
  const extraUvInputs: string[] = [];
  for (let c = 1; c <= maxUv; c++)
    extraUvInputs.push(
      PIPELINE_WGSL_ASSETS['standard_material_shader/009']
        .replaceAll('__FX_TPL_0__', String(5 + c))
        .replaceAll('__FX_TPL_1__', String(c)),
    );
  const { normalTangentInputs, decodeFrame, uvInit } = buildVertexFrameDecodeAndUvInitWgsl(
    key,
    maxUv,
  );
  const { skinInputsWgsl, skinMatrixWgsl } = buildVertexSkinSnippets(key);
  const frameTimeExpr = forShadowCaster ? '0.0' : 'u_view.frame_time_viewport.x';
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

  return PIPELINE_WGSL_ASSETS['standard_material_shader/010']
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

function buildFragmentGeometryHeaderWgsl(forShadowCaster: boolean): string {
  const camExpr = forShadowCaster ? 'vec3<f32>(0.0, 0.0, 1.0)' : 'u_view.camera_pos_exposure.xyz';
  const mipBiasExpr = forShadowCaster
    ? '0.0'
    : 'clamp(u_view.surface_mip_bias.x + bitcast<f32>(u_view.view_flags.z), -16.0, 15.99)';
  const frameTimeExpr = forShadowCaster ? '0.0' : 'u_view.frame_time_viewport.x';
  return /* wgsl */ `
  let uv_arr = unpack_vs_uvs(in);
  let dpos_dx = dpdx(in.world_pos);
  let dpos_dy = dpdy(in.world_pos);
  let obj_w = s_objects[in.obj_meta.w].world;
  let obj_to_world = mat3x3<f32>(obj_w[0].xyz, obj_w[1].xyz, obj_w[2].xyz);
  let raw_mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let use_flat = (raw_mat_flags & 128u) != 0u || dot(in.world_n, in.world_n) < 1e-6;
  let flat_cross = cross(dpos_dy, dpos_dx);
  let flat_len2 = dot(flat_cross, flat_cross);
  let flat_n = select(vec3<f32>(0.0, 1.0, 0.0), flat_cross * inverseSqrt(flat_len2), flat_len2 > 1e-16);
  let in_n_len2 = dot(in.world_n, in.world_n);
  let safe_in_n = select(flat_n, in.world_n * inverseSqrt(in_n_len2), in_n_len2 > 1e-12);
  let raw_n = select(safe_in_n, flat_n, use_flat);
  let eff_front = is_front != ((raw_mat_flags & 4096u) != 0u);
  let geom_n = select(select(-raw_n, raw_n, eff_front), raw_n, use_flat);
  let to_cam_early = ${camExpr} - in.world_pos;
  let cam_dist_early = length(to_cam_early);
  let v_dir_early = select(vec3<f32>(0.0, 0.0, 1.0), to_cam_early / cam_dist_early, cam_dist_early > 1e-6);
  let surface_mip_bias = ${mipBiasExpr};
  let frame_time_fs = ${frameTimeExpr};`;
}

function buildForwardOutputFinalizerWgsl(unfoggedOpaque: boolean): string {
  const opaqueFogExpr = unfoggedOpaque
    ? 'true'
    : `((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG}u) != 0u)`;
  return PIPELINE_WGSL_ASSETS['standard_material_shader/011'].replaceAll(
    '__FX_TPL_0__',
    String(opaqueFogExpr),
  );
}

function buildForwardPbrShadeBodyWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  screenShadowPass: boolean,
  forwardExtras: boolean,
): string {
  const S = StandardMaterialTextureSlot;
  const m = key.shadingModel;
  if (m === 'unlit' || m === 'matcap' || m === 'depth' || m === 'distance') {
    return '';
  }
  const layers = key.layerBits;
  const hasBrdfLut = plan.textureBindingBySlot.has(S.brdfLut);
  const brdfSmp = plan.samplerIdentBySlot.get(S.brdfLut) ?? 's_mat_0';
  const hasDirectDfg = plan.textureBindingBySlot.has(S.directDfgLut);
  const dfgSmp = plan.samplerIdentBySlot.get(S.directDfgLut) ?? 's_mat_0';
  const envDfgExpr = hasBrdfLut
    ? `environmentDfgLut(ndotv, roughness, t_brdf_lut, ${brdfSmp})`
    : 'approximateDirectDfg(roughness, ndotv)';
  const directDfgExpr = hasDirectDfg
    ? `sampleDirectDfg(roughness, ndotv, true, t_direct_dfg_lut, ${dfgSmp})`
    : 'approximateDirectDfg(roughness, ndotv)';

  const preLoopHooks: string[] = [];
  if ((layers & 16) !== 0) {
    preLoopHooks.push(
      '  if (irid_strength > 0.0) { let _irid_cos2 = sqrt(max(1.0 - (1.0 - ndotv * ndotv) / max(irid_ior * irid_ior, 1.0), 0.0)); let _irid_opd = irid_thickness_nm * _irid_cos2; let _irid_w = clamp(irid_strength * (0.22 + 2.3 * (1.0 - ndotv)), 0.0, 1.0); let _irid_diel = evaluateIridescenceFresnel(f0_dielectric, _irid_w, irid_ior, _irid_opd); let _irid_metal = clamp(evaluateIridescenceFresnel(base, 1.0, max(irid_ior, 3.0), _irid_opd) * 2.0, vec3<f32>(0.0), vec3<f32>(1.0)); f0_dielectric = _irid_diel; f0 = mix(_irid_diel, mix(base, _irid_metal, _irid_w), metallic); }',
    );
  }
  if ((layers & 8) !== 0) {
    preLoopHooks.push(
      '  let aniso_lobe = prepareAnisotropicLobe(n, geom_n, in.world_t, abs(in.world_t.w) > 1e-4, dpos_dx, dpos_dy, dpdx(uv_arr[0]), dpdy(uv_arr[0]), v, roughness * roughness, aniso_dir, aniso_strength, u_mat.physical2.y);',
    );
  }
  if (m === 'hair') {
    preLoopHooks.push(
      '  hairFiber = prepareHairFiber(hair_tangent_ws, in.world_t.xyz, uv_arr[0], in.world_pos, base, roughness, hair_backlit);',
    );
  }
  if (m === 'eye') {
    preLoopHooks.push('  irisLighting = prepareIris(eye_iris, n, eye_caustic_depth);');
  }
  if (m === 'subsurface' || m === 'preintegrated-skin') {
    preLoopHooks.push(
      `  setSubsurfaceMaterial(sss_color, sss_opacity, ao, ${m === 'preintegrated-skin' ? 'true' : 'false'});`,
    );
  }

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

  return /* wgsl */ `
  let to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist = length(to_cam);
  let vp_row3 = vec3<f32>(u_view.view_proj[0].w, u_view.view_proj[1].w, u_view.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_persp = to_cam / max(cam_dist, 1e-5);
  let v = select(v_persp, select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8), is_ortho);
  let ndotv = max(dot(n, v), 0.001);
  let ior = select(max(u_mat.physical0.w, 1.0), 1.333, ${m === 'single-layer-water' ? 'true' : 'false'});
  let ior_r = (ior - 1.0) / (ior + 1.0);
  var f0_dielectric = min(vec3<f32>(ior_r * ior_r) * specular_color, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  let spec_f90 = mix(clamp(specular_intensity, 0.0, 1.0), 1.0, metallic);
  var f0 = mix(f0_dielectric, base, metallic);
  let base_diff = base * (1.0 - transmission_factor) * (1.0 - diff_trans_factor);
  let _direct_dfg = ${directDfgExpr};
  let ms_comp = vec3<f32>(1.0) + f0 * max(1.0 / max(_direct_dfg.x + _direct_dfg.y, 1e-4) - 1.0, 0.0);
  var direct_diffuse = vec3<f32>(0.0);
  var direct_specular = vec3<f32>(0.0);
  var min_shadow_vis = 1.0;
${preLoopHooks.join('\n')}
${lightLoopWgsl}
${indirectWgsl}`;
}

function buildScene4BglLightLoopWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const perLight = buildPerLightDirectEvaluationWgsl(key, plan);
  const noSpec = key.shadingModel === 'lambert' || key.shadingModel === 'toon';
  return /* wgsl */ `
  let recv_shadow = in.obj_meta.x != 0u;
  let shadow_idx = u_view.light_meta.z;
  let is_transparent_mat = (mat_flags & 1u) != 0u;
  var contact_applied = false;
  let _cl_active = s_cluster_data[0u] > 0u;
  var _cl_dir_count: u32 = 0u;
  var _cl_dir_offset: u32 = 16u;
  var _cl_idx_offset: u32 = 16u;
  var _cl_range = vec2<u32>(0u, 0u);
  if (_cl_active) {
    _cl_dir_count = s_cluster_data[10u];
    _cl_dir_offset = s_cluster_data[9u];
    _cl_idx_offset = s_cluster_data[8u];
    _cl_range = kernel_cluster_cell_range(in.pos.xy, in.world_pos);
  }
  let _cl_total = _cl_dir_count + _cl_range.y;
  var i_at: u32 = 0u;
  loop {
    var i: u32 = 0u;
    if (_cl_active) {
      if (i_at >= _cl_total) { break; }
      if (i_at < _cl_dir_count) {
        i = s_cluster_data[_cl_dir_offset + i_at];
      } else {
        i = s_cluster_data[_cl_idx_offset + _cl_range.x + (i_at - _cl_dir_count)];
      }
      i_at = i_at + 1u;
    } else {
      if (i_at == 0xffffffffu) { break; }
      let i_node = s_light_tree[i_at];
      let i_node_in = all(in.world_pos >= i_node.box_min) && all(in.world_pos <= i_node.box_max);
      var i_next = select(i_node.skip, i_at + 1u, i_node_in && i_node.light == 0xffffffffu);
      if (i_next <= i_at) { i_next = 0xffffffffu; }
      i_at = i_next;
      if (!i_node_in || i_node.light == 0xffffffffu) { continue; }
      i = i_node.light;
    }
    let light = s_lights[i];
    if (!lightingChannelsMatch(light.flags_meta.w, in.obj_meta.y)) { continue; }
    let kind = light.flags_meta.x;
    if (kind == 3u) {
      if (!kernel_light_in_range(i, light, in.world_pos)) { continue; }
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let half_h = light.extra.xyz * light.extra.w;
      let lcol = light.color_outer_cos.rgb * light.direction_intensity.w * kernel_light_modulation(i, light, in.world_pos);
      let two_sided = (light.flags_meta.z & 1u) != 0u;
      let r_diff = eval_rect_area_ltc_diffuse(n, v, in.world_pos, base_diff, metallic, light.position_range.xyz, half_w, half_h, lcol, two_sided);
      direct_diffuse = direct_diffuse + r_diff;${
        noSpec
          ? ''
          : `
      let r_tot = eval_rect_area_ltc_standard(n, v, in.world_pos, base_diff, f0, spec_f90, roughness, metallic, light.position_range.xyz, half_w, half_h, lcol, two_sided);
      direct_specular = direct_specular + max(r_tot - r_diff, vec3<f32>(0.0));`
      }
      continue;
    }
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var atten = 1.0;
    var solar_trans = vec3<f32>(1.0);
    if (kind == 0u) {
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
      spec_l = l;
      let _needs_dir_sh = ${key.shadingModel === 'hair' ? 'dot(n, l) > 0.0' : 'true'};
      if (_needs_dir_sh && recv_shadow && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        let is_primary = i == shadow_idx;
        if (is_primary || light.flags_meta.z > 0u) {
          let d_sh = decode_light_shadow_params(light.extra);
          let d_slot = select(min(light.flags_meta.z - 1u, 3u), 0u, is_primary);
          let d_bias = select(d_sh.y, u_view.ground_color_bias.w, is_primary);
          let n_bias = select(d_sh.z, u_view.clip_meta.y, is_primary);
          let _sh_n = ${(key.layerBits & 32) !== 0 ? 'select(geom_n, -geom_n, diff_trans_factor > 0.0 && dot(geom_n, l) < 0.0)' : 'geom_n'};
          let d_vis = eval_dir_shadow_unified(in.world_pos, _sh_n, cam_dist, in.pos.xy, is_primary, d_slot, d_bias, n_bias);
          atten = mix(1.0, d_vis, d_sh.x);
        }
      }
      if (!contact_applied && (u_view.view_flags.x & 64u) != 0u && !is_transparent_mat && recv_shadow) {
        contact_applied = true;
        let cs_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
        let cs_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), cs_dims - vec2<i32>(1));
        atten = atten * textureLoad(t_scene_backdrop, cs_px, 0).r;
      }
      atten = atten * kernel_cloud_shadow(l, in.world_pos);
      if ((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE}u) != 0u) {
        solar_trans = kernel_eval_solar_transmittance(in.world_pos, l);
      }
    } else {
      if (!kernel_light_in_range(i, light, in.world_pos)) { continue; }
      let to_l = light.position_range.xyz - in.world_pos;
      let dist_sq = dot(to_l, to_l);
      let dist = sqrt(max(dist_sq, 1e-8));
      l = to_l / dist;
      let rng = light.position_range.w;
      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(dist_sq, inv_rng_sq, light.extra.y, 1e-4);
      if (kind == 2u) {
        let ld_len = max(length(light.direction_intensity.xyz), 1e-6);
        let cos_t = dot(-l, light.direction_intensity.xyz / ld_len);
        let outer_c = light.color_outer_cos.w;
        atten = atten * smoothstep(outer_c, max(light.extra.x, outer_c + 0.001), cos_t);
      }
      let p_src = punctual_specular_source(l, to_l, light.source_ext, n, v, roughness * roughness);
      spec_l = p_src.l;
      spec_energy = p_src.energy;
      if (atten > 0.0 && recv_shadow && light.flags_meta.y != 0u) {
        if (kind == 1u) {
          let p_cast = point_shadow_for(i);
          if (p_cast.x >= 0.0) {
            let p_has_b = light.direction_intensity.z > 0.5;
            let p_b = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_b);
            let p_nb = select(0.04, max(light.direction_intensity.y, 0.0), p_has_b);
            let p_vis = sample_point_shadow_pcf(u32(p_cast.y), light.position_range.xyz, max(p_cast.z, 0.02), max(p_cast.w, 0.52), in.world_pos, geom_n, p_b, p_nb, in.pos.xy);
            atten = atten * mix(1.0, p_vis, clamp(light.extra.z, 0.0, 1.0));
          }
        } else if (kind == 2u) {
          let sp_slot = spot_shadow_for(i);
          if (sp_slot >= 0) {
            let sp_sh = decode_light_shadow_params(light.extra);
            let sp = sample_spot_shadow_pcf(u32(sp_slot), in.world_pos, geom_n, l, sp_sh.y, sp_sh.z, in.pos.xy);
            if (sp.y > 0.5) {
              atten = atten * mix(1.0, sp.x, sp_sh.x);
            }
          }
        }
      }
    }
    if (atten > 0.0 && light.direction_intensity.w > 0.0) {
      let l_mod = kernel_light_modulation(i, light, in.world_pos);
      if (any(l_mod > vec3<f32>(0.0))) {
        let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * l_mod * solar_trans;
${perLight}
      }
    }
  }`;
}

function buildScreenShadowLightLoopWgsl(
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
): string {
  const perLight = buildPerLightDirectEvaluationWgsl(key, plan);
  return /* wgsl */ `
  let _ss_dims = vec2<i32>(textureDimensions(forwardScreenSurface, 0));
  let _ss_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _ss_dims - vec2<i32>(1));
  let screen_vis = textureLoad(forwardScreenSurface, _ss_px, 0);
  if (u_view_skylight.flags.y > 0.5 && (mat_flags & 1u) == 0u) {
    ao = ao * screen_vis.a;
  }
  let recv_shadow = in.obj_meta.x != 0u;
  var i_next: u32 = 0u;
  for (var i_at: u32 = 0u; i_at != 0xffffffffu; i_at = i_next) {
    let i_node = s_light_tree[i_at];
    let i_in = all(in.world_pos >= i_node.box_min) && all(in.world_pos <= i_node.box_max);
    i_next = select(i_node.skip, i_at + 1u, i_in && i_node.light == 0xffffffffu);
    if (i_next <= i_at) { i_next = 0xffffffffu; }
    if (!i_in || i_node.light == 0xffffffffu) { continue; }
    let i = i_node.light;
    let light = s_lights[i];
    if ((light.flags_meta.w & in.obj_meta.y) == 0u) { continue; }
    let kind = light.flags_meta.x;
    if (kind == 3u) { continue; }
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var atten = 1.0;
    if (kind == 0u) {
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
      spec_l = l;
      if (${key.shadingModel === 'hair' ? 'dot(n, l) > 0.0 && ' : ''}recv_shadow && u_view_skylight.flags.x > 0.5) {
        atten = screen_vis.r;
      }
    } else {
      let to_l = light.position_range.xyz - in.world_pos;
      let dist_sq = dot(to_l, to_l);
      let rng = light.position_range.w;
      if (rng > 0.0 && dist_sq >= rng * rng) { continue; }
      let dist = sqrt(max(dist_sq, 1e-8));
      l = to_l / dist;
      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(dist_sq, inv_rng_sq, light.extra.y, 1e-4);
      if (kind == 2u) {
        let ld_len = max(length(light.direction_intensity.xyz), 1e-6);
        let cos_t = dot(-l, light.direction_intensity.xyz / ld_len);
        let outer_c = light.color_outer_cos.w;
        atten = atten * smoothstep(outer_c, max(light.extra.x, outer_c + 0.001), cos_t);
      }
      let p_src = punctual_specular_source(l, to_l, light.source_ext, n, v, roughness * roughness);
      spec_l = p_src.l;
      spec_energy = p_src.energy;
      if (recv_shadow && atten > 0.0 && i < 64u) {
        let ch = (u_view_skylight.channels[i >> 4u][(i >> 2u) & 3u] >> ((i & 3u) * 8u)) & 0xffu;
        if (ch > 0u) {
          let p_vis = select(select(screen_vis.r, screen_vis.g, ch == 2u), select(screen_vis.b, screen_vis.a, ch == 4u), ch >= 3u);
          atten = atten * p_vis;
        }
      }
    }
    if (atten > 0.0 && light.direction_intensity.w > 0.0) {
      let l_mod = screen_light_modulation(i, light, in.world_pos);
      let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * l_mod;
${perLight}
    }
  }`;
}

function buildForwardEnvAndSsrLookupWgsl(
  screenShadowPass: boolean,
  forwardExtras: boolean,
): { readonly ssaoSsrBlock: string; readonly envLookupWgsl: string } {
  const ssaoSsrBlock =
    !screenShadowPass && forwardExtras
      ? /* wgsl */ `
  if (u_view.ssr_proj_meta.w > 0.5 && (mat_flags & 1u) == 0u) {
    let _ao_dims = vec2<i32>(textureDimensions(t_ssao_mask, 0));
    let _ao_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), _ao_dims - vec2<i32>(1));
    ao = ao * textureLoad(t_ssao_mask, _ao_px, 0).r;
  }
  var ssr_hit = vec4<f32>(0.0);
  if (u_view.ssr_params.x > 0.5 && (mat_flags & 1u) == 0u && roughness < u_view.ssr_params.w) {
    let _raw_ssr = kernel_trace_inline_ssr(in.world_pos, n, normalize(reflect(-v, n)), roughness, u_view.view_proj, u_view.ssr_prev_view_proj, u_view.ssr_params, u_view.ssr_proj_meta);
    ssr_hit = vec4<f32>(_raw_ssr.rgb / max(u_view.camera_pos_exposure.w, 1e-4), _raw_ssr.a);
  }`
      : '  let ssr_hit = vec4<f32>(0.0);';
  if (screenShadowPass) {
    return {
      ssaoSsrBlock,
      envLookupWgsl: /* wgsl */ `
  var env_rad = sky_col * sky_i;
  var env_irr = hemi_irr;
  var env_cc = env_rad;
  if (u_view.env_meta.x > 0.0) {
    let ibl_s = u_view.env_meta.x * max(u_mat.normal_extra.z, 0.0);
    env_rad = samplePmrem(prefilterMap, s_env_cube, vec3<f32>(r_dir.x, -r_dir.y, r_dir.z), roughness) * ibl_s;
    env_cc = samplePmrem(prefilterMap, s_env_cube, vec3<f32>(cc_r_dir.x, -cc_r_dir.y, cc_r_dir.z), clearcoat_rough) * ibl_s;
  }`,
    };
  }
  return {
    ssaoSsrBlock,
    envLookupWgsl: /* wgsl */ `
  let _rp_base = eval_scene_reflection_probes(in.world_pos, r_dir, roughness);
  let planar_refl = samplePlanarReflection(u_planar_reflection, t_planar_reflection, s_env_cube, in.world_pos, n, v, roughness);
  var env_rad = mix(sky_col * sky_i, _rp_base.rgb * max(u_mat.normal_extra.z, 0.0), _rp_base.a);
  var env_irr = hemi_irr;
  var env_cc = sky_col * sky_i;
  if (u_view.env_meta.x > 0.0) {
    let ibl_s = u_view.env_meta.x * max(u_mat.normal_extra.z, 0.0);
    let is_pmrem = u_view.env_meta.z > 0.5;
    let spec_max_mip = select(u_view.env_meta.y, max(u_view.env_meta.y - 1.0, 0.0), is_pmrem);
    let r_c = clamp(roughness, 0.0, 1.0);
    let spec_mip = clamp(r_c * (1.7 - 0.7 * r_c) * spec_max_mip, 0.0, spec_max_mip);
    let _er = u_view.env_rotation;
    let _eqi = vec3<f32>(-_er.x, -_er.y, -_er.z);
    let _rt = 2.0 * cross(_eqi, r_dir);
    let r_rot = r_dir + _er.w * _rt + cross(_eqi, _rt);
    let _nt = 2.0 * cross(_eqi, n);
    let n_rot = n + _er.w * _nt + cross(_eqi, _nt);
    env_rad = textureSampleLevel(t_env_cube, s_env_cube, r_rot, spec_mip).rgb * ibl_s;
    if (_rp_base.a > 0.0) {
      env_rad = mix(env_rad, _rp_base.rgb * max(u_mat.normal_extra.z, 0.0), _rp_base.a);
    }
    env_irr = textureSampleLevel(t_env_cube, s_env_cube, n_rot, u_view.env_meta.y).rgb * ibl_s + hemi_irr;
    let cc_c = clamp(clearcoat_rough, 0.0, 1.0);
    let cc_mip = clamp(cc_c * (1.7 - 0.7 * cc_c) * spec_max_mip, 0.0, spec_max_mip);
    let _cct = 2.0 * cross(_eqi, cc_r_dir);
    let cc_rot = cc_r_dir + _er.w * _cct + cross(_eqi, _cct);
    env_cc = textureSampleLevel(t_env_cube, s_env_cube, cc_rot, cc_mip).rgb * ibl_s;
  }
  if (ssr_hit.a > 0.0) { env_rad = mix(env_rad, ssr_hit.rgb, ssr_hit.a); }
  env_rad = planar_refl.rgb + env_rad * (1.0 - planar_refl.a);`,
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
    return /* wgsl */ `
  return vec4<f32>(vec3<f32>(0.0), clamp((1.0 - min_shadow_vis) * alpha, 0.0, 1.0));`;
  }
  const layers = key.layerBits;
  const hasAniso = (layers & 8) !== 0;
  const hasClearcoat = (layers & 1) !== 0;
  const hasCloth = (layers & 4) !== 0 || m === 'cloth';
  const hasSheen = !hasCloth && (layers & 2) !== 0;
  const hasTransmission = (layers & 32) !== 0;
  const hasFoliage = (layers & 64) !== 0 || m === 'two-sided-foliage';
  const noEnvSpec = m === 'lambert' || m === 'toon' || m === 'phong';

  const { ssaoSsrBlock, envLookupWgsl } = buildForwardEnvAndSsrLookupWgsl(
    screenShadowPass,
    forwardExtras,
  );

  const finishHookWgsl = surface.hasFinishSurface
    ? surface.finishReturnsVec4
      ? /* wgsl */ `
  let _fin_rgba = finish_surface(_surf_in, _surf_data, SurfaceLighting(lit_sum, direct_diffuse, direct_specular, indirect_diffuse, indirect_specular, emissive_out));
  lit_sum = _fin_rgba.rgb;
  alpha = clamp(_fin_rgba.a, 0.0, 1.0);`
      : /* wgsl */ `
  lit_sum = finish_surface(_surf_in, _surf_data, SurfaceLighting(lit_sum, direct_diffuse, direct_specular, indirect_diffuse, indirect_specular, emissive_out));`
    : '';

  const tailModelWgsl =
    m === 'thin-translucent'
      ? buildThinTranslucentTailWgsl(key)
      : /* wgsl */ `
  let lit_hdr = lit_sum * u_view.camera_pos_exposure.w;
  return finalize_forward_output(lit_hdr, alpha, in.world_pos, in.pos.xy, mat_flags, false);`;

  return /* wgsl */ `${ssaoSsrBlock}
  let hemi_dir = u_view.fog_params2.yzw;
  let hemi_up = select(vec3<f32>(0.0, 1.0, 0.0), normalize(hemi_dir), dot(hemi_dir, hemi_dir) > 1e-8);
  let sky_col = u_view.sky_color_intensity.rgb;
  let sky_i = max(u_view.sky_color_intensity.w, 0.0);
  let hemi_irr = mix(u_view.ground_color_bias.rgb, sky_col, dot(n, hemi_up) * 0.5 + 0.5) * sky_i;
  let ibl_n = ${hasAniso ? 'anisotropicReflectionNormal(n, v, roughness, aniso_lobe)' : 'n'};
  let r2 = roughness * roughness;
  let off_s = clamp(1.0 - r2, 0.0, 1.0);
  let r_dir = normalize(mix(ibl_n, reflect(-v, ibl_n), off_s * (sqrt(off_s) + r2)));
  let cc_r2 = clearcoat_rough * clearcoat_rough;
  let cc_off = clamp(1.0 - cc_r2, 0.0, 1.0);
  let cc_r_dir = normalize(mix(clearcoat_n, reflect(-v, clearcoat_n), cc_off * (sqrt(cc_off) + cc_r2)));
${envLookupWgsl}
  let _env_dfg = ${envDfgExpr};
  let _ems = clamp(1.0 - _env_dfg.x - _env_dfg.y, 0.0, 1.0);
  let _sd = f0_dielectric * _env_dfg.x + vec3<f32>(_env_dfg.y * spec_f90);
  let _md = environmentMultiScattering(_sd, _ems, f0_dielectric);
  let _sm = base * _env_dfg.x + vec3<f32>(_env_dfg.y);
  let _mm = environmentMultiScattering(_sm, _ems, base);
  let _single = mix(_sd, _sm, metallic);
  let _multi = mix(_md, _mm, metallic);
  let _spec_ao = clamp(pow(max(ndotv + ao, 0.0), r2) - 1.0 + ao, 0.0, 1.0);
  let _kd_ibl = max(vec3<f32>(1.0) - _sd - _md, vec3<f32>(0.0)) * (1.0 - metallic);
  var indirect_diffuse = base_diff * (_kd_ibl * env_irr + light_map_rgb * light_map_intensity) * ao;
  var indirect_specular = ${
    noEnvSpec
      ? 'vec3<f32>(0.0)'
      : 'select(env_rad * _single * _spec_ao + env_irr * _multi * ao, vec3<f32>(0.0), (u_view.view_flags.x & 256u) != 0u && u_view.env_meta.x <= 0.0)'
  };${
    hasFoliage
      ? `
  if (diff_trans_factor > 0.0) {
    let _back_irr = mix(u_view.ground_color_bias.rgb, sky_col, dot(-n, hemi_up) * 0.5 + 0.5) * sky_i;
    indirect_diffuse = indirect_diffuse + (diff_trans_color * diff_trans_factor * (1.0 - metallic)) * _back_irr * ao;
  }`
      : ''
  }
  var ambient = indirect_diffuse + indirect_specular;${
    hasCloth
      ? '\n  if (cloth_weight > 0.0) { ambient = evaluateSheenLayer(ambient, SheenLayer(sheen_tint, sheen_rough, cloth_weight), ndotv, env_irr * ao); }'
      : hasSheen
        ? '\n  if (sheen_weight > 0.0) { ambient = evaluateSheenLayer(ambient, SheenLayer(sheen_tint * sheen_weight, sheen_rough), ndotv, env_irr * ao); }'
        : ''
  }
  var emissive_out = emissive;${
    hasClearcoat
      ? `
  if (clearcoat_factor > 0.0) {
    let _cc_dfg = approximateDirectDfg(clearcoat_rough, max(dot(clearcoat_n, v), 0.001));
    let _cc_f = clamp(0.04 * _cc_dfg.x + _cc_dfg.y, 0.0, 1.0);
    let _cc_ao = clamp(pow(max(ndotv + ao, 0.0), cc_r2) - 1.0 + ao, 0.0, 1.0);
    ambient = evaluateClearcoatEnvironment(ambient, env_cc * _cc_f * _cc_ao, _cc_dfg, clearcoat_factor);
    emissive_out = emissive_out * (1.0 - clearcoat_factor * _cc_f);
  }`
      : ''
  }
  var lit_sum = ambient + direct_diffuse + direct_specular + emissive_out;${
    !screenShadowPass && (hasTransmission || m === 'single-layer-water')
      ? `
  {
    let _tr_eff = select(clamp(transmission_factor * u_mat.transmission0.z, 0.0, 1.0), clamp(1.0 - alpha, 0.15, 0.95), ${m === 'single-layer-water' ? 'true' : 'false'});
    if (_tr_eff > 0.0) {
      let _bg_dim = max(vec2<f32>(textureDimensions(t_scene_backdrop, 0)), vec2<f32>(1.0));
      let _s_uv = clamp(in.pos.xy / _bg_dim, vec2<f32>(0.0), vec2<f32>(1.0));
      let _tr_n = select(-n, n, eff_front);
      let _ray = standardRefraction(_tr_n, v, dot(_tr_n, v), ior, clamp(ior_r * ior_r, 0.0, 1.0), roughness, _tr_eff, metallic);
      let _w_thick = standardTransmissionThickness(obj_to_world, _ray.direction, max(thickness_val, 0.0), max(u_mat.transmission0.w, 1.0));
      let _max_lod = max(f32(textureNumLevels(t_scene_backdrop)) - 1.0, 0.0);
      let _bg_rgb = sampleStandardTransmissionBackdrop(t_scene_backdrop, s_env_cube, _s_uv, in.world_pos, u_view.view_proj, _ray, _w_thick, roughness, _max_lod);
      let _beer = standardBeerAttenuation(clamp(u_mat.transmission1.rgb, vec3<f32>(0.0), vec3<f32>(1.0)), max(u_mat.transmission0.y, 0.0), _w_thick);
      lit_sum = lit_sum + max(_bg_rgb, vec3<f32>(0.0)) * _ray.energy * select(base, vec3<f32>(1.0), thickness_val > 0.0) * _beer;
    }
  }`
      : ''
  }${finishHookWgsl}${tailModelWgsl}`;
}

function buildThinTranslucentTailWgsl(key: StandardMaterialProgramKey): string {
  const isFilter = ((key.featureBits ?? 0) & 64) !== 0;
  if (isFilter) {
    return /* wgsl */ `
  let _tt_trans = thinSheetTransmission(thin_tint, thin_coating, ndotv, ior);
  let _tt_filter = thinSheetFilterBlend(_tt_trans, clamp(alpha * thin_coverage, 0.0, 1.0), vec3<f32>(1.0));
  return vec4<f32>(_tt_filter, clamp(alpha * thin_coverage, 0.0, 1.0));`;
  }
  return /* wgsl */ `
  let _tt_rad = thinSheetRadiance(direct_specular + indirect_specular, direct_diffuse + indirect_diffuse + emissive_out, thin_coating);
  let _tt_cov = clamp(alpha * thin_coverage, 0.0, 1.0);
  let _tt_out = thinSheetRadianceBlend(_tt_rad * u_view.camera_pos_exposure.w, _tt_cov, vec3<f32>(1.0), vec3<f32>(0.0));
  return finalize_forward_output(_tt_out, _tt_cov, in.world_pos, in.pos.xy, mat_flags, false);`;
}

function buildForwardPassWgsl(
  input: StandardMaterialShaderBuildInput,
  key: StandardMaterialProgramKey,
  plan: ResolvedMaterialGroup1Plan,
  surface: AnalyzedSurfaceV1Module,
  vsEntry: string,
  fsEntry: string,
): string {
  const pointShadow = input.pointShadow !== false;
  const ltcManual = input.ltcManualBilinear === true;
  const forwardExtras = input.forwardExtras !== false;
  const unfoggedOpaque = input.unfoggedOpaque === true;

  const rawPbrLib = kernelPbrLighting('textureSampleCompareLevel', {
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
  const extrasBindings = forwardExtras ? PIPELINE_WGSL_ASSETS['standard_material_shader/012'] : '';
  const probesWgsl = forwardExtras
    ? KERNEL_REFLECTION_PROBE_ARRAY_WGSL
    : KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL;
  const ssrHelper = forwardExtras ? kernelWgslInlineSsrHelper('s_env_cube') : '';

  return PIPELINE_WGSL_ASSETS['standard_material_shader/013']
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
    .replaceAll('__FX_TPL_10__', String(KERNEL_PLANAR_REFLECTION_FUNCS_WGSL))
    .replaceAll('__FX_TPL_11__', String(KERNEL_CLUSTER_LOOKUP_WGSL))
    .replaceAll('__FX_TPL_12__', String(probesWgsl))
    .replaceAll('__FX_TPL_13__', String(KERNEL_STANDARD_TRANSMISSION_WGSL))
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
    .replaceAll('__FX_TPL_25__', String(buildForwardOutputFinalizerWgsl(unfoggedOpaque)))
    .replaceAll(
      '__FX_TPL_26__',
      String(buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false)),
    )
    .replaceAll('__FX_TPL_27__', String(fsEntry))
    .replaceAll('__FX_TPL_28__', String(buildFragmentGeometryHeaderWgsl(false)))
    .replaceAll(
      '__FX_TPL_29__',
      String(buildFragmentMaterialSamplingWgsl(input, key, plan, surface)),
    )
    .replaceAll('__FX_TPL_30__', String(buildClippingAndAlphaDiscardWgsl(key, false)))
    .replaceAll('__FX_TPL_31__', String(buildNonPbrEarlyReturnWgsl(key, plan)))
    .replaceAll(
      '__FX_TPL_32__',
      String(buildForwardPbrShadeBodyWgsl(key, plan, surface, false, forwardExtras)),
    );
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
  return PIPELINE_WGSL_ASSETS['standard_material_shader/014']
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
      String(kernelWgslApplyTransparentAerial('u_view', 'apply_transparent_aerial')),
    )
    .replaceAll('__FX_TPL_9__', String(KERNEL_WGSL_DIRECT_OUTPUT_ENCODE))
    .replaceAll('__FX_TPL_10__', String(KERNEL_WGSL_HDR_GUARD))
    .replaceAll('__FX_TPL_11__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_12__', String(CLEAN_SPECULAR_AA_WGSL))
    .replaceAll('__FX_TPL_13__', String(LOD_COVERAGE_WGSL))
    .replaceAll('__FX_TPL_14__', String(composeAuthoritativeChunkLibraryWgsl(key, surface, 'fss')))
    .replaceAll('__FX_TPL_15__', String(buildTier1UvAndSamplingHelpersWgsl(key, plan)))
    .replaceAll('__FX_TPL_16__', String(buildForwardOutputFinalizerWgsl(unfoggedOpaque)))
    .replaceAll(
      '__FX_TPL_17__',
      String(buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false)),
    )
    .replaceAll('__FX_TPL_18__', String(fsEntry))
    .replaceAll('__FX_TPL_19__', String(buildFragmentGeometryHeaderWgsl(false)))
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
  return PIPELINE_WGSL_ASSETS['standard_material_shader/015']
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
      String((key.layerBits & 16) !== 0 ? PHYSICAL_IRIDESCENCE_WGSL : ''),
    )
    .replaceAll('__FX_TPL_13__', String(buildTier1UvAndSamplingHelpersWgsl(key, plan)))
    .replaceAll(
      '__FX_TPL_14__',
      String(buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, false)),
    )
    .replaceAll('__FX_TPL_15__', String(structWgsl))
    .replaceAll('__FX_TPL_16__', String(fsEntry))
    .replaceAll('__FX_TPL_17__', String(buildFragmentGeometryHeaderWgsl(false)))
    .replaceAll(
      '__FX_TPL_18__',
      String(buildFragmentMaterialSamplingWgsl(input, key, plan, surface)),
    )
    .replaceAll('__FX_TPL_19__', String(buildClippingAndAlphaDiscardWgsl(key, false)))
    .replaceAll('__FX_TPL_20__', String(KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG))
    .replaceAll(
      '__FX_TPL_21__',
      String(
        (key.layerBits & 16) !== 0
          ? '\n  if (irid_strength > 0.0) { f0_dielectric = evaluateIridescenceFresnel(f0_dielectric, irid_strength, irid_ior, irid_thickness_nm); }'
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
    ? /* wgsl */ `
  let view_pos = u_view.view_mat * vec4<f32>(in.world_pos, 1.0);
  let view_depth = max(-view_pos.z, 0.0);
  return vec4<f32>(0.0, 0.0, log2(1.0 + view_depth), 1.0 - surface_reactive);`
    : '';
  return PIPELINE_WGSL_ASSETS['standard_material_shader/016']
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
    .replaceAll('__FX_TPL_13__', String(buildFragmentGeometryHeaderWgsl(false)))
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
  const forceOpaqueShadow = input.shadowAlphaMode === 'opaque';
  const viewClipFn = key.localClipPlaneCount > 0 ? 'applyViewClipping' : 'applySceneClipping';
  const shadowClipAndAlpha = forceOpaqueShadow
    ? /* wgsl */ `
  let _s_planes = array<vec4<f32>, 6>(
    u_view.clip_plane,
    u_view.clip_plane1,
    vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0),
  );
  let _s_cnt = select(0.0, select(1.0, 2.0, dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0), u_view.clip_meta.x > 0.5 && (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0 || dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0));
  ${viewClipFn}(in.world_pos, true, _s_planes, vec4<f32>(_s_cnt, u_view.clip_meta.y, 1.0, 0.0));
  applyLocalClipping(in.world_pos, true, u_mat.clip_planes, u_mat.clip_control);`
    : /* wgsl */ `
  let _ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let _alpha_hash_t = alphaHashThreshold(in.local_pos, _ah_deriv);
  let _s_planes = array<vec4<f32>, 6>(
    u_view.clip_plane,
    u_view.clip_plane1,
    vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0), vec4<f32>(0.0),
  );
  let _s_cnt = select(0.0, select(1.0, 2.0, dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0), u_view.clip_meta.x > 0.5 && (dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0 || dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0));
  ${viewClipFn}(in.world_pos, true, _s_planes, vec4<f32>(_s_cnt, u_view.clip_meta.y, 1.0, 0.0));
  applyLocalClipping(in.world_pos, true, u_mat.clip_planes, u_mat.clip_control);
  if (${key.alphaMode === 'mask' ? 'true' : '(mat_flags & 2u) != 0u'} && alpha <= alpha_cutoff) {
    discard;
  }
  if (${key.alphaMode === 'hash' ? 'true' : '(mat_flags & 256u) != 0u'} && alpha < _alpha_hash_t) {
    discard;
  }`;

  return PIPELINE_WGSL_ASSETS['standard_material_shader/017']
    .replaceAll('__FX_TPL_0__', String(KERNEL_SCENE_OBJECT))
    .replaceAll('__FX_TPL_1__', String(buildGroup1DeclarationsWgsl(plan)))
    .replaceAll('__FX_TPL_2__', String(skinBinding))
    .replaceAll('__FX_TPL_3__', String(KERNEL_SAMPLE_MATERIAL_BIASED_WGSL))
    .replaceAll('__FX_TPL_4__', String(SHADOW_CASTER_PROJECT_WGSL))
    .replaceAll('__FX_TPL_5__', String(ALPHA_HASH_WGSL))
    .replaceAll('__FX_TPL_6__', String(CLEAN_SPECULAR_AA_WGSL))
    .replaceAll('__FX_TPL_7__', String(composeAuthoritativeChunkLibraryWgsl(key, surface, 'depth')))
    .replaceAll('__FX_TPL_8__', String(buildTier1UvAndSamplingHelpersWgsl(key, plan)))
    .replaceAll(
      '__FX_TPL_9__',
      String(buildWaveEVsOutAndVertexWgsl(key, plan, surface, vsEntry, true)),
    )
    .replaceAll('__FX_TPL_10__', String(fsEntry))
    .replaceAll('__FX_TPL_11__', String(buildFragmentGeometryHeaderWgsl(true)))
    .replaceAll(
      '__FX_TPL_12__',
      String(buildFragmentMaterialSamplingWgsl(input, key, plan, surface)),
    )
    .replaceAll('__FX_TPL_13__', String(shadowClipAndAlpha));
}

export function buildStandardMaterial4BglWgsl(
  input: StandardMaterialShaderBuildInput,
): BuiltStandardMaterial4BglProgram {
  const key = deriveStandardMaterialProgramKey(input);
  const plan = resolveMaterialGroup1Plan(input, key);
  const pass = input.pass ?? 'forward';
  const surface = analyzeSurfaceV1Module(
    input.surfaceModuleWgsl,
    key.shadingModel,
    input.surfaceSwitches,
  );
  const { vs: vertexEntryPoint, fs: fragmentEntryPoint } = resolvePassEntryPoints(
    pass,
    key.skinned,
  );
  const { requiresMaskedPrepass, companionPasses } = resolveCompanionPassList(
    input,
    key,
    surface.hasDeformVertex,
    surface.hasFinishSurface,
  );

  let wgsl: string;
  switch (pass) {
    case 'forward':
      wgsl = buildForwardPassWgsl(input, key, plan, surface, vertexEntryPoint, fragmentEntryPoint);
      break;
    case 'forward-screen-shadow':
      wgsl = buildForwardScreenShadowPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
      );
      break;
    case 'deferred-gbuffer-full':
      wgsl = buildDeferredGbufferPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
        false,
      );
      break;
    case 'deferred-gbuffer-compact':
      wgsl = buildDeferredGbufferPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
        true,
      );
      break;
    case 'depth-prepass':
      wgsl = buildDepthOrVelocityPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
        false,
      );
      break;
    case 'velocity':
      wgsl = buildDepthOrVelocityPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
        true,
      );
      break;
    case 'shadow-caster':
      wgsl = buildShadowCasterPassWgsl(
        input,
        key,
        plan,
        surface,
        vertexEntryPoint,
        fragmentEntryPoint,
      );
      break;
  }

  return {
    wgsl,
    tier: plan.tierIndex,
    pass,
    programKey: key,
    layoutFamilyId: resolvePassLayoutFamilyId(pass),
    customMaterialLayout: plan.customMaterialLayout,
    kernelCustomMaterialLayout: plan.kernelCustomMaterialLayout,
    activeSlots: plan.activeSlots,
    extraVec4Count: Math.max(0, Math.ceil((plan.totalUboFloats - 80) / 4)),
    totalUboFloats: plan.totalUboFloats,
    fragmentTextureCount: plan.fragmentTextureCount,
    fragmentSamplerCount: plan.fragmentSamplerCount,
    vertexEntryPoint,
    fragmentEntryPoint,
    requiresMaskedPrepass,
    companionPasses,
    vertexBufferLayouts: buildWaveEVertexBufferLayouts(key),
  };
}

export function buildStandardMaterialCompanionPrograms(
  input: StandardMaterialShaderBuildInput,
): ReadonlyMap<StandardMaterialShaderPass, BuiltStandardMaterial4BglProgram> {
  const primary = buildStandardMaterial4BglWgsl({ ...input, pass: 'forward' });
  const map = new Map<StandardMaterialShaderPass, BuiltStandardMaterial4BglProgram>([
    ['forward', primary],
  ]);
  for (const pass of primary.companionPasses) {
    map.set(pass, buildStandardMaterial4BglWgsl({ ...input, pass }));
  }
  return map;
}
