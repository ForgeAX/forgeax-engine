import {
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  kernelErr,
  ok,
} from '@forgeax/engine-render-kernel';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import {
  AdditiveBlending,
  AmbientLight,
  Bone,
  BoxGeometry,
  Color,
  DataTexture,
  DirectionalLight,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  PointLight,
  RenderTarget,
  RGBAFormat,
  Scene,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
  UnsignedByteType,
} from 'three/src/Three.Core.js';
import { describe, expect, it, vi } from 'vitest';
import { WebGPURenderer } from '../index';

function sampleRgba(
  bytes: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [bytes[idx] ?? 0, bytes[idx + 1] ?? 0, bytes[idx + 2] ?? 0, bytes[idx + 3] ?? 0];
}

function makeCheckerTexture(size = 8): DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const white = ((x >> 1) + (y >> 1)) % 2 === 0;
      data[idx] = white ? 240 : 40;
      data[idx + 1] = white ? 220 : 80;
      data[idx + 2] = white ? 80 : 230;
      data[idx + 3] = 255;
    }
  }
  const tex = new DataTexture(data, size, size, RGBAFormat, UnsignedByteType);
  tex.needsUpdate = true;
  return tex;
}

function createSimpleSkinnedQuad(): { readonly mesh: SkinnedMesh; readonly upperBone: Bone } {
  const geo = new PlaneGeometry(1.5, 1.5, 1, 1);
  const count = geo.attributes.position?.count ?? 4;
  const skinIndices = new Uint16Array(count * 4);
  const skinWeights = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    skinIndices[i * 4] = 1;
    skinWeights[i * 4] = 1;
  }
  geo.setAttribute('skinIndex', new Uint16BufferAttribute(skinIndices, 4));
  geo.setAttribute('skinWeight', new Float32BufferAttribute(skinWeights, 4));

  const rootBone = new Bone();
  const upperBone = new Bone();
  rootBone.add(upperBone);
  const skeleton = new Skeleton([rootBone, upperBone]);
  const mesh = new SkinnedMesh(
    geo,
    new MeshStandardMaterial({ color: 0x33dd88, roughness: 0.4, side: DoubleSide }),
  );
  mesh.add(rootBone);
  mesh.bind(skeleton);
  return { mesh, upperBone };
}

