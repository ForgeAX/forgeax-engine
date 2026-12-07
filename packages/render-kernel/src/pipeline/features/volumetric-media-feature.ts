// Bounded World-Space Volumetric Scattering Media KernelRenderFeature on KernelRenderGraph:
// Evaluates up to 16 world-space AABB scattering/emission volumes lit by Directional, Point,
// or Spot lights with Henyey-Greenstein phase scattering, 3D density texture sampling,
// DirectionalLight CSM shadow visibility, and scene depth clipping.

import { COLOR_DOMAIN_LINEAR_HDR } from '../../command-stream.js';
import type { KernelAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_R8_UNORM } from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId, TextureId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export const MAX_BOUNDED_VOLUMETRIC_MEDIA = 16;

// Header: inv_vp(16) + csm_vp[4](64) + cam_pos_count(4) + screen_time(4) + shadow_meta(4) = 92 floats
const VOL_MEDIA_HEADER_FLOATS = 92;
const VOL_MEDIA_UBO_FLOATS = VOL_MEDIA_HEADER_FLOATS + MAX_BOUNDED_VOLUMETRIC_MEDIA * 32;

export type BoundedVolumetricLightKind = 'directional' | 'point' | 'spot';

export interface BoundedVolumetricMediumInput {
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly extinction: readonly [number, number, number];
  readonly albedo: readonly [number, number, number];
  readonly emission: readonly [number, number, number];
  readonly anisotropy: number;
  readonly maxDistance: number;
  readonly lightKind: BoundedVolumetricLightKind;
  readonly lightPosition: readonly [number, number, number];
  readonly lightDirection: readonly [number, number, number];
  readonly lightColor: readonly [number, number, number];
  readonly lightIntensity: number;
  readonly lightRange: number;
  readonly lightDecay: number;
  readonly lightOuterCos: number;
  readonly lightInnerCos: number;
  readonly animatedDensity?: boolean | undefined;
  readonly densityTextureId?: TextureId | undefined;
  readonly samplingMode?: 0 | 1 | 2 | 3 | undefined;
  readonly castShadow?: boolean | undefined;
}

export interface BoundedVolumetricMediaFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface BoundedVolumetricMediaFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setMedia(media: readonly BoundedVolumetricMediumInput[] | undefined): boolean;
  dispose(): void;
}

function buildBoundedVolumetricMediaWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  return /* wgsl */ `
const PI: f32 = 3.141592653589793;
const FOUR_PI: f32 = 12.566370614359172;

struct VolMediumGpu {
  bounds_min_aniso: vec4<f32>,
  bounds_max_maxdist: vec4<f32>,
  ext_kind: vec4<f32>,
  albedo_intensity: vec4<f32>,
  emission_range: vec4<f32>,
  light_pos_outer: vec4<f32>,
  light_dir_inner: vec4<f32>,
  light_col_decay: vec4<f32>,
};

struct VolFogUniform {
  inv_vp: mat4x4<f32>,
  csm_vp: array<mat4x4<f32>, 4>,
  cam_pos_count: vec4<f32>,
  screen_time: vec4<f32>,
  // x: hasShadow (0|1), y: csmCount, z: atlasCols, w: atlasRows
  shadow_meta: vec4<f32>,
  media: array<VolMediumGpu, 16>,
};

@group(0) @binding(0) var t_hdr: texture_2d<f32>;
@group(0) @binding(1) var t_depth: ${depthType};
@group(0) @binding(2) var s_lin: sampler;
@group(0) @binding(3) var<uniform> u_vol: VolFogUniform;
@group(0) @binding(4) var s_density: sampler;
@group(0) @binding(5) var t_shadow: texture_depth_2d;
@group(0) @binding(6) var t_density0: texture_3d<f32>;
@group(0) @binding(7) var t_density1: texture_3d<f32>;
@group(0) @binding(8) var t_density2: texture_3d<f32>;
@group(0) @binding(9) var t_density3: texture_3d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}

fn hg_phase_scaled(cos_theta: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cos_theta, 1e-4);
  return (1.0 - g2) / (denom * sqrt(denom));
}

fn intersect_aabb(ro: vec3<f32>, rd: vec3<f32>, bmin: vec3<f32>, bmax: vec3<f32>) -> vec2<f32> {
  let inv = vec3<f32>(
    select(1.0 / rd.x, 1e9, abs(rd.x) < 1e-6),
    select(1.0 / rd.y, 1e9, abs(rd.y) < 1e-6),
    select(1.0 / rd.z, 1e9, abs(rd.z) < 1e-6),
  );
  let t0 = (bmin - ro) * inv;
  let t1 = (bmax - ro) * inv;
  let tmin = min(t0, t1);
  let tmax = max(t0, t1);
  let enter_t = max(max(tmin.x, tmin.y), tmin.z);
  let exit_t = min(min(tmax.x, tmax.y), tmax.z);
  return vec2<f32>(enter_t, exit_t);
}

fn sample_density_slot(slot: u32, uvw: vec3<f32>) -> vec4<f32> {
  if (slot == 0u) {
    return textureSampleLevel(t_density0, s_density, uvw, 0.0);
  }
  if (slot == 1u) {
    return textureSampleLevel(t_density1, s_density, uvw, 0.0);
  }
  if (slot == 2u) {
    return textureSampleLevel(t_density2, s_density, uvw, 0.0);
  }
  return textureSampleLevel(t_density3, s_density, uvw, 0.0);
}

fn density_slot_dims(slot: u32) -> vec3<f32> {
  if (slot == 0u) {
    return vec3<f32>(textureDimensions(t_density0));
  }
  if (slot == 1u) {
    return vec3<f32>(textureDimensions(t_density1));
  }
  if (slot == 2u) {
    return vec3<f32>(textureDimensions(t_density2));
  }
  return vec3<f32>(textureDimensions(t_density3));
}

fn eval_volume_optical(slot: u32, sample_p: vec3<f32>, uvw: vec3<f32>, mode: u32, proc_anim: bool, time: f32) -> vec4<f32> {
  if (mode == 3u) {
    if (proc_anim) {
      let q = uvw * 12.56637 + vec3<f32>(3.4, 1.7, 2.3) * time;
      let d = clamp(1.0 + 0.65 * (sin(q.x) * cos(q.y) + 0.6 * cos(q.z + q.x * 0.7)), 0.1, 2.4);
      return vec4<f32>(d);
    }
    return vec4<f32>(1.0);
  }
  if (slot >= 4u) {
    return vec4<f32>(1.0);
  }
  if (mode == 1u) {
    let d = max(sample_density_slot(slot, clamp(uvw, vec3<f32>(0.0), vec3<f32>(1.0))).r, 0.0);
    return vec4<f32>(d);
  }
  if (mode == 2u) {
    let half_texel = vec3<f32>(0.5) / max(density_slot_dims(slot), vec3<f32>(1.0));
    let f = sample_density_slot(slot, clamp(uvw, half_texel, vec3<f32>(1.0) - half_texel));
    let d = max(f.a, 0.0);
    return vec4<f32>(clamp(f.rgb, vec3<f32>(0.0), vec3<f32>(d)), d);
  }
  let ts = vec3<f32>(time, 0.0, time * 0.3);
  let g0 = sample_density_slot(slot, fract((sample_p + ts) * 0.1)).r + 0.5;
  let g1 = sample_density_slot(slot, fract((sample_p + ts) * 0.05)).r + 0.5;
  let g2 = sample_density_slot(slot, fract((sample_p + ts * 2.0) * 0.02)).r + 0.5;
  return vec4<f32>(max(2.0 * (g0 * g1 * g2) - 1.0, 0.0));
}

fn eval_dir_shadow_vis(world_pos: vec3<f32>) -> f32 {
  if (u_vol.shadow_meta.x < 0.5) {
    return 1.0;
  }
  let csm_count = min(max(u32(u_vol.shadow_meta.y + 0.5), 1u), 4u);
  let cols_u = max(u32(u_vol.shadow_meta.z + 0.5), 1u);
  let rows_f = max(u_vol.shadow_meta.w, 1.0);
  let cols_f = f32(cols_u);
  let sh_dims = vec2<f32>(textureDimensions(t_shadow));
  let max_px = vec2<i32>(sh_dims) - vec2<i32>(1);

  for (var c: u32 = 0u; c < csm_count; c = c + 1u) {
    let clip = u_vol.csm_vp[c] * vec4<f32>(world_pos, 1.0);
    if (abs(clip.w) <= 1e-5) {
      continue;
    }
    let ndc = clip.xyz / clip.w;
    let tile_uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    if (tile_uv.x >= 0.002 && tile_uv.x <= 0.998 && tile_uv.y >= 0.002 && tile_uv.y <= 0.998 && ndc.z >= 0.0 && ndc.z <= 1.0) {
      let col = f32(c % cols_u);
      let row = f32(c / cols_u);
      let rect_xy = vec2<f32>(col / cols_f, row / rows_f);
      let rect_zw = vec2<f32>(1.0 / cols_f, 1.0 / rows_f);
      let atlas_uv = rect_xy + tile_uv * rect_zw;
      let fpx = atlas_uv * sh_dims - vec2<f32>(0.5);
      let bpx = vec2<i32>(floor(fpx));
      let ref_d = clamp(ndc.z - 0.0015, 0.0, 1.0);
      let d00 = textureLoad(t_shadow, clamp(bpx, vec2<i32>(0), max_px), 0);
      let d10 = textureLoad(t_shadow, clamp(bpx + vec2<i32>(1, 0), vec2<i32>(0), max_px), 0);
      let d01 = textureLoad(t_shadow, clamp(bpx + vec2<i32>(0, 1), vec2<i32>(0), max_px), 0);
      let d11 = textureLoad(t_shadow, clamp(bpx + vec2<i32>(1, 1), vec2<i32>(0), max_px), 0);
      let v0 = select(0.0, 1.0, ref_d <= d00);
      let v1 = select(0.0, 1.0, ref_d <= d10);
      let v2 = select(0.0, 1.0, ref_d <= d01);
      let v3 = select(0.0, 1.0, ref_d <= d11);
      return (v0 + v1 + v2 + v3) * 0.25;
    }
  }
  return 1.0;
}

fn eval_medium_light(m: VolMediumGpu, flags: u32, world_pos: vec3<f32>, rd: vec3<f32>) -> vec3<f32> {
  let kind = flags & 3u;
  let intensity = m.albedo_intensity.w;
  let l_col = m.light_col_decay.rgb * intensity;
  var l_dir = vec3<f32>(0.0, 1.0, 0.0);
  var atten = 1.0;
  if (kind == 0u) {
    let d = m.light_dir_inner.xyz;
    let dl = length(d);
    l_dir = select(vec3<f32>(0.0, 1.0, 0.0), -d / dl, dl > 1e-5);
    if ((flags & 16u) != 0u) {
      atten = eval_dir_shadow_vis(world_pos);
    }
  } else {
    let to_l = m.light_pos_outer.xyz - world_pos;
    let dist_sq = max(dot(to_l, to_l), 0.0001);
    let dist = sqrt(dist_sq);
    l_dir = to_l / dist;
    let decay = m.light_col_decay.w;
    if (decay > 0.0) {
      atten = select(1.0 / pow(max(dist, 0.01), decay), 1.0 / dist_sq, abs(decay - 2.0) < 0.01);
    }
    let rng = m.emission_range.w;
    if (rng > 0.0 && rng < 1e8) {
      let ratio = dist / rng;
      let win = clamp(1.0 - ratio * ratio * ratio * ratio, 0.0, 1.0);
      atten = atten * win * win;
    }
    if (kind == 2u) {
      let sdir = normalize(m.light_dir_inner.xyz);
      let cos_t = dot(-l_dir, sdir);
      let outer_c = m.light_pos_outer.w;
      let inner_c = max(m.light_dir_inner.w, outer_c + 0.001);
      atten = atten * smoothstep(outer_c, inner_c, cos_t);
    }
  }
  let cos_scat = dot(rd, l_dir);
  let phase = hg_phase_scaled(cos_scat, clamp(m.bounds_min_aniso.w, -0.95, 0.95));
  return l_col * (atten * phase);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let scene_col = textureSample(t_hdr, s_lin, in.uv);
  let count = min(u32(u_vol.cam_pos_count.w + 0.5), 16u);
  if (count == 0u) {
    return scene_col;
  }
  let dims = textureDimensions(t_depth);
  let px = vec2<i32>(clamp(in.uv * vec2<f32>(dims), vec2<f32>(0.0), vec2<f32>(dims) - vec2<f32>(1.0)));
  let depth = textureLoad(t_depth, px, 0);
  let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0, min(depth, 0.99999), 1.0);
  let wp_h = u_vol.inv_vp * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);
  let ro = u_vol.cam_pos_count.xyz;
  let to_p = wp - ro;
  let scene_dist = select(length(to_p), 1e6, depth >= 0.99999);
  let rd = normalize(to_p);

  var total_tr = vec3<f32>(1.0);
  var total_scatter = vec3<f32>(0.0);

  for (var mi: u32 = 0u; mi < count; mi = mi + 1u) {
    let m = u_vol.media[mi];
    let hit = intersect_aabb(ro, rd, m.bounds_min_aniso.xyz, m.bounds_max_maxdist.xyz);
    let t_start = max(hit.x, 0.0);
    let t_end = min(min(hit.y, scene_dist), m.bounds_max_maxdist.w);
    if (t_end <= t_start + 1e-4) {
      continue;
    }
    let steps: u32 = 48u;
    let ds = (t_end - t_start) / f32(steps);
    let base_sigma_t = max(m.ext_kind.xyz, vec3<f32>(0.0));
    let base_albedo = clamp(m.albedo_intensity.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
    let flags = u32(m.ext_kind.w + 0.5);
    let samp_mode = (flags >> 2u) & 3u;
    let proc_anim = (flags & 32u) != 0u;
    let span = max(m.bounds_max_maxdist.xyz - m.bounds_min_aniso.xyz, vec3<f32>(1e-3));
    var med_tr = vec3<f32>(1.0);
    var med_scatter = vec3<f32>(0.0);
    for (var s: u32 = 0u; s < steps; s = s + 1u) {
      let t = t_start + (f32(s) + 0.5) * ds;
      let sample_p = ro + rd * t;
      let uvw = (sample_p - m.bounds_min_aniso.xyz) / span;
      let opt = eval_volume_optical(mi, sample_p, uvw, samp_mode, proc_anim, u_vol.screen_time.z);
      let local_d = opt.w;
      if (local_d <= 1e-6) {
        continue;
      }
      let sigma_t = base_sigma_t * local_d;
      let local_alb = select(base_albedo, base_albedo * (opt.rgb / max(local_d, 1e-6)), samp_mode == 2u);
      let local_tr = exp(-sigma_t * ds);
      let in_rad = eval_medium_light(m, flags, sample_p, rd);
      let scatter_step = local_alb * in_rad * select(vec3<f32>(0.0), vec3<f32>(1.0) - local_tr, sigma_t > vec3<f32>(1e-6)) + m.emission_range.xyz * (local_d * ds);
      med_scatter = med_scatter + med_tr * scatter_step;
      med_tr = med_tr * local_tr;
    }
    total_scatter = total_scatter + total_tr * med_scatter;
    total_tr = total_tr * med_tr;
  }

  return vec4<f32>(scene_col.rgb * total_tr + total_scatter, scene_col.a);
}
`;
}

