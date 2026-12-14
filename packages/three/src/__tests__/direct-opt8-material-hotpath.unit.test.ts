import {
  type KernelStandardSceneRenderer,
  type MaterialId,
  ok,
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
  CubeTexture,
  DataTexture,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  RGBAFormat,
  Scene,
  UnsignedByteType,
  Vector3,
} from 'three/src/Three.Core.js';
import {
  cameraProjectionMatrix,
  cameraViewMatrix,
  normalLocal,
  normalView,
  positionView,
  texture,
  uniform,
  vec3,
  vec4,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { ThreeDirectAssetCache } from '../direct/direct-asset-cache';
import {
  existingMaterialScalarsMatch,
  extractMaterialProps,
  resolveEffectiveEnvMapIntensity,
  type ThreeMaterialLike,
} from '../direct/direct-material-packing';
import {
  packDirectNodeSurfaceExtraParams,
  prepareDirectNodeSurface,
} from '../direct/direct-node-surface';
import { ThreeDirectSceneSink } from '../direct/direct-scene-sink';

interface MockRendererSpy {
  readonly renderer: KernelStandardSceneRenderer;
  readonly stats: {
    ensureMaterialCalls: number;
    updateExtraParamsCalls: number;
    registerCustomShaderCalls: number;
    lastExtraParams: Float32Array | undefined;
  };
}

function createMockRenderer(): MockRendererSpy {
  let nextMatId = 1;
  let nextTexId = 1;
  let nextMeshId = 1;
  const stats = {
    ensureMaterialCalls: 0,
    updateExtraParamsCalls: 0,
    registerCustomShaderCalls: 0,
    lastExtraParams: undefined as Float32Array | undefined,
  };
  const externalTexIds = new Map<string, TextureId>();
  const meshRecords = new Map<string, unknown>();
  const renderer = {
    supportsScene4Bgl: true,
    ensureMesh: (input: { key: string }) => {
      const rec = {
        meshId: nextMeshId++ as never,
        vertexCount: 24,
        indexCount: 36,
        submeshes: [{ firstIndex: 0, indexCount: 36, baseVertex: 0 }],
        boundsMin: [-0.5, -0.5, -0.5] as const,
        boundsMax: [0.5, 0.5, 0.5] as const,
      };
      meshRecords.set(input.key, rec);
      return ok(rec);
    },
    getMeshRecord: (key: string) => meshRecords.get(key),
    removeMesh: () => {},
    ensureTexture: () => ok(nextTexId++ as TextureId),
    removeTexture: () => {},
    registerExternalTexture: (key: string, id: TextureId) => {
      externalTexIds.set(key, id);
    },
    unregisterExternalTexture: (key: string) => {
      externalTexIds.delete(key);
    },
    getSamplerId: () => 1,
    ensureSampler: () => ok(1),
    registerCustomShader: () => {
      stats.registerCustomShaderCalls += 1;
      return ok(undefined);
    },
    ensureMaterial: () => {
      stats.ensureMaterialCalls += 1;
      return ok(nextMatId++ as MaterialId);
    },
    getMaterialRecord: () => undefined,
    updateMaterialExtraParams: (_key: string, params: Float32Array) => {
      stats.updateExtraParamsCalls += 1;
      stats.lastExtraParams = new Float32Array(params);
      return true;
    },
    removeMaterial: () => {},
    setSkinJoints: () => {},
  } as unknown as KernelStandardSceneRenderer;
  return { renderer, stats };
}

function makeSolidTexture(r: number, g: number, b: number): DataTexture {
  const tex = new DataTexture(new Uint8Array([r, g, b, 255]), 1, 1, RGBAFormat, UnsignedByteType);
  tex.needsUpdate = true;
  return tex;
}

describe('Opt8 ensureMaterial & cameraViewMatrix -> u_view.view_mat hot path', () => {
  it('maps cameraViewMatrix and view varyings to u_view.view_mat with usesCamera=false and zero per-frame extraParams uploads', () => {
    const geo = new BoxGeometry(1, 1, 1);
    const normalMat = new MeshStandardNodeMaterial();
    normalMat.colorNode = vec3(0.4, 0.6, 0.8);
    normalMat.normalNode = normalLocal;

    const plan = prepareDirectNodeSurface(normalMat, false, undefined, geo);
    expect(plan).toBeDefined();
    expect(plan?.usesCamera).toBe(false);
    expect(plan?.wgsl).toContain('u_view.view_mat');

    const { renderer, stats } = createMockRenderer();
    const assets = new ThreeDirectAssetCache(renderer);
    const cam = new PerspectiveCamera(60, 16 / 9, 0.1, 100);
    cam.position.set(1, 2, 3);
    cam.updateMatrixWorld();
    cam.matrixWorldInverse.copy(cam.matrixWorld).invert();

    assets.beginFrameEpoch();
    assets.setFrameTime(0, cam);
    const e1 = assets.ensureMaterial(normalMat, false, 'triangle-list', geo);
    expect(e1).toBeDefined();
    expect(stats.updateExtraParamsCalls).toBe(0);

    // Move camera across 5 consecutive frames: normalNode material must NOT upload extraParams.
    for (let f = 1; f <= 5; f++) {
      cam.position.set(1 + f * 3, 2 + f, 3 - f * 2);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld();
      cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
      assets.beginFrameEpoch();
      assets.setFrameTime(f * 0.016, cam);
      const reused = assets.validateCachedMaterialEntry(
        e1 as NonNullable<typeof e1>,
        normalMat,
        false,
        'triangle-list',
        geo,
      );
      expect(reused).toBe(e1);
    }
    expect(stats.updateExtraParamsCalls).toBe(0);
    expect(stats.ensureMaterialCalls).toBe(1);

    // Explicit cameraViewMatrix + normalView / positionView also stay usesCamera=false.
    const viewMat = new MeshBasicNodeMaterial();
    viewMat.colorNode = vec4(normalView.add(positionView.mul(0.01)), 1.0).mul(cameraViewMatrix).xyz;
    const viewPlan = prepareDirectNodeSurface(viewMat, false, undefined, geo);
    expect(viewPlan).toBeDefined();
    expect(viewPlan?.usesCamera).toBe(false);
    expect(viewPlan?.wgsl).toContain('u_view.view_mat');

    // Non-view camera uniforms (cameraProjectionMatrix) still preserve usesCamera=true & track changes.
    const projMat = new MeshBasicNodeMaterial();
    projMat.colorNode = vec4(1, 0, 0, 1).mul(cameraProjectionMatrix).xyz;
    const projPlan = prepareDirectNodeSurface(projMat, false, undefined, geo);
    expect(projPlan).toBeDefined();
    expect(projPlan?.usesCamera).toBe(true);
    const out = new Float32Array((projPlan?.extraVec4Count ?? 0) * 4);
    cam.fov = 60;
    cam.updateProjectionMatrix();
    packDirectNodeSurfaceExtraParams(
      projMat,
      projPlan as NonNullable<typeof projPlan>,
      0,
      out,
      cam,
    );
    cam.fov = 90;
    cam.updateProjectionMatrix();
    expect(
      packDirectNodeSurfaceExtraParams(
        projMat,
        projPlan as NonNullable<typeof projPlan>,
        0.016,
        out,
        cam,
      ),
    ).toBe(true);
  });

  it('invalidates single-entry inline TSL checks on uniform, texture version/swap, root node, attrSignature, dispose, and externalTexVersion changes', () => {
    const { renderer, stats } = createMockRenderer();
    const assets = new ThreeDirectAssetCache(renderer);
    const geo = new BoxGeometry(1, 1, 1);

    const texA = makeSolidTexture(255, 0, 0);
    const texB = makeSolidTexture(0, 255, 0);
    const texNode = texture(texA);
    const uTint = uniform(new Color(0.2, 0.4, 0.6));
    const mat = new MeshBasicNodeMaterial();
    mat.colorNode = texNode.rgb.mul(uTint);

    assets.beginFrameEpoch();
    const entry1 = assets.ensureMaterial(mat, false, 'triangle-list', geo);
    expect(entry1).toBeDefined();
    expect(stats.ensureMaterialCalls).toBe(1);

    // 1. Uniform mutation triggers updateMaterialExtraParams via single-entry inline fast path.
    uTint.value.setRGB(0.9, 0.1, 0.2);
    assets.beginFrameEpoch();
    const entry2 = assets.validateCachedMaterialEntry(
      entry1 as NonNullable<typeof entry1>,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(entry2).toBe(entry1);
    expect(stats.updateExtraParamsCalls).toBe(1);

    // 2. Same-frame steady call after uniform sync does not re-upload.
    assets.beginFrameEpoch();
    const entry3 = assets.validateCachedMaterialEntry(
      entry1 as NonNullable<typeof entry1>,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(entry3).toBe(entry1);
    expect(stats.updateExtraParamsCalls).toBe(1);

    // 3. Texture version bump invalidates and re-registers material.
    texA.version += 1;
    assets.beginFrameEpoch();
    const entry4 = assets.validateCachedMaterialEntry(
      entry1 as NonNullable<typeof entry1>,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(entry4).toBeDefined();
    expect(entry4).not.toBe(entry1);
    expect(entry1?.lastCheckedEpoch).toBe(-1);
    expect(stats.ensureMaterialCalls).toBe(2);

    // 4. Texture ref swap invalidates cleanly under Three.js material.needsUpdate contract.
    texNode.value = texB;
    mat.needsUpdate = true;
    assets.beginFrameEpoch();
    const entry5 = assets.validateCachedMaterialEntry(
      entry4 as NonNullable<typeof entry4>,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(entry5).toBeDefined();
    expect(entry5).not.toBe(entry4);
    expect(stats.ensureMaterialCalls).toBe(3);

    // 5. Geometry attribute signature mutation on the SAME BufferGeometry invalidates cleanly.
    geo.setAttribute('color', new BufferAttribute(new Float32Array(24 * 3), 3));
    mat.needsUpdate = true;
    assets.beginFrameEpoch();
    const entry6 = assets.validateCachedMaterialEntry(
      entry5 as NonNullable<typeof entry5>,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(entry6).toBeDefined();
    expect(entry6).not.toBe(entry5);
    expect(entry6?.tslPlan?.attrSignature).toContain('color');

    // 6. externalTexVersion bump synchronizes lastExternalTexVer on unrelated clean materials
    // and invalidates materials bound to the rebound RT texture.
    const rtTex = makeSolidTexture(10, 20, 30);
    assets.bindRenderTargetTexture(rtTex, 77 as TextureId);
    assets.beginFrameEpoch();
    const entry6Reused = assets.validateCachedMaterialEntry(
      entry6 as NonNullable<typeof entry6>,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(entry6Reused).toBe(entry6);
    expect(entry6?.lastExternalTexVer).toBe(assets.externalTextureVersion);

    // Bind rtTex into mat, then rebind rtTex to a new GPU TextureId -> must re-register!
    texNode.value = rtTex;
    mat.needsUpdate = true;
    assets.beginFrameEpoch();
    const entryRt1 = assets.validateCachedMaterialEntry(
      entry6 as NonNullable<typeof entry6>,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(entryRt1).toBeDefined();
    const callsBeforeRebind = stats.ensureMaterialCalls;
    assets.bindRenderTargetTexture(rtTex, 88 as TextureId);
    assets.beginFrameEpoch();
    const entryRt2 = assets.validateCachedMaterialEntry(
      entryRt1 as NonNullable<typeof entryRt1>,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(entryRt2).toBeDefined();
    expect(entryRt2).not.toBe(entryRt1);
    expect(stats.ensureMaterialCalls).toBeGreaterThan(callsBeforeRebind);

    // 7. Root node change invalidates cleanly under Three.js material.needsUpdate contract.
    mat.colorNode = vec3(1, 0, 1);
    mat.needsUpdate = true;
    assets.beginFrameEpoch();
    const entryRoot = assets.validateCachedMaterialEntry(
      entryRt2 as NonNullable<typeof entryRt2>,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(entryRoot).toBeDefined();
    expect(entryRoot).not.toBe(entryRt2);

    // 8. Material dispose marks entry evicted (lastCheckedEpoch=-1) and re-creates on next validate.
    mat.dispose();
    expect(entryRoot?.lastCheckedEpoch).toBe(-1);
    assets.beginFrameEpoch();
    const entryAfterDispose = assets.validateCachedMaterialEntry(
      entryRoot as NonNullable<typeof entryRoot>,
      mat,
      false,
      'triangle-list',
      geo,
    );
    expect(entryAfterDispose).toBeDefined();
    expect(entryAfterDispose).not.toBe(entryRoot);
  });

  it('keeps multi-variant (normal + mirrored) shared TSL materials synchronized on uniform edits and mid-frame externalTexVersion bumps', () => {
    const { renderer, stats } = createMockRenderer();
    const assets = new ThreeDirectAssetCache(renderer);
    const geo = new BoxGeometry(1, 1, 1);

    const uVal = uniform(new Vector3(0.1, 0.2, 0.3));
    const mat = new MeshBasicNodeMaterial();
    mat.colorNode = uVal;

    assets.beginFrameEpoch();
    const normalEntry = assets.ensureMaterial(mat, false, 'triangle-list', geo, false);
    const mirroredEntry = assets.ensureMaterial(mat, false, 'triangle-list', geo, true);
    expect(normalEntry).toBeDefined();
    expect(mirroredEntry).toBeDefined();
    expect(mirroredEntry).not.toBe(normalEntry);

    // Mutate shared uniform -> BOTH normal and mirrored variants must upload updated extraParams!
    uVal.value.set(0.7, 0.8, 0.9);
    assets.beginFrameEpoch();
    const before = stats.updateExtraParamsCalls;
    expect(
      assets.validateCachedMaterialEntry(
        normalEntry as NonNullable<typeof normalEntry>,
        mat,
        false,
        'triangle-list',
        geo,
        false,
      ),
    ).toBe(normalEntry);
    expect(
      assets.validateCachedMaterialEntry(
        mirroredEntry as NonNullable<typeof mirroredEntry>,
        mat,
        false,
        'triangle-list',
        geo,
        true,
      ),
    ).toBe(mirroredEntry);
    expect(stats.updateExtraParamsCalls - before).toBe(2);

    // Verify scene sink respects mid-frame externalTexVersion bump on steady single meshes.
    const scene = new Scene();
    const stdMat = new MeshStandardMaterial({ color: 0xffffff });
    const rt = makeSolidTexture(100, 150, 200);
    stdMat.map = rt;
    assets.bindRenderTargetTexture(rt, 501 as TextureId);
    const mesh = new Mesh(geo, stdMat);
    scene.add(mesh);

    let sceneRevision = 0;
    let nextObjectId = 1;
    const mockSceneSource = {
      get sceneRevision() {
        return sceneRevision;
      },
      allocateObjectId: () => nextObjectId++,
      releaseObjectId: () => {},
      updateSyncMeta: () => {},
      commitSceneDelta: (cb: (w: unknown) => void) => {
        sceneRevision += 1;
        cb({
          upsertObjects: () => {},
          removeObjects: () => {},
          setTransforms: () => {},
          setInstanceParams: () => {},
          setSkinJoints: () => {},
        });
        return ok(undefined);
      },
      dispose: () => {},
    };
    const sink = new ThreeDirectSceneSink(
      {} as never,
      renderer,
      assets,
      undefined,
      mockSceneSource as never,
    );
    assets.beginFrameEpoch();
    sink.syncScene(scene, 0, true);
    const callsAfterFirst = stats.ensureMaterialCalls;
    // Rebind RT texture mid-frame (same epoch!) -> steady mesh must revalidate and re-register!
    assets.bindRenderTargetTexture(rt, 502 as TextureId);
    sink.syncScene(scene, 0, true);
    expect(stats.ensureMaterialCalls).toBeGreaterThan(callsAfterFirst);
  });

  it('matches Three.js materialEnvIntensity contract: ignores material.envMapIntensity when material.envMap is null and honors it when set', () => {
    const mat = new MeshStandardMaterial({ color: 0x202020, roughness: 0.9, metalness: 0.0 });
    mat.envMapIntensity = 0.65;

    // Without a per-material envMap, scene.environmentIntensity owns IBL scaling -> pack 1.0.
    expect(resolveEffectiveEnvMapIntensity(mat as ThreeMaterialLike)).toBe(1.0);
    const propsNoEnv = extractMaterialProps(mat, mat as ThreeMaterialLike, false);
    expect(propsNoEnv.envMapIntensity).toBe(1.0);

    // Dirty check must stay clean when material.envMapIntensity changes while envMap is null.
    const fakeEntry = {
      ...propsNoEnv,
      baseColor: [...propsNoEnv.baseColor],
      emissive: [...propsNoEnv.emissive],
      sheenColor: [...propsNoEnv.sheenColor],
      uvTransform: [...propsNoEnv.uvTransform],
    } as unknown as Parameters<typeof existingMaterialScalarsMatch>[0];
    mat.envMapIntensity = 0.25;
    expect(existingMaterialScalarsMatch(fakeEntry, mat as ThreeMaterialLike)).toBe(true);

    // Attaching material.envMap switches effective intensity to material.envMapIntensity (0.25).
    const cube = new CubeTexture();
    mat.envMap = cube;
    expect(resolveEffectiveEnvMapIntensity(mat as ThreeMaterialLike)).toBe(0.25);
    expect(existingMaterialScalarsMatch(fakeEntry, mat as ThreeMaterialLike)).toBe(false);
    const propsWithEnv = extractMaterialProps(mat, mat as ThreeMaterialLike, false);
    expect(propsWithEnv.envMapIntensity).toBe(0.25);

    // Removing material.envMap restores 1.0 cleanly.
    mat.envMap = null;
    expect(resolveEffectiveEnvMapIntensity(mat as ThreeMaterialLike)).toBe(1.0);
  });
});
