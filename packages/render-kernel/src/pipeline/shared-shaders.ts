import {
  ALPHA_HASH_WGSL,
  APPROXIMATE_DIRECT_DFG_WGSL,
  DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL,
  ENVIRONMENT_MULTI_SCATTERING_WGSL,
  EVAL_DISTANCE_ATTENUATION_WGSL,
  IBL_BOX_PROJECT_WGSL,
  PMREM_ARRAY_SAMPLING_WGSL,
  STANDARD_TONEMAP_CORE_WGSL,
  STANDARD_TRANSMISSION_WGSL,
  TBN_NORMAL_BUMP_WGSL,
} from '@forgeax/engine-shader';
import {
  KERNEL_LTC_CORE_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  kernelLtcRectAreaWgsl,
  kernelReverseZTypedShadowWgsl,
  kernelSolarTransmittanceWgsl,
  kernelUniformFallbackReverseZShadowWgsl,
} from './ltc-planar-wgsl.js';
import type {
  KernelStandardCameraInput,
  KernelStandardFogInput,
  KernelStandardLightInput,
  KernelSurfaceMaterialInput,
} from './types.js';

export {
  KERNEL_LTC_CORE_WGSL,
  KERNEL_PLANAR_REFLECTION_FUNCS_WGSL,
  KERNEL_PLANAR_REFLECTION_STRUCT_WGSL,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KERNEL_SAMPLE_MATERIAL_BIASED_WGSL,
  KERNEL_SHADOW_MANUAL_COMPARE_2D_ARRAY_WGSL,
  KERNEL_VIEW_FLAG_EXTERNAL_OPAQUE_FOG,
  KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE,
  KERNEL_VIEW_SURFACE_MIP_BIAS_FLOAT_OFFSET,
  kernelLtcRectAreaWgsl,
  kernelReverseZTypedShadowWgsl,
  kernelSolarTransmittanceWgsl,
  kernelUniformFallbackReverseZShadowWgsl,
};

// Shared shader programs and vertex input layouts for the desktop and Standard pipelines.

// Each pipeline owns its descriptor arrays, including the public Standard layouts.
export function standardVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 48,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
      ],
    },
  ];
}

export function skinnedVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 80,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
        { shaderLocation: 4, offset: 48, format: 'float32x4' },
        { shaderLocation: 5, offset: 64, format: 'float32x4' },
      ],
    },
  ];
}

export function debugLineVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 28,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x4' },
      ],
    },
  ];
}

export const KERNEL_FULLSCREEN_OUTPUT = /* wgsl */ `struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};`;

export const KERNEL_FULLSCREEN_VERTEX = /* wgsl */ `@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}`;

export const KERNEL_FULLSCREEN_TRIANGLE = /* wgsl */ `${KERNEL_FULLSCREEN_OUTPUT}
${KERNEL_FULLSCREEN_VERTEX}`;

const KERNEL_VIEW_FIELDS = /* wgsl */ `  view_proj: mat4x4<f32>,
  cascade_vp: array<mat4x4<f32>, 4>,
  cascade_splits: vec4<f32>,
  cascade_atlas_rect: array<vec4<f32>, 4>,
  camera_pos_exposure: vec4<f32>,
  sky_color_intensity: vec4<f32>,
  ground_color_bias: vec4<f32>,
  light_meta: vec4<u32>,
  shadow_atlas_meta: vec4<f32>,
  fog_params0: vec4<f32>,
  fog_params1: vec4<f32>,
  fog_params2: vec4<f32>,`;

export function fogModeToCode(mode: KernelStandardFogInput['mode'] | undefined): number {
  if (mode === 'exp') return 1;
  if (mode === 'exp2') return 2;
  return mode === 'linear' ? 3 : 0;
}

/** CPU writer for the shared prefix of both ViewUniform shader layouts. */
export class KernelViewUniform {
  readonly f32: Float32Array;
  private readonly u32: Uint32Array;
  readonly bytes: Uint8Array;

  constructor(byteLength: number) {
    const buffer = new ArrayBuffer(byteLength);
    this.f32 = new Float32Array(buffer);
    this.u32 = new Uint32Array(buffer);
    this.bytes = new Uint8Array(buffer);
  }

  begin(camera: Pick<KernelStandardCameraInput, 'viewProj' | 'position' | 'exposure'>): void {
    const f = this.f32;
    f.fill(0);
    f.set(camera.viewProj);
    f[100] = camera.position[0];
    f[101] = camera.position[1];
    f[102] = camera.position[2];
    f[103] = camera.exposure ?? 1;
  }

  cascade(index: number, vp: Float32Array | undefined): void {
    const base = 16 + index * 16;
    if (vp) this.f32.set(vp, base);
    else this.f32[base] = this.f32[base + 5] = this.f32[base + 10] = this.f32[base + 15] = 1;
  }

  cascadeSplits(
    shadowLight: KernelStandardLightInput | undefined,
    camera?: KernelStandardCameraInput | undefined,
  ): void {
    const f = this.f32;
    const camNear = Math.max(0.01, camera?.near ?? 0.1);
    const camFar = Math.max(camNear + 1, camera?.far ?? 1000);
    const nearSplit = Math.max(camNear, shadowLight?.shadowNear ?? camNear);
    const maxDist = Math.min(Math.max(nearSplit + 1, shadowLight?.shadowDistance ?? 24), camFar);
    const splitLambda = shadowLight?.splitLambda;
    const cascadeCount = Math.max(1, Math.min(4, shadowLight?.cascadeCount ?? 4));
    for (let c = 0; c < 3; c++) {
      const frac = Math.min(1, (c + 1) / cascadeCount);
      if (splitLambda !== undefined && Number.isFinite(splitLambda)) {
        const lam = Math.max(0, Math.min(1, splitLambda));
        const logSplit = nearSplit * (maxDist / nearSplit) ** frac;
        const uniSplit = nearSplit + frac * (maxDist - nearSplit);
        f[80 + c] = lam * logSplit + (1 - lam) * uniSplit;
      } else {
        f[80 + c] = maxDist * frac;
      }
    }
    f[83] = Math.max(0, Math.min(0.5, shadowLight?.cascadeBlend ?? 0));
  }

  atlas(tiled: boolean, inverseSize: number, z: number, w: number): void {
    const f = this.f32;
    for (let c = 0; c < 4; c++) {
      const base = 84 + c * 4;
      f[base] = tiled ? (c & 1) * 0.5 : 0;
      f[base + 1] = tiled ? (c >> 1) * 0.5 : 0;
      f[base + 2] = tiled ? 0.5 : 1;
      f[base + 3] = tiled ? 0.5 : 1;
    }
    f[116] = f[117] = inverseSize;
    f[118] = z;
    f[119] = w;
  }

  atlasGrid(cols: number, rows: number, invW: number, invH: number): void {
    const f = this.f32;
    const cSafe = Math.max(1, cols);
    const rSafe = Math.max(1, rows);
    const wScale = 1 / cSafe;
    const hScale = 1 / rSafe;
    for (let c = 0; c < 4; c++) {
      const base = 84 + c * 4;
      f[base] = (c % cSafe) * wScale;
      f[base + 1] = Math.floor(c / cSafe) * hScale;
      f[base + 2] = wScale;
      f[base + 3] = hScale;
    }
    f[116] = invW;
    f[117] = invH;
    f[118] = cSafe;
    f[119] = rSafe;
  }

  skylight(
    sky: readonly [number, number, number],
    intensity: number,
    ground: readonly [number, number, number],
    bias: number,
    direction: readonly [number, number, number] = [0, 1, 0],
  ): void {
    const f = this.f32;
    f[104] = sky[0];
    f[105] = sky[1];
    f[106] = sky[2];
    f[107] = intensity;
    f[108] = ground[0];
    f[109] = ground[1];
    f[110] = ground[2];
    f[111] = bias;
    f[129] = direction[0];
    f[130] = direction[1];
    f[131] = direction[2];
  }

  lights(count: number, shadow: boolean, shadowIndex: number, cascadeCount: number): void {
    this.u32[112] = count;
    this.u32[113] = shadow ? 1 : 0;
    this.u32[114] = shadowIndex;
    this.u32[115] = cascadeCount;
  }

  fog(fog?: KernelStandardFogInput): void {
    const f = this.f32;
    f[120] = fog?.color[0] ?? 0;
    f[121] = fog?.color[1] ?? 0;
    f[122] = fog?.color[2] ?? 0;
    f[123] = fogModeToCode(fog?.mode);
    f[124] = fog?.density ?? 0.02;
    f[125] = fog?.heightFalloff ?? 0;
    f[126] = fog?.near ?? 10;
    f[127] = fog?.far ?? 100;
    f[128] = fog?.maxOpacity ?? 1;
  }
}

export const KERNEL_STANDARD_VIEW_UNIFORM = /* wgsl */ `struct ViewUniform {
${KERNEL_VIEW_FIELDS}
  clip_plane: vec4<f32>,
  env_meta: vec4<f32>,
  point_shadows: array<vec4<f32>, 4>,
  view_mat: mat4x4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
  view_flags: vec4<u32>,
  point_shadow_bias: vec4<f32>,
  spot_shadow_lights: array<vec4<i32>, 2>,
  spot_shadow_vp: array<mat4x4<f32>, 8>,
  spot_shadow_atlas_rect: array<vec4<f32>, 8>,
  cloud_shadow_origin: vec4<f32>,  // xyz light-plane origin, w lateral extent m
  cloud_shadow_right: vec4<f32>,   // xyz axis, w far depth m
  cloud_shadow_up: vec4<f32>,      // xyz axis, w strength; 0 = no cloud shadow
  cloud_shadow_dir: vec4<f32>,     // xyz direction to the light the layer shadows
  env_rotation: vec4<f32>,
  env_sky_sh: array<vec4<f32>, 7>,
  inv_view_proj: mat4x4<f32>,
  atmo_aerial: array<vec4<f32>, 7>,
  direct_output_params: vec4<f32>,
  ssr_prev_view_proj: mat4x4<f32>,
  ssr_params: vec4<f32>,
  ssr_proj_meta: vec4<f32>,
  shadow_pcss_params: vec4<f32>,
};`;

export function kernelWgslInlineSsrHelper(samplerIdent: string): string {
  return /* wgsl */ `
fn kernel_ssr_linear_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) {
    return far - d * (far - near);
  }
  let near_over_far = select(0.0, near / far, far > near && far < 1.0e20);
  return near / max(d + (1.0 - d) * near_over_far, 1e-7);
}
fn kernel_trace_inline_ssr(
  world_pos: vec3<f32>,
  n: vec3<f32>,
  refl_dir: vec3<f32>,
  roughness: f32,
  curr_vp: mat4x4<f32>,
  prev_vp: mat4x4<f32>,
  ssr_params: vec4<f32>,
  ssr_proj_meta: vec4<f32>,
) -> vec4<f32> {
  let max_dist = max(ssr_params.y, 1.0);
  let thickness = max(ssr_params.z, 0.02);
  let max_rough = max(ssr_params.w, 0.05);
  let near = max(ssr_proj_meta.x, 1e-4);
  let far = max(ssr_proj_meta.y, near + 0.1);
  let is_ortho = ssr_proj_meta.z > 0.5;
  let h_dims = vec2<i32>(textureDimensions(t_hzb, 0));
  let steps = select(28u, 0u, ssr_params.y < -1.0);
  let bin_steps = select(5u, 0u, ssr_params.y < -1.0);
  let step_len = max_dist / 28.0;
  let origin = world_pos + n * 0.02;
  var prev_t = 0.05;
  var hit = false;
  var hit_wp = origin;
  for (var s: u32 = 1u; s <= steps; s = s + 1u) {
    let curr_t = 0.05 + f32(s) * step_len;
    let p = origin + refl_dir * curr_t;
    let clip = curr_vp * vec4<f32>(p, 1.0);
    if (clip.w <= 1e-4) {
      break;
    }
    let ndc = clip.xyz / clip.w;
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || ndc.z <= 0.0 || ndc.z >= 1.0) {
      break;
    }
    let hp = clamp(vec2<i32>(uv * vec2<f32>(h_dims)), vec2<i32>(0), h_dims - vec2<i32>(1));
    let scene_d = textureLoad(t_hzb, hp, 0).r;
    if (scene_d > 0.0) {
      let scene_lin = kernel_ssr_linear_depth(scene_d, near, far, is_ortho);
      let ray_lin = select(clip.w, kernel_ssr_linear_depth(ndc.z, near, far, true), is_ortho);
      let diff = ray_lin - scene_lin;
      if (diff > 0.0 && diff < max(thickness, step_len * 1.5)) {
        var lo = prev_t;
        var hi = curr_t;
        var best_t = curr_t;
        for (var b: u32 = 0u; b < bin_steps; b = b + 1u) {
          let mid = 0.5 * (lo + hi);
          let mp = origin + refl_dir * mid;
          let mclip = curr_vp * vec4<f32>(mp, 1.0);
          if (mclip.w <= 1e-4) {
            break;
          }
          let mndc = mclip.xyz / mclip.w;
          let muv = vec2<f32>(mndc.x * 0.5 + 0.5, 0.5 - mndc.y * 0.5);
          let mhp = clamp(vec2<i32>(muv * vec2<f32>(h_dims)), vec2<i32>(0), h_dims - vec2<i32>(1));
          let md = textureLoad(t_hzb, mhp, 0).r;
          let m_scene_lin = kernel_ssr_linear_depth(md, near, far, is_ortho);
          let m_ray_lin = select(mclip.w, kernel_ssr_linear_depth(mndc.z, near, far, true), is_ortho);
          if (md > 0.0 && m_ray_lin > m_scene_lin) {
            hi = mid;
            best_t = mid;
          } else {
            lo = mid;
          }
        }
        hit_wp = origin + refl_dir * best_t;
        hit = true;
        break;
      }
    }
    prev_t = curr_t;
  }
  if (!hit) {
    return vec4<f32>(0.0);
  }
  let prev_clip = prev_vp * vec4<f32>(hit_wp, 1.0);
  if (prev_clip.w <= 1e-4) {
    return vec4<f32>(0.0);
  }
  let prev_ndc = prev_clip.xyz / prev_clip.w;
  let prev_uv = vec2<f32>(prev_ndc.x * 0.5 + 0.5, 0.5 - prev_ndc.y * 0.5);
  if (prev_uv.x < 0.0 || prev_uv.x > 1.0 || prev_uv.y < 0.0 || prev_uv.y > 1.0) {
    return vec4<f32>(0.0);
  }
  let edge = min(min(prev_uv.x, 1.0 - prev_uv.x), min(prev_uv.y, 1.0 - prev_uv.y));
  let edge_fade = smoothstep(0.0, 0.06, edge);
  let rough_fade = 1.0 - smoothstep(0.0, max_rough, roughness);
  let weight = clamp(edge_fade * rough_fade, 0.0, 1.0);
  let hist_dims = max(vec2<f32>(textureDimensions(t_ssr_history, 0)), vec2<f32>(1.0));
  let clamped_uv = clamp(prev_uv, vec2<f32>(0.5) / hist_dims, vec2<f32>(1.0) - vec2<f32>(0.5) / hist_dims);
  let refl_col = textureSampleLevel(t_ssr_history, ${samplerIdent}, clamped_uv, 0.0).rgb;
  return vec4<f32>(refl_col, weight);
}
`;
}

export const KERNEL_WGSL_DIRECT_OUTPUT_ENCODE = /* wgsl */ `
${STANDARD_TONEMAP_CORE_WGSL}
fn kernel_encode_direct_output_rgba(
  hdr_in: vec3<f32>,
  alpha_in: f32,
  direct_params: vec4<f32>,
  pixel_pos: vec2<f32>,
) -> vec4<f32> {
  if (direct_params.x < 0.5) {
    return vec4<f32>(hdr_in, alpha_in);
  }
  let mode = u32(direct_params.x + 0.5) - 1u;
  let white_point = select(4.0, direct_params.z, direct_params.z > 0.0);
  let flags = u32(max(direct_params.w, 0.0) + 0.5);
  let gamut = select(OUTPUT_GAMUT_SRGB, OUTPUT_GAMUT_DISPLAY_P3, (flags & 1u) != 0u);
  let use_dither = (flags & 2u) != 0u;
  let use_premul = (flags & 4u) != 0u;
  let tone_in = select(max(hdr_in, vec3<f32>(0.0)), hdr_in, mode == 0u || mode == 2u);
  let ldr = mapTone(tone_in, 1.0, white_point, mode, gamut);
  var out_rgb = clamp(toOutputGamut(ldr, gamut), vec3<f32>(0.0), vec3<f32>(1.0));
  if (direct_params.y > 0.5) {
    out_rgb = linearToSrgbOetf(out_rgb);
  }
  if (use_dither) {
    out_rgb = ditherUnorm8(out_rgb, pixel_pos);
  }
  if (use_premul) {
    out_rgb = out_rgb * alpha_in;
  }
  return vec4<f32>(out_rgb, alpha_in);
}

fn kernel_encode_direct_output(hdr_in: vec3<f32>, direct_params: vec4<f32>) -> vec3<f32> {
  return kernel_encode_direct_output_rgba(hdr_in, 1.0, direct_params, vec2<f32>(0.0)).rgb;
}
`;

export const KERNEL_WGSL_EVAL_VIEW_LIGHT_PROBES = /* wgsl */ `
fn eval_view_light_probes(_world_pos: vec3<f32>, _n: vec3<f32>) -> vec4<f32> {
  return vec4<f32>(0.0);
}
`;

export const KERNEL_SCENE_OBJECT = /* wgsl */ `struct SceneObjectGpu {
  world: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};`;

function writeKernelPhysicalUniform(out: Float32Array, input: KernelSurfaceMaterialInput): void {
  out[15] = input.sheen ?? 0;
  if (out.length < 32) return;
  out[24] = input.clearcoat ?? 0;
  out[25] = input.clearcoatRoughness ?? 0;
  out[26] = input.sheenRoughness ?? 1;
  out[27] = input.ior ?? 1.5;
  out[28] = input.sheenColor?.[0] ?? 0;
  out[29] = input.sheenColor?.[1] ?? 0;
  out[30] = input.sheenColor?.[2] ?? 0;
  out[31] = input.transmission ?? 0;
  if (out.length < 36) return;
  out[32] = input.anisotropy ?? 0;
  out[33] = input.anisotropyRotation ?? 0;
  out[34] = input.specularIntensity ?? 1;
  out[35] = 0;
  if (out.length < 40) return;
  out[36] = input.specularColor?.[0] ?? 1;
  out[37] = input.specularColor?.[1] ?? 1;
  out[38] = input.specularColor?.[2] ?? 1;
  out[39] = 0;
  if (out.length < 76) return;
  out[68] = input.thickness ?? 0;
  const attenDist = input.attenuationDistance;
  out[69] = attenDist !== undefined && Number.isFinite(attenDist) && attenDist > 0 ? attenDist : 0;
  out[70] = input.transmissionTextureScale ?? 1;
  out[71] = input.thicknessTextureScale ?? 1;
  out[72] = input.attenuationColor?.[0] ?? 1;
  out[73] = input.attenuationColor?.[1] ?? 1;
  out[74] = input.attenuationColor?.[2] ?? 1;
  out[75] = 0;
}

export function writeKernelMaterialUniform(
  out: Float32Array,
  input: KernelSurfaceMaterialInput,
  transparent: boolean,
  hasNormalMap: boolean,
  extraFlags = 0,
): void {
  out[0] = input.baseColor[0];
  out[1] = input.baseColor[1];
  out[2] = input.baseColor[2];
  out[3] = input.baseColor[3];
  out[4] = input.roughness ?? 0.5;
  out[5] = input.metallic ?? 0;
  out[6] = input.alphaCutoff ?? 0.5;
  out[7] =
    (transparent ? 1 : 0) |
    (input.alphaMode === 'mask' ? 2 : 0) |
    (hasNormalMap ? 4 : 0) |
    extraFlags;
  out[8] = input.emissive?.[0] ?? 0;
  out[9] = input.emissive?.[1] ?? 0;
  out[10] = input.emissive?.[2] ?? 0;
  out[11] = input.occlusionStrength ?? 1;
  out[12] = input.normalScale ?? 1;
  out[13] = out[14] = 0;
  writeKernelPhysicalUniform(out, input);
}

export const KERNEL_STANDARD_MATERIAL_UNIFORM = /* wgsl */ `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
};`;

