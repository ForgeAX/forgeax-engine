// Portable triangle-expanded Points & continuous/dashed Lines feature for `KernelRenderGraph`.
// Consumes single-authority `POINTS_LINES_KERNEL_WGSL` directly from `@forgeax/engine-shader`.

import { POINTS_LINES_KERNEL_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
} from '../../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../../handles.js';
import type { KernelStandardPipelineFrame } from '../types.js';

export const FEATURE_POINTS_LINES = 'kernel.points-lines';

const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_COPY_DST = 0x02;
const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

export type PointsLinesBlendMode = 'opaque' | 'alpha' | 'additive';

export interface PointsLinesKernelDrawItem {
  readonly kind: 'points' | 'lines';
  readonly vertexBuf: BufferId;
  readonly indexBuf: BufferId;
  readonly indexCount: number;
  readonly model: Float32Array;
  readonly sizeOrWidth: number;
  readonly worldUnits: boolean;
  readonly pointShape: number;
  readonly pointMinPixelSize: number;
  readonly dashSize: number;
  readonly gapSize: number;
  readonly dashOffset: number;
  readonly roundCap: boolean;
  readonly baseColor: readonly [number, number, number, number];
  readonly alphaCutoff: number;
  readonly blendMode: PointsLinesBlendMode;
  readonly depthWrite: boolean;
  readonly baseColorTex: TextureId | undefined;
  readonly sampler: SamplerId | undefined;
  readonly uvTransform?: readonly [number, number, number, number] | undefined;
  readonly uvMetadata?: readonly [number, number, number, number] | undefined;
  readonly uvRotation?: readonly [number, number, number, number] | undefined;
}

function packPointsLinesViewUniform(
  item: PointsLinesKernelDrawItem,
  viewProj: ArrayLike<number>,
  width: number,
  height: number,
  worldScale: number,
  viewUboF32: Float32Array,
): void {
  viewUboF32.fill(0);
  viewUboF32.set(viewProj, 0);
  viewUboF32.set(item.model, 16);
  viewUboF32[32] = width;
  viewUboF32[33] = height;
  if (item.kind === 'points') {
    viewUboF32[34] = item.pointMinPixelSize;
    viewUboF32[36] = item.sizeOrWidth;
    viewUboF32[37] = 0;
    viewUboF32[38] = item.pointShape;
    viewUboF32[39] = item.worldUnits ? worldScale : 0;
    return;
  }
  viewUboF32[34] = 0;
  viewUboF32[36] = item.sizeOrWidth;
  viewUboF32[37] = 1;
  viewUboF32[38] = 0;
  viewUboF32[39] = item.worldUnits ? worldScale : 0;
  viewUboF32[40] = item.dashSize;
  viewUboF32[41] = item.gapSize;
  viewUboF32[42] = item.dashOffset;
  viewUboF32[43] = item.roundCap ? 1 : 0;
}

function packPointsLinesMaterialUniform(
  item: PointsLinesKernelDrawItem,
  matUboF32: Float32Array,
): void {
  matUboF32.fill(0);
  matUboF32[0] = item.baseColor[0];
  matUboF32[1] = item.baseColor[1];
  matUboF32[2] = item.baseColor[2];
  matUboF32[3] = item.baseColor[3];
  matUboF32[4] = item.alphaCutoff;
  matUboF32[5] = 0;
  const uvT = item.uvTransform;
  matUboF32[12] = uvT ? uvT[0] : 0;
  matUboF32[13] = uvT ? uvT[1] : 0;
  matUboF32[14] = uvT ? uvT[2] : 1;
  matUboF32[15] = uvT ? uvT[3] : 1;
  const uvM = item.uvMetadata;
  matUboF32[16] = uvM ? uvM[0] : 0.5;
  matUboF32[17] = uvM ? uvM[1] : 0.5;
  matUboF32[18] = uvM ? uvM[2] : 0;
  matUboF32[19] = uvM ? uvM[3] : 0;
  const uvR = item.uvRotation;
  matUboF32[20] = uvR ? uvR[0] : 1;
  matUboF32[21] = uvR ? uvR[1] : 0;
  matUboF32[22] = uvR ? uvR[2] : 0;
  matUboF32[23] = uvR ? uvR[3] : 0;
}

