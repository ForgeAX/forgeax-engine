import type {
  BindingSetId,
  KernelAssetApi,
  KernelOwnedAssetApi,
  RenderKernelExecutionTarget,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '@forgeax/engine-render-kernel';
import {
  type BindGroupLayout,
  err,
  ok,
  type RenderPipeline,
  type Result,
  type RhiDevice,
  type RhiError,
  type Texture,
  type TextureFormat,
  type TextureView,
} from '@forgeax/engine-rhi';
import { IBL_PREFILTER_PMREM_WGSL } from '@forgeax/engine-shader';
import {
  bglBuf,
  bglSamp,
  bglTex,
  createFullscreenRenderPipeline,
  STAGE_F,
} from '../assembly/bgl-helpers';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT_AND_TEXTURE_BINDING,
} from '../gpu-texture-usage';

export const PREFILTER_SIZE = 128;
export const PMREM_FACES_PER_STEP = 2;
const MAX_PMREM_PREFILTER_LEVELS = 12;
const GPU_STAGE_FRAGMENT = 0x2;

/** CubeUV keeps the last seven logical levels at 16 pixels per face. */
export function pmremLevelCount(size: number): number {
  return Math.log2(size) + 3;
}
export function pmremExtent(size: number) {
  return { width: 3 * Math.max(size, 112), height: 4 * size };
}
export function pmremViewport(size: number, level: number, face: number) {
  const mip = Math.log2(size) - level;
  const faceSize = 2 ** Math.max(mip, 4);
  return {
    x: Math.max(4 - mip, 0) * 48 + (face % 3) * faceSize,
    y: 4 * (size - faceSize) + Math.floor(face / 3) * faceSize,
    width: faceSize,
    height: faceSize,
  };
}

export interface PmremAtlas {
  readonly texture: Texture;
  readonly view: TextureView;
  readonly size: number;
}

export function createPmremAtlas(
  device: RhiDevice,
  label: string,
  size: number,
  format: TextureFormat,
): Result<PmremAtlas, RhiError> {
  const texture = device.createTexture({
    label,
    size: pmremExtent(size),
    format,
    textureBindingViewDimension: '2d',
    usage:
      GPU_TEXTURE_USAGE_RENDER_ATTACHMENT_AND_TEXTURE_BINDING |
      GPU_TEXTURE_USAGE_COPY_SRC |
      GPU_TEXTURE_USAGE_COPY_DST,
  });
  if (!texture.ok) return texture;
  const view = device.createTextureView(texture.value, { label: `${label}-view`, dimension: '2d' });
  if (!view.ok) {
    device.destroyTexture(texture.value);
    return err(view.error);
  }
  return ok({ texture: texture.value, view: view.value, size });
}

export interface PmremPipeline {
  readonly pipeline: RenderPipeline;
  readonly parametersLayout: BindGroupLayout;
  readonly inputLayout: BindGroupLayout;
}

/** One pipeline contract for image Skylights, captured probes and Atmosphere. */
export function createPmremPipeline(
  device: RhiDevice,
  module: import('@forgeax/engine-rhi').ShaderModule,
  format: TextureFormat,
): Result<PmremPipeline, RhiError> {
  const parametersLayout = device.createBindGroupLayout({
    label: 'pmrem-parameters',
    entries: [bglBuf(1, STAGE_F, 'uniform', undefined, 16)],
  });
  if (!parametersLayout.ok) return parametersLayout;
  const inputLayout = device.createBindGroupLayout({
    label: 'pmrem-inputs',
    entries: [bglTex(0, STAGE_F, 'float', 'cube'), bglSamp(1, STAGE_F), bglTex(2, STAGE_F)],
  });
  if (!inputLayout.ok) return inputLayout;
  const layout = device.createPipelineLayout({
    bindGroupLayouts: [parametersLayout.value, inputLayout.value],
  });
  if (!layout.ok) return layout;
  const pipeline = createFullscreenRenderPipeline(device, {
    label: 'ibl-prefilter-pipeline',
    layout: layout.value,
    module,
    vertexEntry: 'cubemap_vs',
    fragmentEntry: 'prefilterEnv_fs',
    targets: [{ format }],
  });
  if (!pipeline.ok) return pipeline;
  return ok({
    pipeline: pipeline.value,
    parametersLayout: parametersLayout.value,
    inputLayout: inputLayout.value,
  });
}