export const KERNEL_MATERIAL_CLIP_HELPER = /* wgsl */ `fn clippedByMaterialPlanes(world_pos: vec3<f32>, for_shadow: bool) -> bool {
  let cnt = u32(u_mat.clip_control.x + 0.5);
  if (cnt == 0u) {
    return false;
  }
  if (for_shadow && u_mat.clip_control.z < 0.5) {
    return false;
  }
  let n = min(cnt, 6u);
  if (u_mat.clip_control.y > 0.5) {
    var all_clipped = true;
    for (var i: u32 = 0u; i < n; i = i + 1u) {
      let p = u_mat.clip_planes[i];
      if (dot(world_pos, p.xyz) + p.w >= 0.0) {
        all_clipped = false;
      }
    }
    return all_clipped;
  }
  for (var i: u32 = 0u; i < n; i = i + 1u) {
    let p = u_mat.clip_planes[i];
    if (dot(world_pos, p.xyz) + p.w < 0.0) {
      return true;
    }
  }
  return false;
}`;

// Vertex-only Reverse-Z depth=0.0 fullscreen triangle for clearing individual dirty tiles in a
// persistent shadow map without wiping cached neighbor layers or tiles.
export const WGSL_KERNEL_SHADOW_TILE_CLEAR = /* wgsl */ `
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  let x = f32(i32(idx & 1u) * 4 - 1);
  let y = f32(i32(idx >> 1u) * 4 - 1);
  return vec4<f32>(x, y, 0.0, 1.0);
}
`;

const KERNEL_PBR_BINDINGS_BODY = /* wgsl */ `${KERNEL_SCENE_OBJECT}
struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
  extra: vec4<f32>,
  source_ext: vec4<f32>,
};
struct LightTreeNode {
  box_min: vec3<f32>,
  skip: u32,
  box_max: vec3<f32>,
  light: u32,
};
${KERNEL_PLANAR_REFLECTION_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(3) var t_normal: texture_2d<f32>;
@group(1) @binding(4) var t_metallic_roughness: texture_2d<f32>;
@group(1) @binding(5) var t_emissive: texture_2d<f32>;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(2) @binding(2) var t_shadow_csm: texture_depth_2d_array;
@group(2) @binding(3) var s_shadow: sampler_comparison;
@group(2) @binding(14) var<storage, read> s_light_tree: array<LightTreeNode>;
@group(2) @binding(22) var t_shadow_spot: texture_depth_2d_array;
@group(2) @binding(24) var t_ltc_lambert: texture_2d<f32>;
@group(2) @binding(25) var t_ltc_ggx: texture_2d<f32>;
@group(2) @binding(26) var t_planar_reflection: texture_2d<f32>;
@group(2) @binding(27) var<uniform> u_planar_reflection: PlanarReflectionUniform;`;

const KERNEL_POINT_SHADOW_BINDING = /* wgsl */ `
@group(2) @binding(23) var t_shadow_point: texture_depth_cube_array;`;

const KERNEL_SKIN_BINDING = /* wgsl */ `
@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;`;

export function kernelPbrBindings(
  skinned: boolean,
  extraVec4Count?: number,
  pointShadow = true,
): string {
  const matStruct =
    extraVec4Count !== undefined && extraVec4Count > 0
      ? `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
  extra: array<vec4<f32>, ${extraVec4Count}>,
};`
      : KERNEL_STANDARD_MATERIAL_UNIFORM;
  const pointB = pointShadow ? KERNEL_POINT_SHADOW_BINDING : '';
  const skinB = skinned ? KERNEL_SKIN_BINDING : '';
  return `${matStruct}\n${KERNEL_PBR_BINDINGS_BODY}${pointB}${skinB}`;
}

export const KERNEL_STANDARD_TRANSMISSION_WGSL = STANDARD_TRANSMISSION_WGSL;

export const KERNEL_REFLECTION_PROBE_ARRAY_WGSL = /* wgsl */ `
struct ReflectionProbeEntry {
  // xyz: world box center, w: intensity
  center_intensity: vec4<f32>,
  // xyz: world box halfExtents, w: flags (bit 0: boxProjection)
  extents_flags: vec4<f32>,
  // x: PMREM array layer, y: priority, z: blendBand (default 0.15), w: reserved
  probe_params: vec4<f32>,
};
struct ReflectionProbeTableUniform {
  // x: active probe count (0..16), y..w: reserved
  header: vec4<u32>,
  probes: array<ReflectionProbeEntry, 16>,
};
@group(2) @binding(20) var t_reflection_probes: texture_2d_array<f32>;
@group(2) @binding(21) var<uniform> u_reflection_probes: ReflectionProbeTableUniform;

${PMREM_ARRAY_SAMPLING_WGSL}
${IBL_BOX_PROJECT_WGSL}

fn eval_scene_reflection_probes(
  world_pos: vec3<f32>,
  r_dir: vec3<f32>,
  roughness: f32,
) -> vec4<f32> {
  let count = min(u_reflection_probes.header.x, 16u);
  if (count == 0u) {
    return vec4<f32>(0.0);
  }
  var acc_rgb = vec3<f32>(0.0);
  var acc_w = 0.0;
  var tier_rgb = vec3<f32>(0.0);
  var tier_w_sum = 0.0;
  var tier_cov = 0.0;
  var tier_active = false;
  var tier_prio = 0.0;

  for (var i: u32 = 0u; i < count; i = i + 1u) {
    let p = u_reflection_probes.probes[i];
    let center = p.center_intensity.xyz;
    let extents = max(p.extents_flags.xyz, vec3<f32>(0.0001));
    let rel = abs(world_pos - center) / extents;
    let max_rel = max(rel.x, max(rel.y, rel.z));
    if (max_rel >= 1.0) {
      continue;
    }
    let prio = p.probe_params.y;
    if (tier_active && prio < tier_prio - 1e-4) {
      let rem = max(1.0 - acc_w, 0.0);
      let contrib = min(tier_cov, rem);
      acc_rgb = acc_rgb + (tier_rgb / max(tier_w_sum, 1e-6)) * contrib;
      acc_w = acc_w + contrib;
      tier_rgb = vec3<f32>(0.0);
      tier_w_sum = 0.0;
      tier_cov = 0.0;
      tier_active = false;
      if (acc_w >= 0.999) {
        break;
      }
    }
    if (!tier_active) {
      tier_active = true;
      tier_prio = prio;
    }
    let band = clamp(p.probe_params.z, 0.02, 0.5);
    let edge_w = smoothstep(1.0, 1.0 - band, max_rel);
    var sample_dir = r_dir;
    if (p.extents_flags.w > 0.5) {
      sample_dir = box_project(world_pos, r_dir, center, extents);
    }
    let layer = u32(max(p.probe_params.x, 0.0) + 0.5);
    let radiance = samplePmremArrayLayer(t_reflection_probes, s_env_cube, layer, sample_dir, roughness)
      * max(p.center_intensity.w, 0.0);
    let weight = edge_w / (0.05 + dot(rel, rel));
    tier_rgb = tier_rgb + radiance * weight;
    tier_w_sum = tier_w_sum + weight;
    tier_cov = 1.0 - (1.0 - tier_cov) * (1.0 - edge_w);
  }
  if (tier_active && acc_w < 0.999) {
    let rem = max(1.0 - acc_w, 0.0);
    let contrib = min(tier_cov, rem);
    acc_rgb = acc_rgb + (tier_rgb / max(tier_w_sum, 1e-6)) * contrib;
    acc_w = acc_w + contrib;
  }
  if (acc_w <= 1e-6) {
    return vec4<f32>(0.0);
  }
  return vec4<f32>(acc_rgb / acc_w, clamp(acc_w, 0.0, 1.0));
}
`;

export const KERNEL_REFLECTION_PROBE_ARRAY_DISABLED_WGSL = /* wgsl */ `
fn eval_scene_reflection_probes(
  _world_pos: vec3<f32>,
  _r_dir: vec3<f32>,
  _roughness: f32,
) -> vec4<f32> {
  return vec4<f32>(0.0);
}
`;

export const KERNEL_WGSL_PERTURB_NORMAL_ARB = /* wgsl */ `fn perturb_normal_arb(
  q0: vec3<f32>,
  q1: vec3<f32>,
  st0: vec2<f32>,
  st1: vec2<f32>,
  surf_norm: vec3<f32>,
  map_n: vec3<f32>,
  eff_front: bool,
) -> vec3<f32> {
  let n = surf_norm;
  // In WebGPU, dpdy points down (-dFdy_webgl), so (q1_gl = -q1, st1_gl = -st1).
  // The WebGL->WebGPU sign conversion is a constant -1.0 independent of dot(cross(q0, q1), n),
  // which avoids flipping T/B on triangles whose vertex normal opposes face winding.
  let q1perp = cross(n, q1);
  let q0perp = cross(q0, n);
  let t_vec = q1perp * st0.x + q0perp * st1.x;
  let b_vec = q1perp * st0.y + q0perp * st1.y;
  let det = max(dot(t_vec, t_vec), dot(b_vec, b_vec));
  if (det <= 1e-30) {
    return n;
  }
  // Negate (T, B) on backfaces so the two-sided tangent frame flips consistently to (-T, -B, -N).
  let face_sign = select(-1.0, 1.0, eff_front);
  let inv_max = inverseSqrt(det) * face_sign;
  return normalize(t_vec * (map_n.x * inv_max) + b_vec * (map_n.y * inv_max) + n * map_n.z);
}

${TBN_NORMAL_BUMP_WGSL}

fn decode_tangent_normal(
  n_sample_raw: vec3<f32>,
  normal_scale: vec2<f32>,
  geom_n: vec3<f32>,
  world_t: vec4<f32>,
  _world_b: vec3<f32>,
  dpos_dx: vec3<f32>,
  dpos_dy: vec3<f32>,
  duv_dx: vec2<f32>,
  duv_dy: vec2<f32>,
  eff_front: bool,
) -> vec3<f32> {
  let n_decoded = decodeTangentSpaceNormalRg(n_sample_raw.xy);
  let n_ts = scaleTangentSpaceNormal(n_decoded, normal_scale);
  if (abs(world_t.w) > 1e-4) {
    // Gram-Schmidt re-orthogonalization in FS (V2P-P1-1): project interpolated tangent onto
    // geom_n's tangent plane and derive B = cross(geom_n, t0) * b_sign so (T, B, N) stays
    // strictly unit-orthonormal under non-uniform scale and flips cleanly to (-T, -B, -N) on backfaces.
    let t_proj = world_t.xyz - dot(world_t.xyz, geom_n) * geom_n;
    let t_len2 = dot(t_proj, t_proj);
    if (t_len2 > 1e-10) {
      let t0 = t_proj * inverseSqrt(t_len2);
      let b_sign = select(-1.0, 1.0, world_t.w >= 0.0);
      let t_vec = select(-t0, t0, eff_front);
      let b_vec = cross(geom_n, t0) * b_sign;
      return normalize(t_vec * n_ts.x + b_vec * n_ts.y + geom_n * n_ts.z);
    }
    return geom_n;
  }
  return perturb_normal_arb(dpos_dx, dpos_dy, duv_dx, duv_dy, geom_n, n_ts, eff_front);
}`;

export const KERNEL_WGSL_IBL_MULTISCATTER = ENVIRONMENT_MULTI_SCATTERING_WGSL;

export const KERNEL_WGSL_IBL_ENERGY_COMP = /* wgsl */ `${KERNEL_WGSL_IBL_MULTISCATTER}

${APPROXIMATE_DIRECT_DFG_WGSL}

fn env_approximate_dfg(roughness: f32, ndotv: f32) -> vec2<f32> {
  return approximateDirectDfg(roughness, ndotv);
}

fn eval_dielectric_diffuse_kd(
  f0_dielectric: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
) -> vec3<f32> {
  let dfg = env_approximate_dfg(roughness, ndotv);
  let ems = clamp(1.0 - dfg.x - dfg.y, 0.0, 1.0);
  let single_d = f0_dielectric * dfg.x + vec3<f32>(dfg.y * spec_f90);
  let multi_d = environmentMultiScattering(single_d, ems, f0_dielectric);
  return max(vec3<f32>(1.0) - single_d - multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
}

fn eval_ibl_multiscatter(
  base_diff: vec3<f32>,
  metallic_f0: vec3<f32>,
  f0_dielectric: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
  ao: f32,
  env_rad: vec3<f32>,
  env_irr: vec3<f32>,
  spec_scale: f32,
) -> vec3<f32> {
  let r2 = roughness * roughness;
  let dfg = env_approximate_dfg(roughness, ndotv);
  let ems = clamp(1.0 - dfg.x - dfg.y, 0.0, 1.0);
  let single_d = f0_dielectric * dfg.x + vec3<f32>(dfg.y * spec_f90);
  let multi_d = environmentMultiScattering(single_d, ems, f0_dielectric);
  let single_m = metallic_f0 * dfg.x + vec3<f32>(dfg.y);
  let multi_m = environmentMultiScattering(single_m, ems, metallic_f0);
  let single = mix(single_d, single_m, metallic);
  let multi = mix(multi_d, multi_m, metallic);
  let spec_ao = clamp(pow(max(ndotv + ao, 0.0), r2) - 1.0 + ao, 0.0, 1.0);
  let ibl_spec = (env_rad * single * spec_ao + env_irr * multi * ao) * spec_scale;
  let kd = max(vec3<f32>(1.0) - single_d - multi_d, vec3<f32>(0.0)) * (1.0 - metallic);
  let ibl_diff = base_diff * kd * env_irr * ao;
  return ibl_diff + ibl_spec;
}`;

export const KERNEL_WGSL_HDR_GUARD = /* wgsl */ `fn kernel_sanitize_hdr(c: vec3<f32>) -> vec3<f32> {
  // Clamp to IEEE-754 f16 finite range (< 65504) and reject negative / NaN values
  // (WGSL NaN >= 0.0 is false, preventing rgba16float Inf/NaN fireflies).
  return select(vec3<f32>(0.0), min(c, vec3<f32>(65000.0)), c >= vec3<f32>(0.0));
}
fn kernel_sanitize_signed_hdr(c: vec3<f32>) -> vec3<f32> {
  // Preserve signed negative linear Rec.709 components for wide-gamut outputs (Display P3)
  // while rejecting NaN and clamping to IEEE-754 f16 finite range (< 65504).
  let is_num = (c >= vec3<f32>(0.0)) | (c < vec3<f32>(0.0));
  return select(vec3<f32>(0.0), clamp(c, vec3<f32>(-65000.0), vec3<f32>(65000.0)), is_num);
}`;

