import type { RenderPathPassRecord } from '@forgeax/engine-render-kernel';
import { bloom } from 'three/examples/jsm/tsl/display/BloomNode.js';
import { fxaa } from 'three/examples/jsm/tsl/display/FXAANode.js';
import { ao } from 'three/examples/jsm/tsl/display/GTAONode.js';
import {
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import {
  Color,
  DataTexture,
  MeshStandardMaterial,
  NearestFilter,
  NoToneMapping,
  PerspectiveCamera,
  RepeatWrapping,
  Scene,
} from 'three/src/Three.Core.js';
import {
  cameraFar,
  cameraNear,
  cameraPosition,
  color,
  deltaTime,
  float,
  frameId,
  materialReference,
  mix,
  pass,
  positionLocal,
  rtt,
  screenSize,
  screenUV,
  sin,
  texture,
  time,
  uniform,
  uv,
  vec3,
  vec4,
  viewportDepthTexture,
  viewportUV,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import {
  type ThinAssetBackend,
  ThinThreeAssetBridge,
  type ThreeTextureLike,
} from '../assets/thin-asset-bridge.js';
import { ThinRendererFacade } from '../facade/thin-renderer-facade.js';
import {
  activeThreePostProcessing,
  disposeThreePostProcessing,
  PostProcessing,
  type PostRendererHostLike,
  RenderPipeline,
  renderThreePostProcessing,
  type ThreePostProcessing,
} from '../post-processing.js';
import type { ThreeObject3DLike } from '../scene/thin-scene-sync.js';
import {
  compileTslPostGraph,
  ForgeaxWGSLNodeBuilder,
  PostFeatureAdapter,
  TSL_POST_FEATURE_NAME,
  TSL_TEMPLATE_DISK_CACHE_VERSION,
} from '../tsl/index.js';

function makeMockBackend(): ThinAssetBackend & {
  texUploads: number;
  geomUploads: number;
  matUploads: number;
} {
  let nextId = 1;
  return {
    texUploads: 0,
    geomUploads: 0,
    matUploads: 0,
    uploadTexture(_tex, existingId) {
      this.texUploads += 1;
      return { textureId: existingId ?? nextId++, reallocated: false };
    },
    uploadGeometry(_geom, existingId) {
      this.geomUploads += 1;
      return existingId ?? nextId++;
    },
    uploadMaterial(_mat, existingId) {
      this.matUploads += 1;
      return existingId ?? nextId++;
    },
  };
}

function makeObject(id: number, x = 0, children: ThreeObject3DLike[] = []): ThreeObject3DLike {
  const mat = new Float32Array(16);
  mat[0] = 1;
  mat[5] = 1;
  mat[10] = 1;
  mat[15] = 1;
  mat[12] = x;
  return {
    id,
    visible: true,
    children,
    matrixWorld: { elements: mat },
    isMesh: children.length === 0,
    geometry: { uuid: `g-${id}`, attributes: { position: { version: 1, count: 3, itemSize: 3 } } },
    material: { uuid: `m-${id}`, version: 1, type: 'MeshStandardMaterial' },
  };
}

describe('Stage 3 packages/three thin-adapter architecture', () => {
  it('ThinThreeAssetBridge syncs shared dynamic texture once per frame with 0 cascading material rebuilds', () => {
    const backend = makeMockBackend();
    const bridge = new ThinThreeAssetBridge(backend);

    const sharedTex: ThreeTextureLike = {
      uuid: 'shared-dyn-tex',
      version: 1,
      flipY: true,
      image: { width: 256, height: 256 },
    };
    const matA = { uuid: 'mat-a', version: 1, map: sharedTex };
    const matB = { uuid: 'mat-b', version: 1, map: sharedTex };

    bridge.beginFrame();
    bridge.ensureMaterial(matA);
    bridge.ensureMaterial(matB);
    expect(backend.texUploads).toBe(1);
    expect(backend.matUploads).toBe(2);

    bridge.beginFrame();
    sharedTex.version += 1;
    bridge.ensureMaterial(matA);
    bridge.ensureMaterial(matB);
    expect(backend.texUploads).toBe(2);
    expect(backend.matUploads).toBe(2);

    bridge.beginFrame();
    sharedTex.image = { width: 512, height: 512 };
    sharedTex.version += 1;
    bridge.ensureMaterial(matA);
    bridge.ensureMaterial(matB);
    expect(backend.texUploads).toBe(3);
    expect(backend.matUploads).toBe(4);
  });

  it('ForgeaxWGSLNodeBuilder skips compilation for standard materials and compiles real TSL NodeMaterials into SURFACE_HOST_WGSL', () => {
    const builder = new ForgeaxWGSLNodeBuilder();

    const std = new MeshStandardMaterial({ color: 0xff0000 });
    const stdRes = builder.compileMaterial(std as unknown as Record<string, unknown>);
    expect(stdRes.mode).toBe('builtin-standard');
    expect(builder.cacheSize).toBe(0);

    const nodeMat = new MeshStandardNodeMaterial();
    const tint = uniform(color(0.2, 0.7, 0.9));
    const dynTex = new DataTexture(new Uint8Array([255, 128, 64, 255]), 1, 1);
    nodeMat.colorNode = mix(
      tint,
      texture(dynTex, uv()).rgb,
      sin(time.add(uv().x)).mul(0.5).add(0.5),
    ) as never;
    nodeMat.roughnessNode = uniform(0.35) as never;
    const res1 = builder.compileMaterial(nodeMat as unknown as Record<string, unknown>);
    expect(res1.mode).toBe('surface-wgsl');
    expect(res1.compiled?.wgsl).toContain('fn eval_surface(in_v: SurfaceVertexInput)');
    expect(res1.compiled?.wgsl).toContain('mix(');
    expect(res1.compiled?.wgsl).toContain('sin(');
    expect(res1.compiled?.wgsl).toContain('fn shade_surface_direct_ldr(');
    expect(res1.liveTextures).toEqual([dynTex]);
    expect(res1.uniforms.length).toBeGreaterThan(0);
    expect(res1.redirectedGlobals.length).toBeGreaterThan(0);
    expect(builder.cacheSize).toBe(1);

    const res2 = builder.compileMaterial(nodeMat as unknown as Record<string, unknown>);
    expect(res2).toBe(res1);
  });

  it('redirects u_view globals with 0 CPU repack and persists TSL_TEMPLATE_DISK_CACHE_VERSION bundles', async () => {
    expect(TSL_TEMPLATE_DISK_CACHE_VERSION).toBe(28);
    const diskCacheMod = await import('../tsl/disk-cache.js');
    expect(diskCacheMod.TSL_TEMPLATE_DISK_CACHE_VERSION).toBe(TSL_TEMPLATE_DISK_CACHE_VERSION);
    let persisted: string | null = null;
    const store = {
      load: () => persisted,
      save: (payload: string) => {
        persisted = payload;
      },
    };
    const b1 = new ForgeaxWGSLNodeBuilder(store);
    const animMat = new MeshStandardNodeMaterial();
    animMat.colorNode = vec3(
      sin(time.add(deltaTime)).mul(0.5).add(0.5),
      float(frameId).mul(0.01).add(cameraNear).div(cameraFar),
      cameraPosition.x.add(viewportUV.x).add(screenUV.y).div(screenSize.x),
    ) as never;
    const r1 = b1.compileMaterial(animMat as unknown as Record<string, unknown>);
    expect(r1.requiresPerFrameCpuRepack).toBe(false);
    expect(r1.kernelPlan?.requiresPerFrameCpuRepack).toBe(false);
    expect(r1.redirectedGlobals).toEqual(
      expect.arrayContaining(['time', 'deltaTime', 'frameId', 'cameraPosition', 'cameraNear']),
    );
    expect(r1.kernelPlan?.surfaceWgsl).toContain('u_view.frame_time_viewport.x');
    expect(b1.flushCache()).toBe(true);
    expect(b1.flushCache()).toBe(false);

    const parsed = JSON.parse(persisted ?? '{}') as { v: number; entries: Record<string, unknown> };
    expect(parsed.v).toBe(TSL_TEMPLATE_DISK_CACHE_VERSION);
    expect(Object.keys(parsed.entries).length).toBe(1);

    const b2 = new ForgeaxWGSLNodeBuilder(store);
    const r2 = b2.compileMaterial(
      Object.assign(new MeshStandardNodeMaterial(), { colorNode: animMat.colorNode }) as never,
    );
    expect(r2.kernelPlan?.shaderKey).toBe(r1.kernelPlan?.shaderKey);

    persisted = JSON.stringify({ v: TSL_TEMPLATE_DISK_CACHE_VERSION - 1, entries: parsed.entries });
    const bMismatch = new ForgeaxWGSLNodeBuilder(store);
    expect(bMismatch.flushCache()).toBe(false);
  });

  it('preserves MaterialReferenceNode, non-mergeable texture slots, Reverse-Z depth, and standalone/PBR routing', () => {
    const builder = new ForgeaxWGSLNodeBuilder();
    const texA = new DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
    texA.wrapS = RepeatWrapping;
    texA.minFilter = NearestFilter;
    texA.magFilter = NearestFilter;
    const texB = new DataTexture(new Uint8Array([0, 255, 0, 255]), 1, 1);

    const physMat = new MeshPhysicalNodeMaterial() as unknown as Record<string, unknown>;
    physMat.map = texA;
    physMat.tintColor = new Color(0.25, 0.5, 0.75);
    physMat.toneMapped = false;
    const nonMergeTex = texture(texB, uv());
    Reflect.set(nonMergeTex, '_mergeable', false);
    const matMapTex = materialReference('map', 'texture') as unknown as ReturnType<typeof texture>;
    physMat.colorNode = matMapTex.rgb
      .mul(materialReference('tintColor', 'color'))
      .add(nonMergeTex.rgb)
      .mul(viewportDepthTexture(screenUV));
    physMat.clearcoatNode = float(0.8);
    physMat.clearcoatRoughnessNode = float(0.2);
    physMat.maskNode = uv().x.sub(0.25);
    physMat.positionNode = positionLocal.add(vec3(0, 0.1, 0));

    const pbrRes = builder.compileMaterial(physMat);
    expect(pbrRes.mode).toBe('surface-wgsl');
    expect(pbrRes.requiresPerFrameCpuRepack).toBe(false);
    expect(pbrRes.kernelPlan?.usesViewportDepth).toBe(true);
    expect(pbrRes.kernelPlan?.shadowHasFragment).toBe(true);
    expect(pbrRes.kernelPlan?.shadowWgsl).toContain('fn fs_shadow(');
    expect(pbrRes.kernelPlan?.gbufferWgsl).toContain('_fx_tsl_cc');
    expect(pbrRes.kernelPlan?.surfaceWgsl).toContain('1.0 - textureLoad(');
    expect(pbrRes.kernelPlan?.textureSlots.length).toBe(3);

    const packed1 = pbrRes.kernelPlan?.packExtraUniforms(physMat) ?? new Float32Array();
    physMat.tintColor = new Color(0.9, 0.1, 0.2);
    const packed2 = pbrRes.kernelPlan?.packExtraUniforms(physMat) ?? new Float32Array();
    expect(Array.from(packed2)).not.toEqual(Array.from(packed1));

    const unlit = new MeshBasicNodeMaterial();
    unlit.fragmentNode = vec4(0.3, 0.6, 0.9, 1.0) as never;
    const unlitRes = builder.compileMaterial(unlit as unknown as Record<string, unknown>);
    expect(unlitRes.mode).toBe('standalone-wgsl');
    expect(unlitRes.compiled).toBeUndefined();
    expect(unlitRes.standaloneWgsl).toContain('@fragment');
    expect(unlitRes.kernelPlan?.gbufferWgsl).toBeUndefined();
  });

  it('compiles PostProcessing / RenderPipeline graphs and installs isolated RenderPath passes via PostFeatureAdapter', () => {
    const mainScene = new Scene();
    const isoScene = new Scene();
    const cam = new PerspectiveCamera(60, 1, 0.1, 100);
    const mainPass = pass(mainScene, cam);
    const isoPass = pass(isoScene, cam);
    const depthTex = mainPass.getTextureNode('depth');
    const normTex = mainPass.getTextureNode('normal');
    const velTex = mainPass.getTextureNode('velocity');
    const aoStage = ao(depthTex, normTex, cam);
    const rttStage = rtt(
      vec4(mainPass.getTextureNode('output').rgb.add(isoPass.getTextureNode('output').rgb), 1.0),
    );
    const bloomStage = bloom(rttStage, 0.5, 0.4, 0.8);
    const outExpr = fxaa(
      vec4(
        rttStage.rgb.mul(aoStage.getTextureNode().r).add(bloomStage.rgb).add(velTex.rgb.mul(0.01)),
        1.0,
      ),
    );

    const plan = compileTslPostGraph(outExpr, {
      outputColorTransform: true,
      toneMapping: NoToneMapping,
    });
    expect(plan).toBeDefined();
    expect(plan?.usesDepth).toBe(true);
    expect(plan?.usesGBuffer).toBe(true);
    expect(plan?.usesVelocity).toBe(true);
    expect(plan?.fxaa).toBe(true);
    expect(plan?.ao).toBeDefined();
    expect(plan?.bloom).toEqual({ intensity: 0.5, radius: 0.4, threshold: 0.8 });
    expect(plan?.isolatedScenePasses.length).toBe(1);
    expect(plan?.passes.some((p) => p.usesDepth && Boolean(p.wgslMsaa))).toBe(true);

    const adapter = new PostFeatureAdapter();
    expect(adapter.id).toBe(TSL_POST_FEATURE_NAME);
    const syncOn = adapter.sync(plan, cam, NoToneMapping, 1.2);
    expect(syncOn).toEqual({ enabled: true, topologyChanged: true });

    const renderPathPasses: RenderPathPassRecord[] = [];
    adapter.renderPathFeature.setup({
      pipelineKind: 'desktop-forward',
      width: 64,
      height: 64,
      frameIndex: 1,
      elapsedSeconds: 0.1,
      resources: {},
      graph: { addPass: (p) => renderPathPasses.push(p) },
    });
    expect(renderPathPasses.length).toBe(plan?.passes.length);
    expect(renderPathPasses.at(-1)?.writes).toEqual(['outputColor']);
    for (const p of renderPathPasses) p.execute?.();

    let capturedPost: ThreePostProcessing | undefined;
    let disposed = false;
    const host: PostRendererHostLike = {
      toneMapping: NoToneMapping,
      toneMappingExposure: 1.5,
      [activeThreePostProcessing]: undefined,
      render(_s, _c) {
        capturedPost = this[activeThreePostProcessing];
      },
      [disposeThreePostProcessing]() {
        disposed = true;
      },
    };
    const pipeline = new PostProcessing(host, outExpr);
    expect(pipeline).toBeInstanceOf(RenderPipeline);
    pipeline.render();
    expect(capturedPost?.postPlan?.key).toBe(plan?.key);
    expect(host[activeThreePostProcessing]).toBeUndefined();

    let symPayload: ThreePostProcessing | undefined;
    const symHost: PostRendererHostLike = {
      [renderThreePostProcessing](_s, _c, post) {
        symPayload = post;
      },
    };
    new RenderPipeline(symHost, outExpr).render();
    expect(symPayload?.fxaa).toBe(true);

    pipeline.dispose();
    expect(disposed).toBe(true);
    adapter.dispose();
    expect(adapter.kernelFeature.enabled).toBe(false);
  });

  it('ThinRendererFacade binds matrixWorld to NativeSlab, detaches on free, skips static subtrees, and runs 1-Pass TBDR RenderPath', () => {
    const backend = makeMockBackend();
    let flushedCount = 0;
    const facade = new ThinRendererFacade({
      pipelineKind: 'mobile-1pass-forward',
      fusedNativeUiBg: true,
      assetBackend: backend,
      transformFlushTarget: {
        setTransforms(_ids, _mats, count) {
          flushedCount = count;
        },
      },
    });

    const staticLeaf = makeObject(2, 42);
    const staticGroup = makeObject(1, 0, [staticLeaf]);
    const dynamicLeaf = makeObject(3, 5);
    const root = makeObject(0, 0, [staticGroup, dynamicLeaf]);
    facade.sceneSync.setStaticSubtree(staticGroup, true);

    const passes: RenderPathPassRecord[] = [];
    const r1 = facade.renderFrame(root, { addPass: (p) => passes.push(p) }, 0.016);
    expect(r1.syncStats.registeredRenderables).toBe(2);
    expect(flushedCount).toBe(2);
    expect(passes.map((p) => p.id)).toEqual(['standard-forward-direct', 'vello-native-ui-fused']);

    const boundElements = dynamicLeaf.matrixWorld.elements;
    expect(boundElements).toBeInstanceOf(Float32Array);
    expect(boundElements[12]).toBe(5);

    const r2 = facade.renderFrame(root, { addPass() {} }, 0.032);
    expect(r2.syncStats.skippedStaticSubtrees).toBe(1);
    expect(r2.syncStats.visitedNodes).toBe(2);

    (root.children as ThreeObject3DLike[]).pop();
    facade.renderFrame(root, { addPass() {} }, 0.048);
    expect(dynamicLeaf.matrixWorld.elements).not.toBe(boundElements);
    expect(dynamicLeaf.matrixWorld.elements[12]).toBe(5);
  });
});
