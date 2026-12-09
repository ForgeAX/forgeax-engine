// Weighted Blended Order-Independent Transparency (McGuire & Bavoil 2013 WBOIT)
// KernelRenderFeature on KernelRenderGraph:
//   - Single WGSL authority: consumes `OIT_ACCUM_KERNEL_WGSL` and `OIT_COMPOSITE_KERNEL_WGSL`
//     from `@forgeax/engine-shader` (derived directly from `packages/shader/src/oit.wgsl`).
//   - Pass 1 (MRT Accum + Weight): rasterizes eligible translucent triangles into canonical
//     `rgba16float` accum (rgb = sum(premul * w), a = prod(1 - a)) and `r16float` weight
//     (r = sum(a * w)) using a shared WebGPU/WebGL2 blend state (color ONE+ONE, alpha
//     ZERO+ONE_MINUS_SRC_ALPHA), depth-tested read-only against Reverse-Z `sceneDepth`
//     (1x or 4x MSAA), supporting both unlit & lit PBR surfaces (straight & premultiplied)
//     and per-fragment analytic fog.
//   - Pass 2 (Composite): blends `accum.rgb / max(weight.r, OIT_WEIGHT_BIAS * OIT_STORAGE_SCALE)`
//     in-place over `srcColor` (`loadOp: 'load'`) with hardware straight-alpha over blending
//     and `discard` on untouched (`revealage >= 1.0`) pixels.
// Executes identically across Dawn WebGPU, Native Rust wgpu, and Browser WebGL2 WASM.

import { OIT_ACCUM_KERNEL_WGSL, OIT_COMPOSITE_KERNEL_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi, KernelOwnedAssetApi } from '../../contract.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type { KernelRenderFeature, KernelRenderFeatureStage } from '../../graph/types.js';
import type { BindingSetId, BufferId, ShaderProgramId } from '../../handles.js';
import { fogModeToCode } from '../shared-shaders.js';
import type { KernelStandardFogInput, KernelStandardPipelineFrame } from '../types.js';

/**
 * Packed vertex layout (16 floats = 64 bytes per vertex):
 * - `@location(0)` pos_rough:     [x, y, z, roughness]
 * - `@location(1)` color:         [r, g, b, a]
 * - `@location(2)` normal_metal:  [nx, ny, nz, metallic]
 * - `@location(3)` emissive_mode: [er, eg, eb, modeFlags]
 */
export const OIT_VERTEX_FLOATS = 16;
export const OIT_VERTEX_MODE_UNLIT_STRAIGHT = 0;
export const OIT_VERTEX_MODE_UNLIT_PREMUL = 1;
export const OIT_VERTEX_MODE_PBR_STRAIGHT = 2;
export const OIT_VERTEX_MODE_PBR_PREMUL = 3;

const OIT_VERTEX_STRIDE = OIT_VERTEX_FLOATS * 4;
const GPU_BUF_USAGE_VERTEX_COPY_DST = 0x20 | 0x08;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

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
  readonly sunDirection?: readonly [number, number, number] | undefined;
  readonly sunColor?: readonly [number, number, number] | undefined;
  readonly sunIntensity?: number | undefined;
  readonly skylightColor?: readonly [number, number, number] | undefined;
  readonly skylightIntensity?: number | undefined;
}

export interface OitCompositeKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly featureName: string;
  /** Uploads packed world-space triangles (`OIT_VERTEX_FLOATS` floats * vertexCount). */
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
      { shaderLocation: 0, offset: 0, format: 'float32x4' as const },
      { shaderLocation: 1, offset: 16, format: 'float32x4' as const },
      { shaderLocation: 2, offset: 32, format: 'float32x4' as const },
      { shaderLocation: 3, offset: 48, format: 'float32x4' as const },
    ],
  },
];

/**
 * Shared blend state across both WBOIT targets (`rgba16float` accum, `r16float` weight),
 * compatible with WebGPU, Dawn, Native wgpu, and WebGL2.
 */
const OIT_SHARED_BLEND = {
  color: { srcFactor: 'one' as const, dstFactor: 'one' as const, operation: 'add' as const },
  alpha: {
    srcFactor: 'zero' as const,
    dstFactor: 'one-minus-src-alpha' as const,
    operation: 'add' as const,
  },
};

