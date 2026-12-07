import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import { Color } from 'three/src/Three.Core.js';
import { color, Fn, float, mix, uniform, uv, vec3 } from 'three/src/Three.TSL.js';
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
});
