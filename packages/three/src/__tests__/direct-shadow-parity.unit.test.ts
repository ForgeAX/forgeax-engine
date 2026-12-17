import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import {
  BackSide,
  BoxGeometry,
  Color,
  DataTexture,
  DirectionalLight,
  DoubleSide,
  FrontSide,
  MeshStandardMaterial,
  NoToneMapping,
  PerspectiveCamera,
  PointLight,
  RGBAFormat,
  Scene,
  SpotLight,
  UnsignedByteType,
  Vector3,
  Vector4,
} from 'three/src/Three.Core.js';
import { positionLocal, vec3 } from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import { extractDirectCameraInput, extractDirectLighting } from '../direct/direct-camera-env';
import { prepareDirectNodeSurface } from '../direct/direct-node-surface';

function projectPoint(vp: Float32Array, p: Vector3): Vector3 {
  const v = new Vector4(p.x, p.y, p.z, 1);
  const m = (i: number): number => vp[i] ?? 0;
  const x = m(0) * v.x + m(4) * v.y + m(8) * v.z + m(12) * v.w;
  const y = m(1) * v.x + m(5) * v.y + m(9) * v.z + m(13) * v.w;
  const z = m(2) * v.x + m(6) * v.y + m(10) * v.z + m(14) * v.w;
  const w = m(3) * v.x + m(7) * v.y + m(11) * v.z + m(15) * v.w;
  return new Vector3(x / w, y / w, z / w);
}