export const KERNEL_WGSL_PBR_BRDF = /* wgsl */ `fn d_ggx(ndoth: f32, alpha_r: f32) -> f32 {
  let a2 = max(alpha_r * alpha_r, 1e-6);
  let denom = (ndoth * a2 - ndoth) * ndoth + 1.0;
  return min(a2 / max(PI * denom * denom, 1e-12), 65000.0);
}

${EVAL_DISTANCE_ATTENUATION_WGSL}

fn v_ggx_smith_correlated(ndotv: f32, ndotl: f32, alpha_r: f32) -> f32 {
  let a2 = max(alpha_r * alpha_r, 1e-6);
  let gv = ndotl * sqrt(a2 + (1.0 - a2) * ndotv * ndotv);
  let gl = ndotv * sqrt(a2 + (1.0 - a2) * ndotl * ndotl);
  return 0.5 / max(gv + gl, 1e-5);
}

fn f_schlick(cos_theta: f32, f0: vec3<f32>, f90: f32) -> vec3<f32> {
  let u = clamp(1.0 - cos_theta, 0.0, 1.0);
  let u2 = u * u;
  return f0 + (vec3<f32>(f90) - f0) * (u2 * u2 * u);
}

fn d_ggx_aniso(ndoth: f32, tdoth: f32, bdoth: f32, at: f32, ab: f32) -> f32 {
  let at_s = max(at, 0.002);
  let ab_s = max(ab, 0.002);
  let a2 = at_s * ab_s;
  let x = tdoth / at_s;
  let y = bdoth / ab_s;
  let denom = x * x + y * y + ndoth * ndoth;
  return min(1.0 / max(PI * a2 * denom * denom, 1e-12), 65000.0);
}

fn v_ggx_smith_aniso(
  ndotv: f32,
  ndotl: f32,
  tdotv: f32,
  bdotv: f32,
  tdotl: f32,
  bdotl: f32,
  at: f32,
  ab: f32,
) -> f32 {
  let gv = ndotl * length(vec3<f32>(at * tdotv, ab * bdotv, ndotv));
  let gl = ndotv * length(vec3<f32>(at * tdotl, ab * bdotl, ndotl));
  return 0.5 / max(gv + gl, 1e-5);
}

fn pbr_multiscatter_comp(f0: vec3<f32>, roughness: f32, ndotv: f32) -> vec3<f32> {
  // Turquin (2019) / UE EnergyConservation direct-light GGX multiple-scattering factor:
  // 1 + F0 * (1 / Ess - 1), reusing the analytic split-sum DFG integral.
  let dfg = env_approximate_dfg(roughness, ndotv);
  let ess = max(dfg.x + dfg.y, 1e-4);
  return vec3<f32>(1.0) + f0 * (1.0 / ess - 1.0);
}

fn pbr_dielectric_kd(f0: vec3<f32>, spec_f90: f32, base: vec3<f32>, metallic: f32, hdotv: f32) -> vec3<f32> {
  // glTF 2.0 fresnel_mix: attenuate direct diffuse only by the dielectric Fresnel lobe so
  // metallic-blended F0 never double-counts (1 - metallic) on low-metalness surfaces.
  let one_minus_m = max(1.0 - metallic, 0.0);
  let f0_d = select(
    vec3<f32>(0.04),
    clamp((f0 - base * metallic) / max(one_minus_m, 1e-4), vec3<f32>(0.0), vec3<f32>(1.0)),
    one_minus_m > 1e-3,
  );
  let f_d = f_schlick(hdotv, f0_d, spec_f90);
  return max(vec3<f32>(1.0) - f_d, vec3<f32>(0.0)) * one_minus_m;
}

fn eval_pbr_brdf(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  base: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  if (ndotl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h_raw = l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  let hdotv = max(dot(h, v), 0.0);
  let alpha_r = roughness * roughness;
  let d_term = d_ggx(ndoth, alpha_r);
  let v_term = v_ggx_smith_correlated(ndotv, ndotl, alpha_r);
  let f_term = f_schlick(hdotv, f0, spec_f90);
  let ms_comp = pbr_multiscatter_comp(f0, roughness, ndotv);
  let spec = d_term * v_term * f_term * ms_comp;
  let kd = pbr_dielectric_kd(f0, spec_f90, base, metallic, hdotv);
  return (kd * base * (1.0 / PI) + spec) * ndotl;
}

fn eval_pbr_brdf_aniso(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  base: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
  anisotropy: f32,
  aniso_t: vec3<f32>,
  aniso_b: vec3<f32>,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  if (ndotl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h_raw = l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  let hdotv = max(dot(h, v), 0.0);
  let alpha_r = max(roughness * roughness, 0.002);
  let aniso_c = clamp(anisotropy, 0.0, 1.0);
  let at = mix(alpha_r, 1.0, aniso_c * aniso_c);
  let ab = alpha_r;
  let tdoth = dot(aniso_t, h);
  let bdoth = dot(aniso_b, h);
  let tdotv = dot(aniso_t, v);
  let bdotv = dot(aniso_b, v);
  let tdotl = dot(aniso_t, l);
  let bdotl = dot(aniso_b, l);
  let d_term = d_ggx_aniso(ndoth, tdoth, bdoth, at, ab);
  let v_term = v_ggx_smith_aniso(ndotv, ndotl, tdotv, bdotv, tdotl, bdotl, at, ab);
  let f_term = f_schlick(hdotv, f0, spec_f90);
  let ms_comp = pbr_multiscatter_comp(f0, roughness, ndotv);
  let spec = d_term * v_term * f_term * ms_comp;
  let kd = pbr_dielectric_kd(f0, spec_f90, base, metallic, hdotv);
  return (kd * base * (1.0 / PI) + spec) * ndotl;
}

fn d_charlie(sheen_rough: f32, ndoth: f32) -> f32 {
  let inv_r = 1.0 / max(sheen_rough * sheen_rough, 0.0049);
  let cos2h = ndoth * ndoth;
  let sin2h = max(1.0 - cos2h, 0.0078125);
  return (2.0 + inv_r) * pow(sin2h, inv_r * 0.5) / (2.0 * PI);
}

fn v_neubelt(ndotv: f32, ndotl: f32) -> f32 {
  return 1.0 / max(4.0 * (ndotl + ndotv - ndotl * ndotv), 0.001);
}

${KERNEL_LTC_CORE_WGSL}

fn eval_rect_area_light(
  n: vec3<f32>,
  v: vec3<f32>,
  p: vec3<f32>,
  base_diff: vec3<f32>,
  _f0: vec3<f32>,
  _spec_f90: f32,
  _roughness: f32,
  metallic: f32,
  _ndotv: f32,
  light_pos: vec3<f32>,
  half_w: vec3<f32>,
  half_h: vec3<f32>,
  light_color: vec3<f32>,
) -> vec3<f32> {
  // Pure Heitz cosine-form-factor fallback for binding-free receivers without 64x64 LTC LUTs.
  // Full Forward PBR, WebGL2 Uniform PBR, Deferred Lighting, and OIT PBR call eval_rect_area_ltc_standard.
  let identity = mat3x3<f32>(
    vec3<f32>(1.0, 0.0, 0.0),
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(0.0, 0.0, 1.0),
  );
  let ltc = ltc_evaluate(n, v, p, identity, light_pos, half_w, half_h, false);
  return light_color * (base_diff * (1.0 - metallic)) * ltc.form_factor;
}

struct PunctualSpecSource {
  l: vec3<f32>,
  energy: f32,
};

fn punctual_specular_source(
  l: vec3<f32>,
  to_light: vec3<f32>,
  source: vec4<f32>,
  normal: vec3<f32>,
  view_dir: vec3<f32>,
  alpha_r: f32,
) -> PunctualSpecSource {
  if (all(source == vec4<f32>(0.0))) {
    return PunctualSpecSource(l, 1.0);
  }
  let r = reflect(-view_dir, normal);
  var closest = to_light;
  let alpha = max(alpha_r, 0.002);
  var energy = 1.0;
  let half_len = length(source.xyz);
  if (half_len > 0.0) {
    let start = to_light - source.xyz;
    let segment = 2.0 * source.xyz;
    let r_dot_seg = dot(r, segment);
    let denom = max(dot(segment, segment) - r_dot_seg * r_dot_seg, 1e-8);
    let t = clamp((dot(r, start) * r_dot_seg - dot(start, segment)) / denom, 0.0, 1.0);
    closest = start + segment * t;
    let line_alpha = clamp(alpha + half_len * 0.5 * inverseSqrt(max(dot(closest, closest), 1e-8)), 0.0, 1.0);
    energy = alpha / max(line_alpha, 1e-8);
  }
  if (source.w > 0.0) {
    let to_ray = dot(closest, r) * r - closest;
    closest = closest + to_ray * clamp(source.w * inverseSqrt(max(dot(to_ray, to_ray), 1e-12)), 0.0, 1.0);
    let sphere_alpha = clamp(alpha + source.w * 0.5 * inverseSqrt(max(dot(closest, closest), 1e-8)), 0.0, 1.0);
    let ratio = alpha / max(sphere_alpha, 1e-8);
    energy = energy * ratio * ratio;
  }
  return PunctualSpecSource(closest * inverseSqrt(max(dot(closest, closest), 1e-8)), energy);
}

struct PbrBrdfSplit {
  diffuse_irr: vec3<f32>,
  specular: vec3<f32>,
};

fn eval_pbr_brdf_split(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  spec_l: vec3<f32>,
  spec_energy: f32,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  ndotv: f32,
  ms_comp: vec3<f32>,
  kd_f0_d: vec3<f32>,
  kd_one_minus_m: f32,
) -> PbrBrdfSplit {
  let ndotl = max(dot(n, l), 0.0);
  let ndotl_s = max(dot(n, spec_l), 0.0);
  if (ndotl <= 0.0 && ndotl_s <= 0.0) {
    return PbrBrdfSplit(vec3<f32>(0.0), vec3<f32>(0.0));
  }
  let h_raw = spec_l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  let hdotv = max(dot(h, v), 0.0);
  let alpha_r = roughness * roughness;
  let d_term = d_ggx(ndoth, alpha_r);
  let v_term = v_ggx_smith_correlated(ndotv, max(ndotl_s, 1e-4), alpha_r);
  let f_term = f_schlick(hdotv, f0, spec_f90);
  let spec = d_term * v_term * f_term * ms_comp * spec_energy * ndotl_s;
  let kd = max(vec3<f32>(1.0) - f_schlick(hdotv, kd_f0_d, spec_f90), vec3<f32>(0.0)) * kd_one_minus_m;
  return PbrBrdfSplit(kd * (1.0 / PI) * ndotl, spec);
}

fn eval_pbr_brdf_ext(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  spec_l: vec3<f32>,
  spec_energy: f32,
  base: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  ndotv: f32,
  ms_comp: vec3<f32>,
  kd_f0_d: vec3<f32>,
  kd_one_minus_m: f32,
  anisotropy: f32,
  aniso_t: vec3<f32>,
  aniso_b: vec3<f32>,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  let ndotl_s = max(dot(n, spec_l), 0.0);
  if (ndotl <= 0.0 && ndotl_s <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h_raw = spec_l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  let hdotv = max(dot(h, v), 0.0);
  let alpha_r = roughness * roughness;
  let ndotl_visibility = max(ndotl_s, 1e-4);
  var d_term: f32;
  var v_term: f32;
  // Only the GGX distribution and visibility terms depend on anisotropy.
  if (anisotropy > 0.001) {
    let ab = max(alpha_r, 0.002);
    let aniso_c = clamp(anisotropy, 0.0, 1.0);
    let at = mix(ab, 1.0, aniso_c * aniso_c);
    let tdoth = dot(aniso_t, h);
    let bdoth = dot(aniso_b, h);
    let tdotv = dot(aniso_t, v);
    let bdotv = dot(aniso_b, v);
    let tdotl = dot(aniso_t, spec_l);
    let bdotl = dot(aniso_b, spec_l);
    d_term = d_ggx_aniso(ndoth, tdoth, bdoth, at, ab);
    v_term = v_ggx_smith_aniso(ndotv, ndotl_visibility, tdotv, bdotv, tdotl, bdotl, at, ab);
  } else {
    d_term = d_ggx(ndoth, alpha_r);
    v_term = v_ggx_smith_correlated(ndotv, ndotl_visibility, alpha_r);
  }
  let f_term = f_schlick(hdotv, f0, spec_f90);
  let spec = d_term * v_term * f_term * ms_comp * spec_energy * ndotl_s;
  let kd = max(vec3<f32>(1.0) - f_schlick(hdotv, kd_f0_d, spec_f90), vec3<f32>(0.0)) * kd_one_minus_m;
  return kd * base * (1.0 / PI) * ndotl + spec;
}

fn ibl_sheen_brdf(dot_nv: f32, sheen_rough: f32) -> f32 {
  let r = clamp(sheen_rough, 0.07, 1.0);
  let r2 = r * r;
  let r_inv = 1.0 / (r + 0.1);
  let a = -1.9362 + r * 1.0678 + r2 * 0.4573 - r_inv * 0.8469;
  let b = -0.6014 + r * 0.5538 - r2 * 0.4670 - r_inv * 0.1255;
  return clamp(exp(a * clamp(dot_nv, 0.0, 1.0) + b), 0.0, 1.0);
}
fn eval_direct_sheen(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  ndotv: f32,
  sheen: f32,
  sheen_color: vec3<f32>,
  sheen_rough: f32,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  if (sheen <= 0.0 || ndotl <= 0.0) {
    return vec3<f32>(0.0);
  }
  let h_raw = l + v;
  let h_len = length(h_raw);
  let h = select(n, h_raw / h_len, h_len > 1e-5);
  let ndoth = max(dot(n, h), 0.0);
  return sheen_color * sheen * d_charlie(sheen_rough, ndoth) * v_neubelt(ndotv, max(ndotl, 1e-4)) * ndotl;
}
fn eval_physical_brdf(
  n: vec3<f32>,
  v: vec3<f32>,
  l: vec3<f32>,
  spec_l: vec3<f32>,
  spec_energy: f32,
  base: vec3<f32>,
  f0: vec3<f32>,
  spec_f90: f32,
  roughness: f32,
  metallic: f32,
  ndotv: f32,
  ms_comp: vec3<f32>,
  kd_f0_d: vec3<f32>,
  kd_one_minus_m: f32,
  clearcoat: f32,
  cc_rough: f32,
  sheen: f32,
  sheen_color: vec3<f32>,
  sheen_rough: f32,
  transmission: f32,
  anisotropy: f32,
  aniso_t: vec3<f32>,
  aniso_b: vec3<f32>,
) -> vec3<f32> {
  let ndotl = max(dot(n, l), 0.0);
  let ndotl_s = max(dot(n, spec_l), 0.0);
  if (ndotl <= 0.0 && ndotl_s <= 0.0) {
    return vec3<f32>(0.0);
  }
  let base_diff = base * (1.0 - transmission);
  var out = eval_pbr_brdf_ext(
    n, v, l, spec_l, spec_energy, base_diff, f0, spec_f90, roughness, ndotv,
    ms_comp, kd_f0_d, kd_one_minus_m, anisotropy, aniso_t, aniso_b,
  );
  if (sheen > 0.0 || clearcoat > 0.0) {
    let h_raw = spec_l + v;
    let h_len = length(h_raw);
    let h = select(n, h_raw / h_len, h_len > 1e-5);
    let ndoth = max(dot(n, h), 0.0);
    if (sheen > 0.0) {
      let sheen_brdf = sheen_color * sheen * d_charlie(sheen_rough, ndoth) * v_neubelt(ndotv, max(ndotl, 1e-4)) * ndotl;
      let sheen_max = max(sheen_color.r, max(sheen_color.g, sheen_color.b));
      let sheen_albedo = max(ibl_sheen_brdf(ndotv, sheen_rough), ibl_sheen_brdf(ndotl, sheen_rough));
      let albedo_scale = clamp(1.0 - sheen * sheen_max * sheen_albedo, 0.0, 1.0);
      out = out * albedo_scale + sheen_brdf;
    }
    if (clearcoat > 0.0) {
      // UE 5.8.1 ClearCoatBxDF (ShadingModels.ush / BRDF.ush):
      // GGX NDF + Vis_Kelemen(VoH) + F_Schlick(0.04, VoH), attenuating base by (1 - clearcoat * F(VoH)).
      let hdotv = max(dot(h, v), 0.0);
      let cc_r = max(cc_rough, 0.045);
      let cc_a = cc_r * cc_r;
      let cc_d = d_ggx(ndoth, cc_a);
      let cc_v = 1.0 / (4.0 * hdotv * hdotv + 1e-5);
      let cc_f = 0.04 + 0.96 * pow(clamp(1.0 - hdotv, 0.0, 1.0), 5.0);
      let cc_spec = cc_d * cc_v * cc_f * spec_energy * ndotl_s;
      out = out * (1.0 - clearcoat * cc_f) + vec3<f32>(clearcoat * cc_spec);
    }
  }
  return out;
}`;

export function kernelWgslTransformUv(matUniform: string, fnName = 'transform_mat_uv'): string {
  return /* wgsl */ `fn ${fnName}(uv: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(
    ${matUniform}.uv_xform0.x * uv.x + ${matUniform}.uv_xform0.z * uv.y + ${matUniform}.uv_xform1.x,
    ${matUniform}.uv_xform0.y * uv.x + ${matUniform}.uv_xform0.w * uv.y + ${matUniform}.uv_xform1.y,
  );
}`;
}

export function kernelWgslApplyFog(
  viewUniform: string,
  fnName = 'apply_view_fog',
  hasViewMat = false,
): string {
  const mirrorOriginBlock =
    viewUniform === 'u_view'
      ? `  if ((${viewUniform}.view_flags.x & 32u) != 0u) {
    let p_eye = dot(${viewUniform}.clip_plane, vec4<f32>(fog_origin, 1.0));
    let p_surf = dot(${viewUniform}.clip_plane, vec4<f32>(world_pos, 1.0));
    let t_hit = clamp(p_eye / min(p_eye - p_surf, -1e-20), 0.0, 1.0);
    fog_origin = mix(fog_origin, world_pos, t_hit);
  }
`
      : '';
  const distExpr = hasViewMat
    ? `let radial_dist = length(delta);
  let ortho_dist = abs((${viewUniform}.view_mat * vec4<f32>(world_pos, 1.0)).z);
  let dist = select(radial_dist, ortho_dist, ${viewUniform}.clip_meta.w > 0.5);`
    : `let dist = length(delta);`;
  return /* wgsl */ `fn ${fnName}(hdr_in: vec3<f32>, world_pos: vec3<f32>, is_additive: bool) -> vec3<f32> {
  let fog_mode = u32(max(${viewUniform}.fog_params0.w, 0.0) + 0.5);
  if (fog_mode == 0u) {
    return hdr_in;
  }
  var fog_origin = ${viewUniform}.camera_pos_exposure.xyz;
${mirrorOriginBlock}  let delta = world_pos - fog_origin;
  ${distExpr}
  let density = max(${viewUniform}.fog_params1.x, 0.0);
  let falloff = max(${viewUniform}.fog_params1.y, 0.0);
  let f_near = ${viewUniform}.fog_params1.z;
  let f_far = max(${viewUniform}.fog_params1.w, f_near + 0.001);
  let max_op = clamp(${viewUniform}.fog_params2.x, 0.0, 1.0);
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    let rho = density * exp(clamp(-falloff * fog_origin.y, -60.0, 60.0));
    let t_h = clamp(falloff * delta.y, -60.0, 60.0);
    let h_int = select((1.0 - exp(-t_h)) / t_h, 1.0 - t_h * 0.5 + t_h * t_h / 6.0, abs(t_h) < 0.001);
    fog_f = 1.0 - exp(-clamp(rho * dist * h_int, 0.0, 80.0));
  } else if (fog_mode == 2u) {
    let dd = dist * density;
    fog_f = 1.0 - exp(-(dd * dd));
  } else {
    let t = clamp((dist - f_near) / (f_far - f_near), 0.0, 1.0);
    fog_f = t * t * (3.0 - 2.0 * t);
  }
  fog_f = clamp(fog_f, 0.0, 1.0) * max_op;
  // UE ExponentialHeightFog & Three.js fog_fragment: additive-blended surfaces fade toward
  // black (hdr_in * (1 - fog_f)) instead of adding fog in-scatter luminance.
  let fog_hdr = select(
    ${viewUniform}.fog_params0.rgb * ${viewUniform}.camera_pos_exposure.w,
    vec3<f32>(0.0),
    is_additive,
  );
  return mix(hdr_in, fog_hdr, fog_f);
}`;
}

export function kernelWgslApplyTransparentAerial(viewUniform: string, fnName: string): string {
  return /* wgsl */ `fn ${fnName}_sphere_hit(p: vec3<f32>, d: vec3<f32>, r: f32) -> vec2<f32> {
  let b = dot(p, d);
  let lp = length(p);
  let c = (lp - r) * (lp + r);
  let disc = b * b - c;
  if (disc < 0.0) { return vec2<f32>(-1.0); }
  let root = sqrt(disc);
  return vec2<f32>(-b - root, -b + root);
}
fn ${fnName}_seg_int(ext: vec3<f32>, dist: f32) -> vec3<f32> {
  let x = ext * dist;
  let reg = (vec3<f32>(1.0) - exp(-x)) / max(ext, vec3<f32>(1e-20));
  return select(reg, dist * (vec3<f32>(1.0) - x * 0.5 + x * x / 6.0), x < vec3<f32>(0.001));
}
fn ${fnName}(hdr_in: vec3<f32>, world_pos: vec3<f32>, is_additive: bool) -> vec3<f32> {
  let ap_scale = ${viewUniform}.atmo_aerial[2].z;
  if (ap_scale <= 0.0) {
    return hdr_in;
  }
  let cam = ${viewUniform}.camera_pos_exposure.xyz;
  let to_surface = world_pos - cam;
  let dist = length(to_surface);
  if (dist <= 1e-3) {
    return hdr_in;
  }
  let rd = to_surface / dist;
  let dist_km = dist * 0.001 * ap_scale;
  let bottom_r = max(${viewUniform}.atmo_aerial[2].x, 1.0);
  let top_r = bottom_r + max(${viewUniform}.atmo_aerial[2].y, 0.1);
  var origin = cam * 0.001 + vec3<f32>(0.0, bottom_r, 0.0);
  let orig_len = length(origin);
  if (orig_len < bottom_r + 0.001) {
    origin = select(vec3<f32>(0.0, bottom_r + 0.001, 0.0), origin * ((bottom_r + 0.001) / orig_len), orig_len > 1e-4);
  }
  let sun_dir = normalize(${viewUniform}.atmo_aerial[0].xyz);
  let sun_int = max(${viewUniform}.atmo_aerial[0].w, 0.0);
  let light_col = ${viewUniform}.atmo_aerial[1].rgb * sun_int;
  let sky_irradiance = select(
    vec3<f32>(dot(light_col, vec3<f32>(0.2126, 0.7152, 0.0722))),
    light_col,
    light_col.r == light_col.g && light_col.g == light_col.b,
  );
  let mu = dot(rd, sun_dir);
  let pr = 3.0 * (1.0 + mu * mu) / (16.0 * 3.141592653589793);
  let g = clamp(${viewUniform}.atmo_aerial[1].w, -0.95, 0.95);
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * mu, 1e-4);
  let pm = (1.0 - g2) / (4.0 * 3.141592653589793 * denom * sqrt(denom));
  let ms = max(${viewUniform}.atmo_aerial[2].w, 0.0);
  let ray_b = ${viewUniform}.atmo_aerial[3].xyz;
  let hr = max(${viewUniform}.atmo_aerial[3].w, 1e-3);
  let mie_s = ${viewUniform}.atmo_aerial[4].x;
  let mie_a = ${viewUniform}.atmo_aerial[4].y;
  let hm = max(${viewUniform}.atmo_aerial[4].z, 1e-3);
  let exp_s = ${viewUniform}.atmo_aerial[4].w;
  let oz_b = ${viewUniform}.atmo_aerial[5].xyz;
  let oz_h = ${viewUniform}.atmo_aerial[5].w;
  let oz_w = max(${viewUniform}.atmo_aerial[6].x, 1e-3);

  let steps = select(4u, u32(${viewUniform}.atmo_aerial[6].z), ${viewUniform}.atmo_aerial[6].z > 0.5);
  let sun_steps = select(6u, u32(${viewUniform}.atmo_aerial[6].w), ${viewUniform}.atmo_aerial[6].w > 0.5);
  let ds = dist_km / f32(steps);
  var transmittance = vec3<f32>(1.0);
  var inscatter = vec3<f32>(0.0);
  for (var i: u32 = 0u; i < steps; i = i + 1u) {
    let sp = origin + rd * ((f32(i) + 0.5) * ds);
    let h = max(length(sp) - bottom_r, 0.0);
    let m_r = ray_b * exp(-h / hr);
    let dm = exp(-h / hm);
    let m_s = vec3<f32>(mie_s * dm);
    let m_oz = oz_b * max(0.0, 1.0 - abs(h - oz_h) / oz_w);
    let m_ext = m_r + m_s + vec3<f32>(mie_a * dm) + m_oz;
    var sun_t = vec3<f32>(1.0);
    let g_hit = ${fnName}_sphere_hit(sp, sun_dir, bottom_r);
    if (g_hit.x > 0.0 && g_hit.y > 0.0) {
      sun_t = vec3<f32>(0.0);
    } else {
      let t_hit = ${fnName}_sphere_hit(sp, sun_dir, top_r);
      if (t_hit.y > 0.0) {
        let s_start = max(t_hit.x, 0.0);
        let s_len = max(t_hit.y - s_start, 0.0);
        let s_ds = s_len / f32(sun_steps);
        var tau = vec3<f32>(0.0);
        for (var j: u32 = 0u; j < sun_steps; j = j + 1u) {
          let tp = sp + sun_dir * (s_start + (f32(j) + 0.5) * s_ds);
          let th = max(length(tp) - bottom_r, 0.0);
          let tdm = exp(-th / hm);
          let text = ray_b * exp(-th / hr) + vec3<f32>((mie_s + mie_a) * tdm) + oz_b * max(0.0, 1.0 - abs(th - oz_h) / oz_w);
          tau = tau + text * s_ds;
        }
        sun_t = exp(-tau);
      }
    }
    let s = (m_r * pr + m_s * pm) * sun_t + (m_r + m_s) * (ms * 0.04);
    inscatter = inscatter + transmittance * s * ${fnName}_seg_int(m_ext, ds) * sky_irradiance;
    transmittance = transmittance * exp(-m_ext * ds);
  }
  let add_lum = select(inscatter * exp_s * ${viewUniform}.camera_pos_exposure.w, vec3<f32>(0.0), is_additive);
  return hdr_in * transmittance + add_lum;
}`;
}

