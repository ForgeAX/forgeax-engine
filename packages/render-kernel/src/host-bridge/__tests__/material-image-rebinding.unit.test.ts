import type {
  KernelSceneSource,
  KernelStandardMaterialInput,
  KernelStandardRenderObjectInput,
} from '@forgeax/engine-shader/kernel-frame';
import type { AssetHandle } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { ok } from '../../errors.js';
import type { TextureId } from '../../handles.js';
import { KernelAssetBridgeCore } from '../asset-bridge-core.js';
import { Materials } from '../contracts/materials.js';
import { KernelBridgeRowState } from '../lod-tracker.js';
import {
  MaterialSlotDiagnosticTracker,
  resolveBridgeSubmeshMaterials,
} from '../material-admission.js';
import {
  type CachedMaterialFacts,
  computeRenderMaterialContextShape,
  registerCanvasTextureSlot,
  unregisterCanvasTextureSlot,
} from '../scene-helpers.js';
import { KERNEL_NO_SKIN } from '../skin-palette-manager.js';

function canvasRowProbe(bridge: KernelAssetBridgeCore) {
  const state = new KernelBridgeRowState();
  const slotDiagnostics = new MaterialSlotDiagnosticTracker();
  const unexpected = (): never => {
    throw new Error('expected explicit material sync');
  };
  const assetBridge = Object.assign(bridge, { ensureMesh: unexpected, ensureMaterial: unexpected });
  function emit(key: number) {
    const { matKeys } = resolveBridgeSubmeshMaterials({
      world: {},
      entityNum: 1,
      meshHandle: 3 as AssetHandle,
      meshKey: 3,
      renderMeshKey: 3,
      rawMats: [key as AssetHandle],
      preparing: false,
      isSkinned: false,
      isInterleavedDynamic: false,
      mirrored: false,
      forceVc: false,
      autoSyncAssets: false,
      assetBridge,
      kernelSource: undefined,
      slotDiagnostics,
      replicaResolver: undefined,
      emitError: unexpected,
    });
    const upserts: KernelStandardRenderObjectInput[] = [];
    const removed: number[] = [];
    state.emitEntity({
      eNum: 1,
      meshKey: 3,
      matKeys,
      worldMatrix: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1),
      instanceTransforms: undefined,
      hasInstancesComponent: false,
      supportsScene4Bgl: true,
      hasLodChain: false,
      getMeshLocalAabb: unexpected,
      skin: KERNEL_NO_SKIN,
      castShadow: true,
      receiveShadow: true,
      frustumCulled: true,
      renderLayers: 1,
      lightingChannels: undefined,
      tint: undefined,
      layerValue: 0,
      upserts,
      removed,
      onReleaseRow: () => {},
    });
    return { upserts, removed };
  }
  return { emit, clear: () => state.clear() };
}

type ImageKind = 'canvas' | 'published' | 'external' | 'copy';

class Frame {
  closed = 0;
  readonly displayHeight = 1;
  constructor(readonly displayWidth: number) {}
  close() {
    this.closed++;
  }
}

