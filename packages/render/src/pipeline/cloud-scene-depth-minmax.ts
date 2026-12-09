// Half-res and quarter-res reverse-Z scene depth min/max reduction over `KernelRenderGraph`.
// Preserves the exact `CLOUD_SCENE_DEPTH_MINMAX_WGSL` semantics (R = farthest reverse-Z, G = nearest reverse-Z,
// sky = 0.0) while aliasing transient `rg16float` targets through `render-kernel`'s `TransientTexturePool`.

import {
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import { CLOUD_DEPTH_RANGE_QUARTER } from '../cloud/contracts';

const HALF_DEPTH_RANGE = 'cloud-scene-depth-minmax-half';

export const CLOUD_SCENE_DEPTH_MINMAX_WGSL = /* wgsl */ `
@group(0) @binding(0) var opaqueDepth: texture_depth_2d;
@group(0) @binding(1) var halfRange: texture_2d<f32>;

@vertex fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn source_pixel(base: vec2i, tap: i32, last: vec2i) -> vec2i {
  return min(base + vec2i(tap % 2, tap / 2), last);
}

// Preserve reverse Device Z, including zero for sky.
@fragment fn fs_half(@builtin(position) position: vec4f) -> @location(0) vec2f {
  let base = vec2i(position.xy) * 2;
  let last = vec2i(textureDimensions(opaqueDepth)) - vec2i(1);
  var farZ = 1.0;
  var nearZ = 0.0;
  for (var tap = 0; tap < 4; tap += 1) {
    let z = textureLoad(opaqueDepth, source_pixel(base, tap, last), 0);
    farZ = min(farZ, z);
    nearZ = max(nearZ, z);
  }
  return vec2f(farZ, nearZ);
}

@fragment fn fs_quarter(@builtin(position) position: vec4f) -> @location(0) vec2f {
  let base = vec2i(position.xy) * 2;
  let last = vec2i(textureDimensions(halfRange)) - vec2i(1);
  var farZ = 1.0;
  var nearZ = 0.0;
  for (var tap = 0; tap < 4; tap += 1) {
    let z = textureLoad(halfRange, source_pixel(base, tap, last), 0).rg;
    farZ = min(farZ, z.r);
    nearZ = max(nearZ, z.g);
  }
  return vec2f(farZ, nearZ);
}
`;

const CLOUD_SCENE_DEPTH_MINMAX_HALF_ONLY_WGSL = (msaa: boolean): string => /* wgsl */ `
@group(0) @binding(0) var opaqueDepth: ${msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d'};

@vertex fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn source_pixel(base: vec2i, tap: i32, last: vec2i) -> vec2i {
  return min(base + vec2i(tap % 2, tap / 2), last);
}

@fragment fn fs_half(@builtin(position) position: vec4f) -> @location(0) vec2f {
  let base = vec2i(position.xy) * 2;
  let last = vec2i(${msaa ? 'textureDimensions(opaqueDepth)' : 'textureDimensions(opaqueDepth, 0)'}) - vec2i(1);
  var farZ = 1.0;
  var nearZ = 0.0;
  for (var tap = 0; tap < 4; tap += 1) {
    let z = textureLoad(opaqueDepth, source_pixel(base, tap, last), 0);
    farZ = min(farZ, z);
    nearZ = max(nearZ, z);
  }
  return vec2f(farZ, nearZ);
}
`;

const CLOUD_SCENE_DEPTH_MINMAX_QUARTER_ONLY_WGSL = /* wgsl */ `
@group(0) @binding(0) var halfRange: texture_2d<f32>;

@vertex fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn source_pixel(base: vec2i, tap: i32, last: vec2i) -> vec2i {
  return min(base + vec2i(tap % 2, tap / 2), last);
}

@fragment fn fs_quarter(@builtin(position) position: vec4f) -> @location(0) vec2f {
  let base = vec2i(position.xy) * 2;
  let last = vec2i(textureDimensions(halfRange, 0)) - vec2i(1);
  var farZ = 1.0;
  var nearZ = 0.0;
  for (var tap = 0; tap < 4; tap += 1) {
    let z = textureLoad(halfRange, source_pixel(base, tap, last), 0).rg;
    farZ = min(farZ, z.r);
    nearZ = max(nearZ, z.g);
  }
  return vec2f(farZ, nearZ);
}
`;

export interface CloudSceneDepthMinMaxPrograms {
  readonly half1x: ShaderProgramId;
  readonly halfMsaa: ShaderProgramId;
  readonly quarter: ShaderProgramId;
}

export function registerCloudSceneDepthMinMaxPrograms(
  assets: KernelAssetApi,
  labelPrefix = 'cloud.depth-minmax',
): Result<CloudSceneDepthMinMaxPrograms, KernelError> {
  const half1x = assets.registerShaderProgram({
    code: CLOUD_SCENE_DEPTH_MINMAX_HALF_ONLY_WGSL(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_half',
    layoutFamilyId: 0,
    colorFormats: ['rg16float'],
    label: `${labelPrefix}.half`,
  });
  if (!half1x.ok) return half1x;
  const halfMsaa = assets.registerShaderProgram({
    code: CLOUD_SCENE_DEPTH_MINMAX_HALF_ONLY_WGSL(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_half',
    layoutFamilyId: 0,
    colorFormats: ['rg16float'],
    label: `${labelPrefix}.half.msaa`,
  });
  const quarter = assets.registerShaderProgram({
    code: CLOUD_SCENE_DEPTH_MINMAX_QUARTER_ONLY_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_quarter',
    layoutFamilyId: 0,
    colorFormats: ['rg16float'],
    label: `${labelPrefix}.quarter`,
  });
  if (!quarter.ok) return quarter;
  return ok({
    half1x: half1x.value,
    halfMsaa: halfMsaa.ok ? halfMsaa.value : half1x.value,
    quarter: quarter.value,
  });
}

export function addCloudSceneDepthMinMax(
  builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
  sceneDepth: KernelGraphTextureHandle,
  programs: CloudSceneDepthMinMaxPrograms,
  size?: { readonly width: number; readonly height: number },
): Result<
  { readonly half: KernelGraphTextureHandle; readonly quarter: KernelGraphTextureHandle },
  KernelError
> {
  const depthView = builder.view(sceneDepth, { aspect: 'depth-only' });
  const halfWidth = size === undefined ? undefined : Math.max(1, Math.ceil(size.width / 2));
  const halfHeight = size === undefined ? undefined : Math.max(1, Math.ceil(size.height / 2));
  const halfRes = builder.createTexture(HALF_DEPTH_RANGE, {
    format: 'rg16float',
    ...(halfWidth !== undefined && halfHeight !== undefined
      ? { width: halfWidth, height: halfHeight }
      : { scale: 0.5 }),
  });
  if (!halfRes.ok) return halfRes;
  const quarterRes = builder.createTexture(CLOUD_DEPTH_RANGE_QUARTER, {
    format: 'rg16float',
    ...(halfWidth !== undefined && halfHeight !== undefined
      ? {
          width: Math.max(1, Math.ceil(halfWidth / 2)),
          height: Math.max(1, Math.ceil(halfHeight / 2)),
        }
      : { scale: 0.25 }),
  });
  if (!quarterRes.ok) return quarterRes;

  let halfBg = 0;
  let halfShader: ShaderProgramId = programs.half1x;
  const halfPass = builder.addRasterPass(HALF_DEPTH_RANGE, {
    reads: [depthView],
    colorAttachments: [
      { target: halfRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare: (frame, res) => {
      halfShader = frame.sampleCount === 4 ? programs.halfMsaa : programs.half1x;
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, depthView);
      halfBg = b.finish();
    },
    encode: (pass) => pass.drawFullscreen(halfShader, halfBg as BindingSetId),
  });
  if (!halfPass.ok) return halfPass;

  let quarterBg = 0;
  const quarterPass = builder.addRasterPass(CLOUD_DEPTH_RANGE_QUARTER, {
    reads: [halfRes.value],
    colorAttachments: [
      { target: quarterRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, halfRes.value);
      quarterBg = b.finish();
    },
    encode: (pass) => pass.drawFullscreen(programs.quarter, quarterBg as BindingSetId),
  });
  if (!quarterPass.ok) return quarterPass;

  return ok({ half: halfRes.value, quarter: quarterRes.value });
}
