import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import { modelNormalMatrix } from 'three/src/nodes/accessors/ModelNode.js';
import { screenSize, viewport } from 'three/src/nodes/display/ScreenNode.js';
import PhysicalLightingModel from 'three/src/nodes/functions/PhysicalLightingModel.js';
import { Color, DataArrayTexture, DataTexture, Vector3 } from 'three/src/Three.Core.js';
import {
  color,
  dFdx,
  dFdy,
  Fn,
  float,
  materialReference,
  mix,
  normalView,
  texture,
  uniform,
  uv,
  vec3,
} from 'three/src/Three.TSL.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearDirectNodeSurfaceTemplateCache,
  flushDirectTslTemplateDiskCache,
  getDirectNodeSurfaceTemplateCacheStats,
  packDirectNodeSurfaceExtraParams,
  prepareDirectNodeSurface,
  setDirectTslTemplateStore,
} from '../direct/direct-node-surface';
import {
  getKernelCustomSurfaceShaderFingerprint,
  mergePersistedTslCachePayloads,
  serializePersistableTslTemplate,
  TSL_TEMPLATE_DISK_CACHE_VERSION,
} from '../direct/direct-tsl-disk-cache';

function createMemoryBacking(initial: string | null = null, readOnlySeed: string | null = null) {
  let blob: string | null = initial;
  let loads = 0;
  let seedLoads = 0;
  let saves = 0;
  return {
    store: {
      ...(readOnlySeed !== null
        ? {
            loadReadOnlySeed() {
              seedLoads += 1;
              return readOnlySeed;
            },
          }
        : {}),
      load() {
        loads += 1;
        return blob;
      },
      save(payload: string) {
        saves += 1;
        blob = payload;
      },
    },
    get blob() {
      return blob;
    },
    get loads() {
      return loads;
    },
    get seedLoads() {
      return seedLoads;
    },
    get saves() {
      return saves;
    },
  };
}

