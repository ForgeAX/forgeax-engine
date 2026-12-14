// Stream D4 unit tests covering:
//   1. 100% GPU raster progressive PMREM (CubeUV 3*max(cubeSize,112) x 4*cubeSize,
//      PMREM_FACES_PER_STEP = 2, ping-pong previousLevels, zero CPU readback, HDR tonemap: 'none')
//   2. EcsEnvSync canonical CubeUV width (336 at baseSize=64) & GPU immediate PMREM runner
//   3. Planar Reflection current-frame light/shadow ordering BEFORE capture, mrtGBuffer NOT forced
//      in Forward mode, inline Group 2 slots 26..27 binding & 112B PlanarReflectionUniform
//   4. KernelRenderHost capability forwarding (AutoExposure, DoF, SMAA, VFX, BakedField,
//      Atmosphere, Water) & TSR/DRS orchestration (setEmitCoverage, setEmitHalfOutput)

import { World } from '@forgeax/engine-ecs';
import {
  type BindingSetId,
  type BufferId,
  type FrameRecorder,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelRenderFeature,
  type KernelStandardCompositeFrameInput,
  type KernelStandardPipelineFrame,
  type KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Perspective,
  ok,
  type PlanarReflectionKernelFeatureOptions,
  type PlanarReflectionRuntimeParams,
  type RenderKernelExecutionTarget,
  type SamplerId,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { IBL_PREFILTER_PMREM_WGSL } from '@forgeax/engine-shader';
import type { AssetHandle, EquirectAsset } from '@forgeax/engine-types';
import { KernelWaterSystems } from '@forgeax/engine-water/render';
import { describe, expect, it, vi } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { CUBE_CAMERA_UPDATE_ONCE, CubeCamera } from '../../components/cube-camera';
import { DirectionalLight } from '../../components/directional-light';
import { DynamicResolution } from '../../components/dynamic-resolution';
import { MotionBlur } from '../../components/motion-blur';
import { PlanarReflection } from '../../components/planar-reflection';
import { Skylight } from '../../components/skylight';
import {
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../../gpu-texture-usage';
import {
  createKernelPmremJobState,
  KernelPmremPrefilterRunner,
  PMREM_FACES_PER_STEP,
  pmremExtent,
  pmremLevelCount,
} from '../../ibl/pmrem';
import { ReflectionPmremArray } from '../../reflection/pmrem-array';
import { EcsEnvSync } from '../ecs-env-sync';
import {
  EcsReflectionSync,
  PLANAR_REFLECTION_UNIFORM_BYTES,
  packPlanarReflectionUniform,
  type ReflectionCaptureFrameContext,
  type ReflectionHostAdapter,
} from '../ecs-reflection-sync';
import { KernelRenderHost } from '../kernel-render-host';

interface RecordedTextureDesc {
  readonly id: TextureId;
  readonly width: number;
  readonly height: number;
  readonly arrayLayerCount?: number | undefined;
  readonly mipLevelCount?: number | undefined;
  readonly format: number;
  readonly usage: number;
  readonly textureBindingViewDimension?: string | undefined;
  readonly label?: string | undefined;
}

interface RecordedCopyTexture {
  readonly src: TextureId;
  readonly dst: TextureId;
  readonly width: number;
  readonly height: number;
  readonly depthOrArrayLayers: number;
  readonly srcMip: number;
  readonly srcLayer: number;
  readonly dstMip: number;
  readonly dstLayer: number;
}

interface RecordedShaderProgram {
  readonly id: ShaderProgramId;
  readonly code: string;
  readonly vertexEntryPoint?: string | undefined;
  readonly fragmentEntryPoint?: string | undefined;
  readonly computeEntryPoint?: string | undefined;
  readonly label?: string | undefined;
}

function createRecordingKernelAndAssets(caps?: {
  readonly backendKind?: string | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly supportsMsaaDepth?: boolean | undefined;
  readonly supportsHdrColorTargets?: boolean | undefined;
  readonly rg16floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly rgba32floatRenderable?: boolean | undefined;
  readonly storageBuffersPerShaderStage?: number | undefined;
  readonly withPlanarBinding?: boolean | undefined;
}) {
  let nextId = 100;
  const textures: RecordedTextureDesc[] = [];
  const destroyedTextures: TextureId[] = [];
  const shaders: RecordedShaderProgram[] = [];
  const buffers: { readonly id: BufferId; readonly size: number }[] = [];
  const bufferWrites: { readonly id: BufferId; readonly bytes: Uint8Array }[] = [];
  const copies: RecordedCopyTexture[] = [];
  const renderPassTargets: { readonly texture: TextureId; readonly arrayLayer: number }[] = [];
  const drawCounts: number[] = [];
  const boundGroup1Tex2: TextureId[] = [];
  const planarBindings: { readonly texId: TextureId | 0; readonly bufId: BufferId | 0 }[] = [];
  let submittedFrames = 0;

  const setScenePlanarReflection = vi.fn((texId: TextureId | 0, bufId: BufferId | 0) => {
    planarBindings.push({ texId, bufId });
  });

  const assets = {
    registerShaderProgram: vi.fn((desc: Omit<RecordedShaderProgram, 'id'>) => {
      const id = nextId++ as ShaderProgramId;
      shaders.push({ id, ...desc });
      return ok(id);
    }),
    registerComputeProgram: vi.fn((desc: Omit<RecordedShaderProgram, 'id'>) => {
      const id = nextId++ as ShaderProgramId;
      shaders.push({ id, ...desc });
      return ok(id);
    }),
    destroyShaderProgram: vi.fn(() => ok(undefined)),
    createSampler: vi.fn(() => ok(nextId++ as SamplerId)),
    destroySampler: vi.fn(() => ok(undefined)),
    createBuffer: vi.fn((desc: { readonly size: number }) => {
      const id = nextId++ as BufferId;
      buffers.push({ id, size: desc.size });
      return ok(id);
    }),
    writeBuffer: vi.fn((id: BufferId, _offset: number, data: ArrayBufferView) => {
      bufferWrites.push({
        id,
        bytes: new Uint8Array(
          data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
        ),
      });
      return ok(undefined);
    }),
    destroyBuffer: vi.fn(() => ok(undefined)),
    createTexture: vi.fn((desc: Omit<RecordedTextureDesc, 'id'>) => {
      const id = nextId++ as TextureId;
      textures.push({ id, ...desc });
      return ok(id);
    }),
    writeTexture: vi.fn(() => ok(undefined)),
    destroyTexture: vi.fn((id: TextureId) => {
      destroyedTextures.push(id);
      return ok(undefined);
    }),
    ...(caps?.withPlanarBinding === false ? {} : { setScenePlanarReflection }),
  } as unknown as KernelAssetApi & KernelOwnedAssetApi;

  const makeRecorder = (): FrameRecorder => {
    let nextSetId = 1;
    let uniformOff = 0;
    const rec = {
      writeUniform(data: Float32Array) {
        const offset = uniformOff;
        uniformOff += data.byteLength;
        return { offset, length: data.byteLength };
      },
      beginBindingSet() {
        const b = {
          bindUniformSlice() {
            return b;
          },
          bindTexture(slot: number, texId: TextureId) {
            if (slot === 2) boundGroup1Tex2.push(texId);
            return b;
          },
          bindTextureView() {
            return b;
          },
          bindSampler() {
            return b;
          },
          finish() {
            return nextSetId++ as BindingSetId;
          },
        };
        return b;
      },
      beginRenderPass(desc: {
        readonly colorAttachments: readonly {
          readonly texture: TextureId;
          readonly arrayLayer?: number | undefined;
        }[];
      }) {
        const att = desc.colorAttachments[0];
        if (att !== undefined) {
          renderPassTargets.push({
            texture: att.texture,
            arrayLayer: att.arrayLayer ?? 0,
          });
        }
      },
      setShaderPipeline() {},
      rhiSetBindGroup() {},
      setViewport() {},
      setScissor() {},
      rhiDraw(vertexCount: number) {
        drawCounts.push(vertexCount);
      },
      endRenderPass() {},
      copyTexture(
        src: TextureId,
        dst: TextureId,
        width: number,
        height: number,
        depthOrArrayLayers = 1,
        srcMip = 0,
        srcLayer = 0,
        dstMip = 0,
        dstLayer = 0,
      ) {
        copies.push({
          src,
          dst,
          width,
          height,
          depthOrArrayLayers,
          srcMip,
          srcLayer,
          dstMip,
          dstLayer,
        });
      },
    };
    return rec as unknown as FrameRecorder;
  };

  const supportsCompute = caps?.supportsCompute ?? true;
  const supportsStorageTexture = caps?.supportsStorageTexture ?? supportsCompute;
  const supportsMsaaDepth = caps?.supportsMsaaDepth ?? supportsCompute;
  const rgba16floatRenderable = caps?.rgba16floatRenderable ?? true;
  const rg16floatRenderable = caps?.rg16floatRenderable ?? rgba16floatRenderable;
  const rgba32floatRenderable = caps?.rgba32floatRenderable ?? supportsCompute;
  const storageBuffers = caps?.storageBuffersPerShaderStage ?? (supportsCompute ? 8 : 0);

  const kernel = {
    assets,
    backendKind: caps?.backendKind ?? (supportsCompute ? 'wgpu-webgpu' : 'wgpu-webgl2'),
    supportsCompute: () => supportsCompute,
    supportsHdrColorTargets: () => caps?.supportsHdrColorTargets ?? rgba16floatRenderable,
    supportsDepth32FloatStencil8: () => supportsCompute,
    supportsRg11b10ufloatRenderable: () => rgba16floatRenderable,
    supportsIndirectFirstInstance: () => false,
    supportsSceneAccel: () => false,
    rg16floatRenderable: () => rg16floatRenderable,
    rgba16floatRenderable: () => rgba16floatRenderable,
    rgba32floatRenderable: () => rgba32floatRenderable,
    deviceLimits: () => ({
      maxStorageBuffersPerShaderStage: storageBuffers,
      maxStorageTexturesPerShaderStage: supportsStorageTexture ? 4 : 0,
      maxColorAttachments: supportsCompute ? 8 : 4,
    }),
    ...(caps?.withPlanarBinding === false ? {} : { setScenePlanarReflection }),
    beginFrame: vi.fn(() => ok(makeRecorder())),
    submitFrame: vi.fn(() => {
      submittedFrames += 1;
      return ok({ frameId: submittedFrames, status: 'submitted' });
    }),
  } as unknown as RenderKernelExecutionTarget & { readonly assets: KernelAssetApi };

  return {
    kernel,
    assets,
    textures,
    destroyedTextures,
    shaders,
    buffers,
    bufferWrites,
    copies,
    renderPassTargets,
    drawCounts,
    boundGroup1Tex2,
    planarBindings,
    setScenePlanarReflection,
    getSubmittedFrames: () => submittedFrames,
    isMsaaDepthSupported: () => supportsMsaaDepth,
  };
}

function makeFrameCtx(
  frameNumber: number,
  extra?: Partial<ReflectionCaptureFrameContext>,
): ReflectionCaptureFrameContext {
  const camPos: readonly [number, number, number] = [0, 2, 5];
  const proj = kernelMat4Perspective(Math.PI / 3, 1, 0.1, 100, new Float32Array(16));
  const view = kernelMat4LookAt(camPos, [0, 0, 0], [0, 1, 0], new Float32Array(16));
  return {
    width: 128,
    height: 128,
    camera: {
      viewProj: new Float32Array(16),
      view,
      proj,
      position: camPos,
      clearColor: [0, 0, 0, 1],
    },
    lights: [],
    envBinding: {},
    frameNumber,
    ...extra,
  };
}

function createHostTestHarness(opts?: {
  readonly backendKind?: string | undefined;
  readonly autoSyncEcsFeatures?: boolean | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly supportsStorageTexture?: boolean | undefined;
  readonly supportsHdrColorTargets?: boolean | undefined;
  readonly rg16floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly rgba32floatRenderable?: boolean | undefined;
  readonly storageBuffersPerShaderStage?: number | undefined;
  readonly withPlanarBinding?: boolean | undefined;
}) {
  const rec = createRecordingKernelAndAssets(opts);
  const events: string[] = [];
  const registeredFeatures = new Map<string, KernelRenderFeature<KernelStandardPipelineFrame>>();
  const featureEnabled = new Map<string, boolean>();
  const compositeCalls: KernelStandardCompositeFrameInput[] = [];
  const renderSceneCalls: Record<string, unknown>[] = [];
  let frameCounter = 0;

  const renderer = {
    kernel: rec.kernel,
    hdrFormat: opts?.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float',
    outputFormat: 'rgba8unorm',
    supportsScene4Bgl: opts?.supportsCompute ?? true,
    supportsCompute: opts?.supportsCompute ?? true,
    supportsForwardExtras: opts?.supportsCompute ?? true,
    supportsExtendedLighting: opts?.supportsCompute ?? true,
    createSceneSource: () =>
      ok({
        namespace: 'ecs',
        hasMesh: () => false,
        ensureMesh: () => ok(1),
        removeMesh: () => {},
        hasMaterial: () => false,
        ensureMaterial: () => ok(1),
        removeMaterial: () => {},
        hasTexture: () => false,
        ensureTexture: () => ok(1),
        removeTexture: () => {},
        syncIncremental: () => ok({ upserted: 0, removed: 0, dirtyTransforms: 0, skipped: false }),
        dispose: () => {},
      }),
    registerFeature: vi.fn((f: KernelRenderFeature<KernelStandardPipelineFrame>) => {
      registeredFeatures.set(f.name, f);
      featureEnabled.set(f.name, f.enabled !== false);
      return ok(undefined);
    }),
    unregisterFeature: vi.fn((name: string) => {
      featureEnabled.delete(name);
      return registeredFeatures.delete(name);
    }),
    setFeatureEnabled: vi.fn((name: string, enabled: boolean) => {
      if (!registeredFeatures.has(name)) return false;
      featureEnabled.set(name, enabled);
      return true;
    }),
    listFeatures: vi.fn(() =>
      Array.from(registeredFeatures.entries()).map(([name]) => ({
        name,
        enabled: featureEnabled.get(name) ?? false,
      })),
    ),
    prepareShadowAtlas: vi.fn(() => {
      events.push('prepareShadowAtlas');
      return undefined;
    }),
    renderCompositeFrame: vi.fn((input: KernelStandardCompositeFrameInput) => {
      events.push(input.outputTextureId !== undefined ? 'renderCaptureView' : 'renderMainScene');
      compositeCalls.push(input);
      frameCounter += 1;
      return ok({ frameId: frameCounter, status: 'submitted' });
    }),
    renderScene: vi.fn((input: Record<string, unknown>) => {
      events.push('renderScene');
      renderSceneCalls.push(input);
      frameCounter += 1;
      return ok({ frameId: frameCounter, status: 'submitted' });
    }),
    getExecutedPassNames: vi.fn(() => []),
    setTrimHook: vi.fn(),
    invalidateFeatureGraph: vi.fn(),
    registerExternalTexture: vi.fn(),
    unregisterExternalTexture: vi.fn(() => true),
    resetVisibleSurfaceHzb: vi.fn(),
    setMotionBlurVelocityViewProvider: vi.fn(),
    dispose: vi.fn(),
  } as unknown as KernelStandardSceneRenderer;

  let water: KernelWaterSystems | undefined;
  const hostRes = KernelRenderHost.fromRenderer(renderer, {
    hdrFormat: opts?.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float',
    outputFormat: 'rgba8unorm',
    autoSyncEcsFeatures: opts?.autoSyncEcsFeatures ?? false,
    water: (services) => {
      water = new KernelWaterSystems(services);
      return water;
    },
  });
  if (!hostRes.ok) throw new Error(`Host creation failed: ${hostRes.error.message}`);

  return {
    host: hostRes.value,
    water: () => water as KernelWaterSystems,
    renderer,
    rec,
    events,
    registeredFeatures,
    featureEnabled,
    compositeCalls,
    renderSceneCalls,
  };
}

describe('GPU Raster Progressive PMREM (KernelPmremPrefilterRunner + EcsReflectionSync + EcsEnvSync)', () => {
  it('runs 2-face progressive GGX prefilter with ping-pong previousLevels, rejects feedback loops, and populates ReflectionPmremArray', () => {
    expect(PMREM_FACES_PER_STEP).toBe(2);
    expect(pmremExtent(64)).toEqual({ width: 336, height: 256 });
    expect(pmremExtent(128)).toEqual({ width: 384, height: 512 });

    const { kernel, assets, shaders, copies, drawCounts, boundGroup1Tex2, renderPassTargets } =
      createRecordingKernelAndAssets();
    const runner = new KernelPmremPrefilterRunner(kernel, assets, 'rgba16float');
    expect(runner.ready).toBe(true);
    expect(shaders).toHaveLength(1);
    expect(shaders[0]?.code).toBe(IBL_PREFILTER_PMREM_WGSL);
    expect(shaders[0]?.vertexEntryPoint).toBe('cubemap_vs');
    expect(shaders[0]?.fragmentEntryPoint).toBe('prefilterEnv_fs');

    const arr = new ReflectionPmremArray(assets, { cubeSize: 64, capacity: 16 });
    const slot = arr.acquireSlot('probe:0');
    expect(slot).toBeDefined();
    if (slot === undefined) return;

    const rawCubeId = 9001 as TextureId;
    const atlasTexId = 9002 as TextureId;

    // Feedback loop guard: targetTextureId === previousLevelsTextureId MUST fail immediately.
    const feedback = runner.stepJob(
      {
        rawCubeTextureId: rawCubeId,
        targetTextureId: atlasTexId,
        previousLevelsTextureId: atlasTexId,
        cubeSize: 64,
        sourceIsCameraCube: true,
      },
      createKernelPmremJobState(64),
    );
    expect(feedback).toEqual({ status: 'failed', reason: 'feedback-loop' });
    expect(renderPassTargets).toHaveLength(0);

    // Progressive stepping: PMREM_FACES_PER_STEP = 2 faces per step until all levels complete.
    const state = createKernelPmremJobState(64);
    const expectedSteps = Math.ceil((pmremLevelCount(64) * 6) / PMREM_FACES_PER_STEP);
    let steps = 0;
    let lastResult = runner.stepJob(
      {
        rawCubeTextureId: rawCubeId,
        targetTextureId: atlasTexId,
        previousLevelsTextureId: slot.previousLevelsTextureId,
        cubeSize: 64,
        sourceIsCameraCube: true,
        copyToArraySlot: { arrayTextureId: slot.arrayTextureId, arrayLayer: slot.layer },
      },
      state,
    );
    steps += 1;
    expect(lastResult.status).toBe('in-progress');
    if (lastResult.status === 'in-progress') {
      expect(lastResult.facesRendered).toBe(2);
    }

    while (lastResult.status === 'in-progress') {
      lastResult = runner.stepJob(
        {
          rawCubeTextureId: rawCubeId,
          targetTextureId: atlasTexId,
          previousLevelsTextureId: slot.previousLevelsTextureId,
          cubeSize: 64,
          sourceIsCameraCube: true,
          copyToArraySlot: { arrayTextureId: slot.arrayTextureId, arrayLayer: slot.layer },
        },
        state,
      );
      steps += 1;
    }

    expect(steps).toBe(expectedSteps);
    expect(lastResult).toMatchObject({
      status: 'complete',
      atlasTextureId: atlasTexId,
      width: 336,
      height: 256,
    });
    expect(drawCounts).toHaveLength(state.totalFaces);
    // Every pass binds previousLevelsTextureId (never targetTextureId) at binding 2.
    expect(boundGroup1Tex2.every((id) => id === slot.previousLevelsTextureId)).toBe(true);
    // Every tile is copied into previousLevels, plus final full-atlas copy into ReflectionPmremArray slot 0.
    const finalCopy = copies[copies.length - 1];
    expect(finalCopy).toMatchObject({
      src: atlasTexId,
      dst: slot.arrayTextureId,
      width: 336,
      height: 256,
      dstLayer: slot.layer,
    });

    // Immediate cold-start run completes all faces in one single submission.
    const beforeDraws = drawCounts.length;
    const imm = runner.runImmediate({
      rawCubeTextureId: rawCubeId,
      targetTextureId: atlasTexId,
      previousLevelsTextureId: slot.previousLevelsTextureId,
      cubeSize: 64,
      sourceIsCameraCube: false,
    });
    expect(imm).toMatchObject({
      status: 'complete',
      width: 336,
      height: 256,
      facesRendered: state.totalFaces,
    });
    expect(drawCounts.length - beforeDraws).toBe(state.totalFaces);

    arr.dispose();
    runner.dispose();
  });

  it('captures CubeCamera directly into 6-layer rgba16float cubemap with tonemap none, zero CPU readback, and progressive GPU PMREM', () => {
    const world = new World();
    const rec = createRecordingKernelAndAssets();
    const captureCalls: Parameters<ReflectionHostAdapter['renderCaptureView']>[0][] = [];
    const readbackSpy = vi.fn();

    const host: ReflectionHostAdapter = {
      hdrFormat: 'rgba16float',
      kernel: rec.kernel,
      enablePlanarReflection: () => ok({} as never),
      setFeatureEnabled: () => true,
      renderCaptureView(input) {
        captureCalls.push(input);
        return ok({ frameId: captureCalls.length });
      },
      readbackTicket: readbackSpy,
    };

    const sync = new EcsReflectionSync();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 0] } },
        {
          component: CubeCamera,
          data: {
            faceBudget: 6,
            updateIntent: CUBE_CAMERA_UPDATE_ONCE,
          },
        },
      )
      .unwrap();

    // Frame 1 captures all 6 cubemap faces directly into the persistent rgba16float 6-layer cubemap
    // and advances the first PMREM_FACES_PER_STEP = 2 faces on the GPU.
    sync.sync(world, rec.assets, host, makeFrameCtx(1));
    expect(captureCalls).toHaveLength(6);
    expect(readbackSpy).not.toHaveBeenCalled();

    // Verify 6-layer rgba16float cubemap allocation (RENDER_ATTACHMENT | TEXTURE_BINDING | COPY_SRC).
    const rawCubeDesc = rec.textures.find((t) => t.arrayLayerCount === 6);
    expect(rawCubeDesc).toBeDefined();
    expect(rawCubeDesc).toMatchObject({
      width: 64,
      height: 64,
      arrayLayerCount: 6,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
      textureBindingViewDimension: 'cube',
    });
    const requiredFlags =
      GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
      GPU_TEXTURE_USAGE_TEXTURE_BINDING |
      GPU_TEXTURE_USAGE_COPY_SRC;
    expect(((rawCubeDesc?.usage ?? 0) & requiredFlags) === requiredFlags).toBe(true);

    // Verify every face capture uses HDR tonemap: 'none', rgba16float, explicit face layer, and ZERO readbackTicketId.
    captureCalls.forEach((call, idx) => {
      expect(call.camera.tonemap).toBe('none');
      expect(call.outputTextureId).toBe(rawCubeDesc?.id);
      expect(call.outputTextureFormats).toEqual(['rgba16float']);
      expect(call.outputColorLayer).toBe(idx);
      expect(call.readbackTicketId).toBeUndefined();
    });

    // Verify CubeUV PMREM atlas texture dimensions = 3 * max(64, 112) x 4 * 64 = 336 x 256.
    const pmremAtlasDesc = rec.textures.find((t) => t.width === 336 && t.height === 256);
    expect(pmremAtlasDesc).toBeDefined();
    expect(pmremAtlasDesc?.format).toBe(TEXTURE_FORMAT_RGBA16_FLOAT);

    // Step progressive GPU PMREM until complete (7 levels * 6 faces / 2 faces per step = 21 frames);
    // verify zero additional scene captures and zero readbacks.
    const expectedSteps = Math.ceil((pmremLevelCount(64) * 6) / PMREM_FACES_PER_STEP);
    let completedOnFrame = -1;
    for (let f = 2; f <= expectedSteps + 2; f++) {
      sync.sync(world, rec.assets, host, makeFrameCtx(f));
      if (sync.getStatus().cubeCaptures[0]?.completedGeneration === 1) {
        completedOnFrame = f;
        break;
      }
    }
    expect(completedOnFrame).toBe(expectedSteps);
    const status = sync.getStatus();
    expect(status.cubeCaptures[0]).toMatchObject({
      faceSize: 64,
      completedGeneration: 1,
      pmremAtlasWidth: 336,
      pmremAtlasHeight: 256,
    });
    expect(status.cubeCaptures[0]?.textureId).toBe(pmremAtlasDesc?.id);
    expect(captureCalls).toHaveLength(6);
    expect(readbackSpy).not.toHaveBeenCalled();

    // Also verify immediatePmrem completes in 1 step on cold start.
    const immSync = new EcsReflectionSync();
    immSync.sync(world, rec.assets, host, makeFrameCtx(1, { immediatePmrem: true }));
    expect(immSync.getStatus().cubeCaptures[0]?.completedGeneration).toBe(1);
    expect(readbackSpy).not.toHaveBeenCalled();

    sync.dispose(rec.assets);
    immSync.dispose(rec.assets);
  });

  it('uses canonical 3 * max(baseSize, 112) CubeUV width in EcsEnvSync and GPU immediate PMREM when rgba16floatRenderable', () => {
    const equirect: EquirectAsset = {
      kind: 'equirect',
      format: 'rgba32float',
      colorSpace: 'linear',
      width: 4,
      height: 2,
      data: new Uint8Array(new Float32Array(4 * 2 * 4).fill(0.5).buffer),
    };
    const makeWorldWithEquirect = () => {
      const world = new World();
      const assetsReg = {
        validate: () => ok(undefined),
        retain: () => ok(undefined),
        release: () => ok(undefined),
        revision: () => ok(1),
        snapshot: () =>
          ok({
            read: () => ok(equirect),
            dispose: () => {},
          }),
      };
      Object.defineProperty(world, 'assets', { value: assetsReg, configurable: true });
      world
        .spawn({
          component: Skylight,
          data: {
            equirect: 1 as unknown as AssetHandle<'equirect'>,
            intensity: 1,
          },
        })
        .unwrap();
      return world;
    };

    // 1. Offline CPU fallback (!rgba16floatRenderable): CubeUV 2D atlas must be 336 x 256 (NOT 384).
    const cpuRec = createRecordingKernelAndAssets({ rgba16floatRenderable: false });
    const cpuEnvSync = new EcsEnvSync();
    const cpuBinding = cpuEnvSync.sync(makeWorldWithEquirect(), cpuRec.assets, {
      kernel: cpuRec.kernel,
      rgba16floatRenderable: false,
      installKernelFeature: () => ok(undefined),
      setFeatureEnabled: () => true,
    });
    expect(cpuBinding.envPrefilter2dTextureId).toBeDefined();
    const cpuAtlas = cpuRec.textures.find((t) => t.id === cpuBinding.envPrefilter2dTextureId);
    expect(cpuAtlas).toMatchObject({ width: 336, height: 256 });
    expect(cpuRec.getSubmittedFrames()).toBe(0);
    cpuEnvSync.dispose(cpuRec.assets);

    // 2. GPU raster immediate PMREM path (rgba16floatRenderable: true): runs IBL_PREFILTER_PMREM_WGSL on GPU!
    const gpuRec = createRecordingKernelAndAssets({ rgba16floatRenderable: true });
    const gpuEnvSync = new EcsEnvSync();
    const gpuBinding = gpuEnvSync.sync(makeWorldWithEquirect(), gpuRec.assets, {
      kernel: gpuRec.kernel,
      rgba16floatRenderable: true,
      installKernelFeature: () => ok(undefined),
      setFeatureEnabled: () => true,
    });
    expect(gpuBinding.envPrefilter2dTextureId).toBeDefined();
    const gpuAtlas = gpuRec.textures.find((t) => t.id === gpuBinding.envPrefilter2dTextureId);
    expect(gpuAtlas).toMatchObject({
      width: 336,
      height: 256,
      format: TEXTURE_FORMAT_RGBA16_FLOAT,
    });
    expect(gpuRec.shaders.some((s) => s.code === IBL_PREFILTER_PMREM_WGSL)).toBe(true);
    expect(gpuRec.getSubmittedFrames()).toBe(1);
    // Ping-pong previousLevels texture is distinct from the target atlas texture.
    expect(gpuRec.boundGroup1Tex2.length).toBeGreaterThan(0);
    expect(gpuRec.boundGroup1Tex2.every((id) => id !== gpuBinding.envPrefilter2dTextureId)).toBe(
      true,
    );
    gpuEnvSync.dispose(gpuRec.assets);
  });
});

