import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { bloom } from 'three/examples/jsm/tsl/display/BloomNode.js';
import {
  ACESFilmicToneMapping,
  BoxGeometry,
  Color,
  DataTexture,
  DirectionalLight,
  EquirectangularReflectionMapping,
  FloatType,
  HemisphereLight,
  LinearFilter,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  NoToneMapping,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  RepeatWrapping,
  RGBAFormat,
  Scene,
  SphereGeometry,
  UnsignedByteType,
  Vector3,
} from 'three/src/Three.Core.js';
import { pass, toneMapping } from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { evaluateDirectShadowUpdates } from '../direct/direct-camera-env';
import { auditDirectMaterialCold, DirectCompatibilityLedger } from '../direct/direct-compat-ledger';
import { compileDirectTslPostGraph } from '../direct/direct-tsl-post-compiler';
import { RenderPipeline, WebGPURenderer } from '../index';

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

function makeStudioEquirect(): DataTexture {
  const w = 64;
  const h = 32;
  const data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    const phi = (1 - v) * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const theta = (u - 0.5) * Math.PI * 2;
      const dx = sinPhi * Math.cos(theta);
      const dy = cosPhi;
      const dz = sinPhi * Math.sin(theta);
      const sky = Math.max(0, dy);
      let r = 0.25 + 0.5 * sky;
      let g = 0.26 + 0.52 * sky;
      let b = 0.28 + 0.56 * sky;
      const keyDot = dx * -0.5 + dy * 0.65 + dz * 0.55;
      if (keyDot > 0.88) {
        const boost = 6.0 * ((keyDot - 0.88) / 0.12) ** 0.5;
        r += boost;
        g += boost;
        b += boost;
      }
      const idx = (y * w + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 1.0;
    }
  }
  const tex = new DataTexture(data, w, h, RGBAFormat, FloatType);
  tex.mapping = EquirectangularReflectionMapping;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

