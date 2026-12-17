import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  BasicShadowMap,
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  DirectionalLight,
  DoubleSide,
  EquirectangularReflectionMapping,
  FloatType,
  HemisphereLight,
  InstancedMesh,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  NormalBlending,
  Object3D,
  PCFShadowMap,
  PCFSoftShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  RepeatWrapping,
  RGBAFormat,
  Scene,
  SphereGeometry,
  SRGBColorSpace,
  UnsignedByteType,
  Vector2,
} from 'three/src/Three.Core.js';
import { vec4 } from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { extractDirectLighting } from '../direct/direct-camera-env';
import { bakeEquirectCubemapPayload } from '../direct/direct-texture-packing';
import { MeshStandardNodeMaterial, WebGPURenderer } from '../index';

function avgRegionLuma(
  pixels: Uint8Array,
  w: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      const r = pixels[i] ?? 0;
      const g = pixels[i + 1] ?? 0;
      const b = pixels[i + 2] ?? 0;
      sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

function makeStudioEquirect(width = 128, height = 64): DataTexture {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const phi = (1 - v) * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const theta = (u - 0.5) * Math.PI * 2;
      const dx = sinPhi * Math.cos(theta);
      const dy = cosPhi;
      const dz = sinPhi * Math.sin(theta);
      const sky = Math.max(0, dy);
      const ground = Math.max(0, -dy);
      let r = 0.22 + 0.48 * sky + 0.08 * ground;
      let g = 0.23 + 0.5 * sky + 0.08 * ground;
      let b = 0.26 + 0.56 * sky + 0.09 * ground;
      const keyDot = dx * -0.55 + dy * 0.65 + dz * 0.52;
      if (keyDot > 0.92) {
        const boost = 5.5 * ((keyDot - 0.92) / 0.08) ** 0.5;
        r += boost * 1.05;
        g += boost * 0.98;
        b += boost * 0.9;
      }
      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 1.0;
    }
  }
  const tex = new DataTexture(data, width, height, RGBAFormat, FloatType);
  tex.mapping = EquirectangularReflectionMapping;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

interface DirectReadbackHarness {
  readyDirect(): {
    renderAndReadback(
      s: Scene,
      c: PerspectiveCamera,
      o: unknown,
    ): Promise<{ readonly pixels: Uint8Array }>;
  };
  buildDirectRenderOptions(h: unknown, s: Scene, c: PerspectiveCamera): unknown;
}

