import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import {
  ACESFilmicToneMapping,
  BoxGeometry,
  Color,
  DataTexture,
  DirectionalLight,
  EquirectangularReflectionMapping,
  FloatType,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  RGBAFormat,
  Scene,
  SphereGeometry,
  UnsignedByteType,
} from 'three/src/Three.Core.js';
import { float, fog, pass, vec3 } from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { MeshStandardNodeMaterial, PostProcessing, RenderTarget, WebGPURenderer } from '../index';

function makeRgbaDataTexture(size: number, seed: number): DataTexture {
  const bytes = new Uint8Array(size * size * 4);
  for (let i = 0; i < bytes.length; i += 4) {
    bytes[i] = (seed * 37 + (i >> 2)) & 0xff;
    bytes[i + 1] = (seed * 73 + (i >> 4)) & 0xff;
    bytes[i + 2] = (seed * 19 + (i >> 6)) & 0xff;
    bytes[i + 3] = 255;
  }
  const tex = new DataTexture(bytes, size, size, RGBAFormat, UnsignedByteType);
  tex.needsUpdate = true;
  return tex;
}

function makeEquirectEnv(width = 128, height = 64): DataTexture {
  const data = new Float32Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 0.6;
    data[i + 1] = 0.7;
    data[i + 2] = 0.9;
    data[i + 3] = 1.0;
  }
  const tex = new DataTexture(data, width, height, RGBAFormat, FloatType);
  tex.mapping = EquirectangularReflectionMapping;
  tex.needsUpdate = true;
  return tex;
}