describe('Planar Reflection Current-Frame Shadow Ordering, Inline Binding & Forward Mode', () => {
  it('packs PlanarReflectionUniform into exact 112 bytes (28 floats) and zeroes cleanly when unbound', () => {
    expect(PLANAR_REFLECTION_UNIFORM_BYTES).toBe(112);
    const vp = new Float32Array(16);
    for (let i = 0; i < 16; i++) vp[i] = i + 1;
    const packed = packPlanarReflectionUniform({
      textureId: 55 as TextureId,
      uniformBufferId: 77 as BufferId,
      viewProjection: vp,
      plane: [0, 1, 0, -2],
      capture: [0.05, 1.25, 0.6, 5],
      receiverFade: [10, 40, 0.2, 0.8],
    });
    expect(packed.byteLength).toBe(112);
    expect(Array.from(packed.slice(0, 16))).toEqual(Array.from(vp));
    expect(Array.from(packed.slice(16, 20))).toEqual([0, 1, 0, -2]);
    expect(Array.from(packed.slice(20, 24))).toEqual([
      Math.fround(0.05),
      1.25,
      Math.fround(0.6),
      5,
    ]);
    expect(Array.from(packed.slice(24, 28))).toEqual([10, 40, Math.fround(0.2), Math.fround(0.8)]);

    const cleared = packPlanarReflectionUniform(undefined, packed);
    expect(cleared.every((v) => v === 0)).toBe(true);
  });

  it('clears inline planar binding before capture, forwards shadowCastersRevision, writes 112B uniform, and binds after capture', () => {
    const world = new World();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 2, 5] } },
        { component: Camera, data: perspective({ fov: Math.PI / 3, near: 0.1, far: 100 }) },
        {
          component: PlanarReflection,
          data: {
            resolutionScale: 0.5,
            clipBias: 0.01,
            updateIntervalFrames: 1,
          },
        },
      )
      .unwrap();

    const rec = createRecordingKernelAndAssets();
    const order: string[] = [];
    const receivedShadowRevs: (number | undefined)[] = [];
    let planarOptionsSeen: PlanarReflectionKernelFeatureOptions | undefined;
    let lastPlanarParams: PlanarReflectionRuntimeParams | undefined;

    const host: ReflectionHostAdapter = {
      hdrFormat: 'rgba16float',
      kernel: rec.kernel,
      inlinePlanarReflection: true,
      setScenePlanarReflection(texId, bufId) {
        order.push(`bind:${texId}:${bufId}`);
        rec.setScenePlanarReflection(texId, bufId);
      },
      enablePlanarReflection(opts) {
        planarOptionsSeen = opts;
        return ok({
          feature: {
            name: 'kernel.planar-reflection',
            stage: 'after-opaque',
            enabled: true,
            install: () => ok(undefined),
          },
          featureName: 'kernel.planar-reflection',
          setReflection(p) {
            lastPlanarParams = p;
          },
          setInlineBinding() {},
          isInlineBindingActive: () => opts?.inlineBinding === true,
          dispose() {},
        });
      },
      setFeatureEnabled: () => true,
      renderCaptureView(cap) {
        order.push(`capture:${cap.outputTextureId}`);
        receivedShadowRevs.push(cap.shadowCastersRevision);
        return ok({ frameId: 1 });
      },
    };

    const sync = new EcsReflectionSync();
    sync.sync(world, rec.assets, host, makeFrameCtx(1, { shadowCastersRevision: 42 }));

    expect(planarOptionsSeen?.inlineBinding).toBe(true);
    expect(receivedShadowRevs).toEqual([42]);
    expect(lastPlanarParams?.textureId).toBeDefined();
    const binding = sync.getActivePlanarReflectionBinding();
    expect(binding).toBeDefined();
    expect(binding?.uniformBufferId).toBeDefined();
    expect(rec.buffers.some((b) => b.size === PLANAR_REFLECTION_UNIFORM_BYTES)).toBe(true);
    expect(
      rec.bufferWrites.some((w) => w.bytes.byteLength === PLANAR_REFLECTION_UNIFORM_BYTES),
    ).toBe(true);
    // Unbind (0, 0) MUST happen before capture, and bind (texId, bufId) MUST happen after capture.
    expect(order[0]).toBe('bind:0:0');
    expect(order[1]).toBe(`capture:${binding?.textureId}`);
    expect(order[2]).toBe(`bind:${binding?.textureId}:${binding?.uniformBufferId}`);

    // Unbind (0, 0) MUST happen BEFORE destroying planar texture/buffer on dispose (R3-P0-5).
    const origDestroyTex = rec.assets.destroyTexture;
    const origDestroyBuf = rec.assets.destroyBuffer;
    rec.assets.destroyTexture = vi.fn((id: TextureId) => {
      order.push(`destroyTex:${id}`);
      return origDestroyTex(id);
    });
    rec.assets.destroyBuffer = vi.fn((id: BufferId) => {
      order.push(`destroyBuf:${id}`);
      return origDestroyBuf(id);
    });
    const beforeDisposeLen = order.length;
    sync.dispose(rec.assets);
    const disposeEvents = order.slice(beforeDisposeLen);
    expect(disposeEvents[0]).toBe('bind:0:0');
    expect(disposeEvents).toContain(`destroyTex:${binding?.textureId}`);
    expect(disposeEvents).toContain(`destroyBuf:${binding?.uniformBufferId}`);
  });

  it('executes prepareShadowAtlas BEFORE planar reflection capture and does NOT force mrtGBuffer in Forward mode', () => {
    const h = createHostTestHarness({ autoSyncEcsFeatures: true });
    const world = new World();
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: [0, 3, 6],
            quat: [-0.25, 0, 0, Math.sqrt(1 - 0.25 * 0.25)],
          },
        },
        { component: Camera, data: perspective({ fov: Math.PI / 3, near: 0.1, far: 100 }) },
        {
          component: PlanarReflection,
          data: {
            normal: new Float32Array([0, 1, 0]),
            distance: 0,
            resolutionScale: 0.5,
            clipBias: 0.01,
            updateIntervalFrames: 1,
          },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 10, 0] } },
        { component: DirectionalLight, data: { intensity: 3, castShadow: true } },
      )
      .unwrap();

    const res = h.host.renderWorld(world, {
      width: 256,
      height: 256,
      renderPath: 'forward',
    });
    expect(res.ok).toBe(true);

    // Current-frame light/shadow atlas setup MUST run BEFORE planar reflection capture, which runs BEFORE main render!
    const shadowIdx = h.events.indexOf('prepareShadowAtlas');
    const captureIdx = h.events.indexOf('renderCaptureView');
    const mainSceneIdx = h.events.indexOf('renderMainScene');
    expect(shadowIdx).toBeGreaterThanOrEqual(0);
    expect(captureIdx).toBeGreaterThan(shadowIdx);
    expect(mainSceneIdx).toBeGreaterThan(captureIdx);

    // Forward mode with Planar Reflection MUST NOT force mrtGBuffer: true!
    const mainCall = h.compositeCalls.find((c) => c.outputTextureId === undefined);
    expect(mainCall).toBeDefined();
    expect(mainCall?.mrtGBuffer).toBe(false);

    // Active inline planar reflection binding is published to kernel & inspectable on KernelRenderHost.
    const activeBinding = h.host.getActivePlanarReflectionBinding();
    expect(activeBinding).toBeDefined();
    expect(activeBinding?.textureId).toBeDefined();
    expect(activeBinding?.uniformBufferId).toBeDefined();
    expect(h.rec.planarBindings.at(-1)).toEqual({
      texId: activeBinding?.textureId,
      bufId: activeBinding?.uniformBufferId,
    });

    h.host.dispose();
  });
});

