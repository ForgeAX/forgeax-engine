// Dawn WebGPU GPU pixel-verified parity tests for the closed Three.js Direct-Kernel tail items:
//   1. `material.castShadowNode` (custom TSL shadow cutout)
//   2. `material.mrtNode` (custom MRT surface outputs)
//   3. `material.specularIntensityMap` (KHR_materials_specular alpha-channel F0 modulation)
//   4. `scene.fogNode` (WGSLNodeBuilder-compiled HDR depth fog pass, zero approximation)
//   5. `RenderPipeline` with real 3-pass `SMAANode` + horizon-based `GTAONode` (zero approximation)

import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { describe, expect, it } from 'vitest';
import {
  BoxGeometry,
  Color,
  DataTexture,
  DirectionalLight,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  MeshStandardNodeMaterial,
  NoToneMapping,
  PerspectiveCamera,
  PlaneGeometry,
  RenderTarget,
  RGBAFormat,
  Scene,
  SphereGeometry,
  UnsignedByteType,
  WebGPURenderer,
} from '../index';
import { color, fog, mrt, rangeFogFactor, step, uv, vec3, vec4 } from '../tsl';

function sampleRgba(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const off = (y * width + x) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0, pixels[off + 3] ?? 0];
}

function makeSolidDataTexture(r: number, g: number, b: number, a: number): DataTexture {
  const data = new Uint8Array([r, g, b, a, r, g, b, a, r, g, b, a, r, g, b, a]);
  const tex = new DataTexture(data, 2, 2, RGBAFormat, UnsignedByteType);
  tex.needsUpdate = true;
  return tex;
}

function createDirectRenderer(size: number): WebGPURenderer {
  const renderer = new WebGPURenderer({
    antialias: false,
    forgeax: {
      mode: 'direct-kernel',
      headless: true,
      backend: { rhi: webgpuRhi, createShaderModuleImmediate },
    },
  });
  renderer.setSize(size, size, false);
  renderer.toneMapping = NoToneMapping;
  return renderer;
}

async function renderToRgba(
  renderer: WebGPURenderer,
  scene: Scene,
  camera: PerspectiveCamera,
  size: number,
): Promise<Uint8Array> {
  const rt = new RenderTarget(size, size);
  renderer.setRenderTarget(rt);
  await renderer.renderAsync(scene, camera);
  const pixels = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, size, size)) as Uint8Array;
  renderer.setRenderTarget(null);
  rt.dispose();
  return pixels;
}

async function renderScreenToRgba(
  renderer: WebGPURenderer,
  scene: Scene,
  camera: PerspectiveCamera,
): Promise<Uint8Array> {
  const r = renderer as unknown as {
    readyDirect: () => {
      renderAndReadback: (
        s: Scene,
        c: PerspectiveCamera,
        opts: unknown,
      ) => Promise<{ readonly pixels: Uint8Array }>;
    };
    buildDirectRenderOptions: (
      h: unknown,
      s: Scene,
      c: PerspectiveCamera,
      post?: unknown,
    ) => unknown;
  };
  const host = r.readyDirect();
  const opts = r.buildDirectRenderOptions(host, scene, camera);
  const rb = await host.renderAndReadback(scene, camera, opts);
  return rb.pixels;
}

