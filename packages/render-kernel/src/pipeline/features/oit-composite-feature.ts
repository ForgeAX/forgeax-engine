// Weighted Blended Order-Independent Transparency (McGuire-Bavoil 2013 WBOIT)
// KernelRenderFeature on KernelRenderGraph:
//   - Pass 1 (MRT Accum + Reveal): rasterizes submitted translucent triangles with commutative
//     additive accumulation (ONE, ONE) and multiplicative revealage (ZERO, ONE_MINUS_SRC),
//     sampling `sceneDepth` (`sampleCount: 1` or `4`, any depth/stencil format) for exact
//     Forward-Z [0, 1] occlusion and applying the canonical `packages/render/src/oit/weight.ts`
//     McGuire-Bavoil eq.(9) linear view-depth weight + per-fragment analytic fog.
//   - Pass 2 (Composite): blends `accum.rgb / max(accum.a, 1e-5 * 0.125)` over `srcColor`
//     weighted by `(1 - reveal.r)`.
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import type { KernelAssetApi, KernelOwnedAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../../handles.js';
import { fogModeToCode } from '../shared-shaders.js';
import type { KernelStandardFogInput, KernelStandardPipelineFrame } from '../types.js';

// Vertex layout: pos(vec3f) + color(vec4f) = 7 floats = 28 bytes per vertex.
const OIT_VERTEX_FLOATS = 7;
const OIT_VERTEX_STRIDE = OIT_VERTEX_FLOATS * 4;
const GPU_BUF_USAGE_VERTEX_COPY_DST = 0x20 | 0x08;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

function buildOitAccumWgsl(msaa: boolean): string {
  const depthDecl = msaa
    ? '@group(0) @binding(1) var t_depth: texture_depth_multisampled_2d;'
    : '@group(0) @binding(1) var t_depth: texture_depth_2d;';
  const depthLoad = msaa
    ? `let dim = vec2<i32>(textureDimensions(t_depth));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dim - vec2<i32>(1));
  var scene_z = textureLoad(t_depth, px, 0);
  for (var s = 1; s < 4; s = s + 1) {
    scene_z = min(scene_z, textureLoad(t_depth, px, s));
  }`
    : `let dim = vec2<i32>(textureDimensions(t_depth));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dim - vec2<i32>(1));
  let scene_z = textureLoad(t_depth, px, 0);`;

  return /* wgsl */ `
struct OitViewUniform {
  view_proj: mat4x4<f32>,
  view: mat4x4<f32>,
  // xyz: fog color, w: fog mode (0=none, 1=exp, 2=exp2, 3=linear — matching fogModeToCode)
  fog_params0: vec4<f32>,
  // x: density, y: heightFalloff, z: near, w: far
  fog_params1: vec4<f32>,
  // x: maxOpacity, y: exposure, z: enabled (0|1), w: pad
  fog_params2: vec4<f32>,
  // xyz: camera world pos, w: pad
  cam_pos: vec4<f32>,
};

struct VsIn {
  @location(0) pos: vec3<f32>,
  @location(1) color: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) world_pos: vec3<f32>,
  @location(2) view_depth: f32,
};

struct FsOut {
  @location(0) accum: vec4<f32>,
  @location(1) reveal: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_oit: OitViewUniform;
${depthDecl}

@vertex
fn vs_main(v: VsIn) -> VsOut {
  let vp = u_oit.view * vec4<f32>(v.pos, 1.0);
  return VsOut(u_oit.view_proj * vec4<f32>(v.pos, 1.0), v.color, v.pos, max(-vp.z, 0.0));
}

fn apply_oit_fog(hdr_in: vec3<f32>, world_pos: vec3<f32>, exposure: f32) -> vec3<f32> {
  let fog_mode = u32(max(u_oit.fog_params0.w, 0.0) + 0.5);
  if (fog_mode == 0u) {
    return hdr_in;
  }
  let dist = length(world_pos - u_oit.cam_pos.xyz);
  let density = max(u_oit.fog_params1.x, 0.0);
  let falloff = max(u_oit.fog_params1.y, 0.0);
  let f_near = u_oit.fog_params1.z;
  let f_far = max(u_oit.fog_params1.w, f_near + 0.001);
  let max_op = clamp(u_oit.fog_params2.x, 0.0, 1.0);
  var fog_f = 0.0;
  if (fog_mode == 1u) {
    let h_scale = exp(-max(world_pos.y, 0.0) * falloff);
    fog_f = 1.0 - exp(-dist * density * h_scale);
  } else if (fog_mode == 2u) {
    let dd = dist * density;
    fog_f = 1.0 - exp(-(dd * dd));
  } else {
    let t = clamp((dist - f_near) / (f_far - f_near), 0.0, 1.0);
    fog_f = t * t * (3.0 - 2.0 * t);
  }
  fog_f = clamp(fog_f, 0.0, 1.0) * max_op;
  let fog_hdr = u_oit.fog_params0.rgb * exposure;
  return mix(hdr_in, fog_hdr, fog_f);
}

@fragment
fn fs_main(in: VsOut) -> FsOut {
  ${depthLoad}
  if (in.pos.z > scene_z + 1e-5) {
    discard;
  }
  let a = clamp(in.color.a, 0.0, 1.0);
  if (a <= 1e-4 || u_oit.fog_params2.z < 0.5) {
    discard;
  }
  let exposure = max(u_oit.fog_params2.y, 0.0);
  let rgb = apply_oit_fog(in.color.rgb * exposure, in.world_pos, exposure);

  // Canonical McGuire-Bavoil eq.(9) matching packages/render/src/oit/weight.ts.
  let d = max(in.view_depth, 0.0) / 200.0;
  let d2 = d * d;
  let depth_w = clamp(0.03 / (0.00001 + d2 * d2), 0.01, 3000.0);
  let w = a * depth_w * 0.125;

  var out: FsOut;
  out.accum = vec4<f32>(rgb * a * w, a * w);
  out.reveal = vec4<f32>(a, a, a, a);
  return out;
}
`;
}

const OIT_COMPOSITE_WGSL = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var t_bg: texture_2d<f32>;
@group(0) @binding(1) var t_accum: texture_2d<f32>;
@group(0) @binding(2) var t_reveal: texture_2d<f32>;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dim = vec2<i32>(textureDimensions(t_bg));
  let px = clamp(vec2<i32>(in.uv * vec2<f32>(dim)), vec2<i32>(0), dim - vec2<i32>(1));
  let bg = textureLoad(t_bg, px, 0);
  let reveal = clamp(textureLoad(t_reveal, px, 0).r, 0.0, 1.0);
  if (reveal >= 0.9999) {
    return bg;
  }
  let accum = textureLoad(t_accum, px, 0);
  let avg = accum.rgb / max(accum.a, 0.00001 * 0.125);
  let coverage = 1.0 - reveal;
  return vec4<f32>(avg * coverage + bg.rgb * reveal, max(bg.a, coverage));
}
`;

export interface OitCompositeKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly hdrFormat?: GPUTextureFormat | undefined;
  readonly maxVertices?: number | undefined;
  readonly enabled?: boolean | undefined;
}

export interface OitCompositeFrameParams {
  readonly fog?: KernelStandardFogInput | undefined;
  readonly exposure?: number | undefined;
}

export interface OitCompositeKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  /** Uploads packed world-space triangles (`[x,y,z, r,g,b,a]` * vertexCount). */
  setTriangles(
    vertices: Float32Array,
    vertexCount: number,
    frameParams?: OitCompositeFrameParams,
  ): void;
  clear(): void;
  dispose(): void;
}

const OIT_ACCUM_VERTEX_LAYOUT = [
  {
    arrayStride: OIT_VERTEX_STRIDE,
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' as const },
      { shaderLocation: 1, offset: 12, format: 'float32x4' as const },
    ],
  },
];

const OIT_ACCUM_COLOR_TARGETS = [
  {
    format: 'rgba16float' as const,
    blendState: {
      color: { srcFactor: 'one' as const, dstFactor: 'one' as const, operation: 'add' as const },
      alpha: { srcFactor: 'one' as const, dstFactor: 'one' as const, operation: 'add' as const },
    },
  },
  {
    format: 'rgba8unorm' as const,
    blendState: {
      color: {
        srcFactor: 'zero' as const,
        dstFactor: 'one-minus-src' as const,
        operation: 'add' as const,
      },
      alpha: {
        srcFactor: 'zero' as const,
        dstFactor: 'one-minus-src' as const,
        operation: 'add' as const,
      },
    },
  },
];

/**
 * Creates a Weighted Blended OIT `KernelRenderFeature` over `KernelRenderGraph`.
 */
export function createOitCompositeKernelFeature(
  assets: KernelAssetApi & KernelOwnedAssetApi,
  options: OitCompositeKernelFeatureOptions = {},
): Result<OitCompositeKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const featureName = options.name ?? 'kernel.oit';
  const maxVertices = Math.max(300, options.maxVertices ?? 65536);

  const accumRes = assets.registerShaderProgram({
    code: buildOitAccumWgsl(false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: OIT_ACCUM_VERTEX_LAYOUT,
    colorTargets: OIT_ACCUM_COLOR_TARGETS,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `${featureName}.accum`,
  });
  if (!accumRes.ok) return accumRes;

  const accumMsaaRes = assets.registerShaderProgram({
    code: buildOitAccumWgsl(true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: OIT_ACCUM_VERTEX_LAYOUT,
    colorTargets: OIT_ACCUM_COLOR_TARGETS,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `${featureName}.accum.msaa`,
  });
  if (!accumMsaaRes.ok) {
    assets.destroyShaderProgram(accumRes.value);
    return accumMsaaRes;
  }

  const compRes = assets.registerShaderProgram({
    code: OIT_COMPOSITE_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [hdrFormat],
    label: `${featureName}.composite`,
  });
  if (!compRes.ok) {
    assets.destroyShaderProgram(accumRes.value);
    assets.destroyShaderProgram(accumMsaaRes.value);
    return compRes;
  }

  const vbRes = assets.createBuffer({
    size: maxVertices * OIT_VERTEX_STRIDE,
    usage: GPU_BUF_USAGE_VERTEX_COPY_DST,
    label: `${featureName}.vb`,
  });
  if (!vbRes.ok) {
    assets.destroyShaderProgram(accumRes.value);
    assets.destroyShaderProgram(accumMsaaRes.value);
    assets.destroyShaderProgram(compRes.value);
    return vbRes;
  }

  const accumShader: ShaderProgramId = accumRes.value;
  const accumMsaaShader: ShaderProgramId = accumMsaaRes.value;
  const compShader: ShaderProgramId = compRes.value;
  const vbId: BufferId = vbRes.value;

  // 16 (viewProj) + 16 (view) + 16 (fog/exposure/cam) = 48 floats = 192 bytes.
  const uboF32 = new Float32Array(48);
  const uboBytes = new Uint8Array(uboF32.buffer);
  let activeVertexCount = 0;
  let activeFog: KernelStandardFogInput | undefined;
  let activeExposure = 1.0;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-transparent',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const depthView = builder.view(targets.sceneDepth, { aspect: 'depth-only' });
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const accumTexRes = builder.createTexture(`${featureName}.accum`, { format: 'rgba16float' });
      if (!accumTexRes.ok) return accumTexRes;
      const revealTexRes = builder.createTexture(`${featureName}.reveal`, { format: 'rgba8unorm' });
      if (!revealTexRes.ok) return revealTexRes;
      const outRes = builder.createTexture(`${featureName}.output`, { format: hdrFormat });
      if (!outRes.ok) return outRes;

      let accumBg = 0;
      const passAccum = builder.addRasterPass(`${featureName}.accum`, {
        reads: [depthView],
        colorAttachments: [
          {
            target: accumTexRes.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 0],
          },
          {
            target: revealTexRes.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [1, 1, 1, 1],
          },
        ],
        prepare: (frame, res) => {
          uboF32.set(frame.camera.viewProj, 0);
          if (frame.camera.view !== undefined) {
            uboF32.set(frame.camera.view, 16);
          } else {
            uboF32.fill(0, 16, 32);
            uboF32[16] = uboF32[21] = uboF32[26] = uboF32[31] = 1;
          }
          const fog = activeFog;
          uboF32[32] = fog?.color[0] ?? 0;
          uboF32[33] = fog?.color[1] ?? 0;
          uboF32[34] = fog?.color[2] ?? 0;
          uboF32[35] = fogModeToCode(fog?.mode);
          uboF32[36] = fog?.density ?? 0;
          uboF32[37] = fog?.heightFalloff ?? 0;
          uboF32[38] = fog?.near ?? 10;
          uboF32[39] = fog?.far ?? 100;
          uboF32[40] = fog?.maxOpacity ?? 1.0;
          uboF32[41] = activeExposure;
          uboF32[42] = activeVertexCount > 0 ? 1.0 : 0.0;
          uboF32[43] = 0;
          uboF32[44] = frame.camera.position[0];
          uboF32[45] = frame.camera.position[1];
          uboF32[46] = frame.camera.position[2];
          uboF32[47] = 0;

          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          res.bindTexture(b, 1, depthView);
          accumBg = b.finish();
        },
        encode: (pass, frame) => {
          if (activeVertexCount <= 0) return;
          pass.setShaderPipeline(frame.sampleCount === 4 ? accumMsaaShader : accumShader);
          pass.setBindGroup(0, accumBg as BindingSetId);
          pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, vbId, 0);
          pass.draw(activeVertexCount, 1, 0, 0);
        },
      });
      if (!passAccum.ok) return passAccum;

      let compBg = 0;
      const passComp = builder.addRasterPass(`${featureName}.composite`, {
        reads: [srcColor, accumTexRes.value, revealTexRes.value],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (_frame, res) => {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, srcColor);
          res.bindTexture(b, 1, accumTexRes.value);
          res.bindTexture(b, 2, revealTexRes.value);
          compBg = b.finish();
        },
        encode: (pass) => {
          pass.drawFullscreen(compShader, compBg as BindingSetId);
        },
      });
      if (!passComp.ok) return passComp;

      targets.setCurrentColor?.(outRes.value);
      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setTriangles(vertices, vertexCount, frameParams) {
      activeFog = frameParams?.fog;
      activeExposure = frameParams?.exposure ?? 1.0;
      const clamped = Math.min(
        Math.max(0, vertexCount | 0),
        Math.min(maxVertices, Math.floor(vertices.length / OIT_VERTEX_FLOATS)),
      );
      activeVertexCount = clamped;
      if (clamped > 0) {
        const bytes = new Uint8Array(
          vertices.buffer,
          vertices.byteOffset,
          clamped * OIT_VERTEX_STRIDE,
        );
        assets.writeBuffer(vbId, 0, bytes);
      }
    },
    clear() {
      activeVertexCount = 0;
      activeFog = undefined;
      activeExposure = 1.0;
    },
    dispose() {
      assets.destroyBuffer(vbId);
      assets.destroyShaderProgram(accumShader);
      assets.destroyShaderProgram(accumMsaaShader);
      assets.destroyShaderProgram(compShader);
    },
  });
}