function packBoundedMedium(
  out: Float32Array,
  base: number,
  medium: BoundedVolumetricMediumInput,
): void {
  const kindCode = medium.lightKind === 'directional' ? 0 : medium.lightKind === 'spot' ? 2 : 1;
  const hasTex = medium.densityTextureId !== undefined;
  const sampMode = hasTex ? (medium.samplingMode ?? 0) : 3;
  const procAnimBit = !hasTex && medium.animatedDensity === true ? 32 : 0;
  const shadowBit = medium.castShadow === true ? 16 : 0;
  out[base] = medium.boundsMin[0];
  out[base + 1] = medium.boundsMin[1];
  out[base + 2] = medium.boundsMin[2];
  out[base + 3] = medium.anisotropy;
  out[base + 4] = medium.boundsMax[0];
  out[base + 5] = medium.boundsMax[1];
  out[base + 6] = medium.boundsMax[2];
  out[base + 7] = medium.maxDistance;
  out[base + 8] = medium.extinction[0];
  out[base + 9] = medium.extinction[1];
  out[base + 10] = medium.extinction[2];
  out[base + 11] = kindCode | ((sampMode & 3) << 2) | shadowBit | procAnimBit;
  out[base + 12] = medium.albedo[0];
  out[base + 13] = medium.albedo[1];
  out[base + 14] = medium.albedo[2];
  out[base + 15] = medium.lightIntensity;
  out[base + 16] = medium.emission[0];
  out[base + 17] = medium.emission[1];
  out[base + 18] = medium.emission[2];
  out[base + 19] = medium.lightRange;
  out[base + 20] = medium.lightPosition[0];
  out[base + 21] = medium.lightPosition[1];
  out[base + 22] = medium.lightPosition[2];
  out[base + 23] = medium.lightOuterCos;
  out[base + 24] = medium.lightDirection[0];
  out[base + 25] = medium.lightDirection[1];
  out[base + 26] = medium.lightDirection[2];
  out[base + 27] = medium.lightInnerCos;
  out[base + 28] = medium.lightColor[0];
  out[base + 29] = medium.lightColor[1];
  out[base + 30] = medium.lightColor[2];
  out[base + 31] = medium.lightDecay;
}

