import type {
  KernelStandardCameraInput,
  KernelStandardFrameInput,
  KernelStandardGraphTopology,
  KernelStandardPipelineFrame,
  KernelUniformFallbackDraw,
} from '@forgeax/engine-shader/kernel-frame';
import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import { ok } from '../errors.js';
import { KernelGraphCache } from '../graph/cache.js';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { DynamicTextureId, MeshId, ShaderProgramId, TextureId } from '../handles.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import {
  StandardClusterLightingController,
  selectStandardFallbackDraws,
} from '../pipeline/standard-renderer-cluster.js';
import type { StandardRendererPassHost } from '../pipeline/standard-renderer-pass-host.js';
import {
  buildStandardTopologyMemoInput,
  StandardTopologyMemoizer,
} from '../pipeline/standard-topology-memo.js';
import { csmShadowPlugin } from '../plugins/csm-shadow.js';

function createMockKernel(supportsScene4Bgl: boolean) {
  let nextId = 100;
  let nextCull = 1;
  const recorder = new FrameRecorder(1024);
  const assets = {
    createBuffer: () => ok(nextId++),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createTexture: () => ok(nextId++),
    uploadTexture: () => ok(undefined),
    destroyTexture: () => ok(undefined),
    createDynamicTexture: () => ok(nextId++ as DynamicTextureId),
    uploadDynamicTexture: () => ok(undefined),
    destroyDynamicTexture: () => ok(undefined),
    createSampler: () => ok(nextId++),
    destroySampler: () => ok(undefined),
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createMesh: () => ok(nextId++ as MeshId),
    destroyMesh: () => ok(undefined),
    createMaterial: () => ok(nextId++),
    updateMaterialParams: () => ok(undefined),
    destroyMaterial: () => ok(undefined),
    createSceneObject: () => ok(nextId++),
    destroySceneObject: () => ok(undefined),
    setSceneShadowArrays: () => {},
    setForwardScreenSkylight: () => {},
    setForwardScreenPrefilter: () => {},
    writeUniformBuffer: () => ok(undefined),
    writeStorageBuffer: () => ok(undefined),
  };
  let submitCount = 0;
  let lastCmdWords = 0;
  let lastUniformBytes = 0;
  const kernel = {
    assets,
    supportsScene4Bgl,
    supportsCompute: supportsScene4Bgl,
    supportsStorageTexture: supportsScene4Bgl,
    supportsCubeArrayDepth: supportsScene4Bgl,
    supportsUniformShadowGather: !supportsScene4Bgl,
    prefersSpecializedOpaquePbr: !supportsScene4Bgl,
    float16Filterable: true,
    r16floatRenderable: true,
    rg16floatRenderable: true,
    rgba16floatRenderable: true,
    hdrFormat: 'rgba16float' as const,
    outputFormat: 'rgba8unorm' as const,
    bloomFormat: 'rgba16float' as const,
    hasSceneReflectionBindings: false,
    maxColorAttachmentBytesPerSample: 64,
    beginFrame() {
      recorder.reset();
      return ok(recorder);
    },
    cull() {
      return ok({ cullId: nextCull++, visibleCount: 8, totalCount: 8 });
    },
    submitFrame(rec: FrameRecorder) {
      submitCount += 1;
      lastCmdWords = rec.commandWordLength;
      lastUniformBytes = rec.uniformDataSlice.byteLength;
      return ok({
        frameId: submitCount,
        sceneRevision: 1,
        status: 'ready' as const,
        submittedPassCount: 1,
        mergedPassCount: 0,
        submittedDrawCount: 8,
        submittedIndirectCount: 0,
        pendingPipelineCount: 0,
        firstMissingObjectId: 0,
        firstMissingSubmesh: 0,
        poolTextureCount: 0,
        poolAllocations: 0,
        poolReuses: 0,
        resolvedPhysicalCommands: new Uint32Array(0),
        submittedBitmap: new Uint32Array(0),
      });
    },
    commitSceneDelta: () => ok(undefined),
  };
  return { kernel, stats: () => ({ submitCount, lastCmdWords, lastUniformBytes }) };
}

