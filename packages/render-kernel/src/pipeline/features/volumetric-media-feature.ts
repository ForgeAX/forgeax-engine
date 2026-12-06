// Bounded World-Space Volumetric Scattering Media KernelRenderFeature on KernelRenderGraph:
// Evaluates up to 4 world-space AABB scattering/emission volumes lit by Directional, Point,
// or Spot lights with Henyey-Greenstein phase scattering and scene depth clipping.
// Shared single authority across Native ECS and Three.js Direct on Dawn WebGPU & Native Rust wgpu.

import { COLOR_DOMAIN_LINEAR_HDR } from '../../command-stream.js';
import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export const MAX_BOUNDED_VOLUMETRIC_MEDIA = 4;

// Header: inv_vp (16) + cam_pos_count (4) + screen_time (4) = 24 floats
// Per medium (4): 8 vec4 = 32 floats -> Total: 24 + 128 = 152 floats = 608 bytes
const VOL_MEDIA_UBO_FLOATS = 24 + MAX_BOUNDED_VOLUMETRIC_MEDIA * 32;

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
const PI: f32 = 3.14159265359;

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
  cam_pos_count: vec4<f32>,
  screen_time: vec4<f32>,
  media: array<VolMediumGpu, 4>,
};

@group(0) @binding(0) var t_hdr: texture_2d<f32>;
@group(0) @binding(1) var t_depth: ${depthType};
@group(0) @binding(2) var s_lin: sampler;
@group(0) @binding(3) var<uniform> u_vol: VolFogUniform;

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

fn hg_phase(cos_theta: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cos_theta, 1e-4);
  return (1.0 - g2) / (4.0 * PI * denom * sqrt(denom));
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

fn eval_medium_light(m: VolMediumGpu, world_pos: vec3<f32>, rd: vec3<f32>) -> vec3<f32> {
  let kind = u32(m.ext_kind.w + 0.5);
  let intensity = m.albedo_intensity.w;
  let l_col = m.light_col_decay.rgb * intensity;
  var l_dir = vec3<f32>(0.0, 1.0, 0.0);
  var atten = 1.0;
  if (kind == 0u) {
    let d = m.light_dir_inner.xyz;
    let dl = length(d);
    l_dir = select(vec3<f32>(0.0, 1.0, 0.0), -d / dl, dl > 1e-5);
  } else {
    let to_l = m.light_pos_outer.xyz - world_pos;
    let dist_sq = max(dot(to_l, to_l), 0.01);
    let dist = sqrt(dist_sq);
    l_dir = to_l / dist;
    let decay = m.light_col_decay.w;
    if (decay > 0.0) {
      atten = select(1.0 / pow(max(dist, 0.1), decay), 1.0 / dist_sq, abs(decay - 2.0) < 0.01);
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
  let phase = hg_phase(cos_scat, clamp(m.bounds_min_aniso.w, -0.95, 0.95));
  return l_col * (atten * phase);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let scene_col = textureSample(t_hdr, s_lin, in.uv);
  let count = min(u32(u_vol.cam_pos_count.w + 0.5), 4u);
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

  let jitter = fract(sin(dot(in.pos.xy, vec2<f32>(12.9898, 78.233))) * 43758.5453);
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
    let steps: u32 = 24u;
    let ds = (t_end - t_start) / f32(steps);
    let sigma_t = max(m.ext_kind.xyz, vec3<f32>(0.0));
    let sigma_s = sigma_t * clamp(m.albedo_intensity.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
    let step_tr = exp(-sigma_t * ds);
    var med_tr = vec3<f32>(1.0);
    var med_scatter = vec3<f32>(0.0);
    for (var s: u32 = 0u; s < steps; s = s + 1u) {
      let t = t_start + (f32(s) + jitter) * ds;
      let sample_p = ro + rd * t;
      let in_rad = eval_medium_light(m, sample_p, rd);
      let contrib = (sigma_s * in_rad + m.emission_range.xyz) * ds;
      med_scatter = med_scatter + med_tr * contrib;
      med_tr = med_tr * step_tr;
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
  out[base + 11] = kindCode;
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

/**
 * Creates a unified Bounded World-Space Volumetric Media `KernelRenderFeature` over `KernelRenderGraph`.
 * Consumed directly by both Native ECS scenes and Three.js `DirectVolumetricFogController`.
 */
export function createBoundedVolumetricMediaFeature(
  assets: KernelAssetApi,
  options: BoundedVolumetricMediaFeatureOptions = {},
): Result<BoundedVolumetricMediaFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.volumetric-media';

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

  const packUniforms = (frame: KernelStandardPipelineFrame): void => {
    uboF32.fill(0);
    kernelMat4Invert(frame.camera.viewProj, invVpScratch);
    uboF32.set(invVpScratch, 0);
    uboF32[16] = frame.camera.position[0];
    uboF32[17] = frame.camera.position[1];
    uboF32[18] = frame.camera.position[2];
    const count = Math.min(activeMedia.length, MAX_BOUNDED_VOLUMETRIC_MEDIA);
    uboF32[19] = count;
    uboF32[20] = frame.width;
    uboF32[21] = frame.height;
    for (let i = 0; i < count; i++) {
      packBoundedMedium(uboF32, 24 + i * 32, activeMedia[i] as BoundedVolumetricMediumInput);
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
      let bgId = 0;
      const passRes = builder.addRasterPass('volume-composite', {
        reads: [srcColor, depthView, temporalTex.value],
        colorAttachments: [
          { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, r) => {
          packUniforms(frame);
          const slice = r.writeUniform(uboBytes);
          const b = r.beginBindingSet();
          r.bindTexture(b, 0, srcColor);
          r.bindTexture(b, 1, depthView);
          b.bindSampler(2, frame.postSampler);
          b.bindUniformSlice(3, slice.offset, slice.length);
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