function fixture(kind: ImageKind) {
  const owner = 'image-swap';
  const canvas = {
    width: 1,
    height: 1,
    getContext: () => ({
      getImageData: () => ({ data: new Uint8ClampedArray(16) }),
    }),
  };
  const state = {
    canvas: canvas as unknown as HTMLCanvasElement,
    lifetime: new AbortController(),
    version: 1,
    flipY: false,
  };
  const frames: Frame[] = [];
  const alive = new Map<string, number>();
  const live = new Map<number, string>();
  const materials = new Map<number, CachedMaterialFacts>();
  const denied = new Set<number>();
  const removed: number[] = [],
    uploads: number[] = [],
    destroyed: number[] = [];
  const copies = new Set<number>();
  let next = 10,
    size = 1,
    fail = false;
  const source = {
    supportsScene4Bgl: true,
    ensureTexture({ key }: { key: string }) {
      if (fail) return { ok: false };
      alive.set(key, ++next);
      return { ok: true, value: next };
    },
    ensureExternalImageTexture({ key, width }: { key: string; width: number }) {
      const recreated = alive.get(key) !== width;
      alive.set(key, width);
      return { ok: true, value: { recreated, textureId: width } };
    },
    removeTexture(key: string) {
      return alive.delete(key);
    },
    ensureMaterial(input: KernelStandardMaterialInput) {
      const key = Number(input.key);
      uploads.push(key);
      if (denied.has(key)) return { ok: false };
      live.set(key, String(input.baseColorTextureKey));
      return { ok: true, value: key };
    },
    removeMaterial(key: number) {
      removed.push(key);
      live.delete(key);
    },
  } as unknown as KernelSceneSource;
  const { materialContext } = computeRenderMaterialContextShape(
    { backendKind: 'webgpu', storageBuffer: true },
    { maxSampledTexturesPerShaderStage: 16 },
  );
  const unexpected = (): never => {
    throw new Error('unexpected non-image operation');
  };
  const bridge = new KernelAssetBridgeCore(source, materialContext, {
    selection: {},
    packMeshVertices: unexpected,
    isSingleLayerMedium: () => false,
    readSingleLayerMediumModule: () => undefined,
    compileSingleLayerMedium: unexpected,
  });
  bridge.setExternalTextureHost({
    assets: {
      createTexture: () => {
        copies.add(++next);
        return ok(next as TextureId);
      },
      copyExternalImageToTexture: () => (fail ? ({ ok: false } as never) : ok(undefined)),
      destroyTexture: (id) => {
        destroyed.push(Number(id));
        copies.delete(Number(id));
        return ok(undefined);
      },
    },
    registerExternalTexture: (key, id) => {
      alive.set(String(key), Number(id));
    },
    unregisterExternalTexture: (key) => alive.delete(String(key)),
  });
  bridge.setExternalTextureResolver({
    beginFrame() {},
    resolve: () =>
      kind === 'copy'
        ? { kind: 'imageSource', source: canvas, width: size, height: 1 }
        : { kind: 'kernelTexture', textureId: size, version: size },
  });
  const resize = (width: number) => {
    size = width;
    canvas.width = size;
    state.version++;
    if (kind !== 'published') return;
    const frame = new Frame(size);
    frames.push(frame);
    bridge.syncPublishedCanvasFrames([
      { id: `${owner}:1`, version: state.version, frame: frame as unknown as VideoFrame },
    ]);
  };
  if (kind === 'canvas') registerCanvasTextureSlot(owner, { state });
  if (kind === 'published') {
    vi.stubGlobal('VideoFrame', Frame);
    resize(1);
  }
  const reg = {
    revision: (key: number) =>
      materials.has(key) ? ok(materials.get(key)?.revision) : { ok: false },
  } as never;
  const put = (key: number, revision = 1) => {
    const sourceKind = kind === 'canvas' || kind === 'published' ? 'canvas' : 'external';
    const asset = Materials.standard({
      baseColor: [1, 1, 1, 1],
      baseColorTexture: {
        source: { kind: 'render-texture-source', owner, id: 1, source: sourceKind },
      },
    });
    const facts: CachedMaterialFacts = {
      asset,
      handle: key,
      revision,
      isTransparent: false,
      oitEligible: false,
      oitIneligibleReason: undefined,
      subsurface: undefined,
      parentHandles: [],
      chainSignature: '',
      cacheKey: key,
    };
    materials.set(key, facts);
    return bridge.ensureCoreMaterial(reg, key as never, facts, 0);
  };
  const sync = () => {
    uploads.length = 0;
    bridge.syncCoreTrackedRevisions(reg, (h) => materials.get(Number(h)), 0);
    return [...uploads].sort();
  };
  const bound = (key: number) => alive.get(live.get(key) ?? '');
  const disposeCanvas = () => {
    if (kind === 'published') {
      bridge.syncPublishedCanvasFrames([
        { id: `${owner}:1`, version: state.version, disposed: true },
      ]);
    } else {
      unregisterCanvasTextureSlot(owner);
      state.lifetime.abort();
    }
  };
  const clear = () => {
    bridge.clear();
    unregisterCanvasTextureSlot(owner);
    state.lifetime.abort();
    vi.unstubAllGlobals();
    expect(frames.every((f) => f.closed === 1)).toBe(true);
    expect(copies.size).toBe(0);
    if (kind === 'external') expect(destroyed).toEqual([]);
  };
  return {
    put,
    sync,
    resize,
    bound,
    clear,
    disposeCanvas,
    bridge,
    denied,
    removed,
    alive,
    materials,
    destroyed,
    setFail: (next: boolean) => {
      fail = next;
    },
  };
}

