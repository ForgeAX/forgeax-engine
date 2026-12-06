// Planar Reflection Composite KernelRenderFeature on KernelRenderGraph:
//   - Consumes scene HDR color, scene depth, G-Buffer normal + metal/roughness, and an
//     externally captured 2D planar reflection texture rendered from the mirrored camera.
//   - Reconstructs world position and world normal, applies Unreal/Three-style plane distance
//     fade, normal angle fade, optional shading-normal ray distortion, and Fresnel + roughness
//     energy-conserving compositing.
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId, TextureId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import { fogModeToCode } from '../shared-shaders.js';
import type { KernelStandardFogInput, KernelStandardPipelineFrame } from '../types.js';

function buildPlanarReflectionWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct PlanarUniforms {
  inv_view_proj: mat4x4<f32>,
  inv_view: mat4x4<f32>,
  refl_view_proj: mat4x4<f32>,
  // xyz: camera pos, w: normalMode (0=view, 1=view-packed, 2=world)
  cam_mode: vec4<f32>,
  // xyz: unit plane normal, w: plane distance
  plane: vec4<f32>,
  // x: distFadeStart, y: distFadeEnd, z: cosAngleFadeEnd, w: cosAngleFadeStart
  fade: vec4<f32>,
  // x: distortion, y: intensity, z: maxRoughness, w: enabled
  params: vec4<f32>,
  // x: mipLevelCount, y: exposure, z: 0, w: 0
  mip_exposure: vec4<f32>,
  // xyz: fogColor, w: fogMode
  fog_params0: vec4<f32>,
  // x: density, y: heightFalloff, z: near, w: far
  fog_params1: vec4<f32>,
  // x: maxOpacity, yzw: unused
  fog_params2: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var<uniform> u_planar: PlanarUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var t_metal_rough: texture_2d<f32>;
@group(0) @binding(5) var t_planar: texture_2d<f32>;
@group(0) @binding(6) var s_lin: sampler;
@group(0) @binding(7) var t_diffuse: texture_2d<f32>;

const PLANAR_GLOSSY_MAX_TAPS: u32 = 12u;
const PLANAR_GLOSSY_SPAN: f32 = 2.0;

fn planar_direction_uv(direction: vec3<f32>) -> vec3<f32> {
  let clip = u_planar.refl_view_proj * vec4<f32>(direction, 0.0);
  return vec3<f32>(clip.xy / max(clip.w, 1e-6) * vec2<f32>(0.5, -0.5), clip.w);
}

// Stachowiak 2015 reflected GGX lobe anisotropic mip + major-axis tap filter.
fn sample_planar_glossy(
  lookup: vec2<f32>,
  normal: vec3<f32>,
  to_eye: vec3<f32>,
  roughness: f32,
  mip_count: f32,
) -> vec3<f32> {
  // G-Buffer roughness floor is 0.045 (alpha = 0.002025); treat as exact mirror.
  let alpha = max(roughness * roughness - 0.002025, 0.0);
  if (alpha <= 0.0 || mip_count <= 1.0) {
    return textureSampleLevel(t_planar, s_lin, lookup, 0.0).rgb;
  }
  let r = reflect(-to_eye, normal);
  let center = planar_direction_uv(r);
  if (center.z <= 1e-6) {
    return textureSampleLevel(t_planar, s_lin, lookup, roughness * (mip_count - 1.0)).rgb;
  }
  var in_plane = normal - r * dot(normal, r);
  if (dot(in_plane, in_plane) < 1e-8) {
    in_plane = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), abs(r.x) > 0.9);
    in_plane = in_plane - r * dot(in_plane, r);
  }
  let major = normalize(in_plane);
  let minor = cross(r, major);
  let size = vec2<f32>(textureDimensions(t_planar, 0));
  let major_uv = (planar_direction_uv(normalize(r + 0.01 * major)).xy - center.xy) * 100.0;
  let minor_uv = (planar_direction_uv(normalize(r + 0.01 * minor)).xy - center.xy) * 100.0;
  let ndotv = clamp(dot(normal, to_eye), 1e-3, 1.0);
  let unit = 2.0 * alpha * length(major_uv * size);
  let minor_texels = 1.53 * 2.0 * alpha * ndotv * length(minor_uv * size);
  let span = 2.0 * PLANAR_GLOSSY_SPAN * unit;
  let footprint = max(max(minor_texels, span / (1.25 * f32(PLANAR_GLOSSY_MAX_TAPS - 1u))), 1.0);
  let steps = min(ceil(span / (1.25 * footprint)), f32(PLANAR_GLOSSY_MAX_TAPS - 1u));
  let lod = min(log2(footprint), max(mip_count - 1.0, 0.0));
  if (steps < 2.0) {
    return textureSampleLevel(t_planar, s_lin, lookup, lod).rgb;
  }
  var sum = vec3<f32>(0.0);
  var total = 0.0;
  for (var tap = 0.0; tap <= steps; tap += 1.0) {
    let x = PLANAR_GLOSSY_SPAN * (2.0 * tap / steps - 1.0);
    let w = pow(1.0 + x * x, -1.5);
    let uv = clamp(lookup + major_uv * (2.0 * alpha * x), vec2<f32>(0.0), vec2<f32>(1.0));
    total += w;
    sum += textureSampleLevel(t_planar, s_lin, uv, lod).rgb * w;
  }
  return sum / total;
}

