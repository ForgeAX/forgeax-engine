// Separable Screen-Space Subsurface Scattering (SSSS) KernelRenderFeature on KernelRenderGraph:
//   - Two-pass depth- and normal-aware bilateral diffusion (horizontal + vertical)
//   - RGB dual-lobe scatter profile gated by non-metallic G-Buffer diffuse albedo so pure emission
//     channels (albedo == 0) and metallic conductors (metallic == 1) remain untouched
//   - Preserves sharp depth silhouettes and skips background/sky pixels cleanly
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import type { KernelAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, ShaderProgramId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';

function buildSubsurfaceScatterWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct SssUniforms {
  // xy: step direction in texels (1,0) or (0,1), z: radiusPx, w: strength
  dir_params: vec4<f32>,
  // xyz: RGB scatter profile weights (normalized 0..1 per channel), w: depthThreshold
  profile_depth: vec4<f32>,
  // x: enabled, y: hasGbufMask (1 when t_diffuse/t_metal_rough bound), z: width, w: height
  flags: vec4<f32>,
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

@group(0) @binding(0) var<uniform> u_sss: SssUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};
@group(0) @binding(3) var t_normal: texture_2d<f32>;
@group(0) @binding(4) var t_diffuse: texture_2d<f32>;
@group(0) @binding(5) var t_metal_rough: texture_2d<f32>;

@fragment
fn fs_subsurface(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let center_col = textureLoad(t_color, cp, 0);

  if (u_sss.flags.x < 0.5 || u_sss.dir_params.w <= 1e-4) {
    return center_col;
  }

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let center_d = textureLoad(t_depth, dp, 0);
  if (center_d >= 0.9999) {
    return center_col;
  }

  let use_gbuf = u_sss.flags.y > 0.5;
  var c_mask = vec3<f32>(1.0);
  if (use_gbuf) {
    let g_dims = vec2<i32>(textureDimensions(t_diffuse, 0));
    let gp = clamp(vec2<i32>(in.uv * vec2<f32>(g_dims)), vec2<i32>(0), g_dims - vec2<i32>(1));
    let c_alb = textureLoad(t_diffuse, gp, 0).rgb;
    let c_mr = textureLoad(t_metal_rough, gp, 0);
    c_mask = clamp(c_alb * (1.0 - c_mr.x), vec3<f32>(0.0), vec3<f32>(1.0));
    if (max(c_mask.x, max(c_mask.y, c_mask.z)) <= 1e-4) {
      return center_col;
    }
  }

  let n_dims = vec2<i32>(textureDimensions(t_normal, 0));
  let np = clamp(vec2<i32>(in.uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
  let center_n = textureLoad(t_normal, np, 0).xyz;

  let radius = clamp(u_sss.dir_params.z, 1.0, 12.0);
  let step_dir = u_sss.dir_params.xy;
  let profile = max(u_sss.profile_depth.xyz, vec3<f32>(0.08));
  let depth_sigma = max(u_sss.profile_depth.w, 1e-4);

  var delta_acc = vec3<f32>(0.0);
  var weight_sum = vec3<f32>(1.0);
  let taps = array<f32, 6>(-3.0, -2.0, -1.0, 1.0, 2.0, 3.0);

  for (var i: u32 = 0u; i < 6u; i = i + 1u) {
    let k = taps[i];
    let offset_px = vec2<i32>(round(step_dir * k * (radius / 3.0)));
    let sp = clamp(cp + offset_px, vec2<i32>(0), c_dims - vec2<i32>(1));
    let s_uv = (vec2<f32>(sp) + 0.5) / max(vec2<f32>(c_dims), vec2<f32>(1.0));
    let s_dp = clamp(vec2<i32>(s_uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
    let sample_d = textureLoad(t_depth, s_dp, 0);
    if (sample_d >= 0.9999) {
      continue;
    }
    let s_np = clamp(vec2<i32>(s_uv * vec2<f32>(n_dims)), vec2<i32>(0), n_dims - vec2<i32>(1));
    let sample_n = textureLoad(t_normal, s_np, 0).xyz;

    var pair_mask = c_mask;
    if (use_gbuf) {
      let g_dims = vec2<i32>(textureDimensions(t_diffuse, 0));
      let s_gp = clamp(vec2<i32>(s_uv * vec2<f32>(g_dims)), vec2<i32>(0), g_dims - vec2<i32>(1));
      let s_alb = textureLoad(t_diffuse, s_gp, 0).rgb;
      let s_mr = textureLoad(t_metal_rough, s_gp, 0);
      let s_mask = clamp(s_alb * (1.0 - s_mr.x), vec3<f32>(0.0), vec3<f32>(1.0));
      pair_mask = min(c_mask, s_mask);
    }

    let d_diff = abs(sample_d - center_d) / depth_sigma;
    let depth_w = exp(-d_diff * d_diff);
    let n_w = select(1.0, clamp(dot(normalize(center_n), normalize(sample_n)), 0.0, 1.0), dot(center_n, center_n) > 1e-4 && dot(sample_n, sample_n) > 1e-4);
    let dist_norm = abs(k) / 3.0;
    let rgb_gauss = exp(-(dist_norm * dist_norm) / max(profile * profile * 0.65, vec3<f32>(0.01)));
    let w = rgb_gauss * depth_w * (0.25 + 0.75 * n_w) * pair_mask;
    let sample_col = textureLoad(t_color, sp, 0).rgb;
    delta_acc = delta_acc + (sample_col - center_col.rgb) * w;
    weight_sum = weight_sum + w;
  }

  let diffused = center_col.rgb + delta_acc / max(weight_sum, vec3<f32>(1e-4));
  let out_rgb = mix(center_col.rgb, diffused, clamp(u_sss.dir_params.w, 0.0, 1.0));
  return vec4<f32>(max(out_rgb, vec3<f32>(0.0)), center_col.a);
}
`;
}

export interface SubsurfaceScatterKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly enabled?: boolean | undefined;
}

export interface SubsurfaceScatterRuntimeParams {
  readonly active: boolean;
  readonly radiusPx?: number | undefined;
  readonly strength?: number | undefined;
  readonly profileRgb?: readonly [number, number, number] | undefined;
  readonly depthThreshold?: number | undefined;
}

export interface SubsurfaceScatterKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setParams(params: SubsurfaceScatterRuntimeParams): void;
  dispose(): void;
}

/**
 * Creates a Separable Screen-Space Subsurface Scattering `KernelRenderFeature` over
 * `KernelRenderGraph` reading `sceneColor`, `sceneDepth`, and G-Buffer normals/albedo/metallic.
 */
export function createSubsurfaceScatterKernelFeature(
  assets: KernelAssetApi,
  options: SubsurfaceScatterKernelFeatureOptions = {},
): Result<SubsurfaceScatterKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.subsurface-scatter';

  const shaderRes = assets.registerShaderProgram({
    code: buildSubsurfaceScatterWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_subsurface',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: 'forgeax::engine-subsurface-diffusion',
  });
  if (!shaderRes.ok) return shaderRes;

  const passShader: ShaderProgramId = shaderRes.value;
  let passMsaaShader: ShaderProgramId | undefined;
  const resolveShader = (sampleCount: number): ShaderProgramId => {
    if (sampleCount !== 4) return passShader;
    if (passMsaaShader !== undefined) return passMsaaShader;
    const msaaRes = assets.registerShaderProgram({
      code: buildSubsurfaceScatterWgsl(true),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_subsurface',
      layoutFamilyId: 0,
      colorFormats: [hdrFormat],
      label: 'forgeax::engine-subsurface-diffusion.msaa',
    });
    passMsaaShader = msaaRes.ok ? msaaRes.value : passShader;
    return passMsaaShader;
  };

  const uboH = new Float32Array(12);
  const uboHBytes = new Uint8Array(uboH.buffer);
  const uboV = new Float32Array(12);
  const uboVBytes = new Uint8Array(uboV.buffer);

  let params: SubsurfaceScatterRuntimeParams = { active: false };

  const packPassUbo = (
    out: Float32Array,
    dx: number,
    dy: number,
    hasGbufMask: boolean,
    frame: KernelStandardPipelineFrame,
  ): void => {
    const profile = params.profileRgb ?? [1.0, 0.45, 0.28];
    out[0] = dx;
    out[1] = dy;
    out[2] = params.radiusPx ?? 4.0;
    out[3] = params.strength ?? 0.65;
    out[4] = profile[0];
    out[5] = profile[1];
    out[6] = profile[2];
    out[7] = params.depthThreshold ?? 0.015;
    out[8] = params.active ? 1.0 : 0.0;
    out[9] = hasGbufMask ? 1.0 : 0.0;
    out[10] = frame.width;
    out[11] = frame.height;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-opaque',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const gbufNormal = targets.extras?.gbufNormal;
      if (targets.sceneDepth === undefined || gbufNormal === undefined) {
        return ok(undefined);
      }
      const gbufDiffuse = targets.extras?.gbufDiffuse;
      const gbufMetalRough = targets.extras?.gbufMetalRough;
      const hasGbufMask = gbufDiffuse !== undefined && gbufMetalRough !== undefined;
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const diffuseRef = gbufDiffuse ?? srcColor;
      const mrRef = gbufMetalRough ?? srcColor;
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const midRes = builder.createTexture(`${featureName}.horiz`, { format: hdrFormat });
      if (!midRes.ok) return midRes;
      const outRes = builder.createTexture(`${featureName}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      const extraReads = hasGbufMask ? [diffuseRef, mrRef] : [];
      let bgH = 0;
      const passH = builder.addRasterPass(`${featureName}.h`, {
        reads: [srcColor, depthView, gbufNormal, ...extraReads],
        colorAttachments: [
          { target: midRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          packPassUbo(uboH, 1, 0, hasGbufMask, frame);
          const slice = res.writeUniform(uboHBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, srcColor);
          res.bindTexture(b, 2, depthView);
          res.bindTexture(b, 3, gbufNormal);
          res.bindTexture(b, 4, diffuseRef);
          res.bindTexture(b, 5, mrRef);
          bgH = b.finish();
        },
        encode: (pass, frame) => {
          pass.drawFullscreen(resolveShader(frame.sampleCount), bgH as BindingSetId);
        },
      });
      if (!passH.ok) return passH;

      let bgV = 0;
      const passV = builder.addRasterPass(`${featureName}.v`, {
        reads: [midRes.value, depthView, gbufNormal, ...extraReads],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (frame, res) => {
          packPassUbo(uboV, 0, 1, hasGbufMask, frame);
          const slice = res.writeUniform(uboVBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, midRes.value);
          res.bindTexture(b, 2, depthView);
          res.bindTexture(b, 3, gbufNormal);
          res.bindTexture(b, 4, diffuseRef);
          res.bindTexture(b, 5, mrRef);
          bgV = b.finish();
        },
        encode: (pass, frame) => {
          pass.drawFullscreen(resolveShader(frame.sampleCount), bgV as BindingSetId);
        },
      });
      if (!passV.ok) return passV;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setParams(next) {
      params = next;
    },
    dispose() {
      params = { active: false };
    },
  });
}