export interface KernelPmremCopySlot {
  readonly arrayTextureId: TextureId;
  readonly arrayLayer: number;
}

export interface KernelPmremJobInput {
  readonly rawCubeTextureId: TextureId;
  readonly targetTextureId: TextureId;
  readonly targetArrayLayer?: number | undefined;
  /** Ping-pong source texture (`previousLevels`); MUST differ from `targetTextureId` (WebGL2 safe). */
  readonly previousLevelsTextureId: TextureId;
  readonly cubeSize: number;
  readonly sourceIsCameraCube: boolean;
  readonly baseBlurSigma?: number | undefined;
  /** When `true`, filters all levels/faces in a single submitted frame (cold-start / baked probes). */
  readonly immediate?: boolean | undefined;
  /** Optional owning slot in `ReflectionPmremArray` updated once the CubeUV atlas finishes. */
  readonly copyToArraySlot?: KernelPmremCopySlot | undefined;
}

export interface KernelPmremJobState {
  readonly cubeSize: number;
  readonly levelCount: number;
  readonly totalFaces: number;
  cursor: number;
}

export type KernelPmremStepResult =
  | {
      readonly status: 'in-progress';
      readonly level: number;
      readonly faceStart: number;
      readonly facesRendered: number;
      readonly completedFaces: number;
      readonly totalFaces: number;
    }
  | {
      readonly status: 'complete';
      readonly atlasTextureId: TextureId;
      readonly width: number;
      readonly height: number;
      readonly levelCount: number;
      readonly facesRendered: number;
    }
  | {
      readonly status: 'failed';
      readonly reason: 'not-ready' | 'feedback-loop' | 'submit-failed';
    };

export function createKernelPmremJobState(cubeSize: number): KernelPmremJobState {
  const levelCount = Math.max(1, Math.min(MAX_PMREM_PREFILTER_LEVELS, pmremLevelCount(cubeSize)));
  return {
    cubeSize,
    levelCount,
    totalFaces: levelCount * 6,
    cursor: 0,
  };
}

/**
 * 100% GPU raster progressive 512-sample GGX VNDF PMREM prefilter runner over `RenderKernel`.
 *
 * Uses `IBL_PREFILTER_PMREM_WGSL` (`ibl-prefilter.wgsl` + `ibl-pmrem.wgsl`), writes CubeUV tiles
 * (`width = 3 * max(cubeSize, 112)`, `height = 4 * cubeSize`) into `targetTextureId` at
 * `PMREM_FACES_PER_STEP = 2` faces per step (or all levels when `immediate: true`), and copies
 * completed tiles into the strictly distinct `previousLevelsTextureId` after each pass so neither
 * WebGPU nor WebGL2 ever encounters a texture feedback loop. Zero CPU readback.
 */
export class KernelPmremPrefilterRunner {
  private readonly outputFormat: GPUTextureFormat;
  private readonly shaderProgramId: ShaderProgramId | undefined;
  private readonly samplerId: SamplerId | undefined;
  private readonly uniformScratch = new Float32Array(4);
  private frameSeq = 0x4200_0000;
  private disposed = false;