describe('KernelRenderHost Capability Forwarding & TSR/DRS Orchestration', () => {
  function spawnCameraWorld(opts?: {
    readonly bloom?: boolean | undefined;
    readonly drsScale?: number | undefined;
    readonly motionBlur?: boolean | undefined;
  }): World {
    const world = new World();
    const camData = {
      ...perspective({ fov: Math.PI / 3, near: 0.1, far: 100 }),
      ...(opts?.bloom ? { bloom: 1, bloomIntensity: 0.5 } : {}),
    };
    const components: { readonly component: never; readonly data: never }[] = [
      { component: Transform as never, data: { pos: [0, 2, 5] } as never },
      { component: Camera as never, data: camData as never },
    ];
    if (opts?.drsScale !== undefined) {
      components.push({
        component: DynamicResolution as never,
        data: { minScale: opts.drsScale, maxScale: opts.drsScale } as never,
      });
    }
    if (opts?.motionBlur) {
      components.push({
        component: MotionBlur as never,
        data: { shutterAngle: 180, maxRadiusPixels: 16 } as never,
      });
    }
    world.spawn(...components).unwrap();
    return world;
  }

  it('sets SceneVelocity setEmitCoverage(!tsrFeatureActive && drsEnabled) (TAAU+DRS emits coverage; TSR+DRS uses tsr-dilate)', () => {
    const h = createHostTestHarness();

    // 1. TSR inactive + MotionBlur triggers SceneVelocity creation with DRS scale 0.75 -> setEmitCoverage(true)
    h.host.renderWorld(spawnCameraWorld({ motionBlur: true, drsScale: 0.75 }), {
      width: 256,
      height: 256,
      renderScale: 0.75,
    });
    const svHandle = (
      h.host as unknown as {
        readonly sceneVelocityHandle?: { setEmitCoverage(v: boolean): boolean };
      }
    ).sceneVelocityHandle;
    expect(svHandle).toBeDefined();
    if (svHandle === undefined) return;
    const emitCovSpy = vi.spyOn(svHandle, 'setEmitCoverage');

    // Re-run with TSR still inactive + DRS scale 0.75 -> setEmitCoverage(true)
    h.host.renderWorld(spawnCameraWorld({ motionBlur: true, drsScale: 0.75 }), {
      width: 256,
      height: 256,
      renderScale: 0.75,
    });
    expect(emitCovSpy).toHaveBeenLastCalledWith(true);

    // Re-run with TSR inactive + scale 1.0 (DRS off) -> setEmitCoverage(false)
    h.host.renderWorld(spawnCameraWorld({ motionBlur: true }), {
      width: 256,
      height: 256,
      renderScale: 1.0,
    });
    expect(emitCovSpy).toHaveBeenLastCalledWith(false);

    // 2. TSR active + scale 1.0 (DRS off) -> setEmitCoverage(false)
    const tsrRes = h.host.enableTsr({ renderScale: 1.0 });
    expect(tsrRes.ok).toBe(true);
    h.host.renderWorld(spawnCameraWorld(), {
      width: 256,
      height: 256,
      renderScale: 1.0,
    });
    expect(emitCovSpy).toHaveBeenLastCalledWith(false);

    // 3. TSR active + scale 0.75 (DRS on) -> setEmitCoverage(false) (TSR uses tsr-dilate!)
    h.host.renderWorld(spawnCameraWorld({ drsScale: 0.75 }), {
      width: 256,
      height: 256,
      renderScale: 0.75,
    });
    expect(emitCovSpy).toHaveBeenLastCalledWith(false);

    h.host.dispose();
  });

  it('gates TSR setEmitHalfOutput off under Motion Blur, Camera Post Effects, or non-compute WebGL2', () => {
    // WebGPU (supportsCompute: true)
    const h = createHostTestHarness({ supportsCompute: true });
    const tsrRes = h.host.enableTsr({ renderScale: 0.75 });
    expect(tsrRes.ok).toBe(true);
    if (!tsrRes.ok) return;
    const emitHalfSpy = vi.spyOn(tsrRes.value, 'setEmitHalfOutput');

    // Bloom on, no MotionBlur, no CameraPost, compute on -> emitHalfOutput = true
    h.host.renderWorld(spawnCameraWorld({ bloom: true }), {
      width: 256,
      height: 256,
      renderScale: 0.75,
    });
    expect(emitHalfSpy).toHaveBeenLastCalledWith(true);

    // MotionBlur active -> emitHalfOutput = false
    h.host.renderWorld(spawnCameraWorld({ bloom: true, motionBlur: true }), {
      width: 256,
      height: 256,
      renderScale: 0.75,
    });
    expect(emitHalfSpy).toHaveBeenLastCalledWith(false);

    // Active CameraPostEffects -> emitHalfOutput = false
    const postSync = (
      h.host as unknown as { readonly cameraPostEffectsSync: { hasActiveEffects(): boolean } }
    ).cameraPostEffectsSync;
    const postSpy = vi.spyOn(postSync, 'hasActiveEffects').mockReturnValue(true);
    h.host.renderWorld(spawnCameraWorld({ bloom: true }), {
      width: 256,
      height: 256,
      renderScale: 0.75,
    });
    expect(emitHalfSpy).toHaveBeenLastCalledWith(false);
    postSpy.mockRestore();
    h.host.dispose();

    // WebGL2 (supportsCompute: false) -> emitHalfOutput = false even with Bloom on
    const wgl = createHostTestHarness({ supportsCompute: false });
    const wglTsr = wgl.host.enableTsr({ renderScale: 0.75 });
    expect(wglTsr.ok).toBe(true);
    if (!wglTsr.ok) return;
    const wglEmitHalfSpy = vi.spyOn(wglTsr.value, 'setEmitHalfOutput');
    wgl.host.renderWorld(spawnCameraWorld({ bloom: true }), {
      width: 256,
      height: 256,
      renderScale: 0.75,
    });
    expect(wglEmitHalfSpy).toHaveBeenLastCalledWith(false);
    wgl.host.dispose();
  });

  it('removes dead AutoExposure halfResFeature and forwards real WebGL2 vs WebGPU capabilities to all C2/C4/B3/D3 features', () => {
    // 1. WebGL2 (no compute, no storage texture, no MSAA depth, no float RTs)
    const wgl = createHostTestHarness({
      backendKind: 'wgpu-webgl2',
      supportsCompute: false,
      supportsStorageTexture: false,
      supportsHdrColorTargets: false,
      rg16floatRenderable: false,
      rgba16floatRenderable: false,
      rgba32floatRenderable: false,
      storageBuffersPerShaderStage: 0,
    });

    // AutoExposure: only 1 feature registered (no dead halfResFeature), zero compute shaders compiled!
    const aeBefore = wgl.registeredFeatures.size;
    const aeRes = wgl.host.enableAutoExposure();
    expect(aeRes.ok).toBe(true);
    expect(wgl.registeredFeatures.size - aeBefore).toBe(1);
    expect(wgl.registeredFeatures.has('kernel.auto-exposure')).toBe(true);

    // VFX: supportsCompute: false -> cpu-vertex fallback (zero compute programs)
    const vfxRes = wgl.host.enableVfx();
    expect(vfxRes.ok).toBe(true);
    if (vfxRes.ok) {
      expect(vfxRes.value.simulationMode).toBe('cpu-vertex');
    }

    // BakedField: supportsCompute: false -> unsupported/raster-safe (zero compute programs)
    const bfRes = wgl.host.enableBakedField();
    expect(bfRes.ok).toBe(true);
    if (bfRes.ok) {
      expect(bfRes.value.isSupported()).toBe(false);
    }

    // DepthOfField, SMAA (deferBlendToStandardOutput: true), AtmosphereSky, Water features all succeed without compute/MSAA crashes!
    const dofRes = wgl.host.enableDepthOfField();
    expect(dofRes.ok).toBe(true);
    const smaaRes = wgl.host.enableSmaa();
    expect(smaaRes.ok).toBe(true);
    const atmoRes = wgl.host.enableAtmosphereSky();
    expect(atmoRes.ok).toBe(true);
    const waterInfoRes = wgl.water().enableInfo();
    expect(waterInfoRes.ok).toBe(true);
    const waterOceanRes = wgl.water().enableOceanFft();
    expect(waterOceanRes.ok).toBe(true);
    const waterFluidRes = wgl.water().enableFluid();
    expect(waterFluidRes.ok).toBe(true);
    const waterAdvRes = wgl.host.enableWaterAdvanced();
    expect(waterAdvRes.ok).toBe(true);

    // Verify zero compute shaders were registered across ALL WebGL2 features!
    const wglComputeShaders = wgl.rec.shaders.filter(
      (s) => s.computeEntryPoint !== undefined || s.code.includes('@compute'),
    );
    expect(wglComputeShaders).toHaveLength(0);
    wgl.host.dispose();

    // 2. WebGPU (supportsCompute: true) enables GPU compute paths on VFX & BakedField
    const wgpu = createHostTestHarness({
      backendKind: 'wgpu-webgpu',
      supportsCompute: true,
      supportsStorageTexture: true,
      rg16floatRenderable: true,
      rgba16floatRenderable: true,
      rgba32floatRenderable: true,
      storageBuffersPerShaderStage: 8,
    });
    const wgpuVfx = wgpu.host.enableVfx();
    expect(wgpuVfx.ok).toBe(true);
    if (wgpuVfx.ok) {
      expect(wgpuVfx.value.simulationMode).toBe('gpu-compute');
    }
    const wgpuBf = wgpu.host.enableBakedField();
    expect(wgpuBf.ok).toBe(true);
    if (wgpuBf.ok) {
      expect(wgpuBf.value.isSupported()).toBe(true);
    }
    wgpu.host.dispose();
  });
});