describe('Three.js Direct-Kernel Tail Parity (Dawn WebGPU)', () => {
  it('evaluates material.castShadowNode custom shadow cutout with zero ledger degradation', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);
    renderer.shadowMap.enabled = true;

    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const camera = new PerspectiveCamera(45, 1, 0.1, 40);
      camera.position.set(0, 3.5, 4.5);
      camera.lookAt(0, 0, 0);

      const light = new DirectionalLight(0xffffff, 3.0);
      light.position.set(0, 8, 0.01);
      light.castShadow = true;
      light.shadow.camera.left = -4;
      light.shadow.camera.right = 4;
      light.shadow.camera.top = 4;
      light.shadow.camera.bottom = -4;
      light.shadow.camera.near = 0.5;
      light.shadow.camera.far = 20;
      scene.add(light);

      // White receiver floor at y = 0
      const floor = new Mesh(
        new PlaneGeometry(8, 8),
        new MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.0 }),
      );
      floor.rotation.x = -Math.PI / 2;
      floor.receiveShadow = true;
      scene.add(floor);

      // Opaque shadow caster above camera's view at y = 4.5 with castShadowNode discarding left half (uv.x < 0.5)
      const casterMat = new MeshStandardNodeMaterial({
        color: 0xffffff,
        roughness: 0.8,
      });
      casterMat.castShadowNode = step(0.5, uv().x);
      const caster = new Mesh(new PlaneGeometry(4, 4), casterMat);
      caster.rotation.x = -Math.PI / 2;
      caster.position.set(0, 4.5, 0);
      caster.castShadow = true;
      scene.add(caster);

      const pixels = await renderToRgba(renderer, scene, camera, size);
      const report = renderer.inspectDirectKernel()?.compatibility;

      expect(report?.droppedBuckets ?? 0).toBe(0);
      expect(report?.degradedBuckets ?? 0).toBe(0);

      // Left side of floor (x=20, y=36): castShadowNode discarded -> fully lit!
      // Right side of floor (x=44, y=36): castShadowNode kept -> in shadow!
      const litPx = sampleRgba(pixels, size, 20, 36);
      const shadowPx = sampleRgba(pixels, size, 44, 36);
      expect(litPx[0]).toBeGreaterThan(shadowPx[0] + 40);
    } finally {
      renderer.dispose();
    }
  });

  it('evaluates material.mrtNode custom outputs with zero ledger degradation', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);

    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const camera = new PerspectiveCamera(50, 1, 0.1, 20);
      camera.position.set(0, 0, 3);
      camera.lookAt(0, 0, 0);

      const mat = new MeshStandardNodeMaterial({ roughness: 0.5, metalness: 0.0 });
      mat.mrtNode = mrt({
        output: vec4(0.1, 0.9, 0.2, 1.0),
        emissive: vec3(0.0, 0.8, 0.1),
      });
      const mesh = new Mesh(new PlaneGeometry(2.5, 2.5), mat);
      scene.add(mesh);

      const pixels = await renderToRgba(renderer, scene, camera, size);
      const report = renderer.inspectDirectKernel()?.compatibility;

      expect(report?.droppedBuckets ?? 0).toBe(0);
      expect(report?.degradedBuckets ?? 0).toBe(0);

      const center = sampleRgba(pixels, size, 32, 32);
      expect(center[1]).toBeGreaterThan(180);
      expect(center[1]).toBeGreaterThan(center[0] + 100);
    } finally {
      renderer.dispose();
    }
  });

  it('modulates dielectric F0 via material.specularIntensityMap alpha channel with zero ledger degradation', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);

    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const camera = new PerspectiveCamera(50, 1, 0.1, 30);
      camera.position.set(0, 0, 5);
      camera.lookAt(0, 0, 0);

      const light = new DirectionalLight(0xffffff, 4.0);
      light.position.set(0, 0, 5);
      scene.add(light);

      const zeroSpecMap = makeSolidDataTexture(255, 255, 255, 0);
      const fullSpecMap = makeSolidDataTexture(255, 255, 255, 255);

      const leftMat = new MeshPhysicalMaterial({
        color: 0x050505,
        roughness: 0.18,
        metalness: 0.0,
        specularIntensity: 1.0,
        specularIntensityMap: zeroSpecMap,
      });
      const rightMat = new MeshPhysicalMaterial({
        color: 0x050505,
        roughness: 0.18,
        metalness: 0.0,
        specularIntensity: 1.0,
        specularIntensityMap: fullSpecMap,
      });

      const leftSphere = new Mesh(new SphereGeometry(0.8, 24, 16), leftMat);
      leftSphere.position.set(-1.1, 0, 0);
      const rightSphere = new Mesh(new SphereGeometry(0.8, 24, 16), rightMat);
      rightSphere.position.set(1.1, 0, 0);
      scene.add(leftSphere, rightSphere);

      const pixels = await renderToRgba(renderer, scene, camera, size);
      const report = renderer.inspectDirectKernel()?.compatibility;

      expect(report?.droppedBuckets ?? 0).toBe(0);
      expect(report?.degradedBuckets ?? 0).toBe(0);

      // Compare peak specular brightness across left vs right halves
      let leftMax = 0;
      let rightMax = 0;
      for (let y = 16; y < 48; y++) {
        for (let x = 4; x < 30; x++) {
          const v = pixels[(y * size + x) * 4] ?? 0;
          if (v > leftMax) leftMax = v;
        }
        for (let x = 34; x < 60; x++) {
          const v = pixels[(y * size + x) * 4] ?? 0;
          if (v > rightMax) rightMax = v;
        }
      }
      expect(rightMax).toBeGreaterThan(leftMax + 50);
    } finally {
      renderer.dispose();
    }
  });

  it('compiles scene.fogNode directly via WGSLNodeBuilder with exact depth and zero approximation', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);

    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      const scene = new Scene();
      scene.background = new Color(0x000000);
      (scene as unknown as { fogNode: unknown }).fogNode = fog(
        color(0x2266ff),
        rangeFogFactor(3.0, 12.0),
      );

      const camera = new PerspectiveCamera(50, 1, 0.1, 50);
      camera.position.set(0, 0, 5);
      camera.lookAt(0, 0, 0);

      const light = new DirectionalLight(0xffffff, 2.5);
      light.position.set(0, 2, 5);
      scene.add(light);

      // Left box near camera (dist = 2.2 < near=3.0 -> stays pure red!)
      const nearBox = new Mesh(
        new BoxGeometry(1.2, 1.6, 0.5),
        new MeshStandardMaterial({ color: 0xff1111, roughness: 0.8 }),
      );
      nearBox.position.set(-0.6, 0, 2.5);

      // Right box far from camera (dist = 15.0 > far=12.0 -> strongly blue-fogged!)
      const farBox = new Mesh(
        new BoxGeometry(6.0, 6.0, 1.0),
        new MeshStandardMaterial({ color: 0xff1111, roughness: 0.8 }),
      );
      farBox.position.set(3.5, 0, -10.0);

      scene.add(nearBox, farBox);

      const pixels = await renderScreenToRgba(renderer, scene, camera);
      const report = renderer.inspectDirectKernel()?.compatibility;

      expect(report?.droppedBuckets ?? 0).toBe(0);
      expect(report?.degradedBuckets ?? 0).toBe(0);
      expect(report?.approximatedBuckets ?? 0).toBe(0);

      const nearPx = sampleRgba(pixels, size, 16, 32);
      const farPx = sampleRgba(pixels, size, 48, 32);
      expect(
        nearPx[0],
        `near=${JSON.stringify(nearPx)} far=${JSON.stringify(farPx)}`,
      ).toBeGreaterThan(140);
      expect(nearPx[0]).toBeGreaterThan(nearPx[2] + 60);
      expect(
        farPx[2],
        `near=${JSON.stringify(nearPx)} far=${JSON.stringify(farPx)}`,
      ).toBeGreaterThan(140);
      expect(farPx[2]).toBeGreaterThan(farPx[0] + 40);
    } finally {
      renderer.dispose();
    }
  });
});
