import { ensureReady } from '@forgeax/engine-render-wasm';
import {
  createStandardTranslucencyCullScratch,
  type KernelCullParams,
  type KernelCullSummary,
  KernelSceneObjects,
  type KernelStandardCameraInput,
  type KernelStandardCustomDraw,
  type KernelStandardPipelineFrame,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
  runStandardFrameCulls,
  SceneDeltaWriter,
  shouldRenderStandardOitPass,
  shouldRenderStandardTransparentPass,
  shouldRenderWaterSlwPass,
} from '@forgeax/engine-shader/kernel-srp';
import {
  DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL,
  DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL,
} from '@forgeax/engine-shader/srp-hzb';
import { describe, expect, it } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import { ok } from '../errors.js';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import type {
  BufferId,
  CullId,
  MaterialId,
  MeshId,
  RenderObjectId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../handles.js';
import type { KernelStandardSceneRenderer as StandardRendererType } from '../pipeline/standard-renderer.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import { deferredPipelinePlugin } from '../plugins/deferred-pipeline.js';
import { hzbPlugin } from '../plugins/hzb.js';
import { waterSlwPlugin } from '../plugins/water-slw.js';

function makeCamera(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  cullMask = 0xffff_ffff,
): KernelStandardCameraInput {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective((60 * Math.PI) / 180, 1, 0.1, 200, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return {
    position: eye,
    view,
    proj,
    viewProj,
    near: 0.1,
    far: 200,
    cullMask,
  };
}

function translationMatrix(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function createUnitBoxMesh() {
  const corners = [
    [-0.5, -0.5, -0.5],
    [0.5, -0.5, -0.5],
    [0.5, 0.5, -0.5],
    [-0.5, 0.5, -0.5],
    [-0.5, -0.5, 0.5],
    [0.5, -0.5, 0.5],
    [0.5, 0.5, 0.5],
    [-0.5, 0.5, 0.5],
  ] as const;
  const vertices = new Float32Array(corners.length * 12);
  for (let i = 0; i < corners.length; i++) {
    const c = corners[i] as readonly [number, number, number];
    const base = i * 12;
    vertices[base] = c[0];
    vertices[base + 1] = c[1];
    vertices[base + 2] = c[2];
    vertices[base + 4] = 1; // normal.y
    vertices[base + 8] = 1; // tangent.x
    vertices[base + 11] = 1; // tangent.w
  }
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
  return {
    vertices,
    indices,
    boundsMin: [-0.5, -0.5, -0.5] as const,
    boundsMax: [0.5, 0.5, 0.5] as const,
  };
}

function createMock4BglRenderer(
  opts: { readonly visibleTransparentFromKernel?: () => number | undefined } = {},
) {
  let nextTexId = 10;
  let nextBufId = 10;
  let nextSampId = 10;
  let nextShaderId = 10;
  let nextMatId = 10;
  let nextMeshId = 10;
  let nextCullId = 1;
  let submittedFrames = 0;

  const assets = {
    createTexture: () => ok(nextTexId++ as TextureId),
    destroyTexture: () => ok(undefined),
    writeTexture: () => ok(undefined),
    createBuffer: () => ok(nextBufId++ as BufferId),
    destroyBuffer: () => ok(undefined),
    writeBuffer: () => ok(undefined),
    createSampler: () => ok(nextSampId++ as SamplerId),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => ok(nextShaderId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMaterial: () => ok(nextMatId++ as MaterialId),
    destroyMaterial: () => ok(undefined),
    updateMaterialParams: () => ok(undefined),
    createMesh: () => ok(nextMeshId++ as MeshId),
    destroyMesh: () => ok(undefined),
    setSceneLtcTextures: () => undefined,
    setSceneShadowArrays: () => undefined,
    setScenePlanarReflection: () => undefined,
  };

  const kernel = {
    backendKind: 'webgpu',
    supportsScene4Bgl: () => true,
    supportsCompute: () => true,
    supportsStorageTexture: () => true,
    supportsDepth32FloatStencil8: () => true,
    supportsRg11b10ufloatRenderable: () => true,
    beginSceneDelta: () => new SceneDeltaWriter(),
    commitSceneDelta: () => ok(1),
    beginFrame: () => ok(new FrameRecorder()),
    cull: () => {
      const vt = opts.visibleTransparentFromKernel?.();
      return ok({
        cullId: nextCullId++ as CullId,
        candidateCount: 0,
        visibleOpaqueCount: 1,
        visibleMaskedCount: 0,
        ...(vt === undefined ? {} : { visibleTransparentCount: vt }),
        visibleShadowCasterCount: 0,
        visibleBoundsMin: [0, 0, 0] as const,
        visibleBoundsMax: [0, 0, 0] as const,
        visibleLights: [],
      } as KernelCullSummary);
    },
    submitFrame: () => {
      submittedFrames += 1;
      return ok({
        frameId: submittedFrames,
        sceneRevision: 1,
        status: 'ready' as const,
        submittedPassCount: 1,
        mergedPassCount: 0,
        submittedDrawCount: 0,
        submittedIndirectCount: 0,
        pendingPipelineCount: 0,
        firstMissingObjectId: 0 as const,
        firstMissingSubmesh: 0,
        poolTextureCount: 0,
        poolAllocations: 0,
        poolReuses: 0,
      });
    },
    assets,
  } as unknown as Parameters<typeof KernelStandardSceneRenderer.create>[0];

  const renderer = KernelStandardSceneRenderer.create(kernel, {
    outputFormat: 'bgra8unorm',
    headless: true,
  }).unwrap();
  mountRenderPluginsSync(renderer.slots, [deferredPipelinePlugin, hzbPlugin, waterSlwPlugin]);
  return { renderer };
}

/** Captures the last compiled graph & framePayload recorded by `renderer.renderFrame` / `renderCompositeFrame`. */
function instrumentRecordedPasses(renderer: StandardRendererType) {
  const executedPassesByFrame: string[][] = [];
  const capturedPayloads: KernelStandardPipelineFrame[] = [];
  const internal = renderer as unknown as {
    passes: {
      buildPipelineFramePayload: (...args: unknown[]) => KernelStandardPipelineFrame;
    };
    graphCache: {
      get: (...args: unknown[]) => unknown;
    };
  };
  const origBuildPayload = internal.passes.buildPipelineFramePayload.bind(internal.passes);
  internal.passes.buildPipelineFramePayload = (...args: unknown[]) => {
    const payload = origBuildPayload(...args);
    capturedPayloads.push(payload);
    return payload;
  };

  // Spy on compiled graph `record` by wrapping `prepareFrameGraph` result.
  const passesAny = internal.passes as unknown as {
    prepareFrameGraph: (...args: unknown[]) => {
      ok: boolean;
      value?: {
        graph: {
          record: (rec: FrameRecorder, frame: KernelStandardPipelineFrame) => void;
          inspect: () => { passes: readonly { name: string }[] };
        };
      };
    };
  };
  const origPrepare = passesAny.prepareFrameGraph.bind(passesAny);
  const wrappedGraphs = new WeakSet<object>();
  let graphCompileCount = 0;
  passesAny.prepareFrameGraph = (...args: unknown[]) => {
    const res = origPrepare(...args);
    if (res.ok && res.value !== undefined && !wrappedGraphs.has(res.value.graph)) {
      wrappedGraphs.add(res.value.graph);
      graphCompileCount += 1;
      const graph = res.value.graph as unknown as {
        record: (rec: FrameRecorder, frame: KernelStandardPipelineFrame) => void;
        getExecutedPassNames: () => readonly string[];
      };
      const origRecord = graph.record.bind(graph);
      graph.record = (rec: FrameRecorder, frame: KernelStandardPipelineFrame) => {
        const ret = origRecord(rec, frame);
        executedPassesByFrame.push([...graph.getExecutedPassNames()]);
        return ret;
      };
    }
    return res;
  };
  return {
    executedPassesByFrame,
    capturedPayloads,
    getGraphCompileCount: () => graphCompileCount,
  };
}

describe('P2-7a Naga WGSL validation for 4-mip batched LDS HZB shaders', () => {
  it('parses and validates DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL and DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL via Rust naga', async () => {
    const wasm = await ensureReady();
    for (const [label, code] of [
      ['seed-batch4', DEPTH_PYRAMID_SEED_BATCH_COMPUTE_WGSL],
      ['reduce-batch4', DEPTH_PYRAMID_REDUCE_BATCH4_COMPUTE_WGSL],
    ] as const) {
      const parsed = wasm.parse(code);
      const validated = (wasm.validate as unknown as (m: unknown) => { free(): void })(parsed);
      validated.free();
      expect(code, label).toContain('SharedMinDeviceZ');
      expect(code, label).toContain('SharedMaxDeviceZ');
    }
  }, 30_000);
});

describe('P2-7b: UE 5.9 FTranslucenyPrimCount + Separate SingleLayerWater gating', () => {
  it('skips empty Deferred standard-forward-transparent without recompiling graph topology and runs it when visible', () => {
    const { renderer } = createMock4BglRenderer({ visibleTransparentFromKernel: () => 0 });
    const spy = instrumentRecordedPasses(renderer);
    try {
      renderer.ensureMesh({ key: 'box', ...createUnitBoxMesh() }).unwrap();
      renderer.ensureMaterial({ key: 'opaque', baseColor: [0.8, 0.8, 0.8, 1] }).unwrap();
      renderer
        .ensureMaterial({
          key: 'glass',
          baseColor: [0.3, 0.6, 1, 0.4],
          transparent: true,
          queue: 3000,
        })
        .unwrap();

      const camLookingForward = makeCamera([0, 0, 5], [0, 0, 0]);
      // Frame 1: transparent object is far behind the camera (z = +80) -> empty visible transparent!
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          camera: camLookingForward,
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, 0, 0),
            },
            {
              entityId: 2,
              meshKey: 'box',
              materialKey: 'glass',
              worldMatrix: translationMatrix(0, 0, 80),
            },
          ],
        })
        .unwrap();

      expect(spy.capturedPayloads[0]?.hasTransparent).toBe(true);
      expect(spy.capturedPayloads[0]?.visibleTranslucencyCounts).toMatchObject({
        standardTransparentCount: 0,
        waterSlwCount: 0,
        customTransparentCount: 0,
      });
      expect(spy.executedPassesByFrame[0]).not.toContain('standard-forward-transparent');

      // Frame 2: transparent object moves into view (z = 0) -> executes WITHOUT recompiling graph!
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          camera: camLookingForward,
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, 0, 0),
            },
            {
              entityId: 2,
              meshKey: 'box',
              materialKey: 'glass',
              worldMatrix: translationMatrix(0, 0, 0),
            },
          ],
        })
        .unwrap();

      expect(spy.getGraphCompileCount()).toBe(1);
      expect(spy.capturedPayloads[1]?.visibleTranslucencyCounts?.standardTransparentCount).toBe(1);
      expect(spy.executedPassesByFrame[1]).toContain('standard-forward-transparent');
    } finally {
      renderer.dispose();
    }
  });

  it('does NOT skip instanced transparent whose root is outside frustum when instanceShadowMin/Max or unbounded batch is inside', () => {
    const objects = new KernelSceneObjects();
    objects.begin();
    const row = objects.update(
      {
        entityId: 42,
        meshKey: 'pane',
        materialKey: 'glass',
        worldMatrix: translationMatrix(0, 0, 120), // Root is far behind the camera!
      },
      1 as MeshId,
      1 as MaterialId,
      { boundsMin: [-0.5, -0.5, -0.5], boundsMax: [0.5, 0.5, 0.5] },
      OBJ_FLAG_VISIBLE | OBJ_FLAG_FRUSTUM_CULLED | OBJ_FLAG_TRANSPARENT,
      3000,
      0,
      false,
    );

    const cam = makeCamera([0, 0, 5], [0, 0, 0]);
    const scratch = createStandardTranslucencyCullScratch();
    const target = {
      cull: () =>
        ok({
          cullId: 1 as CullId,
          candidateCount: 1,
          visibleOpaqueCount: 0,
          visibleMaskedCount: 0,
          visibleTransparentCount: 0, // Even if root-only backend cull reported 0!
          visibleShadowCasterCount: 0,
          visibleBoundsMin: [0, 0, 0] as const,
          visibleBoundsMax: [0, 0, 0] as const,
          visibleLights: [],
        }),
    };

    // 1. Plain row (no instance batch): root behind camera -> count === 0 (skips).
    runStandardFrameCulls(target, true, false, 0, [], [], new Uint32Array(0), cam, undefined, {
      rootObjects: objects,
      sceneSources: [],
      externalHasTransparent: false,
      hasWaterSlw: false,
      customTransparentCount: 0,
      fallbackTransparentCount: 0,
      scratch,
    }).unwrap();
    expect(scratch.result?.standardTransparentCount).toBe(0);
    expect(
      shouldRenderStandardTransparentPass({
        hasTransparent: true,
        visibleTranslucencyCounts: scratch.result,
        customTransparentDraws: [],
      }),
    ).toBe(false);

    // 2. Instance batch with shadowBounds inside frustum (local offset z = -120 brings it to world z = 0):
    objects.recordInstanceBatch(row, {
      objectId: row.objectId as RenderObjectId,
      instanceCount: 4,
      matrices: new Float32Array(4 * 16),
      shadowBounds: { boundsMin: [-1, -1, -121], boundsMax: [1, 1, -119] },
    });
    runStandardFrameCulls(target, true, false, 0, [], [], new Uint32Array(0), cam, undefined, {
      rootObjects: objects,
      sceneSources: [],
      externalHasTransparent: false,
      hasWaterSlw: false,
      customTransparentCount: 0,
      fallbackTransparentCount: 0,
      scratch,
    }).unwrap();
    expect(scratch.result?.standardTransparentCount).toBe(1);
    expect(
      shouldRenderStandardTransparentPass({
        hasTransparent: true,
        visibleTranslucencyCounts: scratch.result,
        customTransparentDraws: [],
      }),
    ).toBe(true);

    // 3. Unbounded instance batch (no shadowBounds -> instanceShadowMin === null): conservatively NOT skipped!
    objects.recordInstanceBatch(row, {
      objectId: row.objectId as RenderObjectId,
      instanceCount: 4,
      matrices: new Float32Array(4 * 16),
    });
    runStandardFrameCulls(target, true, false, 0, [], [], new Uint32Array(0), cam, undefined, {
      rootObjects: objects,
      sceneSources: [],
      externalHasTransparent: false,
      hasWaterSlw: false,
      customTransparentCount: 0,
      fallbackTransparentCount: 0,
      scratch,
    }).unwrap();
    expect(scratch.result?.standardTransparentCount).toBe(1);
    expect(scratch.result?.standardTransparentConservative).toBe(true);
    expect(
      shouldRenderStandardTransparentPass({
        hasTransparent: true,
        visibleTranslucencyCounts: scratch.result,
        customTransparentDraws: [],
      }),
    ).toBe(true);

    // 4. Instance batch whose aggregate shadowBounds are ALSO behind the camera -> cleanly skips!
    objects.recordInstanceBatch(row, {
      objectId: row.objectId as RenderObjectId,
      instanceCount: 4,
      matrices: new Float32Array(4 * 16),
      shadowBounds: { boundsMin: [-1, -1, 10], boundsMax: [1, 1, 12] },
    });
    runStandardFrameCulls(target, true, false, 0, [], [], new Uint32Array(0), cam, undefined, {
      rootObjects: objects,
      sceneSources: [],
      externalHasTransparent: false,
      hasWaterSlw: false,
      customTransparentCount: 0,
      fallbackTransparentCount: 0,
      scratch,
    }).unwrap();
    expect(scratch.result?.standardTransparentCount).toBe(0);
    expect(
      shouldRenderStandardTransparentPass({
        hasTransparent: true,
        visibleTranslucencyCounts: scratch.result,
        customTransparentDraws: [],
      }),
    ).toBe(false);
  });

  it('separates SingleLayerWater (queue 2550) from standard transparent: SLW-only never skips SLW, and visible SLW does not force empty transparent pass', () => {
    const { renderer } = createMock4BglRenderer({ visibleTransparentFromKernel: () => 1 });
    const spy = instrumentRecordedPasses(renderer);
    try {
      renderer.registerCustomShader('slw-fwd', '/* fwd */').unwrap();
      renderer.registerCustomShader('slw-def-full', '/* def full */').unwrap();
      renderer.registerCustomShader('slw-def-compact', '/* def compact */').unwrap();
      renderer.ensureMesh({ key: 'box', ...createUnitBoxMesh() }).unwrap();
      renderer.ensureMaterial({ key: 'opaque', baseColor: [0.7, 0.7, 0.7, 1] }).unwrap();
      renderer
        .ensureMaterial({
          key: 'slw-water',
          baseColor: [0.1, 0.3, 0.5, 1],
          transparent: false,
          depthWrite: true,
          blendMode: 'none',
          queue: 2550,
          customShaderKey: 'slw-fwd',
          customDeferredGbufferShaderKey: 'slw-def-full',
          compactDeferredShaderKey: 'slw-def-compact',
        })
        .unwrap();
      renderer
        .ensureMaterial({ key: 'glass', baseColor: [1, 1, 1, 0.3], transparent: true, queue: 3000 })
        .unwrap();

      const cam = makeCamera([0, 2, 5], [0, 0, 0]);

      // Case A: SLW-only scene (0 standard transparent objects) -> SLW pass MUST execute!
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          hasWaterSlw: true,
          camera: cam,
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, -1, 0),
            },
            {
              entityId: 2,
              meshKey: 'box',
              materialKey: 'slw-water',
              worldMatrix: translationMatrix(0, 0, 0),
            },
          ],
        })
        .unwrap();

      expect(spy.capturedPayloads[0]?.visibleTranslucencyCounts).toMatchObject({
        standardTransparentCount: 0,
        waterSlwCount: 1,
        customTransparentCount: 0,
      });
      const slwPayload = spy.capturedPayloads[0];
      expect(slwPayload).toBeDefined();
      expect(slwPayload && shouldRenderWaterSlwPass(slwPayload, true)).toBe(true);
      expect(spy.executedPassesByFrame[0]).toContain('water-slw-inner-color');

      // Case B: Visible SLW + off-screen standard transparent -> SLW executes, standard-forward-transparent SKIPS!
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          hasWaterSlw: true,
          camera: cam,
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, -1, 0),
            },
            {
              entityId: 2,
              meshKey: 'box',
              materialKey: 'slw-water',
              worldMatrix: translationMatrix(0, 0, 0),
            },
            {
              entityId: 3,
              meshKey: 'box',
              materialKey: 'glass',
              worldMatrix: translationMatrix(0, 0, 90),
            },
          ],
        })
        .unwrap();

      expect(spy.capturedPayloads[1]?.hasTransparent).toBe(true);
      expect(spy.capturedPayloads[1]?.visibleTranslucencyCounts).toMatchObject({
        standardTransparentCount: 0,
        waterSlwCount: 1,
        customTransparentCount: 0,
      });
      expect(spy.executedPassesByFrame[1]).toContain('water-slw-inner-color');
      expect(spy.executedPassesByFrame[1]).not.toContain('standard-forward-transparent');

      // Case C: External hasWaterSlw=true with 0 tracked queue-2550 rows -> conservative SLW still executes!
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          hasWaterSlw: true,
          camera: cam,
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, -1, 0),
            },
          ],
        })
        .unwrap();
      expect(spy.capturedPayloads[2]?.visibleTranslucencyCounts?.waterSlwConservative).toBe(true);
      expect(spy.executedPassesByFrame[2]).toContain('water-slw-inner-color');
    } finally {
      renderer.dispose();
    }
  });

  it('preserves standard-forward-transparent when customTransparentDraws is non-empty and respects layerMask + external cull summaries', () => {
    const { renderer } = createMock4BglRenderer({ visibleTransparentFromKernel: () => 0 });
    const spy = instrumentRecordedPasses(renderer);
    try {
      renderer.ensureMesh({ key: 'box', ...createUnitBoxMesh() }).unwrap();
      renderer.ensureMaterial({ key: 'opaque', baseColor: [0.8, 0.8, 0.8, 1] }).unwrap();
      renderer
        .ensureMaterial({
          key: 'glass',
          baseColor: [0.3, 0.6, 1, 0.4],
          transparent: true,
          queue: 3000,
        })
        .unwrap();

      const cam = makeCamera([0, 0, 5], [0, 0, 0], 0x1);
      const customDraw: KernelStandardCustomDraw = {
        encode() {},
      };

      // 1. 0 visible scene transparents (off-screen) + 1 customTransparentDraw -> pass MUST NOT skip!
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          camera: cam,
          lights: [],
          customTransparentDraws: [customDraw],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, 0, 0),
            },
            {
              entityId: 2,
              meshKey: 'box',
              materialKey: 'glass',
              worldMatrix: translationMatrix(0, 0, 80),
            },
          ],
        })
        .unwrap();

      expect(spy.capturedPayloads[0]?.visibleTranslucencyCounts).toMatchObject({
        standardTransparentCount: 0,
        customTransparentCount: 1,
      });
      expect(spy.executedPassesByFrame[0]).toContain('standard-forward-transparent');
      // OIT only draws scene transparents (not customTransparentDraws), so OIT still skips cleanly!
      const customPayload = spy.capturedPayloads[0];
      expect(customPayload).toBeDefined();
      expect(customPayload && shouldRenderStandardOitPass(customPayload)).toBe(false);

      // 2. Transparent mesh inside frustum but excluded by camera.cullMask (layerMask 0x2 vs cullMask 0x1) -> skips!
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          camera: cam,
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'box',
              materialKey: 'opaque',
              worldMatrix: translationMatrix(0, 0, 0),
            },
            {
              entityId: 2,
              meshKey: 'box',
              materialKey: 'glass',
              layerMask: 0x2,
              worldMatrix: translationMatrix(0, 0, 0),
            },
          ],
        })
        .unwrap();
      expect(spy.capturedPayloads[1]?.visibleTranslucencyCounts?.standardTransparentCount).toBe(0);
      expect(spy.executedPassesByFrame[1]).not.toContain('standard-forward-transparent');
    } finally {
      renderer.dispose();
    }

    // 3. External/untracked scene source: uses single-pass backend KernelCullSummary directly (0 skips, >0 runs, deferred conservative)
    const emptyObjects = new KernelSceneObjects();
    const scratch = createStandardTranslucencyCullScratch();
    const cam = makeCamera([0, 0, 5], [0, 0, 0]);
    const cullZero = {
      cull: () =>
        ok({
          cullId: 1 as CullId,
          candidateCount: 2,
          visibleOpaqueCount: 1,
          visibleMaskedCount: 0,
          visibleTransparentCount: 0,
          visibleShadowCasterCount: 0,
          visibleBoundsMin: [0, 0, 0] as const,
          visibleBoundsMax: [0, 0, 0] as const,
          visibleLights: [],
        }),
    };
    runStandardFrameCulls(cullZero, true, false, 0, [], [], new Uint32Array(0), cam, undefined, {
      rootObjects: emptyObjects,
      sceneSources: [],
      externalHasTransparent: true,
      hasWaterSlw: false,
      customTransparentCount: 0,
      fallbackTransparentCount: 0,
      scratch,
    }).unwrap();
    expect(scratch.result?.standardTransparentCount).toBe(0);
    expect(scratch.result?.standardTransparentConservative).toBeUndefined();

    const queuedCulls: KernelCullParams[] = [];
    runStandardFrameCulls(queuedCulls, true, false, 0, [], [], new Uint32Array(0), cam, undefined, {
      rootObjects: emptyObjects,
      sceneSources: [],
      externalHasTransparent: true,
      hasWaterSlw: false,
      customTransparentCount: 0,
      fallbackTransparentCount: 0,
      scratch,
    }).unwrap();
    expect(scratch.result?.standardTransparentConservative).toBe(true);
  });

  it('counts visible transparents inside KernelSceneSource partitions (volumetric-fog / stencil-outline / multi-pass) and survives one-shot MapIterator', () => {
    let backendVisibleTransparent = 0;
    const { renderer } = createMock4BglRenderer({
      visibleTransparentFromKernel: () => backendVisibleTransparent,
    });
    const spy = instrumentRecordedPasses(renderer);
    try {
      const source = renderer.createSceneSource('ecs').unwrap();
      source.ensureMesh({ key: 'cube', ...createUnitBoxMesh() }).unwrap();
      source.ensureMaterial({ key: 'opaque-cube', baseColor: [0.5, 0.5, 0.5, 1] }).unwrap();
      source
        .ensureMaterial({
          key: 'volfog-glass',
          baseColor: [0.9, 0.3, 0.12, 0.35],
          transparent: true,
          queue: 3000,
        })
        .unwrap();
      source
        .ensureMaterial({
          key: 'stencil-outline',
          baseColor: [0.04, 0.28, 0.26, 1],
          transparent: true,
          queue: 4000,
        })
        .unwrap();

      const cam = makeCamera([0, 0, 3], [0, 0, 0]);

      // Frame 1: visible sorted transparent + stencil-outline overlay inside KernelSceneSource.
      // Even with backendVisibleTransparent = 0, tracked KernelSceneSource counting must find both!
      source
        .syncIncremental({
          upserts: [
            {
              entityId: 1,
              meshKey: 'cube',
              materialKey: 'opaque-cube',
              worldMatrix: translationMatrix(0, 0, 0),
            },
            {
              entityId: 2,
              meshKey: 'cube',
              materialKey: 'volfog-glass',
              worldMatrix: translationMatrix(0.6, 0, 0.2),
            },
            {
              entityId: 3,
              meshKey: 'cube',
              materialKey: 'stencil-outline',
              worldMatrix: translationMatrix(0, 0, 0),
            },
          ],
        })
        .unwrap();
      renderer
        .renderCompositeFrame({
          width: 256,
          height: 256,
          deferredPath: true,
          compactGbuffer: true,
          camera: cam,
          lights: [],
        })
        .unwrap();

      expect(spy.capturedPayloads[0]?.hasTransparent).toBe(true);
      expect(spy.capturedPayloads[0]?.visibleTranslucencyCounts?.standardTransparentCount).toBe(2);
      expect(spy.executedPassesByFrame[0]).toContain('standard-forward-transparent');

      // One-shot Map.prototype.values() iterator must also work (single-pass scan never exhausts it).
      const sourceMap = new Map([['ecs', source]]);
      const scratch = createStandardTranslucencyCullScratch();
      runStandardFrameCulls([], true, false, 0, [], [], new Uint32Array(0), cam, undefined, {
        rootObjects: new KernelSceneObjects(),
        sceneSources: sourceMap.values(),
        externalHasTransparent: false,
        hasWaterSlw: false,
        customTransparentCount: 0,
        fallbackTransparentCount: 0,
        scratch,
      }).unwrap();
      expect(scratch.result?.standardTransparentCount).toBe(2);

      // Frame 2: both KernelSceneSource transparents move behind the camera -> skips cleanly!
      source
        .syncIncremental({
          upserts: [
            {
              entityId: 2,
              meshKey: 'cube',
              materialKey: 'volfog-glass',
              worldMatrix: translationMatrix(0, 0, 80),
            },
            {
              entityId: 3,
              meshKey: 'cube',
              materialKey: 'stencil-outline',
              worldMatrix: translationMatrix(0, 0, 80),
            },
          ],
        })
        .unwrap();
      renderer
        .renderCompositeFrame({
          width: 256,
          height: 256,
          deferredPath: true,
          compactGbuffer: true,
          camera: cam,
          lights: [],
        })
        .unwrap();
      expect(spy.capturedPayloads[1]?.visibleTranslucencyCounts?.standardTransparentCount).toBe(0);
      expect(spy.executedPassesByFrame[1]).not.toContain('standard-forward-transparent');

      // Frame 3: authoritative backend summaryCount > 0 prevents false skip even if tracked rows are off-frustum.
      backendVisibleTransparent = 1;
      renderer
        .renderCompositeFrame({
          width: 256,
          height: 256,
          deferredPath: true,
          compactGbuffer: true,
          camera: cam,
          lights: [],
        })
        .unwrap();
      expect(spy.capturedPayloads[2]?.visibleTranslucencyCounts?.standardTransparentCount).toBe(1);
      expect(spy.executedPassesByFrame[2]).toContain('standard-forward-transparent');
    } finally {
      renderer.dispose();
    }
  });

  it('uses infinite reverse-Z cullingViewProjection parity and keeps SLW-only summaryCount separate', () => {
    // Infinite reverse-Z perspective projection (proj[10]=0, proj[14]=near, proj[11]=-1, proj[15]=0)
    // paired with finite camera.far=20 must match cullingViewProjection(camera).
    const near = 0.1;
    const far = 20;
    const f = 1 / Math.tan((60 * Math.PI) / 360);
    const proj = new Float32Array([f, 0, 0, 0, 0, f, 0, 0, 0, 0, 0, -1, 0, 0, near, 0]);
    const view = new Float32Array(16);
    const viewProj = new Float32Array(16);
    kernelMat4LookAt([0, 0, 5], [0, 0, 0], [0, 1, 0], view);
    kernelMat4Multiply(proj, view, viewProj);
    const infRevZCam: KernelStandardCameraInput = {
      position: [0, 0, 5],
      view,
      proj,
      viewProj,
      near,
      far,
      cullMask: 0xffff_ffff,
    };

    const objects = new KernelSceneObjects();
    objects.begin();
    objects.update(
      {
        entityId: 10,
        meshKey: 'pane',
        materialKey: 'glass',
        worldMatrix: translationMatrix(0, 0, 0), // distance 5 <= far(20) -> visible
      },
      1 as MeshId,
      1 as MaterialId,
      { boundsMin: [-0.5, -0.5, -0.5], boundsMax: [0.5, 0.5, 0.5] },
      OBJ_FLAG_VISIBLE | OBJ_FLAG_FRUSTUM_CULLED | OBJ_FLAG_TRANSPARENT,
      3000,
      0,
      false,
    );
    const scratch = createStandardTranslucencyCullScratch();
    runStandardFrameCulls([], true, false, 0, [], [], new Uint32Array(0), infRevZCam, undefined, {
      rootObjects: objects,
      sceneSources: [],
      externalHasTransparent: false,
      hasWaterSlw: false,
      customTransparentCount: 0,
      fallbackTransparentCount: 0,
      scratch,
    }).unwrap();
    expect(scratch.result?.standardTransparentCount).toBe(1);

    // Move beyond finite far=20 (world z = -40 -> distance 45 > 20): remapped finite frustum culls it!
    objects.begin();
    objects.update(
      {
        entityId: 10,
        meshKey: 'pane',
        materialKey: 'glass',
        worldMatrix: translationMatrix(0, 0, -40),
      },
      1 as MeshId,
      1 as MaterialId,
      { boundsMin: [-0.5, -0.5, -0.5], boundsMax: [0.5, 0.5, 0.5] },
      OBJ_FLAG_VISIBLE | OBJ_FLAG_FRUSTUM_CULLED | OBJ_FLAG_TRANSPARENT,
      3000,
      0,
      false,
    );
    runStandardFrameCulls([], true, false, 0, [], [], new Uint32Array(0), infRevZCam, undefined, {
      rootObjects: objects,
      sceneSources: [],
      externalHasTransparent: false,
      hasWaterSlw: false,
      customTransparentCount: 0,
      fallbackTransparentCount: 0,
      scratch,
    }).unwrap();
    expect(scratch.result?.standardTransparentCount).toBe(0);

    // SLW-only scene where Rust cull summary counts the 1 visible SLW row (`visibleTransparentCount=1`):
    // standardTransparentCount stays 0 while waterSlwCount === 1!
    const slwOnly = new KernelSceneObjects();
    slwOnly.begin();
    slwOnly.update(
      {
        entityId: 20,
        meshKey: 'water',
        materialKey: 'slw',
        worldMatrix: translationMatrix(0, 0, 0),
      },
      1 as MeshId,
      2 as MaterialId,
      { boundsMin: [-2, -0.1, -2], boundsMax: [2, 0.1, 2] },
      OBJ_FLAG_VISIBLE | OBJ_FLAG_FRUSTUM_CULLED | OBJ_FLAG_TRANSPARENT,
      2550,
      0,
      false,
    );
    const cullSlwSummary = {
      cull: () =>
        ok({
          cullId: 1 as CullId,
          candidateCount: 1,
          visibleOpaqueCount: 0,
          visibleMaskedCount: 0,
          visibleTransparentCount: 1,
          visibleShadowCasterCount: 0,
          visibleBoundsMin: [0, 0, 0] as const,
          visibleBoundsMax: [0, 0, 0] as const,
          visibleLights: [],
        }),
    };
    runStandardFrameCulls(
      cullSlwSummary,
      true,
      false,
      0,
      [],
      [],
      new Uint32Array(0),
      infRevZCam,
      undefined,
      {
        rootObjects: slwOnly,
        sceneSources: [],
        externalHasTransparent: false,
        hasWaterSlw: true,
        customTransparentCount: 0,
        fallbackTransparentCount: 0,
        scratch,
      },
    ).unwrap();
    expect(scratch.result?.waterSlwCount).toBe(1);
    expect(scratch.result?.standardTransparentCount).toBe(0);
    expect(shouldRenderWaterSlwPass({ visibleTranslucencyCounts: scratch.result }, true)).toBe(
      true,
    );
    expect(
      shouldRenderStandardTransparentPass({
        hasTransparent: true,
        visibleTranslucencyCounts: scratch.result,
        customTransparentDraws: [],
      }),
    ).toBe(false);
  });
});