describe('DirectNodeSurface persistent TSL->WGSL template disk cache', () => {
  afterEach(() => {
    setDirectTslTemplateStore(null);
    clearDirectNodeSurfaceTemplateCache();
  });

  it('persists compiled TSL plan and hits disk across a simulated restart with live uniform rebinding', () => {
    const backing = createMemoryBacking();
    setDirectTslTemplateStore(backing.store);
    clearDirectNodeSurfaceTemplateCache();

    // Cold launch: compile a TSL material with dynamic uniforms.
    const uTint1 = uniform(new Color(0.1, 0.2, 0.3));
    const uMix1 = uniform(0.25);
    const mat1 = new MeshStandardNodeMaterial();
    mat1.colorNode = mix(color(0x224466), uTint1, uMix1.mul(uv().x));
    mat1.roughnessNode = float(0.6);

    const coldPlan = prepareDirectNodeSurface(mat1, false);
    expect(coldPlan).toBeDefined();
    expect(coldPlan?.wgsl.length).toBeGreaterThan(200);
    flushDirectTslTemplateDiskCache();
    expect(backing.saves).toBe(1);
    expect(backing.blob).not.toBeNull();

    // Simulate process restart: clear in-memory cache and re-attach a fresh store backed by saved bytes.
    const warmBacking = createMemoryBacking(backing.blob);
    setDirectTslTemplateStore(warmBacking.store);
    clearDirectNodeSurfaceTemplateCache();

    const uTint2 = uniform(new Color(0.9, 0.8, 0.7));
    const uMix2 = uniform(0.75);
    const mat2 = new MeshStandardNodeMaterial();
    mat2.colorNode = mix(color(0x224466), uTint2, uMix2.mul(uv().x));
    mat2.roughnessNode = float(0.6);

    const warmPlan = prepareDirectNodeSurface(mat2, false);
    expect(warmPlan).toBeDefined();
    expect(warmPlan?.shaderKey).toBe(coldPlan?.shaderKey);
    expect(warmPlan?.wgsl).toBe(coldPlan?.wgsl);

    const stats = getDirectNodeSurfaceTemplateCacheStats();
    expect(stats.diskHits).toBe(1);
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(0);

    // Verify warm-rebound uniforms read mat2's live values (not stale mat1 values).
    const coldBuf = new Float32Array(Math.max(4, (coldPlan?.extraVec4Count ?? 1) * 4));
    const warmBuf = new Float32Array(Math.max(4, (warmPlan?.extraVec4Count ?? 1) * 4));
    if (coldPlan) packDirectNodeSurfaceExtraParams(mat1, coldPlan, 0, coldBuf);
    if (warmPlan) packDirectNodeSurfaceExtraParams(mat2, warmPlan, 0, warmBuf);
    expect(Array.from(warmBuf)).not.toEqual(Array.from(coldBuf));
    expect(Array.from(warmBuf).some((v) => Math.abs(v - 0.75) < 1e-4)).toBe(true);
  });

  it('taints closure-factory Fn instances with identical source text and prevents false disk collisions', () => {
    const backing = createMemoryBacking();
    setDirectTslTemplateStore(backing.store);
    clearDirectNodeSurfaceTemplateCache();

    const makeClosureTint = (v: number) => Fn(() => vec3(v, 0.5, 0.25))();
    const matA = new MeshStandardNodeMaterial();
    matA.colorNode = makeClosureTint(0.15);
    const planA = prepareDirectNodeSurface(matA, false);
    expect(planA).toBeDefined();

    const matB = new MeshStandardNodeMaterial();
    matB.colorNode = makeClosureTint(0.85);
    const planB = prepareDirectNodeSurface(matB, false);
    expect(planB).toBeDefined();
    expect(planA?.wgsl).not.toBe(planB?.wgsl);

    flushDirectTslTemplateDiskCache();
    // Both closure-factory entries must have been evicted once the duplicate source was detected.
    const stats = getDirectNodeSurfaceTemplateCacheStats();
    expect(stats.diskEntries).toBe(0);
  });

  it('rejects templates with live closure-captured texture/uniform references from disk persistence', () => {
    const baseTemplate = {
      shaderKey: 'k1',
      attrSignature: 'pos',
      wgsl: '@fragment fn fs_main() {}',
      extraVec4Count: 1,
      maxTextureSlot: 0,
      usesFrameTime: false,
      usesCamera: false,
      uniformCount: 0,
      textureCount: 0,
      storageCount: 0,
      textureSpecs: [
        {
          kind: 'shared-texture-node',
          base: {
            name: 't0',
            slot: 0,
            group1Binding: 1,
            wgslType: 'texture_2d' as const,
            visibility: 2,
          },
        },
      ],
      storageSpecs: [],
      readerSpecs: [],
    };
    expect(serializePersistableTslTemplate(baseTemplate, [])).toBeUndefined();

    const withLiveUniform = {
      ...baseTemplate,
      textureSpecs: [],
      readerSpecs: [
        {
          dstOffset: 0,
          endOffset: 1,
          valueKind: 'scalar' as const,
          source: { kind: 'static' as const, source: { kind: 'uniform-node' } },
        },
      ],
    };
    expect(serializePersistableTslTemplate(withLiveUniform, [])).toBeUndefined();
  });

  it('ignores corrupt or version-mismatched disk payloads cleanly and recompiles', () => {
    const badVersion = JSON.stringify({ v: TSL_TEMPLATE_DISK_CACHE_VERSION + 99, entries: {} });
    const backing = createMemoryBacking(badVersion);
    setDirectTslTemplateStore(backing.store);
    clearDirectNodeSurfaceTemplateCache();

    const mat = new MeshStandardNodeMaterial();
    mat.colorNode = color(0xffaa33);
    const plan = prepareDirectNodeSurface(mat, false);
    expect(plan).toBeDefined();
    expect(getDirectNodeSurfaceTemplateCacheStats().diskHits).toBe(0);

    setDirectTslTemplateStore(createMemoryBacking('{not valid json').store);
    clearDirectNodeSurfaceTemplateCache();
    expect(prepareDirectNodeSurface(mat, false)).toBeDefined();
  });

  it('serves cold-start hits from a build-time read-only AOT seed without writing redundant device cache', () => {
    // 1. Harvest a compiled TSL material into a build-time seed payload.
    const harvestBacking = createMemoryBacking();
    setDirectTslTemplateStore(harvestBacking.store);
    clearDirectNodeSurfaceTemplateCache();

    const uTint1 = uniform(new Color(0.2, 0.4, 0.6));
    const matAot = new MeshStandardNodeMaterial();
    matAot.colorNode = mix(color(0x112233), uTint1, uv().y);
    matAot.roughnessNode = float(0.45);
    const harvestedPlan = prepareDirectNodeSurface(matAot, false);
    expect(harvestedPlan).toBeDefined();
    flushDirectTslTemplateDiskCache();
    const merged = mergePersistedTslCachePayloads([
      harvestBacking.blob ?? '',
      JSON.stringify({ v: TSL_TEMPLATE_DISK_CACHE_VERSION + 7, entries: {} }),
      '{bad json',
    ]);
    expect(merged.entryCount).toBe(1);
    expect(merged.skippedInvalid).toBe(2);

    // 2. Simulate first-ever cold launch on iOS/Android: empty writable store + read-only AOT seed.
    const coldBacking = createMemoryBacking(null, merged.payload);
    setDirectTslTemplateStore(coldBacking.store);
    clearDirectNodeSurfaceTemplateCache();

    const uTint2 = uniform(new Color(0.8, 0.7, 0.1));
    const matCold = new MeshStandardNodeMaterial();
    matCold.colorNode = mix(color(0x112233), uTint2, uv().y);
    matCold.roughnessNode = float(0.45);
    const coldPlan = prepareDirectNodeSurface(matCold, false);
    expect(coldPlan).toBeDefined();
    expect(coldPlan?.wgsl).toBe(harvestedPlan?.wgsl);
    flushDirectTslTemplateDiskCache();

    const statsAfterSeedHit = getDirectNodeSurfaceTemplateCacheStats();
    expect(statsAfterSeedHit.aotSeedEntries).toBe(1);
    expect(statsAfterSeedHit.aotSeedHits).toBe(1);
    expect(statsAfterSeedHit.diskHits).toBe(1);
    expect(statsAfterSeedHit.misses).toBe(0);
    // Crucial: read-only AOT hit must NOT redundantly flush the seed into writable flash.
    expect(coldBacking.saves).toBe(0);

    // 3. A brand-new runtime material not in the AOT seed compiles and persists only the delta.
    const matNew = new MeshStandardNodeMaterial();
    matNew.colorNode = color(0x44cc88);
    matNew.metalnessNode = float(0.9);
    expect(prepareDirectNodeSurface(matNew, false)).toBeDefined();
    flushDirectTslTemplateDiskCache();
    expect(coldBacking.saves).toBe(1);
    const written = JSON.parse(coldBacking.blob ?? '{}') as {
      v?: number;
      kernelShaderHash?: string;
      entries?: Record<string, unknown>;
    };
    expect(written.v).toBe(TSL_TEMPLATE_DISK_CACHE_VERSION);
    expect(written.kernelShaderHash).toBe(getKernelCustomSurfaceShaderFingerprint());
    expect(Object.keys(written.entries ?? {}).length).toBe(1);
  });

  it('invalidates persisted disk caches and AOT seeds automatically when kernelShaderHash changes', () => {
    // 1. Harvest a valid template payload with the live kernel shader fingerprint.
    const harvestBacking = createMemoryBacking();
    setDirectTslTemplateStore(harvestBacking.store);
    clearDirectNodeSurfaceTemplateCache();

    const mat = new MeshStandardNodeMaterial();
    mat.colorNode = color(0x33aa66);
    mat.roughnessNode = float(0.4);
    const freshPlan = prepareDirectNodeSurface(mat, false);
    expect(freshPlan).toBeDefined();
    flushDirectTslTemplateDiskCache();
    const rawValid = JSON.parse(harvestBacking.blob ?? '{}') as {
      v: number;
      kernelShaderHash: string;
      entries: Record<string, { wgsl: string }>;
    };
    expect(rawValid.kernelShaderHash).toBe(getKernelCustomSurfaceShaderFingerprint());

    // 2. Tamper only kernelShaderHash (keeping v identical) to simulate an engine shaders.ts upgrade.
    const staleWritable = JSON.stringify({
      ...rawValid,
      kernelShaderHash: '0000000000000000',
    });
    const staleSeed = JSON.stringify({
      v: rawValid.v,
      entries: rawValid.entries,
    });

    const merged = mergePersistedTslCachePayloads([staleWritable, staleSeed]);
    expect(merged.entryCount).toBe(0);
    expect(merged.skippedInvalid).toBe(2);

    const backing = createMemoryBacking(staleWritable, staleSeed);
    setDirectTslTemplateStore(backing.store);
    clearDirectNodeSurfaceTemplateCache();

    const recompiled = prepareDirectNodeSurface(mat, false);
    expect(recompiled).toBeDefined();
    const stats = getDirectNodeSurfaceTemplateCacheStats();
    expect(stats.diskHits).toBe(0);
    expect(stats.aotSeedHits).toBe(0);
    expect(stats.aotSeedEntries).toBe(0);
    expect(stats.misses).toBe(1);
  });

  it('caches shared MaterialReferenceNode across materials while distinguishing texture kinds', () => {
    const backing = createMemoryBacking();
    setDirectTslTemplateStore(backing.store);
    clearDirectNodeSurfaceTemplateCache();

    const sharedTintRef = materialReference('userData.tint', 'vec3');
    const sharedTexRef = materialReference('userData.albedo', 'texture');

    const make2dTex = () => new DataTexture(new Uint8Array(4), 1, 1);
    const makeArrTex = () => new DataArrayTexture(new Uint8Array(8), 1, 1, 2);

    const matA = new MeshStandardNodeMaterial();
    matA.userData = { tint: new Vector3(1, 0, 0), albedo: make2dTex() };
    matA.colorNode = (sharedTexRef as unknown as { rgb: { mul(v: unknown): unknown } }).rgb.mul(
      sharedTintRef,
    ) as never;

    const matB = new MeshStandardNodeMaterial();
    matB.userData = { tint: new Vector3(0, 1, 0), albedo: make2dTex() };
    matB.colorNode = (sharedTexRef as unknown as { rgb: { mul(v: unknown): unknown } }).rgb.mul(
      sharedTintRef,
    ) as never;

    const matArr = new MeshStandardNodeMaterial();
    matArr.userData = { tint: new Vector3(0, 0, 1), albedo: makeArrTex() };
    matArr.colorNode = (sharedTexRef as unknown as { rgb: { mul(v: unknown): unknown } }).rgb.mul(
      sharedTintRef,
    ) as never;

    const planA = prepareDirectNodeSurface(matA, false);
    expect(planA).toBeDefined();
    // After compiling matA, sharedTexRef.reference points to matA; matB must still hit template cache.
    const planB = prepareDirectNodeSurface(matB, false);
    expect(planB).toBeDefined();
    expect(planB?.shaderKey).toBe(planA?.shaderKey);
    expect(getDirectNodeSurfaceTemplateCacheStats().hits).toBe(1);

    // Different texture kind (DataArrayTexture vs 2D) must produce a distinct walk key, never collide.
    const planArr = prepareDirectNodeSurface(matArr, false);
    expect(planArr).toBeDefined();
    expect(getDirectNodeSurfaceTemplateCacheStats().hits).toBe(1);
    expect(getDirectNodeSurfaceTemplateCacheStats().misses).toBe(2);
  });

  it('walks deep TSL chains (>64 hops) without bailing out of template caching', () => {
    setDirectTslTemplateStore(null);
    clearDirectNodeSurfaceTemplateCache();

    const buildDeepChain = (uGain: ReturnType<typeof uniform>) => {
      let node = float(0.1).add(uGain);
      for (let i = 0; i < 80; i++) {
        node = node.mul(0.99).add(0.01);
      }
      return vec3(node, node, node);
    };

    const mat1 = new MeshStandardNodeMaterial();
    mat1.colorNode = buildDeepChain(uniform(0.2));
    const mat2 = new MeshStandardNodeMaterial();
    mat2.colorNode = buildDeepChain(uniform(0.7));

    const p1 = prepareDirectNodeSurface(mat1, false);
    const p2 = prepareDirectNodeSurface(mat2, false);
    expect(p1).toBeDefined();
    expect(p2).toBeDefined();
    expect(p2?.shaderKey).toBe(p1?.shaderKey);
    expect(getDirectNodeSurfaceTemplateCacheStats().hits).toBe(1);
  });

  it('hoists dFdx/dFdy(normalView) out of custom direct lighting loops and caches isomorphic custom LightingModel materials', () => {
    setDirectTslTemplateStore(null);
    clearDirectNodeSurfaceTemplateCache();

    class TestFoliageLightingModel extends PhysicalLightingModel {
      override direct(
        input: {
          lightDirection: unknown;
          lightColor: { mul(v: unknown): unknown };
          reflectedLight: { directSpecular: { addAssign(v: unknown): void } };
        },
        builder: { material: { foliageGainNode?: unknown } },
      ) {
        const dnx = dFdx(normalView);
        const dny = dFdy(normalView);
        const nVar = dnx.dot(dnx).add(dny.dot(dny));
        const gain = (builder.material.foliageGainNode ?? float(0.5)) as ReturnType<typeof float>;
        const specAA = float(1.0).div(float(1.0).add(nVar.mul(3.4)));
        input.reflectedLight.directSpecular.addAssign(input.lightColor.mul(gain.mul(specAA)));
      }
    }

    class TestFoliageNodeMaterial extends MeshStandardNodeMaterial {
      foliageGainNode: ReturnType<typeof uniform>;
      constructor(gain: number) {
        super();
        this.foliageGainNode = uniform(gain);
      }
      override setupLightingModel() {
        return new TestFoliageLightingModel();
      }
    }

    const f1 = new TestFoliageNodeMaterial(0.25);
    f1.colorNode = color(0x33aa44);
    const f2 = new TestFoliageNodeMaterial(0.85);
    f2.colorNode = color(0x33aa44);

    const p1 = prepareDirectNodeSurface(f1, false);
    expect(p1).toBeDefined();
    const wgsl = p1?.wgsl ?? '';
    // Derivative calls must be hoisted before the dynamic light loop and absent from forgeax_tsl_lm_direct.
    expect(wgsl).toContain('let _lm_dnx_view = dpdx(_lm_n_view);');
    expect(wgsl).toContain('let _lm_dny_view = dpdy(_lm_n_view);');
    const fnStart = wgsl.indexOf('fn forgeax_tsl_lm_direct(');
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = wgsl.indexOf('\n}\n', fnStart);
    const lmFnBody = wgsl.slice(fnStart, fnEnd > fnStart ? fnEnd : fnStart + 2000);
    expect(lmFnBody).not.toMatch(/\bdpdx(?:Coarse|Fine)?\s*\(/);
    expect(lmFnBody).not.toMatch(/\bdpdy(?:Coarse|Fine)?\s*\(/);

    // Second isomorphic custom LightingModel material must hit template cache with live uniform rebinding.
    const p2 = prepareDirectNodeSurface(f2, false);
    expect(p2).toBeDefined();
    expect(p2?.shaderKey).toBe(p1?.shaderKey);
    expect(getDirectNodeSurfaceTemplateCacheStats().hits).toBe(1);

    const buf1 = new Float32Array(Math.max(4, (p1?.extraVec4Count ?? 1) * 4));
    const buf2 = new Float32Array(Math.max(4, (p2?.extraVec4Count ?? 1) * 4));
    if (p1 && p2) {
      packDirectNodeSurfaceExtraParams(f1, p1, 0, buf1);
      packDirectNodeSurfaceExtraParams(f2, p2, 0, buf2);
    }
    expect(Array.from(buf1).some((v) => Math.abs(v - 0.25) < 1e-5)).toBe(true);
    expect(Array.from(buf2).some((v) => Math.abs(v - 0.85) < 1e-5)).toBe(true);
  });

  it('persists and rebinds ScreenNode, modelNormalMatrix, and self-materialReference templates across restarts', () => {
    const backing = createMemoryBacking();
    setDirectTslTemplateStore(backing.store);
    clearDirectNodeSurfaceTemplateCache();

    const makeMat = (gain: number) => {
      const m = new MeshStandardNodeMaterial();
      m.userData = { gain };
      const selfGain = materialReference('userData.gain', 'float', m);
      const scr = (screenSize as unknown as { x: { add(v: unknown): unknown } }).x.add(
        (viewport as unknown as { z: unknown }).z,
      );
      const mn = (modelNormalMatrix as unknown as { mul(v: unknown): { x: unknown } }).mul(
        vec3(0, 1, 0),
      ).x;
      m.colorNode = vec3(
        selfGain,
        (scr as { mul(v: unknown): unknown }).mul(float(0.0001)),
        mn,
      ) as never;
      return m;
    };

    const m1 = makeMat(0.25);
    const p1 = prepareDirectNodeSurface(m1, false);
    expect(p1).toBeDefined();
    flushDirectTslTemplateDiskCache();
    expect(backing.saves).toBe(1);

    // Simulate process restart with empty memory cache and persisted disk cache.
    const warmBacking = createMemoryBacking(backing.blob);
    setDirectTslTemplateStore(warmBacking.store);
    clearDirectNodeSurfaceTemplateCache();

    const m2 = makeMat(0.75);
    const p2 = prepareDirectNodeSurface(m2, false);
    expect(p2).toBeDefined();
    expect(p2?.shaderKey).toBe(p1?.shaderKey);
    const stats = getDirectNodeSurfaceTemplateCacheStats();
    expect(stats.diskHits).toBe(1);
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(0);

    const buf = new Float32Array(Math.max(4, (p2?.extraVec4Count ?? 1) * 4));
    if (p2) packDirectNodeSurfaceExtraParams(m2, p2, 0, buf);
    expect(Array.from(buf).some((v) => Math.abs(v - 0.75) < 1e-5)).toBe(true);
  });

  it('streaming 128-bit TSL walk distinguishes constants, -0 vs +0, and extra dynamic node keys', () => {
    setDirectTslTemplateStore(null);
    clearDirectNodeSurfaceTemplateCache();

    const mPlus0 = new MeshStandardNodeMaterial();
    mPlus0.colorNode = vec3(float(0.0), float(0.5), float(1.0));
    const mMinus0 = new MeshStandardNodeMaterial();
    const negZeroConst = float(0.0);
    (negZeroConst as unknown as { value: number }).value = -0.0;
    mMinus0.colorNode = vec3(negZeroConst, float(0.5), float(1.0));
    const mDiffConst = new MeshStandardNodeMaterial();
    mDiffConst.colorNode = vec3(float(0.25), float(0.5), float(1.0));
    const mExtraProp = new MeshStandardNodeMaterial();
    const extraNode = vec3(float(0.0), float(0.5), float(1.0));
    (extraNode as unknown as Record<string, unknown>).customVariantFlag = 'alt';
    mExtraProp.colorNode = extraNode;

    const pPlus0 = prepareDirectNodeSurface(mPlus0, false);
    const pMinus0 = prepareDirectNodeSurface(mMinus0, false);
    const pDiffConst = prepareDirectNodeSurface(mDiffConst, false);
    const pExtraProp = prepareDirectNodeSurface(mExtraProp, false);

    expect(pPlus0).toBeDefined();
    expect(pMinus0).toBeDefined();
    expect(pDiffConst).toBeDefined();
    expect(pExtraProp).toBeDefined();
    // All four must miss the template cache (zero false collisions across -0/+0, constants, or dynamic keys).
    const stats = getDirectNodeSurfaceTemplateCacheStats();
    expect(stats.hits).toBe(0);
    expect(stats.misses).toBe(4);
    expect(pDiffConst?.shaderKey).not.toBe(pPlus0?.shaderKey);

    // An identical copy of mExtraProp with the same extra dynamic key must hit cleanly.
    const mExtraProp2 = new MeshStandardNodeMaterial();
    const extraNode2 = vec3(float(0.0), float(0.5), float(1.0));
    (extraNode2 as unknown as Record<string, unknown>).customVariantFlag = 'alt';
    mExtraProp2.colorNode = extraNode2;
    const pExtraProp2 = prepareDirectNodeSurface(mExtraProp2, false);
    expect(pExtraProp2?.shaderKey).toBe(pExtraProp?.shaderKey);
    expect(getDirectNodeSurfaceTemplateCacheStats().hits).toBe(1);
  });

  it('reuses WeakRef-backed Fn closure templates while live and does not persist closure captures', () => {
    clearDirectNodeSurfaceTemplateCache();
    const sharedTex = new DataTexture(new Uint8Array(16), 2, 2);
    const sharedBias = uniform(0.25);
    const closedColor = Fn(() => texture(sharedTex, uv()).rgb.add(sharedBias));

    const m1 = new MeshStandardNodeMaterial();
    m1.colorNode = closedColor();
    const p1 = prepareDirectNodeSurface(m1, false);
    expect(p1).toBeDefined();
    expect(p1?.textureBindings.some((tb) => tb.texture === sharedTex)).toBe(true);
    expect(getDirectNodeSurfaceTemplateCacheStats().size).toBe(1);
    expect(getDirectNodeSurfaceTemplateCacheStats().misses).toBe(1);

    // Second material sharing the exact same Fn closure hits the in-memory WeakRef template.
    const m2 = new MeshStandardNodeMaterial();
    m2.colorNode = closedColor();
    const p2 = prepareDirectNodeSurface(m2, false);
    expect(p2?.shaderKey).toBe(p1?.shaderKey);
    expect(p2?.textureBindings.some((tb) => tb.texture === sharedTex)).toBe(true);
    expect(getDirectNodeSurfaceTemplateCacheStats().hits).toBe(1);
    expect(getDirectNodeSurfaceTemplateCacheStats().diskStores).toBe(0);
  });
});