describe('Wave 4d rendering parity fixes (#34, #33, #18, castShadowNode)', () => {
  it('samples 128x64 equirect at 64x64 footprint and upsamples to 128x128 PMREM keeping 4x4 irradiance mip (#33, #29, #37)', () => {
    const lowRes = makeStudioEquirect(128, 64);
    const lowCube = bakeEquirectCubemapPayload(lowRes.image, false, false);
    expect(lowCube).toBeDefined();
    expect(lowCube?.faceSize).toBe(128);
    expect(lowCube?.mipCount).toBe(6); // 128, 64, 32, 16, 8 (GGX specMaxMip=4) + 4x4 (diffuse irradiance)
    expect((lowCube?.faceSize ?? 0) >> ((lowCube?.mipCount ?? 1) - 1)).toBe(4);

    const hiRes = makeStudioEquirect(512, 256);
    const hiCube = bakeEquirectCubemapPayload(hiRes.image, false, false);
    expect(hiCube).toBeDefined();
    expect(hiCube?.faceSize).toBe(128);
    expect(hiCube?.mipCount).toBe(6);
    expect((hiCube?.faceSize ?? 0) >> ((hiCube?.mipCount ?? 1) - 1)).toBe(4);
  });

  it('sorts transparent InstancedMesh by mesh origin and shares one draw bucket with mist (#34)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 160;
    const h = 120;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    await renderer.init();
    renderer.setSize(w, h, false);
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;

    try {
      const scene = new Scene();
      scene.background = new Color(0x0c1320);
      const camera = new PerspectiveCamera(45, w / h, 0.1, 60);
      camera.position.set(0, 0, 8);
      camera.lookAt(0, 0, 0);

      // Transparent InstancedMesh whose mesh origin is at z = 0 (in front of mist at z = -1.5),
      // while half its instances lie behind z = -1.5. Three.js sorts the entire InstancedMesh as
      // one draw item at its matrixWorld origin (z = 0), so additive streaks draw AFTER the mist
      // without being attenuated by mist NormalBlending.
      const count = 80;
      const streaks = new InstancedMesh(
        new PlaneGeometry(4.0, 4.0),
        new MeshBasicMaterial({
          color: 0xffffff,
          transparent: true,
          opacity: 0.04,
          blending: AdditiveBlending,
          depthWrite: false,
          side: DoubleSide,
        }),
        count,
      );
      const pose = new Object3D();
      for (let i = 0; i < count; i++) {
        pose.position.set(0, 0, i < count / 2 ? -3.0 : 1.0);
        pose.updateMatrix();
        streaks.setMatrixAt(i, pose.matrix);
      }
      streaks.instanceMatrix.needsUpdate = true;
      scene.add(streaks);

      // Dense dark mist layers behind the InstancedMesh origin (z = -1.5). If streaks were
      // bucketed per-instance behind the mist, these layers would heavily darken the streaks.
      const mistMat = new MeshBasicMaterial({
        color: 0x080c14,
        transparent: true,
        opacity: 0.45,
        blending: NormalBlending,
        depthWrite: false,
        side: DoubleSide,
      });
      const mistGeo = new PlaneGeometry(5.0, 5.0);
      for (let layer = 0; layer < 6; layer++) {
        const m = new Mesh(mistGeo, mistMat);
        m.position.set(0, 0, -1.8 + layer * 0.08);
        scene.add(m);
      }

      const harness = renderer as unknown as DirectReadbackHarness;
      const host = harness.readyDirect();
      const { pixels } = await host.renderAndReadback(
        scene,
        camera,
        harness.buildDirectRenderOptions(host, scene, camera),
      );

      // Center receives all 80 additive instances drawn AFTER mist; without origin sort + shared
      // bucket, the 40 back instances would be darkened by ~97% through 6 mist layers.
      const centerLuma = avgRegionLuma(pixels, w, 60, 40, 100, 80);
      expect(centerLuma).toBeGreaterThan(170);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 30000);

  it('keeps anisotropic grazing specular monotonic on normal-mapped spheres (#18)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 160;
    const h = 160;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    await renderer.init();
    renderer.setSize(w, h, false);
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;

    try {
      const scene = new Scene();
      scene.background = new Color(0xc4cdd8);
      scene.environment = makeStudioEquirect(128, 64);
      const camera = new PerspectiveCamera(30, w / h, 0.1, 60);
      camera.position.set(0, 0.2, 6.2);
      camera.lookAt(0, 0, 0);

      const rimSun = new DirectionalLight(0xfff6ea, 3.2);
      rimSun.position.set(2.5, 5.5, -6.5);
      scene.add(rimSun);
      const keyFill = new DirectionalLight(0xdce8f8, 1.0);
      keyFill.position.set(-4.5, 3.5, 5.5);
      scene.add(keyFill);
      scene.add(new HemisphereLight(0xcfe0f5, 0x565a62, 0.65));

      const size = 64;
      const normData = new Uint8Array(size * size * 4);
      for (let y = 0; y < size; y++) {
        const v = y / size;
        for (let x = 0; x < size; x++) {
          const u = x / size;
          const nx = Math.cos(u * Math.PI * 24) * 0.62;
          const ny = Math.sin(v * Math.PI * 6) * 0.18;
          const nz = Math.sqrt(Math.max(0.04, 1 - nx * nx - ny * ny));
          const idx = (y * size + x) * 4;
          normData[idx] = Math.round((nx * 0.5 + 0.5) * 255);
          normData[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
          normData[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
          normData[idx + 3] = 255;
        }
      }
      const normalMap = new DataTexture(normData, size, size, RGBAFormat, UnsignedByteType);
      normalMap.colorSpace = NoColorSpace;
      normalMap.wrapS = RepeatWrapping;
      normalMap.wrapT = ClampToEdgeWrapping;
      normalMap.minFilter = LinearMipmapLinearFilter;
      normalMap.magFilter = LinearFilter;
      normalMap.generateMipmaps = true;
      normalMap.needsUpdate = true;

      const sphere = new Mesh(
        new SphereGeometry(1.05, 48, 32),
        new MeshPhysicalMaterial({
          color: 0x161414,
          normalMap,
          normalScale: new Vector2(1.15, 1.15),
          roughness: 0.32,
          metalness: 0.0,
          anisotropy: 0.72,
          anisotropyRotation: 0.0,
        }),
      );
      scene.add(sphere);

      const harness = renderer as unknown as DirectReadbackHarness;
      const host = harness.readyDirect();
      const { pixels } = await host.renderAndReadback(
        scene,
        camera,
        harness.buildDirectRenderOptions(host, scene, camera),
      );

      // Upper rim peak (near top grazing edge) should be bright, falling off cleanly below it,
      // while the equatorial horizontal anisotropic band remains brightly lit by key + IBL under
      // UE 5.8.1's unit-orthonormal (T, B, n) tangent frame.
      const topRimLuma = avgRegionLuma(pixels, w, 72, 24, 88, 32);
      const midUpperLuma = avgRegionLuma(pixels, w, 72, 38, 88, 46);
      const equatorBandLuma = avgRegionLuma(pixels, w, 70, 50, 90, 68);
      const lowerDarkLuma = avgRegionLuma(pixels, w, 70, 92, 90, 108);
      expect(topRimLuma).toBeGreaterThan(midUpperLuma + 25);
      expect(equatorBandLuma).toBeGreaterThan(lowerDarkLuma + 25);
      expect(equatorBandLuma).toBeGreaterThan(42);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 30000);

  it('preserves map alpha cutout and honors castShadowNode.rgb shadow transmittance on GPU', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 160;
    const h = 160;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    await renderer.init();
    renderer.setSize(w, h, false);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;

    // Half-cutout texture: left half opaque (alpha=255), right half cutout hole (alpha=0).
    const texSize = 32;
    const texBytes = new Uint8Array(texSize * texSize * 4);
    for (let y = 0; y < texSize; y++) {
      for (let x = 0; x < texSize; x++) {
        const idx = (y * texSize + x) * 4;
        texBytes[idx] = 60;
        texBytes[idx + 1] = 140;
        texBytes[idx + 2] = 55;
        texBytes[idx + 3] = x < texSize / 2 ? 255 : 0;
      }
    }
    const leafMap = new DataTexture(texBytes, texSize, texSize, RGBAFormat, UnsignedByteType);
    leafMap.colorSpace = SRGBColorSpace;
    leafMap.needsUpdate = true;

    async function renderCastShadowCase(csVec: [number, number, number, number]): Promise<{
      readonly leafShadowLuma: number;
      readonly holeLuma: number;
      readonly unoccludedLuma: number;
    }> {
      const scene = new Scene();
      scene.background = new Color(0x202428);
      const camera = new PerspectiveCamera(40, w / h, 0.1, 60);
      camera.position.set(0, 7.5, 0.01);
      camera.lookAt(0, 0, 0);

      const sun = new DirectionalLight(0xffffff, 3.0);
      sun.position.set(0, 10, 0.01);
      sun.castShadow = true;
      sun.shadow.mapSize.set(1024, 1024);
      sun.shadow.camera.left = -4;
      sun.shadow.camera.right = 4;
      sun.shadow.camera.top = 4;
      sun.shadow.camera.bottom = -4;
      sun.shadow.camera.near = 1;
      sun.shadow.camera.far = 20;
      sun.shadow.bias = -0.0005;
      scene.add(sun);
      scene.add(new HemisphereLight(0x303844, 0x181c22, 0.25));

      const ground = new Mesh(
        new PlaneGeometry(10, 10),
        new MeshStandardMaterial({ color: 0xd8d8d8, roughness: 0.9, metalness: 0.0 }),
      );
      ground.rotation.x = -Math.PI / 2;
      ground.receiveShadow = true;
      scene.add(ground);

      // Foliage caster suspended above ground, shifted out of direct camera view? Keep it
      // smaller and offset slightly in Z so camera sees its shadow cleanly below it.
      sun.position.set(0, 10, -4.5);
      const foliageMat = new MeshStandardNodeMaterial({
        map: leafMap,
        alphaTest: 0.45,
        side: DoubleSide,
        roughness: 0.8,
        metalness: 0.0,
      });
      foliageMat.castShadowNode = vec4(csVec[0], csVec[1], csVec[2], csVec[3]);

      const caster = new Mesh(new PlaneGeometry(3.2, 2.0), foliageMat);
      caster.rotation.x = -Math.PI / 2;
      caster.position.set(0, 2.2, -1.6);
      caster.castShadow = true;
      scene.add(caster);

      const harness = renderer as unknown as DirectReadbackHarness;
      const host = harness.readyDirect();
      // Render twice so shadow pass + main pass settle on fresh scene.
      const opts = harness.buildDirectRenderOptions(host, scene, camera);
      await host.renderAndReadback(scene, camera, opts);
      const { pixels } = await host.renderAndReadback(scene, camera, opts);

      // Shadow projects toward +Z (bottom half of top-down frame):
      // left half of shadow (x=54..74, y=72..94) is under opaque leaf (tex.a=1),
      // right half (x=86..106, y=72..94) is under cutout hole (tex.a=0),
      // far bottom (x=60..100, y=130..148) is unoccluded lit ground.
      return {
        leafShadowLuma: avgRegionLuma(pixels, w, 54, 72, 74, 94),
        holeLuma: avgRegionLuma(pixels, w, 86, 72, 106, 94),
        unoccludedLuma: avgRegionLuma(pixels, w, 60, 130, 100, 148),
      };
    }

    try {
      const opaque = await renderCastShadowCase([0.0, 0.0, 0.0, 1.0]);
      const translucent = await renderCastShadowCase([0.55, 0.0, 0.0, 1.0]);
      const disabled = await renderCastShadowCase([0.0, 0.0, 0.0, 0.0]);

      // 1. Alpha cutout hole (tex.a = 0) MUST NOT cast a shadow even when castShadowNode.a = 1.0.
      expect(opaque.holeLuma).toBeGreaterThan(opaque.unoccludedLuma - 12);
      expect(translucent.holeLuma).toBeGreaterThan(translucent.unoccludedLuma - 12);

      // 2. Opaque castShadowNode (rgb = 0) casts a strong dark shadow under the leaf half.
      expect(opaque.leafShadowLuma).toBeLessThan(opaque.unoccludedLuma - 60);

      // 3. Translucent foliage castShadowNode (r = 0.55) casts a measurably lighter shadow than
      //    opaque castShadowNode (r = 0.0), while still darker than unoccluded ground.
      expect(translucent.leafShadowLuma).toBeGreaterThan(opaque.leafShadowLuma + 20);
      expect(translucent.leafShadowLuma).toBeLessThan(translucent.unoccludedLuma - 15);

      // 4. Zero-alpha castShadowNode (a = 0) disables shadow casting completely.
      expect(disabled.leafShadowLuma).toBeGreaterThan(disabled.unoccludedLuma - 12);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 30000);

  it('wires renderer.shadowMap.type into directional light shadowFilter (PCF=6 Vogel disk, Basic=1, others default)', () => {
    const sun = new DirectionalLight(0xffffff, 2.0);
    sun.position.set(10, 20, 10);
    sun.castShadow = true;
    sun.updateMatrixWorld();
    sun.target.updateMatrixWorld();
    const collected = {
      directional: [sun],
      point: [],
      spot: [],
      rect: [],
      ambient: [],
      hemisphere: [],
    };
    const pcf = extractDirectLighting(
      collected,
      true,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      PCFShadowMap,
    );
    expect(pcf.lights[0]?.shadowFilter).toBe(6);

    const basic = extractDirectLighting(
      collected,
      true,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      BasicShadowMap,
    );
    expect(basic.lights[0]?.shadowFilter).toBe(1);

    const soft = extractDirectLighting(
      collected,
      true,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      PCFSoftShadowMap,
    );
    expect(soft.lights[0]?.shadowFilter).toBeUndefined();

    const unspecified = extractDirectLighting(collected, true);
    expect(unspecified.lights[0]?.shadowFilter).toBeUndefined();
  });
});