export function createBoundedVolumetricMediaFeature(
  assets: KernelAssetApi,
  options: BoundedVolumetricMediaFeatureOptions = {},
): Result<BoundedVolumetricMediaFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.volumetric-media';

  const default3dRes = assets.createTexture({
    width: 1,
    height: 1,
    arrayLayerCount: 1,
    dimension: '3d',
    format: TEXTURE_FORMAT_R8_UNORM,
    label: `${featureName}.default3d`,
  });
  if (!default3dRes.ok) return default3dRes;
  const defaultDensityTexId: TextureId = default3dRes.value;

  const res = assets.registerShaderProgram({
    code: buildBoundedVolumetricMediaWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: featureName,
  });
  if (!res.ok) return res;

  const msaaRes = assets.registerShaderProgram({
    code: buildBoundedVolumetricMediaWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.msaa`,
  });
  const shaderId: ShaderProgramId = res.value;
  const shaderMsaaId: ShaderProgramId = msaaRes.ok ? msaaRes.value : shaderId;

  const uboF32 = new Float32Array(VOL_MEDIA_UBO_FLOATS);
  const uboBytes = new Uint8Array(uboF32.buffer, uboF32.byteOffset, uboF32.byteLength);
  const invVpScratch = new Float32Array(16);
  let activeMedia: readonly BoundedVolumetricMediumInput[] = [];
  let hadActiveMedia = false;

  const packUniforms = (frame: KernelStandardPipelineFrame, hasShadowTarget: boolean): void => {
    uboF32.fill(0);
    kernelMat4Invert(frame.camera.viewProj, invVpScratch);
    uboF32.set(invVpScratch, 0);
    const csmCount = Math.min(frame.cascadeCount, 4);
    for (let c = 0; c < csmCount; c++) {
      const vp = frame.cascadeVps[c];
      if (vp !== undefined) uboF32.set(vp, 16 + c * 16);
    }
    uboF32[80] = frame.camera.position[0];
    uboF32[81] = frame.camera.position[1];
    uboF32[82] = frame.camera.position[2];
    const count = Math.min(activeMedia.length, MAX_BOUNDED_VOLUMETRIC_MEDIA);
    uboF32[83] = count;
    uboF32[84] = frame.width;
    uboF32[85] = frame.height;
    uboF32[86] = frame.elapsedSeconds ?? 0;
    uboF32[88] = hasShadowTarget && frame.hasShadowLight && csmCount > 0 ? 1 : 0;
    uboF32[89] = csmCount;
    uboF32[90] = Math.max(1, frame.shadowAtlasCols);
    uboF32[91] = Math.max(1, frame.shadowAtlasRows);
    for (let i = 0; i < count; i++) {
      packBoundedMedium(
        uboF32,
        VOL_MEDIA_HEADER_FLOATS + i * 32,
        activeMedia[i] as BoundedVolumetricMediumInput,
      );
    }
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'before-transparent',
    enabled: options.enabled ?? false,
    install(builder, targets) {
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depth = targets.sceneDepth;
      if (srcColor === undefined || depth === undefined) return ok(undefined);
      const injectTex = builder.createTexture(`${featureName}.inject`, {
        format: hdrFormat,
        width: 1,
        height: 1,
        colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      });
      if (!injectTex.ok) return injectTex;
      const integrateTex = builder.createTexture(`${featureName}.integrate`, {
        format: hdrFormat,
        width: 1,
        height: 1,
        colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      });
      if (!integrateTex.ok) return integrateTex;
      const temporalTex = builder.createTexture(`${featureName}.temporal`, {
        format: hdrFormat,
        width: 1,
        height: 1,
        colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      });
      if (!temporalTex.ok) return temporalTex;
      const dstRes = builder.createTexture(`${featureName}.out`, {
        format: hdrFormat,
        colorDomain: COLOR_DOMAIN_LINEAR_HDR,
      });
      if (!dstRes.ok) return dstRes;

      const stagePasses: readonly (readonly [
        string,
        readonly (typeof injectTex.value)[],
        typeof injectTex.value,
      ])[] = [
        ['volume-inject', [], injectTex.value],
        ['volume-integrate', [injectTex.value], integrateTex.value],
        ['volume-temporal', [integrateTex.value], temporalTex.value],
      ];
      for (const [passName, reads, target] of stagePasses) {
        const stageRes = builder.addRasterPass(passName, {
          reads,
          colorAttachments: [
            { target, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          encode: () => undefined,
        });
        if (!stageRes.ok) return stageRes;
      }

      const depthView = builder.view(depth, { aspect: 'depth-only' });
      const shadowView =
        targets.shadowMap !== undefined
          ? builder.view(targets.shadowMap, { aspect: 'depth-only' })
          : undefined;
      let bgId = 0;
      const passRes = builder.addRasterPass('volume-composite', {
        reads: [
          srcColor,
          depthView,
          temporalTex.value,
          ...(shadowView === undefined ? [] : [shadowView]),
        ],
        colorAttachments: [
          { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, r) => {
          packUniforms(frame, shadowView !== undefined);
          const slice = r.writeUniform(uboBytes);
          const b = r.beginBindingSet();
          r.bindTexture(b, 0, srcColor);
          r.bindTexture(b, 1, depthView);
          b.bindSampler(2, frame.postSampler);
          b.bindUniformSlice(3, slice.offset, slice.length);
          b.bindSampler(4, frame.defaultMaterialSampler);
          if (shadowView !== undefined) r.bindTexture(b, 5, shadowView);
          else b.bindTexture(5, frame.defaultShadowTexture);
          for (let ti = 0; ti < 4; ti++) {
            b.bindTexture(6 + ti, activeMedia[ti]?.densityTextureId ?? defaultDensityTexId);
          }
          bgId = b.finish();
        },
        encode: (pass, frame) => {
          if (bgId === 0) return;
          const isMsaa = frame.camera.sampleCount === 4 && frame.outputTextureIds === undefined;
          pass.drawFullscreen(isMsaa ? shaderMsaaId : shaderId, bgId as BindingSetId);
        },
      });
      if (!passRes.ok) return passRes;
      targets.setCurrentColor?.(dstRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setMedia(media) {
      const next = media !== undefined && media.length > 0 ? media.slice() : [];
      const had = hadActiveMedia;
      const has = next.length > 0;
      activeMedia = next;
      hadActiveMedia = has;
      return had !== has;
    },
    dispose() {
      activeMedia = [];
      hadActiveMedia = false;
    },
  });
}
