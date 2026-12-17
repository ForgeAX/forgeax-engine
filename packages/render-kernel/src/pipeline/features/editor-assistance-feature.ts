// Editor Assistance Overlay KernelRenderFeature on KernelRenderGraph:
//   - Renders pre-projected clip-space editor helper triangles (`vec4<f32> clipPos + vec4<f32> color`)
//     produced by `projectEditorAssistance(...)` in two ordered layers over the tonemapped display:
//       1. `occluded`: tested against Forward-Z [0, 1] `sceneDepth` (`sampleCount: 1` or `4`)
//       2. `always`: rendered unoccluded on top (gizmos, selection handles, always-visible overlays)
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import {
  EDITOR_ASSISTANCE_COPY_WGSL,
  EDITOR_ASSISTANCE_TRI_ALWAYS_WGSL,
  EDITOR_ASSISTANCE_TRI_OCCLUDED_MSAA_WGSL,
  EDITOR_ASSISTANCE_TRI_OCCLUDED_WGSL,
} from '@forgeax/engine-shader';
import type { KernelAssetApi, KernelOwnedAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const EA_VERTEX_FLOATS = 8; // vec4<f32> clipPos + vec4<f32> color
const EA_VERTEX_STRIDE = EA_VERTEX_FLOATS * 4;
const GPU_BUF_USAGE_VERTEX_COPY_DST = 0x20 | 0x08;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

export interface EditorAssistanceKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly outputFormat?: GPUTextureFormat | undefined;
  readonly maxVertices?: number | undefined;
  /** Whether backend supports `texture_depth_multisampled_2d` (false on WebGL2). */
  readonly supportsMsaaDepth?: boolean | undefined;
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
  const allowMsaaDepth = options.supportsMsaaDepth !== false;

  const copyRes = assets.registerShaderProgram({
    code: EDITOR_ASSISTANCE_COPY_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_main',
    layoutFamilyId: 0,
    colorFormats: [outputFormat],
    label: `${featureName}.copy`,
  });
  if (!copyRes.ok) return copyRes;

  const occRes = assets.registerShaderProgram({
    code: EDITOR_ASSISTANCE_TRI_OCCLUDED_WGSL,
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

  // Register MSAA (`texture_depth_multisampled_2d`) shader lazily so WebGL2 init never fails.
  let occMsaaShader: ShaderProgramId | undefined;
  let occMsaaAttempted = false;
  const resolveOccMsaaShader = (frame: KernelStandardPipelineFrame): ShaderProgramId => {
    if (!allowMsaaDepth || !frame.supportsScene4Bgl) return occShader;
    if (!occMsaaAttempted) {
      occMsaaAttempted = true;
      const res = assets.registerShaderProgram({
        code: EDITOR_ASSISTANCE_TRI_OCCLUDED_MSAA_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        vertexBufferLayouts: EA_VERTEX_LAYOUT,
        colorTargets: [{ format: outputFormat, blendState: ALPHA_BLEND_STATE }],
        cullMode: 'none',
        primitiveTopology: 'triangle-list',
        label: `${featureName}.occluded.msaa`,
      });
      if (res.ok) occMsaaShader = res.value;
    }
    return occMsaaShader ?? occShader;
  };

  const alwaysRes = assets.registerShaderProgram({
    code: EDITOR_ASSISTANCE_TRI_ALWAYS_WGSL,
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
    assets.destroyShaderProgram(alwaysRes.value);
    return vbRes;
  }

  const copyShader: ShaderProgramId = copyRes.value;
  const occShader: ShaderProgramId = occRes.value;
  const alwaysShader: ShaderProgramId = alwaysRes.value;
  const vbId: BufferId = vbRes.value;

  let occludedVertexCount = 0;
  let alwaysVertexCount = 0;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-tonemap',
    after: ['kernel.smaa'],
    before: ['kernel.stereo-composite'],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const resolved1x = targets.resolvedDepth ?? targets.extras?.resolvedDepth;
      const sourceDepth = resolved1x ?? targets.sceneDepth;
      const depthView =
        sourceDepth !== undefined ? builder.view(sourceDepth, { aspect: 'depth-only' }) : undefined;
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
            pass.setShaderPipeline(
              resolved1x === undefined && frame.sampleCount === 4
                ? resolveOccMsaaShader(frame)
                : occShader,
            );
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
      if (occMsaaShader !== undefined) assets.destroyShaderProgram(occMsaaShader);
      assets.destroyShaderProgram(alwaysShader);
    },
  });
}