describe('direct shadow parity (layer mask, asymmetric frustum, bias, alphaTest + positionNode)', () => {
  it('inherits main camera layer mask when shadow.camera.layers has only default layer 0 enabled', () => {
    const dir = new DirectionalLight(0xffffff, 2.0);
    dir.castShadow = true;
    dir.position.set(10, 20, 10);
    dir.updateMatrixWorld(true);

    const pt = new PointLight(0xffffff, 1.0, 20);
    pt.castShadow = true;
    pt.position.set(0, 5, 0);
    pt.updateMatrixWorld(true);

    const sp = new SpotLight(0xffffff, 1.0, 20);
    sp.castShadow = true;
    sp.position.set(0, 8, 2);
    sp.updateMatrixWorld(true);

    const mainCamMask = (1 << 0) | (1 << 3); // Layer 0 + NO_REFL_LAYER (3)
    const extracted = extractDirectLighting(
      { directional: [dir], point: [pt], spot: [sp], hemisphere: [], ambient: [], rect: [] },
      true,
      undefined,
      undefined,
      false,
      mainCamMask,
    );

    expect(extracted.lights).toHaveLength(3);
    for (const light of extracted.lights) {
      expect(light.shadowLayerMask).toBe(mainCamMask);
    }

    // Explicit non-zero layer bits on shadow.camera.layers must NOT be overwritten.
    dir.shadow.camera.layers.enable(2);
    pt.shadow.camera.layers.set(4);
    const explicit = extractDirectLighting(
      { directional: [dir], point: [pt], spot: [], hemisphere: [], ambient: [], rect: [] },
      true,
      undefined,
      undefined,
      false,
      mainCamMask,
    );
    expect(explicit.lights[0]?.shadowLayerMask).toBe((1 << 0) | (1 << 2));
    expect(explicit.lights[1]?.shadowLayerMask).toBe(1 << 4);

    // Omitting cameraLayerMask preserves the light's own shadow.camera.layers.mask.
    const defaultDir = new DirectionalLight(0xffffff, 1.0);
    defaultDir.castShadow = true;
    defaultDir.position.set(5, 10, 5);
    defaultDir.updateMatrixWorld(true);
    const noCamMask = extractDirectLighting(
      { directional: [defaultDir], point: [], spot: [], hemisphere: [], ambient: [], rect: [] },
      true,
    );
    expect(noCamMask.lights[0]?.shadowLayerMask).toBe(1);
  });

  it('preserves asymmetric orthographic shadow frustum and WebGPU [0, 1] depth range', () => {
    // Exercise extractDirectCamera with a PerspectiveCamera first to populate module scratch
    // matrices with non-affine perspective rows (row 4 != [0,0,0,1]) — regression guard.
    const mainCam = new PerspectiveCamera(60, 16 / 9, 0.1, 1000);
    mainCam.position.set(12, 6, 25);
    mainCam.lookAt(0, 1, 0);
    mainCam.updateMatrixWorld(true);
    mainCam.updateProjectionMatrix();
    extractDirectCameraInput(mainCam, new Scene(), new Float32Array(16), {
      clearColor: new Color(0),
      clearAlpha: 1,
      toneMapping: NoToneMapping,
      toneMappingExposure: 1,
      isRenderTarget: false,
    });

    const dir = new DirectionalLight(0xffffff, 3.0);
    dir.castShadow = true;
    const target = new Vector3(0, 0, 5);
    const sunOffset = new Vector3(0.55, 0.72, -0.42).normalize();
    const eye = target.clone().addScaledVector(sunOffset, 185);
    dir.position.copy(eye);
    dir.target.position.copy(target);
    dir.shadow.camera.left = -80;
    dir.shadow.camera.right = 80;
    dir.shadow.camera.bottom = -180;
    dir.shadow.camera.top = 180;
    dir.shadow.camera.near = 20;
    dir.shadow.camera.far = 520;
    dir.updateMatrixWorld(true);
    dir.target.updateMatrixWorld(true);

    const extracted = extractDirectLighting(
      { directional: [dir], point: [], spot: [], hemisphere: [], ambient: [], rect: [] },
      true,
    );
    const light = extracted.lights[0];
    expect(light?.shadowDistance).toBe(360);
    expect(light?.position?.[0]).toBeCloseTo(eye.x, 4);
    expect(light?.position?.[1]).toBeCloseTo(eye.y, 4);
    expect(light?.position?.[2]).toBeCloseTo(eye.z, 4);
    const vp = light?.shadowViewProj;
    expect(vp).toBeInstanceOf(Float32Array);
    if (vp === undefined) return;

    // Target lies at distance 185 along the view ray: Reverse-Z NDC z = (520 - 185) / (520 - 20) = 0.67.
    const ndcTarget = projectPoint(vp, target);
    expect(ndcTarget.x).toBeCloseTo(0, 4);
    expect(ndcTarget.y).toBeCloseTo(0, 4);
    expect(ndcTarget.z).toBeCloseTo((520 - 185) / (520 - 20), 4);

    // Near and far planes map to WebGPU Reverse-Z [1, 0] depth.
    const rayDir = target.clone().sub(eye).normalize();
    const pNear = eye.clone().addScaledVector(rayDir, 20);
    const pFar = eye.clone().addScaledVector(rayDir, 520);
    expect(projectPoint(vp, pNear).z).toBeCloseTo(1, 4);
    expect(projectPoint(vp, pFar).z).toBeCloseTo(0, 4);

    // Asymmetric vertical extent (±180 vs horizontal ±80): point at y_view = +150 stays inside [-1, 1].
    const camRight = new Vector3().crossVectors(rayDir, new Vector3(0, 1, 0)).normalize();
    const camUp = new Vector3().crossVectors(camRight, rayDir).normalize();
    const pFarNorth = target.clone().addScaledVector(camUp, 150);
    const ndcFarNorth = projectPoint(vp, pFarNorth);
    expect(ndcFarNorth.x).toBeCloseTo(0, 4);
    expect(ndcFarNorth.y).toBeCloseTo(150 / 180, 4);

    // Vertical sun direction falls back cleanly without NaN.
    const topDown = new DirectionalLight(0xffffff, 1.0);
    topDown.castShadow = true;
    topDown.position.set(0, 100, 0);
    topDown.target.position.set(0, 0, 0);
    topDown.updateMatrixWorld(true);
    topDown.target.updateMatrixWorld(true);
    const topDownOut = extractDirectLighting(
      { directional: [topDown], point: [], spot: [], hemisphere: [], ambient: [], rect: [] },
      true,
    );
    const topVp = topDownOut.lights[0]?.shadowViewProj;
    expect(topVp).toBeDefined();
    if (topVp === undefined) return;
    for (let i = 0; i < 16; i++) {
      expect(Number.isFinite(topVp[i])).toBe(true);
    }
  });

  it('forwards authored shadowBias (negated to kernel convention) and shadowNormalBias while preserving legacy defaults', () => {
    const authored = new DirectionalLight(0xffffff, 2.0);
    authored.castShadow = true;
    authored.position.set(10, 20, 10);
    authored.shadow.bias = -0.0004;
    authored.shadow.normalBias = 0.055;
    authored.updateMatrixWorld(true);

    const authoredOut = extractDirectLighting(
      { directional: [authored], point: [], spot: [], hemisphere: [], ambient: [], rect: [] },
      true,
    );
    expect(authoredOut.lights[0]?.shadowBias).toBeCloseTo(0.0004, 7);
    expect(authoredOut.lights[0]?.shadowNormalBias).toBeCloseTo(0.055, 7);

    // Authored normalBias with explicit zero bias forwards both fields (does not fall back to 0.0025).
    const normalOnly = new DirectionalLight(0xffffff, 2.0);
    normalOnly.castShadow = true;
    normalOnly.position.set(10, 20, 10);
    normalOnly.shadow.bias = 0;
    normalOnly.shadow.normalBias = 0.05;
    normalOnly.updateMatrixWorld(true);
    const normalOnlyOut = extractDirectLighting(
      { directional: [normalOnly], point: [], spot: [], hemisphere: [], ambient: [], rect: [] },
      true,
    );
    expect(normalOnlyOut.lights[0]?.shadowBias).toBeCloseTo(0, 7);
    expect(normalOnlyOut.lights[0]?.shadowNormalBias).toBeCloseTo(0.05, 7);

    // Untouched defaults (0, 0) omit both fields so kernel preserves 0.0025 / 0.04 fallbacks.
    const untouched = new DirectionalLight(0xffffff, 2.0);
    untouched.castShadow = true;
    untouched.position.set(10, 20, 10);
    untouched.updateMatrixWorld(true);

    const untouchedOut = extractDirectLighting(
      { directional: [untouched], point: [], spot: [], hemisphere: [], ambient: [], rect: [] },
      true,
    );
    expect(untouchedOut.lights[0]?.shadowBias).toBeUndefined();
    expect(untouchedOut.lights[0]?.shadowNormalBias).toBeUndefined();
    expect(untouchedOut.lights[0]?.shadowBiasMode).toBe('constant');
  });

  it('forwards per-light SpotLight shadowBias and shadowNormalBias without borrowing DirectionalLight defaults', () => {
    const spAuthored = new SpotLight(0xffe8c2, 65, 16, 0.28, 0.05, 2.0);
    spAuthored.position.set(-5.8, 5.4, 2.6);
    spAuthored.target.position.set(-3.9, 0, 0.2);
    spAuthored.castShadow = true;
    spAuthored.shadow.bias = -0.0005;
    spAuthored.shadow.normalBias = 0;
    spAuthored.updateMatrixWorld(true);
    spAuthored.target.updateMatrixWorld(true);

    const spWithNormal = new SpotLight(0xc8e4ff, 40, 16, 0.44, 0.72, 2.0);
    spWithNormal.position.set(5.8, 5.4, 2.6);
    spWithNormal.target.position.set(3.9, 0, 0.2);
    spWithNormal.castShadow = true;
    spWithNormal.shadow.bias = -0.0002;
    spWithNormal.shadow.normalBias = 0.015;
    spWithNormal.updateMatrixWorld(true);
    spWithNormal.target.updateMatrixWorld(true);

    const spUntouched = new SpotLight(0xffffff, 20, 12, 0.5, 0.2, 2.0);
    spUntouched.position.set(0, 6, 0);
    spUntouched.castShadow = true;
    spUntouched.updateMatrixWorld(true);
    spUntouched.target.updateMatrixWorld(true);

    const extracted = extractDirectLighting(
      {
        directional: [],
        point: [],
        spot: [spAuthored, spWithNormal, spUntouched],
        hemisphere: [],
        ambient: [],
        rect: [],
      },
      true,
    );
    expect(extracted.lights).toHaveLength(3);
    expect(extracted.lights[0]?.shadowBias).toBeCloseTo(0.0005, 7);
    expect(extracted.lights[0]?.shadowNormalBias).toBeCloseTo(0, 7);
    expect(extracted.lights[1]?.shadowBias).toBeCloseTo(0.0002, 7);
    expect(extracted.lights[1]?.shadowNormalBias).toBeCloseTo(0.015, 7);
    expect(extracted.lights[2]?.shadowBias).toBeUndefined();
    expect(extracted.lights[2]?.shadowNormalBias).toBeUndefined();
  });

  it('emits fs_shadow alpha-cutout discard for positionNode materials with material.alphaTest > 0', () => {
    const geo = new BoxGeometry(1, 1, 1);
    const map = new DataTexture(
      new Uint8Array([255, 255, 255, 128]),
      1,
      1,
      RGBAFormat,
      UnsignedByteType,
    );
    map.needsUpdate = true;

    const windLeaf = new MeshStandardNodeMaterial({
      map,
      alphaTest: 0.45,
      side: DoubleSide,
    });
    windLeaf.positionNode = positionLocal.add(vec3(0.05, 0, 0));

    const compiledWind = prepareDirectNodeSurface(windLeaf, false, undefined, geo);
    expect(compiledWind).toBeDefined();
    expect(compiledWind?.shadowHasFragment).toBe(true);
    expect(compiledWind?.shadowWgsl).toContain('fn fs_shadow');
    expect(compiledWind?.shadowWgsl).toContain('alpha_cutoff');

    // Static alphaTest material without positionNode/opacityNode/alphaTestNode/castShadowNode
    // remains on the built-in standard.shadow-masked pipeline.
    const staticLeaf = new MeshStandardNodeMaterial({
      map,
      alphaTest: 0.45,
      side: DoubleSide,
    });
    const compiledStatic = prepareDirectNodeSurface(staticLeaf, false, undefined, geo);
    expect(compiledStatic?.shadowShaderKey).toBeUndefined();
  });

  it('registers custom cullMode="none" shadow shader when shadowSide = DoubleSide while keeping ordinary DoubleSide on default shadow pipeline', () => {
    const registeredShaders = new Map<string, { cullMode?: string; skinned?: boolean }>();
    const materialSpecs: Array<{ key: string; customShadowShaderKey?: string }> = [];
    const materialRecords = new Map<string, { materialId: number; queue: number }>();
    let nextMatId = 100;
    const stubRenderer = {
      supportsScene4Bgl: true,
      getSamplerId: () => undefined,
      getMaterialRecord: (key: string) => materialRecords.get(key),
      ensureTexture: () => ({ ok: true, value: 1 }),
      ensureSampler: () => ({ ok: true, value: 1 }),
      registerCustomShader(
        key: string,
        _wgsl: string,
        opts: { cullMode?: string; skinned?: boolean },
      ) {
        registeredShaders.set(key, opts);
        return { ok: true, value: registeredShaders.size };
      },
      ensureMaterial(spec: { key: string; customShadowShaderKey?: string }) {
        materialSpecs.push(spec);
        const id = nextMatId++;
        materialRecords.set(spec.key, { materialId: id, queue: 2000 });
        return { ok: true, value: id };
      },
      removeMaterial() {},
      removeTexture() {},
      removeSampler() {},
      removeMesh() {},
    };
    const cache = new ThreeDirectAssetCache(stubRenderer as never);

    // 1. Ordinary DoubleSide (shadowSide === null) must NOT generate a custom shadow shader.
    const plainDouble = new MeshStandardMaterial({ side: DoubleSide });
    const plainDoubleEntry = cache.ensureMaterial(plainDouble, false);
    expect(plainDoubleEntry?.customShadowShaderKey).toBeUndefined();
    expect(materialSpecs.at(-1)?.customShadowShaderKey).toBeUndefined();
    expect(registeredShaders.has('three-mat-shadow-cull-none')).toBe(false);

    // 2. FrontSide material dynamically cycling shadowSide Front -> Back -> Double -> null.
    const mat = new MeshStandardMaterial({ side: FrontSide, shadowSide: FrontSide });
    expect(cache.ensureMaterial(mat, false)?.customShadowShaderKey).toBe(
      'three-mat-shadow-cull-back',
    );
    expect(registeredShaders.get('three-mat-shadow-cull-back')?.cullMode).toBe('back');

    cache.beginFrameEpoch();
    mat.shadowSide = BackSide;
    mat.needsUpdate = true;
    expect(cache.ensureMaterial(mat, false)?.customShadowShaderKey).toBe(
      'three-mat-shadow-cull-front',
    );
    expect(registeredShaders.get('three-mat-shadow-cull-front')?.cullMode).toBe('front');

    cache.beginFrameEpoch();
    mat.shadowSide = DoubleSide;
    mat.needsUpdate = true;
    expect(cache.ensureMaterial(mat, false)?.customShadowShaderKey).toBe(
      'three-mat-shadow-cull-none',
    );
    expect(materialSpecs.at(-1)?.customShadowShaderKey).toBe('three-mat-shadow-cull-none');
    expect(registeredShaders.get('three-mat-shadow-cull-none')).toMatchObject({
      cullMode: 'none',
      skinned: false,
    });

    cache.beginFrameEpoch();
    mat.shadowSide = null;
    mat.needsUpdate = true;
    expect(cache.ensureMaterial(mat, false)?.customShadowShaderKey).toBe(
      'three-mat-shadow-cull-front',
    );

    // 3. BackSide + skinned mesh with explicit shadowSide = DoubleSide.
    const skinnedBack = new MeshStandardMaterial({ side: BackSide, shadowSide: DoubleSide });
    expect(cache.ensureMaterial(skinnedBack, true)?.customShadowShaderKey).toBe(
      'three-mat-shadow-cull-skinned-none',
    );
    expect(registeredShaders.get('three-mat-shadow-cull-skinned-none')).toMatchObject({
      cullMode: 'none',
      skinned: true,
    });

    // 4. warmMaterialShadersOnly pre-warms shadowSide = DoubleSide without pre-uploading VRAM.
    registeredShaders.clear();
    const freshCache = new ThreeDirectAssetCache(stubRenderer as never);
    freshCache.warmMaterialShadersOnly(new MeshStandardMaterial({ side: DoubleSide }), false);
    expect(registeredShaders.has('three-mat-shadow-cull-none')).toBe(false);
    freshCache.warmMaterialShadersOnly(
      new MeshStandardMaterial({ side: FrontSide, shadowSide: DoubleSide }),
      false,
    );
    expect(registeredShaders.get('three-mat-shadow-cull-none')).toMatchObject({
      cullMode: 'none',
      skinned: false,
    });
  });
});
