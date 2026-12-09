// Per-object Reverse-Z depth + R32Uint scene velocity prepass (`standard-depth-velocity`)
// and authoritative `View` temporal matrix UBO for TAA, Motion Blur, and UE5.8 TSR.
// Consumes `SCENE_VELOCITY_WRITER_WGSL` directly from `@forgeax/engine-shader`.

import { SCENE_VELOCITY_WRITER_WGSL } from '@forgeax/engine-shader';
import type { KernelAssetApi } from '../../contract.js';
import {
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RG32_UINT,
  type TextureFormatCode,
} from '../../dynamic-texture.js';
import { type KernelError, ok, type Result } from '../../errors.js';
import type {
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
} from '../../graph/types.js';
import type {
  BindingSetId,
  BufferId,
  ShaderProgramId,
  TextureId,
  TextureOrTempId,
} from '../../handles.js';
import { kernelMat4Invert, resolveRenderScaledExtent } from '../math.js';
import type { KernelStandardPipelineFrame } from '../types.js';

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

export const FEATURE_SCENE_VELOCITY = 'kernel.scene-velocity';
export const SCENE_VELOCITY_EXTRA_KEY = 'sceneVelocity';
export const SCENE_VELOCITY_DEPTH_EXTRA_KEY = 'sceneVelocityDepth';
export const SCENE_COVERAGE_EXTRA_KEY = 'sceneCoverage';
export const SCENE_SECONDARY_REACTIVITY_EXTRA_KEY = 'secondaryReactivity';
/** Matches `struct View` in `packages/shader/src/common.wgsl` (without optional light-function tail). */
export const SCENE_VELOCITY_VIEW_BYTES = 1408;

const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

export interface SceneVelocityDrawItem {
  readonly vertexBuf: BufferId;
  readonly vertexCount: number;
  readonly indexBuf: BufferId | undefined;
  readonly indexCount: number;
  readonly isUint32: boolean;
  readonly currModel: Float32Array;
  readonly prevModel: Float32Array;
  /** True when the object moved relative to the previous frame or has invalid motion history. */
  readonly writeVelocity: boolean;
  /** True when previous-frame vertex deformation/displacement is valid; false writes INVALID_MOTION. */
  readonly motionValid: boolean;
  readonly reactive: number;
  /** Instance count for indirect/culled draws (defaults to 1; 0 skips rendering while preserving stable indirect row). */
  readonly instanceCount?: number | undefined;
  /** Force drawIndexedIndirect for this draw (e.g. GPU-claimed LOD chains). */
  readonly useIndirect?: boolean | undefined;
}

export interface SceneVelocityKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setDraws(draws: readonly SceneVelocityDrawItem[], useIndirect?: boolean): void;
  setActive(active: boolean): boolean;
  isActive(): boolean;
  /** Controls whether output-res `standard-scene-coverage` is emitted at `renderScale < 1` (true for TAAU, false for TSR). */
  setEmitCoverage(emit: boolean): boolean;
  /** True when any draw carries per-draw `reactive > 0` and requires `rg32uint` responsive-bit output. */
  hasReactiveDraws(): boolean;
  resetHistory(): void;
  /** Returns the current frame's 1408-byte `View` UBO matching `packages/shader/src/common.wgsl`. */
  getVelocityViewBytes(): Uint8Array;
  /** True once at least one prior frame has seeded `temporalPreviousViewProj`. */
  isHistoryValid(): boolean;
  dispose(): void;
}

const VELOCITY_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 12,
    stepMode: 'vertex',
    attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
  },
];

const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

