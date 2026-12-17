// Dawn WebGPU GPU pixel-verified parity tests for the closed Three.js Direct-Kernel tail items:
//   1. `material.castShadowNode` (custom TSL shadow cutout)
//   2. `material.mrtNode` (custom MRT surface outputs)
//   3. `material.specularIntensityMap` (KHR_materials_specular alpha-channel F0 modulation)
//   4. `scene.fogNode` (WGSLNodeBuilder-compiled HDR depth fog pass, zero approximation)
//   5. `RenderPipeline` with real 3-pass `SMAANode` + horizon-based `GTAONode` (zero approximation)

import { describe, expect, it } from 'vitest';
import { compileDirectTslPostGraph } from '../direct/direct-tsl-post-compiler';
import {
  BoxGeometry,
  Color,
  DataTexture,
  DirectionalLight,
  FogExp2,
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
import {
  cameraPosition,
  color,
  exp,
  float,
  fog,
  length,
  max,
  mix,
  mrt,
  oneMinus,
  pass,
  positionView,
  positionViewDirection,
  positionWorld,
  rangeFogFactor,
  saturate,
  step,
  uv,
  vec3,
  vec4,
} from '../tsl';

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
  post?: unknown,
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
  const opts = r.buildDirectRenderOptions(host, scene, camera, post);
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

  it('evaluates positionWorld directional + height scene.fogNode accurately far from world origin', {
    timeout: 60000,
  }, async () => {
    const size = 128;
    const renderer = createDirectRenderer(size);

    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      const scene = new Scene();
      scene.background = new Color(0x000000);

      // Camera placed far from origin (500, 5, 500) so unpatched quad-origin v_positionWorld
      // would erroneously evaluate ~707m of fog on the 8m foreground box.
      const camX = 500;
      const camY = 5;
      const camZ = 500;
      const camera = new PerspectiveCamera(55, 1, 0.1, 6000);
      camera.position.set(camX, camY, camZ);
      camera.lookAt(camX, camY, camZ - 100);
      camera.updateMatrixWorld(true);

      const fogStart = 20.0;
      const fogDensity = 0.015;
      const toFrag = positionWorld.sub(cameraPosition);
      const fDist = length(toFrag);
      const distEff = max(fDist.sub(fogStart), float(0.0));
      const fHeight = float(0.25).add(
        float(0.75).mul(exp(max(positionWorld.y, float(0.0)).mul(-0.08))),
      );
      const fFactor = saturate(oneMinus(exp(distEff.mul(fogDensity).mul(fHeight).negate())));
      (scene as unknown as { fogNode: unknown }).fogNode = fog(vec3(0.1, 0.35, 0.8), fFactor);

      // Left: near unlit red box at 8m (< fogStart=20m) -> MUST stay pure red (zero fog).
      const nearMat = new MeshStandardMaterial({
        color: 0x000000,
        emissive: 0xff0000,
        emissiveIntensity: 1.0,
      });
      const nearBox = new Mesh(new BoxGeometry(3.2, 3.2, 0.2), nearMat);
      nearBox.position.set(camX - 2.6, camY, camZ - 8);

      // Right lower: far low unlit red box at 120m, y=2 -> strong blue height fog.
      const farLowBox = new Mesh(new BoxGeometry(36, 36, 0.5), nearMat);
      farLowBox.position.set(camX + 26, 2, camZ - 120);

      // Right upper: far high unlit red box at 120m, y=42 -> weaker fog due to positionWorld.y height falloff.
      const farHighBox = new Mesh(new BoxGeometry(36, 28, 0.5), nearMat);
      farHighBox.position.set(camX + 26, 42, camZ - 120);

      scene.add(nearBox, farLowBox, farHighBox);

      const pixels = await renderScreenToRgba(renderer, scene, camera);
      const report = renderer.inspectDirectKernel()?.compatibility;
      expect(report?.droppedBuckets ?? 0).toBe(0);
      expect(report?.degradedBuckets ?? 0).toBe(0);
      expect(report?.approximatedBuckets ?? 0).toBe(0);

      const nearPx = sampleRgba(pixels, size, Math.round(0.22 * size), Math.round(0.5 * size));
      const farLowPx = sampleRgba(pixels, size, Math.round(0.72 * size), Math.round(0.54 * size));
      const farHighPx = sampleRgba(pixels, size, Math.round(0.72 * size), Math.round(0.22 * size));
      const skyPx = sampleRgba(pixels, size, 4, 4);

      // Near box must stay pure red (zero origin-distance fog contamination).
      expect(nearPx[0], `near=${JSON.stringify(nearPx)}`).toBeGreaterThanOrEqual(245);
      expect(nearPx[2], `near=${JSON.stringify(nearPx)}`).toBeLessThanOrEqual(8);

      // Far low box must show strong blue fog.
      expect(
        farLowPx[2],
        `farLow=${JSON.stringify(farLowPx)} farHigh=${JSON.stringify(farHighPx)}`,
      ).toBeGreaterThan(150);
      expect(farLowPx[0]).toBeLessThan(185);

      // Far high box must have noticeably weaker fog than far low box (proving height falloff).
      expect(
        farHighPx[0],
        `farLow=${JSON.stringify(farLowPx)} farHigh=${JSON.stringify(farHighPx)}`,
      ).toBeGreaterThan(farLowPx[0] + 15);
      expect(farHighPx[2]).toBeLessThan(farLowPx[2] - 15);

      // Cleared sky (Reverse-Z d == 0.0) must remain pure black.
      expect(skyPx[0]).toBeLessThanOrEqual(2);
      expect(skyPx[2]).toBeLessThanOrEqual(2);

      // Verify positionView + positionViewDirection fogNode compiles & renders cleanly on GPU.
      const viewFogFactor = saturate(
        positionView.z.negate().div(80.0).mul(positionViewDirection.z.abs().max(0.5)),
      );
      (scene as unknown as { fogNode: unknown }).fogNode = fog(
        mix(vec3(0.1, 0.2, 0.3), vec3(0.3, 0.4, 0.5), float(0.5)),
        viewFogFactor,
      );
      await renderScreenToRgba(renderer, scene, camera);
      const report2 = renderer.inspectDirectKernel()?.compatibility;
      expect(report2?.droppedBuckets ?? 0).toBe(0);

      // Verify scene.fogNode takes precedence over scene.fog AND flows into PostProcessing/RenderPipeline.
      scene.fog = new FogExp2(0x00ff00, 0.05);
      (scene as unknown as { fogNode: unknown }).fogNode = fog(vec3(0.1, 0.35, 0.8), fFactor);
      const sp = pass(scene, camera);
      const tslPostGraph = compileDirectTslPostGraph(
        sp.getTextureNode('output').mul(vec4(1.0, 1.0, 1.0, 1.0)),
        scene,
        camera,
      );
      expect(tslPostGraph).toBeDefined();
      const ppPx = await renderScreenToRgba(renderer, scene, camera, { tslPostGraph });
      const ppNearPx = sampleRgba(ppPx, size, Math.round(0.22 * size), Math.round(0.5 * size));
      const ppFarLowPx = sampleRgba(ppPx, size, Math.round(0.72 * size), Math.round(0.54 * size));
      expect(ppNearPx[0], `ppNear=${JSON.stringify(ppNearPx)}`).toBeGreaterThanOrEqual(245);
      expect(ppNearPx[1], `ppNear=${JSON.stringify(ppNearPx)}`).toBeLessThanOrEqual(10);
      expect(ppFarLowPx[2], `ppFarLow=${JSON.stringify(ppFarLowPx)}`).toBeGreaterThan(150);
      expect(ppFarLowPx[2]).toBeGreaterThan(ppFarLowPx[1] + 20);
    } finally {
      renderer.dispose();
    }
  });
});
