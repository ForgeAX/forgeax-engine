// Froxel-Based 3D Volumetric Fog KernelRenderFeature:
//   Pass 1 (Compute): 3D froxel scattering/extinction injection (height fog + Henyey-Greenstein
//                     sun scattering + optional TemporalHistoryPool 3D ping-pong accumulation)
//   Pass 2 (Compute): Front-to-back analytical Beer-Lambert raymarch integration into 3D volume
//   Pass 3 (Raster):  Trilinear 3D froxel lookup by scene depth and HDR color compositing
// Executes identically on Dawn WebGPU and Native Rust wgpu (Metal/DX12/Vulkan).

import type { KernelAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_RGBA16_FLOAT } from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { TemporalHistoryPool, TemporalHistorySlot } from '../../graph/temporal-history.js';
import type {
  KernelGraphTextureHandle,
  KernelRenderFeature,
  KernelRenderFeatureStage,
} from '../../graph/types.js';
import type { BindingSetId, SamplerId, ShaderProgramId } from '../../handles.js';
import { kernelMat4Invert } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const VOLFOG_INJECT_WGSL = /* wgsl */ `
const PI: f32 = 3.14159265359;

struct VolFogUniforms {
  inv_vp: mat4x4<f32>,
  // x: camX, y: camY, z: camZ, w: nearDist
  cam_near: vec4<f32>,
  // x: farDist, y: baseDensity, z: heightFalloff, w: baseHeight
  fog_params: vec4<f32>,
  // rgb: fogAlbedo * ambient, w: anisotropy
  albedo_aniso: vec4<f32>,
  // rgb: sunDirection (toward light), w: sunIntensity
  sun_dir_int: vec4<f32>,
  // rgb: sunColor, w: temporalBlend (0 when history invalid)
  sun_col_blend: vec4<f32>,
  // x: fx, y: fy, z: fz, w: 0
  grid_dims: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_vf: VolFogUniforms;
@group(0) @binding(1) var prev_froxel: texture_3d<f32>;
@group(0) @binding(2) var out_froxel: texture_storage_3d<rgba16float, write>;

fn hg_phase(cos_theta: f32, g: f32) -> f32 {
  let g2 = g * g;
  let denom = max(1.0 + g2 - 2.0 * g * cos_theta, 1e-4);
  return (1.0 - g2) / (4.0 * PI * denom * sqrt(denom));
}

fn slice_to_dist(slice_norm: f32, near_d: f32, far_d: f32) -> f32 {
  return near_d * pow(max(far_d / max(near_d, 0.01), 1.01), clamp(slice_norm, 0.0, 1.0));
}

@compute @workgroup_size(4, 4, 4)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec3<u32>(u32(u_vf.grid_dims.x), u32(u_vf.grid_dims.y), u32(u_vf.grid_dims.z));
  if (gid.x >= dims.x || gid.y >= dims.y || gid.z >= dims.z) {
    return;
  }
  let uv = (vec2<f32>(gid.xy) + 0.5) / u_vf.grid_dims.xy;
  let ndc_far = vec4<f32>(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, 1.0, 1.0);
  let wp_far_h = u_vf.inv_vp * ndc_far;
  let wp_far = wp_far_h.xyz / max(abs(wp_far_h.w), 1e-5);
  let cam_pos = u_vf.cam_near.xyz;
  let rd = normalize(wp_far - cam_pos);

  let z_norm = (f32(gid.z) + 0.5) / u_vf.grid_dims.z;
  let dist = slice_to_dist(z_norm, u_vf.cam_near.w, u_vf.fog_params.x);
  let world_pos = cam_pos + rd * dist;

  let height_above = max(world_pos.y - u_vf.fog_params.w, 0.0);
  let density = max(u_vf.fog_params.y, 0.0) * exp(-height_above * max(u_vf.fog_params.z, 0.0));

  let sun_dir = normalize(u_vf.sun_dir_int.xyz);
  let cos_theta = dot(rd, sun_dir);
  let phase = hg_phase(cos_theta, clamp(u_vf.albedo_aniso.w, -0.95, 0.95));
  let direct_in = u_vf.sun_col_blend.rgb * (u_vf.sun_dir_int.w * phase);
  let ambient_in = u_vf.albedo_aniso.rgb;
  let scattering = (ambient_in + direct_in) * density;
  var curr = vec4<f32>(scattering, density);

  let blend = clamp(u_vf.sun_col_blend.w, 0.0, 0.95);
  if (blend > 0.001) {
    let prev = textureLoad(prev_froxel, vec3<i32>(gid), 0);
    curr = mix(curr, prev, blend);
  }
  textureStore(out_froxel, vec3<i32>(gid), curr);
}
`;