function makeCamera(
  pos: readonly [number, number, number] = [0, 3, 12],
  ortho = false,
): KernelStandardCameraInput {
  const view = kernelMat4LookAt(pos, [0, 0, 0], [0, 1, 0], new Float32Array(16));
  const proj = ortho
    ? new Float32Array([0.1, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 0.01, 0, 0, 0, 0.5, 1])
    : kernelMat4Perspective(Math.PI / 3, 540 / 960, 0.1, 200, new Float32Array(16));
  const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
  return {
    position: pos,
    view,
    proj,
    viewProj,
    near: 0.1,
    far: 200,
    ...(ortho ? { projection: 'orthographic' as const } : {}),
  };
}

function makeDraw(
  index: number,
  overrides: Partial<KernelUniformFallbackDraw> = {},
): KernelUniformFallbackDraw {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  m[12] = (index % 5) - 2;
  m[14] = -index;
  return {
    layerMask: 0xffff_ffff,
    lightingChannels: 1,
    entityOrder: index,
    meshId: 1 as MeshId,
    indexCount: 36,
    vertexCount: 24,
    isUint32Index: false,
    firstIndex: 0,
    baseVertex: 0,
    firstVertex: 0,
    transparent: false,
    depthWrite: true,
    depthTest: true,
    masked: false,
    baseColor: [0.6, 0.4, 0.3, 1],
    emissive: [0, 0, 0],
    roughness: 0.5,
    metallic: 0,
    worldMatrix: m,
    castShadow: true,
    receiveShadow: true,
    uniformStandardOnly: true,
    ...overrides,
  };
}

