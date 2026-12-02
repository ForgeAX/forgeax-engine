// Native KernelRenderFeature implementing ThreeVolumetricFogOptions (world-space AABB uniform
// scattering media lit by DirectionalLight, PointLight, or SpotLight) on direct-kernel.
// Runs at stage 'after-transparent' in linear HDR space before Bloom and Output Transform.

import {
  type BindingSetId,
  COLOR_DOMAIN_LINEAR_HDR,
  type KernelAssetApi,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  kernelMat4Invert,
  ok,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import {
  type DirectionalLight,
  type PointLight,
  type SpotLight,
  Vector3,
} from 'three/src/Three.Core.js';
import type { ThreeVolumetricFogOptions } from '../volumetric-fog-validate';

const MAX_VOLUMETRIC_MEDIA = 4;
const VOL_FOG_FEATURE_NAME = 'three.direct.volumetric-fog';
// Header: inv_vp (16) + cam_pos_count (4) + light_meta_pad (4) = 24 floats
// Per medium (4): bounds_min_aniso (4) + bounds_max_maxdist (4) + ext_kind (4) +
//                 albedo_intensity (4) + emission_range (4) + light_pos_outer (4) +
//                 light_dir_inner (4) + light_col_decay (4) = 32 floats
// Total: 24 + 4 * 32 = 152 floats = 608 bytes
const VOL_FOG_UBO_FLOATS = 24 + MAX_VOLUMETRIC_MEDIA * 32;

const WGSL_DIRECT_VOLUMETRIC_FOG = /* wgsl */ `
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
@group(0) @binding(1) var t_depth: texture_depth_2d;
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

const tmpPos = new Vector3();
const tmpTarget = new Vector3();

function packSingleMedium(
  out: Float32Array,
  base: number,
  medium: ThreeVolumetricFogOptions,
): void {
  const light = medium.light as DirectionalLight | PointLight | SpotLight;
  light.updateMatrixWorld();
  tmpPos.setFromMatrixPosition(light.matrixWorld);
  let kind = 1; // point
  let dx = 0;
  let dy = -1;
  let dz = 0;
  let range = 1e9;
  let outerCos = 0.5;
  let innerCos = 0.7;
  let decay = 2;

  if ('isDirectionalLight' in light && light.isDirectionalLight) {
    kind = 0;
    light.target.updateMatrixWorld();
    tmpTarget.setFromMatrixPosition(light.target.matrixWorld);
    const vx = tmpTarget.x - tmpPos.x;
    const vy = tmpTarget.y - tmpPos.y;
    const vz = tmpTarget.z - tmpPos.z;
    const len = Math.hypot(vx, vy, vz);
    if (len > 1e-5) {
      dx = vx / len;
      dy = vy / len;
      dz = vz / len;
    }
  } else if ('isSpotLight' in light && light.isSpotLight) {
    kind = 2;
    light.target.updateMatrixWorld();
    tmpTarget.setFromMatrixPosition(light.target.matrixWorld);
    const vx = tmpTarget.x - tmpPos.x;
    const vy = tmpTarget.y - tmpPos.y;
    const vz = tmpTarget.z - tmpPos.z;
    const len = Math.hypot(vx, vy, vz);
    if (len > 1e-5) {
      dx = vx / len;
      dy = vy / len;
      dz = vz / len;
    }
    range = light.distance > 0 ? light.distance : 1e9;
    outerCos = Math.cos(light.angle);
    innerCos = Math.cos(light.angle * (1 - light.penumbra));
    decay = light.decay;
  } else if ('isPointLight' in light && light.isPointLight) {
    kind = 1;
    range = light.distance > 0 ? light.distance : 1e9;
    decay = light.decay;
  }

  out[base] = medium.bounds.min[0];
  out[base + 1] = medium.bounds.min[1];
  out[base + 2] = medium.bounds.min[2];
  out[base + 3] = medium.anisotropy;
  out[base + 4] = medium.bounds.max[0];
  out[base + 5] = medium.bounds.max[1];
  out[base + 6] = medium.bounds.max[2];
  out[base + 7] = medium.maxDistance;
  out[base + 8] = medium.extinction[0];
  out[base + 9] = medium.extinction[1];
  out[base + 10] = medium.extinction[2];
  out[base + 11] = kind;
  out[base + 12] = medium.albedo[0];
  out[base + 13] = medium.albedo[1];
  out[base + 14] = medium.albedo[2];
  out[base + 15] = light.intensity;
  out[base + 16] = medium.emission[0];
  out[base + 17] = medium.emission[1];
  out[base + 18] = medium.emission[2];
  out[base + 19] = range;
  out[base + 20] = tmpPos.x;
  out[base + 21] = tmpPos.y;
  out[base + 22] = tmpPos.z;
  out[base + 23] = outerCos;
  out[base + 24] = dx;
  out[base + 25] = dy;
  out[base + 26] = dz;
  out[base + 27] = innerCos;
  out[base + 28] = light.color.r;
  out[base + 29] = light.color.g;
  out[base + 30] = light.color.b;
  out[base + 31] = decay;
}

const WGSL_DIRECT_VOLUMETRIC_FOG_MSAA = WGSL_DIRECT_VOLUMETRIC_FOG.replace(
  '@group(0) @binding(1) var t_depth: texture_depth_2d;',
  '@group(0) @binding(1) var t_depth: texture_depth_multisampled_2d;',
);

export class DirectVolumetricFogController {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  private readonly shaderId: ShaderProgramId;
  private readonly shaderMsaaId: ShaderProgramId;
  private readonly hdrFormat: GPUTextureFormat;
  private readonly uboF32 = new Float32Array(VOL_FOG_UBO_FLOATS);
  private readonly uboBytes: Uint8Array;
  private readonly invVpScratch = new Float32Array(16);
  private activeMedia: readonly ThreeVolumetricFogOptions[] = [];

  constructor(
    shaderId: ShaderProgramId,
    shaderMsaaId: ShaderProgramId,
    hdrFormat: GPUTextureFormat,
  ) {
    this.shaderId = shaderId;
    this.shaderMsaaId = shaderMsaaId;
    this.hdrFormat = hdrFormat;
    this.uboBytes = new Uint8Array(
      this.uboF32.buffer,
      this.uboF32.byteOffset,
      this.uboF32.byteLength,
    );
    this.feature = {
      name: VOL_FOG_FEATURE_NAME,
      stage: 'after-transparent',
      enabled: false,
      install: (builder, targets) => {
        const srcColor = targets.currentColor;
        const depth = targets.sceneDepth;
        if (srcColor === undefined || depth === undefined) return ok(undefined);
        const dstRes = builder.createTexture('three.direct.volumetric-fog.out', {
          format: this.hdrFormat,
          colorDomain: COLOR_DOMAIN_LINEAR_HDR,
        });
        if (!dstRes.ok) return dstRes;
        const depthView = builder.view(depth, { aspect: 'depth-only' });
        let bgId = 0;
        const passRes = builder.addRasterPass('three.direct.volumetric-fog', {
          reads: [srcColor, depthView],
          colorAttachments: [
            { target: dstRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare: (frame, res) => {
            this.packUniforms(frame);
            const slice = res.writeUniform(this.uboBytes);
            const b = res.beginBindingSet();
            res.bindTexture(b, 0, srcColor);
            res.bindTexture(b, 1, depthView);
            b.bindSampler(2, frame.postSampler);
            b.bindUniformSlice(3, slice.offset, slice.length);
            bgId = b.finish();
          },
          encode: (pass, frame) => {
            if (bgId === 0) return;
            const isMsaa = frame.camera.sampleCount === 4 && frame.outputTextureIds === undefined;
            pass.drawFullscreen(isMsaa ? this.shaderMsaaId : this.shaderId, bgId as BindingSetId);
          },
        });
        if (!passRes.ok) return passRes;
        targets.setCurrentColor?.(dstRes.value);
        return ok(undefined);
      },
    };
  }

  static create(
    assets: KernelAssetApi,
    hdrFormat: GPUTextureFormat,
  ): DirectVolumetricFogController | undefined {
    const res = assets.registerShaderProgram({
      code: WGSL_DIRECT_VOLUMETRIC_FOG,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      label: 'three.direct.volumetric-fog',
    });
    if (!res.ok) return undefined;
    const msaaRes = assets.registerShaderProgram({
      code: WGSL_DIRECT_VOLUMETRIC_FOG_MSAA,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      label: 'three.direct.volumetric-fog.msaa',
    });
    const msaaId = msaaRes.ok ? msaaRes.value : res.value;
    return new DirectVolumetricFogController(res.value, msaaId, hdrFormat);
  }

  get featureName(): string {
    return VOL_FOG_FEATURE_NAME;
  }

  setActiveMedia(media: readonly ThreeVolumetricFogOptions[] | undefined): boolean {
    const next = media ?? [];
    const hadMedia = this.activeMedia.length > 0;
    const hasMedia = next.length > 0;
    this.activeMedia = next;
    return hadMedia !== hasMedia;
  }

  private packUniforms(frame: KernelStandardPipelineFrame): void {
    const out = this.uboF32;
    out.fill(0);
    kernelMat4Invert(frame.camera.viewProj, this.invVpScratch);
    out.set(this.invVpScratch, 0);
    out[16] = frame.camera.position[0];
    out[17] = frame.camera.position[1];
    out[18] = frame.camera.position[2];
    const count = Math.min(this.activeMedia.length, MAX_VOLUMETRIC_MEDIA);
    out[19] = count;
    out[20] = frame.width;
    out[21] = frame.height;
    for (let i = 0; i < count; i++) {
      packSingleMedium(out, 24 + i * 32, this.activeMedia[i] as ThreeVolumetricFogOptions);
    }
  }
}