fn eval_display_fog_factor(world_pos: vec3<f32>) -> f32 {
  let fog_mode = u32(max(u_planar.fog_params0.w, 0.0) + 0.5);
  if (fog_mode == 0u) {
    return 0.0;
  }
  let delta = world_pos - u_planar.cam_mode.xyz;
  let dist = length(delta);
  let density = max(u_planar.fog_params1.x, 0.0);
  let falloff = max(u_planar.fog_params1.y, 0.0);
  let f_near = u_planar.fog_params1.z;
  let f_far = max(u_planar.fog_params1.w, f_near + 0.001);
  let max_op = clamp(u_planar.fog_params2.x, 0.0, 1.0);
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    let rho = density * exp(clamp(-falloff * u_planar.cam_mode.y, -60.0, 60.0));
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
  return clamp(fog_f, 0.0, 1.0) * max_op;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let base_col = textureLoad(t_color, cp, 0);

  if (u_planar.params.w < 0.5) {
    return base_col;
  }

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);
  if (depth >= 0.9999) {
    return base_col;
  }

  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let raw_n = textureLoad(t_normal, np, 0).xyz;
  if (dot(raw_n, raw_n) < 1e-4) {
    return base_col;
  }

  let n_mode = u32(u_planar.cam_mode.w + 0.5);
  var world_n = raw_n;
  if (n_mode == 0u) {
    world_n = (u_planar.inv_view * vec4<f32>(raw_n, 0.0)).xyz;
  } else if (n_mode == 1u) {
    world_n = (u_planar.inv_view * vec4<f32>(raw_n * 2.0 - vec3<f32>(1.0), 0.0)).xyz;
  }
  let wn_len = length(world_n);
  if (wn_len < 1e-4) {
    return base_col;
  }
  world_n = world_n / wn_len;

  let r_dims = vec2<i32>(textureDimensions(t_metal_rough, 0));
  let rp = clamp(vec2<i32>(in.uv * vec2<f32>(r_dims)), vec2<i32>(0), r_dims - vec2<i32>(1));
  let mr = textureLoad(t_metal_rough, rp, 0);
  let metallic = clamp(mr.r, 0.0, 1.0);
  let roughness = clamp(mr.g, 0.0, 1.0);
  let mip_count = max(u_planar.mip_exposure.x, 1.0);
  let is_mipped = mip_count > 1.0;
  let max_rough = max(u_planar.params.z, 0.05);
  if (!is_mipped && roughness >= max_rough) {
    return base_col;
  }

  let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, depth, 1.0);
  let wp_h = u_planar.inv_view_proj * ndc;
  let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);

  let plane_n = u_planar.plane.xyz;
  let plane_dist = abs(dot(plane_n, wp) + u_planar.plane.w);
  let dist_fade = 1.0 - smoothstep(u_planar.fade.x, max(u_planar.fade.y, u_planar.fade.x + 1e-4), plane_dist);
  if (dist_fade <= 1e-4) {
    return base_col;
  }

  let n_align = dot(world_n, plane_n);
  let angle_fade = smoothstep(u_planar.fade.z, max(u_planar.fade.w, u_planar.fade.z + 1e-4), n_align);
  if (angle_fade <= 1e-4) {
    return base_col;
  }

  let view_dir = normalize(u_planar.cam_mode.xyz - wp);
  let distortion = u_planar.params.x;
  let clip = u_planar.refl_view_proj * vec4<f32>(wp, 1.0);
  if (clip.w <= 1e-4) {
    return base_col;
  }
  let r_ndc = clip.xyz / clip.w;
  let base_uv = vec2<f32>(r_ndc.x * 0.5 + 0.5, 0.5 - r_ndc.y * 0.5);
  if (base_uv.x < 0.0 || base_uv.x > 1.0 || base_uv.y < 0.0 || base_uv.y > 1.0) {
    return base_col;
  }
  var lookup_uv = base_uv;
  if (distortion > 1e-5) {
    let probe = u_planar.refl_view_proj * vec4<f32>(wp + reflect(-view_dir, world_n) * distortion, 1.0);
    if (probe.w > 1e-4) {
      lookup_uv = clamp(vec2<f32>(probe.x / probe.w * 0.5 + 0.5, 0.5 - probe.y / probe.w * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
    }
  }

  let diff_dims = vec2<i32>(textureDimensions(t_diffuse, 0));
  let diff_p = clamp(vec2<i32>(in.uv * vec2<f32>(diff_dims)), vec2<i32>(0), diff_dims - vec2<i32>(1));
  let albedo = textureLoad(t_diffuse, diff_p, 0).rgb;

  let rough_fade = select(1.0 - smoothstep(0.2, max(max_rough, 0.3), roughness), 1.0, is_mipped);
  let ndotv = clamp(dot(world_n, view_dir), 0.0, 1.0);
  let f0 = mix(vec3<f32>(0.04), albedo, metallic);
  let fresnel = f0 + (vec3<f32>(1.0) - f0) * pow(1.0 - ndotv, 5.0);
  let weight = clamp(dist_fade * angle_fade * rough_fade * u_planar.params.y, 0.0, 1.0);

  let refl_col = sample_planar_glossy(lookup_uv, world_n, view_dir, roughness, mip_count);
  let fog_f = eval_display_fog_factor(wp);
  let t_view = 1.0 - fog_f;
  let fog_inscatter = u_planar.fog_params0.rgb * u_planar.mip_exposure.y * fog_f;
  let lit_fogged = base_col.rgb - fog_inscatter;
  let refl_fogged = refl_col * fresnel * t_view;
  let out_rgb = mix(lit_fogged, refl_fogged, weight) + fog_inscatter;
  return vec4<f32>(out_rgb, base_col.a);
}
`;
}

export interface PlanarReflectionKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly maxRoughness?: number | undefined;
  readonly intensity?: number | undefined;
  readonly enabled?: boolean | undefined;
}

export interface PlanarReflectionRuntimeParams {
  readonly textureId: TextureId | undefined;
  readonly reflectedViewProj: Float32Array;
  readonly planeNormal: readonly [number, number, number];
  readonly planeDistance: number;
  readonly distortion: number;
  readonly distanceFadeStartM: number;
  readonly distanceFadeEndM: number;
  readonly angleFadeStartDegrees: number;
  readonly angleFadeEndDegrees: number;
  readonly mipLevelCount?: number | undefined;
  readonly fog?: KernelStandardFogInput | undefined;
  readonly exposure?: number | undefined;
  readonly intensity?: number | undefined;
  readonly maxRoughness?: number | undefined;
}

export interface PlanarReflectionKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setReflection(params: PlanarReflectionRuntimeParams | undefined): void;
  dispose(): void;
}

/**
 * Creates a Planar Reflection composite `KernelRenderFeature` over `KernelRenderGraph`.
 * Samples a host-captured 2D reflection texture using G-Buffer normals, albedo, metal/roughness,
 * and `sceneDepth` with Stachowiak 2015 grazing GGX lobe filtering and display-view height fog.
 */
export function createPlanarReflectionKernelFeature(
  assets: KernelAssetApi,
  options: PlanarReflectionKernelFeatureOptions = {},
): Result<PlanarReflectionKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.planar-reflection';

  const shaderRes = assets.registerShaderProgram({
    code: buildPlanarReflectionWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.composite`,
  });
  if (!shaderRes.ok) return shaderRes;
  const msaaRes = assets.registerShaderProgram({
    code: buildPlanarReflectionWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.composite.msaa`,
  });
  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: `${featureName}.sampler`,
  });
  if (!samplerRes.ok) return samplerRes;

  const compShader: ShaderProgramId = shaderRes.value;
  const compMsaaShader: ShaderProgramId = msaaRes.ok ? msaaRes.value : compShader;
  const linearSampler: SamplerId = samplerRes.value;

  // 3 mat4 (48) + 8 vec4 (32) = 80 floats = 320 bytes
  const uboF32 = new Float32Array(80);
  const uboBytes = new Uint8Array(uboF32.buffer);
  const invVpScratch = new Float32Array(16);
  const invViewScratch = new Float32Array(16);
  const identityMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  let currentParams: PlanarReflectionRuntimeParams | undefined;
  const defaultIntensity = options.intensity ?? 1.0;
  const defaultMaxRoughness = options.maxRoughness ?? 0.65;

  const packPlanarParams = (p: PlanarReflectionRuntimeParams | undefined): void => {
    if (p === undefined || p.textureId === undefined) {
      uboF32.fill(0, 52, 80);
      return;
    }
    const nLen = Math.hypot(p.planeNormal[0], p.planeNormal[1], p.planeNormal[2]) || 1;
    uboF32[52] = p.planeNormal[0] / nLen;
    uboF32[53] = p.planeNormal[1] / nLen;
    uboF32[54] = p.planeNormal[2] / nLen;
    uboF32[55] = p.planeDistance / nLen;
    uboF32[56] = Math.max(0, p.distanceFadeStartM);
    uboF32[57] = Math.max(uboF32[56] + 1e-4, p.distanceFadeEndM);
    uboF32[58] = Math.cos((Math.max(0, Math.min(90, p.angleFadeEndDegrees)) * Math.PI) / 180);
    uboF32[59] = Math.cos((Math.max(0, Math.min(90, p.angleFadeStartDegrees)) * Math.PI) / 180);
    uboF32[60] = Math.max(0, p.distortion);
    uboF32[61] = p.intensity ?? defaultIntensity;
    uboF32[62] = p.maxRoughness ?? defaultMaxRoughness;
    uboF32[63] = 1.0;
    uboF32[64] = Math.max(1, p.mipLevelCount ?? 1);
    uboF32[65] = p.exposure ?? 1.0;
    uboF32[66] = 0;
    uboF32[67] = 0;
    const fog = p.fog;
    uboF32[68] = fog?.color[0] ?? 0;
    uboF32[69] = fog?.color[1] ?? 0;
    uboF32[70] = fog?.color[2] ?? 0;
    uboF32[71] = fogModeToCode(fog?.mode);
    uboF32[72] = fog?.density ?? 0.02;
    uboF32[73] = fog?.heightFalloff ?? 0;
    uboF32[74] = fog?.near ?? 10;
    uboF32[75] = fog?.far ?? 100;
    uboF32[76] = fog?.maxOpacity ?? 1;
    uboF32[77] = 0;
    uboF32[78] = 0;
    uboF32[79] = 0;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-opaque',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const gbufNormal = targets.extras?.gbufNormal;
      const gbufMetalRough = targets.extras?.gbufMetalRough ?? targets.extras?.gbufRoughness;
      const gbufDiffuse = targets.extras?.gbufDiffuse;
      if (
        targets.sceneDepth === undefined ||
        gbufNormal === undefined ||
        gbufMetalRough === undefined ||
        gbufDiffuse === undefined
      ) {
        return ok(undefined);
      }
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const outRes = builder.createTexture(`${featureName}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      let bgId = 0;
      const passRes = builder.addRasterPass(`${featureName}.composite`, {
        reads: [srcColor, depthView, gbufNormal, gbufMetalRough, gbufDiffuse],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          const p = currentParams;
          kernelMat4Invert(frame.camera.viewProj, invVpScratch);
          if (frame.camera.view !== undefined && frame.camera.view.length >= 16) {
            kernelMat4Invert(frame.camera.view, invViewScratch);
          } else {
            invViewScratch.set(identityMat);
          }
          uboF32.set(invVpScratch, 0);
          uboF32.set(invViewScratch, 16);
          uboF32.set(p !== undefined ? p.reflectedViewProj : identityMat, 32);
          uboF32[48] = frame.camera.position[0];
          uboF32[49] = frame.camera.position[1];
          uboF32[50] = frame.camera.position[2];
          uboF32[51] =
            frame.gbufferNormalMode === 'view-packed'
              ? 1
              : frame.gbufferNormalMode === 'world'
                ? 2
                : 0;
          packPlanarParams(p);

          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          res.bindTexture(b, 3, gbufNormal);
          res.bindTexture(b, 4, gbufMetalRough);
          if (p !== undefined && p.textureId !== undefined) {
            b.bindTexture(5, p.textureId);
          } else {
            res.bindTexture(b, 5, srcColor);
          }
          b.bindSampler(6, linearSampler);
          res.bindTexture(b, 7, gbufDiffuse);
          bgId = b.finish();
        },
        encode: (pass, frame) => {
          pass.drawFullscreen(
            frame.sampleCount === 4 ? compMsaaShader : compShader,
            bgId as BindingSetId,
          );
        },
      });
      if (!passRes.ok) return passRes;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setReflection(params) {
      currentParams = params;
    },
    dispose() {
      currentParams = undefined;
    },
  });
}
