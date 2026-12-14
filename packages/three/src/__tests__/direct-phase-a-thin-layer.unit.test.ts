import {
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
  type SamplerId,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import {
  BoxGeometry,
  BufferAttribute,
  Color,
  DataTexture,
  DoubleSide,
  MeshStandardMaterial,
  RGBAFormat,
  UnsignedByteType,
  Vector3,
} from 'three/src/Three.Core.js';
import { texture, uniform, vec3 } from 'three/src/Three.TSL.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { DirectCompatibilityLedger } from '../direct/direct-compat-ledger';
import {
  configureMaterialContractAuditTestHooks,
  setMaterialContractAuditMode,
  setStatic,
} from '../direct/direct-static-contract';

function createMockRenderer() {
  let nextTexId = 1;
  let nextMatId = 1;
  let nextSamplerId = 1;
  const samplers = new Map<string, SamplerId>();
  const stats = {
    ensureMaterialCalls: 0,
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
    removeMaterial: () => true,
    getMaterialRecord: () => undefined,
    ensureMesh: () => ok(1 as never),
    removeMesh: () => true,
  } as unknown as KernelStandardSceneRenderer;
  return { renderer, stats };
}

function makeTex(r: number, g: number, b: number): DataTexture {
  const t = new DataTexture(new Uint8Array([r, g, b, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  t.needsUpdate = true;
  return t;
}

describe('Phase A ThreeDirect thin-layer material contracts', () => {
  afterEach(() => {
    setMaterialContractAuditMode('off');
    configureMaterialContractAuditTestHooks();
  });

  it('validates dynamic material structure, scalars, and texture versions once per frame', () => {
    const { renderer, stats } = createMockRenderer();
    const assets = new ThreeDirectAssetCache(renderer);
    const geo = new BoxGeometry(1, 1, 1);
    const texA = makeTex(255, 0, 0);
    const texB = makeTex(0, 255, 0);
    const mat = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.4, map: texA });

    assets.beginFrameEpoch();
    const e1 = assets.ensureMaterial(mat, false, 'triangle-list', geo);
    expect(e1).toBeDefined();
    if (e1 === undefined) return;
    expect(stats.ensureMaterialCalls).toBe(1);

    // Direct mutations of a dynamic material must invalidate its previous binding and pipeline.
    mat.side = DoubleSide;
    mat.normalMap = texB;
    assets.beginFrameEpoch();
    const eStructure = assets.validateCachedMaterialEntry(e1, mat, false, 'triangle-list', geo);
    expect(eStructure).toBeDefined();
    if (eStructure === undefined) return;
    expect(eStructure).not.toBe(e1);
    expect(eStructure.doubleSided).toBe(true);
    expect(eStructure.textures.normTex?.source).toBe(texB);
    expect(stats.ensureMaterialCalls).toBe(2);

    // Scalar change WITHOUT needsUpdate=true STILL updates immediately.
    mat.roughness = 0.8;
    assets.beginFrameEpoch();
    const eScalar = assets.validateCachedMaterialEntry(
      eStructure,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(eScalar).toBe(eStructure);
    expect(eStructure.roughness).toBeCloseTo(0.8);

    // Texture content update (tex.needsUpdate / tex.version) WITHOUT material.needsUpdate STILL syncs.
    texA.needsUpdate = true;
    assets.beginFrameEpoch();
    const eTexVer = assets.validateCachedMaterialEntry(
      eStructure,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(eTexVer).toBe(eStructure);

    // Setting material.needsUpdate = true bumps material.version and rebuilds cleanly.
    mat.needsUpdate = true;
    assets.beginFrameEpoch();
    const eRebuilt = assets.validateCachedMaterialEntry(
      eStructure,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(eRebuilt).toBeDefined();
    expect(eRebuilt).not.toBe(eStructure);
    expect(eRebuilt?.doubleSided).toBe(true);
    expect(eRebuilt?.textures.normTex?.source).toBe(texB);
  });

  it('deduplicates shared UniformNode polling once per frame across many TSL materials and tier-2 static materials', () => {
    const { renderer, stats } = createMockRenderer();
    const assets = new ThreeDirectAssetCache(renderer);
    const geo = new BoxGeometry(1, 1, 1);

    const backingColor = new Color(0.2, 0.4, 0.6);
    const uShared = uniform(backingColor);
    let valueReads = 0;
    const originalVal = uShared.value;
    Object.defineProperty(uShared, 'value', {
      configurable: true,
      get() {
        valueReads += 1;
        return originalVal;
      },
    });

    const materials: MeshBasicNodeMaterial[] = [];
    const entries: NonNullable<ReturnType<ThreeDirectAssetCache['ensureMaterial']>>[] = [];
    assets.beginFrameEpoch();
    for (let i = 0; i < 8; i++) {
      const m = new MeshBasicNodeMaterial();
      m.colorNode = uShared.mul(0.5 + i * 0.05);
      if (i === 7) setStatic(m);
      const e = assets.ensureMaterial(m, false, 'triangle-list', geo);
      expect(e).toBeDefined();
      if (e === undefined) return;
      materials.push(m);
      entries.push(e);
    }

    // Steady frame: shared UniformNode is read ONCE across all 8 materials, zero extraParams uploads!
    valueReads = 0;
    stats.updateExtraParamsCalls = 0;
    assets.beginFrameEpoch();
    for (let i = 0; i < materials.length; i++) {
      const entry = entries[i];
      const mat = materials[i];
      if (entry === undefined || mat === undefined) continue;
      expect(assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geo)).toBe(
        entry,
      );
    }
    expect(valueReads).toBe(1);
    expect(stats.updateExtraParamsCalls).toBe(0);

    // Mutate shared UniformNode: polled ONCE on material #0, then updates visible materials #0..#5 and #7
    // (skipping culled material #6 this frame).
    backingColor.setRGB(0.9, 0.1, 0.3);
    valueReads = 0;
    stats.updateExtraParamsCalls = 0;
    assets.beginFrameEpoch();
    for (let i = 0; i < materials.length; i++) {
      if (i === 6) continue;
      const entry = entries[i];
      const mat = materials[i];
      if (entry === undefined || mat === undefined) continue;
      assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geo);
    }
    expect(stats.updateExtraParamsCalls).toBe(7);

    // Next frame with NO uniform change: materials #0..#5 and #7 skip upload, while previously-culled
    // material #6 STILL catches up because lastChangedEpoch > entry.lastTslUniformSyncEpoch!
    valueReads = 0;
    stats.updateExtraParamsCalls = 0;
    assets.beginFrameEpoch();
    for (let i = 0; i < materials.length; i++) {
      const entry = entries[i];
      const mat = materials[i];
      if (entry === undefined || mat === undefined) continue;
      assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geo);
    }
    expect(valueReads).toBe(2); // 1 poll + 1 pack for material #6 catching up
    expect(stats.updateExtraParamsCalls).toBe(1);
  });

  it('caches geometry attr signatures by geometry.id with zero WeakRef allocations across shared TSL materials', () => {
    const { renderer } = createMockRenderer();
    const assets = new ThreeDirectAssetCache(renderer);
    const geoA = new BoxGeometry(1, 1, 1);
    const geoB = new BoxGeometry(2, 2, 2);
    const uVal = uniform(new Vector3(1, 0, 0));
    const mat = new MeshBasicNodeMaterial();
    mat.colorNode = uVal;

    assets.beginFrameEpoch();
    const entry = assets.ensureMaterial(mat, false, 'triangle-list', geoA);
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    // Warm geoB id in cache
    assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geoB);

    const origWeakRef = globalThis.WeakRef;
    const weakRefCtor = vi.fn((target: object) => new origWeakRef(target));
    vi.stubGlobal('WeakRef', weakRefCtor);
    try {
      for (let f = 0; f < 5; f++) {
        assets.beginFrameEpoch();
        expect(assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geoA)).toBe(
          entry,
        );
        expect(assets.validateCachedMaterialEntry(entry, mat, false, 'triangle-list', geoB)).toBe(
          entry,
        );
      }
      expect(weakRefCtor).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal('WeakRef', origWeakRef);
    }
  });

  it('rebinds changed, added, and cleared texture slots on dynamic materials', () => {
    const { renderer, stats } = createMockRenderer();
    const assets = new ThreeDirectAssetCache(renderer);
    const violations: string[] = [];
    setMaterialContractAuditMode('strict');
    configureMaterialContractAuditTestHooks({
      onViolation: (detail) => violations.push(detail),
    });

    const geo = new BoxGeometry(1, 1, 1);
    const texA = makeTex(255, 0, 0);
    const texB = makeTex(0, 0, 255);
    const normA = makeTex(128, 128, 255);
    const normB = makeTex(128, 255, 128);

    // 1. Standard material: already-bound mat.map & mat.normalMap swap (texA -> texB) & clear (tex -> null)
    const stdMat = new MeshStandardMaterial({ name: 'swap_std', map: texA, normalMap: normA });
    assets.beginFrameEpoch();
    const s1 = assets.ensureMaterial(stdMat, false, 'triangle-list', geo);
    expect(s1).toBeDefined();
    if (s1 === undefined) return;
    const stdCallsAfterInit = stats.ensureMaterialCalls;

    setMaterialContractAuditMode('off');
    stdMat.map = texB;
    assets.beginFrameEpoch();
    const s2 = assets.validateCachedMaterialEntry(s1, stdMat, false, 'triangle-list', geo);
    expect(s2).toBeDefined();
    expect(s2).not.toBe(s1);
    expect(s2?.textures.mapTex?.source).toBe(texB);
    expect(stats.ensureMaterialCalls).toBeGreaterThan(stdCallsAfterInit);

    // Swap normalMap under strict audit: must rebind cleanly with 0 audit violations
    setMaterialContractAuditMode('strict');
    stdMat.normalMap = normB;
    assets.beginFrameEpoch();
    const s3 = assets.validateCachedMaterialEntry(
      s2 as NonNullable<typeof s2>,
      stdMat,
      false,
      'triangle-list',
      geo,
    );
    expect(s3).toBeDefined();
    expect(s3).not.toBe(s2);
    expect(s3?.textures.normTex?.source).toBe(normB);
    expect(violations).toEqual([]);

    // Clear bound slot (tex -> null) falls back cleanly to rebuild
    setMaterialContractAuditMode('off');
    stdMat.map = null;
    assets.beginFrameEpoch();
    const s4 = assets.validateCachedMaterialEntry(
      s3 as NonNullable<typeof s3>,
      stdMat,
      false,
      'triangle-list',
      geo,
    );
    expect(s4).toBeDefined();
    expect(s4).not.toBe(s3);
    expect(s4?.textures.mapTex).toBeUndefined();

    // Adding a texture to a previously empty slot takes effect on the next frame.
    const callsBeforeNullAdd = stats.ensureMaterialCalls;
    stdMat.map = texA;
    assets.beginFrameEpoch();
    const s5 = assets.validateCachedMaterialEntry(
      s4 as NonNullable<typeof s4>,
      stdMat,
      false,
      'triangle-list',
      geo,
    );
    expect(s5).toBeDefined();
    expect(s5).not.toBe(s4);
    expect(s5?.textures.mapTex?.source).toBe(texA);
    expect(stats.ensureMaterialCalls).toBe(callsBeforeNullAdd + 1);

    // Explicit material invalidation still creates a fresh entry with the new binding.
    stdMat.needsUpdate = true;
    assets.beginFrameEpoch();
    const s6 = assets.validateCachedMaterialEntry(
      s5 as NonNullable<typeof s5>,
      stdMat,
      false,
      'triangle-list',
      geo,
    );
    expect(s6).toBeDefined();
    expect(s6).not.toBe(s5);
    expect(s6?.textures.mapTex?.source).toBe(texA);

    // 2. TSL TextureNode.value swap (texA -> texB -> texA) without material.needsUpdate or audit violations
    const texNode = texture(texA);
    const tslMat = new MeshBasicNodeMaterial({ name: 'baker_mat' });
    tslMat.colorNode = texNode;

    assets.beginFrameEpoch();
    const e1 = assets.ensureMaterial(tslMat, false, 'triangle-list', geo);
    expect(e1).toBeDefined();
    if (e1 === undefined) return;
    const callsAfterInit = stats.ensureMaterialCalls;

    setMaterialContractAuditMode('off');
    texNode.value = texB;
    assets.beginFrameEpoch();
    const e2 = assets.validateCachedMaterialEntry(e1, tslMat, false, 'triangle-list', geo);
    expect(e2).toBeDefined();
    expect(e2).not.toBe(e1);
    expect(stats.ensureMaterialCalls).toBeGreaterThan(callsAfterInit);

    setMaterialContractAuditMode('strict');
    texNode.value = texA;
    assets.beginFrameEpoch();
    const e3 = assets.validateCachedMaterialEntry(
      e2 as NonNullable<typeof e2>,
      tslMat,
      false,
      'triangle-list',
      geo,
    );
    expect(e3).toBeDefined();
    expect(e3).not.toBe(e2);
    expect(violations).toEqual([]);
  });

  it('catches silent structural, null->tex slot addition, TSL root, and geometry attr mutations under --contract-audit=strict', () => {
    const { renderer } = createMockRenderer();
    const ledger = new DirectCompatibilityLedger();
    const assets = new ThreeDirectAssetCache(renderer, ledger);
    const violations: string[] = [];
    setMaterialContractAuditMode('strict');
    configureMaterialContractAuditTestHooks({
      onViolation: (detail) => violations.push(detail),
    });

    const geo = new BoxGeometry(1, 1, 1);
    const texB = makeTex(0, 0, 255);
    const mat = new MeshStandardNodeMaterial({ name: 'audit_mat' });
    mat.colorNode = vec3(1, 0, 0);

    assets.beginFrameEpoch();
    const e1 = assets.ensureMaterial(mat, false, 'triangle-list', geo);
    expect(e1).toBeDefined();
    if (e1 === undefined) return;

    // 1. Silent side + unbound null->tex material.map addition without material.needsUpdate = true
    mat.side = DoubleSide;
    mat.map = texB;
    assets.beginFrameEpoch();
    const e2 = assets.validateCachedMaterialEntry(e1, mat, false, 'triangle-list', geo);
    expect(e2).toBeDefined();
    expect(e2).not.toBe(e1);
    expect(violations.some((v) => v.includes('audit_mat') && v.includes('side'))).toBe(true);
    expect(violations.some((v) => v.includes('map added (null -> tex)'))).toBe(true);

    // 2. Silent TSL root node swap without material.needsUpdate = true
    if (e2 === undefined) return;
    mat.colorNode = vec3(0, 1, 0);
    assets.beginFrameEpoch();
    const e3 = assets.validateCachedMaterialEntry(e2, mat, false, 'triangle-list', geo);
    expect(e3).toBeDefined();
    expect(e3).not.toBe(e2);
    expect(violations.some((v) => v.includes('TSL surface root node changed'))).toBe(true);

    // 3. Silent geometry attribute mutation on cached geometry.id
    if (e3 === undefined) return;
    geo.setAttribute('color', new BufferAttribute(new Float32Array(24 * 3), 3));
    assets.beginFrameEpoch();
    assets.validateCachedMaterialEntry(e3, mat, false, 'triangle-list', geo);
    expect(violations.some((v) => v.includes('mutated attribute layout'))).toBe(true);
    expect(ledger.snapshot().issues.some((i) => i.code === 'material-contract-violation')).toBe(
      true,
    );

    // 4. throwOnViolation mode throws immediately on next silent mutation
    configureMaterialContractAuditTestHooks({ throwOnViolation: true });
    const std = new MeshStandardMaterial({ name: 'throw_mat' });
    assets.beginFrameEpoch();
    const se1 = assets.ensureMaterial(std, false, 'triangle-list', geo);
    expect(se1).toBeDefined();
    if (se1 === undefined) return;
    std.transparent = true;
    assets.beginFrameEpoch();
    expect(() => assets.validateCachedMaterialEntry(se1, std, false, 'triangle-list', geo)).toThrow(
      /\[three-contract-audit\].*throw_mat.*transparent/,
    );
  });
});
