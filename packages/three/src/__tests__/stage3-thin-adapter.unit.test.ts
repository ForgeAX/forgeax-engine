import type { SrpPassRecord } from '@forgeax/engine-render-kernel';
import { MeshStandardNodeMaterial } from 'three/src/materials/nodes/NodeMaterials.js';
import { DataTexture, MeshStandardMaterial } from 'three/src/Three.Core.js';
import { color, mix, sin, texture, time, uniform, uv } from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import {
  type ThinAssetBackend,
  ThinThreeAssetBridge,
  type ThreeTextureLike,
} from '../assets/thin-asset-bridge.js';
import { ThinRendererFacade } from '../facade/thin-renderer-facade.js';
import type { ThreeObject3DLike } from '../scene/thin-scene-sync.js';
import { ForgeaxWGSLNodeBuilder } from '../tsl/forgeax-wgsl-node-builder.js';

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

    // Frame 2: in-place pixel update on sharedTex (same dimensions & sampler).
    bridge.beginFrame();
    sharedTex.version += 1;
    bridge.ensureMaterial(matA);
    bridge.ensureMaterial(matB);
    // Texture uploaded ONLY ONCE across both materials; 0 material rebuilds!
    expect(backend.texUploads).toBe(2);
    expect(backend.matUploads).toBe(2);

    // Frame 3: structural resize increments gpuGeneration and rebuilds both materials.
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
    // Must contain REAL WGSLNodeBuilder-compiled TSL expressions (mix/sin/textureLoad), NOT a constant stub!
    expect(res1.compiled?.wgsl).toContain('fn eval_surface(in_v: SurfaceVertexInput)');
    expect(res1.compiled?.wgsl).toContain('mix(');
    expect(res1.compiled?.wgsl).toContain('sin(');
    expect(res1.compiled?.wgsl).toContain('textureLoad(');
    expect(res1.compiled?.wgsl).toContain('fn shade_surface_direct_ldr(');
    expect(res1.liveTextures).toEqual([dynTex]);
    expect(res1.uniforms.length).toBeGreaterThan(0);
    expect(res1.redirectedGlobals.length).toBeGreaterThan(0);
    expect(builder.cacheSize).toBe(1);

    // Cache hit on unchanged material version.
    const res2 = builder.compileMaterial(nodeMat as unknown as Record<string, unknown>);
    expect(res2).toBe(res1);
  });

  it('ThinRendererFacade binds matrixWorld to NativeSlab, detaches on free, skips static subtrees, and runs 1-Pass TBDR SRP', () => {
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

    const passes: SrpPassRecord[] = [];
    const r1 = facade.renderFrame(root, { addPass: (p) => passes.push(p) }, 0.016);
    expect(r1.syncStats.registeredRenderables).toBe(2);
    expect(flushedCount).toBe(2);
    expect(passes.map((p) => p.id)).toEqual(['standard-forward-direct', 'vello-native-ui-fused']);

    // Verify zero-copy slab binding on dynamicLeaf.
    const boundElements = dynamicLeaf.matrixWorld.elements;
    expect(boundElements).toBeInstanceOf(Float32Array);
    expect(boundElements[12]).toBe(5);

    // Frame 2: staticGroup is skipped cleanly (0 walk inside frozen subtree).
    const r2 = facade.renderFrame(root, { addPass() {} }, 0.032);
    expect(r2.syncStats.skippedStaticSubtrees).toBe(1);
    expect(r2.syncStats.visitedNodes).toBe(2); // root + dynamicLeaf only

    // Remove dynamicLeaf -> detach-on-free gives it an independent Float32Array(16) copy.
    (root.children as ThreeObject3DLike[]).pop();
    facade.renderFrame(root, { addPass() {} }, 0.048);
    expect(dynamicLeaf.matrixWorld.elements).not.toBe(boundElements);
    expect(dynamicLeaf.matrixWorld.elements[12]).toBe(5);
  });
});
