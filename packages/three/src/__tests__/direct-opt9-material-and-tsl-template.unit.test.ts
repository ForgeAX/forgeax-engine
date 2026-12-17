import {
  halfToFloat32,
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import {
  BoxGeometry,
  BufferAttribute,
  Color,
  CubeTexture,
  DataTexture,
  EquirectangularReflectionMapping,
  FloatType,
  LinearSRGBColorSpace,
  MeshStandardMaterial,
  RGBAFormat,
  SRGBColorSpace,
  type Texture,
  UnsignedByteType,
} from 'three/src/Three.Core.js';
import {
  Fn,
  float,
  materialColor,
  materialMetalness,
  materialRoughness,
  texture,
  uniform,
  vec3,
  vec4,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import {
  getDirectNodeSurfaceTemplateCacheStats,
  packDirectNodeSurfaceExtraParams,
  prepareDirectNodeSurface,
  readDirectNodeSurfaceTexturesInto,
} from '../direct/direct-node-surface';
import { bakeEquirectCubemapPayload } from '../direct/direct-texture-packing';

function createMockRenderer() {
  let nextMatId = 1;
  let nextTexId = 1;
  const stats = {
    ensureMaterialCalls: 0,
    removeMaterialCalls: 0,
    updateExtraParamsCalls: 0,
  };
  const renderer = {
    supportsScene4Bgl: true,
    ensureMesh: () =>
      ok({
        meshId: 1 as never,
        vertexCount: 24,
        indexCount: 36,
        submeshes: [{ firstIndex: 0, indexCount: 36, baseVertex: 0 }],
        boundsMin: [-0.5, -0.5, -0.5] as const,
        boundsMax: [0.5, 0.5, 0.5] as const,
      }),
    getMeshRecord: () => undefined,
    removeMesh: () => {},
    ensureTexture: () => ok(nextTexId++ as TextureId),
    removeTexture: () => {},
    registerExternalTexture: () => {},
    unregisterExternalTexture: () => {},
    getSamplerId: () => 1,
    ensureSampler: () => ok(1),
    registerCustomShader: () => ok(undefined),
    ensureMaterial: () => {
      stats.ensureMaterialCalls += 1;
      return ok(nextMatId++ as MaterialId);
    },
    getMaterialRecord: () => undefined,
    updateMaterialExtraParams: () => {
      stats.updateExtraParamsCalls += 1;
      return true;
    },
    removeMaterial: () => {
      stats.removeMaterialCalls += 1;
    },
  } as unknown as KernelStandardSceneRenderer;
  return { renderer, stats };
}

function makeSolidU8Tex(r: number, g: number, b: number, srgb = false): DataTexture {
  const tex = new DataTexture(new Uint8Array([r, g, b, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  tex.colorSpace = srgb ? SRGBColorSpace : LinearSRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeEquirectFloatTex(w: number, h: number, r: number, g: number, b: number): DataTexture {
  const data = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 1;
  }
  const tex = new DataTexture(data, w, h, RGBAFormat, FloatType);
  tex.mapping = EquirectangularReflectionMapping;
  tex.colorSpace = LinearSRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

describe('Opt9: TSL envMap reuse fix, fast PMREM equirect bake, and TSL template cache', () => {
  it('Opt9-A: reuses TSL materials with envMap across frames without rebuilding, while non-TSL extension texture changes still rebuild', () => {
    const { renderer, stats } = createMockRenderer();
    const assets = new ThreeDirectAssetCache(renderer);
    const geo = new BoxGeometry(1, 1, 1);
    const procEnv = makeEquirectFloatTex(16, 8, 0.8, 0.7, 0.6);

    // 1. TSL MeshStandardNodeMaterial with envMap (exact procEnv.ts firearm/prop pattern).
    const tslMat = new MeshStandardNodeMaterial();
    const uTint = uniform(new Color(0.9, 0.4, 0.2));
    tslMat.colorNode = uTint;
    tslMat.envMap = procEnv;

    assets.beginFrameEpoch();
    const e1 = assets.ensureMaterial(tslMat, false, 'triangle-list', geo);
    expect(e1).toBeDefined();
    expect(e1?.tslPlan).toBeDefined();
    const callsAfterFirst = stats.ensureMaterialCalls;
    const removesAfterFirst = stats.removeMaterialCalls;

    // Next 5 frames: must reuse cleanly with ZERO GPU material rebuilds / removals.
    for (let f = 0; f < 5; f++) {
      assets.beginFrameEpoch();
      const next = assets.ensureMaterial(tslMat, false, 'triangle-list', geo);
      expect(next).toBe(e1);
      const viaValidate = assets.validateCachedMaterialEntry(
        e1 as NonNullable<typeof e1>,
        tslMat,
        false,
        'triangle-list',
        geo,
      );
      expect(viaValidate).toBe(e1);
    }
    expect(stats.ensureMaterialCalls).toBe(callsAfterFirst);
    expect(stats.removeMaterialCalls).toBe(removesAfterFirst);

    // 2. Non-TSL MeshStandardMaterial: attaching/changing envMap, alphaMap, specularIntensityMap must still rebuild.
    const stdMat = new MeshStandardMaterial({ color: 0xffffff });
    assets.beginFrameEpoch();
    const s1 = assets.ensureMaterial(stdMat, false, 'triangle-list', geo);
    expect(s1).toBeDefined();
    const stdCalls0 = stats.ensureMaterialCalls;

    // Attach envMap -> rebuild
    stdMat.envMap = procEnv;
    stdMat.needsUpdate = true;
    assets.beginFrameEpoch();
    const s2 = assets.ensureMaterial(stdMat, false, 'triangle-list', geo);
    expect(s2).not.toBe(s1);
    expect(stats.ensureMaterialCalls).toBeGreaterThan(stdCalls0);

    // Steady frame with same envMap -> no rebuild
    const stdCalls1 = stats.ensureMaterialCalls;
    assets.beginFrameEpoch();
    const s2Again = assets.ensureMaterial(stdMat, false, 'triangle-list', geo);
    expect(s2Again).toBe(s2);
    expect(stats.ensureMaterialCalls).toBe(stdCalls1);

    // Attach alphaMap -> rebuild
    const alphaTex = makeSolidU8Tex(200, 200, 200);
    stdMat.alphaMap = alphaTex;
    stdMat.needsUpdate = true;
    assets.beginFrameEpoch();
    const s3 = assets.ensureMaterial(stdMat, false, 'triangle-list', geo);
    expect(s3).not.toBe(s2);
    expect(stats.ensureMaterialCalls).toBeGreaterThan(stdCalls1);

    // Bump alphaMap version -> rebuild
    const stdCalls2 = stats.ensureMaterialCalls;
    alphaTex.needsUpdate = true;
    assets.beginFrameEpoch();
    const s4 = assets.ensureMaterial(stdMat, false, 'triangle-list', geo);
    expect(s4).not.toBe(s3);
    expect(stats.ensureMaterialCalls).toBeGreaterThan(stdCalls2);
  });

  it('Opt9-B: bakeEquirectCubemapPayload preserves white-furnace energy for Float32 and sRGB Uint8 equirect maps', () => {
    const f32Tex = makeEquirectFloatTex(32, 16, 1.0, 0.6, 0.3);
    const bakedF32 = bakeEquirectCubemapPayload(
      f32Tex.image as { width?: number; height?: number; data?: ArrayBufferView },
      true,
      false,
    );
    expect(bakedF32).toBeDefined();
    if (bakedF32 === undefined) throw new Error('expected bakedF32');
    expect(bakedF32.faceSize).toBe(128);
    expect(bakedF32.mipCount).toBe(6);
    expect(bakedF32.prefiltered).toBe(true);
    const outF32 = new Uint16Array(
      bakedF32.data.buffer,
      bakedF32.data.byteOffset,
      bakedF32.data.byteLength >>> 1,
    );
    expect(halfToFloat32(outF32[0] ?? 0)).toBeCloseTo(1.0, 2);
    expect(halfToFloat32(outF32[1] ?? 0)).toBeCloseTo(0.6, 2);
    expect(halfToFloat32(outF32[2] ?? 0)).toBeCloseTo(0.3, 2);

    const u8Data = new Uint8Array(16 * 8 * 4);
    for (let i = 0; i < 16 * 8; i++) {
      u8Data[i * 4] = 255;
      u8Data[i * 4 + 1] = 186; // ~0.5 in sRGB linear
      u8Data[i * 4 + 2] = 0;
      u8Data[i * 4 + 3] = 255;
    }
    const bakedU8 = bakeEquirectCubemapPayload({ width: 16, height: 8, data: u8Data }, true, true);
    expect(bakedU8).toBeDefined();
    if (bakedU8 === undefined) throw new Error('expected bakedU8');
    expect(bakedU8.faceSize).toBe(64);
    expect(bakedU8.mipCount).toBe(5);
    const outU8 = new Uint16Array(
      bakedU8.data.buffer,
      bakedU8.data.byteOffset,
      bakedU8.data.byteLength >>> 1,
    );
    expect(halfToFloat32(outU8[0] ?? 0)).toBeCloseTo(1.0, 2);
    expect(halfToFloat32(outU8[1] ?? 0)).toBeCloseTo(0.491, 2);
    expect(halfToFloat32(outU8[2] ?? 0)).toBeCloseTo(0.0, 2);
  });

  it('Opt9-C: reuses isomorphic TSL plan templates with independent uniforms/textures and rejects structural/constant/Fn/texture-kind mismatches', () => {
    const geo = new BoxGeometry(1, 1, 1);
    const texA = makeSolidU8Tex(255, 0, 0, true);
    const texB = makeSolidU8Tex(0, 255, 0, true);
    const texBLinear = makeSolidU8Tex(0, 255, 0, false);

    const sharedTintFn = Fn(([base, tint]: [never, never]) =>
      (base as { mul(x: never): unknown }).mul(tint),
    );

    const makeFactoryMat = (
      tex: Texture,
      tint: Color,
      scaleLiteral: number,
      fnRef = sharedTintFn,
    ) => {
      const m = new MeshStandardNodeMaterial();
      const uTint = uniform(tint);
      m.colorNode = (fnRef(texture(tex).rgb, uTint) as { mul(x: unknown): unknown }).mul(
        float(scaleLiteral),
      ) as never;
      return { mat: m, uTint };
    };

    const a = makeFactoryMat(texA, new Color(1, 0.2, 0.1), 0.75);
    const b = makeFactoryMat(texB, new Color(0.1, 0.8, 0.9), 0.75);

    const beforeA = getDirectNodeSurfaceTemplateCacheStats();
    const planA = prepareDirectNodeSurface(a.mat, false, undefined, geo);
    const afterA = getDirectNodeSurfaceTemplateCacheStats();
    expect(planA).toBeDefined();
    if (planA === undefined) throw new Error('expected planA');
    expect(afterA.misses).toBe(beforeA.misses + 1);

    // Second isomorphic material MUST hit the template cache with zero WGSLNodeBuilder compile!
    const planB = prepareDirectNodeSurface(b.mat, false, undefined, geo);
    const afterB = getDirectNodeSurfaceTemplateCacheStats();
    expect(planB).toBeDefined();
    if (planB === undefined) throw new Error('expected planB');
    expect(afterB.hits).toBe(afterA.hits + 1);
    expect(afterB.misses).toBe(afterA.misses);
    expect(planB.shaderKey).toBe(planA.shaderKey);
    expect(planB.wgsl).toBe(planA.wgsl);

    // Verify per-material uniform & texture isolation!
    const extraA = new Float32Array(planA.extraVec4Count * 4);
    const extraB = new Float32Array(planB.extraVec4Count * 4);
    packDirectNodeSurfaceExtraParams(a.mat, planA, 0, extraA);
    packDirectNodeSurfaceExtraParams(b.mat, planB, 0, extraB);
    expect(Array.from(extraA)).not.toEqual(Array.from(extraB));

    // Mutate B's uniform only -> extraB changes, extraA stays untouched.
    const snapA = new Float32Array(extraA);
    b.uTint.value.setRGB(0.3, 0.4, 0.5);
    expect(packDirectNodeSurfaceExtraParams(b.mat, planB, 0, extraB)).toBe(true);
    expect(packDirectNodeSurfaceExtraParams(a.mat, planA, 0, extraA)).toBe(false);
    expect(Array.from(extraA)).toEqual(Array.from(snapA));

    const texSlotsA: (Texture | undefined)[] = [];
    const texSlotsB: (Texture | undefined)[] = [];
    readDirectNodeSurfaceTexturesInto(planA, a.mat, texSlotsA);
    readDirectNodeSurfaceTexturesInto(planB, b.mat, texSlotsB);
    expect(texSlotsA).toContain(texA);
    expect(texSlotsA).not.toContain(texB);
    expect(texSlotsB).toContain(texB);
    expect(texSlotsB).not.toContain(texA);

    // Negative check 1: different ConstNode literal (0.75 vs 0.50) -> MUST MISS!
    const cConst = makeFactoryMat(texB, new Color(0.1, 0.8, 0.9), 0.5);
    const beforeConst = getDirectNodeSurfaceTemplateCacheStats();
    const planConst = prepareDirectNodeSurface(cConst.mat, false, undefined, geo);
    const afterConst = getDirectNodeSurfaceTemplateCacheStats();
    expect(planConst).toBeDefined();
    expect(afterConst.hits).toBe(beforeConst.hits);
    expect(afterConst.misses).toBe(beforeConst.misses + 1);
    expect(planConst?.shaderKey).not.toBe(planA.shaderKey);

    // Negative check 2: different Fn closure -> MUST MISS!
    const otherFn = Fn(([base, tint]: [never, never]) =>
      (base as { add(x: never): unknown }).add(tint),
    );
    const cFn = makeFactoryMat(texB, new Color(0.1, 0.8, 0.9), 0.75, otherFn);
    const beforeFn = getDirectNodeSurfaceTemplateCacheStats();
    const planFn = prepareDirectNodeSurface(cFn.mat, false, undefined, geo);
    const afterFn = getDirectNodeSurfaceTemplateCacheStats();
    expect(planFn).toBeDefined();
    expect(afterFn.hits).toBe(beforeFn.hits);
    expect(afterFn.misses).toBe(beforeFn.misses + 1);
    expect(planFn?.shaderKey).not.toBe(planA.shaderKey);

    // Negative check 3: different texture colorSpace (SRGB vs Linear) -> MUST MISS!
    const cCs = makeFactoryMat(texBLinear, new Color(0.1, 0.8, 0.9), 0.75);
    const beforeCs = getDirectNodeSurfaceTemplateCacheStats();
    const planCs = prepareDirectNodeSurface(cCs.mat, false, undefined, geo);
    const afterCs = getDirectNodeSurfaceTemplateCacheStats();
    expect(planCs).toBeDefined();
    expect(afterCs.hits).toBe(beforeCs.hits);
    expect(afterCs.misses).toBe(beforeCs.misses + 1);

    // Negative check 4: different geometry attrSignature (extra uv1) -> MUST MISS!
    const geoUv1 = new BoxGeometry(1, 1, 1);
    geoUv1.setAttribute('uv1', new BufferAttribute(new Float32Array(24 * 2), 2));
    const dAttr = makeFactoryMat(texB, new Color(0.1, 0.8, 0.9), 0.75);
    const beforeAttr = getDirectNodeSurfaceTemplateCacheStats();
    const planAttr = prepareDirectNodeSurface(dAttr.mat, false, undefined, geoUv1);
    const afterAttr = getDirectNodeSurfaceTemplateCacheStats();
    expect(planAttr).toBeDefined();
    expect(afterAttr.hits).toBe(beforeAttr.hits);
    expect(afterAttr.misses).toBe(beforeAttr.misses + 1);

    // Negative check 5: different texture kind (CubeTexture vs DataTexture) -> MUST MISS!
    const cubeMat = new MeshStandardNodeMaterial();
    cubeMat.colorNode = vec3(1, 1, 1).mul(float(0.75));
    cubeMat.envMap = new CubeTexture();
    const beforeCube = getDirectNodeSurfaceTemplateCacheStats();
    const planCube = prepareDirectNodeSurface(cubeMat, false, undefined, geo);
    expect(planCube).toBeDefined();
    expect(getDirectNodeSurfaceTemplateCacheStats().hits).toBe(beforeCube.hits);

    // Positive check 2 (propColorGrade / Foliage pattern): shared Fn capturing module-level UniformNode + MaterialNode refs.
    const uGlobalGain = uniform(1.25);
    const sharedGradeFn = Fn(([rgb]: [never]) =>
      (rgb as { mul(x: unknown): unknown }).mul(uGlobalGain),
    );
    const pgA = new MeshStandardNodeMaterial({
      color: new Color(0.9, 0.1, 0.1),
      roughness: 0.3,
      metalness: 0.1,
    });
    pgA.colorNode = vec4(sharedGradeFn(materialColor.rgb) as never, materialColor.a);
    pgA.roughnessNode = materialRoughness.mul(materialMetalness.add(0.5));
    const pgB = new MeshStandardNodeMaterial({
      color: new Color(0.1, 0.2, 0.9),
      roughness: 0.8,
      metalness: 0.7,
    });
    pgB.colorNode = vec4(sharedGradeFn(materialColor.rgb) as never, materialColor.a);
    pgB.roughnessNode = materialRoughness.mul(materialMetalness.add(0.5));

    const pgBeforeA = getDirectNodeSurfaceTemplateCacheStats();
    const pgPlanA = prepareDirectNodeSurface(pgA, false, undefined, geo);
    const pgAfterA = getDirectNodeSurfaceTemplateCacheStats();
    expect(pgPlanA).toBeDefined();
    expect(pgAfterA.misses).toBe(pgBeforeA.misses + 1);

    const pgPlanB = prepareDirectNodeSurface(pgB, false, undefined, geo);
    const pgAfterB = getDirectNodeSurfaceTemplateCacheStats();
    expect(pgPlanB).toBeDefined();
    expect(pgAfterB.hits).toBe(pgAfterA.hits + 1);
    expect(pgPlanB?.shaderKey).toBe(pgPlanA?.shaderKey);

    if (pgPlanA === undefined || pgPlanB === undefined) throw new Error('expected pg plans');
    const pgExtraA = new Float32Array(pgPlanA.extraVec4Count * 4);
    const pgExtraB = new Float32Array(pgPlanB.extraVec4Count * 4);
    packDirectNodeSurfaceExtraParams(pgA, pgPlanA, 0, pgExtraA);
    packDirectNodeSurfaceExtraParams(pgB, pgPlanB, 0, pgExtraB);
    expect(Array.from(pgExtraA)).not.toEqual(Array.from(pgExtraB));

    // Mutating shared module-level uniform updates BOTH A and B!
    uGlobalGain.value = 2.0;
    expect(packDirectNodeSurfaceExtraParams(pgA, pgPlanA, 0, pgExtraA)).toBe(true);
    expect(packDirectNodeSurfaceExtraParams(pgB, pgPlanB, 0, pgExtraB)).toBe(true);
  });
});
