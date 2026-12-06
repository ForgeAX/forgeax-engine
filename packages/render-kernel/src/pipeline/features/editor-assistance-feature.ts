// Editor Assistance Overlay KernelRenderFeature on KernelRenderGraph:
//   - Renders pre-projected clip-space editor helper triangles (`vec4<f32> clipPos + vec4<f32> color`)
//     produced by `projectEditorAssistance(...)` in two ordered layers over the tonemapped display:
//       1. `occluded`: tested against Forward-Z [0, 1] `sceneDepth` (`sampleCount: 1` or `4`)
//       2. `always`: rendered unoccluded on top (gizmos, selection handles, always-visible overlays)
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import type { KernelAssetApi, KernelOwnedAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const EA_VERTEX_FLOATS = 8; // vec4<f32> clipPos + vec4<f32> color
const EA_VERTEX_STRIDE = EA_VERTEX_FLOATS * 4;
const GPU_BUF_USAGE_VERTEX_COPY_DST = 0x20 | 0x08;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

const EA_COPY_WGSL = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2<f32>(f32((i << 1u) & 2u), f32(i & 2u));
  return VsOut(vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0), vec2<f32>(p.x, 1.0 - p.y));
}

@group(0) @binding(0) var t_src: texture_2d<f32>;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dim = vec2<i32>(textureDimensions(t_src));
  let px = clamp(vec2<i32>(in.uv * vec2<f32>(dim)), vec2<i32>(0), dim - vec2<i32>(1));
  return textureLoad(t_src, px, 0);
}
`;

function buildEditorAssistanceTriWgsl(occluded: boolean, msaa: boolean): string {
  const depthDecl = !occluded
    ? ''
    : msaa
      ? '@group(0) @binding(0) var t_depth: texture_depth_multisampled_2d;'
      : '@group(0) @binding(0) var t_depth: texture_depth_2d;';
  const depthTest = !occluded
    ? ''
    : msaa
      ? `let dim = vec2<i32>(textureDimensions(t_depth));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dim - vec2<i32>(1));
  var scene_z = textureLoad(t_depth, px, 0);
  for (var s = 1; s < 4; s = s + 1) {
    scene_z = min(scene_z, textureLoad(t_depth, px, s));
  }
  if (in.pos.z > scene_z + max(scene_z * 0.0005, 1e-4)) { discard; }`
      : `let dim = vec2<i32>(textureDimensions(t_depth));
  let px = clamp(vec2<i32>(in.pos.xy), vec2<i32>(0), dim - vec2<i32>(1));
  let scene_z = textureLoad(t_depth, px, 0);
  if (in.pos.z > scene_z + max(scene_z * 0.0005, 1e-4)) { discard; }`;

  return /* wgsl */ `
struct VsIn {
  @location(0) clip_pos: vec4<f32>,
  @location(1) color: vec4<f32>,
};

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
};

${depthDecl}

