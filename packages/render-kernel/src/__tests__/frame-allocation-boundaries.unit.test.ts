import {
  buildStandardTopologyKey,
  encodeFeatureTopologyKey,
  FALLBACK_SCENE_UBO_FLOATS,
  type KernelStandardCameraInput,
  type KernelStandardFrameInput,
  type KernelStandardGraphTopology,
  type KernelStandardLightInput,
  type KernelStandardPipelineFrame,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packFallbackSceneUniform,
  packSkinUniformTaskBytes,
  SKIN_UNIFORM_TASK_BYTE_LENGTH,
  SKIN_UNIFORM_TASK_MAX_JOINTS,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { FrameRecorder } from '../command-stream.js';
import { ok } from '../errors.js';
import { KernelGraphCache } from '../graph/cache.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { DynamicTextureId, MeshId, ShaderProgramId, TextureId } from '../handles.js';
import { KernelStandardSceneRenderer } from '../pipeline/standard-renderer.js';
import type { StandardRendererPassHost } from '../pipeline/standard-renderer-pass-host.js';
import { writeUnjitteredViewUniformSlice } from '../pipeline/standard-renderer-resources.js';
import {
  buildStandardTopologyMemoInput,
  buildStandardTopologyMemoSignature,
  StandardTopologyMemoizer,
} from '../pipeline/standard-topology-memo.js';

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
  let failNextSubmit = false;
  return {
    setFailNextSubmit(value: boolean) {
      failNextSubmit = value;
    },
    kernel: {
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
        return ok({ cullId: nextCull++, visibleCount: 4, totalCount: 4 });
      },
      submitFrame() {
        if (failNextSubmit) {
          failNextSubmit = false;
          return {
            ok: false as const,
            error: {
              code: 'kernel-submit-failed' as const,
              where: 'mock',
              expected: 'ok',
              actual: 'injected failure',
            },
          };
        }
        submitCount += 1;
        return ok({
          frameId: submitCount,
          sceneRevision: 1,
          status: 'ready' as const,
          submittedPassCount: 1,
          mergedPassCount: 0,
          submittedDrawCount: 4,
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
    },
  };
}

describe('Frame recording and uniform packing boundaries', () => {
  it('derives KernelGraphCache activeKey from one authority and isolates variants, LRU, and invalidation', () => {
    const cache = new KernelGraphCache();
    let compiles = 0;
    const run = (name: string, w: number, h: number, topo: string) =>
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

    expect(cache.stats().activeKey).toBeUndefined();
    expect(run('a', 540, 960, 'b|c').ok).toBe(true);
    expect(compiles).toBe(1);
    expect(cache.stats().activeKey).toBe('a|540x960|b|c');
    expect(run('a', 540, 960, 'b|c').ok).toBe(true);
    expect(compiles).toBe(1);
    expect(cache.stats().cacheHits).toBe(1);
    // Same table, different variants (topology / dimensions / pipeline name).
    expect(run('a', 540, 960, 'b|d').ok).toBe(true);
    expect(compiles).toBe(2);
    expect(run('a', 270, 960, 'b|d').ok).toBe(true);
    expect(compiles).toBe(3);
    expect(run('alt', 270, 960, 'b|d').ok).toBe(true);
    expect(compiles).toBe(4);
    expect(cache.stats().activeKey).toBe('alt|270x960|b|d');
    // Returning to an earlier cached entry hits LRU without recompiling and updates activeKey.
    expect(run('a', 540, 960, 'b|c').ok).toBe(true);
    expect(compiles).toBe(4);
    expect(cache.stats().activeKey).toBe('a|540x960|b|c');
    // Fill past MAX_CACHED_GRAPHS (16) and confirm oldest entry is evicted.
    for (let i = 0; i < 16; i++) {
      expect(run('evict', 64 + i, 64, 't').ok).toBe(true);
    }
    const beforeEvictRecompile = compiles;
    expect(run('a', 540, 960, 'b|d').ok).toBe(true);
    expect(compiles).toBe(beforeEvictRecompile + 1);
    cache.invalidate();
    expect(cache.stats().activeKey).toBeUndefined();
    expect(run('a', 540, 960, 'b|c').ok).toBe(true);
    expect(compiles).toBe(beforeEvictRecompile + 2);
  });

  it('produces byte-identical skin uniform task buffers with and without companion views', () => {
    const jointsPartial = new Float32Array(3 * 16 + 7);
    for (let i = 0; i < jointsPartial.length; i++) jointsPartial[i] = i * 0.25 - 4;
    const jointsOverflow = new Float32Array((SKIN_UNIFORM_TASK_MAX_JOINTS + 4) * 16);
    for (let i = 0; i < jointsOverflow.length; i++) jointsOverflow[i] = (i % 97) * 0.125;

    for (const [label, joints, inLocal] of [
      ['empty', undefined, false],
      ['short', new Float32Array(8), true],
      ['partial', jointsPartial, true],
      ['partial-world', jointsPartial, false],
      ['overflow', jointsOverflow, true],
    ] as const) {
      const refBytes = new Uint8Array(SKIN_UNIFORM_TASK_BYTE_LENGTH).fill(0xaa);
      const optBytes = new Uint8Array(SKIN_UNIFORM_TASK_BYTE_LENGTH).fill(0x55);
      const optF32 = new Float32Array(
        optBytes.buffer,
        optBytes.byteOffset,
        SKIN_UNIFORM_TASK_MAX_JOINTS * 16,
      );
      const optU32 = new Uint32Array(
        optBytes.buffer,
        optBytes.byteOffset + SKIN_UNIFORM_TASK_MAX_JOINTS * 64,
        4,
      );
      const refOut = packSkinUniformTaskBytes(refBytes, joints, inLocal);
      const optOut = packSkinUniformTaskBytes(optBytes, joints, inLocal, optF32, optU32);
      expect(Array.from(optOut), label).toEqual(Array.from(refOut));
    }
  });

  it('produces byte-identical fallback scene uniforms with and without outU32 view', () => {
    const lights: KernelStandardLightInput[] = [
      {
        id: 1,
        kind: 'directional',
        direction: [-0.3, -0.8, -0.4],
        color: [1, 0.95, 0.9],
        intensity: 2.5,
        castShadow: true,
        cascadeCount: 1,
        lightingChannels: 0b101,
      },
      {
        id: 2,
        kind: 'point',
        position: [1, 2, -3],
        range: 12,
        color: [0.5, 0.7, 1],
        intensity: 4,
        lightingChannels: 0b011,
      },
      {
        id: 3,
        kind: 'rect',
        position: [0, 4, 0],
        direction: [1, 0, 0],
        range: 1.5,
        rectHalfHeight: [0, 1, 0, 0.75],
        color: [1, 1, 0.8],
        intensity: 3,
        lightingChannels: 0b111,
      },
    ];
    const input = {
      width: 540,
      height: 960,
      camera: makeCamera([1, 3, 10]),
      lights,
      fog: { mode: 'exp' as const, color: [0.5, 0.6, 0.7] as const, density: 0.01 },
    } as Omit<KernelStandardFrameInput, 'objects'>;

    const refF32 = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
    const optF32 = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
    const optU32 = new Uint32Array(optF32.buffer, optF32.byteOffset, optF32.length);
    const shadow = {
      hasShadow: true,
      shadowMapSize: 512,
      spotShadowSlots: [{ lightIndex: 1, slot: 1 }],
      clusterMeta: {
        active: true,
        width: 1024,
        height: 4,
        gridX: 16,
        gridY: 9,
        gridZ: 24,
        dirCount: 1,
        near: 0.1,
        far: 200,
        logFarOverNear: Math.log(2000),
        viewportWidth: 540,
        viewportHeight: 960,
        gridWordOffset: 16,
        indexWordOffset: 128,
        dirWordOffset: 256,
      },
    };
    packFallbackSceneUniform(refF32, input, [0.1, 0.2, 0.3], shadow);
    packFallbackSceneUniform(optF32, input, [0.1, 0.2, 0.3], shadow, optU32);
    expect(Array.from(new Uint32Array(optF32.buffer))).toEqual(
      Array.from(new Uint32Array(refF32.buffer)),
    );
  });

  it('matches StandardTopologyMemoizer across fixed scale, negative floats, dynamic feature keys, and in-place mutations', () => {
    const memo = new StandardTopologyMemoizer();
    const host = {
      supportsCompute: true,
      supportsStorageTexture: true,
      unfoggedOpaqueMaterials: new Set<number>(),
    } as unknown as StandardRendererPassHost;
    let dyn = 'v1';
    const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'dyn',
      stage: 'after-opaque',
      topologyKey: () => dyn,
      install: () => ok(undefined),
    };
    const disabledFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'off',
      stage: 'post-process',
      enabled: false,
      topologyKey: () => {
        throw new Error('disabled feature must not be queried');
      },
      install: () => ok(undefined),
    };
    const viewport: [number, number, number, number] = [-10, 0.5, 540, 960];
    const outputColorFormats: GPUTextureFormat[] = ['rgba8unorm', 'rgba16float'];
    const input = {
      width: 540,
      height: 960,
      renderScale: 0.75,
      fixedSceneScale: true,
      backgroundBlurriness: 0.25,
      backgroundIntensity: 1.5,
      camera: {
        ...makeCamera(),
        viewport,
        outputEffects: { temperature: 5200, tint: -0.15, saturation: 1.1, contrast: 0.95 },
      },
      lights: [],
      extraReadbacks: [{ format: 'rgba8unorm' as const }],
    } as unknown as Omit<KernelStandardFrameInput, 'objects'>;
    const makeMemoInput = () =>
      buildStandardTopologyMemoInput(
        host,
        3,
        {
          hasForwardOnlyDeferredMat: false,
          hasFullDeferredContextYMat: false,
          hasDeferredGbufferMat: false,
        },
        input,
        {
          hasShadowLight: true,
          shadowUseStaticLayer: false,
          atlas: { width: 512, height: 512 },
          primaryShadowTileDim: 512,
          spotArrayLayers: 0,
          pointCubeArrayLayers: 0,
        },
        2,
        {
          directTargetOutput: false,
          outputColorFormats,
          hasExternalOutputTarget: false,
        },
        540,
        960,
        true,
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
          supportsHzbOcclusion: true,
          supportsDepth32FloatStencil8: false,
        },
        [feature, disabledFeature],
      );

    let builds = 0;
    const run = () => {
      const mi = makeMemoInput();
      const sig = buildStandardTopologyMemoSignature(mi);
      const hit = memo.match(mi, sig);
      if (hit !== undefined) return hit;
      builds += 1;
      return memo.store(sig, {
        topology: {} as KernelStandardGraphTopology,
        topoKey: `k-${builds}`,
        featureKey: encodeFeatureTopologyKey(
          [feature, disabledFeature],
          {} as KernelStandardGraphTopology,
        ),
      });
    };

    expect(run().topoKey).toBe('k-1');
    expect(run().topoKey).toBe('k-1');
    expect(builds).toBe(1);
    expect(memo.stats().hits).toBe(1);

    dyn = 'v2';
    expect(run().topoKey).toBe('k-2');
    expect(run().topoKey).toBe('k-2');
    expect(builds).toBe(2);

    viewport[0] = -11;
    expect(run().topoKey).toBe('k-3');

    (input.camera.outputEffects as { tint: number }).tint = 0.25;
    expect(run().topoKey).toBe('k-4');

    outputColorFormats[1] = 'bgra8unorm';
    expect(run().topoKey).toBe('k-5');
    expect(builds).toBe(5);

    // Confirm resolve() delegates to the same single-authority path and preserves throw/retry.
    viewport[0] = -12;
    expect(() =>
      memo.resolve(makeMemoInput(), () => {
        builds += 1;
        throw new Error('memo-boom');
      }),
    ).toThrow('memo-boom');
    const retried = memo.resolve(makeMemoInput(), () => {
      builds += 1;
      return {
        topology: {} as KernelStandardGraphTopology,
        topoKey: `k-${builds}`,
        featureKey: encodeFeatureTopologyKey(
          [feature, disabledFeature],
          {} as KernelStandardGraphTopology,
        ),
      };
    });
    expect(retried.topoKey).toBe('k-7');
    expect(memo.stats().misses).toBe(6);
  });

  it('preserves buildStandardTopologyKey output across deferred, forward, SSAO scale, and lens options', () => {
    const built = buildStandardTopologyKey(
      {
        width: 540,
        height: 960,
        camera: {
          ...makeCamera(),
          bloom: { enabled: true, threshold: 0.8 },
          lensFlare: { enabled: true, intensity: 0.4, portable: true },
          motionBlur: { shutterAngle: 180, maxRadiusPixels: 16 },
        },
        lights: [],
        forwardFullDepthSsao: { enabled: true, method: 'gtao', levels: 2, downsample: true },
        forwardSsaoScale: 0.5,
        extraReadbacks: [{ format: 'rgba8unorm' }],
      } as Omit<KernelStandardFrameInput, 'objects'>,
      {
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        headless: false,
        supportsScene4Bgl: true,
        supportsCompute: true,
        hasShadowLight: false,
        shadowAtlasDim: 512,
        shadowAtlasHeight: 512,
        primaryShadowTileDim: 512,
        hasTransparent: false,
        hasDebugLines: false,
        hasUiOverlay: false,
        directTargetOutput: false,
        outputColorFormats: [],
        hasExternalOutputTarget: false,
        hasExternalDepthTarget: false,
        hasBackgroundTexture: false,
        hasStencil: false,
        supportsDepth32FloatStencil8: false,
        hasTransmission: false,
        hasContactShadow: false,
        hasOpaqueDepthSnapshot: false,
        hasOpaqueColorSnapshot: false,
        hasPlanarReflectionInline: false,
      },
      [],
    );
    expect(built.topology.forwardFullDepthSsao).toBe(true);
    expect(built.topology.forwardGtao).toBe(true);
    expect(built.topology.forwardAoLevels).toBe(2);
    expect(built.topology.forwardSsaoScale).toBe(0.5);
    expect(built.topology.hasLensFlare).toBe(true);
    expect(built.topology.lensFlarePortable).toBe(true);
    expect(built.topology.hasMotionBlur).toBe(true);
    expect(built.topology.extraReadbackFormats).toEqual(['rgba8unorm']);
    expect(built.topology.prepassMode).toBe('single-sample');
    expect(built.topology.forwardPrepassDepth).toBe(true);
  });

  it('writes unjittered view uniform slice only when enabled needsOutputDepth feature exists', () => {
    const rec = new FrameRecorder(256);
    const f32 = new Float32Array(20);
    f32[0] = 7;
    const bytes = new Uint8Array(f32.buffer);
    const scratch = new Float32Array(16);
    const unjit = new Float32Array(16);
    unjit[0] = 99;
    const out: { unjitteredViewUniformOffset?: number; unjitteredViewUniformLength?: number } = {};

    writeUnjitteredViewUniformSlice(
      unjit,
      [{ enabled: false, needsOutputDepth: true }],
      f32,
      bytes,
      scratch,
      rec,
      out,
    );
    expect(out.unjitteredViewUniformOffset).toBeUndefined();
    expect(out.unjitteredViewUniformLength).toBeUndefined();

    writeUnjitteredViewUniformSlice(
      unjit,
      [{ enabled: true, needsOutputDepth: true }],
      f32,
      bytes,
      scratch,
      rec,
      out,
    );
    expect(out.unjitteredViewUniformOffset).toBe(0);
    expect(out.unjitteredViewUniformLength).toBe(bytes.byteLength);
    expect(f32[0]).toBe(7);
  });

  it('handles multi-view alternation, submit failure, and recovery without poisoning topology memo', () => {
    const { kernel, setFailNextSubmit } = createMockKernel(true);
    const created = KernelStandardSceneRenderer.create(kernel as never, {
      width: 540,
      height: 960,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      headless: false,
      supportsScene4Bgl: true,
      supportsCompute: true,
      shadowMapSize: 512,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const renderer = created.value;

    const r1 = renderer.renderCompositeFrame({
      width: 540,
      height: 960,
      camera: makeCamera([0, 3, 12]),
      lights: [],
      fallbackDraws: [],
      elapsedSeconds: 0.1,
      deltaSeconds: 1 / 60,
    });
    expect(r1.ok).toBe(true);

    setFailNextSubmit(true);
    const rFail = renderer.renderCompositeFrame({
      width: 256,
      height: 256,
      outputTextureId: 999 as TextureId,
      camera: makeCamera([0, 1, 5], true),
      lights: [],
      fallbackDraws: [],
      elapsedSeconds: 0.2,
      deltaSeconds: 1 / 60,
    });
    expect(rFail.ok).toBe(false);

    const rRecover = renderer.renderCompositeFrame({
      width: 540,
      height: 960,
      camera: makeCamera([1, 3, 11]),
      lights: [],
      fallbackDraws: [],
      elapsedSeconds: 0.3,
      deltaSeconds: 1 / 60,
    });
    expect(rRecover.ok).toBe(true);
    // Scene 4-BGL instances must not eagerly allocate Uniform-fallback U32 views.
    const passes = (renderer as unknown as { passes: { fallbackSceneUboU32?: Uint32Array } })
      .passes;
    expect(passes.fallbackSceneUboU32).toBeUndefined();
    renderer.dispose();
  });

  it('keeps fallback unskinned paths free of skin scratch allocations while preserving skinned parity', () => {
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
    const identity = new Float32Array(16);
    identity[0] = identity[5] = identity[10] = identity[15] = 1;
    const rigid = {
      layerMask: 0xffff_ffff,
      lightingChannels: 1,
      entityOrder: 0,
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
      baseColor: [0.5, 0.5, 0.5, 1] as const,
      emissive: [0, 0, 0] as const,
      roughness: 0.5,
      metallic: 0,
      worldMatrix: identity,
      castShadow: false,
      receiveShadow: true,
      uniformStandardOnly: true,
    };
    const rRigid = renderer.renderCompositeFrame({
      width: 540,
      height: 960,
      camera: makeCamera(),
      lights: [],
      fallbackDraws: [rigid],
      elapsedSeconds: 0.1,
      deltaSeconds: 1 / 60,
    });
    expect(rRigid.ok).toBe(true);
    const passes = (renderer as unknown as { passes: { fallbackSceneUboU32?: Uint32Array } })
      .passes;
    expect(passes.fallbackSceneUboU32).toBeDefined();
    // Transitioning to a skinned draw on the next frame lazily initializes and succeeds.
    const rSkinned = renderer.renderCompositeFrame({
      width: 540,
      height: 960,
      camera: makeCamera(),
      lights: [],
      fallbackDraws: [
        rigid,
        {
          ...rigid,
          entityOrder: 1,
          meshId: 2 as MeshId,
          skinned: true,
          skinJoints: identity,
          uniformStandardOnly: false,
        },
      ],
      elapsedSeconds: 0.2,
      deltaSeconds: 1 / 60,
    });
    expect(rSkinned.ok).toBe(true);
    renderer.dispose();
  });
});
