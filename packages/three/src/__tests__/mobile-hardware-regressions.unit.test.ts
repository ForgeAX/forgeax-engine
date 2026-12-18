import * as RK from '@forgeax/engine-render-kernel';
import {
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  NodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import MaterialReferenceNode from 'three/src/nodes/accessors/MaterialReferenceNode.js';
import * as THREE from 'three/src/Three.Core.js';
import {
  abs,
  attribute,
  cameraNear,
  cameraPosition,
  deltaTime,
  Fn,
  float,
  frameGroup,
  frameId,
  int,
  materialReference,
  max,
  modelNormalMatrix,
  mx_noise_float,
  normalView,
  normalWorldGeometry,
  pass,
  positionGeometry,
  positionView,
  positionWorld,
  reflect,
  renderOutput,
  round,
  screenSize,
  sin,
  texture,
  time,
  uniform,
  uv,
  vec3,
  vec4,
} from 'three/src/Three.TSL.js';
import { describe, expect, it, vi } from 'vitest';
import { KTX2Loader } from '../addons/loaders/KTX2Loader.js';
import { ThinThreeAssetBridge } from '../assets/thin-asset-bridge.js';
import { ThinRendererFacade } from '../facade/thin-renderer-facade.js';
import { PostProcessing } from '../post-processing.js';
import { WebGPURenderer } from '../renderer.js';
import {
  configureStaticAuditTestHooks,
  markStaticDirty,
  setStatic,
  setStaticAuditMode,
} from '../scene/static-contract.js';
import { ThinThreeSceneSync } from '../scene/thin-scene-sync.js';
import { compileTslPostGraph, ForgeaxWGSLNodeBuilder } from '../tsl/index.js';
import { WebGLRenderer } from '../webgl-renderer.js';

function createMockNativeAstcKernel(): RK.RenderKernelExecutionTarget {
  return {
    assets: {} as RK.KernelAssetApi,
    getThreadStats: () => ({
      ok: true as const,
      value: {
        backendName: 'Vulkan',
        surfaceFormat: 'rgba8unorm',
        maxTextureArrayLayers: 2048,
        textureCompressionAstc: true,
        textureCompressionEtc2: true,
        textureCompressionBc: false,
        timestampQuery: true,
      },
    }),
  } as unknown as RK.RenderKernelExecutionTarget;
}

describe('Mobile hardware regression coverage (unit)', () => {
  it('Bug 1 & Bug 3A: exposes native ASTC/ETC2 features synchronously before init() and honors respectForceWebGL', () => {
    const mockKernel = createMockNativeAstcKernel();
    const renderer = new WebGPURenderer({
      forceWebGL: true,
      forgeax: {
        mode: 'direct-kernel',
        kernel: mockKernel,
        headless: true,
        respectForceWebGL: true,
      },
    } as ConstructorParameters<typeof WebGPURenderer>[0]);

    expect(renderer.hasFeature('texture-compression-astc')).toBe(true);
    expect(renderer.hasInitializedFeature('texture-compression-astc')).toBe(true);
    expect(renderer.hasFeature('texture-compression-etc2')).toBe(true);
    expect(renderer.hasFeature('texture-compression-bc')).toBe(false);
    expect(renderer.hasFeature('float32-filterable')).toBe(true);
    expect(renderer.backend.isWebGLBackend).toBe(true);
    expect(renderer.backend.isWebGPUBackend).toBe(false);
    expect(renderer.backend.graphicsApi).toBe('Vulkan');

    const ktx2 = new KTX2Loader();
    ktx2.detectSupport(renderer);
    expect(
      (ktx2 as unknown as { workerConfig?: { astcSupported?: boolean } }).workerConfig
        ?.astcSupported,
    ).toBe(true);

    const glRenderer = new WebGLRenderer({
      forgeax: { mode: 'direct-kernel', kernel: mockKernel, headless: true },
    });
    expect(glRenderer.extensions.has('WEBGL_compressed_texture_astc')).toBe(true);
    expect(glRenderer.extensions.has('WEBGL_compressed_texture_etc')).toBe(true);
    expect(glRenderer.extensions.has('WEBGL_compressed_texture_s3tc')).toBe(false);
  });

  it('Bug 2A & 2B: packs split-stream skinned Location[4] as float32x4 and compiles custom geometry AttributeNodes with 0 warnings', () => {
    const skinnedGeo = new THREE.BoxGeometry(1, 1, 1);
    const count = skinnedGeo.getAttribute('position').count;
    skinnedGeo.setAttribute(
      'uv1',
      new THREE.Float32BufferAttribute(new Float32Array(count * 2), 2),
    );
    skinnedGeo.setAttribute(
      'skinIndex',
      new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4),
    );
    skinnedGeo.setAttribute(
      'skinWeight',
      new THREE.Float32BufferAttribute(new Float32Array(count * 4).fill(0.25), 4),
    );

    const packed = RK.packGeometryStreams(skinnedGeo as unknown as RK.GenericGeometryLike, {
      skinned: true,
      supportsSplitStreams: true,
    });
    expect(packed?.vertexStreams).toBeDefined();
    const loc4 = packed?.vertexStreams?.[0]?.attributes.find((a) => a.shaderLocation === 4);
    expect(loc4?.format).toBe('float32x4');

    const customGeo = new THREE.BufferGeometry();
    customGeo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3),
    );
    customGeo.setAttribute(
      'normal',
      new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3),
    );
    customGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    customGeo.setAttribute(
      'aCustomPbr',
      new THREE.Float32BufferAttribute([0.2, 0.8, 0.2, 0.8, 0.2, 0.8], 2),
    );
    customGeo.setAttribute(
      'aCustomTint',
      new THREE.InstancedBufferAttribute(new Float32Array([1, 0.5, 0.25, 1]), 4),
    );

    const mat = new MeshStandardNodeMaterial();
    mat.colorNode = vec4(attribute('aCustomTint', 'vec4').xyz, 1.0);
    mat.roughnessNode = attribute('aCustomPbr', 'vec2').x;
    mat.metalnessNode = attribute('aCustomPbr', 'vec2').y;

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const builder = new ForgeaxWGSLNodeBuilder();
      const res = builder.compileMaterial(
        mat as unknown as Record<string, unknown>,
        customGeo as unknown as Record<string, unknown>,
      );
      expect(warnSpy).not.toHaveBeenCalled();
      expect(res.kernelPlan?.customInstAttrBinding?.slots.map((s) => s.name)).toEqual([
        'aCustomTint',
      ]);
      expect(res.kernelPlan?.customVertAttrBinding?.slots.map((s) => s.name)).toEqual([
        'aCustomPbr',
      ]);
      expect(res.kernelPlan?.surfaceWgsl).toContain('forgeax_custom_inst_attrs');
      expect(res.kernelPlan?.surfaceWgsl).toContain('forgeax_custom_vert_attrs');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('Bug 3B & 3C: keeps 1x Forward directOutput & skipPrepass active across overlay features and bare renderOutput PostProcessing', () => {
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    const scenePass = pass(scene, cam);
    const plan = compileTslPostGraph(
      renderOutput(scenePass, THREE.ACESFilmicToneMapping, THREE.SRGBColorSpace),
      { outputColorTransform: false, toneMapping: THREE.NoToneMapping },
    );
    expect(plan?.isBareScenePass).toBe(true);
    expect(plan?.bareToneMapping).toBe(THREE.ACESFilmicToneMapping);

    let capturedToneMapping: THREE.ToneMapping | undefined;
    const capturedPostPlan: unknown = 'unset';
    const hostMock = {
      toneMapping: THREE.NoToneMapping,
      toneMappingExposure: 1.25,
      render: () => {},
    };
    const post = new PostProcessing(
      hostMock as never,
      renderOutput(scenePass, THREE.ACESFilmicToneMapping),
    );
    post.outputColorTransform = false;
    (hostMock as Record<symbol, unknown>)[Symbol.for('unused')] = undefined;
    const origRender = hostMock.render;
    hostMock.render = () => {
      origRender();
    };
    expect(post.compilePlan()?.isBareScenePass).toBe(true);

    const frameInput = RK.buildKernelExternalFrameInput({
      width: 1280,
      height: 720,
      mip: 0,
      face: 0,
      rtEntry: undefined,
      hostFrame: undefined,
      postOn: false,
      vfOn: false,
      hasExtFeatures: false,
      hasDepthExtFeatures: false,
      elapsedSeconds: 1.5,
      useAux: false,
      sampleCount: 1,
      colorOp: 'clear',
      depthOp: 'clear',
      ticket: undefined,
      usedDepth: true,
      postUsesGBuffer: false,
      postUsesDepth: true,
      postGBufferNormalMode: undefined,
      surfaceSize: { width: 1920.4, height: 1080.2 },
      camera: {
        viewMatrix: new Float32Array(16),
        projectionMatrix: new Float32Array(16),
        position: [0, 0, 5],
        near: 0.1,
        far: 100,
      },
      sync: {
        skylight: { skyColor: [0, 0, 0], groundColor: [0, 0, 0], intensity: 0 },
        lights: [],
        stencilRef: undefined,
        hasTransparent: true,
        hasUnfoggedOpaque: false,
        hasTransmission: false,
        skinnedObjectCount: 0,
        shadowCastersRevision: 1,
        skipShadowRender: true,
        overrideMode: undefined,
        fallbackDraws: [],
      },
      envFields: {},
    });
    expect(frameInput.directOutput).toBe(true);
    expect(frameInput.directNeedsPresentBlit).toBe(true);
    expect(frameInput.forwardPrepass).toBe(false);
    expect(frameInput.needOpaqueDepthSnapshot).toBe(true);
    expect(frameInput.elapsedSeconds).toBe(1.5);
    void capturedToneMapping;
    void capturedPostPlan;
  });

  it('Bug 4 & Bug 5: retains _cpuReleased textures without removal and skips static subtrees in O(1)', () => {
    const removedTextures: string[] = [];
    let ensureTexCalls = 0;
    const mockTarget: RK.KernelAssetBridgeTarget = {
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      ensureMesh: () => ({ ok: true as const, value: 1 as RK.MeshId }),
      ensureTexture: () => {
        ensureTexCalls += 1;
        return { ok: true as const, value: (10 + ensureTexCalls) as RK.TextureId };
      },
      ensureSampler: () => ({ ok: true as const, value: 1 as RK.SamplerId }),
      ensureMaterial: () => ({ ok: true as const, value: 1 as RK.MaterialId }),
      registerCustomShader: () => ({ ok: true as const, value: 1 as RK.ShaderProgramId }),
      removeMesh: () => {},
      removeMaterial: () => {},
      removeTexture: (key) => removedTextures.push(String(key)),
    };
    const bridge = new ThinThreeAssetBridge(mockTarget, {
      tslBuilder: new ForgeaxWGSLNodeBuilder(),
    });
    const tex = new THREE.DataTexture(new Uint8Array(16).fill(255), 2, 2);
    tex.needsUpdate = true;

    bridge.beginFrame();
    const first = bridge.ensureRuntimeTexture(tex);
    expect(first?.textureId).toBe(11);
    expect(ensureTexCalls).toBe(1);

    // Simulate post-upload CPU staging drop (_cpuReleased = true)
    (tex as unknown as { image: unknown }).image = { data: null, width: 0, height: 0 };
    tex.mipmaps = [];
    tex.userData._cpuReleased = true;

    bridge.beginFrame();
    const second = bridge.ensureRuntimeTexture(tex);
    expect(second?.textureId).toBe(11);
    expect(ensureTexCalls).toBe(1);
    expect(removedTextures).toEqual([]);

    // Verify static subtree O(1) material exemption & visibility hide/restore
    let nextObjId = 1;
    let ensureMatCalls = 0;
    const mockSource = new RK.KernelSceneSource('three', {
      assetApi: {} as RK.KernelAssetApi,
      supportsScene4Bgl: true,
      supportsForwardExtras: true,
      supportsSplitVertexStreams: true,
      allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      getSceneRevision: () => 1,
      bumpShadowCastersRevision: () => {},
      commitPartitionedDelta: () => ({ ok: true as const, value: true }),
      resolveObjectBinding: () => ({
        meshId: 1 as RK.MeshId,
        materialId: 1 as RK.MaterialId,
        skinned: false,
        transparent: false,
        masked: false,
        queue: 2000,
        hasCustomShadow: false,
        nonSurfaceTopology: false,
        boundsMin: [-1, -1, -1],
        boundsMax: [1, 1, 1],
        skinSlotFromKey: 0,
      }),
      collectFallbackDrawForObject: () => [],
      ensureMesh: () => ({ ok: true as const, value: 1 as RK.MeshId }),
      ensureTexture: () => ({ ok: true as const, value: 1 as RK.TextureId }),
      ensureExternalImageTexture: () => ({
        ok: true as const,
        value: { textureId: 1 as RK.TextureId, recreated: false },
      }),
      ensureSampler: () => ({ ok: true as const, value: 1 as RK.SamplerId }),
      ensureMaterial: () => {
        ensureMatCalls += 1;
        return { ok: true as const, value: 1 as RK.MaterialId };
      },
      ensureMaterialWithParams: () => ({ ok: true as const, value: 1 as RK.MaterialId }),
      registerCustomShader: () => ({ ok: true as const, value: 1 as RK.ShaderProgramId }),
      setSkinPalette: () => 0,
      removeMesh: () => {},
      updateMeshVertices: () => ({ ok: true as const, value: true }),
      removeMaterial: () => {},
      removeTexture: () => {},
      removeSampler: () => {},
      unregisterSceneSource: () => {},
    });
    let compileCalls = 0;
    const trackedBuilder = {
      compileMaterial: () => {
        compileCalls += 1;
        return {
          mode: 'builtin-standard',
          cacheKey: 'std',
          ...RK.EMPTY_COMPILED_WGSL_SURFACE_RESULT,
        };
      },
    } as unknown as ForgeaxWGSLNodeBuilder;
    const syncBridge = new ThinThreeAssetBridge(mockSource, { tslBuilder: trackedBuilder });
    const sceneSync = new ThinThreeSceneSync(mockSource, syncBridge);

    const ensureRuntimeMatSpy = vi.spyOn(syncBridge, 'ensureRuntimeMaterial');
    const scene = new THREE.Scene();
    const staticGroup = new THREE.Group();
    // Intentionally do NOT call setStatic(sharedMat): setStatic(staticGroup) alone must exempt it!
    const sharedMat = new THREE.MeshStandardMaterial({ color: 0x8899aa });
    const sharedGeo = new THREE.BoxGeometry(1, 1, 1);
    for (let i = 0; i < 50; i++) {
      const m = new THREE.Mesh(sharedGeo, sharedMat);
      m.position.x = i;
      staticGroup.add(m);
    }
    const dynamicMat = new THREE.MeshStandardMaterial({ color: 0x224466 });
    const dynamicMesh = new THREE.Mesh(sharedGeo, dynamicMat);
    dynamicMesh.position.y = 3;
    scene.add(staticGroup, dynamicMesh);
    scene.updateMatrixWorld(true);
    setStatic(staticGroup, true);

    syncBridge.beginFrame();
    const sync1 = sceneSync
      .syncScene(scene, { shadowMapEnabled: true, shadowMapAutoUpdate: false })
      .unwrap();
    expect(sync1.stats.objectCount).toBe(51);
    expect(compileCalls).toBe(2);
    expect(ensureMatCalls).toBe(2);

    // Steady Frame 2: staticGroup material gets 0 ensureRuntimeMaterial calls, and dynamicMesh
    // hits zero-allocation propSnap fast path (0 compileMaterial calls, 0 ensureMaterial uploads).
    compileCalls = 0;
    ensureMatCalls = 0;
    ensureRuntimeMatSpy.mockClear();
    syncBridge.beginFrame();
    const sync2 = sceneSync
      .syncScene(scene, { shadowMapEnabled: true, shadowMapAutoUpdate: false })
      .unwrap();
    expect(sync2.stats.skippedStaticSubtrees).toBe(1);
    expect(sync2.stats.objectCount).toBe(51);
    expect(ensureRuntimeMatSpy).toHaveBeenCalledTimes(0);
    expect(compileCalls).toBe(0);
    expect(ensureMatCalls).toBe(0);

    // Mutating dynamicMat.color without needsUpdate = true is caught by propSnap and re-committed.
    dynamicMat.color.setHex(0xff3300);
    syncBridge.beginFrame();
    sceneSync.syncScene(scene, { shadowMapEnabled: true, shadowMapAutoUpdate: false }).unwrap();
    expect(ensureMatCalls).toBe(1);

    staticGroup.visible = false;
    syncBridge.beginFrame();
    const syncHidden = sceneSync
      .syncScene(scene, { shadowMapEnabled: true, shadowMapAutoUpdate: false })
      .unwrap();
    expect(syncHidden.stats.objectCount).toBe(1);
    expect(syncHidden.stats.removed).toBe(50);

    staticGroup.visible = true;
    syncBridge.beginFrame();
    const syncRestored = sceneSync
      .syncScene(scene, { shadowMapEnabled: true, shadowMapAutoUpdate: false })
      .unwrap();
    expect(syncRestored.stats.objectCount).toBe(51);
    expect(syncRestored.stats.upserts).toBe(50);
    void MeshBasicNodeMaterial;
  });

  it('Item 3 & Item 6: collapses 200 shared-material meshes to 1 variantKey, passes geometry in replayStaticSubtree with 0 AttributeNode warnings, deduplicates extra-param repacks, and preserves multi-material subIdx=0', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const genSigSpy = vi.spyOn(RK, 'buildGenericGeometryVersionSignature');
    const assembleSpy = vi.spyOn(RK, 'assembleWgslSurfaceBundle');
    let nextObjId = 1;
    let nextBufId = 1;
    let ensureMatCalls = 0;
    let updateExtraCalls = 0;
    let ensureMeshCalls = 0;

    const mockAssetApi = {
      createBuffer: () => ({ ok: true as const, value: nextBufId++ as RK.BufferId }),
      writeBuffer: () => ({ ok: true as const, value: undefined }),
      destroyBuffer: () => {},
    } as unknown as RK.KernelAssetApi;

    const mockSource = new RK.KernelSceneSource('three-v2', {
      assetApi: mockAssetApi,
      supportsScene4Bgl: true,
      supportsForwardExtras: true,
      supportsSplitVertexStreams: true,
      allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      getSceneRevision: () => 1,
      bumpShadowCastersRevision: () => {},
      commitPartitionedDelta: () => ({ ok: true as const, value: true }),
      resolveObjectBinding: () => ({
        meshId: 1 as RK.MeshId,
        materialId: 1 as RK.MaterialId,
        skinned: false,
        transparent: false,
        masked: false,
        queue: 2000,
        hasCustomShadow: false,
        nonSurfaceTopology: false,
        boundsMin: [-1, -1, -1],
        boundsMax: [1, 1, 1],
        skinSlotFromKey: 0,
      }),
      collectFallbackDrawForObject: () => [],
      ensureMesh: () => {
        ensureMeshCalls += 1;
        return { ok: true as const, value: ensureMeshCalls as RK.MeshId };
      },
      ensureTexture: () => ({ ok: true as const, value: 1 as RK.TextureId }),
      ensureExternalImageTexture: () => ({
        ok: true as const,
        value: { textureId: 1 as RK.TextureId, recreated: false },
      }),
      ensureSampler: () => ({ ok: true as const, value: 1 as RK.SamplerId }),
      ensureMaterial: () => {
        ensureMatCalls += 1;
        return { ok: true as const, value: ensureMatCalls as RK.MaterialId };
      },
      ensureMaterialWithParams: () => {
        ensureMatCalls += 1;
        return { ok: true as const, value: ensureMatCalls as RK.MaterialId };
      },
      updateMaterialExtraParams: () => {
        updateExtraCalls += 1;
      },
      registerCustomShader: () => ({ ok: true as const, value: 1 as RK.ShaderProgramId }),
      setSkinPalette: () => 0,
      removeMesh: () => {},
      updateMeshVertices: () => ({ ok: true as const, value: true }),
      removeMaterial: () => {},
      removeTexture: () => {},
      removeSampler: () => {},
      unregisterSceneSource: () => {},
    });

    try {
      const builder = new ForgeaxWGSLNodeBuilder();
      const bridge = new ThinThreeAssetBridge(mockSource, { tslBuilder: builder });
      const sceneSync = new ThinThreeSceneSync(mockSource, bridge);

      const scene = new THREE.Scene();
      // 1) 200 distinct dynamic geometries sharing 1 standard master material -> 1 variantKey!
      const masterStdMat = new THREE.MeshStandardMaterial({ color: 0x99aabb, roughness: 0.4 });
      const dynamicMeshes: THREE.Mesh[] = [];
      for (let i = 0; i < 200; i++) {
        const g = new THREE.BoxGeometry(0.5, 0.5, 0.5);
        const m = new THREE.Mesh(g, masterStdMat);
        m.position.x = i * 0.6;
        dynamicMeshes.push(m);
        scene.add(m);
      }

      // 2) Multi-material mesh (6 box groups -> must emit ALL 6 submeshes including subIdx === 0!)
      const multiGeo = new THREE.BoxGeometry(1, 1, 1);
      const multiMats = [
        new THREE.MeshStandardMaterial({ color: 0xff0000 }),
        new THREE.MeshStandardMaterial({ color: 0x00ff00 }),
        new THREE.MeshStandardMaterial({ color: 0x0000ff }),
        new THREE.MeshStandardMaterial({ color: 0xffff00 }),
        new THREE.MeshStandardMaterial({ color: 0xff00ff }),
        new THREE.MeshStandardMaterial({ color: 0x00ffff }),
      ];
      const multiMesh = new THREE.Mesh(multiGeo, multiMats);
      scene.add(multiMesh);

      // 3) Static city cell with mixed Mesh + InstancedMesh + LOD + custom-attr TSL material + frameGroup uniform
      const uNight = uniform(0.25).setGroup(frameGroup);
      const customTslMat = new MeshStandardNodeMaterial();
      customTslMat.colorNode = vec4(attribute('rnPbr', 'vec3').mul(uNight.add(0.5)), 1.0);

      // Second distinct material instance with identical TSL template -> hits bundleCache!
      const customTslMatClone = new MeshStandardNodeMaterial();
      customTslMatClone.colorNode = vec4(attribute('rnPbr', 'vec3').mul(uNight.add(0.5)), 1.0);

      const staticCell = new THREE.Group();
      for (let i = 0; i < 4; i++) {
        const cg = new THREE.PlaneGeometry(1, 1);
        const vCount = cg.getAttribute('position').count;
        cg.setAttribute(
          'rnPbr',
          new THREE.Float32BufferAttribute(new Float32Array(vCount * 3).fill(0.8), 3),
        );
        const cm = new THREE.Mesh(cg, i < 3 ? customTslMat : customTslMatClone);
        cm.position.z = -i;
        staticCell.add(cm);
      }
      const instGeo = new THREE.BoxGeometry(0.4, 0.4, 0.4);
      const instMesh = new THREE.InstancedMesh(instGeo, masterStdMat, 3);
      for (let i = 0; i < 3; i++) {
        instMesh.setMatrixAt(i, new THREE.Matrix4().makeTranslation(i, 2, 0));
      }
      instMesh.instanceMatrix.needsUpdate = true;
      staticCell.add(instMesh);

      const lod = new THREE.LOD();
      lod.addLevel(new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), masterStdMat), 0);
      staticCell.add(lod);

      scene.add(staticCell);
      scene.updateMatrixWorld(true);
      setStatic(staticCell, true);

      bridge.beginFrame();
      const sync1 = sceneSync
        .syncScene(scene, { shadowMapEnabled: true, shadowMapAutoUpdate: false })
        .unwrap();
      expect(warnSpy).not.toHaveBeenCalled();
      // 200 dynamic + 6 multi-material submeshes + 4 static custom meshes + 3 static InstancedMesh instances + 1 static LOD mesh = 214
      expect(sync1.stats.objectCount).toBe(214);
      // masterStdMat (1) + 6 multiMats (6) + 3 customTslMat geo variants (3) + 1 customTslMatClone (1) = 11
      expect(ensureMatCalls).toBe(11);
      // customTslMat and customTslMatClone share identical WGSL template -> assembleWgslSurfaceBundle called once!
      expect(assembleSpy).toHaveBeenCalledTimes(1);

      // Steady Frame 2: 0 string signatures, 0 ensureMaterial, 0 AttributeNode warnings, 0 updateMaterialExtraParams when uNight unchanged!
      genSigSpy.mockClear();
      ensureMatCalls = 0;
      updateExtraCalls = 0;
      bridge.beginFrame();
      const sync2 = sceneSync
        .syncScene(scene, { shadowMapEnabled: true, shadowMapAutoUpdate: false })
        .unwrap();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(sync2.stats.skippedStaticSubtrees).toBe(1);
      expect(sync2.stats.objectCount).toBe(214);
      expect(genSigSpy).toHaveBeenCalledTimes(0);
      expect(ensureMatCalls).toBe(0);
      expect(updateExtraCalls).toBe(0);

      // Mutating frameGroup uniform uNight updates all 4 custom-attr static variants cleanly with 0 warnings!
      uNight.value = 0.75;
      bridge.beginFrame();
      sceneSync.syncScene(scene, { shadowMapEnabled: true, shadowMapAutoUpdate: false }).unwrap();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(ensureMatCalls).toBe(0);
      expect(updateExtraCalls).toBe(4);

      // Bumping position attribute version on a dynamic geometry is caught by integer verSnap!
      const pos0 = dynamicMeshes[0]?.geometry.getAttribute('position');
      if (pos0) pos0.needsUpdate = true;
      const prevMeshCalls = ensureMeshCalls;
      bridge.beginFrame();
      sceneSync.syncScene(scene, { shadowMapEnabled: true, shadowMapAutoUpdate: false }).unwrap();
      expect(genSigSpy).toHaveBeenCalledTimes(0);
      expect(ensureMeshCalls).toBe(prevMeshCalls);
    } finally {
      warnSpy.mockRestore();
      genSigSpy.mockRestore();
      assembleSpy.mockRestore();
    }
  });

  it('Item 4: deduplicates shared Skeleton skinSlots across split-stream 4-BGL submeshes in worldSpace and matches Skeleton.update()', () => {
    const rootBone = new THREE.Bone();
    rootBone.position.set(1.5, -0.5, 2.0);
    rootBone.rotation.set(0.3, -0.4, 0.2);
    const childBone = new THREE.Bone();
    childBone.position.set(0, 1.2, 0.4);
    childBone.rotation.set(-0.25, 0.5, 0.1);
    rootBone.add(childBone);
    rootBone.updateMatrixWorld(true);

    const refSkel = new THREE.Skeleton([rootBone, childBone]);
    refSkel.calculateInverses();
    // Perturb pose after bind
    rootBone.position.set(2.2, 0.25, -1.0);
    childBone.rotation.set(0.4, -0.3, 0.6);
    rootBone.updateMatrixWorld(true);
    refSkel.update();
    const expectedMatrices = new Float32Array(refSkel.boneMatrices);

    const fastSkel = new THREE.Skeleton([rootBone, childBone]);
    fastSkel.boneInverses = refSkel.boneInverses.map((m) => m.clone());

    let committedJointCount = 0;
    const upsertedSkinSlots: number[] = [];
    const writeJointsSpy = vi.spyOn(RK, 'writeSkinnedJointMatrices');
    let nextObjId = 1;
    const committedParamZs: number[] = [];
    const committedTransforms: number[] = [];
    const mockSource = new RK.KernelSceneSource('three-skin', {
      assetApi: {} as RK.KernelAssetApi,
      supportsScene4Bgl: true,
      supportsForwardExtras: true,
      supportsSplitVertexStreams: true,
      allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      getSceneRevision: () => 1,
      bumpShadowCastersRevision: () => {},
      commitPartitionedDelta: (write) => {
        const mockWriter = {
          removeObjects: () => mockWriter,
          upsertObjects: (upserts: readonly { skinSlot?: number }[]) => {
            for (const u of upserts) {
              if (typeof u.skinSlot === 'number') upsertedSkinSlots.push(u.skinSlot);
            }
            return mockWriter;
          },
          setTransformSlab: (_ids: Uint32Array, matrices: Float32Array, count: number) => {
            committedTransforms.splice(
              0,
              committedTransforms.length,
              ...Array.from(matrices.subarray(0, count * 16)),
            );
            return mockWriter;
          },
          setTransforms: () => mockWriter,
          setInstanceParams: (
            groups: readonly { objectParamZ?: number; rows: readonly unknown[] }[],
          ) => {
            for (const g of groups) committedParamZs.push(g.objectParamZ ?? 0);
            return mockWriter;
          },
          setInstances: () => mockWriter,
          setSkinJoints: (_offset: number, _matrices: Float32Array, jointCount = 0) => {
            committedJointCount = jointCount;
            return mockWriter;
          },
        } as unknown as RK.SceneDeltaWriter;
        write(mockWriter);
        return { ok: true as const, value: true };
      },
      resolveObjectBinding: () => ({
        meshId: 1 as RK.MeshId,
        materialId: 1 as RK.MaterialId,
        skinned: true,
        transparent: false,
        masked: false,
        queue: 2000,
        hasCustomShadow: false,
        nonSurfaceTopology: false,
        boundsMin: [-1, -1, -1],
        boundsMax: [1, 1, 1],
        skinSlotFromKey: 1,
      }),
      collectFallbackDrawForObject: () => [],
      ensureMesh: () => ({ ok: true as const, value: 1 as RK.MeshId }),
      ensureTexture: () => ({ ok: true as const, value: 1 as RK.TextureId }),
      ensureSampler: () => ({ ok: true as const, value: 1 as RK.SamplerId }),
      ensureMaterial: () => ({ ok: true as const, value: 1 as RK.MaterialId }),
      ensureMaterialWithParams: () => ({ ok: true as const, value: 1 as RK.MaterialId }),
      registerCustomShader: () => ({ ok: true as const, value: 1 as RK.ShaderProgramId }),
      setSkinPalette: () => 0,
      removeMesh: () => {},
      updateMeshVertices: () => ({ ok: true as const, value: true }),
      removeMaterial: () => {},
      removeTexture: () => {},
      removeSampler: () => {},
      unregisterSceneSource: () => {},
    });

    try {
      const bridge = new ThinThreeAssetBridge(mockSource);
      const sceneSync = new ThinThreeSceneSync(mockSource, bridge);
      const scene = new THREE.Scene();
      scene.add(rootBone);

      const makeSplitSkinnedGeo = () => {
        const g = new THREE.BoxGeometry(1, 1, 1);
        const c = g.getAttribute('position').count;
        g.setAttribute('uv1', new THREE.Float32BufferAttribute(new Float32Array(c * 2), 2));
        g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(c * 4), 4));
        g.setAttribute(
          'skinWeight',
          new THREE.Float32BufferAttribute(new Float32Array(c * 4).fill(0.25), 4),
        );
        return g;
      };

      const mat = new THREE.MeshStandardMaterial({ color: 0xcccccc });
      const sm1 = new THREE.SkinnedMesh(makeSplitSkinnedGeo(), mat);
      const sm2 = new THREE.SkinnedMesh(makeSplitSkinnedGeo(), mat);
      // Bind with identity bindMatrix (standard Quantum/character attached setup)
      sm1.bind(fastSkel, new THREE.Matrix4());
      sm2.bind(fastSkel, new THREE.Matrix4());
      sm1.position.set(5, 0, 0);
      sm2.position.set(5, 1, 0);
      scene.add(sm1, sm2);
      scene.updateMatrixWorld(true);

      bridge.beginFrame();
      const res = sceneSync
        .syncScene(scene, { shadowMapEnabled: false, shadowMapAutoUpdate: false })
        .unwrap();
      expect(res.skinnedObjectCount).toBe(2);
      // Both split-stream submeshes share 1 skinSlot in worldSpace -> 1 setSkinPalette call & 0 writeSkinnedJointMatrices multiplies!
      expect(committedJointCount).toBe(2);
      expect(upsertedSkinSlots).toEqual([1, 1]);
      expect(writeJointsSpy).toHaveBeenCalledTimes(0);

      for (let i = 0; i < expectedMatrices.length; i++) {
        expect(fastSkel.boneMatrices[i]).toBeCloseTo(expectedMatrices[i] ?? 0, 5);
      }
      // Verify worldSpace mode emits paramZ <= 0 (0 = worldSpace + receiveShadow) while keeping obj.world for w!=1 correction
      expect(committedParamZs).toEqual([-1, -1]);
      expect(committedTransforms[12]).toBe(5);
    } finally {
      writeJointsSpy.mockRestore();
    }
  });

  it('v4 Blocker #2: Large-scene steady syncScene (260 static DataTexture subtrees + 400 dynamic single-material meshes / 180 materials x 120 frames) runs zero per-frame material rebuilds and >= 3x faster', () => {
    let nextObjId = 1;
    let nextMeshId = 1;
    let nextMatId = 1;
    let nextTexId = 1;
    let updatedTexCount = 0;
    let updatedMatCount = 0;
    const mockSource = new RK.KernelSceneSource('test-large-scene-v4-steady', {
      assetApi: {} as RK.KernelAssetApi,
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      getSceneRevision: () => 1,
      bumpShadowCastersRevision: () => {},
      commitPartitionedDelta: (write) => {
        const writer = new RK.SceneDeltaWriter();
        write(writer);
        return { ok: true as const, value: true };
      },
      resolveObjectBinding: () => undefined,
      collectFallbackDrawForObject: () => undefined,
      ensureMesh: () => ({ ok: true as const, value: nextMeshId++ as RK.MeshId }),
      ensureTexture: () => {
        updatedTexCount += 1;
        return { ok: true as const, value: nextTexId++ as RK.TextureId };
      },
      ensureSampler: () => ({ ok: true as const, value: 1 as RK.SamplerId }),
      ensureMaterial: () => {
        updatedMatCount += 1;
        return { ok: true as const, value: nextMatId++ as RK.MaterialId };
      },
      ensureMaterialWithParams: () => ({ ok: true as const, value: nextMatId++ as RK.MaterialId }),
      registerCustomShader: () => ({ ok: true as const, value: 1 as RK.ShaderProgramId }),
      setSkinPalette: () => 0,
      removeMesh: () => {},
      updateMeshVertices: () => ({ ok: true as const, value: true }),
      updateMeshIndices: () => ({ ok: true as const, value: true }),
      updateMeshSubmeshes: () => ({ ok: true as const, value: true }),
      removeMaterial: () => {},
      removeTexture: () => {},
      removeSampler: () => {},
      unregisterSceneSource: () => {},
    });

    const tslBuilder = new ForgeaxWGSLNodeBuilder();
    const bridge = new ThinThreeAssetBridge(mockSource, { tslBuilder });
    const sceneSync = new ThinThreeSceneSync(mockSource, bridge);
    const scene = new THREE.Scene();
    scene.environmentIntensity = 0.5;

    // 1. 260 static city cells using static DataTextures + TSL normalWorldGeometry materials
    const staticDataTex = new THREE.DataTexture(new Uint8Array(16 * 16 * 4).fill(180), 16, 16);
    staticDataTex.needsUpdate = true;
    const staticCityMat = new THREE.MeshStandardMaterial({
      color: 0xb0b4b8,
      map: staticDataTex,
      roughness: 0.8,
    });
    const staticGlassMat = new MeshStandardNodeMaterial({ roughness: 0.05 });
    staticGlassMat.emissiveNode = normalWorldGeometry.mul(0.2);
    const sharedCellGeo = new THREE.BoxGeometry(2, 2, 2);
    const staticCellMats = Array.from({ length: 65 }, (_, idx) =>
      idx === 0
        ? staticCityMat
        : new THREE.MeshStandardMaterial({
            color: 0xb0b0b0 + idx * 13,
            roughness: 0.7,
            metalness: 0.1,
            map: staticDataTex,
          }),
    );

    for (let i = 0; i < 260; i++) {
      const cell = new THREE.Group();
      const cellMat =
        i % 8 === 0
          ? staticGlassMat
          : (staticCellMats[i % staticCellMats.length] as THREE.MeshStandardMaterial);
      const m = new THREE.Mesh(sharedCellGeo, cellMat);
      m.position.set((i % 20) * 4, 0, Math.floor(i / 20) * 4);
      cell.add(m);
      scene.add(cell);
      cell.updateMatrixWorld(true);
      setStatic(cell, true);
    }

    // 2. 400 dynamic single-material meshes sharing 180 standard materials
    const sharedTexPool = Array.from({ length: 30 }, (_, idx) => {
      const t = new THREE.DataTexture(new Uint8Array(8 * 8 * 4).fill(100 + idx), 8, 8);
      t.needsUpdate = true;
      return t;
    });
    const dynMaterials = Array.from(
      { length: 180 },
      (_, idx) =>
        new THREE.MeshStandardMaterial({
          color: 0x446688 + idx * 17,
          roughness: 0.4,
          metalness: 0.1,
          map: sharedTexPool[idx % sharedTexPool.length] ?? null,
        }),
    );
    const dynGeos = Array.from({ length: 40 }, () => new THREE.BoxGeometry(1, 1, 1));
    const dynMeshes: THREE.Mesh[] = [];
    for (let i = 0; i < 400; i++) {
      const mesh = new THREE.Mesh(
        dynGeos[i % dynGeos.length] as THREE.BufferGeometry,
        dynMaterials[i % dynMaterials.length] as THREE.MeshStandardMaterial,
      );
      mesh.position.set((i % 25) * 2, 1, Math.floor(i / 25) * 2);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      scene.add(mesh);
      dynMeshes.push(mesh);
    }
    scene.updateMatrixWorld(true);

    // Warm-up Frame 0 & Frame 1 (initial upload + static subtree capture -> steady replay)
    for (let warm = 0; warm < 3; warm++) {
      bridge.beginFrame();
      sceneSync
        .syncScene(scene, {
          shadowMapEnabled: true,
          shadowMapAutoUpdate: false,
          updateMatrices: false,
        })
        .unwrap();
    }
    expect(bridge.isStaticSubtreeMaterialExempt(staticCityMat)).toBe(true);
    expect(bridge.isStaticSubtreeMaterialExempt(staticGlassMat)).toBe(true);

    const ensureMatSpy = vi.spyOn(bridge, 'ensureRuntimeMaterial');
    const ensureGeoSpy = vi.spyOn(bridge, 'ensureRuntimeGeometry');
    const variantKeySpy = vi.spyOn(
      bridge as unknown as { buildMaterialVariantKey: (...args: unknown[]) => string },
      'buildMaterialVariantKey',
    );
    const propWriteSpy = vi.spyOn(RK, 'writeMaterialPropertySnapshot');

    for (let f = 0; f < 120; f++) {
      bridge.beginFrame();
      const out = sceneSync
        .syncScene(scene, {
          shadowMapEnabled: true,
          shadowMapAutoUpdate: false,
          updateMatrices: false,
        })
        .unwrap();
      expect(out.stats.skippedStaticSubtrees).toBe(260);
      expect(out.stats.objectCount).toBe(660);
    }

    expect(ensureMatSpy).toHaveBeenCalledTimes(0);
    expect(ensureGeoSpy).toHaveBeenCalledTimes(0);
    expect(variantKeySpy).toHaveBeenCalledTimes(0);
    expect(propWriteSpy).toHaveBeenCalledTimes(0);

    ensureMatSpy.mockRestore();
    ensureGeoSpy.mockRestore();
    variantKeySpy.mockRestore();
    propWriteSpy.mockRestore();

    // Measure pure fast steady path vs uncached v3 fallback without spy wrappers or Vitest assertions in loop
    const denseStates = (
      sceneSync as unknown as {
        stateById: ({ fastMat?: unknown } | undefined)[];
      }
    ).stateById;
    const scratchSnap = new Float64Array(RK.MATERIAL_PROP_SNAPSHOT_LENGTH);
    const fastTrials: number[] = [];
    const slowTrials: number[] = [];
    for (let trial = 0; trial < 3; trial++) {
      const tFast0 = performance.now();
      for (let f = 0; f < 60; f++) {
        bridge.beginFrame();
        sceneSync
          .syncScene(scene, {
            shadowMapEnabled: true,
            shadowMapAutoUpdate: false,
            updateMatrices: false,
          })
          .unwrap();
      }
      fastTrials.push(performance.now() - tFast0);

      const tSlow0 = performance.now();
      for (let f = 0; f < 60; f++) {
        for (const m of dynMeshes) {
          const st = denseStates[m.id];
          if (st) st.fastMat = undefined;
        }
        for (const mat of dynMaterials) {
          RK.writeMaterialPropertySnapshot(
            mat as never,
            mat as unknown as Record<string, unknown>,
            1,
            scratchSnap,
          );
          RK.computeStandardTextureSlotMask(mat as unknown as Record<string, unknown>);
          RK.doesMaterialTslRootSnapshotMatch(mat as unknown as Record<string, unknown>, undefined);
        }
        bridge.beginFrame();
        for (const cMat of staticCellMats) {
          RK.writeMaterialPropertySnapshot(
            cMat as never,
            cMat as unknown as Record<string, unknown>,
            1,
            scratchSnap,
          );
          RK.computeStandardTextureSlotMask(cMat as unknown as Record<string, unknown>);
          bridge.ensureRuntimeMaterial(cMat, {
            geometry: sharedCellGeo,
            sceneEnvironmentIntensity: 0.5,
          });
        }
        sceneSync
          .syncScene(scene, {
            shadowMapEnabled: true,
            shadowMapAutoUpdate: false,
            updateMatrices: false,
          })
          .unwrap();
      }
      slowTrials.push(performance.now() - tSlow0);

      // Re-prime fastMat cache after slow trial
      bridge.beginFrame();
      sceneSync
        .syncScene(scene, {
          shadowMapEnabled: true,
          shadowMapAutoUpdate: false,
          updateMatrices: false,
        })
        .unwrap();
    }
    fastTrials.sort((a, b) => a - b);
    slowTrials.sort((a, b) => a - b);
    const fastSteadyMs = fastTrials[1] ?? 1;
    const slowBaselineMs = slowTrials[1] ?? 0;
    expect(slowBaselineMs / Math.max(fastSteadyMs, 0.01)).toBeGreaterThanOrEqual(3.0);

    // Verify live mutation without material.needsUpdate = true is still caught immediately!
    const prevMatCommits = updatedMatCount;
    const prevTexCommits = updatedTexCount;
    (dynMaterials[0] as THREE.MeshStandardMaterial).color.setHex(0xff1133);
    staticDataTex.needsUpdate = true;
    bridge.beginFrame();
    sceneSync
      .syncScene(scene, {
        shadowMapEnabled: true,
        shadowMapAutoUpdate: false,
        updateMatrices: false,
      })
      .unwrap();
    expect(updatedMatCount).toBeGreaterThan(prevMatCommits);
    expect(updatedTexCount).toBeGreaterThan(prevTexCommits);
  });
  it('v5 Bug #1: extractAlignedIndexUpdateSlices pads odd-triangle Uint16Array (18 bytes) to 4B without OOB read and preserves updateRanges until upload succeeds', () => {
    const tightBuf = new ArrayBuffer(18);
    const oddIndices = new Uint16Array(tightBuf);
    oddIndices.set([0, 2, 1, 0, 3, 2, 3, 4, 2]);
    const idxAttr = new THREE.Uint16BufferAttribute(oddIndices, 1);
    idxAttr.addUpdateRange(7, 2);

    const partialSlices = RK.extractAlignedIndexUpdateSlices(idxAttr as never, 9, false);
    expect(partialSlices).toBeDefined();
    expect(partialSlices).toHaveLength(1);
    expect(partialSlices?.[0]?.byteOffset).toBe(12);
    expect(partialSlices?.[0]?.bytes.byteLength).toBe(8);
    // extractAlignedIndexUpdateSlices must NOT prematurely clear updateRanges before upload!
    expect(idxAttr.updateRanges).toHaveLength(1);

    idxAttr.clearUpdateRanges();
    const fullSlices = RK.extractAlignedIndexUpdateSlices(idxAttr as never, 9, false);
    expect(fullSlices).toBeDefined();
    expect(fullSlices).toHaveLength(1);
    expect(fullSlices?.[0]?.byteOffset).toBe(0);
    expect(fullSlices?.[0]?.bytes.byteLength).toBe(20);
    expect(new Uint16Array(fullSlices?.[0]?.bytes.buffer ?? new ArrayBuffer(0))[8]).toBe(2);
    expect(new Uint16Array(fullSlices?.[0]?.bytes.buffer ?? new ArrayBuffer(0))[9]).toBe(0);
  });

  it('v5 Bug #2: ThinRendererFacade auto-wires __FORGEAX_TSL_TEMPLATE_STORE__ (loadReadOnlySeed + debounced/dispose flushCache) with 0 WGSLNodeBuilder rebuilds on 2nd Renderer', () => {
    vi.useFakeTimers();
    const g = globalThis as { __FORGEAX_TSL_TEMPLATE_STORE__?: RK.WgslTemplateStore };
    const prevStore = g.__FORGEAX_TSL_TEMPLATE_STORE__;
    let seedPayload: string | null = null;
    let savedPayload: string | null = null;
    let saveCalls = 0;
    const mockBackend: RK.VersionedAssetBackend = {
      uploadTexture: () => 1,
      uploadGeometry: () => 1,
      uploadMaterial: () => 1,
    };
    try {
      g.__FORGEAX_TSL_TEMPLATE_STORE__ = {
        loadReadOnlySeed: () => seedPayload,
        load: () => savedPayload,
        save: (payload: string) => {
          savedPayload = payload;
          saveCalls += 1;
        },
      };

      const makeFacadeMaterial = (sunX: number, texFill: number) => {
        const tex = new THREE.DataTexture(new Uint8Array([texFill, 200, 220, 255]), 1, 1);
        tex.needsUpdate = true;
        const uSun = uniform(new THREE.Vector3(sunX, 0.7, 0.2));
        const mat = new MeshStandardNodeMaterial({ roughness: 0.05, metalness: 0.01 });
        const refl = reflect(positionWorld.sub(cameraPosition).normalize(), normalWorldGeometry);
        mat.colorNode = texture(tex).rgb.mul(float(0.5));
        mat.emissiveNode = refl.mul(uSun);
        return { mat, uSun, tex };
      };

      // Renderer #1: cold compile -> schedules debounced flush & flushes synchronously on dispose()
      const facade1 = new ThinRendererFacade({ assetBackend: mockBackend });
      const m1 = makeFacadeMaterial(0.25, 100);
      const r1 = facade1.tsl.compileMaterial(m1.mat as unknown as Record<string, unknown>);
      expect(facade1.tsl.wgslBuildCount).toBe(1);
      expect(saveCalls).toBe(0);

      // Advance debounce timer (1500ms) -> auto-flushes to __FORGEAX_TSL_TEMPLATE_STORE__
      vi.advanceTimersByTime(1600);
      expect(saveCalls).toBe(1);
      expect(savedPayload).not.toBeNull();

      // Compile a 2nd distinct TSL material and verify dispose() flushes synchronously before timer fires
      const altMat = new MeshBasicNodeMaterial();
      altMat.colorNode = vec4(vec3(0.2, 0.5, 0.8), 1.0);
      facade1.tsl.compileMaterial(altMat as unknown as Record<string, unknown>);
      expect(facade1.tsl.wgslBuildCount).toBe(2);
      facade1.dispose();
      expect(saveCalls).toBe(2);

      // Renderer #2: hydrates from __FORGEAX_TSL_TEMPLATE_STORE__.load() -> 0 WGSLNodeBuilder rebuilds!
      const facade2 = new ThinRendererFacade({ assetBackend: mockBackend });
      const m2 = makeFacadeMaterial(0.85, 240);
      const r2 = facade2.tsl.compileMaterial(m2.mat as unknown as Record<string, unknown>);
      expect(facade2.tsl.wgslBuildCount).toBe(0);
      expect(r2.kernelPlan?.shaderKey).toBe(r1.kernelPlan?.shaderKey);
      expect(r2.liveTextures[0]).toBe(m2.tex);
      const packed2 = r2.kernelPlan?.packExtraUniforms(
        m2.mat as unknown as Record<string, unknown>,
      );
      expect(Array.from(packed2 ?? []).some((v) => Math.abs(v - 0.85) < 1e-5)).toBe(true);
      facade2.dispose();
      expect(saveCalls).toBe(2);

      // Renderer #3: hydrates from read-only AOT seed (loadReadOnlySeed) when writable cache is empty -> 0 rebuilds & 0 saves!
      seedPayload = savedPayload;
      savedPayload = null;
      const facade3 = new ThinRendererFacade({ assetBackend: mockBackend });
      const m3 = makeFacadeMaterial(0.42, 64);
      const r3 = facade3.tsl.compileMaterial(m3.mat as unknown as Record<string, unknown>);
      expect(facade3.tsl.wgslBuildCount).toBe(0);
      expect(r3.kernelPlan?.shaderKey).toBe(r1.kernelPlan?.shaderKey);
      facade3.dispose();
      expect(saveCalls).toBe(2);
    } finally {
      vi.useRealTimers();
      if (prevStore === undefined) delete g.__FORGEAX_TSL_TEMPLATE_STORE__;
      else g.__FORGEAX_TSL_TEMPLATE_STORE__ = prevStore;
    }
  });

  it('v5 Bug #3: Tier-2 setStatic(tslUniformMat) + static-subtree Tier-2 TSL + single-material InstancedMesh & SkinnedMesh run zero steady scans while preserving --static-audit=strict', () => {
    let nextObjId = 1;
    let nextMeshId = 1;
    let nextMatId = 1;
    let nextTexId = 1;
    let extraParamUploads = 0;
    let instBatchCommits = 0;
    let upsertsCount = 0;
    let lastUpsertedMaxX = 0;
    const lastExtra = new Map<string, Float32Array>();

    const mockSource = new RK.KernelSceneSource('test-v5-tier2-inst-skin', {
      assetApi: {} as RK.KernelAssetApi,
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      getSceneRevision: () => 1,
      bumpShadowCastersRevision: () => {},
      commitPartitionedDelta: (write) => {
        const writer = new RK.SceneDeltaWriter();
        const origUpsert = writer.upsertObjects.bind(writer);
        writer.upsertObjects = (rows) => {
          upsertsCount += rows.length;
          for (const row of rows) {
            lastUpsertedMaxX = row.localBoundsMax[0];
          }
          origUpsert(rows);
        };
        const origSetInst = writer.setInstances.bind(writer);
        writer.setInstances = (batch) => {
          instBatchCommits += 1;
          origSetInst(batch);
        };
        write(writer);
        return { ok: true as const, value: true };
      },
      resolveObjectBinding: () => undefined,
      collectFallbackDrawForObject: () => undefined,
      ensureMesh: () => ({ ok: true as const, value: nextMeshId++ as RK.MeshId }),
      ensureTexture: () => ({ ok: true as const, value: nextTexId++ as RK.TextureId }),
      ensureSampler: () => ({ ok: true as const, value: 1 as RK.SamplerId }),
      ensureMaterial: () => ({ ok: true as const, value: nextMatId++ as RK.MaterialId }),
      ensureMaterialWithParams: () => ({ ok: true as const, value: nextMatId++ as RK.MaterialId }),
      updateMaterialExtraParams: (key, extra) => {
        extraParamUploads += 1;
        lastExtra.set(key, new Float32Array(extra));
        return true;
      },
      registerCustomShader: () => ({ ok: true as const, value: 1 as RK.ShaderProgramId }),
      setSkinPalette: () => 0,
      removeMesh: () => {},
      updateMeshVertices: () => ({ ok: true as const, value: true }),
      updateMeshIndices: () => ({ ok: true as const, value: true }),
      updateMeshSubmeshes: () => ({ ok: true as const, value: true }),
      removeMaterial: () => {},
      removeTexture: () => {},
      removeSampler: () => {},
      unregisterSceneSource: () => {},
    });

    const tslBuilder = new ForgeaxWGSLNodeBuilder();
    const bridge = new ThinThreeAssetBridge(mockSource, { tslBuilder });
    const sceneSync = new ThinThreeSceneSync(mockSource, bridge);
    const scene = new THREE.Scene();

    try {
      const uNight = uniform(0.15);
      const uFacadeGlow = uniform(0.35);
      const cityTex = new THREE.DataTexture(new Uint8Array(16 * 16 * 4).fill(160), 16, 16);
      cityTex.needsUpdate = true;

      // 1) Static subtree with Tier-2 TSL material (NOT explicitly setStatic(mat))
      const subtreeTier2Mat = new MeshStandardNodeMaterial({ roughness: 0.2 });
      subtreeTier2Mat.colorNode = texture(cityTex).rgb;
      subtreeTier2Mat.emissiveNode = vec3(uNight, uNight, uNight);
      const staticGroup = new THREE.Group();
      for (let i = 0; i < 40; i++) {
        const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), subtreeTier2Mat);
        m.position.set(i * 2, 0, 0);
        staticGroup.add(m);
      }
      scene.add(staticGroup);
      staticGroup.updateMatrixWorld(true);
      setStatic(staticGroup, true);

      // 2) Dynamic meshes sharing an explicitly setStatic(tier2Mat, true) material
      const explicitStaticTier2Mat = new MeshStandardNodeMaterial({ roughness: 0.3 });
      explicitStaticTier2Mat.emissiveNode = vec3(uFacadeGlow, float(0.1), float(0.2));
      setStatic(explicitStaticTier2Mat, true);

      // 3) Single-material InstancedMesh (64 instances) using explicitStaticTier2Mat
      const instGeo = new THREE.BoxGeometry(0.5, 2, 0.5);
      const palms = new THREE.InstancedMesh(instGeo, explicitStaticTier2Mat, 64);
      const tmpM = new THREE.Matrix4();
      for (let i = 0; i < 64; i++) {
        palms.setMatrixAt(i, tmpM.makeTranslation(i, 0, -4));
      }
      palms.instanceMatrix.needsUpdate = true;
      scene.add(palms);

      // 4) Single-material SkinnedMesh character
      const skinGeo = new THREE.BoxGeometry(1, 2, 1);
      const vc = skinGeo.getAttribute('position').count;
      skinGeo.setAttribute(
        'skinIndex',
        new THREE.Uint16BufferAttribute(new Uint16Array(vc * 4), 4),
      );
      skinGeo.setAttribute(
        'skinWeight',
        new THREE.Float32BufferAttribute(new Float32Array(vc * 4).fill(0.25), 4),
      );
      const b0 = new THREE.Bone();
      const b1 = new THREE.Bone();
      b1.position.y = 1;
      b0.add(b1);
      const skel = new THREE.Skeleton([b0, b1]);
      const hero = new THREE.SkinnedMesh(skinGeo, explicitStaticTier2Mat);
      hero.add(b0);
      hero.bind(skel);
      scene.add(hero);
      scene.updateMatrixWorld(true);

      // Warm up capture + fast-track cache
      for (let w = 0; w < 3; w++) {
        bridge.beginFrame();
        sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
      }
      expect(bridge.classifyStaticSubtreeMaterial(subtreeTier2Mat).tier).toBe(2);
      expect(bridge.classifyStaticSubtreeMaterial(explicitStaticTier2Mat).tier).toBe(2);

      const ensureMatSpy = vi.spyOn(bridge, 'ensureRuntimeMaterial');
      const ensureGeoSpy = vi.spyOn(bridge, 'ensureRuntimeGeometry');
      const propSnapSpy = vi.spyOn(RK, 'doesMaterialPropertySnapshotMatchFast');
      const tslRootSpy = vi.spyOn(RK, 'doesMaterialTslRootSnapshotMatch');
      extraParamUploads = 0;
      instBatchCommits = 0;
      upsertsCount = 0;

      // 60 steady frames, mutating Tier-2 uniform values on frames 20 and 40
      for (let f = 0; f < 60; f++) {
        if (f === 20) {
          uNight.value = 0.65;
          uFacadeGlow.value = 0.9;
        }
        if (f === 40) {
          uNight.value = 0.95;
        }
        bridge.beginFrame();
        const out = sceneSync
          .syncScene(scene, { shadowMapEnabled: false, updateMatrices: false })
          .unwrap();
        expect(out.stats.skippedStaticSubtrees).toBe(1);
        expect(out.skinnedObjectCount).toBe(1);
      }

      // Zero full material/geometry scans or instanced bounds scans across all 60 steady frames!
      expect(ensureMatSpy).toHaveBeenCalledTimes(0);
      expect(ensureGeoSpy).toHaveBeenCalledTimes(0);
      expect(propSnapSpy).toHaveBeenCalledTimes(0);
      expect(tslRootSpy).toHaveBeenCalledTimes(0);
      expect(upsertsCount).toBe(0);
      expect(instBatchCommits).toBe(0);
      // Only actual uniform mutations upload GPU uniform bytes (uNight x2 on 1 variant + uFacadeGlow x1 on [unskinned, skinned] variants = 4 across 60 frames)!
      expect(extraParamUploads).toBe(4);

      // Mutating InstancedMesh instanceMatrix triggers batch upload while STILL staying on fast path!
      palms.setMatrixAt(0, tmpM.makeTranslation(99, 0, -4));
      palms.instanceMatrix.needsUpdate = true;
      bridge.beginFrame();
      sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
      expect(instBatchCommits).toBe(1);
      expect(upsertsCount).toBe(1);
      expect(lastUpsertedMaxX).toBeCloseTo(99.25, 4);
      expect(ensureMatSpy).toHaveBeenCalledTimes(0);
      expect(ensureGeoSpy).toHaveBeenCalledTimes(0);

      ensureMatSpy.mockRestore();
      ensureGeoSpy.mockRestore();
      propSnapSpy.mockRestore();
      tslRootSpy.mockRestore();

      // Verify --static-audit=strict catches unflagged scalar mutation on Tier-2 setStatic(material)
      setStaticAuditMode('strict');
      bridge.beginFrame();
      sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
      explicitStaticTier2Mat.roughness = 0.85;
      bridge.beginFrame();
      expect(() =>
        sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap(),
      ).toThrow(/frozen material .* mutated without markStaticDirty/);

      markStaticDirty(explicitStaticTier2Mat);
      bridge.beginFrame();
      expect(() =>
        sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap(),
      ).not.toThrow();
    } finally {
      setStaticAuditMode('off');
      configureStaticAuditTestHooks();
    }
  });

  it('v6 Blocker #1 & #3: dotted materialRefProperty (userData._arrCol/_arrEmi), zero multi-geometry validCommitGen thrash across 48 custom-attr meshes, and Tier-1/Tier-2 static custom attributes + pool swap', () => {
    let nextObjId = 1;
    let nextMeshId = 1;
    let nextMatId = 1;
    let nextTexId = 1;
    let nextBufId = 1;
    let texWrites = 0;
    let matEnsures = 0;

    const mockSource = new RK.KernelSceneSource('test-v6-dotted-multigeom', {
      assetApi: {
        createBuffer: () => ({ ok: true as const, value: nextBufId++ as RK.BufferId }),
        writeBuffer: () => ({ ok: true as const, value: undefined }),
        destroyBuffer: () => ({ ok: true as const, value: undefined }),
      } as unknown as RK.KernelAssetApi,
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      getSceneRevision: () => 1,
      bumpShadowCastersRevision: () => {},
      commitPartitionedDelta: (write) => {
        write(new RK.SceneDeltaWriter());
        return { ok: true as const, value: true };
      },
      resolveObjectBinding: () => undefined,
      collectFallbackDrawForObject: () => undefined,
      ensureMesh: () => ({ ok: true as const, value: nextMeshId++ as RK.MeshId }),
      ensureTexture: () => {
        texWrites += 1;
        return { ok: true as const, value: nextTexId++ as RK.TextureId };
      },
      ensureSampler: () => ({ ok: true as const, value: 1 as RK.SamplerId }),
      ensureMaterial: () => {
        matEnsures += 1;
        return { ok: true as const, value: nextMatId++ as RK.MaterialId };
      },
      ensureMaterialWithParams: () => {
        matEnsures += 1;
        return { ok: true as const, value: nextMatId++ as RK.MaterialId };
      },
      updateMaterialExtraParams: () => ({ ok: true as const, value: undefined }),
      registerCustomShader: () => ({ ok: true as const, value: 1 as RK.ShaderProgramId }),
      getMaterialRecord: () => undefined,
      removeMesh: () => {},
      removeTexture: () => {},
      removeMaterial: () => {},
    });

    class MatTexRefLikeNode extends (MaterialReferenceNode as unknown as {
      new (prop: string, inputType: string, mat?: THREE.Material | null): Record<string, unknown>;
    }) {
      private readonly explicitUvNode: unknown;
      private readonly explicitDepthNode: unknown;
      constructor(prop: string, uvNode: unknown, depthNode: unknown) {
        super(prop, 'texture', null);
        this.explicitUvNode = uvNode;
        this.explicitDepthNode = depthNode;
      }
      setNodeType(uniformType: string): void {
        const proto = Object.getPrototypeOf(MatTexRefLikeNode.prototype) as {
          setNodeType: (u: string) => void;
        };
        proto.setNodeType.call(this, uniformType);
        const inner = (this as Record<string, unknown>).node as Record<string, unknown> | null;
        if (inner) {
          inner.mergeable = false;
          inner.uvNode = this.explicitUvNode;
          (inner.setUpdateMatrix as ((v: boolean) => void) | undefined)?.(false);
          inner.depthNode = this.explicitDepthNode;
        }
      }
    }

    const tslBuilder = new ForgeaxWGSLNodeBuilder();
    const bridge = new ThinThreeAssetBridge(mockSource, { tslBuilder });
    const sceneSync = new ThinThreeSceneSync(mockSource, bridge);

    const makeArrayTex = (layers: number, r: number, g: number, b: number) => {
      const data = new Uint8Array(4 * layers);
      for (let i = 0; i < layers; i++) {
        data[i * 4] = r;
        data[i * 4 + 1] = g;
        data[i * 4 + 2] = b;
        data[i * 4 + 3] = 255;
      }
      const arr = new THREE.DataArrayTexture(data, 1, 1, layers);
      arr.needsUpdate = true;
      return arr;
    };

    const arrCol = makeArrayTex(2, 37, 110, 122);
    const arrEmi = makeArrayTex(2, 6, 18, 22);
    const meta = attribute('aLod2', 'vec4');
    const colSample = new MatTexRefLikeNode('userData._arrCol', uv(), int(round(meta.x)));
    const emiSample = new MatTexRefLikeNode('userData._arrEmi', uv(), int(round(meta.y)));
    const nightGain = materialReference('userData._nightGain', 'float');

    // Dynamic multi-geometry shared custom-attr material (48 streamed cell geometries sharing 1 lod2Arr material)
    const sharedLod2Mat = new MeshStandardNodeMaterial({ roughness: 0.14, metalness: 0 });
    sharedLod2Mat.userData._arrCol = arrCol;
    sharedLod2Mat.userData._arrEmi = arrEmi;
    sharedLod2Mat.userData._nightGain = 1.25;
    sharedLod2Mat.colorNode = (colSample as unknown as { rgb: unknown }).rgb as never;
    sharedLod2Mat.emissiveNode = (
      emiSample as unknown as { rgb: { mul: (n: unknown) => unknown } }
    ).rgb.mul(nightGain) as never;

    // Tier-1 static custom-attr material (no dynamic uniforms, no ref slots -> pure Tier 1)
    const staticTier1CustomMat = new MeshStandardNodeMaterial({ roughness: 0.7, metalness: 0 });
    staticTier1CustomMat.colorNode = attribute('rnPbr', 'vec4').xyz as never;

    const scene = new THREE.Scene();
    const dynamicMeshes: THREE.Mesh[] = [];
    for (let i = 0; i < 48; i++) {
      const g = new THREE.PlaneGeometry(1, 1);
      g.setAttribute(
        'aLod2',
        new THREE.Float32BufferAttribute(new Float32Array(16).fill(i % 2), 4),
      );
      const m = new THREE.Mesh(g, sharedLod2Mat);
      m.position.x = i * 2;
      scene.add(m);
      dynamicMeshes.push(m);
    }

    const staticRoot = new THREE.Group();
    for (let i = 0; i < 12; i++) {
      const g1 = new THREE.PlaneGeometry(1, 1);
      g1.setAttribute('rnPbr', new THREE.Float32BufferAttribute(new Float32Array(16).fill(0.5), 4));
      staticRoot.add(new THREE.Mesh(g1, staticTier1CustomMat));

      const g2 = new THREE.PlaneGeometry(1, 1);
      g2.setAttribute('aLod2', new THREE.Float32BufferAttribute(new Float32Array(16).fill(1), 4));
      staticRoot.add(new THREE.Mesh(g2, sharedLod2Mat));
    }
    setStatic(staticRoot, true);
    scene.add(staticRoot);
    scene.updateMatrixWorld(true);

    // Warm capture & variants (including streaming in a 49th geometry on frame 2 to exercise late variant arrival!)
    bridge.beginFrame();
    sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();

    const lateGeo = new THREE.PlaneGeometry(1, 1);
    lateGeo.setAttribute(
      'aLod2',
      new THREE.Float32BufferAttribute(new Float32Array(16).fill(0), 4),
    );
    const lateMesh = new THREE.Mesh(lateGeo, sharedLod2Mat);
    scene.add(lateMesh);
    lateMesh.updateMatrixWorld(true);

    for (let w = 0; w < 2; w++) {
      bridge.beginFrame();
      sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
    }

    // Verify dotted property resolved both userData._arrCol and userData._arrEmi (not undefined!)
    const compiled = tslBuilder.compileMaterial(
      sharedLod2Mat as unknown as Record<string, unknown>,
      lateGeo as unknown as Record<string, unknown>,
    );
    expect(compiled.liveTextures).toContain(arrCol);
    expect(compiled.liveTextures).toContain(arrEmi);
    const packedNight = compiled.kernelPlan?.packExtraUniforms(
      sharedLod2Mat as unknown as Record<string, unknown>,
    );
    expect(Array.from(packedNight ?? []).some((v) => Math.abs(v - 1.25) < 1e-5)).toBe(true);

    // Verify custom-attr materials are admitted into Tier 1 and Tier 2 (NOT forced to Tier 3!)
    expect(bridge.classifyStaticSubtreeMaterial(staticTier1CustomMat).tier).toBe(1);
    expect(bridge.classifyStaticSubtreeMaterial(sharedLod2Mat).tier).toBe(2);

    // Measure steady frames: sharedLod2Mat scalar/texture snapshot must run at most ONCE per frame across all 49 dynamic + 12 static meshes!
    const tslMatchSpy = vi.spyOn(
      bridge as unknown as { doTslTexturesOnlyMatch: () => boolean },
      'doTslTexturesOnlyMatch',
    );
    for (let f = 0; f < 20; f++) {
      bridge.beginFrame();
      const res = sceneSync
        .syncScene(scene, { shadowMapEnabled: false, updateMatrices: false })
        .unwrap();
      expect(res.stats.skippedStaticSubtrees).toBe(1);
    }
    // 20 frames -> exactly 20 validations (1 per frame, vs 49*20 = 980 under v5 validCommitGen thrash!)
    expect(tslMatchSpy).toHaveBeenCalledTimes(20);
    tslMatchSpy.mockRestore();

    // Layer upload (arrCol.needsUpdate = true) inside static Tier-2 refreshes runtime texture without full material recreate
    const prevTexWrites = texWrites;
    arrCol.needsUpdate = true;
    bridge.beginFrame();
    sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
    expect(texWrites).toBeGreaterThan(prevTexWrites);

    // Pool resize swap on userData._arrCol without bumping sharedLod2Mat.version must rebind cleanly!
    const prevMatEnsures = matEnsures;
    const grownArrCol = makeArrayTex(4, 20, 180, 195);
    arrCol.dispose();
    sharedLod2Mat.userData._arrCol = grownArrCol;
    bridge.beginFrame();
    sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
    expect(matEnsures).toBeGreaterThan(prevMatEnsures);
  });

  it('v6 Blocker #2: v26 compact TSL templates shrink 58 shaders below 3 MiB (-96%+) and pre-build AST templates cover time/ScreenNode, customProgramCacheKey, and multi-instance pure Fn without false tainting', () => {
    expect(RK.TSL_TEMPLATE_DISK_CACHE_VERSION).toBe(28);
    let persistedPayload: string | null = null;
    const store: RK.WgslTemplateStore = {
      load: () => persistedPayload,
      save: (payload: string) => {
        persistedPayload = payload;
      },
    };

    const makePurePropMaster = (doubleSide: boolean, variantIdx: number) => {
      // Fresh arrow Fn instance on every call with identical fn.toString() (mirrors createPropMaster & multi-bundle mx_noise_float)
      const evalSurfaceTint = Fn(() => {
        const n = mx_noise_float(positionWorld.xz.mul(0.5));
        return vec3(n, n.mul(0.8), float(0.4));
      });
      const mat = new MeshStandardNodeMaterial({
        roughness: 0.4,
        metalness: 0.1,
        side: doubleSide ? THREE.DoubleSide : THREE.FrontSide,
      });
      const uScale = uniform(0.5 + variantIdx * 0.01).setGroup(frameGroup);
      mat.colorNode = evalSurfaceTint()
        .mul(uScale)
        .add(sin(time.add(deltaTime)).mul(0.01))
        .add(float(frameId).mul(0.0001))
        .add(cameraNear.mul(0.0001))
        .add(screenSize.x.mul(0.00001))
        .add(modelNormalMatrix[0].x.mul(0.0001))
        .add(float(variantIdx * 0.0125)) as never;
      if (variantIdx % 2 === 0) {
        // Prototype copy (mirrors batch.js: c.customProgramCacheKey = m.customProgramCacheKey)
        mat.customProgramCacheKey = THREE.Material.prototype.customProgramCacheKey;
      } else {
        // Custom override (mirrors procVehicleSkin.ts: () => 'VehiclePartsMaster_v2')
        const tag = `MasterTag_${variantIdx}`;
        mat.customProgramCacheKey = () => tag;
      }
      return mat;
    };

    const builder1 = new ForgeaxWGSLNodeBuilder(store);
    const results1: ReturnType<ForgeaxWGSLNodeBuilder['compileMaterial']>[] = [];
    for (let i = 0; i < 58; i++) {
      const m = makePurePropMaster(i % 2 === 1, i);
      results1.push(builder1.compileMaterial(m as unknown as Record<string, unknown>));
      // Compile a 2nd distinct instance of the exact same variant to exercise duplicate-Fn purity verification!
      if (i < 6) {
        const dup = makePurePropMaster(i % 2 === 1, i);
        const dupRes = builder1.compileMaterial(dup as unknown as Record<string, unknown>);
        expect(dupRes.kernelPlan?.semanticKey).toBe(results1[i]?.kernelPlan?.semanticKey);
      }
    }
    expect(builder1.flushCache()).toBe(true);
    expect(persistedPayload).not.toBeNull();
    const byteLength = Buffer.byteLength(persistedPayload ?? '', 'utf8');
    // 58 persisted templates must be well under 3 MiB (~0.8-1.2 MiB vs 28 MiB in v25)!
    expect(byteLength).toBeLessThan(3 * 1024 * 1024);

    const parsed = JSON.parse(persistedPayload ?? '{}') as {
      v: number;
      entries: Record<string, Record<string, unknown>>;
    };
    expect(parsed.v).toBe(28);
    const keys = Object.keys(parsed.entries);
    expect(keys.length).toBe(58);
    expect(keys.every((k) => k.startsWith('tsl-ast-v28:'))).toBe(true);
    // Redundant host-concatenated WGSL fields are stripped on disk
    for (const entry of Object.values(parsed.entries)) {
      expect(entry.surfaceWgsl).toBeUndefined();
      expect(entry.skinnedSurfaceWgsl).toBeUndefined();
      expect(entry.gbufferWgsl).toBeUndefined();
      expect(entry.wgsl).toBeUndefined();
      expect(entry.compact).toBeDefined();
    }

    // Warm boot on 2nd builder: all 58 variants hit pre-build AST templates with 0 WGSLNodeBuilder.build() calls!
    const builder2 = new ForgeaxWGSLNodeBuilder(store);
    for (let i = 0; i < 58; i++) {
      const m = makePurePropMaster(i % 2 === 1, i);
      const r2 = builder2.compileMaterial(m as unknown as Record<string, unknown>);
      expect(r2.kernelPlan?.shaderKey).toBe(results1[i]?.kernelPlan?.shaderKey);
      expect(r2.kernelPlan?.surfaceWgsl).toBe(results1[i]?.kernelPlan?.surfaceWgsl);
      expect(r2.kernelPlan?.skinnedSurfaceWgsl).toBe(results1[i]?.kernelPlan?.skinnedSurfaceWgsl);
    }
    expect(builder2.wgslBuildCount).toBe(0);

    // Impure lexical closure Fn (capturing different JS numbers with identical fn.toString()) MUST still be detected & tainted!
    const makeImpureClosureMat = (capturedConstant: number) => {
      const impureFn = Fn(() => vec3(capturedConstant, 0.25, 0.5));
      const m = new MeshBasicNodeMaterial();
      m.colorNode = vec4(impureFn(), 1.0) as never;
      return m;
    };
    const imA = builder2.compileMaterial(
      makeImpureClosureMat(0.15) as unknown as Record<string, unknown>,
    );
    const imB = builder2.compileMaterial(
      makeImpureClosureMat(0.85) as unknown as Record<string, unknown>,
    );
    expect(imA.kernelPlan?.shaderKey).not.toBe(imB.kernelPlan?.shaderKey);
  });

  it('v7 Gap #1/#2: kit-pro mx_noise_float overloadingFn hits tsl-ast-v27 zero-build, expandPersistedWgslBundle memoizes, and static/dynamic material refresh deduplicates per (mat, epoch)', () => {
    let persisted: string | null = null;
    const store: RK.WgslTemplateStore = {
      load: () => persisted,
      save: (payload) => {
        persisted = payload;
      },
    };

    const makeKitProReliefMat = (hex: number, rough: number, nFreq: number) => {
      const p = positionGeometry;
      const p0 = materialReference('userData._kpP0', 'vec4');
      const base = materialReference('color', 'color');
      const n = mx_noise_float(p.mul(p0.y));
      const dx = positionView.dFdx();
      const dy = positionView.dFdy();
      const tx = dy.cross(normalView);
      const ty = normalView.cross(dx);
      const det = dx.dot(tx);
      const grad = tx.mul(n.dFdx()).add(ty.mul(n.dFdy()));
      const m = new MeshStandardNodeMaterial({
        color: hex,
        roughness: rough,
        side: THREE.DoubleSide,
      });
      m.userData._kpP0 = new THREE.Vector4(rough, nFreq, 950, 0.1);
      m.colorNode = base.mul(n.mul(p0.w).add(1)) as never;
      m.roughnessNode = p0.x as never;
      m.normalNode = normalView
        .sub(grad.mul(det.sign()).div(max(abs(det), 1e-10)))
        .normalize() as never;
      return m;
    };

    const b1 = new ForgeaxWGSLNodeBuilder(store);
    const coldRes = b1.compileMaterial(
      makeKitProReliefMat(0x335577, 0.28, 42) as unknown as Record<string, unknown>,
    );
    expect(coldRes.kernelPlan?.surfaceWgsl).toContain('forgeax_safe_norm3');
    expect(b1.flushCache()).toBe(true);
    const parsed = JSON.parse(persisted ?? '{}') as {
      v: number;
      entries: Record<string, RK.PersistedWgslSurfaceBundle>;
    };
    expect(parsed.v).toBe(28);
    const keys = Object.keys(parsed.entries);
    expect(keys.length).toBe(1);
    expect(keys[0]?.startsWith('tsl-ast-v28:MeshStandardNodeMaterial:')).toBe(true);

    // expandPersistedWgslBundle WeakMap memoization returns exact object identity on 2nd+ call
    const rawEntry = parsed.entries[keys[0] ?? ''];
    expect(rawEntry).toBeDefined();
    if (rawEntry) {
      const expA = RK.expandPersistedWgslBundle(rawEntry);
      const expB = RK.expandPersistedWgslBundle(rawEntry);
      expect(expA).toBe(expB);
      expect(RK.expandPersistedWgslBundle(expA)).toBe(expA);
    }

    // Warm builder instantiates kit-pro overloadingFn material with 0 WGSLNodeBuilder.build() calls
    const b2 = new ForgeaxWGSLNodeBuilder(store);
    const warmRes = b2.compileMaterial(
      makeKitProReliefMat(0xaa7744, 0.65, 180) as unknown as Record<string, unknown>,
    );
    expect(b2.wgslBuildCount).toBe(0);
    expect(warmRes.kernelPlan?.shaderKey).toBe(coldRes.kernelPlan?.shaderKey);

    // Verify 40 static subtrees + 20 dynamic meshes deduplicate packExtraUniforms & updateMaterialExtraParams per (mat, epoch)
    let nextObjId = 1;
    let nextMeshId = 1;
    let nextMatId = 1;
    let nextTexId = 1;
    let extraParamUploads = 0;
    const mockSource = new RK.KernelSceneSource('test-v7-static-dedup', {
      assetApi: {} as RK.KernelAssetApi,
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      getSceneRevision: () => 1,
      bumpShadowCastersRevision: () => {},
      commitPartitionedDelta: (write) => {
        write(new RK.SceneDeltaWriter());
        return { ok: true as const, value: true };
      },
      resolveObjectBinding: () => undefined,
      collectFallbackDrawForObject: () => undefined,
      ensureMesh: () => ({ ok: true as const, value: nextMeshId++ as RK.MeshId }),
      ensureTexture: () => ({ ok: true as const, value: nextTexId++ as RK.TextureId }),
      ensureSampler: () => ({ ok: true as const, value: 1 as RK.SamplerId }),
      ensureMaterial: () => ({ ok: true as const, value: nextMatId++ as RK.MaterialId }),
      ensureMaterialWithParams: () => ({ ok: true as const, value: nextMatId++ as RK.MaterialId }),
      updateMaterialExtraParams: () => {
        extraParamUploads += 1;
        return true;
      },
      registerCustomShader: () => ({ ok: true as const, value: 1 as RK.ShaderProgramId }),
      setSkinPalette: () => 0,
      removeMesh: () => {},
      updateMeshVertices: () => ({ ok: true as const, value: true }),
      updateMeshIndices: () => ({ ok: true as const, value: true }),
      updateMeshSubmeshes: () => ({ ok: true as const, value: true }),
      removeMaterial: () => {},
      removeTexture: () => {},
      removeSampler: () => {},
      unregisterSceneSource: () => {},
    });
    const tslBuilder = new ForgeaxWGSLNodeBuilder();
    const bridge = new ThinThreeAssetBridge(mockSource, { tslBuilder });
    const sceneSync = new ThinThreeSceneSync(mockSource, bridge);
    const scene = new THREE.Scene();

    const sharedStaticMat = makeKitProReliefMat(0x446688, 0.35, 64);
    const uGain = uniform(1.0);
    sharedStaticMat.emissiveNode = vec3(0.05, 0.1, 0.12).mul(uGain) as never;
    setStatic(sharedStaticMat, true);

    for (let sIdx = 0; sIdx < 40; sIdx++) {
      const grp = new THREE.Group();
      for (let mIdx = 0; mIdx < 2; mIdx++) {
        const g = new THREE.BoxGeometry(0.5, 0.5, 0.5);
        g.setAttribute('aLod2', new THREE.Float32BufferAttribute(new Float32Array(24 * 4), 4));
        const mesh = new THREE.Mesh(g, sharedStaticMat);
        mesh.position.set((sIdx % 10) - 5, mIdx, -Math.floor(sIdx / 10));
        grp.add(mesh);
      }
      setStatic(grp, true);
      scene.add(grp);
    }

    const sharedDynGeo = new THREE.BoxGeometry(0.5, 0.5, 0.5);
    for (let dIdx = 0; dIdx < 20; dIdx++) {
      const dynMesh = new THREE.Mesh(sharedDynGeo, sharedStaticMat);
      dynMesh.position.set((dIdx % 5) - 2, -2, -Math.floor(dIdx / 5));
      scene.add(dynMesh);
    }
    scene.updateMatrixWorld(true);

    // Warm up capture + fast-track cache
    for (let w = 0; w < 2; w++) {
      bridge.beginFrame();
      sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
    }
    extraParamUploads = 0;

    // 10 steady frames with unchanged uniform float32 bits -> 0 updateMaterialExtraParams uploads!
    for (let fIdx = 0; fIdx < 10; fIdx++) {
      bridge.beginFrame();
      const res = sceneSync
        .syncScene(scene, { shadowMapEnabled: false, updateMatrices: false })
        .unwrap();
      expect(res.stats.skippedStaticSubtrees).toBe(40);
    }
    expect(extraParamUploads).toBe(0);

    // Mutating uGain.value on 1 frame uploads once per unique runtime variant (1 shared variant = 1 upload!), then returns to 0!
    uGain.value = 2.5;
    bridge.beginFrame();
    sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
    expect(extraParamUploads).toBe(1);
    extraParamUploads = 0;
    bridge.beginFrame();
    sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
    expect(extraParamUploads).toBe(0);
  });

  it('v8 Gate #9: lazy :gbuf:/:sh: custom shader registration, shared-attribute mesh dedup, multi-material group subIdx, off-frustum SkinnedMesh skip, and dense stateById steady sync', () => {
    let nextObjId = 1;
    let nextMeshId = 1;
    let nextMatId = 1;
    let nextTexId = 1;
    let ensureMeshCalls = 0;
    const removedMeshKeys: string[] = [];
    const registeredShaderKeys: string[] = [];
    const upsertedRows: RK.UpsertObjectInput[] = [];
    const removedObjIds: number[] = [];
    let uploadedSkinJointFloats = 0;

    const mockSource = new RK.KernelSceneSource('test-v8-gate9', {
      assetApi: {} as RK.KernelAssetApi,
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      getSceneRevision: () => 1,
      bumpShadowCastersRevision: () => {},
      commitPartitionedDelta: (write) => {
        const writer = new RK.SceneDeltaWriter();
        const origUpsert = writer.upsertObjects.bind(writer);
        writer.upsertObjects = (rows) => {
          upsertedRows.push(...rows);
          origUpsert(rows);
        };
        const origRemove = writer.removeObjects.bind(writer);
        writer.removeObjects = (ids) => {
          for (const id of ids) removedObjIds.push(Number(id));
          origRemove(ids);
        };
        const origSkin = writer.setSkinJoints.bind(writer);
        writer.setSkinJoints = (slotOffset, jointMatrices, jointCount) => {
          uploadedSkinJointFloats += jointCount ?? jointMatrices.length / 16;
          origSkin(slotOffset, jointMatrices, jointCount);
        };
        write(writer);
        return { ok: true as const, value: true };
      },
      resolveObjectBinding: () => undefined,
      collectFallbackDrawForObject: () => undefined,
      ensureMesh: () => {
        ensureMeshCalls += 1;
        return { ok: true as const, value: nextMeshId++ as RK.MeshId };
      },
      ensureTexture: () => ({ ok: true as const, value: nextTexId++ as RK.TextureId }),
      ensureSampler: () => ({ ok: true as const, value: 1 as RK.SamplerId }),
      ensureMaterial: () => ({ ok: true as const, value: nextMatId++ as RK.MaterialId }),
      ensureMaterialWithParams: () => ({ ok: true as const, value: nextMatId++ as RK.MaterialId }),
      updateMaterialExtraParams: () => true,
      registerCustomShader: (key) => {
        registeredShaderKeys.push(key);
        return { ok: true as const, value: registeredShaderKeys.length as RK.ShaderProgramId };
      },
      setSkinPalette: () => 0,
      removeMesh: (id) => {
        removedMeshKeys.push(String(id));
      },
      updateMeshVertices: () => ({ ok: true as const, value: true }),
      updateMeshIndices: () => ({ ok: true as const, value: true }),
      updateMeshSubmeshes: () => ({ ok: true as const, value: true }),
      removeMaterial: () => {},
      removeTexture: () => {},
      removeSampler: () => {},
      unregisterSceneSource: () => {},
    });

    const bridge = new ThinThreeAssetBridge(mockSource, {
      tslBuilder: new ForgeaxWGSLNodeBuilder(),
    });
    const sceneSync = new ThinThreeSceneSync(mockSource, bridge);
    const scene = new THREE.Scene();

    // 1) Opaque TSL material without positionNode/alphaTestNode -> 0 :gbuf: & 0 :sh: custom shaders on 1-Pass Forward
    const opaqueTslMatA = new MeshStandardNodeMaterial({ color: 0x88aacc });
    opaqueTslMatA.colorNode = vec3(0.4, 0.6, 0.8) as never;
    const opaqueTslMatB = new MeshStandardNodeMaterial({ color: 0xcc8844 });
    opaqueTslMatB.emissiveNode = vec3(0.2, 0.1, 0.05) as never;

    // 2) Shared BufferAttributes across 2 BufferGeometry instances -> 1 GPU meshId + ref-counted disposal
    const baseGeo = new THREE.BoxGeometry(1, 1, 1);
    baseGeo.clearGroups();
    const sharedCloneGeo = new THREE.BufferGeometry();
    for (const [attrName, attr] of Object.entries(baseGeo.attributes)) {
      sharedCloneGeo.setAttribute(attrName, attr);
    }
    sharedCloneGeo.setIndex(baseGeo.getIndex());
    const sharedMeshA = new THREE.Mesh(baseGeo, opaqueTslMatA);
    const sharedMeshB = new THREE.Mesh(sharedCloneGeo, opaqueTslMatB);
    scene.add(sharedMeshA, sharedMeshB);

    // 3) Multi-material Mesh with 2 groups -> emits submeshIndex [1, 2] (never submeshIndex 0 full-mesh overdraw)
    const groupedGeo = new THREE.BoxGeometry(1, 1, 1);
    groupedGeo.clearGroups();
    groupedGeo.addGroup(0, 18, 0);
    groupedGeo.addGroup(18, 18, 1);
    const groupedMesh = new THREE.Mesh(groupedGeo, [opaqueTslMatA, opaqueTslMatB]);
    groupedMesh.position.set(2, 0, -3);
    scene.add(groupedMesh);

    // 4) Zero-count InstancedMesh -> skips ensureRuntimeMaterial and emits 0 rows
    const zeroCountMat = new MeshStandardNodeMaterial({ color: 0xff00ff });
    zeroCountMat.colorNode = vec3(1, 0, 1) as never;
    const zeroInst = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), zeroCountMat, 8);
    zeroInst.count = 0;
    scene.add(zeroInst);

    // 5) Off-frustum vs in-frustum SkinnedMesh with cameraViewProj & shadowMapAutoUpdate=false
    const makeSkinned = (zPos: number) => {
      const sg = new THREE.BoxGeometry(1, 2, 1);
      const vc = sg.getAttribute('position').count;
      sg.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(vc * 4), 4));
      sg.setAttribute(
        'skinWeight',
        new THREE.Float32BufferAttribute(new Float32Array(vc * 4).fill(0.25), 4),
      );
      const rootBone = new THREE.Bone();
      const childBone = new THREE.Bone();
      childBone.position.y = 1;
      rootBone.add(childBone);
      const sk = new THREE.Skeleton([rootBone, childBone]);
      const sm = new THREE.SkinnedMesh(sg, new THREE.MeshStandardMaterial({ color: 0xdddddd }));
      sm.add(rootBone);
      sm.bind(sk);
      sm.position.set(0, 0, zPos);
      return sm;
    };
    const inFrustumSkinned = makeSkinned(-5);
    const offFrustumSkinned = makeSkinned(80); // behind camera looking down -Z
    scene.add(inFrustumSkinned, offFrustumSkinned);

    const cam = new THREE.PerspectiveCamera(60, 1, 0.5, 100);
    cam.position.set(0, 0, 0);
    cam.lookAt(0, 0, -10);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    const viewProj = new THREE.Matrix4().multiplyMatrices(
      cam.projectionMatrix,
      cam.matrixWorldInverse,
    );
    scene.updateMatrixWorld(true);

    bridge.beginFrame();
    const firstSync = sceneSync
      .syncScene(scene, {
        shadowMapEnabled: true,
        shadowMapAutoUpdate: false,
        shadowMapNeedsUpdate: false,
        cameraViewProj: viewProj.elements,
        updateMatrices: false,
      })
      .unwrap();

    // Verify 0 :gbuf: and 0 :sh: custom shaders on Mobile 1-Pass Forward
    expect(registeredShaderKeys.filter((k) => k.includes(':gbuf:'))).toHaveLength(0);
    expect(registeredShaderKeys.filter((k) => k.includes(':sh:'))).toHaveLength(0);
    // Zero-count InstancedMesh did NOT compile zeroCountMat
    expect(registeredShaderKeys.filter((k) => k.includes(':surf:'))).toHaveLength(2);

    // Verify sharedMeshA and sharedMeshB share the exact same GPU meshId
    expect(upsertedRows).toHaveLength(6); // 2 shared + 2 grouped + 2 skinned (0 from zeroInst)
    const sharedRows = upsertedRows.slice(0, 2);
    expect(sharedRows[0]?.submeshStart).toBe(0);
    expect(sharedRows[1]?.submeshStart).toBe(0);
    expect(sharedRows[0]?.meshId).toBe(sharedRows[1]?.meshId);
    expect(ensureMeshCalls).toBe(4);

    // Verify groupedMesh emitted exactly 2 rows with submeshStart 1 and 2 (no submeshStart 0 overdraw!)
    const groupedRows = upsertedRows.slice(2, 4);
    expect(groupedRows.map((r) => r.submeshStart)).toEqual([1, 2]);
    expect(groupedRows[0]?.meshId).toBe(groupedRows[1]?.meshId);

    // Frame 1 uploads initial bind pose for both SkinnedMeshes (2 * 2 bones * 16 floats = 64 floats)
    expect(firstSync.skinnedObjectCount).toBe(2);
    expect(uploadedSkinJointFloats).toBe(4);

    // Steady frame -> 0 upserts across dense stateById, and off-frustum SkinnedMesh skips joint upload (32 floats)
    upsertedRows.length = 0;
    uploadedSkinJointFloats = 0;
    bridge.beginFrame();
    sceneSync
      .syncScene(scene, {
        shadowMapEnabled: true,
        shadowMapAutoUpdate: false,
        shadowMapNeedsUpdate: false,
        cameraViewProj: viewProj.elements,
        updateMatrices: false,
      })
      .unwrap();
    expect(upsertedRows).toHaveLength(0);
    expect(uploadedSkinJointFloats).toBe(2);

    // Disposing first shared geometry keeps GPU mesh alive; disposing second releases it cleanly
    scene.remove(sharedMeshA);
    baseGeo.dispose();
    bridge.beginFrame();
    sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
    expect(removedObjIds).toHaveLength(1);
    expect(removedMeshKeys).toHaveLength(0);

    scene.remove(sharedMeshB);
    sharedCloneGeo.dispose();
    bridge.beginFrame();
    sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
    expect(removedMeshKeys).toHaveLength(1);

    // Activating GBuffer later lazily registers :gbuf: custom shaders and invalidates cached opaque TSL materials
    upsertedRows.length = 0;
    bridge.setGBufferActive(true);
    bridge.beginFrame();
    sceneSync.syncScene(scene, { shadowMapEnabled: false, updateMatrices: false }).unwrap();
    expect(registeredShaderKeys.filter((k) => k.includes(':gbuf:'))).toHaveLength(2);
    expect(upsertedRows).toHaveLength(2);
  });

  it('v9 OPPO Gate #9: fuses single-pass transform propagation across moving parents above setStatic(), post-order/hidden Bones, custom updateMatrix/manual matrices, light targets, and strict static audit without calling scene.updateMatrixWorld()', () => {
    let nextMeshId = 1;
    let nextMatId = 1;
    let nextTexId = 1;
    let nextObjId = 1;
    let extraParamUpdates = 0;
    const meshRecords = new Map<string, unknown>();
    const matRecords = new Map<string, { materialId: number; queue: number }>();
    const lastSkinJoints = new Float32Array(64);
    const staticTransforms = new Map<number, Float32Array>();

    const mockTarget = {
      supportsScene4Bgl: true,
      sceneRevision: 0,
      fallbackDraws: [] as unknown[],
      allocateObjectId: () => nextObjId++ as RK.RenderObjectId,
      releaseObjectId: () => {},
      ensureMesh: (inp: {
        key: string;
        submeshes?: readonly unknown[];
        boundsMin?: [number, number, number];
        boundsMax?: [number, number, number];
      }) => {
        const rec = {
          meshId: nextMeshId++ as RK.MeshId,
          vertexCount: 24,
          indexCount: 36,
          submeshes: inp.submeshes ?? [{ firstIndex: 0, indexCount: 36, baseVertex: 0 }],
          boundsMin: inp.boundsMin ?? ([-0.5, -0.5, -0.5] as const),
          boundsMax: inp.boundsMax ?? ([0.5, 0.5, 0.5] as const),
        };
        meshRecords.set(inp.key, rec);
        return RK.ok(rec.meshId);
      },
      getMeshRecord: (k: string) => meshRecords.get(k),
      ensureMaterial: (inp: { key: string; transparent?: boolean }) => {
        const id = nextMatId++ as RK.MaterialId;
        matRecords.set(inp.key, { materialId: id, queue: inp.transparent ? 3000 : 2000 });
        return RK.ok(id);
      },
      getMaterialRecord: (k: string) => matRecords.get(k),
      updateMaterialExtraParams: () => {
        extraParamUpdates += 1;
        return true;
      },
      ensureTexture: () => RK.ok(nextTexId++ as RK.TextureId),
      updateTexture: () => RK.ok(nextTexId++ as RK.TextureId),
      ensureSampler: () => RK.ok(1),
      getSamplerId: () => 1,
      registerCustomShader: () => RK.ok(undefined),
      removeMesh: () => {},
      removeMaterial: () => {},
      removeTexture: () => {},
      commitSceneDelta: (
        cb: (w: {
          upsertObjects: (r: readonly unknown[]) => void;
          removeObjects: (r: readonly number[]) => void;
          setTransforms: (ids: Uint32Array, mats: Float32Array, count: number) => void;
          setTransformSlab: () => void;
          setInstanceParams: () => void;
          setInstances: () => void;
          setSkinJoints: (off: number, data: Float32Array, count: number) => void;
        }) => void,
      ) => {
        mockTarget.sceneRevision += 1;
        cb({
          upsertObjects: () => {},
          removeObjects: () => {},
          setTransforms: (ids, mats, count) => {
            for (let i = 0; i < count; i++) {
              const id = ids[i] as number;
              staticTransforms.set(id, new Float32Array(mats.subarray(i * 16, i * 16 + 16)));
            }
          },
          setTransformSlab: () => {},
          setInstanceParams: () => {},
          setInstances: () => {},
          setSkinJoints: (_off, data, count) => {
            lastSkinJoints.set(data.subarray(0, Math.min(lastSkinJoints.length, count * 16)));
          },
        });
        return RK.ok(true);
      },
      dispose: () => {},
    };

    const tslBuilder = new ForgeaxWGSLNodeBuilder();
    const bridge = new ThinThreeAssetBridge(
      mockTarget as unknown as RK.KernelStandardSceneRenderer,
      { tslBuilder },
    );
    const sink = new ThinThreeSceneSync(mockTarget as unknown as RK.KernelSceneSource, bridge);

    const scene = new THREE.Scene();

    // (a) Dynamic parent above a setStatic() subtree + shared UniformNode Tier-2 static material
    const uShared = uniform(1.0);
    const tex = new THREE.DataTexture(new Uint8Array([200, 150, 100, 255]), 1, 1);
    tex.needsUpdate = true;
    const tier2Mat = new MeshStandardNodeMaterial({ map: tex, roughness: 0.5 });
    tier2Mat.colorNode = texture(tex).rgb.mul(uShared);

    const dynParent = new THREE.Group();
    dynParent.position.set(10, 0, 0);
    const staticGroup = new THREE.Group();
    staticGroup.position.set(2, 3, 0);
    const staticChildMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), tier2Mat);
    staticChildMesh.geometry.clearGroups();
    staticChildMesh.position.set(0, 0, 5);
    staticGroup.add(staticChildMesh);
    dynParent.add(staticGroup);
    scene.add(dynParent);
    setStatic(staticGroup);
    const staticChildUpdateSpy = vi.spyOn(staticChildMesh, 'updateMatrixWorld');

    // (b) SkinnedMesh added BEFORE its post-order sibling Bone hierarchy + hidden Bone container
    const skinGeo = new THREE.BoxGeometry(1, 1, 1);
    skinGeo.clearGroups();
    const vc = skinGeo.getAttribute('position').count;
    skinGeo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(vc * 4), 4));
    const sw = new Float32Array(vc * 4);
    for (let i = 0; i < vc; i++) sw[i * 4] = 1;
    skinGeo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
    const skinnedMesh = new THREE.SkinnedMesh(skinGeo, tier2Mat);
    scene.add(skinnedMesh);

    const hiddenBoneHolder = new THREE.Group();
    hiddenBoneHolder.visible = false;
    hiddenBoneHolder.position.set(0, 1, 0);
    const rootBone = new THREE.Bone();
    rootBone.position.set(0, 2, 0);
    const tipBone = new THREE.Bone();
    tipBone.position.set(0, 3, 0);
    rootBone.add(tipBone);
    hiddenBoneHolder.add(rootBone);
    scene.add(hiddenBoneHolder);

    // Bind skeleton at identity initial pose, then animate bones WITHOUT calling updateMatrixWorld!
    hiddenBoneHolder.updateMatrixWorld(true);
    skinnedMesh.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton([rootBone, tipBone]);
    skinnedMesh.bind(skeleton);
    rootBone.position.set(4, 2, 0);
    tipBone.position.set(0, 5, -1);

    // (c) Custom updateMatrix override + manual matrixAutoUpdate=false with matrixWorldNeedsUpdate=true
    class OffsetMatrixMesh extends THREE.Mesh {
      updateCalls = 0;
      override updateMatrix(): void {
        this.updateCalls += 1;
        this.matrix.makeTranslation(this.position.x + 50, this.position.y, this.position.z);
        this.matrixWorldNeedsUpdate = true;
      }
    }
    const customGeo = new THREE.BoxGeometry(1, 1, 1);
    customGeo.clearGroups();
    const customMesh = new OffsetMatrixMesh(customGeo, tier2Mat);
    customMesh.position.set(3, 4, 5);
    scene.add(customMesh);

    const manualMesh = new THREE.Mesh(customGeo, tier2Mat);
    manualMesh.matrixAutoUpdate = false;
    manualMesh.matrix.makeTranslation(-7, 8, -9);
    manualMesh.matrixWorldNeedsUpdate = true;
    scene.add(manualMesh);

    // (d) DirectionalLight & SpotLight targets moved WITHOUT manual updateMatrixWorld()
    const dirLight = new THREE.DirectionalLight(0xffffff, 2.0);
    dirLight.position.set(0, 10, 0);
    dirLight.target.position.set(10, 0, 0); // detached target (not added to scene)
    scene.add(dirLight);

    const spotTargetRig = new THREE.Group();
    spotTargetRig.position.set(0, 0, -20);
    const spotLight = new THREE.SpotLight(0xffffff, 3.0, 50, Math.PI / 4);
    spotLight.position.set(0, 0, 0);
    spotLight.target.position.set(0, 0, -5);
    spotTargetRig.add(spotLight.target);
    scene.add(spotLight, spotTargetRig);

    setStaticAuditMode('strict');
    try {
      // Frame 1: initial fused sync — scene.updateMatrixWorld() MUST NOT be called!
      const f1 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
      expect(staticChildUpdateSpy).toHaveBeenCalledTimes(1);
      staticChildUpdateSpy.mockClear();
      expect(staticChildMesh.matrixWorld.elements[12]).toBeCloseTo(12, 5);
      expect(staticChildMesh.matrixWorld.elements[13]).toBeCloseTo(3, 5);
      expect(staticChildMesh.matrixWorld.elements[14]).toBeCloseTo(5, 5);
      expect(customMesh.updateCalls).toBe(1);
      expect(customMesh.matrixWorld.elements[12]).toBeCloseTo(53, 5);
      expect(manualMesh.matrixWorld.elements[12]).toBeCloseTo(-7, 5);
      expect(manualMesh.matrixWorld.elements[13]).toBeCloseTo(8, 5);

      // Post-order + hidden-container bones updated in 1 frame: rootBone world X moved 0 -> +4, tipBone world Y moved 1+2+3=6 -> 1+2+5=8!
      expect(lastSkinJoints[12]).toBeCloseTo(4, 5);
      expect(lastSkinJoints[16 + 12]).toBeCloseTo(4, 5);
      expect(lastSkinJoints[16 + 13]).toBeCloseTo(2, 5);
      expect(lastSkinJoints[16 + 14]).toBeCloseTo(-1, 5);

      // Light directions reflect un-updated targets immediately in 1 frame
      const d1 = f1.lights.find((l) => l.kind === 'directional');
      const s1 = f1.lights.find((l) => l.kind === 'spot');
      expect(d1?.direction?.[0]).toBeCloseTo(Math.SQRT1_2, 4);
      expect(d1?.direction?.[1]).toBeCloseTo(-Math.SQRT1_2, 4);
      expect(s1?.direction?.[2]).toBeCloseTo(-1, 4);

      // Frame 2: steady frame -> 0 extraParamUpdates, 1 skippedStaticSubtree, 0 customMesh.updateCalls
      extraParamUpdates = 0;
      const f2 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
      expect(staticChildUpdateSpy).not.toHaveBeenCalled();
      expect(f2.stats.skippedStaticSubtrees).toBe(1);
      expect(f2.stats.upserts).toBe(0);
      expect(f2.stats.dirtyTransforms).toBe(0);
      expect(extraParamUpdates).toBe(0);
      expect(customMesh.updateCalls).toBe(1);

      // Frame 3: move dynamic parent ABOVE setStatic(staticGroup), mutate manualMesh.matrix, move light targets, and mutate uShared
      dynParent.position.set(30, 0, 0);
      manualMesh.matrix.makeTranslation(15, -4, 2);
      dirLight.target.position.set(0, 0, 10);
      spotTargetRig.position.set(25, 0, 0);
      spotLight.target.position.set(0, 0, 0);
      uShared.value = 2.5;

      const f3 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
      expect(staticChildUpdateSpy).toHaveBeenCalledTimes(1);
      expect(staticChildMesh.matrixWorld.elements[12]).toBeCloseTo(32, 5);
      expect(manualMesh.matrixWorld.elements[12]).toBeCloseTo(15, 5);
      expect(manualMesh.matrixWorld.elements[13]).toBeCloseTo(-4, 5);
      expect(extraParamUpdates).toBeGreaterThanOrEqual(1);
      const d3 = f3.lights.find((l) => l.kind === 'directional');
      const s3 = f3.lights.find((l) => l.kind === 'spot');
      expect(d3?.direction?.[0]).toBeCloseTo(0, 4);
      expect(d3?.direction?.[2]).toBeCloseTo(Math.SQRT1_2, 4);
      expect(s3?.direction?.[0]).toBeCloseTo(1, 4);

      // Frame 4: steady again after recapture -> skippedStaticSubtrees === 1 and 0 extraParamUpdates
      extraParamUpdates = 0;
      const f4 = sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
      expect(f4.stats.skippedStaticSubtrees).toBe(1);
      expect(extraParamUpdates).toBe(0);

      // (e) Strict static audit catches illegal static child transform mutation AND illegal static root self-mutation even without scene.updateMatrixWorld()!
      staticChildMesh.position.x = 99;
      expect(() =>
        sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap(),
      ).toThrow(/mutated transform/);
      staticChildMesh.position.x = 0;
      markStaticDirty(staticGroup);
      sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();

      staticGroup.position.y = 77;
      expect(() =>
        sink.syncScene(scene, { shadowMapEnabled: true, updateMatrices: true }).unwrap(),
      ).toThrow(/mutated transform/);
    } finally {
      setStaticAuditMode('off');
      configureStaticAuditTestHooks();
    }
  });

  it('v10 Dual-Phone 9/9 Closure: emits 0-discard v28 Early-Z/TBDR HSR WGSL with standardPbrOnly + skipStdSamples, honors _mwLocked custom scene.updateMatrixWorld, and fast-reuses NodeMaterial/MeshPhysicalMaterial + !fuseMatrices skeletons', () => {
    expect(RK.TSL_TEMPLATE_DISK_CACHE_VERSION).toBe(28);

    // (a) Live + v28 persisted compact recipe for opaque non-masked MeshStandardNodeMaterial
    let savedJson = '';
    const store: RK.WgslTemplateStore = {
      load: () => savedJson || undefined,
      save: (payload) => {
        savedJson = payload;
      },
    };
    const writerBuilder = new ForgeaxWGSLNodeBuilder(store);
    const albedoTex = new THREE.DataTexture(new Uint8Array([180, 140, 100, 255]), 1, 1);
    const nrmTex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    albedoTex.needsUpdate = true;
    nrmTex.needsUpdate = true;

    const makeOpaqueKitProMat = () => {
      const m = new MeshStandardNodeMaterial({ transparent: false, alphaTest: 0 });
      m.colorNode = texture(albedoTex).rgb.mul(float(0.95));
      m.roughnessNode = float(0.42);
      m.metalnessNode = float(0.15);
      m.normalNode = texture(nrmTex).xyz.mul(2.0).sub(1.0).normalize();
      return m;
    };

    const liveRes = writerBuilder.compileMaterial(makeOpaqueKitProMat());
    writerBuilder.flushCache();
    expect(savedJson.length).toBeGreaterThan(32);

    const readerBuilder = new ForgeaxWGSLNodeBuilder(store);
    const cachedRes = readerBuilder.compileMaterial(makeOpaqueKitProMat());
    expect(readerBuilder.wgslBuildCount).toBe(0);

    for (const compiled of [liveRes, cachedRes]) {
      const surf = compiled.kernelPlan?.surfaceWgsl ?? '';
      const skinSurf = compiled.kernelPlan?.skinnedSurfaceWgsl ?? '';
      expect(surf.length).toBeGreaterThan(200);
      expect(surf).not.toContain('discard;');
      expect(skinSurf).not.toContain('discard;');
      expect(surf).not.toContain('apply_transparent_aerial');
      expect(surf).not.toContain('clearcoat');
      expect(surf).not.toContain('sample_material_tex_biased(t_albedo');
      expect(surf).not.toContain('sample_material_tex_biased(t_metallic_roughness');
      expect(surf).not.toContain('sample_material_tex_biased(t_normal');
      expect(surf).not.toContain('dpdx(mat_uv)');
    }

    // (b) Masked, alphaHash, transparent, and MeshPhysicalNodeMaterial preserve discard / aerial / clearcoat
    const maskedAlphaTestMat = makeOpaqueKitProMat();
    maskedAlphaTestMat.alphaTest = 0.5;
    expect(writerBuilder.compileMaterial(maskedAlphaTestMat).kernelPlan?.surfaceWgsl).toContain(
      'discard;',
    );

    const maskNodeMat = makeOpaqueKitProMat();
    maskNodeMat.maskNode = float(0.8).greaterThan(0.2);
    expect(writerBuilder.compileMaterial(maskNodeMat).kernelPlan?.surfaceWgsl).toContain(
      'discard;',
    );

    const alphaHashMat = makeOpaqueKitProMat();
    alphaHashMat.alphaHash = true;
    expect(writerBuilder.compileMaterial(alphaHashMat).kernelPlan?.surfaceWgsl).toContain(
      'discard;',
    );

    // Dynamic mutation on same UUID without bumping mat.version still invalidates uuidKey
    const dynToggleMat = makeOpaqueKitProMat();
    expect(writerBuilder.compileMaterial(dynToggleMat).kernelPlan?.surfaceWgsl).not.toContain(
      'discard;',
    );
    dynToggleMat.transparent = true;
    expect(writerBuilder.compileMaterial(dynToggleMat).kernelPlan?.surfaceWgsl).toContain(
      'apply_transparent_aerial',
    );

    const physNodeMat = new MeshPhysicalNodeMaterial({ clearcoat: 0.7, ior: 1.5 });
    physNodeMat.colorNode = float(0.6).toVec3();
    expect(writerBuilder.compileMaterial(physNodeMat).kernelPlan?.surfaceWgsl).toContain(
      'clearcoat',
    );

    // (c) _mwLocked custom scene.updateMatrixWorld disables fuseMatrices, honors _mwLocked, fast-reuses Physical/Node materials & !fuseMatrices skeleton cache
    let nextMeshId = 1;
    let nextMatId = 1;
    let nextTexId = 1;
    let nextObjId = 1;
    let ensureMatCalls = 0;
    let upsertedCount = 0;
    const meshRecords = new Map<string, unknown>();
    const matRecords = new Map<string, { materialId: number; queue: number }>();
    const lastSkinJoints = new Float32Array(32);
    const mockTarget = {
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      sceneRevision: 0,
      fallbackDraws: [] as unknown[],
      allocateObjectId: () => nextObjId++ as RK.RenderObjectId,
      releaseObjectId: () => {},
      ensureMesh: (inp: {
        key: string;
        submeshes?: readonly unknown[];
        boundsMin?: [number, number, number];
        boundsMax?: [number, number, number];
      }) => {
        const rec = {
          meshId: nextMeshId++ as RK.MeshId,
          vertexCount: 24,
          indexCount: 36,
          submeshes: inp.submeshes ?? [{ firstIndex: 0, indexCount: 36, baseVertex: 0 }],
          boundsMin: inp.boundsMin ?? ([-0.5, -0.5, -0.5] as const),
          boundsMax: inp.boundsMax ?? ([0.5, 0.5, 0.5] as const),
        };
        meshRecords.set(inp.key, rec);
        return RK.ok(rec.meshId);
      },
      getMeshRecord: (k: string) => meshRecords.get(k),
      ensureMaterial: (inp: { key: string; transparent?: boolean }) => {
        ensureMatCalls++;
        let rec = matRecords.get(inp.key);
        if (!rec) {
          rec = { materialId: nextMatId++ as RK.MaterialId, queue: inp.transparent ? 3000 : 2000 };
          matRecords.set(inp.key, rec);
        }
        return RK.ok(rec.materialId);
      },
      getMaterialRecord: (k: string) => matRecords.get(k),
      updateMaterialExtraParams: () => true,
      ensureTexture: () => RK.ok(nextTexId++ as RK.TextureId),
      updateTexture: () => RK.ok(nextTexId++ as RK.TextureId),
      ensureSampler: () => RK.ok(1 as RK.SamplerId),
      getSamplerId: () => 1,
      registerCustomShader: () => RK.ok(undefined),
      removeMesh: () => {},
      removeMaterial: () => {},
      removeTexture: () => {},
      commitSceneDelta: (
        cb: (w: {
          upsertObjects: (r: readonly unknown[]) => void;
          removeObjects: (r: readonly number[]) => void;
          setTransforms: () => void;
          setTransformSlab: () => void;
          setInstanceParams: () => void;
          setInstances: () => void;
          setSkinJoints: (off: number, data: Float32Array, count: number) => void;
        }) => void,
      ) => {
        mockTarget.sceneRevision += 1;
        cb({
          upsertObjects: (r) => {
            upsertedCount += r.length;
          },
          removeObjects: () => {},
          setTransforms: () => {},
          setTransformSlab: () => {},
          setInstanceParams: () => {},
          setInstances: () => {},
          setSkinJoints: (_off, data, count) => {
            lastSkinJoints.set(data.subarray(0, Math.min(lastSkinJoints.length, count * 16)));
          },
        });
        return RK.ok(true);
      },
      dispose: () => {},
    };
    const bridge = new ThinThreeAssetBridge(
      mockTarget as unknown as RK.KernelStandardSceneRenderer,
      { tslBuilder: writerBuilder },
    );
    const sink = new ThinThreeSceneSync(mockTarget as unknown as RK.KernelSceneSource, bridge);

    const lockedScene = new THREE.Scene();
    let customUpdateCalls = 0;
    const origSceneUpdate = lockedScene.updateMatrixWorld.bind(lockedScene);
    lockedScene.updateMatrixWorld = function (force?: boolean) {
      customUpdateCalls++;
      if (this.userData._mwLocked && !force) return;
      origSceneUpdate(force);
    };

    const geo = new THREE.BoxGeometry(1, 1, 1);
    geo.clearGroups();
    const physMat = new THREE.MeshPhysicalMaterial({
      color: 0x336699,
      ior: 1.5,
      clearcoat: 0.4,
      sheen: 0.2,
    });
    const pureNodeMat = new NodeMaterial();
    pureNodeMat.colorNode = float(0.5).toVec3();

    const meshA = new THREE.Mesh(geo, physMat);
    const meshB = new THREE.Mesh(geo, physNodeMat);
    const meshC = new THREE.Mesh(geo, pureNodeMat);
    const deferredStreamedMesh = new THREE.Mesh(geo, physMat);
    deferredStreamedMesh.position.set(999, 0, 0); // NOT yet propagated when _mwLocked = true
    deferredStreamedMesh.visible = false;

    const skinGeo = new THREE.BoxGeometry(1, 1, 1);
    skinGeo.clearGroups();
    const vc = skinGeo.getAttribute('position').count;
    skinGeo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(vc * 4), 4));
    const sw = new Float32Array(vc * 4);
    for (let i = 0; i < vc; i++) sw[i * 4] = 1;
    skinGeo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sw, 4));
    const bone0 = new THREE.Bone();
    const bone1 = new THREE.Bone();
    bone0.add(bone1);
    const skMesh = new THREE.SkinnedMesh(skinGeo, physMat);
    skMesh.add(bone0);
    lockedScene.add(meshA, meshB, meshC, deferredStreamedMesh, skMesh);

    lockedScene.updateMatrixWorld(true);
    const skel = new THREE.Skeleton([bone0, bone1]);
    skMesh.bind(skel);
    skel.boneTexture = new THREE.DataTexture(
      new Float32Array(32),
      4,
      2,
      THREE.RGBAFormat,
      THREE.FloatType,
    );
    const initialBoneTexVer = skel.boneTexture.version;

    // Simulate locked-matrixWorld deferred scene render: run updateMatrixWorld(false), lock _mwLocked = true, then deferred.begin toggles visible = true without updating matrixWorld
    customUpdateCalls = 0;
    lockedScene.userData._mwLocked = true;
    deferredStreamedMesh.position.set(777, 0, 0);
    deferredStreamedMesh.visible = true;

    bridge.beginFrame();
    sink.syncScene(lockedScene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(customUpdateCalls).toBe(1);
    // Because fuseMatrices is false when updateMatrixWorld is overridden, deferredStreamedMesh.matrixWorld was NOT prematurely overwritten while _mwLocked = true!
    expect(deferredStreamedMesh.matrixWorld.elements[12]).toBeCloseTo(999, 5);

    // Steady frame 2 under _mwLocked: 0 ensureMaterial rebuilds for MeshPhysicalMaterial / MeshPhysicalNodeMaterial / NodeMaterial, and 0 boneTexture version bump when bones are stationary!
    ensureMatCalls = 0;
    upsertedCount = 0;
    const boneTexVerAfterF1 = skel.boneTexture.version;
    expect(boneTexVerAfterF1).toBeGreaterThan(initialBoneTexVer);
    bridge.beginFrame();
    sink.syncScene(lockedScene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(customUpdateCalls).toBe(2);
    expect(ensureMatCalls).toBe(0);
    expect(upsertedCount).toBe(0);
    expect(skel.boneTexture.version).toBe(boneTexVerAfterF1);

    // Frame 3: move bone1 -> !fuseMatrices matchOrCaptureAffineBone12 detects change and updates joint palette!
    lockedScene.userData._mwLocked = false;
    bone1.position.set(6, 0, 0);
    lockedScene.updateMatrixWorld(false);
    lockedScene.userData._mwLocked = true;
    bridge.beginFrame();
    sink.syncScene(lockedScene, { shadowMapEnabled: true, updateMatrices: true }).unwrap();
    expect(skel.boneTexture.version).toBeGreaterThan(boneTexVerAfterF1);
    expect(lastSkinJoints[16 + 12]).toBeCloseTo(6, 5);
  });

  it('v11 Fix 1a: WebGPURenderer.initTexture uploads runtime texture synchronously and preserves readiness/disposal guards', async () => {
    const unready = new WebGPURenderer({ alpha: false, forgeax: { headless: true } });
    const tex = new THREE.DataTexture(new Uint8Array([255, 128, 64, 255]), 1, 1);
    tex.needsUpdate = true;
    expect(() => unready.initTexture(tex)).toThrow(/init|not-ready/i);
    unready.dispose();

    let nextTexId = 1;
    const ensureTexture = vi.fn(() => RK.ok(nextTexId++ as RK.TextureId));
    const mockTarget = {
      supportsScene4Bgl: true,
      maxTextureDimension2D: 4096,
      ensureTexture,
      ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
      getSamplerId: () => 1 as RK.SamplerId,
      removeTexture: vi.fn(),
      trimPoolTextures: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RK.KernelStandardSceneRenderer;

    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: { kernel: createMockNativeAstcKernel(), headless: true },
    });
    const facade = renderer.facade as ThinRendererFacade;
    await facade.initP.catch(() => undefined);
    Object.assign(facade, {
      initP: Promise.resolve(),
      assets: new ThinThreeAssetBridge(mockTarget),
    });
    (facade as unknown as { st: { sr: unknown } }).st.sr = mockTarget;

    await renderer.init();
    renderer.initTexture(tex);
    expect(ensureTexture).toHaveBeenCalledTimes(1);
    expect(facade.assets.getRuntimeTextureGeneration(tex)).toBeDefined();
    await renderer.dispose();
    expect(() => renderer.initTexture(tex)).toThrow(/disposed/i);
  });

  it('v11 Fix 1b: compileScene / warmSubtreeAssets pre-stages geometries, textures, mirrored front-culled shaders, and runtime material entries with zero reveal-frame uploads', async () => {
    let nextMeshId = 1;
    let nextMatId = 1;
    let nextTexId = 1;
    const ensureMesh = vi.fn(() => RK.ok(nextMeshId++ as RK.MeshId));
    const ensureMaterial = vi.fn(() => RK.ok(nextMatId++ as RK.MaterialId));
    const ensureTexture = vi.fn(() => RK.ok(nextTexId++ as RK.TextureId));
    const registerCustomShader = vi.fn(() => RK.ok(undefined));
    const mockTarget = {
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      maxTextureDimension2D: 4096,
      ensureMesh,
      getMeshRecord: () => undefined,
      updateMeshVertices: vi.fn(() => RK.ok(undefined)),
      updateMeshIndices: vi.fn(() => RK.ok(undefined)),
      ensureMaterial,
      getMaterialRecord: () => undefined,
      ensureTexture,
      ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
      getSamplerId: () => 1 as RK.SamplerId,
      registerCustomShader,
      updateMaterialExtraParams: vi.fn(() => true),
      removeMesh: vi.fn(),
      removeMaterial: vi.fn(),
      removeTexture: vi.fn(),
      trimPoolTextures: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RK.KernelStandardSceneRenderer;

    let nextObjId = 1;
    const mockSource = new RK.KernelSceneSource('test-v11-prestage', {
      assetApi: {} as RK.KernelAssetApi,
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
      allocateSkinRange: () => 0,
      releaseSkinRange: () => {},
      getSceneRevision: () => 1,
      bumpShadowCastersRevision: () => {},
      commitPartitionedDelta: (write: (w: RK.SceneDeltaWriter) => void) => {
        write(new RK.SceneDeltaWriter());
        return RK.ok(true);
      },
      resolveObjectBinding: () => undefined,
      collectFallbackDrawForObject: () => undefined,
      ensureMesh,
      ensureTexture,
      ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
      ensureMaterial,
    } as never);

    const bridge = new ThinThreeAssetBridge(mockTarget, {
      tslBuilder: new ForgeaxWGSLNodeBuilder(),
    });
    const sink = new ThinThreeSceneSync(mockSource, bridge);

    const mainScene = new THREE.Scene();
    mainScene.environmentIntensity = 1.35;

    // Build a hidden streamed chunk containing:
    // 1. A negatively scaled (mirrored scale.x = -1) TSL NodeMaterial mesh with a texture and FrontSide culling
    // 2. A standard textured mesh with transparent alpha blending (sensitive to preserveOpaqueAlpha)
    // 3. A non-mesh Line primitive and a Sprite primitive
    const streamedChunk = new THREE.Group();
    streamedChunk.visible = false;

    const albedoTex = new THREE.DataTexture(new Uint8Array([200, 100, 50, 255]), 1, 1);
    albedoTex.needsUpdate = true;
    const uTint = uniform(new THREE.Color(0.8, 0.9, 1.0));
    const mirroredNodeMat = new MeshStandardNodeMaterial();
    mirroredNodeMat.colorNode = texture(albedoTex, uv()).rgb.mul(uTint);

    const mirroredParent = new THREE.Group();
    mirroredParent.scale.set(-1, 1, 1);
    const mirroredMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), mirroredNodeMat);
    mirroredMesh.castShadow = true;
    mirroredParent.add(mirroredMesh);
    streamedChunk.add(mirroredParent);

    const glassTex = new THREE.DataTexture(new Uint8Array([120, 180, 240, 180]), 1, 1);
    glassTex.needsUpdate = true;
    const glassMat = new THREE.MeshPhysicalMaterial({
      map: glassTex,
      transparent: true,
      opacity: 0.65,
    });
    const glassMesh = new THREE.Mesh(new THREE.PlaneGeometry(3, 3), glassMat);
    streamedChunk.add(glassMesh);

    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(1, 2, 3),
    ]);
    const lineObj = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: 0xffffff }));
    streamedChunk.add(lineObj);

    const spriteTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    spriteTex.needsUpdate = true;
    const spriteObj = new THREE.Sprite(new THREE.SpriteMaterial({ map: spriteTex }));
    streamedChunk.add(spriteObj);

    mainScene.add(streamedChunk);

    // Pre-stage while streamedChunk.visible === false (outside render loop)
    const warmedCount = sink.warmSubtreeAssets(streamedChunk, {
      prestageGpuAssets: true,
      preserveOpaqueAlpha: true,
      sceneEnvironmentIntensity: mainScene.environmentIntensity,
    });
    expect(warmedCount).toBe(4);
    expect(ensureMesh.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(ensureTexture.mock.calls.length).toBe(3);
    expect(ensureMaterial.mock.calls.length).toBe(4);
    // Verify mirrored TSL mesh registered front-culled surface shader during pre-staging
    expect(
      registerCustomShader.mock.calls.some(
        ([, , opts]) => (opts as { cullMode?: string } | undefined)?.cullMode === 'front',
      ),
    ).toBe(true);

    // Clear counters, flip streamedChunk.visible = true, and run live syncScene!
    ensureMesh.mockClear();
    ensureTexture.mockClear();
    ensureMaterial.mockClear();
    registerCustomShader.mockClear();

    streamedChunk.visible = true;
    sink
      .syncScene(mainScene, {
        shadowMapEnabled: true,
        updateMatrices: true,
        preserveOpaqueAlpha: true,
      })
      .unwrap();

    // ZERO synchronous GPU uploads or shader compilations on the reveal frame!
    expect(ensureMesh).toHaveBeenCalledTimes(0);
    expect(ensureTexture).toHaveBeenCalledTimes(0);
    expect(ensureMaterial).toHaveBeenCalledTimes(0);
    expect(registerCustomShader).toHaveBeenCalledTimes(0);

    // Also verify ThinRendererFacade.compileScene wires prestageGpuAssets + preserveOpaqueAlpha + targetScene.environmentIntensity
    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: { kernel: createMockNativeAstcKernel(), headless: true },
    });
    const facade = renderer.facade as ThinRendererFacade;
    await facade.initP.catch(() => undefined);
    Object.assign(facade, {
      initP: Promise.resolve(),
      assets: bridge,
      sceneSync: sink,
    });
    (facade as unknown as { st: { sr: unknown; kernel: unknown } }).st.sr = mockTarget;
    (facade as unknown as { st: { sr: unknown; kernel: unknown } }).st.kernel = {};

    const warmSpy = vi.spyOn(sink, 'warmSubtreeAssets');
    const subChunk = new THREE.Group();
    const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
    await renderer.compileAsync(subChunk, cam, mainScene);
    expect(warmSpy).toHaveBeenCalledWith(subChunk, {
      prestageGpuAssets: true,
      preserveOpaqueAlpha: true,
      sceneEnvironmentIntensity: 1.35,
      skipMatrixUpdate: true,
    });
    warmSpy.mockRestore();
    await renderer.dispose();
  });

  it('v11 Fix 2: packGeometryStreams dense Float32Array fast path is bit-identical to general path across pos, pos+norm+uv, pos+norm+uv+tan3, pos+norm+uv+tan4 and single-mip compressed texture is zero-copy', () => {
    const posData = new Float32Array([
      -1.5, 0.25, 3.75, 2.0, -4.5, 0.0, 0.0, 1.0, -2.25, 0.125, -0.875, 5.5, -3.0, 2.5, 1.25,
    ]);
    const normData = new Float32Array([
      0.0,
      1.0,
      0.0, // |ny| >= 0.99 branch
      0.6,
      0.0,
      0.8, // |ny| < 0.99 general normal
      -0.8,
      0.2,
      0.0, // nx != 0, nz == 0 (-0.0 check)
      0.0,
      0.5,
      0.0, // nx == 0, nz == 0 degenerate tangent fallback
      -0.36,
      -0.48,
      0.8,
    ]);
    const uvData = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1, 0.5, 0.25]);
    const tan3Data = new Float32Array([1, 0, 0, 0.8, 0, -0.6, 0, 1, 0, -1, 0, 0, 0.6, 0.8, 0]);
    const tan4Data = new Float32Array([
      1, 0, 0, 1, 0.8, 0, -0.6, -1, 0, 1, 0, 1, -1, 0, 0, -1, 0.6, 0.8, 0, 1,
    ]);

    const cases: {
      label: string;
      withNorm: boolean;
      withUv: boolean;
      tan?: { data: Float32Array; itemSize: 3 | 4 };
    }[] = [
      { label: 'pos', withNorm: false, withUv: false },
      { label: 'pos+norm+uv', withNorm: true, withUv: true },
      {
        label: 'pos+norm+uv+tan3',
        withNorm: true,
        withUv: true,
        tan: { data: tan3Data, itemSize: 3 },
      },
      {
        label: 'pos+norm+uv+tan4',
        withNorm: true,
        withUv: true,
        tan: { data: tan4Data, itemSize: 4 },
      },
    ];

    for (const c of cases) {
      const denseGeo = new THREE.BufferGeometry();
      denseGeo.setAttribute('position', new THREE.BufferAttribute(posData.slice(), 3));
      if (c.withNorm)
        denseGeo.setAttribute('normal', new THREE.BufferAttribute(normData.slice(), 3));
      if (c.withUv) denseGeo.setAttribute('uv', new THREE.BufferAttribute(uvData.slice(), 2));
      if (c.tan) {
        denseGeo.setAttribute(
          'tangent',
          new THREE.BufferAttribute(c.tan.data.slice(), c.tan.itemSize),
        );
      }

      // Force the general path via a stride-3 InterleavedBuffer on position with identical float32 values!
      const generalGeo = new THREE.BufferGeometry();
      const ib = new THREE.InterleavedBuffer(posData.slice(), 3);
      generalGeo.setAttribute('position', new THREE.InterleavedBufferAttribute(ib, 3, 0));
      if (c.withNorm)
        generalGeo.setAttribute('normal', new THREE.BufferAttribute(normData.slice(), 3));
      if (c.withUv) generalGeo.setAttribute('uv', new THREE.BufferAttribute(uvData.slice(), 2));
      if (c.tan) {
        generalGeo.setAttribute(
          'tangent',
          new THREE.BufferAttribute(c.tan.data.slice(), c.tan.itemSize),
        );
      }

      const densePacked = RK.packGeometryStreams(denseGeo);
      const generalPacked = RK.packGeometryStreams(generalGeo);
      if (!densePacked || !generalPacked) throw new Error(`missing packed streams for ${c.label}`);
      const denseBits = new Uint32Array(
        densePacked.vertices.buffer,
        densePacked.vertices.byteOffset,
        densePacked.vertices.length,
      );
      const generalBits = new Uint32Array(
        generalPacked.vertices.buffer,
        generalPacked.vertices.byteOffset,
        generalPacked.vertices.length,
      );
      expect(Array.from(denseBits), c.label).toEqual(Array.from(generalBits));
      expect(densePacked.boundsMin, c.label).toEqual(generalPacked.boundsMin);
      expect(densePacked.boundsMax, c.label).toEqual(generalPacked.boundsMax);
    }

    // Zero-copy single-mip compressed texture input check
    const rawMip = new Uint8Array(16);
    rawMip.fill(0x5a);
    const compressedInput = RK.extractCompressedTextureInput(
      {
        isCompressedTexture: true,
        format: THREE.RGBA_ASTC_4x4_Format,
        colorSpace: 'srgb',
        flipY: false,
        mipmaps: [{ data: rawMip, width: 4, height: 4 }],
        image: { width: 4, height: 4 },
      },
      'astc-1mip',
      4096,
    );
    if (!compressedInput) throw new Error('expected compressedInput');
    expect(compressedInput.data.buffer).toBe(rawMip.buffer);
    expect(compressedInput.data.byteOffset).toBe(rawMip.byteOffset);
    expect(compressedInput.data.byteLength).toBe(rawMip.byteLength);
  });

  it('v11 Fix 3: undefined shadowSide skips shadow-cull custom shader registration and shared-material same-epoch reuse avoids redundant extra-uniform repacks', () => {
    let nextMatId = 1;
    const registerCustomShader = vi.fn(() => RK.ok(undefined));
    const updateMaterialExtraParams = vi.fn(() => true);
    const mockTarget = {
      supportsScene4Bgl: true,
      ensureMesh: vi.fn(() => RK.ok(1 as RK.MeshId)),
      getMeshRecord: () => undefined,
      ensureMaterial: vi.fn(() => RK.ok(nextMatId++ as RK.MaterialId)),
      getMaterialRecord: () => undefined,
      ensureTexture: vi.fn(() => RK.ok(1 as RK.TextureId)),
      ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
      getSamplerId: () => 1 as RK.SamplerId,
      registerCustomShader,
      updateMaterialExtraParams,
      removeMesh: vi.fn(),
      removeMaterial: vi.fn(),
      removeTexture: vi.fn(),
      trimPoolTextures: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RK.KernelStandardSceneRenderer;

    const bridge = new ThinThreeAssetBridge(mockTarget, {
      tslBuilder: new ForgeaxWGSLNodeBuilder(),
    });

    // 1. Material with shadowSide === undefined must NOT trigger explicit hasShadowSide override
    const undefFrontMat = new THREE.MeshStandardMaterial({ color: 0x99aabb });
    (undefFrontMat as unknown as { shadowSide: THREE.Side | null | undefined }).shadowSide =
      undefined;
    bridge.warmMaterialShadersOnly(undefFrontMat, false, 'triangle-list');
    const undefDoubleMat = new THREE.MeshStandardMaterial({
      color: 0x99aabb,
      side: THREE.DoubleSide,
    });
    (undefDoubleMat as unknown as { shadowSide: THREE.Side | null | undefined }).shadowSide =
      undefined;
    bridge.ensureRuntimeMaterial(undefDoubleMat, { topology: 'triangle-list' });
    expect(
      registerCustomShader.mock.calls.filter(([k]) =>
        String(k).startsWith('three-mat-shadow-cull-'),
      ),
    ).toHaveLength(0);

    // 2. Shared TSL material with requiresPerFrameCpuRepack across 12 meshes/geometries in one epoch:
    //    must NOT overwrite boundGeom when !hasCustomAttrs and must evaluate/pack extra uniforms at most once per epoch!
    const uDynamic = uniform(0.5);
    const sharedNodeMat = new MeshStandardNodeMaterial();
    sharedNodeMat.colorNode = vec3(uDynamic, float(0.25), float(0.75));
    const geoms = Array.from({ length: 12 }, () => new THREE.BoxGeometry(1, 1, 1));

    bridge.beginFrame();
    const firstEntry = bridge.ensureRuntimeMaterial(sharedNodeMat, {
      topology: 'triangle-list',
      geometry: geoms[0],
    });
    if (!firstEntry?.tslPlan) throw new Error('expected firstEntry with tslPlan');
    expect(firstEntry.hasCustomAttrs).toBe(false);
    const initialBoundGeom = firstEntry.boundGeom;
    const plan = firstEntry.tslPlan;
    const packSpy = vi.spyOn(plan, 'packExtraUniforms');

    // Next frame: mutate uniform value once, then validate across all 12 distinct geometries
    uDynamic.value = 0.85;
    packSpy.mockClear();
    updateMaterialExtraParams.mockClear();
    bridge.beginFrame();
    for (const g of geoms) {
      const entry = bridge.ensureRuntimeMaterial(sharedNodeMat, {
        topology: 'triangle-list',
        geometry: g,
      });
      expect(entry).toBe(firstEntry);
    }
    expect(firstEntry.boundGeom).toBe(initialBoundGeom);
    expect(packSpy).toHaveBeenCalledTimes(1);
    expect(updateMaterialExtraParams).toHaveBeenCalledTimes(1);
  });

  it('v13/v14 Fix #1: warmSubtreeAssets never calls updateWorldMatrix(true, true) and uses updateMatrixWorld(false) only when matrix updates are enabled', () => {
    const mockTarget = {
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      maxTextureDimension2D: 4096,
      ensureMesh: vi.fn(() => RK.ok(1 as RK.MeshId)),
      getMeshRecord: () => undefined,
      ensureMaterial: vi.fn(() => RK.ok(1 as RK.MaterialId)),
      getMaterialRecord: () => undefined,
      ensureTexture: vi.fn(() => RK.ok(1 as RK.TextureId)),
      ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
      getSamplerId: () => 1 as RK.SamplerId,
      registerCustomShader: vi.fn(() => RK.ok(1 as RK.ShaderProgramId)),
      updateMaterialExtraParams: vi.fn(() => true),
      removeMesh: vi.fn(),
      removeMaterial: vi.fn(),
      removeTexture: vi.fn(),
      trimPoolTextures: vi.fn(),
      flush: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RK.KernelStandardSceneRenderer;

    const bridge = new ThinThreeAssetBridge(mockTarget, {
      tslBuilder: new ForgeaxWGSLNodeBuilder(),
    });
    const sink = new ThinThreeSceneSync({ sceneRevision: 0 } as never, bridge);

    const customScene = new THREE.Scene();
    const frozenSubtree = new THREE.Group();
    frozenSubtree.matrixWorldAutoUpdate = false;
    frozenSubtree.position.set(12, 0, -4);
    const frozenMesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x446688 }),
    );
    frozenMesh.matrixWorld.elements[12] = 99999;
    frozenSubtree.add(frozenMesh);
    customScene.add(frozenSubtree);

    const customUpdateArgs: (boolean | undefined)[] = [];
    customScene.updateMatrixWorld = (force?: boolean) => {
      customUpdateArgs.push(force);
    };
    const sceneUpdateWorldMatrixSpy = vi.spyOn(customScene, 'updateWorldMatrix');

    const warmedSceneCount = sink.warmSubtreeAssets(customScene, { prestageGpuAssets: true });
    expect(warmedSceneCount).toBe(1);
    expect(customUpdateArgs).toEqual([false]);
    expect(sceneUpdateWorldMatrixSpy).not.toHaveBeenCalled();
    expect(frozenMesh.matrixWorld.elements[12]).toBe(99999);

    const standaloneChunk = new THREE.Group();
    standaloneChunk.matrixAutoUpdate = false;
    standaloneChunk.position.set(25, 0, 0);
    standaloneChunk.updateMatrix();
    const chunkChild = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x88aa44 }),
    );
    chunkChild.matrixAutoUpdate = false;
    chunkChild.position.set(3, 0, 0);
    chunkChild.updateMatrix();
    standaloneChunk.add(chunkChild);
    const groupUpdateWorldMatrixSpy = vi.spyOn(standaloneChunk, 'updateWorldMatrix');

    const warmedChunkCount = sink.warmSubtreeAssets(standaloneChunk, { prestageGpuAssets: true });
    expect(warmedChunkCount).toBe(1);
    expect(groupUpdateWorldMatrixSpy).not.toHaveBeenCalled();
    expect(chunkChild.matrixWorld.elements[12]).toBe(28);
  });

  it('v13 Fix #2: compileScene and hydratePersistedTemplates pre-register hydrated v28 TSL surface/shadow shaders with zero registerCustomShader calls on late-arriving roam meshes', async () => {
    const g = globalThis as { __FORGEAX_TSL_TEMPLATE_STORE__?: RK.WgslTemplateStore };
    const prevStore = g.__FORGEAX_TSL_TEMPLATE_STORE__;

    const makeOpaqueMat = (tintHex: number) => {
      const m = new MeshStandardNodeMaterial({ roughness: 0.4, metalness: 0.1 });
      const uCol = uniform(new THREE.Color(tintHex));
      m.colorNode = uCol.mul(float(0.9));
      m.roughnessNode = float(0.4);
      return m;
    };
    const makeCutoutDoubleSideMat = (cutoff: number) => {
      const m = new MeshStandardNodeMaterial({
        side: THREE.DoubleSide,
        alphaTest: cutoff,
      });
      const uLeaf = uniform(new THREE.Color(0x33aa55));
      m.colorNode = uLeaf;
      m.opacityNode = uv().x;
      return m;
    };
    const makeTransparentMat = (alpha: number) => {
      const m = new MeshStandardNodeMaterial({
        transparent: true,
        opacity: alpha,
      });
      const uGlass = uniform(new THREE.Color(0x66ccff));
      m.colorNode = uGlass;
      m.opacityNode = uniform(alpha);
      return m;
    };
    const makeLateExtraMat = () => {
      const m = new MeshStandardNodeMaterial();
      m.colorNode = uniform(new THREE.Color(0xffaa22)).add(vec3(0.05, 0.05, 0.05));
      return m;
    };

    let mainSeedJson: string | null = null;
    let extraSeedJson: string | null = null;
    const bake1 = new ForgeaxWGSLNodeBuilder({
      load: () => null,
      save: (s) => {
        mainSeedJson = s;
      },
    });
    bake1.compileMaterial(makeOpaqueMat(0xffffff) as unknown as Record<string, unknown>);
    bake1.compileMaterial(makeCutoutDoubleSideMat(0.5) as unknown as Record<string, unknown>);
    bake1.compileMaterial(makeTransparentMat(0.6) as unknown as Record<string, unknown>);
    expect(bake1.flushCache()).toBe(true);
    expect(mainSeedJson).not.toBeNull();

    const bake2 = new ForgeaxWGSLNodeBuilder({
      load: () => null,
      save: (s) => {
        extraSeedJson = s;
      },
    });
    bake2.compileMaterial(makeLateExtraMat() as unknown as Record<string, unknown>);
    expect(bake2.flushCache()).toBe(true);
    expect(extraSeedJson).not.toBeNull();

    try {
      g.__FORGEAX_TSL_TEMPLATE_STORE__ = {
        loadReadOnlySeed: () => mainSeedJson,
        load: () => null,
        save: () => {},
      };

      let nextMeshId = 1;
      let nextMatId = 1;
      let nextShaderId = 1;
      const registeredKeys = new Set<string>();
      const ensureMaterialInputs: RK.KernelStandardMaterialInput[] = [];
      const registerCustomShader = vi.fn((key: string) => {
        registeredKeys.add(key);
        return RK.ok(nextShaderId++ as RK.ShaderProgramId);
      });
      const ensureMaterial = vi.fn((inp: RK.KernelStandardMaterialInput) => {
        ensureMaterialInputs.push(inp);
        return RK.ok(nextMatId++ as RK.MaterialId);
      });
      const ensureMesh = vi.fn(() => RK.ok(nextMeshId++ as RK.MeshId));
      const mockTarget = {
        supportsScene4Bgl: true,
        supportsSplitVertexStreams: true,
        maxTextureDimension2D: 4096,
        ensureMesh,
        getMeshRecord: () => undefined,
        updateMeshVertices: vi.fn(() => RK.ok(undefined)),
        updateMeshIndices: vi.fn(() => RK.ok(undefined)),
        ensureMaterial,
        getMaterialRecord: () => undefined,
        ensureTexture: vi.fn(() => RK.ok(1 as RK.TextureId)),
        ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
        getSamplerId: () => 1 as RK.SamplerId,
        registerCustomShader,
        updateMaterialExtraParams: vi.fn(() => true),
        removeMesh: vi.fn(),
        removeMaterial: vi.fn(),
        removeTexture: vi.fn(),
        trimPoolTextures: vi.fn(),
        flush: vi.fn(),
        dispose: vi.fn(),
      } as unknown as RK.KernelStandardSceneRenderer;

      let nextObjId = 1;
      const mockSource = new RK.KernelSceneSource('test-v13-template-prewarm', {
        assetApi: {} as RK.KernelAssetApi,
        supportsScene4Bgl: true,
        supportsSplitVertexStreams: true,
        allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
        allocateSkinRange: () => 0,
        releaseSkinRange: () => {},
        getSceneRevision: () => 1,
        bumpShadowCastersRevision: () => {},
        commitPartitionedDelta: (write: (w: RK.SceneDeltaWriter) => void) => {
          write(new RK.SceneDeltaWriter());
          return RK.ok(true);
        },
        resolveObjectBinding: () => undefined,
        collectFallbackDrawForObject: () => undefined,
        ensureMesh,
        ensureTexture: vi.fn(() => RK.ok(1 as RK.TextureId)),
        ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
        ensureMaterial,
      } as never);

      const renderer = new WebGPURenderer({
        alpha: false,
        forgeax: { kernel: createMockNativeAstcKernel(), headless: true },
      });
      const facade = renderer.facade as ThinRendererFacade;
      await facade.initP.catch(() => undefined);
      const bridge = new ThinThreeAssetBridge(mockTarget, {
        tslBuilder: facade.tsl,
        resolvePreserveOpaqueAlpha: () => true,
      });
      const sink = new ThinThreeSceneSync(mockSource, bridge);
      Object.assign(facade, {
        initP: Promise.resolve(),
        assets: bridge,
        sceneSync: sink,
      });
      (facade as unknown as { st: { sr: unknown; kernel: unknown } }).st.sr = mockTarget;
      (facade as unknown as { st: { sr: unknown; kernel: unknown } }).st.kernel = {};

      const scene = new THREE.Scene();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 500);
      await renderer.compileAsync(scene, cam);
      const prewarmedKeys = [...registeredKeys];
      expect(prewarmedKeys.length).toBeGreaterThanOrEqual(9);

      registerCustomShader.mockClear();
      ensureMaterialInputs.length = 0;

      const lateChunk = new THREE.Group();
      const meshOpaque = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), makeOpaqueMat(0xcc8844));
      const meshMirrored = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), makeOpaqueMat(0x4488cc));
      meshMirrored.scale.set(-1, 1, 1);
      const meshCutout = new THREE.Mesh(
        new THREE.PlaneGeometry(2, 2),
        makeCutoutDoubleSideMat(0.5),
      );
      meshCutout.castShadow = true;
      const meshTrans = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), makeTransparentMat(0.45));
      lateChunk.add(meshOpaque, meshMirrored, meshCutout, meshTrans);
      scene.add(lateChunk);

      sink
        .syncScene(scene, {
          shadowMapEnabled: true,
          updateMatrices: true,
          preserveOpaqueAlpha: true,
        })
        .unwrap();

      expect(facade.tsl.wgslBuildCount).toBe(0);
      expect(registerCustomShader.mock.calls.map((c) => c[0])).toEqual([]);
      expect(ensureMaterialInputs.length).toBeGreaterThanOrEqual(4);
      for (const matIn of ensureMaterialInputs) {
        expect(matIn.customShaderKey).toBeDefined();
        expect(registeredKeys.has(String(matIn.customShaderKey))).toBe(true);
      }
      expect(
        ensureMaterialInputs.some(
          (m) => m.customShadowShaderKey && registeredKeys.has(m.customShadowShaderKey),
        ),
      ).toBe(true);

      facade.tsl.hydratePersistedTemplates(extraSeedJson, true);
      expect(registerCustomShader.mock.calls.length).toBeGreaterThanOrEqual(3);
      registerCustomShader.mockClear();

      const lateExtraMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), makeLateExtraMat());
      scene.add(lateExtraMesh);
      sink
        .syncScene(scene, {
          shadowMapEnabled: true,
          updateMatrices: true,
          preserveOpaqueAlpha: true,
        })
        .unwrap();
      expect(facade.tsl.wgslBuildCount).toBe(0);
      expect(registerCustomShader.mock.calls.map((c) => c[0])).toEqual([]);

      await renderer.dispose();
    } finally {
      if (prevStore === undefined) delete g.__FORGEAX_TSL_TEMPLATE_STORE__;
      else g.__FORGEAX_TSL_TEMPLATE_STORE__ = prevStore;
    }
  });

  it('v14 Fix #1: warmSubtreeAssets on borrowed Object3D (matrixWorldAutoUpdate=false) and compileScene(subGroup, cam, customScene) never mutate matrices or clear matrixWorldNeedsUpdate', async () => {
    const ensureMesh = vi.fn(() => RK.ok(1 as RK.MeshId));
    const ensureMaterial = vi.fn(() => RK.ok(1 as RK.MaterialId));
    const ensureTexture = vi.fn(() => RK.ok(1 as RK.TextureId));
    const mockTarget = {
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      maxTextureDimension2D: 4096,
      ensureMesh,
      getMeshRecord: () => undefined,
      ensureMaterial,
      getMaterialRecord: () => undefined,
      ensureTexture,
      ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
      getSamplerId: () => 1 as RK.SamplerId,
      registerCustomShader: vi.fn(() => RK.ok(1 as RK.ShaderProgramId)),
      updateMaterialExtraParams: vi.fn(() => true),
      removeMesh: vi.fn(),
      removeMaterial: vi.fn(),
      removeTexture: vi.fn(),
      trimPoolTextures: vi.fn(),
      flush: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RK.KernelStandardSceneRenderer;

    const bridge = new ThinThreeAssetBridge(mockTarget, {
      tslBuilder: new ForgeaxWGSLNodeBuilder(),
    });
    const sink = new ThinThreeSceneSync({ sceneRevision: 0 } as never, bridge);

    const customScene = new THREE.Scene();
    const customSceneUpdateCalls: (boolean | undefined)[] = [];
    customScene.updateMatrixWorld = (force?: boolean) => {
      customSceneUpdateCalls.push(force);
    };
    const sceneUpdateWorldMatrixSpy = vi.spyOn(customScene, 'updateWorldMatrix');

    const borrowedMesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ color: 0x336699 }),
    );
    borrowedMesh.position.set(50, 0, 0);
    borrowedMesh.updateMatrix();
    borrowedMesh.matrixWorld.elements[12] = 77777;
    customScene.add(borrowedMesh);
    expect(borrowedMesh.matrixWorldNeedsUpdate).toBe(true);

    // Streaming caller pattern #1: temporary borrowed container whose children still parent to customScene
    const borrowedRoot = new THREE.Object3D();
    borrowedRoot.matrixWorldAutoUpdate = false;
    borrowedRoot.children = [borrowedMesh];
    const borrowedUpdateWorldSpy = vi.spyOn(borrowedRoot, 'updateWorldMatrix');
    const borrowedUpdateMatrixSpy = vi.spyOn(borrowedRoot, 'updateMatrixWorld');

    expect(sink.warmSubtreeAssets(borrowedRoot, { prestageGpuAssets: true })).toBe(1);
    expect(borrowedUpdateWorldSpy).not.toHaveBeenCalled();
    expect(borrowedUpdateMatrixSpy).not.toHaveBeenCalled();
    expect(sceneUpdateWorldMatrixSpy).not.toHaveBeenCalled();
    expect(customSceneUpdateCalls).toEqual([]);
    expect(borrowedMesh.matrixWorld.elements[12]).toBe(77777);
    expect(borrowedMesh.matrixWorldNeedsUpdate).toBe(true);
    expect(ensureMesh).toHaveBeenCalledTimes(1);
    expect(ensureMaterial).toHaveBeenCalledTimes(1);

    // Streaming caller pattern #2: plain Group sub-chunk under customScene via compileScene / compileAsync
    const subGroup = new THREE.Group();
    subGroup.position.set(10, 0, 0);
    subGroup.updateMatrix();
    const tex = new THREE.DataTexture(new Uint8Array([255, 128, 64, 255]), 1, 1);
    tex.needsUpdate = true;
    const frozenChild = new THREE.Mesh(
      new THREE.BoxGeometry(2, 2, 2),
      new THREE.MeshStandardMaterial({ map: tex }),
    );
    frozenChild.position.set(17, 0, 0);
    frozenChild.updateMatrix();
    frozenChild.matrixWorld.elements[12] = -4242;
    subGroup.add(frozenChild);
    customScene.add(subGroup);
    expect(frozenChild.matrixWorldNeedsUpdate).toBe(true);

    const subUpdateWorldSpy = vi.spyOn(subGroup, 'updateWorldMatrix');
    const subUpdateMatrixSpy = vi.spyOn(subGroup, 'updateMatrixWorld');

    const renderer = new WebGPURenderer({
      alpha: false,
      forgeax: { kernel: createMockNativeAstcKernel(), headless: true },
    });
    const facade = renderer.facade as ThinRendererFacade;
    await facade.initP.catch(() => undefined);
    Object.assign(facade, {
      initP: Promise.resolve(),
      assets: bridge,
      sceneSync: sink,
    });
    (facade as unknown as { st: { sr: unknown; kernel: unknown } }).st.sr = mockTarget;
    (facade as unknown as { st: { sr: unknown; kernel: unknown } }).st.kernel = {};

    const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 200);
    await renderer.compileAsync(subGroup, cam, customScene);

    expect(subUpdateWorldSpy).not.toHaveBeenCalled();
    expect(subUpdateMatrixSpy).not.toHaveBeenCalled();
    expect(sceneUpdateWorldMatrixSpy).not.toHaveBeenCalled();
    expect(customSceneUpdateCalls).toEqual([]);
    expect(frozenChild.matrixWorld.elements[12]).toBe(-4242);
    expect(frozenChild.matrixWorldNeedsUpdate).toBe(true);
    expect(ensureMesh).toHaveBeenCalledTimes(2);
    expect(ensureTexture).toHaveBeenCalledTimes(1);
    await renderer.dispose();
  });

  it('v14 Fix #2A: direct tsl-v28:... cache entries without inner shaderKey or customMaterialLayout are hydrated and pre-registered with zero late-roam registerCustomShader calls', () => {
    const texData = new THREE.DataTexture(new Uint8Array([200, 150, 100, 255]), 1, 1);
    texData.needsUpdate = true;

    const makeDirectBasicMat = () => {
      const m = new MeshBasicNodeMaterial({ transparent: true, opacity: 0.75 });
      m.colorNode = vec3(float(0.2), float(0.6), float(0.9));
      m.opacityNode = float(0.75);
      return m;
    };
    const makeDirectTexturedStdMat = () => {
      const m = new MeshStandardNodeMaterial({ roughness: 0.5, metalness: 0.2 });
      m.colorNode = texture(texData, uv()).rgb.mul(float(0.85));
      return m;
    };

    const baker = new ForgeaxWGSLNodeBuilder({ load: () => null, save: () => {} });
    const basicPlan = baker.compileMaterial(
      makeDirectBasicMat() as unknown as Record<string, unknown>,
    ).kernelPlan;
    const texPlan = baker.compileMaterial(
      makeDirectTexturedStdMat() as unknown as Record<string, unknown>,
    ).kernelPlan;
    if (!basicPlan?.compact || !texPlan?.compact) {
      throw new Error('expected compact recipes on compiled v28 materials');
    }
    expect(basicPlan.shaderKey.startsWith('tsl-v28:MeshBasicNodeMaterial:')).toBe(true);
    expect(texPlan.shaderKey.startsWith('tsl-v28:MeshStandardNodeMaterial:')).toBe(true);
    expect(texPlan.compact.extraGroup1Wgsl).toContain('@group(1) @binding(7)');

    // Exact on-disk direct tsl-v28:... payload shape: key IS shaderKey, inner shaderKey & customMaterialLayout omitted!
    const directV28Payload = JSON.stringify({
      v: RK.TSL_TEMPLATE_DISK_CACHE_VERSION,
      kernelShaderHash: RK.TSL_TEMPLATE_CACHE_HASH,
      entries: {
        [basicPlan.shaderKey]: { compact: basicPlan.compact },
        [texPlan.shaderKey]: { compact: texPlan.compact },
      },
    });

    const hydratedBuilder = new ForgeaxWGSLNodeBuilder({ load: () => null, save: () => {} });
    expect(hydratedBuilder.hydratePersistedTemplates(directV28Payload, true)).toBe(2);
    const bundles = hydratedBuilder.getHydratedPersistedBundles();
    expect(bundles).toHaveLength(2);
    expect(bundles.map((b) => b.shaderKey).sort()).toEqual(
      [basicPlan.shaderKey, texPlan.shaderKey].sort(),
    );

    const registeredShaders = new Map<string, RK.KernelStandardCustomShaderOptions | undefined>();
    const registerCustomShader = vi.fn(
      (key: string, _wgsl: string, opts?: RK.KernelStandardCustomShaderOptions) => {
        registeredShaders.set(key, opts);
        return RK.ok(registeredShaders.size as RK.ShaderProgramId);
      },
    );
    let nextId = 1;
    const mockTarget = {
      supportsScene4Bgl: true,
      supportsSplitVertexStreams: true,
      maxTextureDimension2D: 4096,
      ensureMesh: vi.fn(() => RK.ok(nextId++ as RK.MeshId)),
      getMeshRecord: () => undefined,
      ensureMaterial: vi.fn(() => RK.ok(nextId++ as RK.MaterialId)),
      getMaterialRecord: () => undefined,
      ensureTexture: vi.fn(() => RK.ok(nextId++ as RK.TextureId)),
      ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
      getSamplerId: () => 1 as RK.SamplerId,
      registerCustomShader,
      updateMaterialExtraParams: vi.fn(() => true),
      removeMesh: vi.fn(),
      removeMaterial: vi.fn(),
      removeTexture: vi.fn(),
    } as unknown as RK.KernelStandardSceneRenderer;

    const bridge = new ThinThreeAssetBridge(mockTarget, { tslBuilder: hydratedBuilder });
    expect(bridge.prewarmPersistedSurfaceShaders(false)).toBeGreaterThanOrEqual(9);
    // Textured direct tsl-v28 entry reconstructs customMaterialLayout from compact.extraGroup1Wgsl
    const texBackOpt = registeredShaders.get(`${texPlan.shaderKey}:surf:r:back:opaque:none:0:1`);
    expect(texBackOpt?.customMaterialLayout).toEqual(texPlan.customMaterialLayout);
    // Transparent direct tsl-v28 entry prewarms BOTH normal:opaque-a and normal even when preserveOpaqueAlpha=false
    expect(
      registeredShaders.has(`${basicPlan.shaderKey}:surf:r:back:normal:opaque-a:none:0:1`),
    ).toBe(true);
    expect(registeredShaders.has(`${basicPlan.shaderKey}:surf:r:back:normal:none:0:1`)).toBe(true);

    registerCustomShader.mockClear();
    bridge.beginFrame();
    bridge.ensureRuntimeMaterial(makeDirectBasicMat(), {
      topology: 'triangle-list',
      preserveOpaqueAlpha: true,
    });
    bridge.ensureRuntimeMaterial(makeDirectTexturedStdMat(), {
      topology: 'triangle-list',
      preserveOpaqueAlpha: true,
    });
    expect(registerCustomShader).toHaveBeenCalledTimes(0);
  });

  it('v14 Fix #2B: offscreen RenderTarget compileAsync (preserveOpaqueAlpha=false) followed by swapchain render() (preserveOpaqueAlpha=true) triggers zero registerCustomShader calls for transparent v28 templates', async () => {
    const makeTransMat = (alpha: number) => {
      const m = new MeshStandardNodeMaterial({ transparent: true, opacity: alpha });
      m.colorNode = uniform(new THREE.Color(0x55bbff));
      m.opacityNode = uniform(alpha);
      return m;
    };

    let seedJson: string | null = null;
    const baker = new ForgeaxWGSLNodeBuilder({
      load: () => null,
      save: (s) => {
        seedJson = s;
      },
    });
    baker.compileMaterial(makeTransMat(0.5) as unknown as Record<string, unknown>);
    expect(baker.flushCache()).toBe(true);

    const g = globalThis as { __FORGEAX_TSL_TEMPLATE_STORE__?: RK.WgslTemplateStore };
    const prevStore = g.__FORGEAX_TSL_TEMPLATE_STORE__;
    try {
      g.__FORGEAX_TSL_TEMPLATE_STORE__ = {
        loadReadOnlySeed: () => seedJson,
        load: () => null,
        save: () => {},
      };

      let nextId = 1;
      const registeredKeys = new Set<string>();
      const ensureMaterialInputs: RK.KernelStandardMaterialInput[] = [];
      const registerCustomShader = vi.fn((key: string) => {
        registeredKeys.add(key);
        return RK.ok(nextId++ as RK.ShaderProgramId);
      });
      const ensureMaterial = vi.fn((inp: RK.KernelStandardMaterialInput) => {
        ensureMaterialInputs.push(inp);
        return RK.ok(nextId++ as RK.MaterialId);
      });
      const ensureMesh = vi.fn(() => RK.ok(nextId++ as RK.MeshId));
      const mockTarget = {
        supportsScene4Bgl: true,
        supportsSplitVertexStreams: true,
        supportsPipelinedAsync: false,
        maxTextureDimension2D: 4096,
        ensureMesh,
        getMeshRecord: () => undefined,
        updateMeshVertices: vi.fn(() => RK.ok(undefined)),
        updateMeshIndices: vi.fn(() => RK.ok(undefined)),
        ensureMaterial,
        getMaterialRecord: () => undefined,
        ensureTexture: vi.fn(() => RK.ok(1 as RK.TextureId)),
        ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
        getSamplerId: () => 1 as RK.SamplerId,
        registerCustomShader,
        updateMaterialExtraParams: vi.fn(() => true),
        setCameraPostEffects: vi.fn(),
        setFog: vi.fn(),
        setPostProcessingConfig: vi.fn(),
        getPrimaryDirShadowTexture: () => undefined,
        stats: () => ({ framesSubmitted: 0 }),
        renderExternalSceneFrame: vi.fn(() =>
          RK.ok({ frameId: 1, drawCount: 1, triangleCount: 2 }),
        ),
        removeMesh: vi.fn(),
        removeMaterial: vi.fn(),
        removeTexture: vi.fn(),
        trimPoolTextures: vi.fn(),
        flush: vi.fn(),
        dispose: vi.fn(),
      } as unknown as RK.KernelStandardSceneRenderer;

      let nextObjId = 1;
      const mockSource = new RK.KernelSceneSource('test-v14-offscreen-to-swapchain', {
        assetApi: {} as RK.KernelAssetApi,
        supportsScene4Bgl: true,
        supportsSplitVertexStreams: true,
        allocateRenderObjectId: () => nextObjId++ as RK.RenderObjectId,
        allocateSkinRange: () => 0,
        releaseSkinRange: () => {},
        getSceneRevision: () => 1,
        bumpShadowCastersRevision: () => {},
        commitPartitionedDelta: (write: (w: RK.SceneDeltaWriter) => void) => {
          write(new RK.SceneDeltaWriter());
          return RK.ok(true);
        },
        resolveObjectBinding: () => undefined,
        collectFallbackDrawForObject: () => undefined,
        ensureMesh,
        ensureTexture: vi.fn(() => RK.ok(1 as RK.TextureId)),
        ensureSampler: vi.fn(() => RK.ok(1 as RK.SamplerId)),
        ensureMaterial,
      } as never);

      const mockKernelAssets = {
        createTexture: vi.fn(() => RK.ok(nextId++ as RK.TextureId)),
        destroyTexture: vi.fn(),
      };

      const renderer = new WebGPURenderer({
        alpha: false,
        forgeax: { kernel: createMockNativeAstcKernel(), headless: true },
      });
      const facade = renderer.facade as ThinRendererFacade;
      await facade.initP.catch(() => undefined);
      const bridge = new ThinThreeAssetBridge(mockTarget, {
        tslBuilder: facade.tsl,
        resolvePreserveOpaqueAlpha: () => false,
      });
      const sink = new ThinThreeSceneSync(mockSource, bridge);
      Object.assign(facade, {
        initP: Promise.resolve(),
        assets: bridge,
        sceneSync: sink,
      });
      (facade as unknown as { st: { sr: unknown; kernel: unknown } }).st.sr = mockTarget;
      (facade as unknown as { st: { sr: unknown; kernel: unknown } }).st.kernel = {
        assets: mockKernelAssets,
      };

      const scene = new THREE.Scene();
      const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 500);
      const offRt = new THREE.RenderTarget(64, 64);

      // 1. Bind offscreen RenderTarget (isOff = true -> preserveOpaqueAlpha = false) during compileAsync
      renderer.setRenderTarget(offRt);
      await renderer.compileAsync(scene, cam);
      expect(registerCustomShader.mock.calls.length).toBeGreaterThanOrEqual(6);

      // 2. Unbind offscreen RenderTarget -> 1-pass swapchain render() (preserveOpaqueAlpha = true)
      registerCustomShader.mockClear();
      ensureMaterialInputs.length = 0;
      renderer.setRenderTarget(null);
      scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), makeTransMat(0.35)));
      renderer.render(scene, cam);

      expect(facade.tsl.wgslBuildCount).toBe(0);
      expect(registerCustomShader).toHaveBeenCalledTimes(0);
      expect(ensureMaterialInputs).toHaveLength(1);
      expect(ensureMaterialInputs[0]?.customShaderKey).toContain(':normal:opaque-a:');
      expect(registeredKeys.has(String(ensureMaterialInputs[0]?.customShaderKey))).toBe(true);

      offRt.dispose();
      await renderer.dispose();
    } finally {
      if (prevStore === undefined) delete g.__FORGEAX_TSL_TEMPLATE_STORE__;
      else g.__FORGEAX_TSL_TEMPLATE_STORE__ = prevStore;
    }
  });
});
