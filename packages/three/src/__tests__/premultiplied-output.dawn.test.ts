import * as THREE from '@forgeax/engine/three';
import { decodeImage, toRgba8 } from '@forgeax/engine-rhi-debug';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';
import { displayPixels, readyFrames, SIZE, verifyReplay } from './render.fixture';

it('encodes unassociated color before premultiplication, including tone mapping and clear alpha', {
  timeout: 120000,
}, async () => {
  const target = offscreenCanvas(SIZE);
  const renderer = new THREE.WebGPURenderer({
    canvas: target.canvas as unknown as OffscreenCanvas,
    forgeax: {
      headless: true,
      // The host takes each display frame, so the renderer keeps one to read back.
      presentCanvas: () => {},
      bundler: { shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()) },
    },
  });
  const scene = new THREE.Scene(),
    camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.z = 5;
  const geometry = new THREE.PlaneGeometry(2, 2);
  const red = new THREE.MeshBasicMaterial({
    color: 0xff0000,
    transparent: true,
    opacity: 0.5,
    depthWrite: false,
  });
  const blue = new THREE.MeshBasicMaterial({
    color: 0x0000ff,
    transparent: true,
    opacity: 0.5,
    depthWrite: false,
  });
  const far = new THREE.Mesh(geometry, red),
    near = new THREE.Mesh(geometry, blue);
  far.position.z = -0.1;
  scene.add(far, near);
  renderer.setTransparentSort((a, b) => (a.z ?? 0) - (b.z ?? 0));
  const center = (capture: THREE.ThreeFrameCapture) => {
    const bytes = displayPixels(capture),
      offset = (64 * SIZE + 64) * 4;
    return Array.from(bytes.subarray(offset, offset + 4));
  };
  // The frame handed to the host for presentation, as opposed to a capture's own readback.
  const presentedCenter = async () => {
    const directHost = Reflect.get(renderer, 'directHost') as
      | {
          readbackLastDisplay(): Promise<
            { pixels: Uint8Array; width: number; height: number; format: string } | undefined
          >;
        }
      | undefined;
    const rb = await directHost?.readbackLastDisplay();
    if (rb === undefined) throw new Error('Missing presented frame');
    const bytes = toRgba8(
        decodeImage(rb.pixels, {
          width: rb.width,
          height: rb.height,
          format: rb.format as 'rgba8unorm' | 'bgra8unorm',
          bytesPerRow: rb.width * 4,
        }).unwrap(),
      ),
      offset = (64 * SIZE + 64) * 4;
    return Array.from(bytes.subarray(offset, offset + 4));
  };
  const matches = (actual: readonly (number | undefined)[], expected: readonly number[]) => {
    for (const [index, value] of expected.entries())
      expect(Math.abs((actual[index] ?? 0) - value)).toBeLessThanOrEqual(1);
  };
  try {
    await renderer.init();
    await readyFrames(renderer, scene, camera, 1);
    const light = new THREE.PointLight(0xffffff, 2);
    for (let frame = 1; frame < 60; frame++) {
      far.position.x = (frame % 5) * 0.01;
      near.visible = frame % 3 !== 0;
      if (frame % 2 === 0) scene.add(light);
      else light.removeFromParent();
      await readyFrames(renderer, scene, camera, 1);
    }
    far.position.x = 0;
    near.visible = true;
    light.removeFromParent();
    await readyFrames(renderer, scene, camera, 1);
    matches(center(await renderer.captureFrame(scene, camera)), [160, 0, 117, 191]);
    renderer.samples = 4;
    await readyFrames(renderer, scene, camera, 1);
    matches(await presentedCenter(), [160, 0, 117, 191]);
    matches(center(await renderer.captureFrame(scene, camera)), [160, 0, 117, 191]);
    renderer.samples = 0;
    renderer.toneMapping = THREE.ReinhardToneMapping;
    await readyFrames(renderer, scene, camera, 1);
    const toned = await renderer.captureFrame(scene, camera);
    // Analytic premultiplied linear composite: (0.5, 0, 0.25, 0.75).
    // Divide by coverage, apply per-channel Reinhard and sRGB, then multiply coverage.
    const encode = (linear: number) => 1.055 * linear ** (1 / 2.4) - 0.055;
    matches(center(toned), [
      Math.round(encode(0.4) * 0.75 * 255),
      0,
      Math.round(encode(0.25) * 0.75 * 255),
      191,
    ]);
    await verifyReplay(toned, 'r187-premultiplied-tone');
    renderer.toneMapping = THREE.NoToneMapping;
    THREE.setThreeOutputEffects(renderer, camera, { fxaa: true });
    await readyFrames(renderer, scene, camera, 1);
    const filtered = await renderer.captureFrame(scene, camera);
    matches(center(filtered), [160, 0, 117, 191]);
    const defaultPixel = center(filtered);
    THREE.setThreeOutputEffects(renderer, camera, {
      temperature: 8000,
      lens: { vignetteIntensity: 0.4, grainIntensity: 0.02 },
    });
    await readyFrames(renderer, scene, camera, 1);
    const graded = await renderer.captureFrame(scene, camera);
    const gradedPixel = center(graded);
    expect(gradedPixel[3]).toBe(191);
    expect(gradedPixel).not.toEqual(defaultPixel);
    matches(Array.from(displayPixels(graded).subarray(0, 4)), [0, 0, 0, 0]);
    THREE.setThreeOutputEffects(renderer, camera, null);
    for (const alpha of [0, 0.5, 1]) {
      renderer.setClearColor(0x336699, alpha);
      const empty = new THREE.Scene();
      await readyFrames(renderer, empty, camera, 1);
      const physical = await presentedCenter();
      const captured = center(await renderer.captureFrame(empty, camera));
      expect(physical).toEqual(captured);
      matches(
        captured,
        [51, 102, 153, 255].map((value) => Math.round(value * alpha)),
      );
    }
  } finally {
    await renderer.dispose();
    geometry.dispose();
    red.dispose();
    blue.dispose();
    target.destroy();
  }
});