export interface PointsLinesKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setDraws(draws: readonly PointsLinesKernelDrawItem[]): boolean;
  isActive(): boolean;
  dispose(): void;
}

const POINTS_LINES_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 48,
    stepMode: 'vertex',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x2' },
      { shaderLocation: 3, offset: 32, format: 'float32x4' },
    ],
  },
];

const ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

const ADDITIVE_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
};

export function createPointsLinesKernelFeature(
  assets: KernelAssetApi,
  options: { readonly hdrFormat?: GPUTextureFormat | undefined } = {},
): Result<PointsLinesKernelFeatureHandle, KernelError> {
  const hdrFormat = options.hdrFormat ?? 'rgba16float';
  const shaderCache = new Map<string, ShaderProgramId>();

  const defaultSamplerRes = assets.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    label: 'kernel.points-lines.sampler',
  });
  if (!defaultSamplerRes.ok) return defaultSamplerRes;
  const defaultSampler: SamplerId = defaultSamplerRes.value;

  const whiteTexRes = assets.createTexture(
    {
      width: 1,
      height: 1,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST,
      label: 'kernel.points-lines.white',
    },
    new Uint8Array([255, 255, 255, 255]),
  );
  if (!whiteTexRes.ok) {
    assets.destroySampler(defaultSampler);
    return whiteTexRes;
  }
  const whiteTex: TextureId = whiteTexRes.value;

  const getOrCreateShader = (
    roundCap: boolean,
    blendMode: PointsLinesBlendMode,
    depthWrite: boolean,
    colorFormat: GPUTextureFormat,
    depthFormat: GPUTextureFormat,
    sampleCount: 1 | 4,
  ): ShaderProgramId | undefined => {
    const key = `${roundCap ? 1 : 0}|${blendMode}|${depthWrite ? 1 : 0}|${colorFormat}|${depthFormat}|${sampleCount}`;
    const cached = shaderCache.get(key);
    if (cached !== undefined) return cached;
    const blend =
      blendMode === 'alpha' ? ALPHA_BLEND : blendMode === 'additive' ? ADDITIVE_BLEND : undefined;
    const res = assets.registerShaderProgram({
      code: POINTS_LINES_KERNEL_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: roundCap ? 'fs_round' : 'fs_main',
      layoutFamilyId: 0,
      vertexBufferLayouts: POINTS_LINES_VERTEX_LAYOUTS,
      colorFormats: [colorFormat],
      ...(blend !== undefined ? { blendState: blend } : {}),
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: depthWrite,
        depthCompare: 'greater-equal',
      },
      sampleCount,
      cullMode: 'none',
      primitiveTopology: 'triangle-list',
      label: `kernel.points-lines.${roundCap ? 'round' : 'main'}.${blendMode}.${depthWrite ? 'dw' : 'ndw'}.${sampleCount}x`,
    });
    if (!res.ok) return undefined;
    shaderCache.set(key, res.value);
    return res.value;
  };

  let activeDraws: readonly PointsLinesKernelDrawItem[] = [];
  const viewUboF32 = new Float32Array(44); // 176 bytes
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);
  const matUboF32 = new Float32Array(24); // 96 bytes
  const matUboBytes = new Uint8Array(matUboF32.buffer);

  interface PreparedDraw {
    readonly item: PointsLinesKernelDrawItem;
    readonly shader: ShaderProgramId;
    readonly bg0: BindingSetId;
    readonly bg1: BindingSetId;
  }

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: FEATURE_POINTS_LINES,
    stage: 'after-opaque',
    after: [
      'kernel.projected-decals',
      'kernel.capsule-shadow',
      'kernel.pcss-contact',
      'kernel.subsurface-scatter',
      'lumen-hwrt',
      'baked-field',
      'kernel.ssr',
      'kernel.planar-reflection',
      'kernel.atmosphere-sky',
      'kernel.atmosphere-sky.aerial',
      'kernel.volumetric-cloud',
    ],
    install(
      builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
      targets: KernelPipelineTargets,
    ) {
      if (activeDraws.length === 0) return ok(undefined);
      const colorTarget = targets.currentColor ?? targets.sceneColor;
      const depthTarget =
        targets.resolvedDepth ?? targets.extras?.resolvedDepth ?? targets.sceneDepth;
      const is1xTarget =
        targets.resolvedDepth !== undefined || targets.extras?.msaaColor === undefined;
      const prepared: PreparedDraw[] = [];

      const passRes = builder.addRasterPass('points-lines', {
        colorAttachments: [
          {
            target: colorTarget,
            loadOp: 'load',
            storeOp: 'store',
          },
        ],
        ...(depthTarget !== undefined
          ? {
              depthAttachment: {
                target: depthTarget,
                loadOp: 'load',
                storeOp: 'store',
                ...(depthTarget.format.includes('stencil')
                  ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const }
                  : {}),
              },
            }
          : {}),
        prepare(frame, res) {
          prepared.length = 0;
          const sampleCount: 1 | 4 = !is1xTarget && frame.sampleCount === 4 ? 4 : 1;
          const depthFormat: GPUTextureFormat = depthTarget?.format ?? 'depth32float';
          const proj = frame.camera.proj;
          const worldScale = Math.abs(proj?.[5] ?? 1) * frame.height * 0.5;
          for (let i = 0; i < activeDraws.length; i++) {
            const item = activeDraws[i];
            if (!item || item.indexCount <= 0) continue;
            const shader = getOrCreateShader(
              item.roundCap,
              item.blendMode,
              item.depthWrite,
              hdrFormat,
              depthFormat,
              sampleCount,
            );
            if (shader === undefined) continue;

            packPointsLinesViewUniform(
              item,
              frame.camera.viewProj,
              frame.width,
              frame.height,
              worldScale,
              viewUboF32,
            );
            const viewSlice = res.writeUniform(viewUboBytes);
            const b0 = res.beginBindingSet();
            b0.bindUniformSlice(10, viewSlice.offset, viewSlice.length);
            const bg0 = b0.finish();

            packPointsLinesMaterialUniform(item, matUboF32);
            const matSlice = res.writeUniform(matUboBytes);
            const b1 = res.beginBindingSet();
            b1.bindUniformSlice(0, matSlice.offset, matSlice.length);
            b1.bindSampler(1, item.sampler ?? defaultSampler);
            b1.bindTexture(2, item.baseColorTex ?? whiteTex);
            const bg1 = b1.finish();

            prepared.push({ item, shader, bg0, bg1 });
          }
        },
        encode(pass, frame) {
          pass.setViewport(0, 0, frame.width, frame.height, 0, 1);
          pass.setScissor(0, 0, frame.width, frame.height);
          for (let i = 0; i < prepared.length; i++) {
            const p = prepared[i];
            if (!p) continue;
            pass.setShaderPipeline(p.shader, 0, 0, 0);
            pass.setBindGroup(0, p.bg0);
            pass.setBindGroup(1, p.bg1);
            pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, p.item.vertexBuf);
            pass.setIndexBuffer(p.item.indexBuf, true, 0, true);
            pass.drawIndexed(p.item.indexCount, 1, 0, 0, 0);
          }
        },
      });
      if (!passRes.ok) return passRes;
      return ok(undefined);
    },
  };

  return ok({
    feature,
    setDraws(draws: readonly PointsLinesKernelDrawItem[]): boolean {
      const wasActive = activeDraws.length > 0;
      activeDraws = draws;
      const isNowActive = draws.length > 0;
      return wasActive !== isNowActive;
    },
    isActive(): boolean {
      return activeDraws.length > 0;
    },
    dispose(): void {
      for (const id of shaderCache.values()) assets.destroyShaderProgram(id);
      shaderCache.clear();
      assets.destroySampler(defaultSampler);
      assets.destroyTexture(whiteTex);
    },
  });
}