const VOLFOG_INTEGRATE_WGSL = /* wgsl */ `
struct VolFogUniforms {
  inv_vp: mat4x4<f32>,
  cam_near: vec4<f32>,
  fog_params: vec4<f32>,
  albedo_aniso: vec4<f32>,
  sun_dir_int: vec4<f32>,
  sun_col_blend: vec4<f32>,
  grid_dims: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_vf: VolFogUniforms;
@group(0) @binding(1) var raw_froxel: texture_3d<f32>;
@group(0) @binding(2) var integrated_froxel: texture_storage_3d<rgba16float, write>;

fn slice_to_dist(slice_norm: f32, near_d: f32, far_d: f32) -> f32 {
  return near_d * pow(max(far_d / max(near_d, 0.01), 1.01), clamp(slice_norm, 0.0, 1.0));
}

@compute @workgroup_size(8, 8, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = vec3<u32>(u32(u_vf.grid_dims.x), u32(u_vf.grid_dims.y), u32(u_vf.grid_dims.z));
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  let near_d = max(u_vf.cam_near.w, 0.05);
  let far_d = max(u_vf.fog_params.x, near_d + 1.0);
  var accum_scatter = vec3<f32>(0.0);
  var accum_transmittance = 1.0;

  for (var z = 0u; z < dims.z; z = z + 1u) {
    let z0 = f32(z) / u_vf.grid_dims.z;
    let z1 = f32(z + 1u) / u_vf.grid_dims.z;
    let ds = max(slice_to_dist(z1, near_d, far_d) - slice_to_dist(z0, near_d, far_d), 1e-4);
    let sample_val = textureLoad(raw_froxel, vec3<i32>(i32(gid.x), i32(gid.y), i32(z)), 0);
    let scatter = sample_val.rgb;
    let extinction = max(sample_val.a, 0.0);
    let slice_tr = exp(-extinction * ds);
    let integ_scatter = select(
      scatter * ds,
      (scatter - scatter * slice_tr) / extinction,
      extinction > 1e-5,
    );
    accum_scatter = accum_scatter + accum_transmittance * integ_scatter;
    accum_transmittance = accum_transmittance * slice_tr;
    textureStore(
      integrated_froxel,
      vec3<i32>(i32(gid.x), i32(gid.y), i32(z)),
      vec4<f32>(accum_scatter, accum_transmittance),
    );
  }
}
`;

