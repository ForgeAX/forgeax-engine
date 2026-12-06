import {
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  BoxGeometry,
  DataTexture,
  FrontSide,
  Group,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  RGBAFormat,
  Scene,
} from 'three/src/Three.Core.js';
import { describe, expect, it, vi } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { ThreeDirectKernelHost } from '../direct/direct-renderer-host';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';
import { MeshStandardNodeMaterial } from '../index';
import { color, texture } from '../tsl';

function createStubbedHeadlessHost(supportsPipelinedAsync: boolean) {
  const host = new ThreeDirectKernelHost({ headless: true });
  const submitAsyncSpy = vi.fn(() =>
    ok({
      frameId: 1,
      sceneRevision: 1,
      status: 'ready',
      submittedPassCount: 1,
      timings: undefined,
    }),
  );
  const submitSyncSpy = vi.fn(() =>
    ok({
      frameId: 1,
      sceneRevision: 1,
      status: 'ready',
      submittedPassCount: 1,
      timings: undefined,
    }),
  );
  const syncSceneSpy = vi.fn(() =>
    ok({
      hasTransparent: false,
      skinnedObjectCount: 0,
      fallbackDraws: [],
      lights: [],
      shadowCasters: [],
      pendingShadowLights: [],
      skipShadowRender: false,
      skipScene4BglDraw: false,
      customOpaqueDraws: [],
      customTransparentDraws: [],
      stats: {
        objectCount: 1,
        triangleCount: 12,
        upserts: 1,
        dirtyTransforms: 0,
        removed: 0,
        sceneRevision: 1,
        fallbackDraws: 0,
        lights: 0,
        skinned: 0,
        transpQueues: 0,
        skipShadow: false,
      },
    }),
  );

  const rendererStub = {
    supportsPipelinedAsync,
    supportsScene4Bgl: true,
    stats: () => ({ framesSubmitted: 0 }),
    submitExternalSceneFrameAsync: submitAsyncSpy,
    renderExternalSceneFrame: submitSyncSpy,
    flushStagedSceneDelta: vi.fn(() => ok(undefined)),
    dispose: vi.fn(),
  };

  const warmSubtreeAssetsSpy = vi.fn(() => 1);
  let retainedRoot: Scene | undefined;
  const hostAny = host as unknown as Record<string, unknown>;
  hostAny.headless = true;
  hostAny.outputFormat = 'rgba8unorm';
  hostAny.hdrFormat = 'rgba16float';
  hostAny.standardRenderer = rendererStub;
  hostAny.sceneSink = {
    syncScene: syncSceneSpy,
    warmSubtreeAssets: warmSubtreeAssetsSpy,
    getRetainedSceneRoot: () => retainedRoot,
    setRetainedSceneRoot: (root: Scene | undefined) => {
      retainedRoot = root;
    },
  };
  hostAny.kernel = { assets: {} };
  hostAny.assetCache = { setFrameTime: vi.fn() };
  hostAny.syncTslPostFeature = vi.fn(() => false);
  hostAny.resolveEnvironmentCube = vi.fn(() => ({}));
  hostAny.syncFogNodeFeature = vi.fn(() => false);
  hostAny.resolveSceneBackground = vi.fn(() => ({
    backgroundTextureId: undefined,
    backgroundIntensity: undefined,
  }));
  hostAny.syncVolumetricFogFeature = vi.fn();

  return {
    host,
    submitAsyncSpy,
    submitSyncSpy,
    syncSceneSpy,
    warmSubtreeAssetsSpy,
    setRetainedRoot: (root: Scene | undefined) => {
      retainedRoot = root;
    },
  };
}