export const KERNEL_SKIN_INPUTS = /* wgsl */ `
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,`;

export const KERNEL_SKIN_MATRIX = /* wgsl */ `
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    let blended =
      s_skin_joints[base_j + u32(joints.x + 0.5)] * weights.x +
      s_skin_joints[base_j + u32(joints.y + 0.5)] * weights.y +
      s_skin_joints[base_j + u32(joints.z + 0.5)] * weights.z +
      s_skin_joints[base_j + u32(joints.w + 0.5)] * weights.w;
    if (obj.params1.z > 0.5) {
      var blended_aff = blended;
      blended_aff[0].w = 0.0;
      blended_aff[1].w = 0.0;
      blended_aff[2].w = 0.0;
      blended_aff[3].w = 1.0;
      skin_mat = obj.world * blended_aff;
    } else {
      skin_mat = blended;
    }
  }`;

export function kernelPbrVertex(
  skinned: boolean,
  withVertexColor = false,
  withVertexIndex = false,
): string {
  const transform = skinned ? 'skin_mat' : 'obj.world';
  const tangentBlock = withVertexColor
    ? `  let has_vcolor = tangent.w > 1.5;
  out.v_color = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, has_vcolor);
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (${transform} * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    out.world_t = vec4<f32>(t_norm, tangent.w * det_sign);
    out.world_b = cross(out.world_n, t_norm) * (tangent.w * det_sign);
  } else {
    out.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    out.world_b = vec3<f32>(0.0, 0.0, 0.0);
  }`
    : `  let wt = (${transform} * vec4<f32>(tangent.xyz, 0.0)).xyz;
  let t_len = length(wt);
  let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
  let t_w = select(1.0, tangent.w, abs(tangent.w) > 0.5) * det_sign;
  out.world_t = vec4<f32>(t_norm, t_w);
  out.world_b = cross(out.world_n, t_norm) * t_w;`;
  return /* wgsl */ `struct VsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) world_t: vec4<f32>,
  @location(4) @interpolate(flat) tint: vec4<f32>,${withVertexColor ? '\n  @location(5) v_color: vec3<f32>,\n  @location(6) world_b: vec3<f32>,' : '\n  @location(5) world_b: vec3<f32>,'}
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skinned ? KERNEL_SKIN_INPUTS : ''}${withVertexIndex ? '\n  @builtin(vertex_index) vertex_idx: u32,' : ''}
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];${skinned ? KERNEL_SKIN_MATRIX : ''}
  let wp = ${transform} * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  let c0 = (${transform})[0].xyz;
  let c1 = (${transform})[1].xyz;
  let c2 = (${transform})[2].xyz;
  // UE 5.8.1 LocalVertexFactory.ush: true inverse-transpose normal = cofactor(M) * sign(det(M)),
  // preserving outward normals and tangent handedness on negative-determinant mirrored instances.
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * normal.x + cross(c2, c0) * normal.y + cross(c0, c1) * normal.z) * det_sign;
  let n_len = length(wn);
  out.world_n = select(vec3<f32>(0.0, 0.0, 0.0), wn / n_len, n_len > 1e-6);
${tangentBlock}
  out.uv = uv;
  let has_tint = obj.params0.w > 0.0;
  out.tint = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), obj.params0, has_tint);
  return out;
}`;
}

export const KERNEL_CLUSTER_LOOKUP_WGSL = /* wgsl */ `
fn kernel_cluster_view_z_to_slice(
  view_z: f32,
  grid_z: u32,
  near_z: f32,
  log_far_over_near: f32,
) -> u32 {
  if (view_z >= -near_z || log_far_over_near <= 0.0) {
    return 0u;
  }
  let slice = floor(log(-view_z / near_z) / log_far_over_near * f32(grid_z));
  let u_slice = u32(max(slice, 0.0));
  if (u_slice >= grid_z) {
    return grid_z - 1u;
  }
  return u_slice;
}

fn kernel_cluster_cell_range(pixel: vec2<f32>, world_pos: vec3<f32>) -> vec2<u32> {
  let _unused_pixel = pixel;
  let gx = s_cluster_data[0u];
  let gy = s_cluster_data[1u];
  let gz = s_cluster_data[2u];
  let near_z = bitcast<f32>(s_cluster_data[4u]);
  let log_far = bitcast<f32>(s_cluster_data[6u]);
  let grid_word_offset = s_cluster_data[7u];
  let clip = u_view.view_proj * vec4<f32>(world_pos, 1.0);
  let inv_w = 1.0 / max(abs(clip.w), 1e-6);
  let ndc_x = clamp(clip.x * inv_w, -1.0, 1.0);
  let ndc_y = clamp(clip.y * inv_w, -1.0, 1.0);
  let view_z = (u_view.view_mat * vec4<f32>(world_pos, 1.0)).z;
  let cx = clamp(u32(max(floor((ndc_x * 0.5 + 0.5) * f32(gx)), 0.0)), 0u, gx - 1u);
  let cy = clamp(u32(max(floor((ndc_y * 0.5 + 0.5) * f32(gy)), 0.0)), 0u, gy - 1u);
  let cz = kernel_cluster_view_z_to_slice(view_z, gz, near_z, log_far);
  let cell = cz * gy * gx + cy * gx + cx;
  let base = grid_word_offset + cell * 2u;
  return vec2<u32>(s_cluster_data[base], s_cluster_data[base + 1u]);
}
`;

export const KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL = /* wgsl */ `fn kernel_light_in_range(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> bool {
  return true;
}
fn kernel_light_modulation(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(1.0);
}
fn kernel_cloud_shadow(to_light: vec3<f32>, world_pos: vec3<f32>) -> f32 {
  return 1.0;
}
fn kernel_light_function_uv(light_index: u32, uv: vec2<f32>) -> vec3<f32> {
  return vec3<f32>(1.0);
}`;

/**
 * Replacement for {@link KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL} on an executor whose mesh-scene
 * group carries the light-function atlas and light-modifier bindings (8 to 13). `wgsl` supplies
 * the projection helpers the modulation calls.
 */
export function kernelSceneLightModulationWgsl(wgsl: string): string {
  return /* wgsl */ `${wgsl}
@group(2) @binding(8) var t_light_function_atlas: texture_2d<f32>;
@group(2) @binding(9) var<storage, read> s_light_function_info: array<LightFunctionAtlasLightInfo>;
struct SceneLightModifier {
  axis_x: vec4<f32>,
  axis_y: vec4<f32>,
  projection: vec4<f32>,
  slices: vec4<u32>,
};
@group(2) @binding(10) var t_light_ies: texture_2d_array<f32>;
@group(2) @binding(11) var t_light_cookie: texture_2d_array<f32>;
@group(2) @binding(12) var<storage, read> s_light_modifiers: array<SceneLightModifier>;
@group(2) @binding(13) var s_light_modifier: sampler;
@group(2) @binding(15) var t_cloud_shadow: texture_2d<f32>;
// Beer-Lambert transmittance of the cloud layer toward the light it shadows, at a surface point.
// The map column is (front depth km, mean extinction per m, total optical depth); see
// forgeax_cloud::shadow in the shader package, whose receiver this follows.
fn kernel_cloud_shadow(to_light: vec3<f32>, world_pos: vec3<f32>) -> f32 {
  let strength = u_view.cloud_shadow_up.w;
  let map_dir = u_view.cloud_shadow_dir.xyz;
  if (strength <= 0.0 || dot(to_light, map_dir) < 0.999) {
    return 1.0;
  }
  let offset = world_pos - u_view.cloud_shadow_origin.xyz;
  let uv = vec2<f32>(dot(offset, u_view.cloud_shadow_right.xyz), dot(offset, u_view.cloud_shadow_up.xyz))
    / u_view.cloud_shadow_origin.w + vec2<f32>(0.5);
  if (any(uv < vec2<f32>(0.0)) || any(uv > vec2<f32>(1.0))) {
    return 1.0;
  }
  let dims = vec2<i32>(textureDimensions(t_cloud_shadow));
  let texel = uv * vec2<f32>(dims) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(texel));
  let frac = fract(texel);
  let last = dims - vec2<i32>(1);
  let a = textureLoad(t_cloud_shadow, clamp(base, vec2<i32>(0), last), 0).xyz;
  let b = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), last), 0).xyz;
  let c = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), last), 0).xyz;
  let d = textureLoad(t_cloud_shadow, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), last), 0).xyz;
  // 65024 in the first lane marks a column the map could not encode: no occlusion known.
  if (max(max(a.x, b.x), max(c.x, d.x)) >= 65024.0) {
    return 1.0;
  }
  let column = mix(mix(a, b, frac.x), mix(c, d, frac.x), frac.y);
  let depth_m = clamp(dot(offset, -map_dir), 0.0, max(u_view.cloud_shadow_right.w, 0.0));
  let path_m = max(0.0, depth_m - column.x * 1000.0);
  let tau = min(column.z, column.y * path_m);
  return mix(1.0, exp(-tau), clamp(strength, 0.0, 1.0));
}
fn kernel_light_function(light_index: u32, world_pos: vec3<f32>) -> vec3<f32> {
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_function_info)) {
    return vec3<f32>(1.0);
  }
  let info = s_light_function_info[index];
  if (info.worldToLight[3].w == 0.0) {
    return vec3<f32>(1.0);
  }
  let atlas = s_light_function_info[0].params;
  return evaluateLightFunctionInfo(
    info, world_pos, u_view.camera_pos_exposure.xyz,
    t_light_function_atlas, s_env_cube, atlas.x, u32(atlas.y),
  );
}
fn kernel_light_in_range(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> bool {
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_modifiers)) { return true; }
  let inv_range_sq = s_light_modifiers[index].projection.z;
  if (inv_range_sq <= 0.0) { return true; }
  let outgoing = world_pos - light.position_range.xyz;
  return dot(outgoing, outgoing) * inv_range_sq < 1.0;
}
fn kernel_light_function_uv(light_index: u32, uv: vec2<f32>) -> vec3<f32> {
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_function_info)) {
    return vec3<f32>(1.0);
  }
  let info = s_light_function_info[index];
  if (info.worldToLight[3].w == 0.0) {
    return vec3<f32>(1.0);
  }
  let atlas = s_light_function_info[0].params;
  let min_uv = decodeLightFunctionMinUv(info);
  let atlas_uv = min_uv + clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0)) * atlas.x;
  let raw = textureSampleLevel(t_light_function_atlas, s_env_cube, atlas_uv, 0.0);
  return decodeLightFunctionSample(raw, u32(atlas.y));
}
fn kernel_light_modulation(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  let color = kernel_light_function(light_index, world_pos);
  let index = light_index + 1u;
  if (index >= arrayLength(&s_light_modifiers)) { return color; }
  let modifier = s_light_modifiers[index];
  let ies_slice = modifier.slices.x;
  let cookie_slice = modifier.slices.y;
  if (ies_slice == 0u && cookie_slice == 0u && modifier.projection.z == 0.0) { return color; }
  let outgoing = world_pos - light.position_range.xyz;
  if (dot(outgoing, outgoing) <= 1e-12) { return color; }
  let kind = light.flags_meta.x;
  var ies = 1.0;
  var cookie = vec3<f32>(1.0);
  let direction = select(
    lightModifierLocalDirection(outgoing, modifier.axis_x.xyz, modifier.axis_y.xyz),
    spotModifierLocalDirection(outgoing, light.direction_intensity.xyz, modifier.projection.x),
    kind == 2u,
  );
  if (ies_slice > 0u) {
    ies = sampleIesTexture(t_light_ies, s_light_modifier, direction, ies_slice - 1u);
  }
  if (cookie_slice > 0u) {
    if (kind == 2u) {
      cookie = sampleSpotCookieTexture(t_light_cookie, s_light_modifier, direction, light.color_outer_cos.w, modifier.projection.y, cookie_slice - 1u);
    } else if (kind == 3u) {
      let front = cross(modifier.axis_x.xyz, modifier.axis_y.xyz);
      let dist_to_plane = max(dot(front, outgoing), 1e-4);
      let hw = max(modifier.axis_x.w, 1e-4);
      let hh = max(modifier.axis_y.w, 1e-4);
      let uv = vec2<f32>(
        0.5 + 0.5 * dot(modifier.axis_x.xyz, outgoing) / hw,
        0.5 - 0.5 * dot(modifier.axis_y.xyz, outgoing) / hh,
      );
      let footprint = dist_to_plane * inverseSqrt(max(hw * hh, 1e-8));
      let level = clamp(log2(max(footprint, 1e-8)) + 6.0, 0.0, 8.0);
      let fine = floor(level);
      let coarse = min(fine + 1.0, 8.0);
      let b0 = 0.5 / max(256.0 / exp2(fine), 1.0);
      let b1 = 0.5 / max(256.0 / exp2(coarse), 1.0);
      let s0 = textureSampleLevel(t_light_cookie, s_light_modifier, clamp(uv, vec2<f32>(b0), vec2<f32>(1.0 - b0)), cookie_slice - 1u, fine).rgb;
      let s1 = textureSampleLevel(t_light_cookie, s_light_modifier, clamp(uv, vec2<f32>(b1), vec2<f32>(1.0 - b1)), cookie_slice - 1u, coarse).rgb;
      cookie = max(mix(s0, s1, level - fine), vec3<f32>(0.0));
    }
  }
  let range_term = dot(outgoing, outgoing) * modifier.projection.z;
  let range_factor = clamp(1.0 - range_term * range_term, 0.0, 1.0);
  return color * ies * cookie * range_factor * range_factor;
}`;
}

export interface KernelPbrLightingOptions {
  /** Emit Wave D 3-typed-array shadow sampling (`t_shadow_csm`, `t_shadow_spot`, gated `t_shadow_point`) + Heitz 64x64 LTC LUTs. */
  readonly typedShadowArrays?: boolean | undefined;
  /** Include `@group(2) @binding(23) t_shadow_point` cube-array sampling (default `true`). */
  readonly pointShadow?: boolean | undefined;
  /** Use 4-tap manual `textureLoad` bilinear filtering for `64x64 rgba16float` LTC LUTs (`!float16Filterable`). */
  readonly ltcManualBilinear?: boolean | undefined;
  /** Sampler identifier for hardware-filtered LTC LUT lookups (default `'s_env_cube'`). */
  readonly ltcSamplerIdent?: string | undefined;
  /** Use 4-tap manual `textureLoad` compare on `texture_depth_2d_array` for GLES compatibility. */
  readonly manualCompare2dArray?: boolean | undefined;
}