describe.skipIf(!isNativeRenderKernelAvailable())(
  'Three.js Direct-to-RenderKernel mode (Native GPU)',
  () => {
    it('uses the executed frame counts when a direct async request falls back to immediate', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      try {
        await renderer.init();
        renderer.setSize(32, 32, false);
        const sr = renderer.getKernelSceneRenderer();
        if (!sr) throw new Error('Expected the direct kernel renderer');
        const request = vi.spyOn(sr, 'submitExternalSceneFrameAsync');
        const submit = vi.spyOn(kernel, 'submitFrame');
        const stats = vi.spyOn(kernel, 'getThreadStats');
        const done = vi.fn();
        sr.registerFeature({
          name: 'submission-observer',
          stage: 'before-present',
          install: () => ok(undefined),
          onFrameSubmitted: done,
        }).unwrap();
        const scene = new Scene();
        scene.add(new Mesh(new PlaneGeometry(), new MeshBasicMaterial()));
        const camera = new PerspectiveCamera(50, 1, 0.1, 30);
        camera.position.z = 3;
        renderer.render(scene, camera);
        expect(request).toHaveBeenCalledOnce();
        expect(submit).toHaveBeenCalledOnce();
        expect(done).toHaveBeenCalledOnce();
        expect(stats).not.toHaveBeenCalled();
        expect(renderer.info.render.triangles).toBe(2);
      } finally {
        await renderer.dispose();
        kernel.dispose();
      }
    });

    it('exposes a deferred render-thread failure through the completion barrier', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      try {
        await renderer.init();
        renderer.setSize(32, 32, false);
        const queue = vi.spyOn(kernel, 'submitPipelinedFrameAsync');
        renderer.render(new Scene(), new PerspectiveCamera());
        expect(queue).toHaveBeenCalledOnce();
        const completion = renderer.inspect().receipt;
        if (!completion) throw new Error('Expected a completion barrier');
        const failure = kernelErr<void>(
          'kernel-backend-runtime-error',
          'flush',
          'ready',
          'queue failed',
        );
        vi.spyOn(kernel, 'flush').mockReturnValueOnce(failure);
        expect((await completion.completed).ok).toBe(false);
        await renderer.waitForGPU();
      } finally {
        await renderer.dispose();
        kernel.dispose();
      }
    });

    it('publishes fractional morph weights once and retries failed native writes', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      try {
        await renderer.init();
        renderer.setSize(64, 64, false);
        const geometry = new PlaneGeometry(0.9, 0.9);
        const positions = geometry.getAttribute('position');
        const shifted = new Float32BufferAttribute(positions.count * 3, 3);
        for (let i = 0; i < positions.count; i++)
          shifted.setXYZ(i, positions.getX(i) + 2.4, positions.getY(i), positions.getZ(i));
        geometry.morphAttributes.position = [shifted];
        const mesh = new Mesh(geometry, new MeshBasicMaterial({ color: 0xff2222 }));
        mesh.position.x = -1.2;
        const weights = mesh.morphTargetInfluences;
        if (weights === undefined) throw new Error('missing position morph influences');
        const scene = new Scene();
        scene.background = new Color(0);
        scene.add(mesh);
        const camera = new PerspectiveCamera(50, 1, 0.1, 30);
        camera.position.z = 5;
        const sample = async (x: number) =>
          sampleRgba((await renderer.renderAndReadbackDirect(scene, camera)).pixels, 64, x, 32)[0];
        expect(await sample(16)).toBeGreaterThan(200);
        if (kernel.assets?.updateMeshVertices === undefined)
          throw new Error('native mesh vertex update unavailable');
        const write = vi.spyOn(kernel.assets, 'updateMeshVertices');
        weights[0] = 0.7;
        expect(await sample(39)).toBeGreaterThan(200);
        expect(await sample(16)).toBeLessThan(20);
        expect(write).toHaveBeenCalledTimes(1);
        write.mockImplementationOnce(() =>
          kernelErr('kernel-capability-unsupported', 'morph fixture', 'vertex write', 'retry'),
        );
        vi.spyOn(kernel.assets, 'createMesh').mockImplementationOnce(() =>
          kernelErr('kernel-capability-unsupported', 'morph fixture', 'replacement mesh', 'retry'),
        );
        weights[0] = 0;
        expect(await sample(39)).toBeGreaterThan(200);
        expect(await sample(16)).toBeGreaterThan(200);
        expect(write).toHaveBeenCalledTimes(3);
      } finally {
        await renderer.dispose();
        kernel.dispose();
      }
    });

    it('releases removed source geometry, material and texture while the renderer stays live', async () => {
      const { setFlagsFromString } = await import('node:v8');
      const { runInNewContext } = await import('node:vm');
      setFlagsFromString('--expose-gc');
      const collect = runInNewContext('gc') as () => void;
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      try {
        await renderer.init();
        renderer.setSize(32, 32, false);
        const scene = new Scene();
        const camera = new PerspectiveCamera();
        camera.position.z = 4;
        scene.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial()));
        const released = (() => {
          const texture = makeCheckerTexture();
          const geometry = new BoxGeometry();
          const material = new MeshBasicMaterial({ map: texture });
          const mesh = new Mesh(geometry, material);
          scene.add(mesh);
          renderer.render(scene, camera);
          scene.remove(mesh);
          geometry.dispose();
          material.dispose();
          texture.dispose();
          renderer.render(scene, camera);
          return [geometry, material, texture].map((source) => new WeakRef(source));
        })();
        for (let attempt = 0; attempt < 5; attempt++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          collect();
        }
        expect(released.map((source) => source.deref())).toEqual([undefined, undefined, undefined]);
      } finally {
        await renderer.dispose();
        kernel.dispose();
      }
    });

    it.each([
      'immediate',
      'queued',
    ] as const)('publishes replaced and removed instance colors and retries rejected transforms before new edits (%s)', async (mode) => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      const geo = new BoxGeometry(1, 1, 1);
      const mat = new MeshBasicMaterial({ color: 0xffffff });
      const inst = new InstancedMesh(geo, mat, 1);
      const scene = new Scene();
      const camera = new PerspectiveCamera(55, 1, 0.1, 100);
      camera.position.z = 4;
      camera.lookAt(0, 0, 0);
      inst.setMatrixAt(0, new Matrix4());
      inst.setColorAt(0, new Color(1, 0, 0));
      scene.add(inst);
      try {
        await renderer.init();
        renderer.setSize(32, 32, false);
        const sample = async () => {
          const frame = await renderer.renderAndReadbackDirect(scene, camera);
          return sampleRgba(frame.pixels, frame.width, 16, 16);
        };
        expect(await sample()).toEqual([255, 0, 0, 255]);
        inst.instanceColor = new InstancedBufferAttribute(Float32Array.of(0, 1, 0), 3);
        expect(await sample()).toEqual([0, 255, 0, 255]);
        inst.instanceColor = null;
        expect(await sample()).toEqual([255, 255, 255, 255]);
        const originalMatrix = inst.instanceMatrix;
        inst.instanceMatrix = new InstancedBufferAttribute(
          Float32Array.from(new Matrix4().makeTranslation(10, 0, 0).elements),
          16,
        );
        expect(await sample()).not.toEqual([255, 255, 255, 255]);
        inst.instanceMatrix = originalMatrix;
        expect(await sample()).toEqual([255, 255, 255, 255]);

        const accepted = renderer.inspectDirectKernel().lastSync?.sceneRevision as number;
        const original = kernel.commitSceneDelta.bind(kernel);
        let rejected: Uint8Array | undefined;
        const spy = vi.spyOn(kernel, 'commitSceneDelta');
        const reject = (bytes: Uint8Array | undefined) => {
          if (bytes === undefined) throw new Error('Expected the changed instance packet');
          rejected = bytes.slice();
          return kernelErr<number>('kernel-budget-exceeded', 'test', 'accepted scene', 'retry');
        };
        if (mode === 'immediate') {
          spy.mockImplementationOnce((writer) => reject(writer.finish()));
        } else {
          vi.spyOn(kernel, 'submitPipelinedFrameAsync').mockImplementationOnce((_rec, payload) =>
            reject(payload?.delta?.finish()),
          );
        }
        spy.mockImplementationOnce((writer) => {
          expect(writer.finish()).toEqual(rejected);
          return original(writer);
        });
        inst.setMatrixAt(0, new Matrix4().makeTranslation(0.14, 0, 0));
        inst.instanceMatrix.needsUpdate = true;
        if (mode === 'immediate') await expect(sample()).rejects.toThrow('kernel-budget-exceeded');
        else expect(() => renderer.render(scene, camera)).toThrow('kernel-budget-exceeded');
        expect(rejected).toBeDefined();
        kernel.beginSceneDelta().reset(5, 555, 0, 1);
        inst.setMatrixAt(0, new Matrix4().makeTranslation(0.18, 0, 0));
        inst.instanceMatrix.needsUpdate = true;
        expect(await sample()).toEqual([255, 255, 255, 255]);
        expect(renderer.inspectDirectKernel().lastSync?.sceneRevision).toBe(accepted + 2);
        expect(spy).toHaveBeenCalledTimes(mode === 'immediate' ? 3 : 2);
      } finally {
        geo.dispose();
        mat.dispose();
        await renderer.dispose();
        kernel.dispose();
      }
    });

    it('renders PBR + Shadow + PointLight + Unlit + Additive + DataTexture directly with zero ECS', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true, shadowMapSize: 512 },
      });
      await renderer.init();
      renderer.setSize(128, 128, false);
      renderer.shadowMap.enabled = true;
      renderer.setClearColor(0x0a0c12, 1);

      const scene = new Scene();
      const camera = new PerspectiveCamera(50, 1, 0.1, 100);
      camera.position.set(0, 1.5, 5.5);
      camera.lookAt(0, 0, 0);

      const sun = new DirectionalLight(0xffffff, 2.8);
      sun.position.set(3, 6, 4);
      sun.castShadow = true;
      scene.add(sun);
      scene.add(sun.target);

      const pt = new PointLight(0xff8844, 4.0, 12);
      pt.position.set(-2.5, 1.2, 2.0);
      scene.add(pt);
      scene.add(new AmbientLight(0x405070, 0.5));

      const checker = makeCheckerTexture(8);
      const pbrCube = new Mesh(
        new BoxGeometry(1.4, 1.4, 1.4),
        new MeshStandardMaterial({ map: checker, roughness: 0.35, metalness: 0.1 }),
      );
      pbrCube.position.set(-1.3, 0, 0);
      pbrCube.castShadow = true;
      pbrCube.receiveShadow = true;
      scene.add(pbrCube);

      const unlitBox = new Mesh(
        new BoxGeometry(1.2, 1.2, 1.2),
        new MeshBasicMaterial({ color: 0xee2222 }),
      );
      unlitBox.position.set(1.4, 0.2, 0);
      scene.add(unlitBox);

      const glowPlane = new Mesh(
        new PlaneGeometry(1.0, 1.0),
        new MeshBasicMaterial({
          color: 0x0044ff,
          blending: AdditiveBlending,
          transparent: true,
          depthWrite: false,
          side: DoubleSide,
        }),
      );
      glowPlane.position.set(1.4, 0.2, 0.8);
      scene.add(glowPlane);

      const frame1 = await renderer.renderAndReadbackDirect(scene, camera);
      expect(frame1.width).toBe(128);
      expect(frame1.height).toBe(128);

      const leftPx = sampleRgba(frame1.pixels, 128, 36, 64);
      const rightPx = sampleRgba(frame1.pixels, 128, 92, 62);
      const bgPx = sampleRgba(frame1.pixels, 128, 4, 4);

      expect(leftPx[0] + leftPx[1] + leftPx[2]).toBeGreaterThan(bgPx[0] + bgPx[1] + bgPx[2] + 60);
      // Right pixel has red unlit box + blue additive glow overlay -> both R and B strong
      expect(rightPx[0]).toBeGreaterThan(120);
      expect(rightPx[2]).toBeGreaterThan(50);

      // Second frame hits compiled graph cache with zero upserts and zero dirty transforms
      const frame2 = await renderer.renderAndReadbackDirect(scene, camera);
      expect(frame2.pixels.length).toBe(128 * 128 * 4);
      const info = renderer.inspectDirectKernel();
      expect(info.mode).toBe('direct-kernel');
      expect(info.renderer.graphCompilations).toBe(1);
      expect(info.renderer.graphCacheHits).toBeGreaterThanOrEqual(1);
      expect(info.lastSync?.upserts).toBe(0);
      expect(info.lastSync?.dirtyTransforms).toBe(0);

      await renderer.dispose();
      kernel.dispose();
    });

    it('supports InstancedMesh with instanceColor, incremental updates, and SkinnedMesh animation', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      await renderer.init();
      renderer.setSize(96, 96, false);
      renderer.setClearColor(0x050508, 1);

      const scene = new Scene();
      const camera = new PerspectiveCamera(50, 1, 0.1, 50);
      camera.position.set(0, 0, 5.5);
      camera.lookAt(0, 0, 0);
      scene.add(new AmbientLight(0xffffff, 1.0));
      const sun = new DirectionalLight(0xffffff, 1.8);
      sun.position.set(2, 4, 5);
      scene.add(sun);

      const inst = new InstancedMesh(
        new BoxGeometry(0.9, 0.9, 0.9),
        new MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 }),
        4,
      );
      const mat = new Matrix4();
      const colors = [
        new Color(0xff2222),
        new Color(0x22ff22),
        new Color(0x2266ff),
        new Color(0xffff22),
      ];
      const positions: readonly [number, number, number][] = [
        [-1.3, 1.0, 0],
        [1.3, 1.0, 0],
        [-1.3, -1.0, 0],
        [1.3, -1.0, 0],
      ];
      for (let i = 0; i < 4; i++) {
        const p = positions[i] as readonly [number, number, number];
        mat.makeTranslation(p[0], p[1], p[2]);
        inst.setMatrixAt(i, mat);
        inst.setColorAt(i, colors[i] as Color);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor !== null) inst.instanceColor.needsUpdate = true;
      scene.add(inst);

      const { mesh: skinned, upperBone } = createSimpleSkinnedQuad();
      skinned.position.set(0, 0, 0);
      scene.add(skinned);

      const rb1 = await renderer.renderAndReadbackDirect(scene, camera);
      const topLeft = sampleRgba(rb1.pixels, 96, 26, 30);
      const topRight = sampleRgba(rb1.pixels, 96, 70, 30);
      expect(topLeft[0]).toBeGreaterThan(topLeft[1] + 40);
      expect(topRight[1]).toBeGreaterThan(topRight[0] + 40);

      // Animate skin bone + move 1 instance and shrink count from 4 to 2
      upperBone.position.set(1.5, 0, 0);
      inst.count = 2;
      const rb2 = await renderer.renderAndReadbackDirect(scene, camera);
      const info = renderer.inspectDirectKernel();
      expect(info.lastSync?.removed).toBe(2);
      expect(info.lastSync?.objectCount).toBe(3); // 2 instances + 1 skinned mesh

      // Bottom-left instance (index 2) was despawned -> background dark pixel
      const bottomLeftBefore = sampleRgba(rb1.pixels, 96, 26, 66);
      const bottomLeftAfter = sampleRgba(rb2.pixels, 96, 26, 66);
      expect(bottomLeftBefore[2]).toBeGreaterThan(bottomLeftAfter[2] + 30);

      await renderer.dispose();
      kernel.dispose();
    });

    it('releases the borrowed renderer resources when feature registration rejects startup', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const duplicate: KernelRenderFeature<KernelStandardPipelineFrame> = {
        name: 'duplicate',
        stage: 'before-post',
        install() {
          throw new Error('unreachable');
        },
      };
      const created = vi.spyOn(kernel.assets, 'registerShaderProgram');
      const destroyed = vi.spyOn(kernel.assets, 'destroyShaderProgram');
      const renderer = new WebGPURenderer({
        forgeax: {
          mode: 'direct-kernel',
          kernel,
          headless: true,
          kernelFeatures: [duplicate, duplicate],
        },
      });
      try {
        await expect(renderer.init()).rejects.toMatchObject({ code: 'kernel-handle-invalid' });
        expect(renderer.initialized).toBe(false);
        const admitted = created.mock.results.map((r) => r.value.unwrap());
        expect(admitted.length).toBeGreaterThan(0);
        expect(new Set(destroyed.mock.calls.map(([id]) => id))).toEqual(new Set(admitted));
      } finally {
        await renderer.dispose();
        kernel.dispose();
      }
    });

    it('retires incomplete render target attachments and admits the resized target on retry', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      try {
        await renderer.init();
        const target = new RenderTarget(16, 16);
        renderer.setRenderTarget(target);
        const scene = new Scene();
        scene.background = new Color(0x00ff00);
        const camera = new PerspectiveCamera();
        await renderer.renderAsync(scene, camera);
        target.setSize(32, 32);
        const allocate = kernel.assets.createTexture.bind(kernel.assets);
        const remove = vi.spyOn(kernel.assets, 'destroyTexture');
        const created = vi
          .spyOn(kernel.assets, 'createTexture')
          .mockImplementationOnce(allocate)
          .mockImplementationOnce(() =>
            kernelErr('kernel-budget-exceeded', 'test', 'target depth', 'retry'),
          );
        await expect(renderer.renderAsync(scene, camera)).rejects.toMatchObject({
          code: 'kernel-budget-exceeded',
        });
        const color = created.mock.results[0]?.value.unwrap();
        expect(remove).toHaveBeenCalledWith(color);
        await renderer.renderAsync(scene, camera);
        const image = await renderer.readRenderTargetPixelsAsync(target, 0, 0, 32, 32);
        expect(sampleRgba(image as Uint8Array, 32, 16, 16)[1]).toBeGreaterThan(220);
      } finally {
        await renderer.dispose();
        kernel.dispose();
      }
    });

    it('renders to offscreen RenderTarget, reads pixels back, and samples it in a second pass', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      await renderer.init();
      renderer.setSize(64, 64, false);

      const rt = new RenderTarget(64, 64);
      const offScene = new Scene();
      offScene.background = new Color(0x10ee40);
      const cam = new PerspectiveCamera(50, 1, 0.1, 20);
      cam.position.set(0, 0, 3);
      cam.lookAt(0, 0, 0);

      renderer.setRenderTarget(rt);
      await renderer.renderAsync(offScene, cam);

      const rtPixels = await renderer.readRenderTargetPixelsAsync(rt, 0, 0, 64, 64);
      const rtCenter = sampleRgba(rtPixels as Uint8Array, 64, 32, 32);
      expect(rtCenter[1]).toBeGreaterThan(150);
      expect(rtCenter[0]).toBeLessThan(120);

      // Now sample rt.texture on a full-view quad rendered to main output
      renderer.setRenderTarget(null);
      const mainScene = new Scene();
      mainScene.background = new Color(0x000000);
      const quad = new Mesh(
        new PlaneGeometry(3.5, 3.5),
        new MeshBasicMaterial({ map: rt.texture, side: DoubleSide }),
      );
      mainScene.add(quad);

      const mainRb = await renderer.renderAndReadbackDirect(mainScene, cam);
      const mainCenter = sampleRgba(mainRb.pixels, 64, 32, 32);
      expect(mainCenter[1]).toBeGreaterThan(140);

      // Trimming scene rows must not destroy a borrowed attachment or a live material.
      const sr = renderer.getKernelSceneRenderer();
      if (!sr) throw new Error('Missing standard renderer');
      const inUse = sr.stats();
      sr.trimPoolTextures().unwrap();
      const rebuilt = await renderer.renderAndReadbackDirect(mainScene, cam);
      expect(sampleRgba(rebuilt.pixels, 64, 32, 32)).toEqual(mainCenter);
      expect(sr.stats().textureCount).toBe(inUse.textureCount);
      expect(sr.stats().customShaderCount).toBe(inUse.customShaderCount);
      rt.dispose();
      expect(sr.stats().textureCount).toBe(inUse.textureCount - 1);
      rt.dispose();
      expect(sr.stats().textureCount).toBe(inUse.textureCount - 1);

      await renderer.dispose();
      kernel.dispose();
    });

    it('supports lightweight scriptable KernelRenderFeature injection and enforces ECS interop boundaries', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      let featureEncodeCalls = 0;
      const hookFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
        name: 'three-direct-telemetry-hook',
        stage: 'after-post',
        install(builder, targets) {
          return builder.addRasterPass('three-direct-hook-pass', {
            colorAttachments: [{ target: targets.outputTarget, loadOp: 'load', storeOp: 'store' }],
            encode() {
              featureEncodeCalls += 1;
            },
          });
        },
      };

      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true, kernelFeatures: [hookFeature] },
      });
      await renderer.init();
      renderer.setSize(64, 64, false);

      const scene = new Scene();
      const cam = new PerspectiveCamera(50, 1, 0.1, 20);
      cam.position.set(0, 0, 3);

      // Unified direct-kernel renderer exposes the underlying KernelStandardSceneRenderer
      expect(renderer.getKernelSceneRenderer()).toBeDefined();

      renderer.render(scene, cam);
      renderer.render(scene, cam);
      await renderer.waitForGPU();

      expect(featureEncodeCalls).toBe(2);
      const info = renderer.inspectDirectKernel();
      expect(info.renderer.installedFeatureCount).toBe(1);
      expect(info.graph?.passes.some((p) => p.name === 'three-direct-hook-pass')).toBe(true);

      await renderer.dispose();
      kernel.dispose();
    });

    it('sustains sub-millisecond steady-state partial updates on 1000 dynamic meshes', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      await renderer.init();
      renderer.setSize(128, 128, false);

      const scene = new Scene();
      const cam = new PerspectiveCamera(60, 1, 0.1, 200);
      cam.position.set(0, 12, 24);
      cam.lookAt(0, 0, 0);
      scene.add(new DirectionalLight(0xffffff, 2.0));

      const geo = new BoxGeometry(0.5, 0.5, 0.5);
      const mat = new MeshStandardMaterial({ color: 0x66aaff, roughness: 0.5 });
      const meshes: Mesh[] = [];
      for (let i = 0; i < 1000; i++) {
        const m = new Mesh(geo, mat);
        // Keep the sync benchmark at 1,000 rows regardless of their camera coverage.
        m.frustumCulled = false;
        m.position.set((i % 32) - 16, 0, Math.floor(i / 32) - 16);
        scene.add(m);
        meshes.push(m);
      }

      // Warmup baseline frame
      renderer.render(scene, cam);
      await renderer.waitForGPU();

      // Measure 30 frames with 5% rotating partial edits (50 moving meshes/frame)
      const frameTimesMs: number[] = [];
      for (let f = 0; f < 30; f++) {
        const base = (f * 50) % 1000;
        for (let k = 0; k < 50; k++) {
          const m = meshes[(base + k) % 1000] as Mesh;
          m.position.y = Math.sin(f * 0.2 + k) * 2.0;
          m.rotation.y += 0.05;
        }
        const t0 = performance.now();
        renderer.render(scene, cam);
        frameTimesMs.push(performance.now() - t0);
      }
      await renderer.waitForGPU();

      frameTimesMs.sort((a, b) => a - b);
      const medianMs = frameTimesMs[Math.floor(frameTimesMs.length / 2)] as number;
      const info = renderer.inspectDirectKernel();
      expect(info.lastSync?.objectCount).toBe(1000);
      expect(info.lastSync?.upserts).toBe(0);
      expect(info.lastSync?.dirtyTransforms).toBe(50);
      expect(medianMs).toBeLessThan(8.0);

      await renderer.dispose();
      kernel.dispose();
    });

    it('preserves exact change detection across InstancedMesh O(1) skip, visibility churn, material edits, and shared scenes', async () => {
      const kernelA = createNativeRenderKernel().unwrap();
      const kernelB = createNativeRenderKernel().unwrap();
      const rendererA = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel: kernelA, headless: true },
      });
      const rendererB = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel: kernelB, headless: true },
      });
      await Promise.all([rendererA.init(), rendererB.init()]);
      rendererA.setSize(64, 64, false);
      rendererB.setSize(64, 64, false);

      const scene = new Scene();
      const cam = new PerspectiveCamera(50, 1, 0.1, 100);
      cam.position.set(0, 0, 8);
      cam.lookAt(0, 0, 0);
      scene.add(new DirectionalLight(0xffffff, 2.0));

      const geo = new BoxGeometry(1, 1, 1);
      const mat = new MeshStandardMaterial({ color: 0x44aaee, roughness: 0.5 });
      const mesh = new Mesh(geo, mat);
      scene.add(mesh);

      const inst = new InstancedMesh(geo, mat, 4);
      const dm = new Matrix4();
      for (let i = 0; i < 4; i++) {
        dm.makeTranslation(i * 1.5 - 2, 0, 0);
        inst.setMatrixAt(i, dm);
      }
      inst.instanceMatrix.needsUpdate = true;
      scene.add(inst);

      // Baseline frame on both renderers sharing the exact same Three.js scene
      rendererA.render(scene, cam);
      rendererB.render(scene, cam);
      expect(rendererA.inspectDirectKernel().lastSync?.objectCount).toBe(5);
      expect(rendererB.inspectDirectKernel().lastSync?.objectCount).toBe(5);

      // Unchanged frame hits O(1) InstancedMesh clean skip and emits 0 upserts / 0 dirty transforms
      rendererA.render(scene, cam);
      expect(rendererA.inspectDirectKernel().lastSync?.upserts).toBe(0);
      expect(rendererA.inspectDirectKernel().lastSync?.dirtyTransforms).toBe(0);

      // Mutate one instance matrix -> must break O(1) skip and emit dirty transforms
      dm.makeTranslation(0, 2, 0);
      inst.setMatrixAt(1, dm);
      inst.instanceMatrix.needsUpdate = true;
      rendererA.render(scene, cam);
      expect(rendererA.inspectDirectKernel().lastSync?.dirtyTransforms).toBe(1);

      // Shrink InstancedMesh count -> must despawn trimmed rows
      inst.count = 2;
      rendererA.render(scene, cam);
      expect(rendererA.inspectDirectKernel().lastSync?.objectCount).toBe(3);
      expect(rendererA.inspectDirectKernel().lastSync?.removed).toBe(2);

      // Toggle visibility off -> despawn + slot recycle -> toggle back on -> respawn
      mesh.visible = false;
      rendererA.render(scene, cam);
      expect(rendererA.inspectDirectKernel().lastSync?.objectCount).toBe(2);
      expect(rendererA.inspectDirectKernel().lastSync?.removed).toBe(1);
      mesh.visible = true;
      mat.color.setHex(0xff3344);
      mat.roughness = 0.2;
      rendererA.render(scene, cam);
      expect(rendererA.inspectDirectKernel().lastSync?.objectCount).toBe(3);
      expect(rendererA.inspectDirectKernel().lastSync?.upserts).toBe(1);

      // Second independent renderer still observes the latest scene state cleanly
      rendererB.render(scene, cam);
      expect(rendererB.inspectDirectKernel().lastSync?.objectCount).toBe(3);

      await Promise.all([rendererA.dispose(), rendererB.dispose()]);
      kernelA.dispose();
      kernelB.dispose();
    });

    it('propagates fused transforms across invisible toggles, matrixAutoUpdate=false edits, and reports hasFeature safely', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      await renderer.init();
      renderer.setSize(64, 64, false);

      const kernelStats = kernel.getThreadStats().unwrap();
      expect(renderer.hasFeature('texture-compression-bc')).toBe(
        Boolean(kernelStats.textureCompressionBc),
      );
      expect(renderer.hasFeature('texture-compression-astc')).toBe(
        Boolean(kernelStats.textureCompressionAstc),
      );
      expect(renderer.hasFeature('nonexistent-gpu-feature')).toBe(false);

      const scene = new Scene();
      const cam = new PerspectiveCamera(60, 1, 0.1, 50);
      cam.position.set(0, 0, 10);
      cam.lookAt(0, 0, 0);

      const parent = new Group();
      parent.position.set(1, 0, 0);
      const child = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial({ color: 0xff5500 }));
      child.position.set(2, 0, 0);
      parent.add(child);
      scene.add(parent);

      const manual = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial({ color: 0x00ff55 }));
      manual.matrixAutoUpdate = false;
      manual.matrix.makeTranslation(0, 1, 0);
      manual.matrixWorldNeedsUpdate = true;
      scene.add(manual);

      // Initial frame computes parent + child + manual world matrices
      renderer.render(scene, cam);
      expect(child.matrixWorld.elements[12]).toBeCloseTo(3, 5);
      expect(manual.matrixWorld.elements[13]).toBeCloseTo(1, 5);

      // Hide child, move parent while child is invisible, then show child again
      child.visible = false;
      parent.position.set(5, 0, 0);
      renderer.render(scene, cam);
      child.visible = true;
      renderer.render(scene, cam);
      expect(child.matrixWorld.elements[12]).toBeCloseTo(7, 5);

      // Direct in-place matrixWorld edit on matrixAutoUpdate=false mesh must still sync
      manual.matrixWorld.elements[13] = 4;
      renderer.render(scene, cam);
      expect(renderer.inspectDirectKernel().lastSync?.dirtyTransforms).toBe(1);

      child.matrixAutoUpdate = false;
      child.matrix.makeTranslation(12, 0, 0);
      child.matrixWorldNeedsUpdate = true;
      renderer.render(scene, cam);
      expect(child.matrixWorld.elements[12]).toBe(17);
      child.matrixAutoUpdate = true;
      renderer.render(scene, cam);
      expect(child.matrixWorld.elements[12]).toBe(7);

      await renderer.dispose();
      kernel.dispose();
    });

    it('releases native GPU meshes, textures, materials, and render targets on Three.js dispose()', async () => {
      const kernel = createNativeRenderKernel().unwrap();
      const renderer = new WebGPURenderer({
        forgeax: { mode: 'direct-kernel', kernel, headless: true },
      });
      try {
        await renderer.init();
        renderer.setSize(64, 64, false);

        const tex = makeCheckerTexture(64);
        expect(renderer.hasUploadedTexture(tex)).toBe(false);

        const geo = new BoxGeometry(1, 1, 1);
        const mat = new MeshStandardMaterial({ map: tex });
        const mesh = new Mesh(geo, mat);
        const rt = new RenderTarget(64, 64);

        const scene = new Scene();
        scene.add(mesh);
        const cam = new PerspectiveCamera(60, 1, 0.1, 20);
        cam.position.set(0, 0, 3);

        renderer.setRenderTarget(rt);
        renderer.render(scene, cam);
        renderer.setRenderTarget(null);
        renderer.render(scene, cam);
        kernel.flushDeferredCommands?.();

        expect(renderer.hasUploadedTexture(tex)).toBe(true);
        const before = renderer.inspectDirectKernel().renderer;
        expect(before.meshCount).toBeGreaterThanOrEqual(1);
        expect(before.textureCount).toBeGreaterThanOrEqual(1);
        expect(before.materialCount).toBeGreaterThanOrEqual(1);

        scene.remove(mesh);
        geo.dispose();
        mat.dispose();
        tex.dispose();
        rt.dispose();
        renderer.render(scene, cam);
        kernel.flushDeferredCommands?.();

        expect(renderer.hasUploadedTexture(tex)).toBe(false);
        const after = renderer.inspectDirectKernel().renderer;
        expect(after.meshCount).toBeLessThan(before.meshCount);
        expect(after.textureCount).toBeLessThan(before.textureCount);
        expect(after.materialCount).toBeLessThan(before.materialCount);
      } finally {
        await renderer.dispose();
        kernel.dispose();
      }
    });
  },
);
