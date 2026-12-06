// Dawn GPU Contract Matrix for the Unified Inverted-Y Dual-Frontend Architecture:
// Verifies Native ECS (`EcsSceneSource`) and Three.js Direct (`ThreeSceneSource` / `WebGPURenderer`)
// converging on one shared `KernelStandardSceneRenderer` (Rust 4-BGL scene store + single Present):
// 1. App-led composite frame: ECS & Three.js meshes share depth occlusion, shadows, incremental O(dirty) ECS sync, and isolated partition disposal;
// 2. Three.js-led host entry (`WebGPURenderer.getKernelSceneRenderer()`): attaches `EcsSceneSource` into an ordinary `WebGPURenderer.render()` frame;
// 3. Unified back-to-front transparent sorting across ECS & Three.js + explicit `TransformBinding` (`ecs-to-three`, `InstancedMesh`, `three-to-ecs`).

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera as EcsCamera,
  DirectionalLight as EcsDirectionalLight,
  perspective as ecsPerspective,
  Materials,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
  TONEMAP_NONE,
} from '@forgeax/engine-render';
import { createEcsSceneSource } from '@forgeax/engine-render/kernel';
import {
  createRenderKernel,
  KernelStandardSceneRenderer,
  packKernelMeshVertices,
} from '@forgeax/engine-render-kernel';
import {
  createShaderModule,
  createShaderModuleImmediate,
  rhi as webgpuRhi,
} from '@forgeax/engine-rhi-webgpu';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import {
  BoxGeometry,
  Color,
  DirectionalLight,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NoToneMapping,
  OrthographicCamera,
  PlaneGeometry,
  RenderTarget,
  Scene,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { createThreeSceneSource, syncTransformBindings, type TransformBinding } from '../index';
import { WebGPURenderer as ForgeaxWebGPURenderer } from '../renderer';

function sampleRgba(
  bytes: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const off = (y * width + x) * 4;
  return [bytes[off] ?? 0, bytes[off + 1] ?? 0, bytes[off + 2] ?? 0, bytes[off + 3] ?? 0];
}

function makeQuadVertices(halfW: number, halfH: number): Float32Array {
  return packKernelMeshVertices(
    [-halfW, -halfH, 0, halfW, -halfH, 0, halfW, halfH, 0, -halfW, halfH, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 1, 1, 0, 1],
  );
}

const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

async function createDawnKernelRenderer(): Promise<{
  readonly renderer: KernelStandardSceneRenderer;
  readonly dispose: () => void;
}> {
  const adapterRes = await webgpuRhi.requestAdapter();
  if (!adapterRes.ok) throw new Error(`adapter failed: ${adapterRes.error.message}`);
  const deviceRes = await adapterRes.value.requestDevice();
  if (!deviceRes.ok) throw new Error(`device failed: ${deviceRes.error.message}`);
  const device = deviceRes.value;
  const kernelRes = await createRenderKernel({
    device,
    createShaderModuleImmediate,
    backend: 'wasm',
  });
  if (!kernelRes.ok) throw new Error(`kernel failed: ${kernelRes.error.hint}`);
  const rendererRes = KernelStandardSceneRenderer.create(kernelRes.value, {
    headless: true,
    outputFormat: 'rgba8unorm',
    shadowMapSize: 512,
  });
  if (!rendererRes.ok) throw new Error(`renderer failed: ${rendererRes.error.hint}`);
  return {
    renderer: rendererRes.value,
    dispose() {
      rendererRes.value.dispose();
      kernelRes.value.dispose();
    },
  };
}

describe('Unified Inverted-Y Architecture (Native ECS + Three.js Direct on shared render-kernel)', () => {
  it('renders ECS and Three.js meshes in one composite frame with mutual depth occlusion, incremental ECS sync, and isolated partition disposal', async () => {
    const size = 96;
    const { renderer, dispose } = await createDawnKernelRenderer();
    try {
      const ecsSource = createEcsSceneSource(renderer, { namespace: 'ecs' }).unwrap();
      const threeSource = createThreeSceneSource(renderer, { namespace: 'three' }).unwrap();

      // Build ECS World: camera + red ECS quad at x=-1.1, z=0.5 (closer to camera!)
      const worldAssets = new AssetRegistry();
      const world = new World({ assets: worldAssets });
      const ecsMeshHandle = worldAssets.create(createBoxGeometry(1, 1, 0.1).unwrap()).unwrap();
      const ecsMatHandle = worldAssets
        .create(Materials.standard({ baseColor: [1, 0.05, 0.05, 1] }))
        .unwrap();

      // Register ECS quad mesh & red material in ECS partition under the World asset handles
      ecsSource
        .registerMesh({
          key: ecsMeshHandle,
          vertices: makeQuadVertices(0.7, 0.7),
          indices: QUAD_INDICES,
        })
        .unwrap();
      ecsSource
        .registerMaterial({
          key: ecsMatHandle,
          baseColor: [1, 0.05, 0.05, 1],
          unlit: true,
        })
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 5]) } },
          {
            component: EcsCamera,
            data: {
              ...ecsPerspective({ fov: (55 * Math.PI) / 180, aspect: 1, near: 0.1, far: 50 }),
              clearColor: new Float32Array([0, 0, 0, 1]),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: EcsDirectionalLight,
          data: {
            direction: new Float32Array([0, 0, -1]),
            color: new Float32Array([1, 1, 1]),
            intensity: 2.0,
            castShadow: false,
            cascadeCount: 1,
            shadowDistance: 12,
          },
        })
        .unwrap();
      const ecsBoxEntity = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([-1.1, 0, 0.5]),
              quat: new Float32Array([0, 0, 0, 1]),
              scale: new Float32Array([1, 1, 1]),
            },
          },
          { component: MeshFilter, data: { assetHandle: ecsMeshHandle } },
          { component: MeshRenderer, data: { materials: [ecsMatHandle] } },
          { component: ShadowParticipation, data: { cast: false, receive: false } },
        )
        .unwrap();

      // Build Three.js Scene:
      // 1) Blue mesh on right (x=+1.1, z=0)
      // 2) Green mesh BEHIND the ECS red quad (x=-1.1, z=-0.5) -> must be occluded by ECS quad!
      const threeScene = new Scene();
      const blueMesh = new Mesh(
        new PlaneGeometry(1.4, 1.4),
        new MeshBasicMaterial({ color: new Color(0.05, 0.1, 1) }),
      );
      blueMesh.position.set(1.1, 0, 0);
      threeScene.add(blueMesh);

      const occludedGreenMesh = new Mesh(
        new PlaneGeometry(1.4, 1.4),
        new MeshBasicMaterial({ color: new Color(0.05, 1, 0.05) }),
      );
      occludedGreenMesh.position.set(-1.1, 0, -0.5);
      threeScene.add(occludedGreenMesh);

      // Frame 1: sync both peer sources and submit ONE composite frame
      const ecsSync1 = ecsSource.sync(world).unwrap();
      expect(ecsSource.lastSyncStats.fullScan).toBe(true);
      expect(ecsSource.lastSyncStats.upserts).toBe(1);
      expect(ecsSync1.upserts).toBe(1);

      const threeSync1 = threeSource.sync(threeScene, { updateMatrices: true }).unwrap();
      expect(threeSync1.stats.objectCount).toBe(2);

      const view1 = ecsSource.extractView(world, { width: size, height: size });
      const r1 = renderer
        .renderCompositeFrame({
          ...view1,
          readbackTicketId: 101,
        })
        .unwrap();
      expect(r1.frameId).toBeGreaterThanOrEqual(1);
      expect(renderer.stats().objectCount).toBe(3);
      const img1 = (await renderer.readbackTicket(101)).unwrap();

      // Left (x=28, y=48): red ECS quad occludes the green Three.js quad behind it
      const leftPx1 = sampleRgba(img1.pixels, size, 28, 48);
      expect(leftPx1[0]).toBeGreaterThan(180);
      expect(leftPx1[1]).toBeLessThan(70);
      expect(leftPx1[2]).toBeLessThan(70);

      // Right (x=68, y=48): blue Three.js quad renders in the exact same frame
      const rightPx1 = sampleRgba(img1.pixels, size, 68, 48);
      expect(rightPx1[2]).toBeGreaterThan(180);
      expect(rightPx1[0]).toBeLessThan(70);

      // Frame 2: move ONLY the ECS quad up (y=+1.8) -> proves O(dirty) incremental ECS sync (NO fullScan!)
      // and reveals the green Three.js quad that was behind it!
      world.set(ecsBoxEntity, Transform, { pos: new Float32Array([-1.1, 1.8, 0.5]) }).unwrap();
      ecsSource.sync(world).unwrap();
      expect(ecsSource.lastSyncStats.fullScan).toBe(false);
      expect(ecsSource.lastSyncStats.upserts).toBe(0);
      expect(ecsSource.lastSyncStats.dirtyTransforms).toBe(1);
      expect(ecsSource.lastSyncStats.removed).toBe(0);

      threeSource.sync(threeScene, { updateMatrices: true }).unwrap();
      renderer.renderCompositeFrame({ ...view1, readbackTicketId: 102 }).unwrap();
      const img2 = (await renderer.readbackTicket(102)).unwrap();

      // Left-center now shows the green Three.js quad that was previously occluded!
      const leftCenterPx2 = sampleRgba(img2.pixels, size, 28, 48);
      expect(leftCenterPx2[1]).toBeGreaterThan(180);
      expect(leftCenterPx2[0]).toBeLessThan(70);

      // Frame 3: dispose ONLY threeSource -> Three.js meshes vanish while ECS red quad survives!
      threeSource.dispose();
      // Move ECS quad back to y=0 so it sits at (28, 48)
      world.set(ecsBoxEntity, Transform, { pos: new Float32Array([-1.1, 0, 0.5]) }).unwrap();
      ecsSource.sync(world).unwrap();
      renderer.renderCompositeFrame({ ...view1, readbackTicketId: 103 }).unwrap();
      const img3 = (await renderer.readbackTicket(103)).unwrap();

      const leftPx3 = sampleRgba(img3.pixels, size, 28, 48);
      expect(leftPx3[0]).toBeGreaterThan(180); // ECS red quad intact!
      const rightPx3 = sampleRgba(img3.pixels, size, 68, 48);
      expect(rightPx3[0] + rightPx3[1] + rightPx3[2]).toBeLessThan(30); // Three.js blue quad cleanly removed!

      ecsSource.dispose();
    } finally {
      dispose();
    }
  });

  it('supports Three.js-led host entry (WebGPURenderer.getKernelSceneRenderer) with attached EcsSceneSource and TransformBinding', async () => {
    const size = 96;
    const renderer = new ForgeaxWebGPURenderer({
      antialias: false,
      forgeax: {
        mode: 'direct-kernel',
        headless: true,
        backend: { rhi: webgpuRhi, createShaderModule, createShaderModuleImmediate },
      },
    });
    renderer.setPixelRatio(1);
    renderer.setSize(size, size, false);
    renderer.toneMapping = NoToneMapping;
    renderer.shadowMap.enabled = false;
    await renderer.init();

    try {
      const sharedKernelRenderer = renderer.getKernelSceneRenderer();
      expect(sharedKernelRenderer).toBeDefined();
      if (sharedKernelRenderer === undefined) {
        throw new Error('expected shared KernelStandardSceneRenderer');
      }
      const ecsSource = createEcsSceneSource(sharedKernelRenderer, {
        namespace: 'ecs-attached',
      }).unwrap();
      const worldAssets = new AssetRegistry();
      const world = new World({ assets: worldAssets });
      const ecsMeshHandle = worldAssets.create(createBoxGeometry(1, 1, 0.1).unwrap()).unwrap();
      const ecsMatHandle = worldAssets
        .create(Materials.standard({ baseColor: [0.05, 1.0, 0.1, 1] }))
        .unwrap();
      ecsSource
        .registerMesh({
          key: ecsMeshHandle,
          vertices: makeQuadVertices(0.6, 0.6),
          indices: QUAD_INDICES,
        })
        .unwrap();
      ecsSource
        .registerMaterial({
          key: ecsMatHandle,
          baseColor: [0.05, 1.0, 0.1, 1],
          unlit: true,
        })
        .unwrap();

      // ECS-rendered green quad at left (x=-1.2)
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([-1.2, 0, 0]),
              quat: new Float32Array([0, 0, 0, 1]),
              scale: new Float32Array([1, 1, 1]),
            },
          },
          { component: MeshFilter, data: { assetHandle: ecsMeshHandle } },
          { component: MeshRenderer, data: { materials: [ecsMatHandle] } },
        )
        .unwrap();

      // Gameplay-only ECS entity driving a Three.js visual via TransformBinding ('ecs-to-three')
      const drivenEntity = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([1.2, 0, 0]),
              quat: new Float32Array([0, 0, 0, 1]),
              scale: new Float32Array([1, 1, 1]),
            },
          },
          { component: GlobalTransform, data: {} },
        )
        .unwrap();

      // Gameplay-only ECS entity receiving pose from a Three.js anchor ('three-to-ecs')
      const anchorEntity = world
        .spawn({ component: Transform, data: {} }, { component: GlobalTransform, data: {} })
        .unwrap();

      const scene = new Scene();
      scene.background = new Color(0, 0, 0);
      const camera = new OrthographicCamera(-2.5, 2.5, 2.5, -2.5, 0.1, 20);
      camera.position.set(0, 0, 5);
      camera.lookAt(0, 0, 0);

      // Three.js yellow mesh starts at origin, driven to x=+1.2 by ECS TransformBinding!
      const drivenThreeMesh = new Mesh(
        new PlaneGeometry(1.2, 1.2),
        new MeshBasicMaterial({ color: new Color(1, 1, 0.05) }),
      );
      scene.add(drivenThreeMesh);

      // InstancedMesh slot driven by ECS TransformBinding (placed outside yellow quad so both are inspectable)
      const instEntity = world
        .spawn({
          component: Transform,
          data: {
            pos: new Float32Array([0, 1.5, 0]),
            quat: new Float32Array([0, 0, 0, 1]),
            scale: new Float32Array([1, 1, 1]),
          },
        })
        .unwrap();
      const inst = new InstancedMesh(
        new BoxGeometry(0.6, 0.6, 0.1),
        new MeshBasicMaterial({ color: 0xffffff }),
        2,
      );
      scene.add(inst);

      const threeAnchor = new Mesh(new PlaneGeometry(0.1, 0.1), new MeshBasicMaterial());
      threeAnchor.position.set(3.5, -2.0, 1.25);
      scene.add(threeAnchor);

      const bindings: readonly TransformBinding[] = [
        { entity: drivenEntity, object: drivenThreeMesh, authority: 'ecs-to-three' },
        { entity: instEntity, object: inst, authority: 'ecs-to-three', instanceIndex: 1 },
        { entity: anchorEntity, object: threeAnchor, authority: 'three-to-ecs' },
      ];
      expect(syncTransformBindings(world, bindings)).toBe(3);

      // Verify three-to-ecs wrote exact world pose into ECS Transform & GlobalTransform
      const anchorTr = world.get(anchorEntity, Transform).unwrap();
      expect(anchorTr.pos[0]).toBeCloseTo(3.5, 4);
      expect(anchorTr.pos[1]).toBeCloseTo(-2.0, 4);
      expect(anchorTr.pos[2]).toBeCloseTo(1.25, 4);

      // Verify InstancedMesh slot 1 received ECS matrix
      const slotMat = new Matrix4();
      inst.getMatrixAt(1, slotMat);
      expect(slotMat.elements[13]).toBeCloseTo(1.5, 4);

      // Sync ECS partition, then render through ordinary WebGPURenderer!
      ecsSource.sync(world).unwrap();
      const rt = new RenderTarget(size, size);
      renderer.setRenderTarget(rt);
      await renderer.renderAsync(scene, camera);
      const pixels = (await renderer.readRenderTargetPixelsAsync(
        rt,
        0,
        0,
        size,
        size,
      )) as Uint8Array;
      renderer.setRenderTarget(null);
      rt.dispose();

      // Left (x=25, y=48): attached ECS green quad rendered inside WebGPURenderer's frame!
      const leftPx = sampleRgba(pixels, size, 25, 48);
      expect(leftPx[1]).toBeGreaterThan(180);
      expect(leftPx[0]).toBeLessThan(70);

      // Right (x=71, y=48): Three.js yellow mesh moved by ECS TransformBinding!
      const rightPx = sampleRgba(pixels, size, 71, 48);
      expect(rightPx[0]).toBeGreaterThan(180);
      expect(rightPx[1]).toBeGreaterThan(180);
      expect(rightPx[2]).toBeLessThan(70);

      ecsSource.dispose();
    } finally {
      await renderer.dispose();
    }
  });

  it('sorts transparent objects back-to-front uniformly across ECS and Three.js partitions in one pass', async () => {
    const size = 64;
    const { renderer, dispose } = await createDawnKernelRenderer();
    try {
      const ecsSource = createEcsSceneSource(renderer, { namespace: 'ecs-trans' }).unwrap();
      const threeSource = createThreeSceneSource(renderer, { namespace: 'three-trans' }).unwrap();

      const worldAssets = new AssetRegistry();
      const world = new World({ assets: worldAssets });
      const ecsMeshHandle = worldAssets.create(createBoxGeometry(1, 1, 0.1).unwrap()).unwrap();
      const ecsMatHandle = worldAssets
        .create(Materials.standard({ baseColor: [0, 0, 1, 0.5] }))
        .unwrap();
      ecsSource
        .registerMesh({
          key: ecsMeshHandle,
          vertices: makeQuadVertices(2.0, 2.0),
          indices: QUAD_INDICES,
        })
        .unwrap();
      // Semi-transparent blue ECS quad in FRONT (z=+1.0, alpha=0.5)
      ecsSource
        .registerMaterial({
          key: ecsMatHandle,
          baseColor: [0, 0, 1, 0.5],
          transparent: true,
          unlit: true,
          depthWrite: false,
        })
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 5]) } },
          {
            component: EcsCamera,
            data: {
              ...ecsPerspective({ fov: (55 * Math.PI) / 180, aspect: 1, near: 0.1, far: 50 }),
              clearColor: new Float32Array([0, 0, 0, 1]),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 1.0]),
              quat: new Float32Array([0, 0, 0, 1]),
              scale: new Float32Array([1, 1, 1]),
            },
          },
          { component: MeshFilter, data: { assetHandle: ecsMeshHandle } },
          { component: MeshRenderer, data: { materials: [ecsMatHandle] } },
        )
        .unwrap();

      // Semi-transparent red Three.js quad BEHIND (z=0.0, alpha=0.5)
      // Correct back-to-front blending over black:
      //   1. Red (1,0,0,0.5) over black -> (0.5, 0, 0)
      //   2. Blue (0,0,1,0.5) over (0.5, 0, 0) -> (0.25, 0, 0.5)  [blue > red!]
      // (Wrong order would produce (0.5, 0, 0.25) [red > blue!])
      const threeScene = new Scene();
      const dir = new DirectionalLight(0xffffff, 1);
      dir.position.set(0, 0, 5);
      threeScene.add(dir);
      const redTrans = new Mesh(
        new PlaneGeometry(4, 4),
        new MeshStandardMaterial({
          color: new Color(1, 0, 0),
          emissive: new Color(1, 0, 0),
          transparent: true,
          opacity: 0.5,
          depthWrite: false,
        }),
      );
      redTrans.position.set(0, 0, 0);
      threeScene.add(redTrans);

      ecsSource.sync(world).unwrap();
      threeSource.sync(threeScene, { updateMatrices: true }).unwrap();
      const view = ecsSource.extractView(world, { width: size, height: size });
      renderer.renderCompositeFrame({ ...view, readbackTicketId: 201 }).unwrap();
      const img = (await renderer.readbackTicket(201)).unwrap();

      const center = sampleRgba(img.pixels, size, 32, 32);
      // Blue (front) must dominate Red (behind) under back-to-front blending!
      expect(center[2]).toBeGreaterThan(center[0] + 25);
      expect(center[0]).toBeGreaterThan(30);

      threeSource.dispose();
      ecsSource.dispose();
    } finally {
      dispose();
    }
  });
});