function buildVolFogCompositeWgsl(msaaDepth: boolean): string {
  const depthType = msaaDepth ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  const depthDims = msaaDepth
    ? 'vec2<i32>(textureDimensions(t_depth))'
    : 'vec2<i32>(textureDimensions(t_depth, 0))';
  return /* wgsl */ `
struct VolFogUniforms {
  inv_vp: mat4x4<f32>,
  cam_near: vec4<f32>,
  fog_params: vec4<f32>,
  albedo_aniso: vec4<f32>,
  sun_dir_int: vec4<f32>,
  sun_col_blend: vec4<f32>,
  grid_dims: vec4<f32>,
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

@group(0) @binding(0) var<uniform> u_vf: VolFogUniforms;
@group(0) @binding(1) var t_color: texture_2d<f32>;
@group(0) @binding(2) var t_depth: ${depthType};
@group(0) @binding(3) var t_vol: texture_3d<f32>;
@group(0) @binding(4) var s_vol: sampler;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c_dims = vec2<i32>(textureDimensions(t_color, 0));
  let cp = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), c_dims - vec2<i32>(1));
  let scene_col = textureLoad(t_color, cp, 0);

  let d_dims = ${depthDims};
  let dp = clamp(vec2<i32>(in.uv * vec2<f32>(d_dims)), vec2<i32>(0), d_dims - vec2<i32>(1));
  let depth = textureLoad(t_depth, dp, 0);

  let near_d = max(u_vf.cam_near.w, 0.05);
  let far_d = max(u_vf.fog_params.x, near_d + 1.0);
  var slice_w = 1.0;
  if (depth < 0.9999) {
    let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, (1.0 - in.uv.y) * 2.0 - 1.0, depth, 1.0);
    let wp_h = u_vf.inv_vp * ndc;
    let wp = wp_h.xyz / max(abs(wp_h.w), 1e-5);
    let dist = length(wp - u_vf.cam_near.xyz);
    slice_w = clamp(log(max(dist, near_d) / near_d) / log(far_d / near_d), 0.0, 1.0);
  }
  let vol = textureSampleLevel(t_vol, s_vol, vec3<f32>(in.uv, slice_w), 0.0);
  let out_rgb = scene_col.rgb * vol.a + vol.rgb;
  return vec4<f32>(out_rgb, scene_col.a);
}
`;
}

export interface VolumetricFogKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly froxelDims?: readonly [number, number, number] | undefined;
  readonly near?: number | undefined;
  readonly far?: number | undefined;
  readonly density?: number | undefined;
  readonly heightFalloff?: number | undefined;
  readonly baseHeight?: number | undefined;
  readonly albedo?: readonly [number, number, number] | undefined;
  readonly anisotropy?: number | undefined;
  readonly sunDirection?: readonly [number, number, number] | undefined;
  readonly sunColor?: readonly [number, number, number] | undefined;
  readonly sunIntensity?: number | undefined;
  readonly temporalBlend?: number | undefined;
  readonly historyPool?: TemporalHistoryPool | undefined;
  readonly enabled?: boolean | undefined;
}

export interface VolumetricFogKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  dispose(): void;
}

function packVolFogUniforms(
  out: Float32Array,
  frame: KernelStandardPipelineFrame,
  options: VolumetricFogKernelFeatureOptions,
  dims: readonly [number, number, number],
  temporalBlend: number,
): void {
  kernelMat4Invert(frame.camera.viewProj, out);
  const cam = frame.camera.position;
  out[16] = cam[0];
  out[17] = cam[1];
  out[18] = cam[2];
  out[19] = options.near ?? 0.5;
  out[20] = options.far ?? 64.0;
  out[21] = options.density ?? 0.08;
  out[22] = options.heightFalloff ?? 0.15;
  out[23] = options.baseHeight ?? 0.0;
  const alb = options.albedo ?? [0.45, 0.55, 0.7];
  out[24] = alb[0];
  out[25] = alb[1];
  out[26] = alb[2];
  out[27] = options.anisotropy ?? 0.55;
  const sdir = options.sunDirection ?? [0.4, 0.8, 0.4];
  out[28] = sdir[0];
  out[29] = sdir[1];
  out[30] = sdir[2];
  out[31] = options.sunIntensity ?? 2.0;
  const scol = options.sunColor ?? [1.0, 0.92, 0.8];
  out[32] = scol[0];
  out[33] = scol[1];
  out[34] = scol[2];
  out[35] = temporalBlend;
  out[36] = dims[0];
  out[37] = dims[1];
  out[38] = dims[2];
  out[39] = 0;
}