describe('ThreeDirectKernelHost headless pipelined async routing', () => {
  it('uses submitExternalSceneFrameAsync on headless main passes when readback is not requested', () => {
    const { host, submitAsyncSpy, submitSyncSpy, syncSceneSpy } = createStubbedHeadlessHost(true);
    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    camera.updateMatrixWorld();

    const res = host.render(scene, camera, {
      width: 640,
      height: 360,
      viewport: [0, 0, 640, 360],
      renderTarget: null,
      shadowMapEnabled: false,
      shadowMapAutoUpdate: false,
      clearColor: [0, 0, 0, 1],
      clearColorOp: 'clear',
      clearDepthOp: 'clear',
      toneMapping: 0,
      toneMappingExposure: 1,
    });

    expect(res.receipt.status).toBe('ready');
    expect(submitAsyncSpy).toHaveBeenCalledTimes(1);
    expect(submitSyncSpy).toHaveBeenCalledTimes(0);
    expect(syncSceneSpy).toHaveBeenCalledWith(
      scene,
      expect.objectContaining({ deferCommitDelta: true }),
    );
  });

  it('falls back to synchronous renderExternalSceneFrame when readbackTicketId is provided', () => {
    const { host, submitAsyncSpy, submitSyncSpy, syncSceneSpy } = createStubbedHeadlessHost(true);
    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    camera.updateMatrixWorld();

    host.render(scene, camera, {
      width: 640,
      height: 360,
      viewport: [0, 0, 640, 360],
      renderTarget: null,
      readbackTicketId: 42,
      shadowMapEnabled: false,
      shadowMapAutoUpdate: false,
      clearColor: [0, 0, 0, 1],
      clearColorOp: 'clear',
      clearDepthOp: 'clear',
      toneMapping: 0,
      toneMappingExposure: 1,
    });

    expect(submitAsyncSpy).toHaveBeenCalledTimes(0);
    expect(submitSyncSpy).toHaveBeenCalledTimes(1);
    expect(syncSceneSpy).toHaveBeenCalledWith(
      scene,
      expect.objectContaining({ deferCommitDelta: false }),
    );
  });

  it('pipelines secondary RenderTarget passes asynchronously to avoid draining the main-pass FIFO queue', () => {
    const { host, submitAsyncSpy, submitSyncSpy, syncSceneSpy } = createStubbedHeadlessHost(true);
    const hostAny = host as unknown as Record<string, unknown>;
    hostAny.ensureRenderTargetTexture = vi.fn(() => ({
      width: 512,
      height: 512,
      textureIds: [99],
      textures: [{}],
      depthTextureId: undefined,
      colorFormats: ['rgba8unorm'],
      mipLevelCounts: [1],
      samples: 1,
    }));
    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    camera.updateMatrixWorld();

    const fakeRt = { width: 512, height: 512, isWebGLRenderTarget: true };
    const res = host.render(scene, camera, {
      width: 512,
      height: 512,
      viewport: [0, 0, 512, 512],
      renderTarget: fakeRt as never,
      shadowMapEnabled: false,
      shadowMapAutoUpdate: false,
      clearColor: [0, 0, 0, 1],
      clearColorOp: 'clear',
      clearDepthOp: 'clear',
      toneMapping: 0,
      toneMappingExposure: 1,
    });

    expect(res.receipt.status).toBe('ready');
    expect(submitAsyncSpy).toHaveBeenCalledTimes(1);
    expect(submitSyncSpy).toHaveBeenCalledTimes(0);
    expect(syncSceneSpy).toHaveBeenCalledWith(
      scene,
      expect.objectContaining({ deferCommitDelta: true }),
    );
  });

  it('compileScene syncs off-frustum scene materials synchronously and waitForGPU flushes dirty TSL disk cache', async () => {
    const { setDirectTslTemplateStore, storePersistedTslTemplate } = await import(
      '../direct/direct-tsl-disk-cache'
    );
    let savedCount = 0;
    setDirectTslTemplateStore({
      load: () => null,
      save: () => {
        savedCount += 1;
      },
    });
    try {
      const { host, syncSceneSpy } = createStubbedHeadlessHost(true);
      const scene = new Scene();
      const camera = new PerspectiveCamera(60, 1, 0.1, 100);
      camera.updateMatrixWorld();

      storePersistedTslTemplate('k1', {
        shaderKey: 's1',
        attrSignature: 'pos',
        wgsl: '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }',
        extraVec4Count: 0,
        maxTextureSlot: 0,
        usesFrameTime: false,
        usesCamera: false,
        uniformCount: 0,
        textureCount: 0,
        storageCount: 0,
        textureSpecs: [],
        storageSpecs: [],
        readerSpecs: [],
      });
      expect(savedCount).toBe(0);

      host.compileScene(scene, camera);
      expect(syncSceneSpy).toHaveBeenCalledWith(
        scene,
        expect.objectContaining({ deferCommitDelta: false }),
      );
      expect(savedCount).toBe(1);

      storePersistedTslTemplate('k2', {
        shaderKey: 's2',
        attrSignature: 'pos',
        wgsl: '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }',
        extraVec4Count: 0,
        maxTextureSlot: 0,
        usesFrameTime: false,
        usesCamera: false,
        uniformCount: 0,
        textureCount: 0,
        storageCount: 0,
        textureSpecs: [],
        storageSpecs: [],
        readerSpecs: [],
      });
      await host.waitForGPU();
      expect(savedCount).toBe(2);
    } finally {
      setDirectTslTemplateStore(null);
    }
  });

  it('compileScene warms detached subtrees non-destructively without evicting the retained main scene or flushing the GPU', () => {
    const { host, syncSceneSpy, warmSubtreeAssetsSpy, setRetainedRoot } =
      createStubbedHeadlessHost(true);
    const mainScene = new Scene();
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    camera.updateMatrixWorld();

    // Full-scene compile returns true and runs syncScene(mainScene, { deferCommitDelta: false }).
    expect(host.compileScene(mainScene, camera)).toBe(true);
    expect(syncSceneSpy).toHaveBeenCalledTimes(1);
    expect(warmSubtreeAssetsSpy).toHaveBeenCalledTimes(0);

    // Once mainScene is retained, subtree compile (Mesh / Group / targetScene !== object)
    // must warm assets only, return false (skipping waitForGPU/Flush), and never call syncScene.
    setRetainedRoot(mainScene);
    const detachedMesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
    const detachedGroup = new Group();
    detachedGroup.add(detachedMesh);

    expect(host.compileScene(detachedGroup, camera, 1280, 720, mainScene)).toBe(false);
    expect(host.compileScene(detachedMesh, camera, 1280, 720, null)).toBe(false);
    const otherScene = new Scene();
    expect(host.compileScene(otherScene, camera, 1280, 720, null)).toBe(false);
    expect(syncSceneSpy).toHaveBeenCalledTimes(1);
    expect(warmSubtreeAssetsSpy).toHaveBeenCalledTimes(3);

    // End-to-end check on real ThreeDirectSceneSink: warming a subtree never removes retained
    // main-scene objects and still registers the subtree's mesh + material in the asset cache.
    let nextMeshId = 1;
    let nextMatId = 1;
    let nextObjId = 1;
    let removedTotal = 0;
    const meshRecords = new Map<string, unknown>();
    const ensureMeshSpy = vi.fn((input: { key: string }) => {
      const rec = {
        meshId: nextMeshId++,
        vertexCount: 24,
        indexCount: 36,
        submeshes: [{ firstIndex: 0, indexCount: 36, baseVertex: 0 }],
        boundsMin: [-0.5, -0.5, -0.5] as const,
        boundsMax: [0.5, 0.5, 0.5] as const,
      };
      meshRecords.set(input.key, rec);
      return ok(rec);
    });
    const ensureMatSpy = vi.fn(() => ok(nextMatId++ as MaterialId));
    const ensureTexSpy = vi.fn(() => ok(1 as TextureId));
    const registerShaderSpy = vi.fn(() => ok(undefined));
    const mockRenderer = {
      supportsScene4Bgl: true,
      ensureMesh: ensureMeshSpy,
      getMeshRecord: (key: string) => meshRecords.get(key),
      ensureMaterial: ensureMatSpy,
      getMaterialRecord: () => undefined,
      ensureTexture: ensureTexSpy,
      ensureSampler: vi.fn(() => ok(1)),
      getSamplerId: () => 1,
      registerCustomShader: registerShaderSpy,
      updateMaterialExtraParams: vi.fn(() => true),
      removeMesh: vi.fn(),
      removeMaterial: vi.fn(),
      removeTexture: vi.fn(),
    } as unknown as KernelStandardSceneRenderer;
    const mockSource = {
      sceneRevision: 0,
      allocateObjectId: () => nextObjId++,
      releaseObjectId: () => {},
      updateSyncMeta: () => {},
      commitSceneDelta: (cb: (w: unknown) => void) => {
        mockSource.sceneRevision += 1;
        cb({
          upsertObjects: () => {},
          removeObjects: (ids: readonly number[]) => {
            removedTotal += ids.length;
          },
          setTransforms: () => {},
          setInstanceParams: () => {},
          setSkinJoints: () => {},
        });
        return ok(undefined);
      },
      dispose: () => {},
    };
    const assets = new ThreeDirectAssetCache(mockRenderer);
    const sink = new ThreeDirectSceneSink(
      {} as never,
      mockRenderer,
      assets,
      undefined,
      mockSource as never,
    );

    const cityMesh = new Mesh(new BoxGeometry(2, 2, 2), new MeshStandardMaterial());
    mainScene.add(cityMesh);
    assets.beginFrameEpoch();
    const res1 = sink.syncScene(mainScene, {
      shadowMapEnabled: false,
      updateMatrices: true,
    });
    expect(res1.ok).toBe(true);
    expect(sink.getRetainedSceneRoot()).toBe(mainScene);
    const revAfterMain = mockSource.sceneRevision;
    const meshCallsAfterMain = ensureMeshSpy.mock.calls.length;
    const texCallsAfterMain = ensureTexSpy.mock.calls.length;
    const matCallsAfterMain = ensureMatSpy.mock.calls.length;
    const shaderCallsAfterMain = registerShaderSpy.mock.calls.length;

    // Warm a newly streamed subtree containing both a TSL node material with a texture and a
    // standard material with an alphaMap + custom shadowSide: must compile & register shaders
    // WITHOUT uploading any detached mesh VB/IB buffers, textures, or GPU materials into VRAM.
    const streamedGroup = new Group();
    const tslTex = new DataTexture(new Uint8Array(16), 2, 2, RGBAFormat);
    tslTex.needsUpdate = true;
    const tslMat = new MeshStandardNodeMaterial();
    tslMat.colorNode = texture(tslTex).rgb.mul(color(0xffaa55));
    const streamedTslMesh = new Mesh(new BoxGeometry(3, 3, 3), tslMat);
    const alphaTex = new DataTexture(new Uint8Array(16), 2, 2, RGBAFormat);
    alphaTex.needsUpdate = true;
    const alphaMat = new MeshStandardMaterial({ alphaMap: alphaTex, shadowSide: FrontSide });
    const streamedAlphaMesh = new Mesh(new BoxGeometry(2, 2, 2), alphaMat);
    streamedGroup.add(streamedTslMesh, streamedAlphaMesh);

    const warmed = sink.warmSubtreeAssets(streamedGroup);
    expect(warmed).toBe(2);
    expect(registerShaderSpy.mock.calls.length).toBeGreaterThan(shaderCallsAfterMain);
    expect(ensureMeshSpy.mock.calls.length).toBe(meshCallsAfterMain);
    expect(ensureTexSpy.mock.calls.length).toBe(texCallsAfterMain);
    expect(ensureMatSpy.mock.calls.length).toBe(matCallsAfterMain);
    expect(sink.getRetainedSceneRoot()).toBe(mainScene);
    expect(mockSource.sceneRevision).toBe(revAfterMain);
    expect(removedTotal).toBe(0);
  });
});
