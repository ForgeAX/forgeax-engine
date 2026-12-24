import {
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
  type SamplerId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { MeshBasicNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import {
  BoxGeometry,
  BufferAttribute,
  Color,
  DataTexture,
  LinearFilter,
  MeshStandardMaterial,
  RepeatWrapping,
  RGBAFormat,
  Texture,
  UnsignedByteType,
  Vector3,
} from 'three/src/Three.Core.js';
import { texture, uniform } from 'three/src/Three.TSL.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThinThreeAssetBridge } from '../assets/thin-asset-bridge.js';
import { setStatic } from '../scene/static-contract.js';
import { ForgeaxWGSLNodeBuilder } from '../tsl/forgeax-wgsl-node-builder.js';

function createMockRenderer() {
  let nextTexId = 1;
  let nextMatId = 1;
  let nextSamplerId = 1;
  const samplers = new Map<string, SamplerId>();
  const stats = {
    ensureMaterialCalls: 0,
    removeMaterialCalls: 0,
    updateExtraParamsCalls: 0,
    updateTextureCalls: 0,
  };
  const renderer = {
    supportsScene4Bgl: true,
    ensureTexture: () => ok(nextTexId++ as TextureId),
    updateTexture: () => {
      stats.updateTextureCalls += 1;
      return ok(1 as TextureId);
    },
    registerExternalTexture: () => {},
    unregisterExternalTexture: () => {},
    removeTexture: () => true,
    ensureSampler: (key: string) => {
      const id = nextSamplerId++ as SamplerId;
      samplers.set(key, id);
      return ok(id);
    },
    getSamplerId: (key: string) => samplers.get(key),
    registerCustomShader: () => ok(undefined),
    ensureMaterial: () => {
      stats.ensureMaterialCalls += 1;
      return ok(nextMatId++ as MaterialId);
    },
    updateMaterialExtraParams: () => {
      stats.updateExtraParamsCalls += 1;
      return true;
    },
    removeMaterial: () => {
      stats.removeMaterialCalls += 1;
      return true;
    },
    getMaterialRecord: () => undefined,
    ensureMesh: () =>
      ok({
        meshId: 1,
        vertexCount: 24,
        indexCount: 36,
        submeshes: [{ firstIndex: 0, indexCount: 36, baseVertex: 0 }],
        boundsMin: [-0.5, -0.5, -0.5] as const,
        boundsMax: [0.5, 0.5, 0.5] as const,
      } as never),
    removeMesh: () => true,
  } as unknown as KernelStandardSceneRenderer;
  return { renderer, stats };
}

function makeTex(r: number, g: number, b: number): DataTexture {
  const t = new DataTexture(new Uint8Array([r, g, b, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  t.needsUpdate = true;
  return t;
}

describe('Phase A ThreeDirect thin-layer material contracts (#6140)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not rebuild materials every frame for pending/un-uploaded textures, yet still rebinds on load or eviction (#6140)', () => {
    const { renderer, stats } = createMockRenderer();
    const assets = new ThinThreeAssetBridge(renderer, {
      tslBuilder: new ForgeaxWGSLNodeBuilder(),
    });
    const geo = new BoxGeometry(1, 1, 1);

    // Pending async textures (no image yet => not in rTex, gpuGeneration === 0)
    const pendingMap = new Texture();
    const pendingExt = new Texture();
    const mat = new MeshStandardMaterial({
      name: 'pending_tex_mat',
      map: pendingMap,
      alphaMap: pendingExt,
    });

    assets.beginFrame();
    const e1 = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    expect(e1).toBeDefined();
    if (e1 === undefined) return;
    expect(stats.ensureMaterialCalls).toBe(1);
    expect(stats.removeMaterialCalls).toBe(0);

    // Steady frames while pending texture is still loading must reuse cached entry with 0 rebuilds
    for (let f = 0; f < 5; f++) {
      assets.beginFrame();
      expect(assets.revalidateRuntimeMaterial(mat, e1, geo, 1, false)).toBe(e1);
      expect(assets.ensureRuntimeMaterial(mat, { geometry: geo })).toBe(e1);
    }
    expect(stats.ensureMaterialCalls).toBe(1);
    expect(stats.removeMaterialCalls).toBe(0);

    // Loading alphaMap alone must invalidate the material without a primary map change.
    pendingExt.image = { width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) };
    pendingExt.needsUpdate = true;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, e1, geo, 1, false)).toBeUndefined();
    const withAlphaMap = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    expect(withAlphaMap).toBeDefined();
    if (withAlphaMap === undefined) return;
    expect(withAlphaMap).not.toBe(e1);
    expect(withAlphaMap.texGens.find((bt) => bt.tex === pendingExt)?.gen).toBeGreaterThan(0);
    expect(stats.ensureMaterialCalls).toBe(2);
    expect(stats.removeMaterialCalls).toBe(1);

    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, withAlphaMap, geo, 1, false)).toBe(withAlphaMap);
    expect(stats.ensureMaterialCalls).toBe(2);

    // Once the pending primary texture finishes loading and bumps version, rebuild cleanly once
    pendingMap.image = { width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]) };
    pendingMap.needsUpdate = true;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, withAlphaMap, geo, 1, false)).toBeUndefined();
    const e2 = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    expect(e2).toBeDefined();
    expect(e2).not.toBe(withAlphaMap);
    expect(stats.ensureMaterialCalls).toBe(3);
    expect(stats.removeMaterialCalls).toBe(2);

    // Subsequent steady frames after upload stay at 0 rebuilds
    if (e2 === undefined) return;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, e2, geo, 1, false)).toBe(e2);
    expect(stats.ensureMaterialCalls).toBe(3);
    expect(stats.removeMaterialCalls).toBe(2);

    // Evicting an already-uploaded texture (gpuGeneration !== 0) still invalidates and rebuilds cleanly
    pendingMap.dispose();
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, e2, geo, 1, false)).toBeUndefined();
    const e3 = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    expect(e3).toBeDefined();
    expect(e3).not.toBe(e2);
    expect(stats.ensureMaterialCalls).toBe(4);
    expect(stats.removeMaterialCalls).toBe(3);
  });

  it('keeps static materials with pending textures at 0 rebuilds until load completes (#6140)', () => {
    const { renderer, stats } = createMockRenderer();
    const assets = new ThinThreeAssetBridge(renderer, {
      tslBuilder: new ForgeaxWGSLNodeBuilder(),
    });
    const geo = new BoxGeometry(1, 1, 1);
    const pendingMap = new Texture();
    const mat = new MeshStandardMaterial({ map: pendingMap });
    setStatic(mat, true);

    assets.beginFrame();
    const e1 = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    expect(e1).toBeDefined();
    if (!e1) return;
    expect(stats.ensureMaterialCalls).toBe(1);

    for (let f = 0; f < 4; f++) {
      assets.beginFrame();
      expect(assets.ensureRuntimeMaterial(mat, { geometry: geo })).toBe(e1);
    }
    expect(stats.ensureMaterialCalls).toBe(1);

    pendingMap.image = { width: 1, height: 1, data: new Uint8Array([0, 255, 0, 255]) };
    pendingMap.needsUpdate = true;
    assets.beginFrame();
    const e2 = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    expect(e2).toBeDefined();
    expect(e2).not.toBe(e1);
    expect(stats.ensureMaterialCalls).toBe(2);
  });

  it('rebinds changed, added, and cleared texture slots on dynamic standard and TSL materials', () => {
    const { renderer, stats } = createMockRenderer();
    const assets = new ThinThreeAssetBridge(renderer, {
      tslBuilder: new ForgeaxWGSLNodeBuilder(),
    });
    const geo = new BoxGeometry(1, 1, 1);
    const texA = makeTex(255, 0, 0);
    const texB = makeTex(0, 0, 255);
    const normA = makeTex(128, 128, 255);
    const normB = makeTex(128, 255, 128);

    const stdMat = new MeshStandardMaterial({ name: 'swap_std', map: texA, normalMap: normA });
    assets.beginFrame();
    const s1 = assets.ensureRuntimeMaterial(stdMat, { geometry: geo });
    expect(s1).toBeDefined();
    if (!s1) return;
    const stdCallsAfterInit = stats.ensureMaterialCalls;

    stdMat.map = texB;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(stdMat, s1, geo, 1, false)).toBeUndefined();
    const s2 = assets.ensureRuntimeMaterial(stdMat, { geometry: geo });
    expect(s2).toBeDefined();
    expect(s2).not.toBe(s1);
    expect(stats.ensureMaterialCalls).toBeGreaterThan(stdCallsAfterInit);

    stdMat.normalMap = normB;
    assets.beginFrame();
    const s3 = assets.ensureRuntimeMaterial(stdMat, { geometry: geo });
    expect(s3).toBeDefined();
    expect(s3).not.toBe(s2);

    stdMat.map = null;
    assets.beginFrame();
    const s4 = assets.ensureRuntimeMaterial(stdMat, { geometry: geo });
    expect(s4).toBeDefined();
    expect(s4).not.toBe(s3);

    const callsBeforeNullAdd = stats.ensureMaterialCalls;
    stdMat.map = texA;
    assets.beginFrame();
    const s5 = assets.ensureRuntimeMaterial(stdMat, { geometry: geo });
    expect(s5).toBeDefined();
    expect(s5).not.toBe(s4);
    expect(stats.ensureMaterialCalls).toBe(callsBeforeNullAdd + 1);

    // TSL TextureNode.value swap (texA -> texB -> texA) without material.needsUpdate
    const texNode = texture(texA);
    const tslMat = new MeshBasicNodeMaterial({ name: 'baker_mat' });
    tslMat.colorNode = texNode;

    assets.beginFrame();
    const e1 = assets.ensureRuntimeMaterial(tslMat, { geometry: geo });
    expect(e1).toBeDefined();
    if (!e1) return;
    const callsAfterTslInit = stats.ensureMaterialCalls;

    texNode.value = texB;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(tslMat, e1, geo, 1, false)).toBeUndefined();
    const e2 = assets.ensureRuntimeMaterial(tslMat, { geometry: geo });
    expect(e2).toBeDefined();
    expect(e2).not.toBe(e1);
    expect(stats.ensureMaterialCalls).toBeGreaterThan(callsAfterTslInit);
  });

  it('validates TSL geometries with zero WeakRef allocations across shared TSL materials', () => {
    const { renderer, stats } = createMockRenderer();
    const assets = new ThinThreeAssetBridge(renderer, {
      tslBuilder: new ForgeaxWGSLNodeBuilder(),
    });
    const geoA = new BoxGeometry(1, 1, 1);
    const geoB = new BoxGeometry(2, 2, 2);
    const backingColor = new Color(0.2, 0.4, 0.8);
    const uColor = uniform(backingColor);
    const uVec = uniform(new Vector3(1, 0, 0));
    const mat = new MeshBasicNodeMaterial();
    mat.colorNode = uColor.mul(uVec);

    assets.beginFrame();
    const entry = assets.ensureRuntimeMaterial(mat, { geometry: geoA });
    expect(entry).toBeDefined();
    if (!entry) return;
    assets.revalidateRuntimeMaterial(mat, entry, geoB, 1, false);

    const origWeakRef = globalThis.WeakRef;
    const weakRefCtor = vi.fn((target: object) => new origWeakRef(target));
    vi.stubGlobal('WeakRef', weakRefCtor);
    try {
      stats.updateExtraParamsCalls = 0;
      for (let f = 0; f < 5; f++) {
        assets.beginFrame();
        expect(assets.revalidateRuntimeMaterial(mat, entry, geoA, 1, false)).toBe(entry);
        expect(assets.revalidateRuntimeMaterial(mat, entry, geoB, 1, false)).toBe(entry);
      }
      expect(weakRefCtor).not.toHaveBeenCalled();
      expect(stats.updateExtraParamsCalls).toBe(0);

      backingColor.setRGB(0.9, 0.1, 0.3);
      assets.beginFrame();
      expect(assets.revalidateRuntimeMaterial(mat, entry, geoA, 1, false)).toBe(entry);
      expect(stats.updateExtraParamsCalls).toBe(1);
    } finally {
      vi.stubGlobal('WeakRef', origWeakRef);
    }
  });

  it('clears reusable revalOpts.geometry immediately on hit and miss so disposed geometries are never retained', () => {
    const { renderer } = createMockRenderer();
    const assets = new ThinThreeAssetBridge(renderer);
    let transientGeo: BoxGeometry | undefined = new BoxGeometry(1, 1, 1);
    const mat = new MeshStandardMaterial({ color: 0x4488cc });

    assets.beginFrame();
    const entry = assets.ensureRuntimeMaterial(mat, { geometry: transientGeo });
    expect(entry).toBeDefined();
    if (!entry || !transientGeo) return;

    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, entry, transientGeo, 1, false)).toBe(entry);
    const internalRevalOpts = (assets as unknown as { revalOpts: { geometry: unknown } }).revalOpts;
    expect(internalRevalOpts.geometry).toBeUndefined();

    mat.roughness = 0.12;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, entry, transientGeo, 1, false)).toBeUndefined();
    expect(internalRevalOpts.geometry).toBeUndefined();
    transientGeo.dispose();
    transientGeo = undefined;
  });

  it('detects newly attached secondary attributes, version bumps, drawRange, index, and groups edits on fast-path geometries', () => {
    const { renderer } = createMockRenderer();
    const assets = new ThinThreeAssetBridge(renderer);
    for (const secName of ['color', 'tangent', 'uv1', 'uv2', 'uv3'] as const) {
      const geo = new BoxGeometry(1, 1, 1);
      assets.beginFrame();
      const gEntry = assets.ensureRuntimeGeometry(geo);
      expect(gEntry).toBeDefined();
      if (!gEntry) return;

      assets.beginFrame();
      expect(assets.revalidateRuntimeGeometry(geo, gEntry, false)).toBe(gEntry);

      const count = geo.getAttribute('position').count;
      const itemSize = secName === 'tangent' ? 4 : secName === 'color' ? 3 : 2;
      geo.setAttribute(secName, new BufferAttribute(new Float32Array(count * itemSize), itemSize));
      assets.beginFrame();
      expect(assets.revalidateRuntimeGeometry(geo, gEntry, false)).toBeUndefined();
    }

    const geo2 = new BoxGeometry(1, 1, 1);
    assets.beginFrame();
    const e2 = assets.ensureRuntimeGeometry(geo2);
    expect(e2).toBeDefined();
    if (!e2) return;

    geo2.setDrawRange(0, 12);
    assets.beginFrame();
    expect(assets.revalidateRuntimeGeometry(geo2, e2, false)).toBeUndefined();

    const e3 = assets.ensureRuntimeGeometry(geo2);
    expect(e3).toBeDefined();
    if (!e3) return;
    (geo2.getAttribute('position') as BufferAttribute).needsUpdate = true;
    assets.beginFrame();
    expect(assets.revalidateRuntimeGeometry(geo2, e3, false)).toBeUndefined();

    const e4 = assets.ensureRuntimeGeometry(geo2);
    expect(e4).toBeDefined();
    if (!e4) return;
    geo2.addGroup(0, 6, 0);
    assets.beginFrame();
    expect(assets.revalidateRuntimeGeometry(geo2, e4, false)).toBeUndefined();
  });

  it('detects standard texture slot swaps, sampler mutations, auto-UV transforms, manual UV matrices, flipY, and channel edits', () => {
    const { renderer } = createMockRenderer();
    const assets = new ThinThreeAssetBridge(renderer);
    const geo = new BoxGeometry(1, 1, 1);
    const texA = makeTex(200, 100, 50);
    const texB = makeTex(50, 100, 200);
    const mat = new MeshStandardMaterial({ map: texA });

    const assertInvalidatedAndRebind = () => {
      assets.beginFrame();
      const prev = assets.ensureRuntimeMaterial(mat, { geometry: geo });
      expect(prev).toBeDefined();
      return prev;
    };

    let cur = assertInvalidatedAndRebind();
    if (!cur) return;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, cur, geo, 1, false)).toBe(cur);

    // Auto-UV offset / repeat / rotation / center
    texA.offset.x = 0.25;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, cur, geo, 1, false)).toBeUndefined();
    cur = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    if (!cur) return;

    texA.repeat.y = 2.0;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, cur, geo, 1, false)).toBeUndefined();
    cur = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    if (!cur) return;

    texA.rotation = 0.5;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, cur, geo, 1, false)).toBeUndefined();
    cur = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    if (!cur) return;

    // Sampler wrap / filter & channel / flipY
    texA.wrapS = RepeatWrapping;
    texA.minFilter = LinearFilter;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, cur, geo, 1, false)).toBeUndefined();
    cur = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    if (!cur) return;

    texA.channel = 1;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, cur, geo, 1, false)).toBeUndefined();
    cur = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    if (!cur) return;

    texA.flipY = !texA.flipY;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, cur, geo, 1, false)).toBeUndefined();
    cur = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    if (!cur) return;

    // Manual matrixAutoUpdate = false UV matrix mutation & slot swap
    texA.matrixAutoUpdate = false;
    texA.matrix.elements[6] = 0.75;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, cur, geo, 1, false)).toBeUndefined();
    cur = assets.ensureRuntimeMaterial(mat, { geometry: geo });
    if (!cur) return;

    mat.map = texB;
    assets.beginFrame();
    expect(assets.revalidateRuntimeMaterial(mat, cur, geo, 1, false)).toBeUndefined();
  });
});