/**
 * Creates a Froxel 3D Compute Volumetric Fog `KernelRenderFeature` running on `KernelRenderGraph`.
 * Uses 3D `rgba16float` compute storage textures (plus optional 3D `TemporalHistoryPool` accumulation)
 * and trilinear hardware sampling during HDR compositing at `after-transparent`.
 */
export function createVolumetricFogKernelFeature(
  assets: KernelAssetApi,
  options: VolumetricFogKernelFeatureOptions = {},
): Result<VolumetricFogKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const dims: readonly [number, number, number] = options.froxelDims ?? [32, 18, 32];
  const prefix = options.name ?? 'kernel.volumetric-fog';

  const injectRes = assets.registerShaderProgram({
    code: VOLFOG_INJECT_WGSL,
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${prefix}.inject`,
  });
  if (!injectRes.ok) return injectRes;

  const integrateRes = assets.registerShaderProgram({
    code: VOLFOG_INTEGRATE_WGSL,
    computeEntryPoint: 'cs_main',
    layoutFamilyId: 0,
    label: `${prefix}.integrate`,
  });
  if (!integrateRes.ok) return integrateRes;

  const compRes = assets.registerShaderProgram({
    code: buildVolFogCompositeWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.composite`,
  });
  if (!compRes.ok) return compRes;

  const compMsaaRes = assets.registerShaderProgram({
    code: buildVolFogCompositeWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${prefix}.composite.msaa`,
  });
  if (!compMsaaRes.ok) return compMsaaRes;

  const samplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
    label: `${prefix}.sampler`,
  });
  if (!samplerRes.ok) return samplerRes;

  const injectShader: ShaderProgramId = injectRes.value;
  const integrateShader: ShaderProgramId = integrateRes.value;
  const compShader: ShaderProgramId = compRes.value;
  const compMsaaShader: ShaderProgramId = compMsaaRes.value;
  const volSampler: SamplerId = samplerRes.value;
  const uboF32 = new Float32Array(40); // 160 bytes
  const uboBytes = new Uint8Array(uboF32.buffer);

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: prefix,
    stage: options.stage ?? 'after-transparent',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const historyPool = options.historyPool;

      let activeSlot: TemporalHistorySlot | undefined;
      let rawReadHandle: KernelGraphTextureHandle;
      let rawWriteHandle: KernelGraphTextureHandle;
      let fallbackPrevHandle: KernelGraphTextureHandle;

      if (historyPool !== undefined) {
        const hKey = `${prefix}.froxel-history`;
        const ensureSlot = (): TemporalHistorySlot | undefined => {
          const r = historyPool.acquire(hKey, {
            width: dims[0],
            height: dims[1],
            depth: dims[2],
            dimension: '3d',
            format: TEXTURE_FORMAT_RGBA16_FLOAT,
          });
          activeSlot = r.ok ? r.value : undefined;
          return activeSlot;
        };
        const prevRes = builder.importTexture(
          `${prefix}.froxel-prev`,
          {
            format: 'rgba16float',
            dimension: '3d',
            width: dims[0],
            height: dims[1],
            depth: dims[2],
          },
          () => ensureSlot()?.read ?? (0 as never),
        );
        if (!prevRes.ok) return prevRes;
        const currRes = builder.importTexture(
          `${prefix}.froxel-curr`,
          {
            format: 'rgba16float',
            dimension: '3d',
            width: dims[0],
            height: dims[1],
            depth: dims[2],
          },
          () => ensureSlot()?.write ?? (0 as never),
        );
        if (!currRes.ok) return currRes;
        fallbackPrevHandle = prevRes.value;
        rawReadHandle = currRes.value;
        rawWriteHandle = currRes.value;
      } else {
        const rawRes = builder.createTexture(`${prefix}.froxel-raw`, {
          format: 'rgba16float',
          dimension: '3d',
          width: dims[0],
          height: dims[1],
          depth: dims[2],
        });
        if (!rawRes.ok) return rawRes;
        const dummyRes = builder.createTexture(`${prefix}.froxel-dummy`, {
          format: 'rgba16float',
          dimension: '3d',
          width: 1,
          height: 1,
          depth: 1,
        });
        if (!dummyRes.ok) return dummyRes;
        fallbackPrevHandle = dummyRes.value;
        rawReadHandle = rawRes.value;
        rawWriteHandle = rawRes.value;
      }

      const integRes = builder.createTexture(`${prefix}.froxel-integrated`, {
        format: 'rgba16float',
        dimension: '3d',
        width: dims[0],
        height: dims[1],
        depth: dims[2],
      });
      if (!integRes.ok) return integRes;
      const integratedVol = integRes.value;

      let injectBg = 0;
      const injectPass = builder.addComputePass(`${prefix}.inject`, {
        textureReads: [fallbackPrevHandle],
        textureWrites: [rawWriteHandle],
        prepare: (frame, res) => {
          const blend = activeSlot?.historyValid === true ? (options.temporalBlend ?? 0.5) : 0;
          packVolFogUniforms(uboF32, frame, options, dims, blend);
          const uboSlice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
          res.bindTexture(b, 1, fallbackPrevHandle);
          res.bindTexture(b, 2, rawWriteHandle);
          injectBg = b.finish();
        },
        encode: (pass) => {
          pass.dispatch(
            injectShader,
            injectBg as BindingSetId,
            0,
            0,
            Math.ceil(dims[0] / 4),
            Math.ceil(dims[1] / 4),
            Math.ceil(dims[2] / 4),
          );
        },
      });
      if (!injectPass.ok) return injectPass;

      let integrateBg = 0;
      const integratePass = builder.addComputePass(`${prefix}.integrate`, {
        textureReads: [rawReadHandle],
        textureWrites: [integratedVol],
        prepare: (frame, res) => {
          packVolFogUniforms(uboF32, frame, options, dims, 0);
          const uboSlice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
          res.bindTexture(b, 1, rawReadHandle);
          res.bindTexture(b, 2, integratedVol);
          integrateBg = b.finish();
        },
        encode: (pass) => {
          pass.dispatch(
            integrateShader,
            integrateBg as BindingSetId,
            0,
            0,
            Math.ceil(dims[0] / 8),
            Math.ceil(dims[1] / 8),
            1,
          );
        },
      });
      if (!integratePass.ok) return integratePass;

      const colorIn = targets.currentColor ?? targets.sceneColor;
      const colorOutRes = builder.createTexture(`${prefix}.output`, { format: hdrFormat });
      if (!colorOutRes.ok) return colorOutRes;

      let compBg = 0;
      const compPass = builder.addRasterPass(`${prefix}.composite`, {
        reads: [colorIn, depthView, integratedVol],
        colorAttachments: [
          {
            target: colorOutRes.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        prepare: (frame, res) => {
          packVolFogUniforms(uboF32, frame, options, dims, 0);
          const uboSlice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, uboSlice.offset, uboSlice.length);
          res.bindTexture(b, 1, colorIn);
          res.bindTexture(b, 2, depthView);
          res.bindTexture(b, 3, integratedVol);
          b.bindSampler(4, volSampler);
          compBg = b.finish();
        },
        encode: (pass, frame) => {
          pass.drawFullscreen(
            frame.sampleCount === 4 ? compMsaaShader : compShader,
            compBg as BindingSetId,
          );
        },
      });
      if (!compPass.ok) return compPass;

      targets.setCurrentColor?.(colorOutRes.value);
      return ok(undefined);
    },
  };

  let disposed = false;
  return ok({
    feature,
    dispose() {
      if (disposed) return;
      disposed = true;
      assets.destroySampler(volSampler);
    },
  });
}
