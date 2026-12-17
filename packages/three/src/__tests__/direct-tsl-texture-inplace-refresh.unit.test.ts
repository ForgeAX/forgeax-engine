import {
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  BoxGeometry,
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  FloatType,
  Mesh,
  RepeatWrapping,
  RGBAFormat,
  Scene,
} from 'three/src/Three.Core.js';
import { texture, uv } from 'three/src/Three.TSL.js';
import { MeshStandardNodeMaterial } from 'three/src/Three.WebGPU.js';
import { describe, expect, it, vi } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';

function createMockHarness() {
  let nextMeshId = 1;
  let nextMatId = 1;
  let nextTexId = 1;
  let nextObjId = 1;
  const meshRecords = new Map<string, unknown>();
  const texIdByKey = new Map<string, { id: number; w: number; h: number }>();
  const upsertCounts: number[] = [];

  const ensureMesh = vi.fn((input: { key: string }) => {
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
  const ensureMaterial = vi.fn(() => ok(nextMatId++ as MaterialId));
  const removeMaterial = vi.fn();
  const ensureTexture = vi.fn((input: { key: string; width: number; height: number }) => {
    const id = nextTexId++;
    texIdByKey.set(input.key, { id, w: input.width, h: input.height });
    return ok(id as TextureId);
  });
  const updateTexture = vi.fn((input: { key: string; width: number; height: number }) => {
    const prev = texIdByKey.get(input.key);
    if (prev !== undefined && prev.w === input.width && prev.h === input.height) {
      return ok(prev.id as TextureId);
    }
    const id = nextTexId++;
    texIdByKey.set(input.key, { id, w: input.width, h: input.height });
    return ok(id as TextureId);
  });
  const renderer = {
    supportsScene4Bgl: true,
    ensureMesh,
    getMeshRecord: (key: string) => meshRecords.get(key),
    ensureMaterial,
    getMaterialRecord: () => undefined,
    ensureTexture,
    updateTexture,
    ensureSampler: vi.fn(() => ok(1)),
    getSamplerId: () => 1,
    registerCustomShader: vi.fn(() => ok(undefined)),
    updateMaterialExtraParams: vi.fn(() => true),
    removeMesh: vi.fn(),
    removeMaterial,
    removeTexture: vi.fn(),
  } as unknown as KernelStandardSceneRenderer;

  const source = {
    sceneRevision: 0,
    allocateObjectId: () => nextObjId++,
    releaseObjectId: () => {},
    updateSyncMeta: () => {},
    commitSceneDelta: (cb: (w: unknown) => void) => {
      source.sceneRevision += 1;
      let frameUpserts = 0;
      cb({
        upsertObjects: (rows: readonly unknown[]) => {
          frameUpserts += rows.length;
        },
        removeObjects: () => {},
        setTransforms: () => {},
        setInstanceParams: () => {},
        setSkinJoints: () => {},
      });
      upsertCounts.push(frameUpserts);
      return ok(undefined);
    },
    dispose: () => {},
  };

  const assets = new ThreeDirectAssetCache(renderer);
  const sink = new ThreeDirectSceneSink({} as never, renderer, assets, undefined, source as never);
  return { assets, sink, ensureMaterial, removeMaterial, updateTexture, upsertCounts };
}

describe('Direct TSL texture in-place version refresh', () => {
  it('reuses cached DirectMaterialEntry and emits zero upserts when a bound TSL DataTexture updates pixels in place', () => {
    const { assets, sink, ensureMaterial, removeMaterial, updateTexture, upsertCounts } =
      createMockHarness();

    const windTex = new DataTexture(new Float32Array(16), 2, 2, RGBAFormat, FloatType);
    windTex.wrapS = ClampToEdgeWrapping;
    windTex.wrapT = ClampToEdgeWrapping;
    windTex.needsUpdate = true;

    const matA = new MeshStandardNodeMaterial();
    matA.colorNode = texture(windTex, uv());
    const matB = new MeshStandardNodeMaterial();
    matB.colorNode = texture(windTex, uv());

    const scene = new Scene();
    const meshA1 = new Mesh(new BoxGeometry(1, 1, 1), matA);
    const meshA2 = new Mesh(new BoxGeometry(1, 1, 1), matA);
    const meshB = new Mesh(new BoxGeometry(1, 1, 1), matB);
    scene.add(meshA1, meshA2, meshB);

    // Frame 1: initial registration
    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    const initialMatCalls = ensureMaterial.mock.calls.length;
    expect(initialMatCalls).toBe(2);
    expect(removeMaterial).not.toHaveBeenCalled();

    // Frames 2..6: simulate per-frame wind histTex.needsUpdate = true with identical dimensions
    const samplerSpy = vi.spyOn(assets, 'ensureSamplerKeyForTexture');
    for (let f = 0; f < 5; f++) {
      windTex.needsUpdate = true;
      assets.beginFrameEpoch();
      expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(
        true,
      );
    }

    // Must upload the updated texture in-place once per frame without ever re-registering materials
    // or re-checking samplers per material (tslTexGpuGens hits O(1) after ensureTexture syncs once).
    expect(updateTexture).toHaveBeenCalledTimes(5);
    expect(samplerSpy).toHaveBeenCalledTimes(5);
    expect(ensureMaterial).toHaveBeenCalledTimes(initialMatCalls);
    expect(removeMaterial).not.toHaveBeenCalled();
    expect(upsertCounts.slice(1)).toEqual([0, 0, 0, 0, 0]);

    // Changing sampler wrap mode alongside needsUpdate must rebuild the material cleanly.
    windTex.wrapS = RepeatWrapping;
    windTex.needsUpdate = true;
    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(ensureMaterial.mock.calls.length).toBeGreaterThan(initialMatCalls);
    expect(removeMaterial).toHaveBeenCalled();

    // Resizing the DataTexture so updateTexture returns a new TextureId must also rebuild the material.
    const matCallsBeforeResize = ensureMaterial.mock.calls.length;
    const removeCallsBeforeResize = removeMaterial.mock.calls.length;
    windTex.image = { data: new Float32Array(64), width: 4, height: 4 };
    windTex.needsUpdate = true;
    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(ensureMaterial.mock.calls.length).toBeGreaterThan(matCallsBeforeResize);
    expect(removeMaterial.mock.calls.length).toBeGreaterThan(removeCallsBeforeResize);
  });

  it('detects silent non-static property, UV repeat, and polygonOffset mutations on TSL materials', () => {
    const { assets, sink, ensureMaterial } = createMockHarness();
    const mapTex = new DataTexture(new Float32Array(16), 2, 2, RGBAFormat, FloatType);
    mapTex.needsUpdate = true;

    const mat = new MeshStandardNodeMaterial({ color: 0x336699, roughness: 0.4 });
    // `texture(mapTex)` (without explicit uv()) emits a `texture-matrix` reader exercising FUSED_TEX_MAT3.
    mat.colorNode = texture(mapTex);

    const geo = new BoxGeometry(1, 1, 1);
    const scene = new Scene();
    scene.add(new Mesh(geo, mat));

    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    const entry = assets.ensureMaterial(mat, false, 'triangle-list', geo);
    expect(entry).toBeDefined();
    const callsAfterInit = ensureMaterial.mock.calls.length;

    // Silent scalar mutations (roughness + color) must be caught immediately on non-static material.
    mat.roughness = 0.85;
    mat.color = new Color(0xff2200);
    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(entry?.roughness).toBeCloseTo(0.85);
    expect(entry?.baseColor[0]).toBeCloseTo(1.0);
    expect(ensureMaterial.mock.calls.length).toBeGreaterThan(callsAfterInit);

    // Silent texture UV repeat mutation must update TSL texture-matrix extra params immediately.
    const extraBefore = entry?.tslExtraParams ? new Float32Array(entry.tslExtraParams) : undefined;
    mapTex.repeat.set(3, 5);
    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(extraBefore).toBeDefined();
    expect(entry?.tslExtraParams).toBeDefined();
    let diff = false;
    if (extraBefore !== undefined && entry?.tslExtraParams !== undefined) {
      for (let i = 0; i < extraBefore.length; i++) {
        if (extraBefore[i] !== entry.tslExtraParams[i]) {
          diff = true;
          break;
        }
      }
    }
    expect(diff).toBe(true);

    // Structural polygonOffset mutation triggers rebuild under Three.js material.needsUpdate contract.
    const callsBeforeBias = ensureMaterial.mock.calls.length;
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = 2;
    mat.polygonOffsetUnits = 4;
    mat.needsUpdate = true;
    assets.beginFrameEpoch();
    expect(sink.syncScene(scene, { shadowMapEnabled: false, updateMatrices: true }).ok).toBe(true);
    expect(ensureMaterial.mock.calls.length).toBeGreaterThan(callsBeforeBias);
  });
});