@vertex
fn vs_main(v: VsIn) -> VsOut {
  return VsOut(v.clip_pos, v.color);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  ${depthTest}
  return in.color;
}
`;
}

export interface EditorAssistanceKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly maxVertices?: number | undefined;
  readonly enabled?: boolean | undefined;
}

export interface EditorAssistanceKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  setGeometry(occluded: Float32Array, always: Float32Array): void;
  clear(): void;
  dispose(): void;
}

const ALPHA_BLEND_STATE = {
  color: {
    srcFactor: 'src-alpha' as const,
    dstFactor: 'one-minus-src-alpha' as const,
    operation: 'add' as const,
  },
  alpha: {
    srcFactor: 'one' as const,
    dstFactor: 'one-minus-src-alpha' as const,
    operation: 'add' as const,
  },
};

const EA_VERTEX_LAYOUT = [
  {
    arrayStride: EA_VERTEX_STRIDE,
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x4' as const },
      { shaderLocation: 1, offset: 16, format: 'float32x4' as const },
    ],
  },
];

/**
 * Creates an Editor Assistance Overlay `KernelRenderFeature` over `KernelRenderGraph`.
 */
export function createEditorAssistanceKernelFeature(
  assets: KernelAssetApi & KernelOwnedAssetApi,
  options: EditorAssistanceKernelFeatureOptions = {},
): Result<EditorAssistanceKernelFeatureHandle, KernelError> {
  const outputFormat = options.outputFormat ?? 'rgba8unorm';
  const featureName = options.name ?? 'kernel.editor-assistance';
  const maxVertices = Math.max(256, options.maxVertices ?? 65536);

  const copyRes = assets.registerShaderProgram({
    code: EA_COPY_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: `${featureName}.copy`,
  });
  if (!copyRes.ok) return copyRes;

  const occRes = assets.registerShaderProgram({
    code: buildEditorAssistanceTriWgsl(true, false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: EA_VERTEX_LAYOUT,
    colorTargets: [{ format: outputFormat, blendState: ALPHA_BLEND_STATE }],
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `${featureName}.occluded`,
  });
  if (!occRes.ok) {
    assets.destroyShaderProgram(copyRes.value);
    return occRes;
  }

  const occMsaaRes = assets.registerShaderProgram({
    code: buildEditorAssistanceTriWgsl(true, true),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: EA_VERTEX_LAYOUT,
    colorTargets: [{ format: outputFormat, blendState: ALPHA_BLEND_STATE }],
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `${featureName}.occluded.msaa`,
  });
  if (!occMsaaRes.ok) {
    assets.destroyShaderProgram(copyRes.value);
    assets.destroyShaderProgram(occRes.value);
    return occMsaaRes;
  }

  const alwaysRes = assets.registerShaderProgram({
    code: buildEditorAssistanceTriWgsl(false, false),
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    vertexBufferLayouts: EA_VERTEX_LAYOUT,
    colorTargets: [{ format: outputFormat, blendState: ALPHA_BLEND_STATE }],
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `${featureName}.always`,
  });
  if (!alwaysRes.ok) {
    assets.destroyShaderProgram(copyRes.value);
    assets.destroyShaderProgram(occRes.value);
    assets.destroyShaderProgram(occMsaaRes.value);
    return alwaysRes;
  }

  const vbRes = assets.createBuffer({
    size: maxVertices * EA_VERTEX_STRIDE,
    usage: GPU_BUF_USAGE_VERTEX_COPY_DST,
    label: `${featureName}.vb`,
  });
  if (!vbRes.ok) {
    assets.destroyShaderProgram(copyRes.value);
    assets.destroyShaderProgram(occRes.value);
    assets.destroyShaderProgram(occMsaaRes.value);
    assets.destroyShaderProgram(alwaysRes.value);
    return vbRes;
  }

  const copyShader: ShaderProgramId = copyRes.value;
  const occShader: ShaderProgramId = occRes.value;
  const occMsaaShader: ShaderProgramId = occMsaaRes.value;
  const alwaysShader: ShaderProgramId = alwaysRes.value;
  const vbId: BufferId = vbRes.value;

  let occludedVertexCount = 0;
  let alwaysVertexCount = 0;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-tonemap',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const depthView = targets.sceneDepth;
      const outRes = builder.createTexture(`${featureName}.output`, { format: outputFormat });
      if (!outRes.ok) return outRes;

      let copyBg = 0;
      let depthBg = 0;
      const passRes = builder.addRasterPass(featureName, {
        reads: depthView !== undefined ? [srcColor, depthView] : [srcColor],
        colorAttachments: [
          { target: outRes.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
        ],
        prepare: (_frame, res) => {
          const cb = res.beginBindingSet();
          res.bindTexture(cb, 0, srcColor);
          copyBg = cb.finish();
          if (depthView !== undefined) {
            const db = res.beginBindingSet();
            res.bindTexture(db, 0, depthView);
            depthBg = db.finish();
          } else {
            depthBg = 0;
          }
        },
        encode: (pass, frame) => {
          pass.drawFullscreen(copyShader, copyBg as BindingSetId);
          if (occludedVertexCount > 0 && depthBg !== 0) {
            pass.setShaderPipeline(frame.sampleCount === 4 ? occMsaaShader : occShader);
            pass.setBindGroup(0, depthBg as BindingSetId);
            pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, vbId, 0);
            pass.draw(occludedVertexCount, 1, 0, 0);
          }
          if (alwaysVertexCount > 0) {
            pass.setShaderPipeline(alwaysShader);
            pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, vbId, 0);
            pass.draw(alwaysVertexCount, 1, occludedVertexCount, 0);
          }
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
    setGeometry(occluded, always) {
      const occCount = Math.min(Math.floor(occluded.length / EA_VERTEX_FLOATS), maxVertices);
      const rem = Math.max(0, maxVertices - occCount);
      const alwCount = Math.min(Math.floor(always.length / EA_VERTEX_FLOATS), rem);
      occludedVertexCount = occCount;
      alwaysVertexCount = alwCount;
      const totalFloats = (occCount + alwCount) * EA_VERTEX_FLOATS;
      if (totalFloats <= 0) return;
      const packed = new Float32Array(totalFloats);
      if (occCount > 0) packed.set(occluded.subarray(0, occCount * EA_VERTEX_FLOATS), 0);
      if (alwCount > 0) {
        packed.set(always.subarray(0, alwCount * EA_VERTEX_FLOATS), occCount * EA_VERTEX_FLOATS);
      }
      assets.writeBuffer(
        vbId,
        0,
        new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength),
      );
    },
    clear() {
      occludedVertexCount = 0;
      alwaysVertexCount = 0;
    },
    dispose() {
      assets.destroyBuffer(vbId);
      assets.destroyShaderProgram(copyShader);
      assets.destroyShaderProgram(occShader);
      assets.destroyShaderProgram(occMsaaShader);
      assets.destroyShaderProgram(alwaysShader);
    },
  });
}
