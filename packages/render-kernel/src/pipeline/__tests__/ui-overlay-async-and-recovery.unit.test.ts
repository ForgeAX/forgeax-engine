import { KernelStandardRecoveryStore } from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it, vi } from 'vitest';
import { FrameRecorder } from '../../command-stream.js';
import type { KernelOwnedAssetApi, RenderKernelExecutionTarget } from '../../contract.js';
import { ok } from '../../errors.js';
import type {
  BufferId,
  CullId,
  DynamicTextureId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../../handles.js';
import { SceneDeltaWriter } from '../../scene-delta.js';
import { buildKernel4BglCustomSurfaceProgram } from '../shaders.js';
import { KernelStandardSceneRenderer } from '../standard-renderer.js';

function createUiUploadMockKernel(withAsync: boolean): {
  readonly kernel: RenderKernelExecutionTarget;
  readonly create: ReturnType<typeof vi.fn>;
  readonly syncUpload: ReturnType<typeof vi.fn>;
  readonly asyncUpload: ReturnType<typeof vi.fn>;
} {
  let nextId = 1;
  let nextCull = 1;
  const create = vi.fn(() => ok(nextId++ as DynamicTextureId));
  const syncUpload = vi.fn(() => ok(false));
  const asyncUpload = vi.fn(() => ok(undefined));

  const assets: KernelOwnedAssetApi = {
    createMesh: () => ok(nextId++ as MeshId),
    destroyMesh: () => ok(undefined),
    createTexture: () => ok(nextId++ as TextureId),
    destroyTexture: () => ok(undefined),
    createSampler: () => ok(nextId++ as SamplerId),
    destroySampler: () => ok(undefined),
    createBuffer: () => ok(nextId++ as BufferId),
    writeBuffer: () => ok(undefined),
    destroyBuffer: () => ok(undefined),
    createMaterial: () => ok(nextId++ as MaterialId),
    destroyMaterial: () => ok(undefined),
    registerShaderProgram: () => ok(nextId++ as ShaderProgramId),
    destroyShaderProgram: () => ok(undefined),
    createDynamicTexture: create,
    uploadDynamicTexture: syncUpload,
    ...(withAsync ? { uploadDynamicTextureAsync: asyncUpload } : {}),
    destroyDynamicTexture: () => ok(undefined),
  };

  const kernel: RenderKernelExecutionTarget = {
    backendKind: 'wgpu-native',
    supportsScene4Bgl: true,
    assets,
    beginSceneDelta: () => new SceneDeltaWriter(),
    commitSceneDelta: () => ok(1),
    cull: () => ok({ cullId: nextCull++ as CullId, visibleCount: 0 }),
    beginFrame: (frameId, width, height) => ok(new FrameRecorder(frameId, width, height)),
    submitFrame: (rec) =>
      ok({
        frameId: rec.frameId,
        sceneRevision: 1,
        commandCount: 0,
        drawCount: 0,
        passCount: 0,
        transientTexturesReused: 0,
        transientTexturesCreated: 0,
      }),
    dispose: () => {},
  };

  return { kernel, create, syncUpload, asyncUpload };
}

it('relinks retained Forward surfaces against the recovered device capability', () => {
  const { kernel } = createUiUploadMockKernel(false);
  let generation = 0;
  const renderer = KernelStandardSceneRenderer.create(
    {
      ...kernel,
      get prefersSpecializedOpaquePbr() {
        return generation !== 1;
      },
      recoverDevice: () => ok(++generation),
    },
    { outputFormat: 'bgra8unorm', retainForRecovery: true },
  ).unwrap();
  try {
    const source = buildKernel4BglCustomSurfaceProgram({
      skinned: false,
      extraVec4Count: 0,
      fsSurfaceWgsl: '  base = vec3<f32>(0.4);',
    });
    renderer.registerCustomShader('lit', source).unwrap();
    const original = renderer.getCustomShaderCode('lit');
    expect(original).toContain('override fx_pass_variant:');
    renderer.recover().unwrap();
    expect(renderer.getCustomShaderCode('lit')).toContain('const fx_pass_variant:');
    renderer.recover().unwrap();
    expect(renderer.getCustomShaderCode('lit')).toBe(original);
  } finally {
    renderer.dispose();
  }
});

describe('UI overlay async upload and recovery buffer reuse', () => {
  it('reuses the retained UI overlay byte buffer across same-size recovery snapshots and reallocates on resize', () => {
    const store = new KernelStandardRecoveryStore(true);
    const frame1 = new Uint8Array(4 * 4 * 4).fill(11);
    const frame2 = new Uint8Array(4 * 4 * 4).fill(22);
    const frame3 = new Uint8Array(8 * 4 * 4).fill(33);

    const replayed: Uint8Array[] = [];
    const target = {
      registerCustomShader: () => ok(undefined),
      ensureSampler: () => ok(undefined),
      ensureTexture: () => ok(undefined),
      ensureMesh: () => ok(undefined),
      ensureMaterialWithParams: () => ok(undefined),
      setUiOverlayRgba: (_w: number, _h: number, bytes: Uint8Array) => {
        replayed.push(bytes);
        return ok(false);
      },
      setDebugLines: () => ok(undefined),
    };

    store.saveUiOverlay(4, 4, frame1, 1);
    store.replay(target, new Map(), true).unwrap();
    const buf1 = replayed[0];
    expect(buf1).toBeDefined();
    expect(buf1).not.toBe(frame1);
    expect(buf1?.[0]).toBe(11);

    store.saveUiOverlay(4, 4, frame2, 2);
    store.replay(target, new Map(), true).unwrap();
    const buf2 = replayed[1];
    expect(buf2).toBe(buf1);
    expect(buf2?.[0]).toBe(22);

    store.saveUiOverlay(8, 4, frame3, 3);
    store.replay(target, new Map(), true).unwrap();
    const buf3 = replayed[2];
    expect(buf3).not.toBe(buf1);
    expect(buf3?.byteLength).toBe(frame3.byteLength);
    expect(buf3?.[0]).toBe(33);
  });

  it('keeps a handle for layered UI and materializes pixels on the first RGBA upload', () => {
    const { kernel, create, syncUpload, asyncUpload } = createUiUploadMockKernel(true);
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
    }).unwrap();
    try {
      create.mockClear();
      let id = 0;
      renderer
        .paintNativeUi(1, 1920, 1080, (_time, _target, handle) => {
          id = handle;
          return 'compositor';
        })
        .unwrap();
      renderer.paintNativeUi(2, 48, 32, () => 'compositor').unwrap();
      expect(create).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ width: 1, height: 1 }));
      const pixels = new Uint8Array(48 * 32 * 4);
      renderer.setUiOverlayRgba(48, 32, pixels).unwrap();
      expect(syncUpload).toHaveBeenCalledWith(id, 3, 48, 32, pixels);
      expect(asyncUpload).not.toHaveBeenCalled();
      renderer.setUiOverlayRgba(48, 32, pixels).unwrap();
      expect(asyncUpload).toHaveBeenCalledWith(id, 4, 48, 32, pixels);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      renderer.dispose();
    }
  });

  it('retains native UI on clean frames without CPU pixels and advances only accepted revisions', () => {
    const { kernel: base, syncUpload, asyncUpload } = createUiUploadMockKernel(true);
    const kernel = { ...base, recoverDevice: () => ok(1) };
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
      retainForRecovery: true,
    }).unwrap();
    const calls: number[][] = [];
    try {
      const paint = (time: number, target: unknown, id: number, rev: number) => {
        expect(target).toBe(kernel);
        calls.push([time, id, rev]);
        return time === 2 ? null : time === 3 ? ('texture' as const) : ('compositor' as const);
      };
      for (const time of [1, 2, 3, 4])
        renderer.paintNativeUi(time, 8, time === 4 ? 16 : 8, paint).unwrap();
      expect(calls.map((c) => c[2])).toEqual([1, 2, 2, 3]);
      expect(new Set(calls.map((c) => c[1])).size).toBe(1);
      renderer.recover().unwrap();
      const restored = vi.fn(() => 'compositor' as const);
      renderer.paintNativeUi(5, 8, 16, restored).unwrap();
      expect(restored).toHaveBeenCalledWith(5, kernel, expect.any(Number), 4, true);
      expect(syncUpload).not.toHaveBeenCalled();
      expect(asyncUpload).not.toHaveBeenCalled();
    } finally {
      renderer.dispose();
    }
  });

  it('uses non-blocking async upload for same-size UI overlay repaints and sync upload on first/resized frames', () => {
    const { kernel, syncUpload, asyncUpload } = createUiUploadMockKernel(true);
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
    }).unwrap();

    try {
      const px64 = new Uint8Array(8 * 8 * 4);
      const px128 = new Uint8Array(16 * 8 * 4);

      expect(renderer.setUiOverlayRgba(8, 8, px64).unwrap()).toBe(false);
      expect(syncUpload).toHaveBeenCalledTimes(1);
      expect(asyncUpload).toHaveBeenCalledTimes(0);

      expect(renderer.setUiOverlayRgba(8, 8, px64).unwrap()).toBe(false);
      expect(renderer.setUiOverlayRgba(8, 8, px64).unwrap()).toBe(false);
      expect(syncUpload).toHaveBeenCalledTimes(1);
      expect(asyncUpload).toHaveBeenCalledTimes(2);

      expect(renderer.setUiOverlayRgba(16, 8, px128).unwrap()).toBe(false);
      expect(syncUpload).toHaveBeenCalledTimes(2);
      expect(asyncUpload).toHaveBeenCalledTimes(2);

      expect(renderer.setUiOverlayRgba(16, 8, px128).unwrap()).toBe(false);
      expect(syncUpload).toHaveBeenCalledTimes(2);
      expect(asyncUpload).toHaveBeenCalledTimes(3);
    } finally {
      renderer.dispose();
    }
  });

  it('falls back cleanly to synchronous uploadDynamicTexture when uploadDynamicTextureAsync is absent', () => {
    const { kernel, syncUpload } = createUiUploadMockKernel(false);
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      outputFormat: 'bgra8unorm',
    }).unwrap();

    try {
      const px = new Uint8Array(4 * 4 * 4);
      expect(renderer.setUiOverlayRgba(4, 4, px).unwrap()).toBe(false);
      expect(renderer.setUiOverlayRgba(4, 4, px).unwrap()).toBe(false);
      expect(syncUpload).toHaveBeenCalledTimes(2);
    } finally {
      renderer.dispose();
    }
  });
});