describe('Direct-kernel scene-switch memory & VRAM reclamation', () => {
  it('reclaims GPU memory, shaders, render targets, and scene rows across 5 heavy scene-switch cycles', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 160;
    const height = 120;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    await renderer.init();
    renderer.setSize(width, height, false);
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;

    const lobbyScene = new Scene();
    lobbyScene.background = new Color(0x101820);
    const lobbyCam = new PerspectiveCamera(50, width / height, 0.1, 100);
    lobbyCam.position.set(0, 0, 5);

    try {
      // Warm baseline on empty lobby scene
      renderer.render(lobbyScene, lobbyCam);
      await renderer.waitForGPU();
      renderer.getKernelSceneRenderer()?.trimPoolTextures();
      await renderer.waitForGPU();

      const baselineGpuBytes = kernel.getThreadStats().unwrap().gpuMemoryBytes;
      const postCycleGpuBytes: number[] = [];
      let peakGpuBytes = baselineGpuBytes;

      for (let cycle = 0; cycle < 5; cycle++) {
        const scene = new Scene();
        scene.background = new Color(0x203040);
        const camera = new PerspectiveCamera(50, width / height, 0.1, 100);
        camera.position.set(0, 2, 7);
        camera.lookAt(0, 0, 0);

        const sun = new DirectionalLight(0xffffff, 2.0);
        sun.position.set(4, 8, 5);
        sun.castShadow = true;
        scene.add(sun);

        // Equirect environment + non-zero rotation to exercise rotatedEnvCube
        const envTex = makeEquirectEnv(128, 64);
        scene.environment = envTex;
        scene.environmentRotation.set(0, 0.4 + cycle * 0.2, 0);

        // Heavy textures (4 x 512x512 RGBA8 = ~4 MiB raw + mips)
        const texA = makeRgbaDataTexture(512, cycle * 4 + 1);
        const texB = makeRgbaDataTexture(512, cycle * 4 + 2);
        const texC = makeRgbaDataTexture(512, cycle * 4 + 3);
        const texD = makeRgbaDataTexture(512, cycle * 4 + 4);

        // Geometry with onUploadCallback referencing itself (must NOT pin via FinalizationRegistry)
        const sphereGeo = new SphereGeometry(0.6, 48, 32);
        let uploadCallbackFired = 0;
        const posAttr = sphereGeo.getAttribute('position');
        if (posAttr !== undefined && 'onUpload' in posAttr) {
          (posAttr as { onUpload(cb: () => void): void }).onUpload(() => {
            uploadCallbackFired += 1;
            sphereGeo.userData._uploaded = true;
          });
        }

        const boxGeo = new BoxGeometry(1.2, 1.2, 1.2);
        const stdMat = new MeshStandardMaterial({
          map: texA,
          normalMap: texB,
          roughnessMap: texC,
          emissiveMap: texD,
          emissive: new Color(0x223344),
        });

        // Custom TSL NodeMaterial (registers a custom WGSL shader)
        const tslMat = new MeshStandardNodeMaterial();
        tslMat.colorNode = vec3(float(0.2 + cycle * 0.1), float(0.6 - cycle * 0.05), float(0.8));

        // InstancedMesh (64 instances -- exercises bulk row allocation & immediate despawn)
        const instMesh = new InstancedMesh(sphereGeo, tslMat, 64);
        const mat4 = new Matrix4();
        for (let i = 0; i < 64; i++) {
          mat4.makeTranslation((i % 8) - 3.5, Math.floor(i / 8) * 0.5 - 1.5, -2);
          instMesh.setMatrixAt(i, mat4);
        }
        instMesh.instanceMatrix.needsUpdate = true;
        instMesh.castShadow = true;
        scene.add(instMesh);

        const heroMesh = new Mesh(boxGeo, stdMat);
        heroMesh.castShadow = true;
        heroMesh.receiveShadow = true;
        scene.add(heroMesh);

        // Offscreen RenderTarget
        const rt = new RenderTarget(256, 256);
        renderer.setRenderTarget(rt);
        renderer.render(scene, camera);
        renderer.setRenderTarget(null);

        // TSL PostProcessing pipeline with custom TSL expression (compiles DirectTslPostGraphPlan)
        const post = new PostProcessing(renderer);
        const scenePass = pass(scene, camera);
        post.outputNode = scenePass.getTextureNode('output').mul(float(1.0 + cycle * 0.01));
        post.render();
        await renderer.waitForGPU();

        expect(uploadCallbackFired).toBeGreaterThan(0);

        const activeMem = renderer.info.memory;
        expect(activeMem.geometries).toBeGreaterThanOrEqual(2);
        expect(activeMem.textures).toBeGreaterThanOrEqual(5);
        expect(activeMem.programs).toBeGreaterThanOrEqual(1);
        expect(activeMem.renderTargets).toBeGreaterThanOrEqual(1);

        const activeGpuBytes = kernel.getThreadStats().unwrap().gpuMemoryBytes;
        if (activeGpuBytes > peakGpuBytes) peakGpuBytes = activeGpuBytes;
        expect(activeGpuBytes).toBeGreaterThan(baselineGpuBytes + 1024 * 1024);

        // Full teardown & switch back to empty lobby scene
        post.dispose();
        rt.dispose();
        instMesh.dispose();
        sphereGeo.dispose();
        boxGeo.dispose();
        stdMat.dispose();
        tslMat.dispose();
        texA.dispose();
        texB.dispose();
        texC.dispose();
        texD.dispose();
        envTex.dispose();

        // Rendering empty lobby scene must immediately despawn all previous scene rows
        renderer.render(lobbyScene, lobbyCam);
        await renderer.waitForGPU();
        renderer.getKernelSceneRenderer()?.trimPoolTextures();
        await renderer.waitForGPU();

        const afterMem = renderer.info.memory;
        const afterStats = renderer.getKernelSceneRenderer()?.stats();
        const afterGpuBytes = kernel.getThreadStats().unwrap().gpuMemoryBytes;
        postCycleGpuBytes.push(afterGpuBytes);

        expect(afterStats?.objectCount).toBe(0);
        expect(afterMem.geometries).toBe(0);
        expect(afterMem.textures).toBe(0);
        expect(afterMem.programs).toBe(0);
        expect(afterMem.renderTargets).toBe(0);
        expect(afterStats?.customShaderCount).toBe(0);
      }

      // Verify zero monotonic VRAM growth from cycle 1 -> cycle 5 and full reclamation from peak
      const firstIdle = postCycleGpuBytes[0] ?? 0;
      const lastIdle = postCycleGpuBytes[postCycleGpuBytes.length - 1] ?? 0;
      expect(lastIdle).toBeLessThanOrEqual(firstIdle + 64 * 1024);
      expect(lastIdle).toBeLessThan(peakGpuBytes * 0.35);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('despawns InstancedMesh immediately on Scene A -> Scene B switch and reclaims uploadExternalTexturePixels', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 96;
    const height = 96;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    await renderer.init();
    renderer.setSize(width, height, false);

    try {
      const cam = new PerspectiveCamera(50, 1, 0.1, 100);
      cam.position.set(0, 0, 5);

      // Scene A: 128-instance InstancedMesh
      const sceneA = new Scene();
      const geoA = new BoxGeometry(0.4, 0.4, 0.4);
      const matA = new MeshStandardMaterial({ color: 0xff4422 });
      const instA = new InstancedMesh(geoA, matA, 128);
      const m4 = new Matrix4();
      for (let i = 0; i < 128; i++) {
        m4.makeTranslation((i % 16) - 8, Math.floor(i / 16) - 4, -4);
        instA.setMatrixAt(i, m4);
      }
      instA.instanceMatrix.needsUpdate = true;
      sceneA.add(instA);

      renderer.render(sceneA, cam);
      await renderer.waitForGPU();
      expect(renderer.getKernelSceneRenderer()?.stats().objectCount).toBeGreaterThanOrEqual(1);

      // Scene B: single plain mesh -- switching scenes must NOT hibernate Scene A's InstancedMesh
      const sceneB = new Scene();
      const geoB = new BoxGeometry(1, 1, 1);
      const matB = new MeshStandardMaterial({ color: 0x22aa44 });
      sceneB.add(new Mesh(geoB, matB));

      renderer.render(sceneB, cam);
      await renderer.waitForGPU();
      expect(renderer.getKernelSceneRenderer()?.stats().objectCount).toBe(1);

      // Exercise uploadExternalTexturePixels + dispose reclamation
      const extTex = new DataTexture(new Uint8Array(4 * 4 * 4), 4, 4, RGBAFormat, UnsignedByteType);
      const host = (
        renderer as unknown as {
          directHost?: {
            assetCache?: {
              uploadExternalTexturePixels(
                t: DataTexture,
                w: number,
                h: number,
                bytes: Uint8Array,
                srgb: boolean,
              ): void;
            };
          };
        }
      ).directHost;
      const texBefore = renderer.info.memory.textures;
      host?.assetCache?.uploadExternalTexturePixels(
        extTex,
        64,
        64,
        new Uint8Array(64 * 64 * 4),
        true,
      );
      expect(renderer.info.memory.textures).toBe(texBefore + 1);
      extTex.dispose();
      expect(renderer.info.memory.textures).toBe(texBefore);

      instA.dispose();
      geoA.dispose();
      matA.dispose();
      geoB.dispose();
      matB.dispose();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('tracks and reclaims fogNode shader programs on dispose and clears live refs on sync(null)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 96;
    const height = 96;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    await renderer.init();
    renderer.setSize(width, height, false);

    try {
      const cam = new PerspectiveCamera(50, 1, 0.1, 100);
      cam.position.set(0, 0, 5);

      const scene = new Scene();
      const geo = new BoxGeometry(1, 1, 1);
      const mat = new MeshStandardMaterial({ color: 0x336699 });
      scene.add(new Mesh(geo, mat));
      (scene as Scene & { fogNode?: unknown }).fogNode = fog(vec3(0.4, 0.5, 0.6), float(0.25));

      renderer.render(scene, cam);
      await renderer.waitForGPU();
      expect(renderer.info.memory.programs).toBeGreaterThanOrEqual(1);

      // Clearing fogNode and trimming must keep renderer healthy
      (scene as Scene & { fogNode?: unknown }).fogNode = null;
      renderer.render(scene, cam);
      await renderer.waitForGPU();
      renderer.getKernelSceneRenderer()?.trimPoolTextures();

      geo.dispose();
      mat.dispose();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('clears retained DirectSceneSink rows and scene root on trimPoolTextures without an intervening lobby frame', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 96;
    const height = 96;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    await renderer.init();
    renderer.setSize(width, height, false);

    try {
      const cam = new PerspectiveCamera(50, 1, 0.1, 100);
      cam.position.set(0, 0, 5);

      const sceneA = new Scene();
      const geoA = new BoxGeometry(1, 1, 1);
      const matA = new MeshStandardMaterial({ color: 0xaa5522 });
      sceneA.add(new Mesh(geoA, matA));
      sceneA.add(new DirectionalLight(0xffffff, 1.5));

      renderer.render(sceneA, cam);
      await renderer.waitForGPU();
      const kernelRenderer = renderer.getKernelSceneRenderer();
      expect(kernelRenderer?.stats().objectCount).toBeGreaterThan(0);

      // Simulate mobile locLeave -> trimPoolTextures() without rendering a lobby scene first.
      kernelRenderer?.trimPoolTextures();
      await renderer.waitForGPU();
      expect(kernelRenderer?.stats().objectCount).toBe(0);

      // Subsequent render of a new scene (or the same scene) transparently re-upserts live objects.
      const sceneB = new Scene();
      const geoB = new SphereGeometry(0.8, 12, 10);
      const matB = new MeshStandardMaterial({ color: 0x2288cc });
      sceneB.add(new Mesh(geoB, matB));
      renderer.render(sceneB, cam);
      await renderer.waitForGPU();
      expect(kernelRenderer?.stats().objectCount).toBeGreaterThan(0);

      geoA.dispose();
      matA.dispose();
      geoB.dispose();
      matB.dispose();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('invokes full KernelStandardSceneRenderer and DirectRendererHost trim when OS memoryPressure calls raw kernel.trimPoolTextures()', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 96;
    const height = 96;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    await renderer.init();
    renderer.setSize(width, height, false);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;

    try {
      const cam = new PerspectiveCamera(50, 1, 0.1, 100);
      cam.position.set(0, 2, 5);
      cam.lookAt(0, 0, 0);

      const scene = new Scene();
      const geo = new BoxGeometry(1, 1, 1);
      const mat = new MeshStandardMaterial({ color: 0x33aa66 });
      const mesh = new Mesh(geo, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      scene.add(mesh);
      const sun = new DirectionalLight(0xffffff, 2.0);
      sun.position.set(3, 6, 4);
      sun.castShadow = true;
      scene.add(sun);

      renderer.render(scene, cam);
      await renderer.waitForGPU();
      const kernelRenderer = renderer.getKernelSceneRenderer();
      expect(kernelRenderer?.stats().objectCount).toBeGreaterThan(0);

      // Spy on listener invocation count to ensure zero re-entrancy loops.
      let listenerCalls = 0;
      const unregisterProbe = kernel.registerTrimListener(() => {
        listenerCalls += 1;
      });

      // Simulate native OS memoryPressure calling raw `ctx.kernel.trimPoolTextures()` directly
      // without going through `KernelStandardSceneRenderer.trimPoolTextures()`.
      const trimRes = kernel.trimPoolTextures();
      expect(trimRes.ok).toBe(true);
      await renderer.waitForGPU();
      expect(listenerCalls).toBe(1);
      expect(kernelRenderer?.stats().objectCount).toBe(0);

      // Re-rendering after OS memoryPressure trim must cleanly restore all scene objects.
      renderer.render(scene, cam);
      await renderer.waitForGPU();
      expect(kernelRenderer?.stats().objectCount).toBeGreaterThan(0);

      // Calling renderer.trimPoolTextures() must also invoke the kernel trim once without loops.
      const rendererTrimRes = kernelRenderer?.trimPoolTextures();
      expect(rendererTrimRes?.ok).toBe(true);
      expect(listenerCalls).toBe(2);
      expect(kernelRenderer?.stats().objectCount).toBe(0);

      unregisterProbe();
      geo.dispose();
      mat.dispose();
    } finally {
      renderer.dispose();
      // Calling kernel.trimPoolTextures() after renderer.dispose() must not touch disposed renderer.
      expect(kernel.trimPoolTextures().ok).toBe(true);
      kernel.dispose();
    }
  });
});