const OIT_ACCUM_COLOR_TARGETS = [
  { format: 'rgba16float' as const, blendState: OIT_SHARED_BLEND },
  { format: 'r16float' as const, blendState: OIT_SHARED_BLEND },
];

const OIT_COMPOSITE_BLEND = {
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
    code: OIT_ACCUM_KERNEL_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_oit',
    layoutFamilyId: 0,
    vertexBufferLayouts: OIT_ACCUM_VERTEX_LAYOUT,
    colorTargets: OIT_ACCUM_COLOR_TARGETS,
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `${featureName}.accum`,
  });
  if (!accumRes.ok) return accumRes;

  const accumMsaaRes = assets.registerShaderProgram({
    code: OIT_ACCUM_KERNEL_WGSL,
    vertexEntryPoint: 'vs_main',
    fragmentEntryPoint: 'fs_oit',
    layoutFamilyId: 0,
    vertexBufferLayouts: OIT_ACCUM_VERTEX_LAYOUT,
    colorTargets: OIT_ACCUM_COLOR_TARGETS,
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: false,
      depthCompare: 'greater-equal',
    },
    sampleCount: 4,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: `${featureName}.accum.msaa`,
  });
  if (!accumMsaaRes.ok) {
    assets.destroyShaderProgram(accumRes.value);
    return accumMsaaRes;
  }

  const compRes = assets.registerShaderProgram({
    code: OIT_COMPOSITE_KERNEL_WGSL,
    vertexEntryPoint: 'vs_oit_composite',
    fragmentEntryPoint: 'fs_oit_composite',
    layoutFamilyId: 0,
    colorTargets: [{ format: hdrFormat, blendState: OIT_COMPOSITE_BLEND }],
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

  // 16 (viewProj) + 16 (view) + 7 * 4 (fog/exposure/cam/sun/sky) = 60 floats = 240 bytes.
  const uboF32 = new Float32Array(60);
  const uboBytes = new Uint8Array(uboF32.buffer);
  let activeVertexCount = 0;
  let activeFog: KernelStandardFogInput | undefined;
  let activeExposure = 1.0;
  let activeSunDir: readonly [number, number, number] = [0.35, 0.8, 0.45];
  let activeSunColor: readonly [number, number, number] = [1, 1, 1];
  let activeSunIntensity = 0;
  let activeSkyColor: readonly [number, number, number] = [1, 1, 1];
  let activeSkyIntensity = 0;

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: featureName,
    stage: options.stage ?? 'after-transparent',
    before: [
      'kernel.vfx',
      'kernel.volumetric-fog',
      'kernel.water-advanced',
      'kernel.depth-of-field',
      'standard-light-shafts',
      'kernel.debug-draw',
    ],
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (targets.sceneDepth === undefined) return ok(undefined);
      const msaa = targets.extras?.msaaColor !== undefined;
      const srcColor = targets.currentColor ?? targets.sceneColor;
      const accumTexRes = builder.createTexture(`${featureName}.accum`, { format: 'rgba16float' });
      if (!accumTexRes.ok) return accumTexRes;
      const weightTexRes = builder.createTexture(`${featureName}.weight`, {
        format: 'r16float',
      });
      if (!weightTexRes.ok) return weightTexRes;
      let accumMsaaTex = accumTexRes.value;
      let weightMsaaTex = weightTexRes.value;
      if (msaa) {
        const aMsaa = builder.createTexture(`${featureName}.accum.msaa`, {
          format: 'rgba16float',
          sampleCount: 4,
        });
        if (!aMsaa.ok) return aMsaa;
        const wMsaa = builder.createTexture(`${featureName}.weight.msaa`, {
          format: 'r16float',
          sampleCount: 4,
        });
        if (!wMsaa.ok) return wMsaa;
        accumMsaaTex = aMsaa.value;
        weightMsaaTex = wMsaa.value;
      }

      let accumBg = 0;
      const passAccum = builder.addRasterPass(`${featureName}.accum`, {
        colorAttachments: [
          {
            target: accumMsaaTex,
            ...(msaa ? { resolveTarget: accumTexRes.value } : {}),
            loadOp: 'clear',
            storeOp: msaa ? 'discard' : 'store',
            clearColor: [0, 0, 0, 1],
          },
          {
            target: weightMsaaTex,
            ...(msaa ? { resolveTarget: weightTexRes.value } : {}),
            loadOp: 'clear',
            storeOp: msaa ? 'discard' : 'store',
            clearColor: [0, 0, 0, 0],
          },
        ],
        depthAttachment: {
          target: targets.sceneDepth,
          loadOp: 'load',
          storeOp: 'store',
          readOnly: true,
        },
        prepare: (frame, res) => {
          uboF32.set(frame.camera.viewProj, 0);
          if (frame.camera.view !== undefined) {
            uboF32.set(frame.camera.view, 16);
          } else {
            uboF32.fill(0, 16, 32);
            uboF32[16] = uboF32[21] = uboF32[26] = uboF32[31] = 1;
          }
          const fog = activeFog ?? frame.fog;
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
          uboF32[47] = activeSunIntensity;
          uboF32[48] = activeSunDir[0];
          uboF32[49] = activeSunDir[1];
          uboF32[50] = activeSunDir[2];
          uboF32[51] = activeSkyIntensity;
          uboF32[52] = activeSunColor[0];
          uboF32[53] = activeSunColor[1];
          uboF32[54] = activeSunColor[2];
          uboF32[55] = 0;
          uboF32[56] = activeSkyColor[0];
          uboF32[57] = activeSkyColor[1];
          uboF32[58] = activeSkyColor[2];
          uboF32[59] = 0;

          const slice = res.writeUniform(uboBytes);
          const b = res.beginBindingSet();
          b.bindUniformSlice(0, slice.offset, slice.length);
          accumBg = b.finish();
        },
        encode: (pass) => {
          if (activeVertexCount <= 0) return;
          pass.setShaderPipeline(msaa ? accumMsaaShader : accumShader, 0, 2, 0);
          pass.setBindGroup(0, accumBg as BindingSetId);
          pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, vbId, 0);
          pass.draw(activeVertexCount, 1, 0, 0);
        },
      });
      if (!passAccum.ok) return passAccum;

      let compBg = 0;
      const passComp = builder.addRasterPass(`${featureName}.composite`, {
        reads: [accumTexRes.value, weightTexRes.value],
        colorAttachments: [{ target: srcColor, loadOp: 'load', storeOp: 'store' }],
        prepare: (_frame, res) => {
          const b = res.beginBindingSet();
          res.bindTexture(b, 0, accumTexRes.value);
          res.bindTexture(b, 1, weightTexRes.value);
          compBg = b.finish();
        },
        encode: (pass) => {
          pass.drawFullscreen(compShader, compBg as BindingSetId);
        },
      });
      if (!passComp.ok) return passComp;

      return ok(undefined);
    },
  };

  return ok({
    feature,
    featureName,
    setTriangles(vertices, vertexCount, frameParams) {
      activeFog = frameParams?.fog;
      activeExposure = frameParams?.exposure ?? 1.0;
      if (frameParams?.sunDirection !== undefined) {
        const len =
          Math.hypot(
            frameParams.sunDirection[0],
            frameParams.sunDirection[1],
            frameParams.sunDirection[2],
          ) || 1;
        activeSunDir = [
          frameParams.sunDirection[0] / len,
          frameParams.sunDirection[1] / len,
          frameParams.sunDirection[2] / len,
        ];
      }
      activeSunColor = frameParams?.sunColor ?? [1, 1, 1];
      activeSunIntensity = frameParams?.sunIntensity ?? 0;
      activeSkyColor = frameParams?.skylightColor ?? [1, 1, 1];
      activeSkyIntensity = frameParams?.skylightIntensity ?? 0;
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
      activeSunIntensity = 0;
      activeSkyIntensity = 0;
    },
    dispose() {
      assets.destroyBuffer(vbId);
      assets.destroyShaderProgram(accumShader);
      assets.destroyShaderProgram(accumMsaaShader);
      assets.destroyShaderProgram(compShader);
    },
  });
}