describe('Frame recording allocation regressions', () => {
  it('creates an independent fast-property PipelineFramePayload per frame and preserves deferred reads of frame-owned fields', () => {
    const { kernel } = createMockKernel(false);
    const created = KernelStandardSceneRenderer.create(kernel as never, {
      width: 540,
      height: 960,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      headless: false,
      supportsScene4Bgl: false,
      supportsCompute: false,
      shadowMapSize: 512,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const renderer = created.value;
    mountRenderPluginsSync(renderer.slots, [csmShadowPlugin]);
    const captured: KernelStandardPipelineFrame[] = [];
    const observer: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'frame-observer',
      stage: 'before-opaque',
      install(builder) {
        return builder.addRasterPass('frame-observer', {
          when(frame) {
            captured.push(frame);
            return false;
          },
          colorAttachments: [],
          prepare() {},
          encode() {},
        });
      },
    };
    renderer.registerFeature(observer);

    const cam1 = makeCamera([0, 2, 10]);
    const cam2 = makeCamera([4, 5, 14]);
    const lights1 = [
      {
        id: 1,
        kind: 'directional' as const,
        direction: [-0.3, -0.8, -0.4] as const,
        color: [1, 1, 1] as const,
        intensity: 2,
        castShadow: true,
        cascadeCount: 1,
      },
    ];
    const draws32 = Array.from({ length: 32 }, (_, i) => makeDraw(i));
    const draws4 = draws32.slice(0, 4);

    const r1 = renderer.renderCompositeFrame({
      width: 540,
      height: 960,
      camera: cam1,
      lights: lights1,
      fallbackDraws: draws32,
      elapsedSeconds: 1,
      deltaSeconds: 1 / 60,
    });
    expect(r1.ok, r1.ok ? '' : JSON.stringify(r1.error)).toBe(true);

    // Interleave an offscreen RT pass with no shadow casters and different extent.
    const rNested = renderer.renderCompositeFrame({
      width: 256,
      height: 256,
      outputTextureId: 999 as TextureId,
      camera: makeCamera([0, 1, 5], true),
      lights: [],
      fallbackDraws: [],
      elapsedSeconds: 1.5,
      deltaSeconds: 1 / 60,
    });
    expect(rNested.ok, rNested.ok ? '' : JSON.stringify(rNested.error)).toBe(true);

    const r2 = renderer.renderCompositeFrame({
      width: 320,
      height: 480,
      camera: cam2,
      lights: [],
      fallbackDraws: draws4,
      elapsedSeconds: 2,
      deltaSeconds: 1 / 60,
    });
    expect(r2.ok, r2.ok ? '' : JSON.stringify(r2.error)).toBe(true);

    expect(captured.length).toBe(3);
    const [f1, fOff, f2] = captured as [
      KernelStandardPipelineFrame,
      KernelStandardPipelineFrame,
      KernelStandardPipelineFrame,
    ];
    expect(f1).not.toBe(fOff);
    expect(f1).not.toBe(f2);
    expect(Object.keys(f1).length).toBeGreaterThan(0);
    expect(Object.keys(fOff)).toEqual(Object.keys(f1));
    expect(Object.keys(f2)).toEqual(Object.keys(f1));
    expect(f1.width).toBe(540);
    expect(f1.height).toBe(960);
    expect(f1.camera).toBe(cam1);
    expect(f1.lights).toBe(lights1);
    expect(f1.elapsedSeconds).toBe(1);
    expect(f1.hasShadowLight).toBe(true);
    expect(f1.renderShadowPass).toBe(true);
    expect(f1.cascadeCount).toBeGreaterThan(0);
    // Fallback uniform-gles mode shares frozen empty shadow cull IDs when scene 4-BGL is off.
    expect(f1.shadowCullIds.length).toBe(0);
    expect(Object.isFrozen(f1.shadowCullIds)).toBe(true);
    // `fallbackDraws` is the pre-existing synchronous renderer scratch array (not owned by the payload).
    expect(f1.fallbackDraws).toBe(f2.fallbackDraws);
    expect(f1.fallbackDraws.length).toBe(4);
    expect(fOff.width).toBe(256);
    expect(fOff.elapsedSeconds).toBe(1.5);
    expect(fOff.hasShadowLight).toBe(false);
    expect(fOff.shadowCullIds.length).toBe(0);
    expect(f2.width).toBe(320);
    expect(f2.height).toBe(480);
    expect(f2.camera).toBe(cam2);
    expect(f2.elapsedSeconds).toBe(2);
    expect(f2.hasShadowLight).toBe(false);
    expect(f2.shadowCullIds.length).toBe(0);
    // Prototype carries no mutable cross-frame state fields.
    const protoKeys = Object.keys(Object.getPrototypeOf(f1));
    expect(protoKeys).toEqual([]);
    renderer.dispose();
  });

  it('sorts fallback draws stably across both <=64 insertion sort and >64 TimSort paths', () => {
    for (const count of [12, 80]) {
      for (const ortho of [false, true]) {
        const cam = makeCamera([0, 0, 0], ortho);
        const draws: KernelUniformFallbackDraw[] = [];
        for (let i = 0; i < count; i++) {
          const isTrans = i % 7 === 0;
          draws.push(
            makeDraw(i, {
              transparent: isTrans,
              depthWrite: !isTrans && i % 3 !== 0,
              masked: !isTrans && i % 5 === 0,
              entityOrder: i % 4,
            }),
          );
        }
        // Reverse Z values slightly with duplicate depths to exercise tie-breaking.
        const d0 = draws[0] as KernelUniformFallbackDraw;
        const d1 = draws[1] as KernelUniformFallbackDraw;
        d1.worldMatrix[14] = d0.worldMatrix[14] as number;
        const visible: KernelUniformFallbackDraw[] = [];
        const transparent: KernelUniformFallbackDraw[] = [];
        selectStandardFallbackDraws(draws, cam, visible, transparent, () => 1 as ShaderProgramId);
        expect(visible.length).toBe(draws.length);
        // Verify opaque section precedes transparent section and respects depthWrite then masked.
        const firstTrans = visible.findIndex((d) => d.transparent);
        const opaque = firstTrans === -1 ? visible : visible.slice(0, firstTrans);
        for (let i = 1; i < opaque.length; i++) {
          const prev = opaque[i - 1] as KernelUniformFallbackDraw;
          const cur = opaque[i] as KernelUniformFallbackDraw;
          const pWrite = prev.depthWrite === false ? 1 : 0;
          const cWrite = cur.depthWrite === false ? 1 : 0;
          expect(cWrite).toBeGreaterThanOrEqual(pWrite);
          if (pWrite === cWrite) {
            const pMask = prev.masked === true ? 1 : 0;
            const cMask = cur.masked === true ? 1 : 0;
            expect(cMask).toBeGreaterThanOrEqual(pMask);
          }
        }
      }
    }
  });

  it('invalidates StandardTopologyMemoizer.resolve on viewport/output format changes and retries after throw', () => {
    const memo = new StandardTopologyMemoizer();
    const host = {
      supportsCompute: false,
      supportsStorageTexture: false,
      unfoggedOpaqueMaterials: new Set<number>(),
    } as unknown as StandardRendererPassHost;
    const viewport: [number, number, number, number] = [0, 0, 540, 960];
    const outputColorFormats: GPUTextureFormat[] = ['rgba8unorm'];
    const input = {
      width: 540,
      height: 960,
      camera: { ...makeCamera(), viewport },
      lights: [],
    } as unknown as Omit<KernelStandardFrameInput, 'objects'>;
    const sh = {
      hasShadowLight: false,
      shadowUseStaticLayer: false,
      atlas: { width: 512, height: 512 },
      primaryShadowTileDim: 512,
      spotArrayLayers: 0,
      pointCubeArrayLayers: 0,
    };
    const directCfg = {
      directTargetOutput: false,
      outputColorFormats,
      hasExternalOutputTarget: false,
    };
    let builds = 0;
    const run = (shouldThrow = false) => {
      const memoInput = buildStandardTopologyMemoInput(
        host,
        1,
        {
          hasForwardOnlyDeferredMat: false,
          hasFullDeferredContextYMat: false,
          hasDeferredGbufferMat: false,
        },
        input,
        sh,
        0,
        directCfg,
        540,
        960,
        false,
        false,
        'rgba8unorm',
        false,
        'rgba16float',
        undefined,
        undefined,
        {
          hasDebugLines: false,
          hasUiOverlay: false,
          hasOpaqueDepthSnapshot: false,
          hasOpaqueColorSnapshot: false,
          hasPlanarReflectionInline: false,
          supportsHzbOcclusion: false,
          supportsDepth32FloatStencil8: false,
        },
        [],
      );
      return memo.resolve(memoInput, () => {
        builds += 1;
        if (shouldThrow) throw new Error('boom');
        return {
          topology: {} as KernelStandardGraphTopology,
          topoKey: `build-${builds}`,
          featureKey: '',
        };
      });
    };

    expect(run().topoKey).toBe('build-1');
    expect(run().topoKey).toBe('build-1');
    expect(builds).toBe(1);
    viewport[2] = 270;
    expect(run().topoKey).toBe('build-2');
    outputColorFormats.push('rgba16float');
    expect(run().topoKey).toBe('build-3');
    outputColorFormats.pop();
    expect(() => {
      viewport[3] = 480;
      run(true);
    }).toThrow('boom');
    expect(run(false).topoKey).toBe('build-5');

    // Optional-field short-circuits must preserve canonical equality with explicit defaults
    // (no splits/redundant rebuilds) and still invalidate on non-default transitions.
    const camMutable = input.camera as unknown as Record<string, unknown>;
    const inpMutable = input as unknown as Record<string, unknown>;
    const prevKey = run(false).topoKey;
    camMutable.viewport = undefined;
    expect(run(false).topoKey).not.toBe(prevKey);
    const kBase = run(false).topoKey;
    const buildsBase = builds;
    camMutable.sampleCount = 1;
    camMutable.clearColorOp = '';
    camMutable.motionBlur = {};
    inpMutable.forwardSsaoScale = 1;
    inpMutable.snapshotCopies = [];
    inpMutable.extraReadbacks = [];
    inpMutable.backgroundBlurriness = undefined;
    expect(run(false).topoKey).toBe(kBase);
    expect(builds).toBe(buildsBase);

    camMutable.bloom = { enabled: true, quality: 'high', threshold: 1 };
    const kBloom = run(false).topoKey;
    expect(kBloom).not.toBe(kBase);
    expect(run(false).topoKey).toBe(kBloom);
    camMutable.bloom = undefined;
    const kAfterBloom = run(false).topoKey;
    expect(kAfterBloom).not.toBe(kBloom);
    inpMutable.fog = { mode: 'exp', color: [1, 1, 1], density: 0.01 };
    const kFog = run(false).topoKey;
    expect(kFog).not.toBe(kAfterBloom);
    inpMutable.fog = undefined;
    const kAfterFog = run(false).topoKey;
    expect(kAfterFog).not.toBe(kFog);
    inpMutable.extraReadbacks = [{ format: 'rgba8unorm' }];
    const kRb = run(false).topoKey;
    expect(kRb).not.toBe(kAfterFog);
    inpMutable.extraReadbacks = undefined;
    expect(run(false).topoKey).not.toBe(kRb);
  });

  it('handles zero-intensity shadow lights and varying shadow caster counts cleanly', () => {
    const { kernel } = createMockKernel(false);
    const created = KernelStandardSceneRenderer.create(kernel as never, {
      width: 540,
      height: 960,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      headless: false,
      supportsScene4Bgl: false,
      supportsCompute: false,
      shadowMapSize: 512,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const renderer = created.value;
    const cam = makeCamera();
    for (const casterCount of [0, 1, 2, 4, 8]) {
      const draws = Array.from({ length: Math.max(1, casterCount) }, (_, i) =>
        makeDraw(i, { castShadow: i < casterCount }),
      );
      const res = renderer.renderCompositeFrame({
        width: 540,
        height: 960,
        camera: cam,
        lights: [
          {
            id: 1,
            kind: 'directional',
            direction: [-0.4, -0.8, -0.45],
            color: [1, 1, 1],
            intensity: 0,
            castShadow: casterCount > 0,
          },
        ],
        fallbackDraws: draws,
        elapsedSeconds: casterCount / 60,
        deltaSeconds: 1 / 60,
        shadowCastersRevision: casterCount + 1,
      });
      expect(res.ok).toBe(true);
    }
    renderer.dispose();
  });

  it('detects fallback cluster updates on subtle position shifts', () => {
    let uploads = 0;
    const host = {
      supportsScene4Bgl: false,
      assets: {
        createDynamicTexture: () => ok(42 as DynamicTextureId),
        uploadDynamicTexture: () => {
          uploads += 1;
          return ok(undefined);
        },
        destroyDynamicTexture: () => ok(undefined),
      },
    } as unknown as StandardRendererPassHost;
    const ctrl = new StandardClusterLightingController(host);
    const cam = makeCamera();
    const lights = [
      {
        id: 1,
        kind: 'point' as const,
        position: [1, 2, 3] as const,
        range: 10,
        color: [1, 1, 1] as const,
        intensity: 4,
      },
    ];
    ctrl.updateForFrame({ width: 540, height: 960, camera: cam, lights }, 540, 960);
    ctrl.uploadFallbackTexture(lights);
    expect(uploads).toBe(1);
    ctrl.uploadFallbackTexture(lights);
    expect(uploads).toBe(1);
    const shifted = [
      {
        id: 1,
        kind: 'point' as const,
        position: [1.01, 2, 3] as const,
        range: 10,
        color: [1, 1, 1] as const,
        intensity: 4,
      },
    ];
    ctrl.updateForFrame({ width: 540, height: 960, camera: cam, lights: shifted }, 540, 960);
    ctrl.uploadFallbackTexture(shifted);
    expect(uploads).toBe(2);
    ctrl.dispose();
  });

  it('hits KernelGraphCache on matching keys, recompiles on any key change, and resets on invalidate', () => {
    const cache = new KernelGraphCache();
    let compiles = 0;
    const compile = (name: string, w: number, h: number, topo: string) =>
      cache.getOrCompileLazy(
        name,
        () => ({
          name,
          build: () => {
            compiles += 1;
            return ok(undefined);
          },
        }),
        [],
        w,
        h,
        topo,
      );

    const first = compile('standard', 540, 960, 't0');
    expect(first.ok).toBe(true);
    expect(compiles).toBe(1);
    expect(compile('standard', 540, 960, 't0').ok).toBe(true);
    expect(compiles).toBe(1);
    expect(compile('standard', 540, 960, 't1').ok).toBe(true);
    expect(compiles).toBe(2);
    expect(compile('standard', 270, 960, 't1').ok).toBe(true);
    expect(compiles).toBe(3);
    expect(compile('custom', 270, 960, 't1').ok).toBe(true);
    expect(compiles).toBe(4);
    cache.invalidate();
    expect(compile('custom', 270, 960, 't1').ok).toBe(true);
    expect(compiles).toBe(5);
  });
});