  constructor(
    private readonly kernel: RenderKernelExecutionTarget,
    private readonly assets: KernelAssetApi & KernelOwnedAssetApi,
    hdrFormat: GPUTextureFormat = 'rgba16float',
    labelPrefix = 'ibl.pmrem-runner',
  ) {
    this.outputFormat = hdrFormat === 'rgba16float' ? 'rgba16float' : 'rgba8unorm';
    const progRes = this.assets.registerShaderProgram({
      label: `${labelPrefix}.prefilter`,
      code: IBL_PREFILTER_PMREM_WGSL,
      vertexEntryPoint: 'cubemap_vs',
      fragmentEntryPoint: 'prefilterEnv_fs',
      layoutFamilyId: 0,
      colorFormats: [this.outputFormat],
      bindGroupLayouts: [
        [
          {
            binding: 1,
            visibility: GPU_STAGE_FRAGMENT,
            buffer: { type: 'uniform', minBindingSize: 16 },
          },
        ],
        [
          {
            binding: 0,
            visibility: GPU_STAGE_FRAGMENT,
            texture: { sampleType: 'float', viewDimension: 'cube' },
          },
          {
            binding: 1,
            visibility: GPU_STAGE_FRAGMENT,
            sampler: { type: 'filtering' },
          },
          {
            binding: 2,
            visibility: GPU_STAGE_FRAGMENT,
            texture: { sampleType: 'float', viewDimension: '2d' },
          },
        ],
      ],
    });
    if (progRes.ok) {
      this.shaderProgramId = progRes.value;
    }

    const smpRes = this.assets.createSampler({
      label: `${labelPrefix}.sampler`,
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
    });
    if (smpRes.ok) {
      this.samplerId = smpRes.value;
    }
  }

  get ready(): boolean {
    return !this.disposed && this.shaderProgramId !== undefined && this.samplerId !== undefined;
  }

  get format(): GPUTextureFormat {
    return this.outputFormat;
  }

  private encodeFaceBatch(
    rec: import('@forgeax/engine-render-kernel').FrameRecorder,
    input: KernelPmremJobInput,
    level: number,
    faceStart: number,
    faceCount: number,
    inputSet: BindingSetId,
  ): void {
    const shaderId = this.shaderProgramId;
    if (shaderId === undefined) return;
    const targetLayer = input.targetArrayLayer ?? 0;
    const group0Sets: BindingSetId[] = [];
    for (let offset = 0; offset < faceCount; offset++) {
      this.uniformScratch[0] = level;
      this.uniformScratch[1] = faceStart + offset;
      this.uniformScratch[2] = input.sourceIsCameraCube ? 1.0 : 0.0;
      this.uniformScratch[3] = input.baseBlurSigma ?? 0.0;
      const slice = rec.writeUniform(this.uniformScratch);
      group0Sets.push(
        rec.beginBindingSet().bindUniformSlice(1, slice.offset, slice.length).finish(),
      );
    }

    rec.beginRenderPass({
      colorAttachments: [
        {
          texture: input.targetTextureId,
          arrayLayer: targetLayer,
          loadOp: level === 0 && faceStart === 0 ? 'clear' : 'load',
          storeOp: 'store',
          clearColor: [0, 0, 0, 1],
        },
      ],
    });
    rec.setShaderPipeline(shaderId);
    rec.rhiSetBindGroup(1, inputSet);
    for (let offset = 0; offset < faceCount; offset++) {
      const vp = pmremViewport(input.cubeSize, level, faceStart + offset);
      rec.rhiSetBindGroup(0, group0Sets[offset] as BindingSetId);
      rec.setViewport(vp.x, vp.y, vp.width, vp.height, 0, 1);
      rec.setScissor(vp.x, vp.y, vp.width, vp.height);
      rec.rhiDraw(3);
    }
    rec.endRenderPass();

    // Copy newly written CubeUV tiles into ping-pong `previousLevels` so the next mip level reads
    // them without sampling the render target (zero WebGL2 texture feedback loops).
    for (let offset = 0; offset < faceCount; offset++) {
      const tile = pmremViewport(input.cubeSize, level, faceStart + offset);
      rec.copyTexture(
        input.targetTextureId,
        input.previousLevelsTextureId,
        tile.width,
        tile.height,
        1,
        0,
        targetLayer,
        0,
        0,
        tile.x,
        tile.y,
        tile.x,
        tile.y,
      );
    }
  }

