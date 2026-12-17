import {
  BoxGeometry,
  Color,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
} from 'three/src/Three.Core.js';
import { describe, expect, it } from 'vitest';
import { ThreeDirectKernelHost } from '../direct/direct-renderer-host';
import {
  createThreeWgslBuilderHost,
  setSharedWgslBuilderDeviceFeatures,
} from '../direct/direct-tsl-wgsl-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

function sumAbsRgbDiff(a: Uint8Array, b: Uint8Array): number {
  let diff = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 4) {
    diff +=
      Math.abs((a[i] ?? 0) - (b[i] ?? 0)) +
      Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) +
      Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0));
  }
  return diff;
}

function decodePackedVelocityX(packed: number): number {
  const ux = packed & 0xffff;
  return ((ux - 32768) / 32767) * 0.5;
}

describe('GAP-2c & GAP-4c: Three.js Direct dynamic object velocity & device features (Dawn GPU)', () => {
  it('GAP-4c: createThreeWgslBuilderHost and ThreeDirectKernelHost reflect actual GPUDevice features', async () => {
    const customHost = createThreeWgslBuilderHost({
      deviceFeatures: new Set(['shader-f16', 'texture-compression-bc']),
    });
    const customRenderer = customHost.renderer as { hasFeature(name: string): boolean };
    expect(customRenderer.hasFeature('shader-f16')).toBe(true);
    expect(customRenderer.hasFeature('texture-compression-bc')).toBe(true);
    expect(customRenderer.hasFeature('float32-filterable')).toBe(false);

    setSharedWgslBuilderDeviceFeatures(new Set(['rg11b10ufloat-renderable']));
    const sharedHost = createThreeWgslBuilderHost();
    const sharedRenderer = sharedHost.renderer as { hasFeature(name: string): boolean };
    expect(sharedRenderer.hasFeature('rg11b10ufloat-renderable')).toBe(true);
    expect(sharedRenderer.hasFeature('float32-filterable')).toBe(false);

    const kernel = await createOwnedHeadlessKernel();
    const host = new ThreeDirectKernelHost({ kernel, headless: true });
    try {
      await host.init();
      const nativeDev = kernel.assets.nativeGpuDevice?.();
      expect(nativeDev).toBeDefined();
      for (const feat of ['float32-filterable', 'texture-compression-bc', 'shader-f16']) {
        expect(host.hasFeature(feat)).toBe(nativeDev?.features.has(feat) ?? false);
      }
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('GAP-2c: stationary-camera moving Mesh and InstancedMesh emit non-zero GPU motion vectors', async () => {
    const size = 64;
    const motionBlur = {
      shutterAngle: 360,
      maxRadiusPixels: 24,
      sampleCount: 12,
      targetFps: 60,
      deltaSeconds: 1 / 60,
    } as const;
    const baseOpts = {
      width: size,
      height: size,
      viewport: [0, 0, size, size] as const,
      clearColor: new Color(0x000000),
      clearAlpha: 1,
      toneMapping: 0 as const,
      toneMappingExposure: 1,
      shadowMapEnabled: false,
      shadowMapAutoUpdate: false,
      updateMatrices: true,
      renderTarget: null,
      motionBlur,
    };

    const readVelocityStats = async (
      kernel: Awaited<ReturnType<typeof createOwnedHeadlessKernel>>,
      host: ThreeDirectKernelHost,
      velTexId: number,
      ticket: number,
    ) => {
      const rec = kernel.beginFrame(900 + ticket, size, size).unwrap();
      rec.requestReadback(velTexId as never, ticket, 0, 0);
      kernel.submitFrame(rec).unwrap();
      const rendererRef = (
        host as unknown as {
          requireRenderer(): {
            readbackTicket(id: number): Promise<{ unwrap(): { pixels: Uint8Array } }>;
          };
        }
      ).requireRenderer();
      const rb = (await rendererRef.readbackTicket(ticket)).unwrap();
      const words = new Uint32Array(
        rb.pixels.buffer,
        rb.pixels.byteOffset,
        rb.pixels.byteLength / 4,
      );
      let count = 0;
      let sumVx = 0;
      for (let i = 0; i < words.length; i++) {
        const w = words[i] ?? 0;
        if (w !== 0) {
          count += 1;
          sumVx += decodePackedVelocityX(w);
        }
      }
      return { count, meanVx: count > 0 ? sumVx / count : 0 };
    };

    // (a) Moving THREE.Mesh vs stationary THREE.Mesh under stationary camera
    const kernelA = await createOwnedHeadlessKernel();
    const errsA: string[] = [];
    kernelA.onDeviceError((m) => errsA.push(m));
    let velTexA = 0;
    const origCreateA = kernelA.assets.createTexture.bind(kernelA.assets);
    kernelA.assets.createTexture = (desc, data) => {
      const r = origCreateA(desc, data);
      if (r.ok && desc.label === 'scene-velocity') velTexA = r.value;
      return r;
    };
    const hostA = new ThreeDirectKernelHost({ kernel: kernelA, headless: true });
    try {
      await hostA.init();
      expect(hostA.getSceneVelocityHandle()).toBeDefined();
      const scene = new Scene();
      const backdrop = new Mesh(
        new PlaneGeometry(12, 12),
        new MeshBasicMaterial({ color: 0x050820 }),
      );
      backdrop.position.set(0, 0, -1.5);
      scene.add(backdrop);
      const camera = new PerspectiveCamera(50, 1, 0.1, 50);
      camera.position.set(0, 0, 3.0);
      camera.lookAt(0, 0, 0);
      const box = new Mesh(
        new BoxGeometry(0.45, 0.9, 0.2),
        new MeshBasicMaterial({ color: 0xffffff }),
      );
      scene.add(box);

      box.position.set(0.35, 0, 0);
      await hostA.renderAndReadback(scene, camera, baseOpts);
      const stat2 = await hostA.renderAndReadback(scene, camera, baseOpts);
      expect(velTexA).toBeGreaterThan(0);
      const statVel = await readVelocityStats(kernelA, hostA, velTexA, 7801);
      expect(statVel.count).toBe(0);

      hostA.resetTemporalHistory();
      box.position.set(-0.35, 0, 0);
      await hostA.renderAndReadback(scene, camera, baseOpts);
      box.position.set(0.35, 0, 0);
      const mov2 = await hostA.renderAndReadback(scene, camera, baseOpts);
      const movVel = await readVelocityStats(kernelA, hostA, velTexA, 7802);
      expect(errsA).toEqual([]);
      expect(movVel.count).toBeGreaterThan(100);
      expect(Math.abs(movVel.meanVx)).toBeGreaterThan(0.1);
      expect(sumAbsRgbDiff(mov2.pixels, stat2.pixels)).toBeGreaterThan(1500);
    } finally {
      hostA.dispose();
      kernelA.dispose();
    }

    // (b) Moving THREE.InstancedMesh vs stationary THREE.InstancedMesh under stationary camera
    const kernelB = await createOwnedHeadlessKernel();
    const errsB: string[] = [];
    kernelB.onDeviceError((m) => errsB.push(m));
    let velTexB = 0;
    const origCreateB = kernelB.assets.createTexture.bind(kernelB.assets);
    kernelB.assets.createTexture = (desc, data) => {
      const r = origCreateB(desc, data);
      if (r.ok && desc.label === 'scene-velocity') velTexB = r.value;
      return r;
    };
    const hostB = new ThreeDirectKernelHost({ kernel: kernelB, headless: true });
    try {
      await hostB.init();
      const scene = new Scene();
      const backdrop = new Mesh(
        new PlaneGeometry(12, 12),
        new MeshBasicMaterial({ color: 0x050820 }),
      );
      backdrop.position.set(0, 0, -1.5);
      scene.add(backdrop);
      const camera = new PerspectiveCamera(50, 1, 0.1, 50);
      camera.position.set(0, 0, 3.0);
      camera.lookAt(0, 0, 0);
      const inst = new InstancedMesh(
        new BoxGeometry(0.45, 0.9, 0.2),
        new MeshBasicMaterial({ color: 0xffffff }),
        2,
      );
      scene.add(inst);
      const m = new Matrix4();

      inst.setMatrixAt(0, m.makeTranslation(0.35, 0, 0));
      inst.setMatrixAt(1, m.makeTranslation(0, -0.8, 0));
      inst.instanceMatrix.needsUpdate = true;
      await hostB.renderAndReadback(scene, camera, baseOpts);
      const statInst2 = await hostB.renderAndReadback(scene, camera, baseOpts);
      const statInstVel = await readVelocityStats(kernelB, hostB, velTexB, 7803);
      expect(statInstVel.count).toBe(0);

      hostB.resetTemporalHistory();
      inst.setMatrixAt(0, m.makeTranslation(-0.35, 0, 0));
      inst.instanceMatrix.needsUpdate = true;
      await hostB.renderAndReadback(scene, camera, baseOpts);
      inst.setMatrixAt(0, m.makeTranslation(0.35, 0, 0));
      inst.instanceMatrix.needsUpdate = true;
      const movInst2 = await hostB.renderAndReadback(scene, camera, baseOpts);
      const movInstVel = await readVelocityStats(kernelB, hostB, velTexB, 7804);
      expect(errsB).toEqual([]);
      expect(movInstVel.count).toBeGreaterThan(100);
      expect(Math.abs(movInstVel.meanVx)).toBeGreaterThan(0.1);
      expect(sumAbsRgbDiff(movInst2.pixels, statInst2.pixels)).toBeGreaterThan(1500);
    } finally {
      hostB.dispose();
      kernelB.dispose();
    }
  });
});