describe('Wave 4b rendering parity fixes (#49, #50, #53, dynSun, custom shadow queues)', () => {
  it('applies Linear->sRGB for explicit .renderOutput() even when outputColorTransform is false (#50)', async () => {
    const scene = new Scene();
    scene.background = new Color(0x04060a);
    const cam = new PerspectiveCamera(32, 1, 0.1, 40);
    cam.position.set(0, 0, 5);
    cam.lookAt(0, 0, 0);

    const lamp = new Mesh(
      new BoxGeometry(1.4, 1.4, 0.2),
      new MeshStandardMaterial({
        color: 0x101418,
        emissive: 0xffb858,
        emissiveIntensity: 3.5,
        roughness: 0.3,
      }),
    );
    scene.add(lamp);

    const scenePass = pass(scene, cam);
    const sceneCol = scenePass.getTextureNode('output');
    const bloomPass = bloom(sceneCol, 0.52, 0.45, 1.0);
    const explicitOut = toneMapping(
      ACESFilmicToneMapping,
      1.0,
      sceneCol.add(bloomPass),
    ).renderOutput();
    const rawLinearOut = toneMapping(ACESFilmicToneMapping, 1.0, sceneCol.add(bloomPass));

    const planWithOut = compileDirectTslPostGraph(explicitOut, false, undefined, NoToneMapping);
    const planLinear = compileDirectTslPostGraph(rawLinearOut, false, undefined, NoToneMapping);
    expect(planWithOut).toBeDefined();
    expect(planLinear).toBeDefined();

    if (!isNativeRenderKernelAvailable()) return;
    const w = 128;
    const h = 128;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;

      const pipe = new RenderPipeline(renderer);
      pipe.outputColorTransform = false;
      pipe.outputNode = explicitOut;
      pipe.needsUpdate = true;
      await pipe.renderAsync();

      const r = renderer as unknown as {
        readyDirect(): {
          renderAndReadback(
            s: Scene,
            c: PerspectiveCamera,
            opts: unknown,
          ): Promise<{ readonly pixels: Uint8Array }>;
        };
        buildDirectRenderOptions(
          h: unknown,
          s: Scene,
          c: PerspectiveCamera,
          post: unknown,
        ): unknown;
      };
      const host = r.readyDirect();
      const srgbRes = await host.renderAndReadback(
        scene,
        cam,
        r.buildDirectRenderOptions(host, scene, cam, { tslPostGraph: planWithOut }),
      );
      const linearRes = await host.renderAndReadback(
        scene,
        cam,
        r.buildDirectRenderOptions(host, scene, cam, { tslPostGraph: planLinear }),
      );

      // Bloom halo outside the box silhouette must be significantly brighter in sRGB-encoded output
      // than raw linear output (mid-tone 0.18 linear -> ~0.46 sRGB).
      const haloSrgb = avgRegionLuma(srgbRes.pixels, w, 12, 54, 30, 74);
      const haloLinear = avgRegionLuma(linearRes.pixels, w, 12, 54, 30, 74);
      expect(haloSrgb).toBeGreaterThan(haloLinear + 20);
      pipe.dispose();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('refreshes static autoUpdate=false shadows when dynamic-only dynSun sets needsUpdate=true (#53)', () => {
    const sun = new DirectionalLight(0xfff6ea, 4.0);
    sun.castShadow = true;
    sun.shadow.autoUpdate = false;
    sun.shadow.needsUpdate = false;
    sun.shadow.camera.left = -52;
    sun.shadow.camera.right = 52;
    sun.shadow.camera.top = 52;
    sun.shadow.camera.bottom = -52;

    const dynSun = new DirectionalLight(0x000000, 1.0);
    dynSun.castShadow = true;
    dynSun.shadow.autoUpdate = false;
    dynSun.shadow.needsUpdate = true;
    (dynSun.shadow as unknown as { _dynShadowOnly: boolean })._dynShadowOnly = true;

    const pending: unknown[] = [];
    const collected = {
      directional: [sun, dynSun],
      point: [],
      spot: [],
      hemisphere: [],
      ambient: [],
    };
    const state = evaluateDirectShadowUpdates(
      collected as Parameters<typeof evaluateDirectShadowUpdates>[0],
      true,
      true,
      pending as Parameters<typeof evaluateDirectShadowUpdates>[3],
    );
    expect(state.skipShadowRender).toBe(false);
    expect(pending).toContain(dynSun);

    // Once cleared, static autoUpdate=false shadow atlas stays cached.
    dynSun.shadow.needsUpdate = false;
    const cached = evaluateDirectShadowUpdates(
      collected as Parameters<typeof evaluateDirectShadowUpdates>[0],
      true,
      true,
      pending as Parameters<typeof evaluateDirectShadowUpdates>[3],
    );
    expect(cached.skipShadowRender).toBe(true);
  });

  it('renders crisp contact shadows on large-frustum 2048 directional cascades without peter-panning (#53)', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 160;
    const h = 120;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = PCFShadowMap;
      renderer.toneMapping = ACESFilmicToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x88b4dc);
      const cam = new PerspectiveCamera(45, w / h, 0.1, 200);
      cam.position.set(-2.2, 2.2, 4.6);
      cam.lookAt(0, 0.2, 0);

      const sunDir = new Vector3(0.75, 0.45, -0.48).normalize();
      const sun = new DirectionalLight(0xfff6ea, 4.2);
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      sun.shadow.camera.left = -52;
      sun.shadow.camera.right = 52;
      sun.shadow.camera.top = 52;
      sun.shadow.camera.bottom = -52;
      sun.shadow.camera.near = 240;
      sun.shadow.camera.far = 640;
      sun.shadow.camera.updateProjectionMatrix();
      sun.shadow.bias = -0.000012;
      sun.shadow.normalBias = 0.0213;
      sun.position.copy(sunDir).multiplyScalar(460);
      sun.target.position.set(0, 0, 0);
      scene.add(sun, sun.target);
      scene.add(new HemisphereLight(0xcfe4ff, 0x5c5346, 0.45));

      const floor = new Mesh(
        new PlaneGeometry(20, 20),
        new MeshStandardMaterial({ color: 0xb8b4ac, roughness: 0.88 }),
      );
      floor.rotation.x = -Math.PI / 2;
      floor.receiveShadow = true;
      scene.add(floor);

      const pillar = new Mesh(
        new BoxGeometry(1.2, 3.0, 1.2),
        new MeshStandardMaterial({ color: 0x5c6470, roughness: 0.78 }),
      );
      pillar.position.set(1.2, 1.5, -0.4);
      pillar.castShadow = true;
      pillar.receiveShadow = true;
      scene.add(pillar);

      const r = renderer as unknown as {
        readyDirect(): {
          renderAndReadback(
            s: Scene,
            c: PerspectiveCamera,
            opts: unknown,
          ): Promise<{ readonly pixels: Uint8Array }>;
        };
        buildDirectRenderOptions(h: unknown, s: Scene, c: PerspectiveCamera): unknown;
      };
      const host = r.readyDirect();
      const { pixels } = await host.renderAndReadback(
        scene,
        cam,
        r.buildDirectRenderOptions(host, scene, cam),
      );
      // Shadowed floor directly in front-left of the pillar base must be noticeably darker than lit right floor.
      const shadowLuma = avgRegionLuma(pixels, w, 36, 78, 66, 98);
      const litLuma = avgRegionLuma(pixels, w, 128, 84, 152, 108);
      expect(litLuma - shadowLuma).toBeGreaterThan(35);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('supports bumpMap/bumpScale and clearcoatMap with zero compat warnings (#49)', async () => {
    const bumpData = new Uint8Array(64 * 64 * 4);
    for (let y = 0; y < 64; y++) {
      const h = y >= 32 ? 250 : 12;
      for (let x = 0; x < 64; x++) {
        const i = (y * 64 + x) * 4;
        bumpData[i] = h;
        bumpData[i + 1] = h;
        bumpData[i + 2] = h;
        bumpData[i + 3] = 255;
      }
    }
    const bumpTex = new DataTexture(bumpData, 64, 64, RGBAFormat, UnsignedByteType);
    bumpTex.colorSpace = NoColorSpace;
    bumpTex.wrapS = RepeatWrapping;
    bumpTex.wrapT = RepeatWrapping;
    bumpTex.needsUpdate = true;

    const ccData = new Uint8Array(64 * 64 * 4);
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        // SphereGeometry front (+Z) spans u in [0, 0.5] (x in [0, 32]); mask it to 0 so
        // removing clearcoatMap visibly restores clearcoat specular on the camera-facing hemisphere.
        const c = x < 32 ? 0 : 255;
        const i = (y * 64 + x) * 4;
        ccData[i] = c;
        ccData[i + 1] = c;
        ccData[i + 2] = c;
        ccData[i + 3] = 255;
      }
    }
    const ccTex = new DataTexture(ccData, 64, 64, RGBAFormat, UnsignedByteType);
    ccTex.colorSpace = NoColorSpace;
    ccTex.needsUpdate = true;

    const bumpMat = new MeshStandardMaterial({
      color: 0xaab0b8,
      bumpMap: bumpTex,
      bumpScale: 0.25,
      roughness: 0.35,
      metalness: 0.6,
    });
    const coatMat = new MeshPhysicalMaterial({
      color: 0x102850,
      roughness: 0.65,
      metalness: 0.2,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      clearcoatMap: ccTex,
    });

    const ledger = new DirectCompatibilityLedger();
    auditDirectMaterialCold(bumpMat, ledger);
    auditDirectMaterialCold(coatMat, ledger);
    expect(ledger.snapshot().totalOccurrences).toBe(0);

    if (!isNativeRenderKernelAvailable()) return;
    const w = 160;
    const h = 120;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = ACESFilmicToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x141820);
      scene.environment = makeStudioEquirect();
      scene.environmentIntensity = 1.2;

      const cam = new PerspectiveCamera(34, w / h, 0.1, 40);
      cam.position.set(0, 0.3, 4.4);
      cam.lookAt(0, 0, 0);

      const key = new DirectionalLight(0xfff4e2, 3.6);
      key.position.set(-2.5, 4.0, 3.2);
      scene.add(key);

      const bumpQuad = new Mesh(new PlaneGeometry(1.5, 1.5), bumpMat);
      bumpQuad.position.set(-0.95, 0, 0);
      scene.add(bumpQuad);

      const coatSphere = new Mesh(new SphereGeometry(0.85, 32, 24), coatMat);
      coatSphere.position.set(0.95, 0, 0);
      scene.add(coatSphere);

      const r = renderer as unknown as {
        readyDirect(): {
          renderAndReadback(
            s: Scene,
            c: PerspectiveCamera,
            opts: unknown,
          ): Promise<{ readonly pixels: Uint8Array }>;
        };
        buildDirectRenderOptions(h: unknown, s: Scene, c: PerspectiveCamera): unknown;
      };
      const host = r.readyDirect();
      const opts = r.buildDirectRenderOptions(host, scene, cam);
      const { pixels: withBump } = await host.renderAndReadback(scene, cam, opts);

      // Zeroing bumpScale must flatten the horizontal step edge on the left bump panel.
      bumpMat.bumpScale = 0.0;
      const { pixels: flatBump } = await host.renderAndReadback(scene, cam, opts);
      let maxBumpDiff = 0;
      for (let y = 50; y < 70; y++) {
        for (let x = 28; x < 64; x++) {
          const i = (y * w + x) * 4;
          const d = Math.abs((withBump[i] ?? 0) - (flatBump[i] ?? 0));
          if (d > maxBumpDiff) maxBumpDiff = d;
        }
      }
      expect(maxBumpDiff).toBeGreaterThan(8);

      // Removing clearcoatMap (full clearcoat=1) must brighten the previously uncoated right side of the sphere.
      const coatedMasked = avgRegionLuma(withBump, w, 108, 30, 140, 88);
      coatMat.clearcoatMap = null;
      coatMat.needsUpdate = true;
      const { pixels: fullCoat } = await host.renderAndReadback(scene, cam, opts);
      const coatedFull = avgRegionLuma(fullCoat, w, 108, 30, 140, 88);
      expect(coatedFull - coatedMasked).toBeGreaterThan(4);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });
});