  /**
   * Advances GPU raster PMREM prefiltering by `PMREM_FACES_PER_STEP = 2` faces (progressive mode)
   * or finishes every remaining level/face in one submitted frame when `input.immediate === true`.
   */
  stepJob(input: KernelPmremJobInput, state: KernelPmremJobState): KernelPmremStepResult {
    if (!this.ready || this.shaderProgramId === undefined || this.samplerId === undefined) {
      return { status: 'failed', reason: 'not-ready' };
    }
    if (input.targetTextureId === input.previousLevelsTextureId) {
      return { status: 'failed', reason: 'feedback-loop' };
    }
    const ext = pmremExtent(input.cubeSize);
    if (state.cursor >= state.totalFaces) {
      return {
        status: 'complete',
        atlasTextureId: input.targetTextureId,
        width: ext.width,
        height: ext.height,
        levelCount: state.levelCount,
        facesRendered: 0,
      };
    }

    const recRes = this.kernel.beginFrame(this.frameSeq++, ext.width, ext.height);
    if (!recRes.ok) {
      return { status: 'failed', reason: 'submit-failed' };
    }
    const rec = recRes.value;
    const inputSet = rec
      .beginBindingSet()
      .bindTextureView(0, input.rawCubeTextureId, { dimension: 'cube' })
      .bindSampler(1, this.samplerId)
      .bindTexture(2, input.previousLevelsTextureId)
      .finish();

    let facesRendered = 0;
    let lastLevel = 0;
    let lastFaceStart = 0;
    const immediate = input.immediate === true;

    while (state.cursor < state.totalFaces) {
      const level = Math.floor(state.cursor / 6);
      const faceStart = state.cursor % 6;
      const facesThisPass = immediate
        ? 6 - faceStart
        : Math.min(PMREM_FACES_PER_STEP, 6 - faceStart);
      this.encodeFaceBatch(rec, input, level, faceStart, facesThisPass, inputSet);
      state.cursor += facesThisPass;
      facesRendered += facesThisPass;
      lastLevel = level;
      lastFaceStart = faceStart;
      if (!immediate) break;
    }

    const done = state.cursor >= state.totalFaces;
    if (done && input.copyToArraySlot !== undefined) {
      const slot = input.copyToArraySlot;
      if (
        slot.arrayTextureId !== input.targetTextureId ||
        slot.arrayLayer !== (input.targetArrayLayer ?? 0)
      ) {
        rec.copyTexture(
          input.targetTextureId,
          slot.arrayTextureId,
          ext.width,
          ext.height,
          1,
          0,
          input.targetArrayLayer ?? 0,
          0,
          slot.arrayLayer,
        );
      }
    }

    const sub = this.kernel.submitFrame(rec);
    if (!sub.ok) {
      return { status: 'failed', reason: 'submit-failed' };
    }

    if (done) {
      return {
        status: 'complete',
        atlasTextureId: input.targetTextureId,
        width: ext.width,
        height: ext.height,
        levelCount: state.levelCount,
        facesRendered,
      };
    }
    return {
      status: 'in-progress',
      level: lastLevel,
      faceStart: lastFaceStart,
      facesRendered,
      completedFaces: state.cursor,
      totalFaces: state.totalFaces,
    };
  }

  /** Runs a full CubeUV PMREM prefilter immediately in one submitted GPU frame. */
  runImmediate(input: Omit<KernelPmremJobInput, 'immediate'>): KernelPmremStepResult {
    const state = createKernelPmremJobState(input.cubeSize);
    return this.stepJob({ ...input, immediate: true }, state);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.samplerId !== undefined) {
      this.assets.destroySampler(this.samplerId);
    }
    if (this.shaderProgramId !== undefined) {
      this.assets.destroyShaderProgram(this.shaderProgramId);
    }
  }
}