export function kernelPbrLighting(
  compare: 'textureSampleCompareLevel' | 'textureSampleCompare',
  options?: KernelPbrLightingOptions,
): string {
  if (options?.typedShadowArrays === true) {
    const typedShadows = kernelReverseZTypedShadowWgsl({
      compare,
      pointShadow: options.pointShadow !== false,
      manualCompare2dArray: options.manualCompare2dArray === true,
    });
    const ltcWgsl = kernelLtcRectAreaWgsl({
      manualBilinear: options.ltcManualBilinear === true,
      samplerIdent: options.ltcSamplerIdent ?? 's_env_cube',
    });
    const solarWgsl = kernelSolarTransmittanceWgsl('u_view');
    return /* wgsl */ `${KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL}
${typedShadows}
${KERNEL_WGSL_PBR_BRDF}
${ltcWgsl}
${solarWgsl}`;
  }
  return /* wgsl */ `${KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL}

fn lightingChannelsMatch(light_mask: u32, receiver_mask: u32) -> bool {
  return (light_mask & receiver_mask) != 0u;
}

const SHADOW_VOGEL_OFFSETS = array<vec2<f32>, 5>(
  vec2<f32>(0.3162277660, 0.0000000000),
  vec2<f32>(-0.4038735677, 0.3699812715),
  vec2<f32>(0.0618193228, -0.7043992982),
  vec2<f32>(0.5090564736, 0.6639740256),
  vec2<f32>(-0.9341812369, -0.1652435071),
);

const SHADOW_PCSS_DISK_OFFSETS = array<vec2<f32>, 32>(
  vec2<f32>(-0.326, -0.945), vec2<f32>(0.236, -0.873), vec2<f32>(0.891, -0.404), vec2<f32>(-0.761, -0.581),
  vec2<f32>(0.612, 0.146), vec2<f32>(-0.148, 0.514), vec2<f32>(-0.527, -0.109), vec2<f32>(0.074, 0.911),
  vec2<f32>(-0.944, 0.238), vec2<f32>(0.444, -0.736), vec2<f32>(0.707, 0.641), vec2<f32>(-0.184, -0.342),
  vec2<f32>(0.318, 0.382), vec2<f32>(-0.638, 0.526), vec2<f32>(0.955, -0.083), vec2<f32>(-0.401, 0.816),
  vec2<f32>(-0.083, -0.632), vec2<f32>(0.539, -0.262), vec2<f32>(-0.735, -0.168), vec2<f32>(0.162, 0.719),
  vec2<f32>(-0.841, 0.003), vec2<f32>(0.791, 0.332), vec2<f32>(-0.291, -0.791), vec2<f32>(0.021, -0.224),
  vec2<f32>(0.386, 0.799), vec2<f32>(-0.558, 0.134), vec2<f32>(0.638, -0.555), vec2<f32>(-0.189, 0.957),
  vec2<f32>(-0.977, -0.117), vec2<f32>(0.271, 0.589), vec2<f32>(0.819, -0.719), vec2<f32>(-0.472, -0.409),
);

${DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL}

fn shadow_vogel_rotation(pixel: vec2<f32>) -> vec2<f32> {
  let noise = fract(52.9829189 * fract(dot(pixel, vec2<f32>(0.06711056, 0.00583715))));
  let angle = noise * 6.28318530718;
  return vec2<f32>(cos(angle), sin(angle));
}

// Isidoro 2006 receiver-plane depth gradient (d_ndc_z / d_tile_uv) in Standard-Z [0, 1].
fn calc_receiver_plane_gradient(cascade_idx: u32, n: vec3<f32>) -> vec2<f32> {
  let m = u_view.cascade_vp[cascade_idx];
  let r0 = vec3<f32>(m[0].x, m[1].x, m[2].x);
  let r1 = vec3<f32>(m[0].y, m[1].y, m[2].y);
  let r2 = vec3<f32>(m[0].z, m[1].z, m[2].z);
  let sx = length(r0);
  let sy = length(r1);
  let sz = length(r2);
  if (!(sx > 1e-6 && sy > 1e-6 && sz > 1e-6)) {
    return vec2<f32>(0.0);
  }
  let nz = dot(r2, n) / sz;
  let num = vec2<f32>(
    -2.0 * dot(r0, n) * sz / (sx * sx),
    2.0 * dot(r1, n) * sz / (sy * sy),
  );
  let denom = max(abs(nz), length(vec3<f32>(num, nz)) * 0.0872665);
  if (!(denom > 1e-6)) {
    return vec2<f32>(0.0);
  }
  return num * select(-1.0, 1.0, nz >= 0.0) / denom;
}

${
  compare === 'textureSampleCompareLevel'
    ? `fn shadow_dir_point_compare(
  texel_coord: vec2<i32>,
  origin_px: vec2<f32>,
  depth: f32,
  grad_px: vec2<f32>,
) -> f32 {
  let center_px = vec2<f32>(texel_coord) + vec2<f32>(0.5);
  let plane_dz = dot(grad_px, center_px - origin_px);
  let ref_d = clamp(depth + max(0.0, plane_dz), 0.0, 1.0);
  let stored = textureLoad(t_shadow, texel_coord, 0);
  return select(0.0, 1.0, ref_d > stored || stored <= 0.0);
}

fn shadow_dir_pcss(
  origin_px: vec2<f32>,
  cascade_idx: u32,
  biased_depth: f32,
  grad_px: vec2<f32>,
  tile_lo_px: vec2<f32>,
  tile_hi_px: vec2<f32>,
  world_texel: f32,
  depth_span: f32,
  profile: u32,
) -> f32 {
  let base_texel = vec2<i32>(floor(origin_px));
  let hash = u32(max(base_texel.x, 0)) * 1664525u + u32(max(base_texel.y, 0)) * 1013904223u + (cascade_idx + 1u) * 374761393u;
  let angle = f32(hash % 6283u) * 0.001;
  let cs = cos(angle);
  let sn = sin(angle);
  let raw_radius = select(2.0, 3.0, profile == 5u);
  let raw_taps = select(8u, 16u, profile == 5u);
  let compare_taps = select(16u, 32u, profile == 5u);
  let lo_i = vec2<i32>(tile_lo_px) + vec2<i32>(1);
  let hi_i = max(lo_i, vec2<i32>(tile_hi_px) - vec2<i32>(1));
  var blocker_depth = 0.0;
  var blocker_count = 0u;
  var compare_radius = 0.5;
  var lit_sum = 0.0;
  for (var s = 0u; s < raw_taps + compare_taps; s = s + 1u) {
    if (s == raw_taps) {
      if (blocker_count == 0u) { return 1.0; }
      let avg_blocker = blocker_depth / f32(blocker_count);
      let world_dist = max(0.0, avg_blocker - biased_depth) * depth_span;
      let tan_radius = select(0.00872665, u_view.shadow_pcss_params.x, u_view.shadow_pcss_params.x > 0.0);
      let max_penumbra = select(4.0, u_view.shadow_pcss_params.y, u_view.shadow_pcss_params.y > 0.0);
      let penumbra = clamp(world_dist * tan_radius / max(world_texel, 1e-6), 0.0, max_penumbra);
      compare_radius = max(0.5, penumbra);
    }
    let is_raw = s < raw_taps;
    let idx = select(s - raw_taps, s, is_raw);
    let rad = select(compare_radius, raw_radius, is_raw);
    let pt = SHADOW_PCSS_DISK_OFFSETS[idx];
    let off = vec2<f32>(pt.x * cs - pt.y * sn, pt.x * sn + pt.y * cs) * rad;
    let tap_i = clamp(base_texel + vec2<i32>(round(off)), lo_i, hi_i);
    let tap_center = vec2<f32>(tap_i) + vec2<f32>(0.5);
    let plane_dz = dot(grad_px, tap_center - origin_px);
    if (is_raw) {
      let raw_d = textureLoad(t_shadow, tap_i, 0);
      let corr_d = raw_d - max(0.0, plane_dz);
      if (raw_d > 0.0 && raw_d <= 1.0 && corr_d > biased_depth) {
        blocker_depth = blocker_depth + corr_d;
        blocker_count = blocker_count + 1u;
      }
    } else {
      let tap_ref = clamp(biased_depth + max(0.0, plane_dz), 0.0, 1.0);
      let stored = textureLoad(t_shadow, tap_i, 0);
      lit_sum = lit_sum + select(0.0, 1.0, tap_ref > stored || stored <= 0.0);
    }
  }
  return lit_sum / f32(compare_taps);
}`
    : ''
}
fn decode_light_shadow_params(extra: vec4<f32>) -> vec3<f32> {
  if (extra.z < -0.5) {
    let packed = u32(round(-extra.z) - 1.0);
    let sh_int = f32(packed & 511u) * (1.0 / 511.0);
    let nbias = f32(packed >> 9u) * 0.0001;
    return vec3<f32>(sh_int, extra.w, nbias);
  }
  return vec3<f32>(clamp(extra.z, 0.0, 1.0), u_view.ground_color_bias.w, u_view.clip_meta.y);
}

fn sample_cascade_pcf(
  cascade_idx: u32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  pixel_xy: vec2<f32>,
  is_directional: bool,
  depth_bias: f32,
  normal_bias: f32,
) -> vec2<f32> {
  let render_flags = u_view.view_flags.x;
  let raw_profile = render_flags & 0xfu;
  let filter_profile = select(raw_profile, 6u, raw_profile == 0u);
  let projected_receiver = is_directional && (render_flags & 2048u) != 0u && filter_profile == 6u;
  let effective_normal_bias = select(normal_bias, 0.0, projected_receiver);
  let shadow_clip = u_view.cascade_vp[cascade_idx] * vec4<f32>(world_pos + n * effective_normal_bias, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  let rect = u_view.cascade_atlas_rect[cascade_idx];
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect.xy + texel * 1.5;
  let max_uv = rect.xy + rect.zw - texel * 1.5;
  let atlas_uv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let cmp_depth = shadow_ndc.z + depth_bias;
  if (!is_directional) {
    let base_d = clamp(cmp_depth, 0.0, 1.0);
    let c_off_x = vec2<f32>(texel.x, 0.0);
    let c_off_y = vec2<f32>(0.0, texel.y);
    var s_sum = ${compare}(t_shadow, s_shadow, atlas_uv, base_d);
    s_sum = s_sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + c_off_x, min_uv, max_uv), base_d);
    s_sum = s_sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - c_off_x, min_uv, max_uv), base_d);
    s_sum = s_sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + c_off_y, min_uv, max_uv), base_d);
    s_sum = s_sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - c_off_y, min_uv, max_uv), base_d);
    return vec2<f32>(s_sum * 0.2, select(0.0, 1.0, in_bounds));
  }
  let use_plane_grad = (render_flags & 16u) == 0u && !projected_receiver;
  let grad = select(vec2<f32>(0.0), calc_receiver_plane_gradient(cascade_idx, n), use_plane_grad);
  let inv_rect = vec2<f32>(1.0) / max(rect.zw, vec2<f32>(1e-5));
  let tile_texel = texel * inv_rect;
  let atlas_dims = vec2<f32>(textureDimensions(t_shadow, 0));
  let tile_origin_px = floor(rect.xy * atlas_dims + vec2<f32>(0.5));
  let tile_size_px = max(floor(rect.zw * atlas_dims + vec2<f32>(0.5)), vec2<f32>(1.0));
  let tile_lo_px = tile_origin_px;
  let tile_hi_px = tile_origin_px + tile_size_px - vec2<f32>(1.0);
  let grad_px = grad / tile_size_px;
  let origin_px = atlas_uv * atlas_dims;
  // Directional shadow raster applies directionalShadowCasterBias on casters (gated by
  // !constantBias so Three.js constant-bias mode stays unbiased). In receiverPlane mode,
  // share that automatic caster budget with any authored normalBias so they never double-stack.
  let m_sh = u_view.cascade_vp[cascade_idx];
  let r0_sh = vec3<f32>(m_sh[0].x, m_sh[1].x, m_sh[2].x);
  let r2_sh = vec3<f32>(m_sh[0].z, m_sh[1].z, m_sh[2].z);
  let sx_sh = max(length(r0_sh), 1e-6);
  let sz_sh = max(length(r2_sh), 1e-6);
  let world_texel = (2.0 / sx_sh) / tile_size_px.x;
  let depth_span = 1.0 / sz_sh;
  let abs_nz_sh = abs(dot(r2_sh, n)) / sz_sh;
  let caster_bias = directionalShadowCasterBias(abs_nz_sh, world_texel, depth_span);
  let normal_sep = select(
    0.0,
    effective_normal_bias * sz_sh / max(abs_nz_sh, 1e-4),
    abs_nz_sh > 1e-4 && effective_normal_bias > 0.0,
  );
  let bias_overlap = select(0.0, min(caster_bias, normal_sep), use_plane_grad);
  let base_depth = clamp(cmp_depth - bias_overlap, 0.0, 1.0);
  let tile_min_uv = (tile_lo_px + vec2<f32>(0.5)) / atlas_dims;
  let tile_max_uv = (tile_hi_px + vec2<f32>(0.5)) / atlas_dims;
${
  compare === 'textureSampleCompareLevel'
    ? `  if (filter_profile == 4u || filter_profile == 5u) {
    let lit = shadow_dir_pcss(
      origin_px,
      cascade_idx,
      base_depth,
      grad_px,
      tile_lo_px,
      tile_hi_px,
      world_texel,
      depth_span,
      filter_profile,
    );
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  if (filter_profile == 1u && !use_plane_grad) {
    let lit = ${compare}(t_shadow, s_shadow, (floor(origin_px) + vec2<f32>(0.5)) / atlas_dims, base_depth);
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  if (filter_profile == 7u) {
    let phase = fract(origin_px + vec2<f32>(0.5));
    let base_i = vec2<i32>(floor(origin_px + vec2<f32>(0.5)));
    let wx = vec4<f32>(1.0 - phase.x, 1.0, 1.0, phase.x);
    let wy = vec4<f32>(1.0 - phase.y, 1.0, 1.0, phase.y);
    let lo_i = vec2<i32>(tile_lo_px);
    let hi_i = vec2<i32>(tile_hi_px);
    var sum_s = 0.0;
    for (var s = 0u; s < 16u; s = s + 1u) {
      let sx = i32(s & 3u);
      let sy = i32(s >> 2u);
      let tc = clamp(base_i + vec2<i32>(sx - 2, sy - 2), lo_i, hi_i);
      sum_s = sum_s + shadow_dir_point_compare(tc, origin_px, base_depth, grad_px) * wx[sx] * wy[sy];
    }
    return vec2<f32>(sum_s / 9.0, select(0.0, 1.0, in_bounds));
  }
  // Unify profile 1 (1-tap plane), profile 2 (3x3), profile 3 (5x5), projected 5-tap Vogel,
  // and default 5-tap Vogel into one dynamic-bound tap loop so compilers do not unroll 45 copies
  // of the 4-texel bilinear plane-compare body into every caller.
  let transition = max(0.00001, 2.5 * world_texel / max(depth_span, 0.00001));
  let smooth_scale = select(0.0, mix(0.1, 1.0, clamp(abs_nz_sh, 0.0, 1.0)) / transition, projected_receiver);
  let rot = shadow_vogel_rotation(pixel_xy);
  var tap_count: u32 = 5u;
  var grid_side: u32 = 0u;
  var grid_half: i32 = 0;
  var grid_step = texel;
  if (filter_profile == 1u) {
    tap_count = 1u;
  } else if (filter_profile == 2u) {
    tap_count = 9u;
    grid_side = 3u;
    grid_half = 1;
  } else if (filter_profile == 3u) {
    tap_count = 25u;
    grid_side = 5u;
    grid_half = 2;
    grid_step = texel * select(1.0, 0.5, use_plane_grad);
  }
  var sum_t = 0.0;
  for (var ti = 0u; ti < tap_count; ti = ti + 1u) {
    var off = vec2<f32>(0.0);
    if (grid_side > 0u) {
      let gx = i32(ti % grid_side) - grid_half;
      let gy = i32(ti / grid_side) - grid_half;
      off = vec2<f32>(f32(gx), f32(gy)) * grid_step;
    } else if (tap_count > 1u) {
      let pt = SHADOW_VOGEL_OFFSETS[ti];
      off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    }
    let tap_uv = clamp(atlas_uv + off, tile_min_uv, tile_max_uv);
    let pos = tap_uv * atlas_dims - vec2<f32>(0.5);
    let base_p = floor(pos);
    let phase_p = fract(pos);
    let lo_p = clamp(base_p, tile_lo_px, tile_hi_px);
    let hi_p = clamp(base_p + vec2<f32>(1.0), tile_lo_px, tile_hi_px);
    let stored = vec4<f32>(
      textureLoad(t_shadow, vec2<i32>(lo_p), 0),
      textureLoad(t_shadow, vec2<i32>(vec2<f32>(hi_p.x, lo_p.y)), 0),
      textureLoad(t_shadow, vec2<i32>(vec2<f32>(lo_p.x, hi_p.y)), 0),
      textureLoad(t_shadow, vec2<i32>(hi_p), 0),
    );
    let x_p = vec4<f32>(lo_p.x, hi_p.x, lo_p.x, hi_p.x) + vec4<f32>(0.5);
    let y_p = vec4<f32>(lo_p.y, lo_p.y, hi_p.y, hi_p.y) + vec4<f32>(0.5);
    let plane = grad_px.x * (x_p - vec4<f32>(origin_px.x)) + grad_px.y * (y_p - vec4<f32>(origin_px.y));
    let reference = clamp(vec4<f32>(base_depth) + max(vec4<f32>(0.0), plane), vec4<f32>(0.0), vec4<f32>(1.0));
    let lit_hard = select(vec4<f32>(0.0), vec4<f32>(1.0), (reference > stored) | (stored <= vec4<f32>(0.0)));
    let lit_proj = select(
      clamp(vec4<f32>(1.0) + (reference - stored) * smooth_scale, vec4<f32>(0.0), vec4<f32>(1.0)),
      vec4<f32>(1.0),
      stored <= vec4<f32>(0.0),
    );
    let lit_v = select(lit_hard, lit_proj, smooth_scale > 0.0);
    let weights = vec4<f32>(
      (1.0 - phase_p.x) * (1.0 - phase_p.y),
      phase_p.x * (1.0 - phase_p.y),
      (1.0 - phase_p.x) * phase_p.y,
      phase_p.x * phase_p.y,
    );
    sum_t = sum_t + dot(lit_v, weights);
  }
  return vec2<f32>(sum_t / f32(tap_count), select(0.0, 1.0, in_bounds));`
    : `  if (filter_profile == 1u) {
    let lit = ${compare}(t_shadow, s_shadow, atlas_uv, base_depth);
    return vec2<f32>(lit, select(0.0, 1.0, in_bounds));
  }
  let rot = shadow_vogel_rotation(pixel_xy);
  var sum_v = 0.0;
  for (var vi = 0u; vi < 5u; vi = vi + 1u) {
    let pt = SHADOW_VOGEL_OFFSETS[vi];
    let off = vec2<f32>(pt.x * rot.x - pt.y * rot.y, pt.x * rot.y + pt.y * rot.x) * texel;
    let tap_uv = clamp(atlas_uv + off, tile_min_uv, tile_max_uv);
    let plane_dz = dot(grad, (tap_uv - atlas_uv) * inv_rect);
    let tap_d = clamp(base_depth + max(0.0, plane_dz), 0.0, 1.0);
    sum_v = sum_v + ${compare}(t_shadow, s_shadow, tap_uv, tap_d);
  }
  return vec2<f32>(sum_v * 0.2, select(0.0, 1.0, in_bounds));`
}
}

// Perspective Isidoro 2006 receiver-plane depth gradient (d_ndc_z / d_tile_uv) in Forward-Z [0, 1].
// Returns (dz/du, dz/dv, |d(ndc_z)/d(world_normal)|) for arbitrary perspective/ortho VP matrices.
fn calc_spot_receiver_plane_gradient(
  m: mat4x4<f32>,
  shadow_clip: vec4<f32>,
  shadow_ndc: vec3<f32>,
  n: vec3<f32>,
) -> vec3<f32> {
  let inv_w = 1.0 / max(abs(shadow_clip.w), 1e-5);
  let r0 = vec3<f32>(m[0].x, m[1].x, m[2].x);
  let r1 = vec3<f32>(m[0].y, m[1].y, m[2].y);
  let r2 = vec3<f32>(m[0].z, m[1].z, m[2].z);
  let r3 = vec3<f32>(m[0].w, m[1].w, m[2].w);
  let grad_u = (r0 - shadow_ndc.x * r3) * (0.5 * inv_w);
  let grad_v = -(r1 - shadow_ndc.y * r3) * (0.5 * inv_w);
  let grad_z = (r2 - shadow_ndc.z * r3) * inv_w;
  let nz_scale = abs(dot(grad_z, n));
  let uv_cross = cross(grad_u, grad_v);
  let det_n = dot(uv_cross, n);
  let uv_cross_len = length(uv_cross);
  if (!(uv_cross_len > 1e-12)) {
    return vec3<f32>(0.0, 0.0, nz_scale);
  }
  let num = vec2<f32>(
    dot(cross(grad_v, n), grad_z),
    dot(cross(n, grad_u), grad_z),
  );
  // Clamp grazing denominator symmetrically to sin(5 deg) = 0.0872665 to prevent infinite slope bias.
  let denom = max(abs(det_n), uv_cross_len * 0.0872665);
  let grad_uv = num * select(-1.0, 1.0, det_n >= 0.0) / denom;
  return vec3<f32>(grad_uv, nz_scale);
}

fn sample_spot_shadow_pcf(
  spot_idx: u32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  l_dir: vec3<f32>,
  depth_bias: f32,
  normal_bias: f32,
) -> vec2<f32> {
  let m_spot = u_view.spot_shadow_vp[spot_idx];
  let shadow_clip = m_spot * vec4<f32>(world_pos + n * normal_bias, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = shadow_clip.w > 1e-5 &&
    tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  let rect = u_view.spot_shadow_atlas_rect[spot_idx];
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect.xy + texel * 1.5;
  let max_uv = rect.xy + rect.zw - texel * 1.5;
  let atlas_uv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let inv_rect = vec2<f32>(1.0) / max(rect.zw, vec2<f32>(1e-5));
  let tile_texel = texel * inv_rect;
  let use_plane_grad = (u_view.view_flags.x & 16u) == 0u;
  // Replicate UE5 ComputeDepthBiasDirectionalSpot slope scaling + Isidoro perspective receiver-plane gradient.
  // Shadow raster pass runs with zero hardware depthBiasSlopeScale to preserve constant-bias compatibility.
  let grad_info = select(
    vec3<f32>(0.0),
    calc_spot_receiver_plane_gradient(m_spot, shadow_clip, shadow_ndc, n),
    use_plane_grad,
  );
  let grad = grad_info.xy;
  let nz_scale = grad_info.z;
  let texel_dz = max(abs(grad.x) * tile_texel.x, abs(grad.y) * tile_texel.y);
  let nol = abs(dot(l_dir, n));
  let ue_slope = clamp(sqrt(max(1.0 - nol * nol, 0.0)) / max(nol, 1e-4), 0.0, 2.0);
  let slope_sep = max(2.0 * texel_dz, (0.75 + 0.75 * ue_slope) * texel_dz + 0.00015 * (1.0 + ue_slope));
  let normal_sep = select(0.0, normal_bias * nz_scale, normal_bias > 0.0);
  let cmp_depth = shadow_ndc.z + depth_bias;
  let receiver_slope_bias = select(0.0, max(slope_sep - normal_sep, 0.0), use_plane_grad);
  let base_depth = clamp(cmp_depth + receiver_slope_bias, 0.0, 1.0);
  let c_off_x = vec2<f32>(texel.x, 0.0);
  let c_off_y = vec2<f32>(0.0, texel.y);
  let u0 = atlas_uv;
  let u1 = clamp(atlas_uv + c_off_x, min_uv, max_uv);
  let u2 = clamp(atlas_uv - c_off_x, min_uv, max_uv);
  let u3 = clamp(atlas_uv + c_off_y, min_uv, max_uv);
  let u4 = clamp(atlas_uv - c_off_y, min_uv, max_uv);
  var sum = ${compare}(t_shadow, s_shadow, u0, base_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, u1, clamp(base_depth + max(0.0, dot(grad, (u1 - atlas_uv) * inv_rect)), 0.0, 1.0));
  sum = sum + ${compare}(t_shadow, s_shadow, u2, clamp(base_depth + max(0.0, dot(grad, (u2 - atlas_uv) * inv_rect)), 0.0, 1.0));
  sum = sum + ${compare}(t_shadow, s_shadow, u3, clamp(base_depth + max(0.0, dot(grad, (u3 - atlas_uv) * inv_rect)), 0.0, 1.0));
  sum = sum + ${compare}(t_shadow, s_shadow, u4, clamp(base_depth + max(0.0, dot(grad, (u4 - atlas_uv) * inv_rect)), 0.0, 1.0));
  return vec2<f32>(sum * 0.2, select(0.0, 1.0, in_bounds));
}

fn sample_point_shadow_pcf(
  base_slot: u32,
  light_pos: vec3<f32>,
  near_z: f32,
  far_z: f32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
  depth_bias: f32,
  normal_bias: f32,
) -> f32 {
  let ecs_bias_mode = u_view.point_shadow_bias.z > 0.5;
  var d = (world_pos + n * normal_bias) - light_pos;
  if (ecs_bias_mode) {
    let raw_to_light = light_pos - world_pos;
    let raw_dist = max(length(raw_to_light), 1e-4);
    let l_dir = raw_to_light / raw_dist;
    let cols_f = max(f32(max(u32(u_view.shadow_atlas_meta.z + 0.5), 1u)), 1.0);
    let face_res = max((1.0 / cols_f) / max(u_view.shadow_atlas_meta.x, 1e-6), 1.0);
    let normal_scale = select(2.0 * raw_dist / face_res, 1.0, u_view.point_shadow_bias.w > 0.5);
    let normal_off = n * (normal_bias * normal_scale);
    let depth_off = l_dir * min(max(depth_bias, 0.0), max(raw_dist - near_z * 0.5, 0.0));
    d = (world_pos + normal_off + depth_off) - light_pos;
  }
  let ad = abs(d);
  var face: u32 = 0u;
  var z_eye: f32 = 1.0;
  var ndc_xy = vec2<f32>(0.0);
  if (ad.x >= ad.y && ad.x >= ad.z) {
    if (d.x >= 0.0) {
      face = 0u;
      z_eye = d.x;
      ndc_xy = vec2<f32>(d.z, d.y) / z_eye;
    } else {
      face = 1u;
      z_eye = -d.x;
      ndc_xy = vec2<f32>(-d.z, d.y) / z_eye;
    }
  } else if (ad.y >= ad.x && ad.y >= ad.z) {
    if (d.y >= 0.0) {
      face = 2u;
      z_eye = d.y;
      ndc_xy = vec2<f32>(d.x, d.z) / z_eye;
    } else {
      face = 3u;
      z_eye = -d.y;
      ndc_xy = vec2<f32>(d.x, -d.z) / z_eye;
    }
  } else {
    if (d.z >= 0.0) {
      face = 4u;
      z_eye = d.z;
      ndc_xy = vec2<f32>(-d.x, d.y) / z_eye;
    } else {
      face = 5u;
      z_eye = -d.z;
      ndc_xy = vec2<f32>(d.x, d.y) / z_eye;
    }
  }
  let in_range = z_eye > near_z && z_eye < far_z;
  let tile_uv = clamp(vec2<f32>(ndc_xy.x * 0.5 + 0.5, 0.5 - ndc_xy.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let slot = base_slot + face;
  let cols_u = max(u32(u_view.shadow_atlas_meta.z + 0.5), 1u);
  let cols = f32(cols_u);
  let rows = max(u_view.shadow_atlas_meta.w, 1.0);
  let col = f32(slot % cols_u);
  let row = f32(slot / cols_u);
  let rect_xy = vec2<f32>(col / cols, row / rows);
  let rect_zw = vec2<f32>(1.0 / cols, 1.0 / rows);
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect_xy + texel;
  let max_uv = rect_xy + rect_zw - texel;
  let atlas_uv = clamp(rect_xy + tile_uv * rect_zw, min_uv, max_uv);
  let safe_z = max(z_eye, near_z);
  let ndc_z = (near_z * (far_z - safe_z)) / max(safe_z * (far_z - near_z), 1e-5);
  let cmp_depth = select(clamp(ndc_z + depth_bias, 0.0, 1.0), clamp(ndc_z + 0.0005, 0.0, 1.0), ecs_bias_mode);
  var sum = ${compare}(t_shadow, s_shadow, atlas_uv, cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  return select(1.0, sum * 0.2, in_range);
}

fn eval_dir_shadow_unified(
  world_pos: vec3<f32>,
  n: vec3<f32>,
  cam_dist: f32,
  pixel_xy: vec2<f32>,
  is_primary: bool,
  fixed_slot: u32,
  depth_bias: f32,
  normal_bias: f32,
) -> f32 {
  if (u_view.light_meta.y == 0u) {
    return 1.0;
  }
  let vz_row = vec3<f32>(u_view.view_mat[0].z, u_view.view_mat[1].z, u_view.view_mat[2].z);
  let view_depth = select(
    cam_dist,
    max(-(u_view.view_mat * vec4<f32>(world_pos, 1.0)).z, 0.0),
    dot(vz_row, vz_row) >= 1e-6,
  );
  var chosen: u32 = fixed_slot;
  var cascade_count: u32 = 1u;
  var want_blend = false;
  var blend_start = 0.0;
  var split_dist = 1.0;
  if (is_primary) {
    cascade_count = max(1u, min(u_view.light_meta.w, 4u));
    chosen = cascade_count - 1u;
    if (cascade_count > 1u) {
      if (view_depth < u_view.cascade_splits.x) {
        chosen = 0u;
      } else if (cascade_count > 2u && view_depth < u_view.cascade_splits.y) {
        chosen = 1u;
      } else if (cascade_count > 3u && view_depth < u_view.cascade_splits.z) {
        chosen = 2u;
      }
    }
    let blend_frac = clamp(u_view.cascade_splits.w, 0.0, 0.5);
    var prev_dist = 0.0;
    split_dist = u_view.cascade_splits.x;
    if (chosen == 1u) {
      prev_dist = u_view.cascade_splits.x;
      split_dist = u_view.cascade_splits.y;
    } else if (chosen == 2u) {
      prev_dist = u_view.cascade_splits.y;
      split_dist = u_view.cascade_splits.z;
    }
    let span = max(split_dist - prev_dist, 1e-4);
    blend_start = split_dist - span * blend_frac;
    want_blend = blend_frac > 0.001 && chosen + 1u < cascade_count && view_depth > blend_start && view_depth <= split_dist;
  }
  var s0 = vec2<f32>(1.0, 0.0);
  var s1 = vec2<f32>(1.0, 0.0);
  var need_second = false;
  for (var pass_i: u32 = 0u; pass_i < 2u; pass_i = pass_i + 1u) {
    if (pass_i == 1u && !need_second) {
      break;
    }
    let sp = sample_cascade_pcf(
      chosen + pass_i,
      world_pos,
      n,
      pixel_xy,
      true,
      depth_bias,
      normal_bias,
    );
    if (pass_i == 0u) {
      s0 = sp;
      need_second = is_primary && chosen + 1u < cascade_count && (want_blend || s0.y <= 0.5);
    } else {
      s1 = sp;
    }
  }
  if (s0.y > 0.5) {
    if (want_blend && s1.y > 0.5) {
      let t = smoothstep(blend_start, split_dist, view_depth);
      return mix(s0.x, s1.x, t);
    }
    return s0.x;
  }
  return select(1.0, s1.x, is_primary && s1.y > 0.5);
}

fn eval_shadow(world_pos: vec3<f32>, n: vec3<f32>, cam_dist: f32, pixel_xy: vec2<f32>) -> f32 {
  return eval_dir_shadow_unified(
    world_pos,
    n,
    cam_dist,
    pixel_xy,
    true,
    0u,
    u_view.ground_color_bias.w,
    u_view.clip_meta.y,
  );
}

// Cube shadow of one light: [light index, first atlas slot, near, far], or x < 0 when it casts none.
fn point_shadow_for(light_idx: u32) -> vec4<f32> {
  for (var s: u32 = 0u; s < 4u; s = s + 1u) {
    let entry = u_view.point_shadows[s];
    if (entry.x == f32(light_idx)) {
      return entry;
    }
  }
  return vec4<f32>(-1.0, 0.0, 0.0, 0.0);
}

// Dedicated spot shadow slot [0..7] for one light, or -1 when it casts none.
fn spot_shadow_for(light_idx: u32) -> i32 {
  let want_idx = i32(light_idx);
  let a = u_view.spot_shadow_lights[0];
  if (a.x == want_idx) { return 0; }
  if (a.y == want_idx) { return 1; }
  if (a.z == want_idx) { return 2; }
  if (a.w == want_idx) { return 3; }
  let b = u_view.spot_shadow_lights[1];
  if (b.x == want_idx) { return 4; }
  if (b.y == want_idx) { return 5; }
  if (b.z == want_idx) { return 6; }
  if (b.w == want_idx) { return 7; }
  return -1;
}

${KERNEL_WGSL_PBR_BRDF}`;
}

function buildKernelPunctualShadowWgsl(typedShadowArrays: boolean): string {
  const pointCall = typedShadowArrays
    ? `let p_layer = u32(p_cast.x);
            let p_sh = sample_point_shadow_pcf(p_layer, light.position_range.xyz, p_near, p_far, _sh_world_pos, geom_n, p_bias, p_nbias, in.pos.xy);`
    : `let p_slot = u32(p_cast.y);
            let p_sh = sample_point_shadow_pcf(p_slot, light.position_range.xyz, p_near, p_far, _sh_world_pos, geom_n, p_bias, p_nbias);`;
  const spotCall = typedShadowArrays
    ? 'let sp = sample_spot_shadow_pcf(u32(spot_slot), _sh_world_pos, geom_n, l, sp_sh.y, sp_sh.z, in.pos.xy);'
    : 'let sp = sample_spot_shadow_pcf(u32(spot_slot), _sh_world_pos, geom_n, l, sp_sh.y, sp_sh.z);';
  return /* wgsl */ `
      if (atten > 0.0 && in.obj_meta.x != 0u && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        // Reconstruct pixel-center world position from clip depth to match depth-projected
        // screen shadow passes and avoid 4-bit subpixel vertex-snapping drift on software rasterizers.
        let _sh_vp = vec2<f32>(f32(u_view.view_flags.y & 0xffffu), f32((u_view.view_flags.y >> 16u) & 0xffffu));
        let _sh_uv = in.pos.xy / max(_sh_vp, vec2<f32>(1.0));
        let _sh_ndc = vec4<f32>(_sh_uv.x * 2.0 - 1.0, (1.0 - _sh_uv.y) * 2.0 - 1.0, in.pos.z, 1.0);
        let _sh_wh = u_view.inv_view_proj * _sh_ndc;
        let _sh_wp = _sh_wh.xyz / max(abs(_sh_wh.w), 1e-6) * select(-1.0, 1.0, _sh_wh.w >= 0.0);
        let _sh_px_scale = max(length(dpos_dx), length(dpos_dy));
        let _sh_use_px = _sh_vp.x > 0.5 && _sh_vp.y > 0.5 && abs(_sh_wh.w) > 1e-6 && length(_sh_wp - in.world_pos) <= max(_sh_px_scale * 0.25, 1e-4);
        let _sh_world_pos = select(in.world_pos, _sh_wp, _sh_use_px);
        if (kind == 1u) {
          let p_cast = point_shadow_for(i);
          if (p_cast.x >= 0.0) {
            let p_sh_int = clamp(extra.z, 0.0, 1.0);
            let p_near = max(p_cast.z, 0.02);
            let p_far = max(p_cast.w, p_near + 0.5);
            let p_has_bias = light.direction_intensity.z > 0.5;
            let p_bias = select(u_view.ground_color_bias.w, light.direction_intensity.x, p_has_bias);
            let p_nbias = select(0.04, max(light.direction_intensity.y, 0.0), p_has_bias);
            ${pointCall}
            atten = atten * mix(1.0, p_sh, p_sh_int);
          }
        } else if (kind == 2u) {
          let spot_slot = spot_shadow_for(i);
          if (spot_slot >= 0) {
            let sp_sh = decode_light_shadow_params(extra);
            ${spotCall}
            if (sp.y > 0.5) {
              atten = atten * mix(1.0, sp.x, sp_sh.x);
            }
          }
        }
      }`;
}

export type KernelForwardScreenMode = 'none' | 'route-a' | 'route-b';

export interface KernelPbrDirectLightingOptions {
  /** Use Wave D 3-typed-array shadow signatures (`t_shadow_csm`, `t_shadow_spot`, gated `t_shadow_point`). */
  readonly typedShadowArrays?: boolean | undefined;
  /** Evaluate RectArea lights with 64x64 Heitz LTC LUTs (`eval_rect_area_ltc_standard`). */
  readonly ltcLuts?: boolean | undefined;
  /** Fused Forward screen-surface consumption mode (`'route-a'` = `fs_forward_sun_shadow`, `'route-b'` = `fs_forward_screen`). */
  readonly forwardScreenMode?: KernelForwardScreenMode | undefined;
  /** Apply per-pixel solar transmittance on primary directional sun when `KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE` is set. */
  readonly solarTransmittance?: boolean | undefined;
}

function buildKernelRectAreaBranchWgsl(
  physical: boolean,
  extendedLights: boolean,
  ltcLuts: boolean,
): string {
  if (!physical || !extendedLights) {
    return `\n    if (kind == 0u) {`;
  }
  const rectCall = ltcLuts
    ? `eval_rect_area_ltc_standard(
        n, v, in.world_pos, base * (1.0 - transmission), f0, spec_f90, roughness, metallic,
        light.position_range.xyz, half_w, half_h, lcol, (light.flags_meta.z & 1u) != 0u,
      )`
    : `eval_rect_area_light(
        n, v, in.world_pos, base * (1.0 - transmission), f0, spec_f90, roughness, metallic, ndotv,
        light.position_range.xyz, half_w, half_h, lcol,
      )`;
  return `
    if (kind == 3u) {
      if (!kernel_light_in_range(i, light, in.world_pos)) {
        continue;
      }
      let half_w = light.direction_intensity.xyz * light.position_range.w;
      let extra_r = light.extra;
      let half_h = extra_r.xyz * extra_r.w;
      let lcol = light.color_outer_cos.rgb * light.direction_intensity.w;
      rect_color = ${rectCall};
      if (!any(rect_color > vec3<f32>(0.0))) {
        continue;
      }
    } else if (kind == 0u) {`;
}

function buildKernelDirShadowBranchWgsl(
  localShadows: boolean,
  physical: boolean,
  extendedLights: boolean,
  forwardScreenMode: KernelForwardScreenMode,
): string {
  if (!localShadows) {
    const legacyContact =
      physical && extendedLights
        ? `
      if (!contact_applied) {
        contact_applied = true;
        if ((u_view.view_flags.x & 64u) != 0u && !is_transparent && in.obj_meta.x != 0u) {
          let c_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let c_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
          atten = atten * textureLoad(t_scene_backdrop, c_px, 0).r;
        }
      }`
        : '';
    return `      if (i == shadow_idx && light.flags_meta.y != 0u) {
        let dir_sh_int = decode_light_shadow_params(light.extra).x;
        atten = mix(1.0, dir_shadow, dir_sh_int);
      } else if (
        in.obj_meta.x != 0u &&
        light.flags_meta.y != 0u &&
        light.flags_meta.z > 0u &&
        u_view.light_meta.y != 0u
      ) {
        let dir_slot = min(light.flags_meta.z - 1u, 3u);
        let dir_sh = decode_light_shadow_params(light.extra);
        let dir_sp = sample_cascade_pcf(dir_slot, in.world_pos, geom_n, in.pos.xy, true, dir_sh.y, dir_sh.z);
        if (dir_sp.y > 0.5) {
          atten = mix(1.0, dir_sp.x, dir_sh.x);
        }
      }${legacyContact}`;
  }
  const primaryCheck =
    forwardScreenMode === 'route-a'
      ? `        if (is_primary_dir && !is_transparent) {
          let dir_sh = decode_light_shadow_params(light.extra);
          atten = mix(1.0, _fsd_sun_shadow, dir_sh.x);
          contact_applied = true;
        } else if (is_primary_dir || light.flags_meta.z > 0u) {`
      : `        if (is_primary_dir || light.flags_meta.z > 0u) {`;
  const contactBlock =
    forwardScreenMode === 'route-b'
      ? `
      if (!contact_applied) {
        contact_applied = true;
        if (!is_transparent && in.obj_meta.x != 0u) {
          atten = atten * _fsd_contact;
        }
      }`
      : forwardScreenMode === 'route-a'
        ? `
      if (!contact_applied) {
        contact_applied = true;
        if (!is_transparent && in.obj_meta.x != 0u && shadow_idx == 0xffffffffu) {
          atten = atten * _fsd_sun_shadow;
        }
      }`
        : physical && extendedLights
          ? `
      if (!contact_applied) {
        contact_applied = true;
        if ((u_view.view_flags.x & 64u) != 0u && !is_transparent && in.obj_meta.x != 0u) {
          let c_dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
          let c_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
          atten = atten * textureLoad(t_scene_backdrop, c_px, 0).r;
        }
      }`
          : '';
  return `      if (in.obj_meta.x != 0u && light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        let is_primary_dir = i == shadow_idx;
${primaryCheck}
          let dir_sh = decode_light_shadow_params(light.extra);
          let dir_slot = select(min(light.flags_meta.z - 1u, 3u), 0u, is_primary_dir);
          let d_bias = select(dir_sh.y, u_view.ground_color_bias.w, is_primary_dir);
          let n_bias = select(dir_sh.z, u_view.clip_meta.y, is_primary_dir);
          let d_vis = eval_dir_shadow_unified(
            in.world_pos,
            geom_n,
            cam_dist,
            in.pos.xy,
            is_primary_dir,
            dir_slot,
            d_bias,
            n_bias,
          );
          atten = mix(1.0, d_vis, dir_sh.x);
        }
      }${contactBlock}`;
}

/**
 * Opens the loop over the lights that can reach `position`, declaring `index` and `light`.
 * The body may `continue`; the caller closes the loop with `}`. Lights without a finite range
 * come first in light-table order, then local lights in tree order.
 */
export function kernelLightWalkOpen(index: string, light: string, position: string): string {
  const node = `${index}_node`;
  const next = `${index}_next`;
  const at = `${index}_at`;
  return /* wgsl */ `  var ${next}: u32 = 0u;
  for (var ${at}: u32 = 0u; ${at} != 0xffffffffu; ${at} = ${next}) {
    let ${node} = s_light_tree[${at}];
    let ${node}_in = all(${position} >= ${node}.box_min) && all(${position} <= ${node}.box_max);
    ${next} = select(${node}.skip, ${at} + 1u, ${node}_in && ${node}.light == 0xffffffffu);
    if (${next} <= ${at}) {
      ${next} = 0xffffffffu;
    }
    if (!${node}_in || ${node}.light == 0xffffffffu) {
      continue;
    }
    let ${index} = ${node}.light;
    let ${light} = s_lights[${index}];`;
}

// The geometry and normal inputs have been sampled by the material fragment.
export function kernelPbrDirectLighting(
  localShadows: boolean,
  extendedLights = false,
  physical = false,
  clustered = false,
  options?: KernelPbrDirectLightingOptions,
): string {
  const typedShadowArrays = options?.typedShadowArrays === true;
  const ltcLuts = options?.ltcLuts === true;
  const forwardScreenMode = options?.forwardScreenMode ?? 'none';
  const solarTransmittance = options?.solarTransmittance === true;
  const punctualShadowBlock = localShadows ? buildKernelPunctualShadowWgsl(typedShadowArrays) : '';
  const rectAreaBranch = buildKernelRectAreaBranchWgsl(physical, extendedLights, ltcLuts);
  const dirShadowBranch = buildKernelDirShadowBranchWgsl(
    localShadows,
    physical,
    extendedLights,
    forwardScreenMode,
  );
  const solarModBlock = solarTransmittance
    ? `
      if ((u_view.view_flags.x & ${KERNEL_VIEW_FLAG_SOLAR_TRANSMITTANCE}u) != 0u) {
        dir_solar_trans = kernel_eval_solar_transmittance(in.world_pos, l);
      }`
    : '';
  const decayBlock = extendedLights
    ? `      let extra = light.extra;
      let decay = extra.y;
      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, decay, 1e-4);`
    : `      let inv_rng_sq = select(0.0, 1.0 / (rng * rng), rng > 0.0 && rng < 1e8);
      atten = evalDistanceAttenuation(raw_dist_sq, inv_rng_sq, 2.0, 1e-4);`;
  const spotBlock = extendedLights
    ? `        let inner_cos = max(extra.x, outer_cos + 0.001);
        let cone = smoothstep(outer_cos, inner_cos, cos_theta);`
    : `        let inner_cos = min(1.0, outer_cos + (1.0 - outer_cos) * 0.35);
        let cone = smoothstep(outer_cos, max(inner_cos, outer_cos + 0.001), cos_theta);`;
  const physicalSetup = physical
    ? `  let ior = max(u_mat.physical0.w, 1.0);
  let ior_r = (ior - 1.0) / (ior + 1.0);
  let spec_col = max(u_mat.physical3.rgb, vec3<f32>(0.0));
  let f0_dielectric = min(vec3<f32>(ior_r * ior_r) * spec_col, vec3<f32>(1.0)) * clamp(specular_intensity, 0.0, 2.0);
  let dielectric_f90 = clamp(specular_intensity, 0.0, 1.0);
  let spec_f90 = mix(dielectric_f90, 1.0, metallic);
  let f0 = mix(f0_dielectric, base, metallic);
  let clearcoat = clamp(u_mat.physical0.x, 0.0, 1.0);
  let cc_rough = clamp(u_mat.physical0.y, 0.045, 1.0);
  let sheen = clamp(u_mat.normal_extra.w, 0.0, 1.0);
  let sheen_rough = clamp(u_mat.physical0.z, 0.07, 1.0);
  let sheen_color = u_mat.physical1.rgb;
  let transmission = clamp(u_mat.physical1.w, 0.0, 1.0);
  let anisotropy = clamp(u_mat.physical2.x, 0.0, 1.0);
  let aniso_rot = u_mat.physical2.y;
  var aniso_t = vec3<f32>(1.0, 0.0, 0.0);
  var aniso_b = vec3<f32>(0.0, 1.0, 0.0);
  var aniso_geom_b = vec3<f32>(0.0, 1.0, 0.0);
  if (anisotropy > 0.001) {
    // UE 5.8.1 ShadingCommon.ush / BRDF.ush:
    // 1. Construct a strict unit-orthonormal geometric basis (geom_t, geom_b, geom_n) for IBL
    //    bent-normal fiber direction (aniso_geom_b), unaffected by high-frequency normal-map ripples.
    //    Without explicit vertex tangents, derive from uv_b first (latitude/meridian bitangent) so
    //    trapezoidal UV-sphere quads avoid diagonal du/dy sawtooth faceting.
    // 2. Orthonormalize against shading normal n via Gram-Schmidt for direct BRDF
    //    (aniso_t, aniso_b, n) so D_GGXaniso / Vis_SmithJointAniso satisfy
    //    (T.H)^2 + (B.H)^2 + (N.H)^2 == 1 with zero plateau clamp and zero grazing fireflies.
    let has_wt = abs(in.world_t.w) > 1e-4 && dot(in.world_t.xyz, in.world_t.xyz) > 1e-6;
    var geom_t = vec3<f32>(1.0, 0.0, 0.0);
    var geom_b = vec3<f32>(0.0, 1.0, 0.0);
    var t_hand = 1.0;
    if (has_wt) {
      t_hand = select(-1.0, 1.0, in.world_t.w >= 0.0);
      let g_proj_t = in.world_t.xyz - geom_n * dot(in.world_t.xyz, geom_n);
      let g_proj_t_len2 = dot(g_proj_t, g_proj_t);
      if (g_proj_t_len2 > 1e-8) {
        geom_t = g_proj_t * inverseSqrt(g_proj_t_len2);
        let g_raw_b = cross(geom_n, geom_t) * t_hand;
        let g_raw_b_len2 = dot(g_raw_b, g_raw_b);
        geom_b = select(vec3<f32>(0.0, 1.0, 0.0), g_raw_b * inverseSqrt(g_raw_b_len2), g_raw_b_len2 > 1e-12);
      } else {
        let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
        geom_t = normalize(cross(g_up, geom_n));
        geom_b = normalize(cross(geom_n, geom_t));
      }
    } else {
      let q1perp = cross(geom_n, dpos_dy);
      let q0perp = cross(dpos_dx, geom_n);
      let uv_t = q1perp * duv_dx.x + q0perp * duv_dy.x;
      let uv_b = q1perp * duv_dx.y + q0perp * duv_dy.y;
      let uv_b_len2 = dot(uv_b, uv_b);
      let uv_t_len2 = dot(uv_t, uv_t);
      if (uv_b_len2 > 1e-30) {
        let raw_b = uv_b * inverseSqrt(uv_b_len2);
        let g_proj_b = raw_b - geom_n * dot(raw_b, geom_n);
        let g_proj_b_len2 = dot(g_proj_b, g_proj_b);
        if (g_proj_b_len2 > 1e-8) {
          geom_b = g_proj_b * inverseSqrt(g_proj_b_len2);
          t_hand = select(-1.0, 1.0, dot(cross(geom_b, geom_n), uv_t) >= 0.0);
          let g_raw_t = cross(geom_b, geom_n) * t_hand;
          let g_raw_t_len2 = dot(g_raw_t, g_raw_t);
          geom_t = select(vec3<f32>(1.0, 0.0, 0.0), g_raw_t * inverseSqrt(g_raw_t_len2), g_raw_t_len2 > 1e-12);
        } else {
          let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
          geom_t = normalize(cross(g_up, geom_n));
          geom_b = normalize(cross(geom_n, geom_t));
        }
      } else if (uv_t_len2 > 1e-30) {
        let raw_t = uv_t * inverseSqrt(uv_t_len2);
        let g_proj_t = raw_t - geom_n * dot(raw_t, geom_n);
        let g_proj_t_len2 = dot(g_proj_t, g_proj_t);
        if (g_proj_t_len2 > 1e-8) {
          geom_t = g_proj_t * inverseSqrt(g_proj_t_len2);
          geom_b = normalize(cross(geom_n, geom_t));
        } else {
          let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
          geom_t = normalize(cross(g_up, geom_n));
          geom_b = normalize(cross(geom_n, geom_t));
        }
      } else {
        let g_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(geom_n.y) > 0.99);
        geom_t = normalize(cross(g_up, geom_n));
        geom_b = normalize(cross(geom_n, geom_t));
      }
    }
    var base_t = geom_t;
    var base_b = geom_b;
    let proj_b = geom_b - n * dot(geom_b, n);
    let proj_b_len2 = dot(proj_b, proj_b);
    if (proj_b_len2 > 1e-8) {
      base_b = proj_b * inverseSqrt(proj_b_len2);
      let raw_t = cross(base_b, n) * t_hand;
      let raw_t_len2 = dot(raw_t, raw_t);
      base_t = select(geom_t, raw_t * inverseSqrt(raw_t_len2), raw_t_len2 > 1e-12);
    } else {
      let fallback_up = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(n.y) > 0.99);
      let fb_t = cross(fallback_up, n);
      let fb_t_len2 = dot(fb_t, fb_t);
      base_t = select(vec3<f32>(1.0, 0.0, 0.0), fb_t * inverseSqrt(fb_t_len2), fb_t_len2 > 1e-12);
      let fb_b = cross(n, base_t);
      let fb_b_len2 = dot(fb_b, fb_b);
      base_b = select(vec3<f32>(0.0, 1.0, 0.0), fb_b * inverseSqrt(fb_b_len2), fb_b_len2 > 1e-12);
    }
    let aniso_rot_p = aniso_rot - floor(aniso_rot * (1.0 / 3.14159265) + 0.25) * 3.14159265;
    let ca = cos(aniso_rot_p);
    let sa = sin(aniso_rot_p);
    aniso_t = base_t * ca + base_b * sa;
    aniso_b = base_b * ca - base_t * sa;
    aniso_geom_b = geom_b * ca - geom_t * sa;
  }`
    : `  let f0 = mix(vec3<f32>(0.04), base, metallic);`;
  const brdfCall = physical
    ? `eval_physical_brdf(n, v, l, spec_l, spec_energy, base, f0, spec_f90, roughness, metallic, ndotv, ms_comp, kd_f0_d, kd_one_minus_m, clearcoat, cc_rough, sheen, sheen_color, sheen_rough, transmission, anisotropy, aniso_t, aniso_b)`
    : `eval_pbr_brdf(n, v, l, base, f0, 1.0, roughness, metallic, ndotv)`;
  const channelFilter = extendedLights
    ? `    if ((in.obj_meta.y & light.flags_meta.w) == 0u) {
      continue;
    }
`
    : '';
  const sourceExtentBlock =
    physical && extendedLights
      ? `      let ps = punctual_specular_source(l, to_light, light.source_ext, n, v, roughness * roughness);
      spec_l = ps.l;
      spec_energy = ps.energy;
`
      : '';
  const precompPhysical = physical
    ? `  let ms_comp = pbr_multiscatter_comp(f0, roughness, ndotv);
  let kd_one_minus_m = max(1.0 - metallic, 0.0);
  let kd_f0_d = select(
    vec3<f32>(0.04),
    clamp((f0 - base * metallic) / max(kd_one_minus_m, 1e-4), vec3<f32>(0.0), vec3<f32>(1.0)),
    kd_one_minus_m > 1e-3,
  );
`
    : '';
  const dirShadowSetup = localShadows
    ? `  var dir_shadow = 1.0;`
    : `  let dir_shadow = select(1.0, eval_shadow(in.world_pos, geom_n, cam_dist, in.pos.xy), in.obj_meta.x != 0u);`;
  return /* wgsl */ `  let to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist = length(to_cam);
  let vp_row3 = vec3<f32>(u_view.view_proj[0].w, u_view.view_proj[1].w, u_view.view_proj[2].w);
  let is_ortho = dot(vp_row3, vp_row3) < 1e-8;
  // Reverse-Z orthographic projection maps near -> 1 and far -> 0, so +row2(view_proj) points toward the camera.
  let ortho_raw = vec3<f32>(u_view.view_proj[0].z, u_view.view_proj[1].z, u_view.view_proj[2].z);
  let ortho_len = length(ortho_raw);
  let v_persp = to_cam / max(cam_dist, 1e-5);
  let v_ortho = select(v_persp, ortho_raw / ortho_len, ortho_len > 1e-8);
  let v = select(v_persp, v_ortho, is_ortho);
  let ndotv = max(dot(n, v), 0.001);
${physicalSetup}

${dirShadowSetup}
${precompPhysical}  let shadow_idx = u_view.light_meta.z;

  var direct = vec3<f32>(0.0);${
    physical && extendedLights ? '\n  var contact_applied = false;' : ''
  }
${
  clustered
    ? `  let _cl_active = s_cluster_data[0u] > 0u;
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
      if (i_next <= i_at) {
        i_next = 0xffffffffu;
      }
      i_at = i_next;
      if (!i_node_in || i_node.light == 0xffffffffu) {
        continue;
      }
      i = i_node.light;
    }
    let light = s_lights[i];`
    : kernelLightWalkOpen('i', 'light', 'in.world_pos')
}
${channelFilter}    let kind = light.flags_meta.x;
    var rect_color = vec3<f32>(0.0);
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var spec_l = l;
    var spec_energy = 1.0;
    var atten = 1.0;
    var dir_solar_trans = vec3<f32>(1.0);${rectAreaBranch}
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
      if (dot(n, l) <= 0.0) {
        continue;
      }
      spec_l = l;
${dirShadowBranch}${solarModBlock}
      atten = atten * kernel_cloud_shadow(l, in.world_pos);
    } else {
      let to_light = light.position_range.xyz - in.world_pos;
      let raw_dist_sq = dot(to_light, to_light);
      let rng = light.position_range.w;
      if (rng > 0.0 && rng < 1e8 && raw_dist_sq >= rng * rng) {
        continue;
      }
      let dist_sq = max(raw_dist_sq, 1e-4);
      let dist = sqrt(dist_sq);
      l = to_light / dist;
      if (dot(n, l) <= 0.0) {
        continue;
      }
      var spot_cos = 1.0;
      let outer_cos = light.color_outer_cos.w;
      if (kind == 2u) {
        let spot_dir = normalize(light.direction_intensity.xyz);
        spot_cos = dot(-l, spot_dir);
        if (spot_cos <= outer_cos) {
          continue;
        }
      }
      spec_l = l;
${sourceExtentBlock}${decayBlock}
      if (kind == 2u) {
        let cos_theta = spot_cos;
${spotBlock}
        atten = atten * cone;
      }
      if (atten <= 0.0) {
        continue;
      }${punctualShadowBlock}
    }
    let light_mod = kernel_light_modulation(i, light, in.world_pos);
    if (!any(light_mod > vec3<f32>(0.0))) {
      continue;
    }${
      physical && extendedLights
        ? `
    if (kind == 3u) {
      direct = direct + rect_color * light_mod;
      continue;
    }`
        : ''
    }
    if (atten > 0.0) {
      let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten * light_mod * dir_solar_trans;
      direct = direct + ${brdfCall} * radiance;
    }
  }`;
}

const KERNEL_SHADOW_CASTER_PROJECT = /* wgsl */ `
${DIRECTIONAL_SHADOW_CASTER_BIAS_WGSL}

fn shadow_transform_normal(m: mat4x4<f32>, n: vec3<f32>) -> vec3<f32> {
  let c0 = m[0].xyz;
  let c1 = m[1].xyz;
  let c2 = m[2].xyz;
  let cof0 = cross(c1, c2);
  let cof1 = cross(c2, c0);
  let cof2 = cross(c0, c1);
  let det = dot(c0, cof0);
  if (abs(det) < 1e-8) {
    return n;
  }
  return (cof0 * n.x + cof1 * n.y + cof2 * n.z) / det;
}

fn project_shadow_clip(
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  world_pos: vec4<f32>,
  world_n: vec3<f32>,
) -> vec4<f32> {
  var clip = light_vp * world_pos;
  if (caster_meta.z > 0.5) {
    // Reverse-Z ortho near pancaking (shadow-surface.wgsl:26): preserve x/y coverage
    // for blockers behind the fitted shadow near plane (near = 1.0 -> clip.z <= clip.w).
    clip.z = min(clip.z, clip.w);
    if (caster_meta.w < 0.5) {
      let n_len_sq = dot(world_n, world_n);
      let n_unit = world_n * inverseSqrt(max(n_len_sq, 1e-12));
      let l_len_sq = dot(light_dir_pad.xyz, light_dir_pad.xyz);
      let l_unit = light_dir_pad.xyz * inverseSqrt(max(l_len_sq, 1e-12));
      let cosine = abs(dot(n_unit, l_unit));
      let caster_bias = directionalShadowCasterBias(cosine, caster_meta.x, caster_meta.y);
      // Reverse-Z caster bias pushes blocker depth away from the light (toward 0.0).
      clip.z = clip.z - caster_bias * clip.w;
    }
  }
  return clip;
}
`;

function kernelShadowShader(
  skinned: boolean,
  matrixField: 'light_vp' | 'view_proj' = 'light_vp',
): string {
  const isShadow = matrixField === 'light_vp';
  return /* wgsl */ `
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  clip_plane: vec4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
};
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;${skinned ? KERNEL_SKIN_BINDING : ''}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;
${isShadow ? KERNEL_SHADOW_CASTER_PROJECT : ''}
@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,${isShadow ? '\n  @location(1) normal: vec3<f32>,' : ''}${skinned ? KERNEL_SKIN_INPUTS : ''}
  @builtin(instance_index) inst: u32,
) -> @invariant @builtin(position) vec4<f32> {
  let obj = s_objects[s_instance_rows[inst]];${skinned ? KERNEL_SKIN_MATRIX : ''}
  let model_mat = ${skinned ? 'skin_mat' : 'obj.world'};
  let world_pos = model_mat * vec4<f32>(pos, 1.0);
  ${
    isShadow
      ? 'let world_n = shadow_transform_normal(model_mat, normal);\n  return project_shadow_clip(u_view.light_vp, u_view.caster_meta, u_view.light_dir_pad, world_pos, world_n);'
      : 'return u_view.view_proj * world_pos;'
  }
}
`;
}

export const WGSL_KERNEL_SHADOW_DEPTH = kernelShadowShader(false, 'light_vp');
export const WGSL_KERNEL_SHADOW_SKINNED = kernelShadowShader(true, 'light_vp');
export const WGSL_KERNEL_DEPTH_PREPASS = kernelShadowShader(false, 'view_proj');
export const WGSL_KERNEL_DEPTH_PREPASS_SKINNED = kernelShadowShader(true, 'view_proj');

function buildFallbackDepthSkinParts(
  skinned: boolean,
  instanced: boolean,
): { readonly skinBind: string; readonly skinIn: string; readonly skinMat: string } {
  if (skinned) {
    return {
      skinBind: `
struct SkinUniformTask {
  joints: array<mat4x4<f32>, 255>,
  state: vec4<u32>,
};
@group(0) @binding(1) var<uniform> u_skin: SkinUniformTask;

fn fb_depth_load_bone(idx: u32) -> mat4x4<f32> {
  return u_skin.joints[min(idx, 254u)];
}`,
      skinIn: `
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,`,
      skinMat: `  var model_mat = u_depth.world;
  let joint_count = min(u_skin.state.x, 255u);
  if (joint_count > 0u) {
    let wsum = weights.x + weights.y + weights.z + weights.w;
    if (wsum > 1e-5) {
      let max_j = joint_count - 1u;
      let blended =
        fb_depth_load_bone(min(u32(max(joints.x, 0.0) + 0.5), max_j)) * weights.x +
        fb_depth_load_bone(min(u32(max(joints.y, 0.0) + 0.5), max_j)) * weights.y +
        fb_depth_load_bone(min(u32(max(joints.z, 0.0) + 0.5), max_j)) * weights.z +
        fb_depth_load_bone(min(u32(max(joints.w, 0.0) + 0.5), max_j)) * weights.w;
      if (u_depth.skin_meta.y > 0.5 || u_skin.state.y != 0u) {
        model_mat = u_depth.world * blended;
      } else {
        model_mat = blended;
      }
    }
  }`,
    };
  }
  if (instanced) {
    return {
      skinBind: `
struct FallbackDepthInstancePage {
  worlds: array<mat4x4<f32>, 128>,
};
@group(0) @binding(1) var<uniform> u_instances: FallbackDepthInstancePage;`,
      skinIn: `
  @builtin(instance_index) inst_idx: u32,`,
      skinMat: `  let model_mat = u_instances.worlds[inst_idx];`,
    };
  }
  return { skinBind: '', skinIn: '', skinMat: `  let model_mat = u_depth.world;` };
}

function kernelFallbackDepthShader(skinned: boolean, instanced = false, masked = false): string {
  const { skinBind, skinIn, skinMat } = buildFallbackDepthSkinParts(skinned, instanced);
  if (!masked) {
    return /* wgsl */ `
struct FallbackDepthUniform {
  world: mat4x4<f32>,
  view_proj: mat4x4<f32>,
  skin_meta: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  alpha_meta: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_depth: FallbackDepthUniform;${skinBind}
${KERNEL_SHADOW_CASTER_PROJECT}
@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,${skinIn}
) -> @invariant @builtin(position) vec4<f32> {
${skinMat}
  let world_pos = model_mat * vec4<f32>(pos, 1.0);
  var clip = u_depth.view_proj * world_pos;
  if (u_depth.skin_meta.z > 0.0 && u_depth.skin_meta.w > 0.0) {
    // Reverse-Z ortho near pancaking (near = 1.0 -> clip.z <= clip.w).
    clip.z = min(clip.z, clip.w);
  }
  return clip;
}
`;
  }
  return /* wgsl */ `
struct FallbackDepthUniform {
  world: mat4x4<f32>,
  view_proj: mat4x4<f32>,
  skin_meta: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  alpha_meta: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_depth: FallbackDepthUniform;${skinBind}
@group(0) @binding(2) var t_albedo: texture_2d<f32>;
@group(0) @binding(3) var s_albedo: sampler;
@group(0) @binding(4) var t_occlusion: texture_2d<f32>;

${kernelWgslTransformUv('u_depth', 'transform_mat_uv')}
${KERNEL_SHADOW_CASTER_PROJECT}

struct FallbackDepthMaskedVsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) v_alpha: f32,
};

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
  @location(1) _normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skinIn}
) -> FallbackDepthMaskedVsOut {
${skinMat}
  let world_pos = model_mat * vec4<f32>(pos, 1.0);
  var clip = u_depth.view_proj * world_pos;
  if (u_depth.skin_meta.z > 0.0 && u_depth.skin_meta.w > 0.0) {
    clip.z = min(clip.z, clip.w);
  }
  let has_vcolor = tangent.w > 1.5;
  var out: FallbackDepthMaskedVsOut;
  out.pos = clip;
  out.uv = uv;
  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  return out;
}

@fragment
fn fs_shadow_masked(in: FallbackDepthMaskedVsOut) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(max(u_depth.alpha_meta.x, 0.0) + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex_a = textureSample(t_albedo, s_albedo, sample_uv).a;
  let alpha_tex_raw = textureSample(t_occlusion, s_albedo, sample_uv);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(alpha_tex_raw.r, alpha_tex_raw.g, alpha_ch == 1u),
    select(alpha_tex_raw.b, alpha_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex_a, tex_a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let alpha = clamp(eff_tex_a * u_depth.uv_xform1.z * v_a, 0.0, 1.0);
  if (alpha <= u_depth.uv_xform1.w) {
    discard;
  }
}
`;
}

export const WGSL_KERNEL_FALLBACK_DEPTH = kernelFallbackDepthShader(false);
export const WGSL_KERNEL_FALLBACK_DEPTH_INSTANCED = kernelFallbackDepthShader(false, true);
export const WGSL_KERNEL_FALLBACK_DEPTH_SKINNED = kernelFallbackDepthShader(true);
export const WGSL_KERNEL_FALLBACK_DEPTH_MASKED = kernelFallbackDepthShader(false, false, true);
export const WGSL_KERNEL_FALLBACK_DEPTH_MASKED_SKINNED = kernelFallbackDepthShader(
  true,
  false,
  true,
);

export const WGSL_KERNEL_CONTACT_SHADOW_MASK = /* wgsl */ `
struct ContactShadowUniform {
  view_proj: mat4x4<f32>,
  inv_view_proj: mat4x4<f32>,
  // xyz = normalized toward-light direction, w = contactShadowLength (world meters)
  light_dir_len: vec4<f32>,
  // x = near, y = far, z = isOrtho (0|1), w = enabled (0|1)
  proj_meta: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_cs: ContactShadowUniform;
@group(0) @binding(1) var t_depth: texture_depth_2d;

${KERNEL_FULLSCREEN_TRIANGLE}

fn cs_linear_depth(d: f32, near: f32, far: f32, is_ortho: bool) -> f32 {
  if (is_ortho) {
    return far - d * (far - near);
  }
  let near_over_far = select(0.0, near / far, far > near && far < 1.0e20);
  return near / max(d + (1.0 - d) * near_over_far, 1e-7);
}

fn cs_world_pos(pixel: vec2<i32>, dims: vec2<f32>, d: f32) -> vec3<f32> {
  let uv = (vec2<f32>(pixel) + vec2<f32>(0.5)) / dims;
  let ndc = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, d, 1.0);
  let wp = u_cs.inv_view_proj * ndc;
  return wp.xyz / max(abs(wp.w), 1e-6) * select(-1.0, 1.0, wp.w >= 0.0);
}

fn cs_reconstruct_normal(pixel: vec2<i32>, idims: vec2<i32>, dims: vec2<f32>, d_c: f32, p_c: vec3<f32>) -> vec3<f32> {
  let p_l = clamp(pixel + vec2<i32>(-1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_r = clamp(pixel + vec2<i32>(1, 0), vec2<i32>(0), idims - vec2<i32>(1));
  let p_u = clamp(pixel + vec2<i32>(0, -1), vec2<i32>(0), idims - vec2<i32>(1));
  let p_d = clamp(pixel + vec2<i32>(0, 1), vec2<i32>(0), idims - vec2<i32>(1));
  let dl = textureLoad(t_depth, p_l, 0);
  let dr = textureLoad(t_depth, p_r, 0);
  let du = textureLoad(t_depth, p_u, 0);
  let dd = textureLoad(t_depth, p_d, 0);
  let use_r = abs(dr - d_c) < abs(dl - d_c);
  let use_d = abs(dd - d_c) < abs(du - d_c);
  let dx = select(p_c - cs_world_pos(p_l, dims, dl), cs_world_pos(p_r, dims, dr) - p_c, use_r);
  let dy = select(p_c - cs_world_pos(p_u, dims, du), cs_world_pos(p_d, dims, dd) - p_c, use_d);
  let n_raw = cross(dy, dx);
  let n_len = length(n_raw);
  if (n_len <= 1e-8) {
    return vec3<f32>(0.0, 1.0, 0.0);
  }
  return n_raw / n_len;
}

fn directionalContactShadow(origin_px: vec2<i32>, idims: vec2<i32>, dims: vec2<f32>, d_c: f32) -> f32 {
  let near = max(u_cs.proj_meta.x, 1e-4);
  let far = max(u_cs.proj_meta.y, near + 0.1);
  let is_ortho = u_cs.proj_meta.z > 0.5;
  let pos_c = cs_world_pos(origin_px, dims, d_c);
  let n = cs_reconstruct_normal(origin_px, idims, dims, d_c, pos_c);
  let to_light = normalize(u_cs.light_dir_len.xyz);
  if (dot(n, to_light) <= 0.001) {
    return 1.0;
  }
  let ray_len = u_cs.light_dir_len.w;
  let start_clip_raw = u_cs.view_proj * vec4<f32>(pos_c, 1.0);
  let start_dist_raw = select(abs(start_clip_raw.w), cs_linear_depth(d_c, near, far, true), is_ortho);
  let origin = pos_c + n * (0.002 * start_dist_raw);
  let clip_start = u_cs.view_proj * vec4<f32>(origin, 1.0);
  var clip_end = u_cs.view_proj * vec4<f32>(origin + to_light * ray_len, 1.0);
  let min_w = near * 0.5;
  if (!is_ortho && clip_end.w < min_w) {
    clip_end = mix(clip_start, clip_end, (clip_start.w - min_w) / max(clip_start.w - clip_end.w, 1e-6));
  }
  let screen_start = clip_start.xy / max(clip_start.w, 1e-6);
  let screen_end = clip_end.xy / max(clip_end.w, 1e-6);
  let pixel_span = length((screen_end - screen_start) * dims * 0.5);
  if (pixel_span < 1.5) {
    return 1.0;
  }
  let steps = clamp(ceil(pixel_span / 3.0), 4.0, 10.0);
  let cs_frame = max(u_cs.proj_meta.w - 1.0, 0.0);
  let noise_coord = vec2<f32>(origin_px) + 5.588238 * cs_frame;
  let jitter = fract(52.9829189 * fract(dot(noise_coord, vec2<f32>(0.06711056, 0.00583715))));
  let start_dist = select(clip_start.w, cs_linear_depth(clip_start.z / clip_start.w, near, far, true), is_ortho);
  let end_dist = select(clip_end.w, cs_linear_depth(clip_end.z / clip_end.w, near, far, true), is_ortho);
  let thickness = max(abs(end_dist - start_dist) / steps * 2.0, ray_len * 0.25) + start_dist * 0.002;
  let min_delta = start_dist * 0.0008;
  for (var i = 0.0; i < steps; i = i + 1.0) {
    let t = (i + 0.25 + 0.5 * jitter) / steps;
    let clip = mix(clip_start, clip_end, t);
    let ndc = clip.xyz / max(clip.w, 1e-6);
    let uv = ndc.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
    if (uv.x < 0.0 || uv.x >= 1.0 || uv.y < 0.0 || uv.y >= 1.0) {
      break;
    }
    let px = clamp(vec2<i32>(uv * dims), vec2<i32>(0), idims - vec2<i32>(1));
    if (all(px == origin_px)) {
      continue;
    }
    let scene_d = textureLoad(t_depth, px, 0);
    if (scene_d <= 0.0) {
      continue;
    }
    let scene_dist = cs_linear_depth(scene_d, near, far, is_ortho);
    let ray_dist = select(clip.w, cs_linear_depth(ndc.z, near, far, true), is_ortho);
    let delta = ray_dist - scene_dist;
    if (delta > min_delta && delta < thickness) {
      return t * t;
    }
  }
  return 1.0;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (u_cs.proj_meta.w < 0.5 || u_cs.light_dir_len.w <= 1e-4) {
    return vec4<f32>(1.0);
  }
  let idims = vec2<i32>(textureDimensions(t_depth, 0));
  let dims = vec2<f32>(idims);
  let origin_px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), idims - vec2<i32>(1));
  let d_c = textureLoad(t_depth, origin_px, 0);
  if (d_c <= 0.0) {
    return vec4<f32>(1.0);
  }
  return vec4<f32>(directionalContactShadow(origin_px, idims, dims, d_c), 1.0, 1.0, 1.0);
}
`;

function kernelShadowMaskedShader(skinned: boolean): string {
  return /* wgsl */ `
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  clip_plane: vec4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
};
${KERNEL_STANDARD_MATERIAL_UNIFORM}
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;${skinned ? KERNEL_SKIN_BINDING : ''}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${KERNEL_SHADOW_CASTER_PROJECT}
${ALPHA_HASH_WGSL}
${KERNEL_MATERIAL_CLIP_HELPER}

struct ShadowMaskedVsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) alpha_mul: f32,
  @location(2) world_pos: vec3<f32>,
  @location(3) local_pos: vec3<f32>,
  @location(4) v_alpha: f32,
};

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skinned ? KERNEL_SKIN_INPUTS : ''}
  @builtin(instance_index) inst: u32,
) -> ShadowMaskedVsOut {
  let obj = s_objects[s_instance_rows[inst]];${skinned ? KERNEL_SKIN_MATRIX : ''}
  let model_mat = ${skinned ? 'skin_mat' : 'obj.world'};
  let world_pos = model_mat * vec4<f32>(pos, 1.0);
  let world_n = shadow_transform_normal(model_mat, normal);
  let has_vcolor = tangent.w > 1.5;
  var out: ShadowMaskedVsOut;
  out.pos = project_shadow_clip(u_view.light_vp, u_view.caster_meta, u_view.light_dir_pad, world_pos, world_n);
  out.uv = uv;
  out.alpha_mul = select(1.0, obj.params0.a, obj.params0.w > 0.0);
  out.world_pos = world_pos.xyz;
  out.local_pos = pos;
  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  return out;
}

@fragment
fn fs_shadow_masked(in: ShadowMaskedVsOut) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex_a = textureSample(t_albedo, s_albedo, sample_uv).a;
  let alpha_tex_raw = textureSample(t_occlusion, s_albedo, sample_uv);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(alpha_tex_raw.r, alpha_tex_raw.g, alpha_ch == 1u),
    select(alpha_tex_raw.b, alpha_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex_a, tex_a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let alpha = clamp(eff_tex_a * u_mat.albedo.a * in.alpha_mul * v_a, 0.0, 1.0);
  let ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let ah_t = alphaHashThreshold(in.local_pos, ah_deriv);
  if (u_view.clip_meta.x > 0.5) {
    let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
    let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
    if (has_cp0 || has_cp1) {
      let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
      let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
      let clipped = select(
        select(c0 || c1, c0 && c1, u_view.clip_meta.y > 0.5),
        select(c1, c0, has_cp0),
        !(has_cp0 && has_cp1),
      );
      if (clipped) {
        discard;
      }
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, true)) {
    discard;
  }
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < ah_t) {
    discard;
  }
}
`;
}

export const WGSL_KERNEL_SHADOW_MASKED = kernelShadowMaskedShader(false);
export const WGSL_KERNEL_SHADOW_MASKED_SKINNED = kernelShadowMaskedShader(true);

export interface Kernel4BglCustomShadowCasterOptions {
  readonly skinned: boolean;
  readonly extraVec4Count: number;
  readonly extraGroup1BindingsWgsl?: string;
  readonly helperWgsl?: string;
  readonly vsDeformWgsl?: string;
}

export function buildKernel4BglCustomShadowCasterWgsl(
  options: Kernel4BglCustomShadowCasterOptions,
): string {
  const { skinned, extraVec4Count, extraGroup1BindingsWgsl, helperWgsl, vsDeformWgsl } = options;
  const matStruct =
    extraVec4Count > 0
      ? `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
  extra: array<vec4<f32>, ${extraVec4Count}>,
};`
      : KERNEL_STANDARD_MATERIAL_UNIFORM;
  const extraB =
    extraGroup1BindingsWgsl !== undefined && extraGroup1BindingsWgsl.length > 0
      ? `\n${extraGroup1BindingsWgsl}`
      : '';
  const helpers = helperWgsl !== undefined && helperWgsl.length > 0 ? `${helperWgsl}\n` : '';
  const deformBlock =
    vsDeformWgsl !== undefined && vsDeformWgsl.length > 0
      ? `  var local_pos = pos;\n  var local_n = normal;\n${vsDeformWgsl}\n`
      : `  let local_pos = pos;\n`;
  return /* wgsl */ `
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
  caster_meta: vec4<f32>,
  light_dir_pad: vec4<f32>,
  clip_plane: vec4<f32>,
  clip_plane1: vec4<f32>,
  clip_meta: vec4<f32>,
};
${matStruct}
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;${extraB}
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;${skinned ? KERNEL_SKIN_BINDING : ''}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

${helpers}${kernelWgslTransformUv('u_mat', 'transform_mat_uv')}
${KERNEL_SHADOW_CASTER_PROJECT}
${ALPHA_HASH_WGSL}
${KERNEL_MATERIAL_CLIP_HELPER}

struct ShadowCustomVsOut {
  @invariant @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) alpha_mul: f32,
  @location(2) world_pos: vec3<f32>,
  @location(3) local_pos: vec3<f32>,
  @location(4) v_alpha: f32,
};

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skinned ? KERNEL_SKIN_INPUTS : ''}
  @builtin(instance_index) inst: u32,
) -> ShadowCustomVsOut {
  let obj = s_objects[s_instance_rows[inst]];${skinned ? KERNEL_SKIN_MATRIX : ''}
  let model_mat = ${skinned ? 'skin_mat' : 'obj.world'};
${deformBlock}  let world_pos = model_mat * vec4<f32>(local_pos, 1.0);
  // UE WPO shadow slope bias uses the source vertex normal before material displacement.
  let world_n = shadow_transform_normal(model_mat, normal);
  let has_vcolor = tangent.w > 1.5;
  var out: ShadowCustomVsOut;
  out.pos = project_shadow_clip(u_view.light_vp, u_view.caster_meta, u_view.light_dir_pad, world_pos, world_n);
  out.uv = uv;
  out.alpha_mul = select(1.0, obj.params0.a, obj.params0.w > 0.0);
  out.world_pos = world_pos.xyz;
  out.local_pos = local_pos;
  out.v_alpha = select(1.0, select(1.0, clamp(tangent.w - 3.0, 0.0, 1.0), tangent.w >= 2.5), has_vcolor);
  return out;
}

@fragment
fn fs_shadow(in: ShadowCustomVsOut) {
  let mat_uv = transform_mat_uv(in.uv);
  let mat_flags = u32(u_mat.pbr_params.w + 0.5);
  let sample_uv = select(mat_uv, vec2<f32>(mat_uv.x, 1.0 - mat_uv.y), (mat_flags & 16u) != 0u);
  let tex_a = textureSample(t_albedo, s_albedo, sample_uv).a;
  let alpha_tex_raw = textureSample(t_occlusion, s_albedo, sample_uv);
  let alpha_ch = (mat_flags >> 16u) & 3u;
  let ind_alpha = select(
    select(alpha_tex_raw.r, alpha_tex_raw.g, alpha_ch == 1u),
    select(alpha_tex_raw.b, alpha_tex_raw.a, alpha_ch == 3u),
    alpha_ch >= 2u,
  );
  let eff_tex_a = select(tex_a, tex_a * ind_alpha, (mat_flags & 32768u) != 0u);
  let v_a = select(1.0, in.v_alpha, (mat_flags & 32u) != 0u);
  let alpha = clamp(eff_tex_a * u_mat.albedo.a * in.alpha_mul * v_a, 0.0, 1.0);
  let ah_deriv = max(length(dpdx(in.local_pos)), length(dpdy(in.local_pos)));
  let ah_t = alphaHashThreshold(in.local_pos, ah_deriv);
  if (u_view.clip_meta.x > 0.5) {
    let has_cp0 = dot(u_view.clip_plane.xyz, u_view.clip_plane.xyz) > 0.0;
    let has_cp1 = dot(u_view.clip_plane1.xyz, u_view.clip_plane1.xyz) > 0.0;
    if (has_cp0 || has_cp1) {
      let c0 = dot(in.world_pos, u_view.clip_plane.xyz) + u_view.clip_plane.w < 0.0;
      let c1 = dot(in.world_pos, u_view.clip_plane1.xyz) + u_view.clip_plane1.w < 0.0;
      let clipped = select(
        select(c0 || c1, c0 && c1, u_view.clip_meta.y > 0.5),
        select(c1, c0, has_cp0),
        !(has_cp0 && has_cp1),
      );
      if (clipped) {
        discard;
      }
    }
  }
  if (clippedByMaterialPlanes(in.world_pos, true)) {
    discard;
  }
  if ((mat_flags & 2u) != 0u && alpha <= u_mat.pbr_params.z) {
    discard;
  }
  if ((mat_flags & 256u) != 0u && alpha < ah_t) {
    discard;
  }
}
`;
}

export const WGSL_KERNEL_SKYBOX = /* wgsl */ `
struct SkyUniform {
  inv_view_proj: mat4x4<f32>,
  zenith_intensity: vec4<f32>,
  horizon_pad: vec4<f32>,
  ground_pad: vec4<f32>,
  direct_params: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_sky: SkyUniform;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) ndc: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.ndc = p[idx];
  return o;
}
${KERNEL_WGSL_DIRECT_OUTPUT_ENCODE}
@fragment
fn skybox_fs(in: VsOut) -> @location(0) vec4<f32> {
  let near_w = u_sky.inv_view_proj * vec4<f32>(in.ndc, 1.0, 1.0);
  let far_w = u_sky.inv_view_proj * vec4<f32>(in.ndc, 0.0, 1.0);
  let dir = normalize(far_w.xyz / max(abs(far_w.w), 1e-5) - near_w.xyz / max(abs(near_w.w), 1e-5));
  let y = dir.y;
  var col = u_sky.horizon_pad.rgb;
  if (y >= 0.0) {
    col = mix(u_sky.horizon_pad.rgb, u_sky.zenith_intensity.rgb, pow(clamp(y, 0.0, 1.0), 0.65));
  } else {
    col = mix(u_sky.horizon_pad.rgb, u_sky.ground_pad.rgb, pow(clamp(-y, 0.0, 1.0), 0.5));
  }
  let hdr = col * u_sky.zenith_intensity.w * select(1.0, u_sky.direct_params.z, u_sky.direct_params.x > 0.5);
  return vec4<f32>(kernel_encode_direct_output_rgba(hdr, 1.0, u_sky.direct_params, in.pos.xy).rgb, 1.0);
}
`;

/** The portable shader requests mip zero inside its non-uniform edge branch. */
export function kernelFxaaShader(fixedMip: boolean): string {
  const sample = (uv: string) =>
    fixedMip
      ? `textureSampleLevel(t_ldr, s_ldr, ${uv}, 0.0)`
      : `textureSample(t_ldr, s_ldr, ${uv})`;
  return /* wgsl */ `
struct FxaaUniform {
  inv_size: vec4<f32>,${fixedMip ? '' : ' // x=1/w, y=1/h'}
};
@group(0) @binding(0) var t_ldr: texture_2d<f32>;
@group(0) @binding(1) var s_ldr: sampler;
@group(0) @binding(2) var<uniform> u_fxaa: FxaaUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
fn luma(rgb: vec3<f32>) -> f32 {
  return dot(rgb, vec3<f32>(0.299, 0.587, 0.114));
}
@fragment
fn fs_final_fxaa(in: VsOut) -> @location(0) vec4<f32> {
  let px = u_fxaa.inv_size.xy;
  let center = textureSample(t_ldr, s_ldr, in.uv);
  let rgb_nw = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(-px.x, -px.y)).rgb;
  let rgb_ne = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(px.x, -px.y)).rgb;
  let rgb_sw = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(-px.x, px.y)).rgb;
  let rgb_se = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(px.x, px.y)).rgb;
  let l_m = luma(center.rgb);
  let l_nw = luma(rgb_nw);
  let l_ne = luma(rgb_ne);
  let l_sw = luma(rgb_sw);
  let l_se = luma(rgb_se);
  let l_min = min(l_m, min(min(l_nw, l_ne), min(l_sw, l_se)));
  let l_max = max(l_m, max(max(l_nw, l_ne), max(l_sw, l_se)));
  if (l_max - l_min < max(0.0312, l_max * 0.125)) {
    return center;
  }
  var dir = vec2<f32>(-((l_nw + l_ne) - (l_sw + l_se)), (l_nw + l_sw) - (l_ne + l_se));
  let dir_reduce = max((l_nw + l_ne + l_sw + l_se) * 0.03125, 0.0078125);
  let rcp_dir_min = 1.0 / (min(abs(dir.x), abs(dir.y)) + dir_reduce);
  dir = clamp(dir * rcp_dir_min, vec2<f32>(-8.0), vec2<f32>(8.0)) * px;
  let rgba_a = 0.5 * (
    ${sample('in.uv + dir * (1.0 / 3.0 - 0.5)')} +
    ${sample('in.uv + dir * (2.0 / 3.0 - 0.5)')}
  );
  let rgba_b = rgba_a * 0.5 + 0.25 * (
    ${sample('in.uv + dir * -0.5')} +
    ${sample('in.uv + dir * 0.5')}
  );
  let l_b = luma(rgba_b.rgb);
  let blended = select(rgba_b.rgb, rgba_a.rgb, l_b < l_min || l_b > l_max);
  return vec4<f32>(blended, center.a);
}
`;
}

export function kernelDebugLinesShader(): string {
  return /* wgsl */ `
struct DebugViewUniform {
  view_proj: mat4x4<f32>,
  exposure: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_view: DebugViewUniform;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
};
@vertex
fn vs_main(@location(0) pos: vec3<f32>, @location(1) color: vec4<f32>) -> VsOut {
  var o: VsOut;
  o.pos = u_view.view_proj * vec4<f32>(pos, 1.0);
  o.color = color;
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(in.color.rgb * u_view.exposure.x, in.color.a);
}
`;
}

/** Demand-driven 3-bit WebGL2 Uniform PBR BGL variant flags (base = 11 textures, max all-on = 16/16). */
export const UNIFORM_PBR_FLAG_INLINE_SSR = 1;
export const UNIFORM_PBR_FLAG_PLANAR_REFLECTION = 2;
export const UNIFORM_PBR_FLAG_RECT_AREA_LTC = 4;
export const UNIFORM_PBR_FLAGS_OIT_ALL =
  UNIFORM_PBR_FLAG_PLANAR_REFLECTION | UNIFORM_PBR_FLAG_RECT_AREA_LTC;
export const UNIFORM_PBR_FLAGS_ALL = UNIFORM_PBR_FLAG_INLINE_SSR | UNIFORM_PBR_FLAGS_OIT_ALL;