describe('retained image material bindings', () => {
  it.each([
    'canvas',
    'published',
  ] as const)('removes the %s row until a fallback is accepted', (kind) => {
    const f = fixture(kind);
    const rows = canvasRowProbe(f.bridge);
    try {
      expect(f.put(7)).toBe(true);
      const before = rows.emit(7);
      expect(before.upserts).toHaveLength(1);
      f.denied.add(7);
      f.resize(2);
      expect(f.sync()).toEqual([7]);
      expect(rows.emit(7)).toEqual(before);
      f.disposeCanvas();
      expect(f.sync()).toEqual([7]);
      expect(rows.emit(7)).toEqual({ upserts: [], removed: [before.upserts[0]?.entityId] });
      expect(f.sync()).toEqual([7]);
      expect(rows.emit(7)).toEqual({ upserts: [], removed: [] });
      f.denied.clear();
      expect(f.sync()).toEqual([7]);
      expect(rows.emit(7).upserts.map((row) => row.materialKey)).toEqual([7]);
      expect(f.sync()).toEqual([]);
    } finally {
      rows.clear();
      f.clear();
    }
  });

  it.each([
    'canvas',
    'published',
  ] as const)('releases %s on dispose before the next frame and retries fallback admission', (kind) => {
    const f = fixture(kind);
    try {
      expect(f.put(7)).toBe(true);
      expect(f.alive.size).toBe(1);
      f.disposeCanvas();
      f.disposeCanvas();
      expect(f.alive.size).toBe(0);
      expect(f.removed).toEqual([7]);
      f.denied.add(7);
      expect(f.sync()).toEqual([7]);
      f.denied.clear();
      expect(f.sync()).toEqual([7]);
      expect(f.sync()).toEqual([]);
      expect(f.alive.size).toBe(0);
    } finally {
      f.clear();
    }
  });
  it.each([
    'canvas',
    'published',
  ] as const)('detaches both generations of %s on terminal disposal after a rejected resize', (kind) => {
    const f = fixture(kind);
    try {
      expect(f.put(7)).toBe(true);
      expect(f.put(9)).toBe(true);
      f.denied.add(7);
      f.resize(2);
      expect(f.sync()).toEqual([7, 9]);
      expect(f.alive.size).toBe(2);
      expect(f.removed).toEqual([]);
      f.disposeCanvas();
      expect(f.alive.size).toBe(0);
      expect([...f.removed].sort()).toEqual([7, 9]);
      f.denied.clear();
      expect(f.sync()).toEqual([7, 9]);
      expect(f.sync()).toEqual([]);
      expect(f.alive.size).toBe(0);
    } finally {
      f.clear();
    }
  });

  it.each([
    'canvas',
    'published',
    'external',
    'copy',
  ] as const)('keeps each %s generation live until all accepted consumers move', (kind) => {
    const f = fixture(kind);
    try {
      expect(f.put(7)).toBe(true);
      expect(f.put(9)).toBe(true);
      const first = f.bound(7);
      expect(first).toBeDefined();
      expect(f.bound(9)).toBe(first);
      f.resize(2);
      f.denied.add(8);
      expect(f.put(8)).toBe(false);
      expect(f.bound(7)).toBe(first);
      f.denied.add(7);
      expect(f.sync()).toEqual([7, 8, 9]);
      expect(f.removed).toEqual([]);
      expect(f.bound(7)).toBe(first);
      const second = f.bound(9);
      expect(second).toBeDefined();
      expect(second).not.toBe(first);
      expect(f.alive.size).toBe(2);
      f.resize(3);
      expect(f.sync()).toEqual([7, 8, 9]);
      expect(f.bound(7)).toBe(first);
      expect(f.bound(9)).not.toBe(second);
      expect(f.alive.size).toBe(2);
      f.denied.clear();
      expect(f.sync()).toEqual([7, 8]);
      expect(f.bound(7)).toBe(f.bound(9));
      expect(f.bound(8)).toBe(f.bound(9));
      expect(f.alive.size).toBe(1);
      expect(f.sync()).toEqual([]);
    } finally {
      f.clear();
    }
  });
  it.each([
    'published',
    'external',
    'copy',
  ] as const)('retains %s on refused refresh until removal', (kind) => {
    const f = fixture(kind);
    try {
      expect(f.put(7)).toBe(true);
      const first = f.bound(7);
      f.resize(1);
      expect(f.sync()).toEqual([]);
      f.denied.add(7);
      f.resize(2);
      expect(f.sync()).toEqual([7]);
      expect(f.removed).toEqual([]);
      expect(f.bound(7)).toBe(first);
      f.materials.delete(7);
      expect(f.sync()).toEqual([]);
      expect(f.removed).toEqual([7]);
      expect(f.alive.size).toBe(1);
      f.denied.clear();
      expect(f.put(7)).toBe(true);
      expect(f.bound(7)).not.toBe(first);
    } finally {
      f.clear();
    }
  });
  it.each([
    'canvas',
    'copy',
  ] as const)('retains %s on upload failure and retries the same version', (kind) => {
    const f = fixture(kind);
    try {
      expect(f.put(7)).toBe(true);
      const first = f.bound(7);
      f.resize(2);
      f.setFail(true);
      expect(f.sync()).toEqual([]);
      expect(f.bound(7)).toBe(first);
      expect(f.alive.size).toBe(1);
      f.setFail(false);
      expect(f.sync()).toEqual([7]);
      expect(f.bound(7)).not.toBe(first);
      expect(f.alive.size).toBe(1);
    } finally {
      f.clear();
    }
  });
  it.each([
    'published',
    'external',
    'copy',
    'canvas',
  ] as const)('releases pending and live %s generations on clear', (kind) => {
    const f = fixture(kind);
    try {
      expect(f.put(7)).toBe(true);
      f.denied.add(7);
      f.resize(2);
      expect(f.sync()).toEqual([7]);
      expect(f.alive.size).toBe(2);
    } finally {
      f.clear();
    }
    expect(f.alive.size).toBe(0);
  });
});