export function createSceneVelocityKernelFeature(
  assets: KernelAssetApi,
): Result<SceneVelocityKernelFeatureHandle, KernelError> {
  const velocityShaderRes = assets.registerShaderProgram({
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    fragmentEntryPoint: 'fs_scene_velocity',
    layoutFamilyId: 0,
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    colorTargets: [{ format: 'r32uint' }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.scene-velocity.writer',
  });
  if (!velocityShaderRes.ok) return velocityShaderRes;
  const velocityShader: ShaderProgramId = velocityShaderRes.value;

  const depthOnlyShaderRes = assets.registerShaderProgram({
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    fragmentEntryPoint: 'fs_scene_velocity',
    layoutFamilyId: 0,
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    colorTargets: [{ format: 'r32uint', writeMask: 0 }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.scene-velocity.depth-only',
  });
  if (!depthOnlyShaderRes.ok) {
    assets.destroyShaderProgram(velocityShader);
    return depthOnlyShaderRes;
  }
  const depthOnlyShader: ShaderProgramId = depthOnlyShaderRes.value;

  const velocityRg32ShaderRes = assets.registerShaderProgram({
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    fragmentEntryPoint: 'fs_scene_velocity',
    layoutFamilyId: 0,
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    colorTargets: [{ format: 'rg32uint' }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.scene-velocity.writer-rg32',
  });
  const velocityRg32Shader: ShaderProgramId | undefined = velocityRg32ShaderRes.ok
    ? velocityRg32ShaderRes.value
    : undefined;

  const depthOnlyRg32ShaderRes = assets.registerShaderProgram({
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    fragmentEntryPoint: 'fs_scene_velocity',
    layoutFamilyId: 0,
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    colorTargets: [{ format: 'rg32uint', writeMask: 0 }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.scene-velocity.depth-only-rg32',
  });
  const depthOnlyRg32Shader: ShaderProgramId | undefined = depthOnlyRg32ShaderRes.ok
    ? depthOnlyRg32ShaderRes.value
    : undefined;

  const coverageShaderRes = assets.registerShaderProgram({
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    fragmentEntryPoint: 'fs_temporal_depth',
    layoutFamilyId: 0,
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    colorTargets: [{ format: 'rgba16float' }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.scene-velocity.coverage',
  });
  const coverageShader: ShaderProgramId | undefined = coverageShaderRes.ok
    ? coverageShaderRes.value
    : undefined;

  let active = false;
  let emitCoverage = true;
  let reactiveDrawsActive = false;
  let draws: readonly SceneVelocityDrawItem[] = [];
  let useIndirectDraws = false;
  let indirectBuf: BufferId | undefined;
  let indirectCapDraws = 0;
  let covIndirectBuf: BufferId | undefined;
  let covIndirectCapDraws = 0;
  let velocityTexId: TextureId | undefined;
  let velocityTexW = 0;
  let velocityTexH = 0;
  let velocityTexFmt: TextureFormatCode = 0 as TextureFormatCode;
  const destroyVelocityTex = (): void => {
    if (velocityTexId !== undefined) {
      assets.destroyTexture(velocityTexId);
      velocityTexId = undefined;
      velocityTexW = 0;
      velocityTexH = 0;
      velocityTexFmt = 0 as TextureFormatCode;
    }
  };
  const ensureVelocityTex = (
    frame: KernelStandardPipelineFrame,
    useRg32: boolean,
  ): TextureOrTempId => {
    const ext = resolveRenderScaledExtent(frame.width, frame.height, frame.renderScale);
    const fmt: TextureFormatCode = useRg32 ? TEXTURE_FORMAT_RG32_UINT : TEXTURE_FORMAT_R32_UINT;
    if (
      velocityTexId !== undefined &&
      velocityTexW === ext.width &&
      velocityTexH === ext.height &&
      velocityTexFmt === fmt
    ) {
      return velocityTexId as TextureOrTempId;
    }
    destroyVelocityTex();
    const created = assets.createTexture({
      width: ext.width,
      height: ext.height,
      format: fmt,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC,
      label: 'scene-velocity',
    });
    if (!created.ok) return 0 as TextureOrTempId;
    velocityTexId = created.value;
    velocityTexW = ext.width;
    velocityTexH = ext.height;
    velocityTexFmt = fmt;
    return velocityTexId as TextureOrTempId;
  };
  let hasPrevVp = false;
  let frameHistoryValid = false;
  let lastRenderW = 0;
  let lastRenderH = 0;
  const prevUnjitteredVp = new Float32Array(IDENTITY_MAT4);
  const prevCamPos = new Float32Array(4);
  const invVpScratch = new Float32Array(16);

  // 1408-byte View UBO matching `packages/shader/src/common.wgsl`
  const viewUboF32 = new Float32Array(SCENE_VELOCITY_VIEW_BYTES / 4);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);

  // Per-draw uniform: 5 mat4 (80 floats) + 2 vec4 (8 floats) = 88 floats = 352 bytes
  const drawUboF32 = new Float32Array(88);
  const drawUboBytes = new Uint8Array(drawUboF32.buffer);

  interface PreparedVelDraw {
    readonly item: SceneVelocityDrawItem;
    readonly bg: BindingSetId;
  }

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: FEATURE_SCENE_VELOCITY,
    stage: 'before-opaque',
    install(
      builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
      targets: KernelPipelineTargets,
    ) {
      if (!active) return ok(undefined);
      // Skip redundant opaque re-rasterization when Deferred GBuffer already wrote velocity.
      if (targets.extras?.deferredGbufVelocity !== undefined) {
        return ok(undefined);
      }
      const scale = targets.sceneScale;
      const useRg32 =
        reactiveDrawsActive &&
        velocityRg32Shader !== undefined &&
        depthOnlyRg32Shader !== undefined;
      const extentDesc =
        targets.sceneExtent !== undefined
          ? { width: targets.sceneExtent.width, height: targets.sceneExtent.height }
          : scale !== undefined && scale !== 1
            ? { scale }
            : {};
      const velTexRes = builder.importTexture(
        'standard-scene-velocity',
        {
          format: useRg32 ? 'rg32uint' : 'r32uint',
          ...extentDesc,
        },
        (frame) => ensureVelocityTex(frame, useRg32),
      );
      if (!velTexRes.ok) return velTexRes;
      const velTex = velTexRes.value;
      targets.setExtra?.(SCENE_VELOCITY_EXTRA_KEY, velTex);

      let depthTarget = targets.sceneDepth;
      if (targets.extras?.msaaColor !== undefined) {
        const velDepthRes = builder.createTexture('standard-scene-velocity-depth', {
          format: 'depth32float',
          ...(scale !== undefined && scale !== 1 ? { scale } : {}),
        });
        if (!velDepthRes.ok) return velDepthRes;
        depthTarget = velDepthRes.value;
        targets.setExtra?.(SCENE_VELOCITY_DEPTH_EXTRA_KEY, velDepthRes.value);
      }
      const preparedStatic: PreparedVelDraw[] = [];
      const preparedDynamic: PreparedVelDraw[] = [];
      const preparedCoverage: PreparedVelDraw[] = [];
      const covIndirectIndexByDraw: number[] = [];

      const passRes = builder.addRasterPass('standard-depth-velocity', {
        when: () => active,
        colorAttachments: [
          {
            target: velTex,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 0],
          },
        ],
        ...(depthTarget !== undefined
          ? {
              depthAttachment: {
                target: depthTarget,
                loadOp: 'clear',
                storeOp: 'store',
                clearDepth: 0.0,
              },
            }
          : {}),
        prepare(frame, res) {
          preparedStatic.length = 0;
          preparedDynamic.length = 0;
          preparedCoverage.length = 0;
          covIndirectIndexByDraw.length = 0;
          if (frame.camera.skipTemporal === true) return;
          const { width: rw, height: rh } = resolveRenderScaledExtent(
            frame.width,
            frame.height,
            frame.renderScale,
          );
          if (rw !== lastRenderW || rh !== lastRenderH) {
            hasPrevVp = false;
            lastRenderW = rw;
            lastRenderH = rh;
          }
          const jitteredVp = frame.camera.viewProj;
          const unjitteredVp = frame.camera.unjitteredViewProj ?? jitteredVp;
          frameHistoryValid = hasPrevVp;
          if (!hasPrevVp) {
            prevUnjitteredVp.set(unjitteredVp, 0);
            prevCamPos[0] = frame.camera.position[0];
            prevCamPos[1] = frame.camera.position[1];
            prevCamPos[2] = frame.camera.position[2];
            prevCamPos[3] = 1;
          }
          kernelMat4Invert(jitteredVp, invVpScratch);

          const near = frame.camera.near ?? 0.1;
          const far = frame.camera.far ?? 1000;
          const isOrtho = (frame.camera.proj?.[15] ?? 0) > 0.5;

          // Populate 1408-byte View UBO (packages/shader/src/common.wgsl layout).
          viewUboF32.fill(0);
          viewUboF32.set(jitteredVp, 0); // worldViewProj @ byte 0
          viewUboF32[23] = rw; // viewportWidth @ float 23
          viewUboF32[24] = frame.camera.position[0]; // cameraPos @ floats 24..26
          viewUboF32[25] = frame.camera.position[1];
          viewUboF32[26] = frame.camera.position[2];
          viewUboF32[27] = rh; // viewportHeight @ float 27
          viewUboF32.set(invVpScratch, 44); // inverseViewProj @ byte 176 (float 44)
          viewUboF32.set(unjitteredVp, 196); // temporalCurrentViewProj @ byte 784 (float 196)
          viewUboF32.set(prevUnjitteredVp, 212); // temporalPreviousViewProj @ byte 848 (float 212)
          viewUboF32[228] = near; // temporalProjection @ byte 912 (float 228)
          viewUboF32[229] = far;
          viewUboF32[230] = isOrtho ? 1 : 0;
          viewUboF32[231] = 0;
          viewUboF32.set(prevCamPos, 232); // temporalPreviousCameraPos @ byte 928 (float 232)

          for (let i = 0; i < draws.length; i++) {
            const item = draws[i];
            if (item === undefined || (item.indexCount <= 0 && item.vertexCount <= 0)) continue;
            drawUboF32.set(jitteredVp, 0);
            drawUboF32.set(unjitteredVp, 16);
            drawUboF32.set(prevUnjitteredVp, 32);
            drawUboF32.set(item.currModel, 48);
            drawUboF32.set(item.prevModel, 64);
            drawUboF32[80] = item.reactive;
            drawUboF32[81] = item.motionValid ? 1 : 0;
            drawUboF32[82] = near;
            drawUboF32[83] = far;
            drawUboF32[84] = isOrtho ? 1 : 0;
            drawUboF32[85] = 0;
            drawUboF32[86] = 0;
            drawUboF32[87] = 0;
            const slice = res.writeUniform(drawUboBytes);
            const b = res.beginBindingSet();
            b.bindUniformSlice(0, slice.offset, slice.length);
            const entry: PreparedVelDraw = { item, bg: b.finish() };
            preparedCoverage.push(entry);
            if (item.writeVelocity || !item.motionValid || item.reactive > 0) {
              preparedDynamic.push(entry);
            } else {
              preparedStatic.push(entry);
            }
          }

          // Prepare indirect draw arguments when GPU-driven lane is requested.
          if (useIndirectDraws && preparedDynamic.length > 0) {
            const count = preparedDynamic.length;
            if (indirectBuf === undefined || indirectCapDraws < count) {
              if (indirectBuf !== undefined) assets.destroyBuffer(indirectBuf);
              const nextCap = Math.max(count, 16);
              const bufRes = assets.createBuffer({
                size: nextCap * 20,
                usage: 0x0100 | 0x0008, // INDIRECT | COPY_DST
                label: 'kernel.scene-velocity.indirect',
              });
              if (bufRes.ok) {
                indirectBuf = bufRes.value;
                indirectCapDraws = nextCap;
              }
            }
            if (indirectBuf !== undefined) {
              const args = new Uint32Array(count * 5);
              for (let i = 0; i < count; i++) {
                const entry = preparedDynamic[i];
                if (entry === undefined) continue;
                const it = entry.item;
                args[i * 5] = it.indexCount;
                args[i * 5 + 1] = it.instanceCount ?? 1;
                args[i * 5 + 2] = 0;
                args[i * 5 + 3] = 0;
                args[i * 5 + 4] = 0;
              }
              assets.writeBuffer(indirectBuf, 0, new Uint8Array(args.buffer));
            }
          }

          // Prepare indirect draw arguments for output-resolution coverage pass (TAAU + LOD chains).
          let covIndirectCount = 0;
          for (let i = 0; i < preparedCoverage.length; i++) {
            const entry = preparedCoverage[i];
            if (entry === undefined) {
              covIndirectIndexByDraw.push(-1);
              continue;
            }
            const it = entry.item;
            if (
              (useIndirectDraws || it.useIndirect === true) &&
              it.indexBuf !== undefined &&
              it.indexCount > 0
            ) {
              covIndirectIndexByDraw.push(covIndirectCount);
              covIndirectCount += 1;
            } else {
              covIndirectIndexByDraw.push(-1);
            }
          }
          if (covIndirectCount > 0) {
            if (covIndirectBuf === undefined || covIndirectCapDraws < covIndirectCount) {
              if (covIndirectBuf !== undefined) assets.destroyBuffer(covIndirectBuf);
              const nextCap = Math.max(covIndirectCount, 16);
              const bufRes = assets.createBuffer({
                size: nextCap * 20,
                usage: 0x0100 | 0x0008, // INDIRECT | COPY_DST
                label: 'kernel.scene-coverage.indirect',
              });
              if (bufRes.ok) {
                covIndirectBuf = bufRes.value;
                covIndirectCapDraws = nextCap;
              }
            }
            if (covIndirectBuf !== undefined) {
              const args = new Uint32Array(covIndirectCount * 5);
              let slot = 0;
              for (let i = 0; i < preparedCoverage.length; i++) {
                if ((covIndirectIndexByDraw[i] ?? -1) < 0) continue;
                const entry = preparedCoverage[i];
                if (entry === undefined) continue;
                const it = entry.item;
                args[slot * 5] = it.indexCount;
                args[slot * 5 + 1] = it.instanceCount ?? 1;
                args[slot * 5 + 2] = 0;
                args[slot * 5 + 3] = 0;
                args[slot * 5 + 4] = 0;
                slot += 1;
              }
              assets.writeBuffer(covIndirectBuf, 0, new Uint8Array(args.buffer));
            }
          }

          // Advance previous camera state for next frame.
          prevUnjitteredVp.set(unjitteredVp, 0);
          prevCamPos[0] = frame.camera.position[0];
          prevCamPos[1] = frame.camera.position[1];
          prevCamPos[2] = frame.camera.position[2];
          prevCamPos[3] = 1;
          hasPrevVp = true;
        },
        encode(pass, frame) {
          const { width: rw, height: rh } = resolveRenderScaledExtent(
            frame.width,
            frame.height,
            frame.renderScale,
          );
          pass.setViewport(0, 0, rw, rh, 0, 1);
          pass.setScissor(0, 0, rw, rh);
          const emit = (
            list: readonly PreparedVelDraw[],
            shader: ShaderProgramId,
            indirect: boolean,
          ) => {
            if (list.length === 0) return;
            pass.setShaderPipeline(shader, 0, 0, 0);
            for (let i = 0; i < list.length; i++) {
              const p = list[i];
              if (p === undefined) continue;
              const instCount = p.item.instanceCount ?? 1;
              if (!indirect && instCount <= 0) continue;
              pass.setBindGroup(0, p.bg);
              pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, p.item.vertexBuf);
              if (p.item.indexBuf !== undefined && p.item.indexCount > 0) {
                pass.setIndexBuffer(p.item.indexBuf, p.item.isUint32, 0, true);
                if (indirect && indirectBuf !== undefined) {
                  pass.drawIndexedIndirect(indirectBuf, i * 20);
                } else {
                  pass.drawIndexed(p.item.indexCount, instCount, 0, 0, 0);
                }
              } else {
                pass.draw(p.item.vertexCount, instCount, 0, 0);
              }
            }
          };
          emit(preparedStatic, useRg32 ? depthOnlyRg32Shader : depthOnlyShader, false);
          emit(preparedDynamic, useRg32 ? velocityRg32Shader : velocityShader, useIndirectDraws);
        },
      });
      if (!passRes.ok) return passRes;

      if (emitCoverage && scale !== undefined && scale < 0.999 && coverageShader !== undefined) {
        const covTexRes = builder.createTexture('standard-scene-coverage', {
          format: 'rgba16float',
        });
        if (!covTexRes.ok) return covTexRes;
        const covDepthRes = builder.createTexture('standard-scene-coverage-depth', {
          format: 'depth32float',
        });
        if (!covDepthRes.ok) return covDepthRes;
        targets.setExtra?.(SCENE_COVERAGE_EXTRA_KEY, covTexRes.value);
        const covPass = builder.addRasterPass('standard-scene-coverage', {
          when: () => active,
          colorAttachments: [
            {
              target: covTexRes.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, -1, 3],
            },
          ],
          depthAttachment: {
            target: covDepthRes.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearDepth: 0.0,
          },
          encode(pass, frame) {
            pass.setViewport(0, 0, frame.width, frame.height, 0, 1);
            pass.setScissor(0, 0, frame.width, frame.height);
            pass.setShaderPipeline(coverageShader, 0, 0, 0);
            for (let i = 0; i < preparedCoverage.length; i++) {
              const p = preparedCoverage[i];
              if (p === undefined) continue;
              const covSlot = covIndirectIndexByDraw[i] ?? -1;
              const instCount = p.item.instanceCount ?? 1;
              if (covSlot < 0 && instCount <= 0) continue;
              pass.setBindGroup(0, p.bg);
              pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, p.item.vertexBuf);
              if (p.item.indexBuf !== undefined && p.item.indexCount > 0) {
                pass.setIndexBuffer(p.item.indexBuf, p.item.isUint32, 0, true);
                if (covSlot >= 0 && covIndirectBuf !== undefined) {
                  pass.drawIndexedIndirect(covIndirectBuf, covSlot * 20);
                } else {
                  pass.drawIndexed(p.item.indexCount, instCount, 0, 0, 0);
                }
              } else {
                pass.draw(p.item.vertexCount, instCount, 0, 0);
              }
            }
          },
        });
        if (!covPass.ok) return covPass;
      }

      return ok(undefined);
    },
  };

  return ok({
    feature,
    setDraws(nextDraws: readonly SceneVelocityDrawItem[], useIndirect = false): void {
      draws = nextDraws;
      useIndirectDraws = useIndirect;
      reactiveDrawsActive = nextDraws.some((d) => d.reactive > 0);
    },
    setActive(next: boolean): boolean {
      const changed = active !== next;
      active = next;
      if (!next) {
        hasPrevVp = false;
      }
      return changed;
    },
    isActive(): boolean {
      return active;
    },
    setEmitCoverage(emit: boolean): boolean {
      if (emitCoverage === emit) return false;
      emitCoverage = emit;
      return true;
    },
    hasReactiveDraws(): boolean {
      return reactiveDrawsActive;
    },
    resetHistory(): void {
      hasPrevVp = false;
    },
    getVelocityViewBytes(): Uint8Array {
      return viewUboBytes;
    },
    isHistoryValid(): boolean {
      return frameHistoryValid;
    },
    dispose(): void {
      destroyVelocityTex();
      if (indirectBuf !== undefined) {
        assets.destroyBuffer(indirectBuf);
        indirectBuf = undefined;
      }
      if (covIndirectBuf !== undefined) {
        assets.destroyBuffer(covIndirectBuf);
        covIndirectBuf = undefined;
      }
      assets.destroyShaderProgram(velocityShader);
      assets.destroyShaderProgram(depthOnlyShader);
      if (velocityRg32Shader !== undefined) assets.destroyShaderProgram(velocityRg32Shader);
      if (depthOnlyRg32Shader !== undefined) assets.destroyShaderProgram(depthOnlyRg32Shader);
      if (coverageShader !== undefined) assets.destroyShaderProgram(coverageShader);
    },
  });
}
