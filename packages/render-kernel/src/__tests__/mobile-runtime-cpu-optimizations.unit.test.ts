import type {
  KernelStandardCameraInput,
  KernelStandardLightInput,
  KernelStandardPipelineFrame,
  KernelUniformFallbackDraw,
} from '@forgeax/engine-shader/kernel-frame';
import {
  ChangedShadowBoundsTracker,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
} from '@forgeax/engine-shader/kernel-frame';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ok } from '../errors.js';
import { compileKernelRenderPipeline } from '../graph/builder.js';
import { KernelGraphCache } from '../graph/cache.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { DynamicTextureId, MeshId, ShaderProgramId, TextureId } from '../handles.js';
import { createKernelStandardPipeline } from '../pipeline/standard-graph.js';
import {
  StandardClusterLightingController,
  selectStandardFallbackDraws,
} from '../pipeline/standard-renderer-cluster.js';
import type { StandardRendererPassHost } from '../pipeline/standard-renderer-pass-host.js';
import { StandardRendererPasses } from '../pipeline/standard-renderer-passes.js';
import { WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeCamera(
  pos: readonly [number, number, number] = [0, 2, 10],
): KernelStandardCameraInput {
  const view = kernelMat4LookAt(pos, [0, 0, 0], [0, 1, 0], new Float32Array(16));
  const proj = kernelMat4Perspective(Math.PI / 3, 1, 0.1, 200, new Float32Array(16));
  const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
  return { position: pos, view, proj, viewProj };
}

describe('Mobile runtime CPU & graph optimizations (#4a, #6a, #6b, #2 low scaled directOutput)', () => {
  it('coalesces WebGL2 fence polling with adaptive backoff (1 -> 4 -> 8 ms) and settles synchronously on frame submit', async () => {
    vi.useFakeTimers();
    let nextSerial = 0;
    let completedSerial = 0;
    let pollCalls = 0;
    const wasmMemory = new WebAssembly.Memory({ initial: 1 });
    const rawMock = {
      begin_submitted_work_done: () => ++nextSerial,
      completed_work_serial: () => {
        pollCalls += 1;
        return completedSerial;
      },
      native_device: () => undefined,
      submit_frame_words: () => 1,
      receipt_ptr: () => 0,
      ensure_cmd_buffer: () => 0,
      cmd_buffer_capacity: () => 1024,
      free: () => {},
    };
    const kernel = Object.create(WasmWgpuRenderKernel.prototype) as WasmWgpuRenderKernel &
      Record<string, unknown>;
    Object.assign(kernel, {
      disposed: false,
      rawPoisoned: false,
      raw: rawMock,
      wasmMemory,
      workDoneWaiters: [],
      workDonePoll: undefined,
      workDoneEmptyPolls: 0,
      workDoneQueue: undefined,
      passTimingCapacity: 0,
      pendingTimingTickets: [],
      staleTimingTickets: [],
      staleReadBufferTickets: [],
      frameBatchDepth: 0,
      frameBatchSubmitted: false,
      observerFrameDepth: 0,
      observerFrameSubmitted: false,
      deviceErrorListeners: new Set(),
    });

    let settled1 = false;
    const p1 = kernel.onSubmittedWorkDone().then(() => {
      settled1 = true;
    });

    // Across a 40 ms busy GPU window, adaptive backoff (1 + 4 + 8 + 8 + 8 + 8 = 37 ms) polls <= 6 times instead of 40+ times!
    await vi.advanceTimersByTimeAsync(40);
    expect(settled1).toBe(false);
    expect(pollCalls).toBeLessThanOrEqual(7);
    expect(pollCalls).toBeGreaterThanOrEqual(5);

    // Advance GPU serial; next 8 ms backoff tick settles waiter promptly
    completedSerial = 1;
    await vi.advanceTimersByTimeAsync(8);
    await p1;
    expect(settled1).toBe(true);

    // Second waiter settles synchronously when piggybacked at submitFrame boundary
    let settled2 = false;
    const p2 = kernel.onSubmittedWorkDone().then(() => {
      settled2 = true;
    });
    completedSerial = 2;
    (kernel as unknown as { settleWorkDoneWaiters: () => number }).settleWorkDoneWaiters();
    await p2;
    expect(settled2).toBe(true);
  });

  it('short-circuits uploadFallbackClusterTexture when punctualLights === 0 and re-uploads on 0 -> N -> 0 transitions', () => {
    let uploads = 0;
    const mockHost = {
      supportsScene4Bgl: false,
      assets: {
        createDynamicTexture: vi.fn(() => ok(77 as DynamicTextureId)),
        uploadDynamicTexture: vi.fn(() => {
          uploads += 1;
          return ok(undefined);
        }),
        destroyDynamicTexture: vi.fn(() => ok(undefined)),
      },
    } as unknown as StandardRendererPassHost;

    const controller = new StandardClusterLightingController(mockHost);
    const camera = makeCamera();
    const dirOnly: readonly KernelStandardLightInput[] = [
      {
        id: 1,
        kind: 'directional',
        direction: [0, -1, 0],
        color: [1, 1, 1],
        intensity: 2,
      },
    ];
    const withPoint: readonly KernelStandardLightInput[] = [
      ...dirOnly,
      {
        id: 2,
        kind: 'point',
        position: [0, 1, 4],
        range: 15,
        color: [1, 0.8, 0.5],
        intensity: 5,
      },
    ];

    // Frame 1 (0 punctual lights): creates & zero-seeds once
    controller.updateForFrame({ width: 540, height: 1018, camera, lights: dirOnly }, 540, 1018);
    controller.uploadFallbackTexture(dirOnly);
    expect(uploads).toBe(1);
    expect(controller.getLastFallbackUpload().writeBytes).toBeGreaterThan(0);

    // Frames 2..4 (still 0 punctual lights): O(1) short-circuit, 0 uploads
    for (let i = 0; i < 3; i++) {
      controller.updateForFrame({ width: 540, height: 1018, camera, lights: dirOnly }, 540, 1018);
      controller.uploadFallbackTexture(dirOnly);
      expect(controller.getLastFallbackUpload().writeBytes).toBe(0);
    }
    expect(uploads).toBe(1);

    // Frame 5 (0 -> 1 punctual light): immediately uploads active cluster tables
    controller.updateForFrame({ width: 540, height: 1018, camera, lights: withPoint }, 540, 1018);
    const activeMeta = controller.uploadFallbackTexture(withPoint);
    expect(activeMeta.active).toBe(true);
    expect(uploads).toBe(2);
    expect(controller.getLastFallbackUpload().writeBytes).toBeGreaterThan(0);

    // Frame 6 (1 -> 0 punctual lights): immediately re-uploads zeroed texture once
    controller.updateForFrame({ width: 540, height: 1018, camera, lights: dirOnly }, 540, 1018);
    const clearedMeta = controller.uploadFallbackTexture(dirOnly);
    expect(clearedMeta.active).toBe(false);
    expect(uploads).toBe(3);
    expect(controller.getLastFallbackUpload().writeBytes).toBeGreaterThan(0);

    // Frame 7 (0 punctual lights): short-circuits again!
    controller.updateForFrame({ width: 540, height: 1018, camera, lights: dirOnly }, 540, 1018);
    controller.uploadFallbackTexture(dirOnly);
    expect(uploads).toBe(3);
    expect(controller.getLastFallbackUpload().writeBytes).toBe(0);
  });

  it('memoizes buildFrameTopologyKey across matching frames and invalidates on viewport, profile, or feature changes', () => {
    let nextTex = 10;
    let layers = 1;
    const key = vi.fn(() => String(layers));
    const features: KernelRenderFeature<KernelStandardPipelineFrame>[] = [
      {
        name: 'custom.post',
        topologyKey: key,
        stage: 'after-post',
        enabled: false,
        install() {
          return ok(undefined);
        },
      },
    ];
    const mockHost = {
      assets: {
        createTexture: () => ok(++nextTex as TextureId),
        destroyTexture: () => ok(undefined),
        setSceneShadowArrays: () => {},
        writeUniformBuffer: () => ok(undefined),
        writeStorageBuffer: () => ok(undefined),
      },
      hdrFormat: 'rgba16float',
      bloomFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      headless: false,
      supportsScene4Bgl: false,
      supportsCompute: false,
      supportsStorageTexture: false,
      supportsCubeArrayDepth: false,
      float16Filterable: true,
      r16floatRenderable: true,
      rg16floatRenderable: true,
      rgba16floatRenderable: true,
      forwardPositionOnlyDepth: true,
      shadowMapSize: 1024,
      staticShadowBudgetBytes: 0,
      materialsRevision: 1,
      materials: new Map(),
      unfoggedOpaqueMaterials: new Set(),
      alphaToCoverageMaterials: new Set(),
      uiOverlayActive: false,
      uiDynamicTexId: undefined,
      debugLineBuffer: undefined,
      debugLineVertexCount: 0,
      opaqueDepthSnapshot: { textureId: undefined, width: 0, height: 0 },
      opaqueColorSnapshot: { textureId: undefined, width: 0, height: 0 },
      features,
      graphCache: new KernelGraphCache<KernelStandardPipelineFrame>(),
      historyPool: { invalidate: () => {} },
      resources: {
        defaultShadowSampler: 1,
        viewUniformBuffer: 1,
        postUniformBuffer: 2,
        lightStorageBuffer: 3,
        lightUniformBuffer: 4,
      },
      objects: {
        staticShadowCasters: 0,
        dynamicShadowCasters: 0,
        staticShadowChanges: new ChangedShadowBoundsTracker(),
        dynamicShadowChanges: new ChangedShadowBoundsTracker(),
      },
      supportsHzbOcclusion: () => false,
      capturePendingVirtualShadowBounds: () => {},
      syncOcclusionCullingFrame: () => {},
      syncVisibleSurfaceFrame: () => {},
      resolveFrameShaders: () => ({}) as KernelStandardPipelineFrame['shaders'],
      prepareClusterLodForTopology: () => ({ mainPlan: undefined, cutChangedObjectIds: undefined }),
      prepareGeometryRoutingForTopology: () => undefined,
      prepareVisibilityBufferForTopology: () => undefined,
      prepareVirtualShadowMapForTopology: () => undefined,
    } as unknown as StandardRendererPassHost;

    const passes = new StandardRendererPasses(mockHost);
    const camera = makeCamera();

    const p1 = passes.prepareFrameGraph(
      { width: 540, height: 1018, camera, lights: [], renderScale: 0.75 },
      540,
      1018,
      false,
      undefined,
      false,
    );
    expect(p1.ok).toBe(true);
    expect(passes.getTopologyMemoStats()).toEqual({ hits: 0, misses: 1 });

    // Moving camera without changing structural topology hits memo cache
    const movedCam = makeCamera([3, 4, 12]);
    const p2 = passes.prepareFrameGraph(
      { width: 540, height: 1018, camera: movedCam, lights: [], renderScale: 0.75 },
      540,
      1018,
      false,
      undefined,
      false,
    );
    expect(p2.ok).toBe(true);
    expect(passes.getTopologyMemoStats()).toEqual({ hits: 1, misses: 1 });

    // Viewport resize invalidates memo
    passes.prepareFrameGraph(
      { width: 360, height: 679, camera: movedCam, lights: [], renderScale: 0.75 },
      360,
      679,
      false,
      undefined,
      false,
    );
    expect(passes.getTopologyMemoStats()).toEqual({ hits: 1, misses: 2 });

    // RenderProfile quality change (renderScale 0.75 -> 0.5 + directOutput: true) invalidates memo
    passes.prepareFrameGraph(
      {
        width: 360,
        height: 679,
        camera: movedCam,
        lights: [],
        renderScale: 0.5,
        directOutput: true,
        forwardPrepass: false,
      },
      360,
      679,
      false,
      undefined,
      false,
    );
    expect(passes.getTopologyMemoStats()).toEqual({ hits: 1, misses: 3 });

    expect(key).not.toHaveBeenCalled();
    // Feature mask change invalidates memo
    const first = features[0];
    if (first !== undefined) features[0] = { ...first, enabled: true };
    passes.prepareFrameGraph(
      { width: 360, height: 679, camera: movedCam, lights: [], renderScale: 0.5 },
      360,
      679,
      false,
      undefined,
      false,
    );
    expect(passes.getTopologyMemoStats()).toEqual({ hits: 1, misses: 4 });

    // Policy is part of the memo signature even when all view inputs stay the same.
    for (const forwardPrepass of ['auto', true, 'auto', false, 'auto'] as const) {
      const prepared = passes
        .prepareFrameGraph(
          {
            width: 360,
            height: 679,
            camera: movedCam,
            lights: [],
            renderScale: 0.5,
            forwardPrepass,
          },
          360,
          679,
          false,
          undefined,
          false,
        )
        .unwrap();
      expect(prepared.topology.prepassMode).toBe(
        forwardPrepass === true ? 'single-sample' : 'none',
      );
    }
    expect(passes.getTopologyMemoStats().misses).toBe(9);

    // The feature stays enabled while its storage layout changes.
    const repeat = () =>
      passes
        .prepareFrameGraph(
          {
            width: 360,
            height: 679,
            camera: movedCam,
            lights: [],
            renderScale: 0.5,
            forwardPrepass: 'auto',
          },
          360,
          679,
          false,
          undefined,
          false,
        )
        .unwrap();
    key.mockClear();
    const original = repeat().graph;
    expect(key).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ surfaceWidth: 360, surfaceHeight: 679, renderScale: 0.5 }),
    );
    expect(passes.getTopologyMemoStats()).toEqual({ hits: 2, misses: 9 });
    layers = 3;
    const resized = repeat().graph;
    expect(resized).not.toBe(original);
    expect(passes.getTopologyMemoStats()).toEqual({ hits: 2, misses: 10 });
    expect(repeat().graph).toBe(resized);
    expect(passes.getTopologyMemoStats()).toEqual({ hits: 3, misses: 10 });
    layers = 1;
    expect(repeat().graph).toBe(original);
    expect(passes.getTopologyMemoStats()).toEqual({ hits: 3, misses: 11 });
  });

  it('compiles scaled directOutput (0.5x transient rgba8unorm LDR + present copy) with zero HDR RT and sorts WebGL2 opaque draws front-to-back', () => {
    const graphRes = compileKernelRenderPipeline(
      createKernelStandardPipeline({
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        bloomFormat: 'rgba16float',
        supportsScene4Bgl: false,
        supportsCompute: false,
        directTargetOutput: true,
        directOutputMergedPass: true,
        outputColorFormats: ['rgba8unorm'],
        forwardPrepass: false,
        prepassMode: 'none',
        renderScale: 0.5,
        surfaceWidth: 720,
        surfaceHeight: 1358,
        sampleCount: 1,
        hasTransparent: true,
        hasSkybox: false,
        aoEnabled: false,
        bloomEnabled: false,
        fxaaEnabled: false,
        hasShadows: false,
      }),
      [],
      { surfaceSize: { width: 720, height: 1358 } },
    );
    expect(graphRes.ok).toBe(true);
    if (graphRes.ok) {
      const info = graphRes.value.inspect();
      const texNames = info.resources.map((r) => r.name);
      const passNames = info.passes.map((p) => p.name);
      expect(texNames).not.toContain('standard-hdr-color');
      expect(texNames).toContain('standard-direct-scene-color');
      expect(passNames).toContain('standard-forward-direct');
      expect(passNames).toContain('standard-present-copy');
      expect(passNames).not.toContain('standard-tonemap');
    }

    // Verify WebGL2 opaque front-to-back sorting (solid near -> solid far -> masked -> transparent back-to-front)
    const cam = makeCamera([0, 0, 10]);
    const makeDraw = (
      entityOrder: number,
      z: number,
      opts?: { transparent?: boolean; masked?: boolean },
    ): KernelUniformFallbackDraw => ({
      entityOrder,
      meshId: 1 as MeshId,
      indexCount: 36,
      vertexCount: 24,
      isUint32Index: false,
      firstIndex: 0,
      baseVertex: 0,
      firstVertex: 0,
      transparent: opts?.transparent === true,
      masked: opts?.masked === true,
      worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, z, 1]),
      normalMatrix: new Float32Array(12),
      materialUboBytes: new Uint8Array(64),
      shaderId: 1 as ShaderProgramId,
      bindingSetId: 1 as never,
    });
    const visible: KernelUniformFallbackDraw[] = [];
    const transparent: KernelUniformFallbackDraw[] = [];
    selectStandardFallbackDraws(
      [
        makeDraw(1, -20), // far solid opaque (dist 30)
        makeDraw(2, 5, { masked: true }), // near masked opaque (dist 5, after solids)
        makeDraw(3, 6), // near solid opaque (dist 4)
        makeDraw(4, 2, { transparent: true }), // near transparent (dist 8)
        makeDraw(5, -10, { transparent: true }), // far transparent (dist 20)
      ],
      cam,
      visible,
      transparent,
      () => 1 as ShaderProgramId,
    );
    expect(visible.map((d) => d.entityOrder)).toEqual([3, 1, 2, 5, 4]);
  });
});
