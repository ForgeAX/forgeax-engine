// Wave E Three.js Direct-Kernel Dawn GPU pixel-readback regression suite covering:
// - True `MeshPhongMaterial` (Blinn-Phong shininess + colored specular) & `MeshToonMaterial` (`gradientMap` bands)
// - Standalone `MeshDepthMaterial`, `MeshDistanceMaterial`, and `ShadowMaterial`
// - `MeshPhysicalMaterial` (`iridescence*` + 11 physical maps & multi-UV exceeding the old 2-map cap)
// - All 8 newly wired `NodeMaterial` slots (`vertexNode`, `backdropNode`, `backdropAlphaNode`, `envNode`,
//   `receivedShadowNode`, `sheenNode`, `iridescenceNode`, `transmissionNode`) in Forward & Deferred modes.
import { describe, expect, it } from 'vitest';
import {
  Color,
  DataTexture,
  DirectionalLight,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshDistanceMaterial,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshPhysicalNodeMaterial,
  MeshToonMaterial,
  NearestFilter,
  NoToneMapping,
  PerspectiveCamera,
  PlaneGeometry,
  PointLight,
  RedFormat,
  RenderTarget,
  RGBAFormat,
  Scene,
  ShadowMaterial,
  SphereGeometry,
  UnsignedByteType,
  WebGPURenderer,
} from '../index';
import { float, positionLocal, uv, vec3 } from '../tsl';

const SIZE = 48;

function sampleRgba(
  pixels: Uint8Array,
  w: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const off = (y * w + x) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0, pixels[off + 3] ?? 0];
}

function make2x1Texture(
  left: readonly [number, number, number, number],
  right: readonly [number, number, number, number],
  channel = 0,
): DataTexture {
  const tex = new DataTexture(
    new Uint8Array([...left, ...right]),
    2,
    1,
    RGBAFormat,
    UnsignedByteType,
  );
  tex.minFilter = NearestFilter;
  tex.magFilter = NearestFilter;
  tex.channel = channel;
  tex.needsUpdate = true;
  return tex;
}

function createDirectRenderer(renderPath: 'forward' | 'deferred' = 'forward'): WebGPURenderer {
  const renderer = new WebGPURenderer({
    antialias: false,
    forgeax: { mode: 'direct-kernel', headless: true, renderPath } as never,
  });
  renderer.setSize(SIZE, SIZE, false);
  renderer.toneMapping = NoToneMapping;
  renderer.shadowMap.enabled = true;
  return renderer;
}

async function renderToRgba(
  renderer: WebGPURenderer,
  scene: Scene,
  camera: PerspectiveCamera,
): Promise<Uint8Array> {
  const rt = new RenderTarget(SIZE, SIZE);
  renderer.setRenderTarget(rt);
  await renderer.renderAsync(scene, camera);
  const pixels = (await renderer.readRenderTargetPixelsAsync(rt, 0, 0, SIZE, SIZE)) as Uint8Array;
  renderer.setRenderTarget(null);
  rt.dispose();
  return pixels;
}

describe('Wave E Three.js Direct Material Full Parity [dawn-metal-gpu]', () => {
  it.each([
    'forward',
    'deferred',
  ] as const)('renders MeshPhongMaterial, MeshToonMaterial (gradientMap), MeshDepth/Distance/ShadowMaterial, and 11-map MeshPhysicalMaterial in %s path', async (renderPath) => {
    const renderer = createDirectRenderer(renderPath);
    const camera = new PerspectiveCamera(50, 1, 0.2, 20);
    camera.position.set(0, 0, 2.8);
    camera.lookAt(0, 0, 0);

    try {
      {
        const scene = new Scene();
        const sun = new DirectionalLight(0xffffff, 2.8);
        sun.position.set(0.2, 0.2, 3.0);
        scene.add(sun);
        const phong = new MeshPhongMaterial({
          color: new Color(0.15, 0.05, 0.05),
          specular: new Color(0.0, 0.95, 1.0),
          shininess: 96,
        });
        scene.add(new Mesh(new SphereGeometry(0.95, 28, 20), phong));
        const center = sampleRgba(await renderToRgba(renderer, scene, camera), SIZE, 24, 24);
        expect(center[2]).toBeGreaterThan(center[0]);
      }

      {
        const scene = new Scene();
        const sun = new DirectionalLight(0xffffff, 2.5);
        sun.position.set(-2.5, 0.0, 1.5);
        scene.add(sun);
        const grad = new DataTexture(
          new Uint8Array([25, 110, 250]),
          3,
          1,
          RedFormat,
          UnsignedByteType,
        );
        grad.minFilter = NearestFilter;
        grad.magFilter = NearestFilter;
        grad.needsUpdate = true;
        scene.add(
          new Mesh(
            new SphereGeometry(0.95, 32, 24),
            new MeshToonMaterial({ color: 0x44cc88, gradientMap: grad }),
          ),
        );
        const px = await renderToRgba(renderer, scene, camera);
        expect(sampleRgba(px, SIZE, 16, 24)[1]).toBeGreaterThan(
          sampleRgba(px, SIZE, 32, 24)[1] + 40,
        );
      }

      {
        const depthScene = new Scene();
        const nearPlane = new Mesh(new PlaneGeometry(1.2, 1.2), new MeshDepthMaterial());
        nearPlane.position.set(-0.6, 0, 1.4);
        const farPlane = new Mesh(new PlaneGeometry(1.2, 1.2), new MeshDepthMaterial());
        farPlane.position.set(0.6, 0, -1.0);
        depthScene.add(nearPlane, farPlane);
        const depthPx = await renderToRgba(renderer, depthScene, camera);
        expect(sampleRgba(depthPx, SIZE, 15, 24)[0]).not.toBe(sampleRgba(depthPx, SIZE, 33, 24)[0]);

        const distScene = new Scene();
        const pt = new PointLight(0xffffff, 2.0, 15);
        pt.position.set(-0.6, 0, 1.6);
        distScene.add(pt);
        const dNear = new Mesh(new PlaneGeometry(1.2, 1.2), new MeshDistanceMaterial());
        dNear.position.set(-0.6, 0, 1.2);
        const dFar = new Mesh(new PlaneGeometry(1.2, 1.2), new MeshDistanceMaterial());
        dFar.position.set(0.6, 0, -1.2);
        distScene.add(dNear, dFar);
        const distPx = await renderToRgba(renderer, distScene, camera);
        expect(sampleRgba(distPx, SIZE, 15, 24)[0]).not.toBe(sampleRgba(distPx, SIZE, 33, 24)[0]);

        const shadowScene = new Scene();
        shadowScene.background = new Color(0.85, 0.85, 0.9);
        const sun = new DirectionalLight(0xffffff, 3.0);
        sun.position.set(0, 0, 4);
        sun.castShadow = true;
        shadowScene.add(sun);
        const caster = new Mesh(
          new SphereGeometry(0.45, 16, 12),
          new MeshBasicMaterial({ color: 0xff4422 }),
        );
        caster.position.set(0, 0.55, 0.8);
        caster.castShadow = true;
        const receiver = new Mesh(new PlaneGeometry(3, 3), new ShadowMaterial({ opacity: 0.75 }));
        receiver.position.set(0, 0, -0.4);
        receiver.receiveShadow = true;
        shadowScene.add(caster, receiver);
        const shPx = await renderToRgba(renderer, shadowScene, camera);
        expect(sampleRgba(shPx, SIZE, 24, 38)[0]).toBeGreaterThan(140);
      }

      {
        const scene = new Scene();
        const sun = new DirectionalLight(0xffffff, 3.2);
        sun.position.set(0.25, 0.3, 2.8);
        scene.add(sun);
        const geom = new PlaneGeometry(2.2, 2.2);
        geom.setAttribute('uv1', geom.getAttribute('uv').clone());

        const phys = new MeshPhysicalMaterial({
          color: 0xffffff,
          roughness: 0.35,
          metalness: 0.15,
          map: make2x1Texture([220, 60, 60, 255], [60, 60, 220, 255], 0),
          clearcoat: 1.0,
          clearcoatMap: make2x1Texture([255, 255, 255, 255], [30, 30, 30, 255], 0),
          clearcoatRoughness: 0.1,
          clearcoatRoughnessMap: make2x1Texture([20, 20, 20, 255], [200, 200, 200, 255], 1),
          clearcoatNormalMap: make2x1Texture([128, 128, 255, 255], [150, 128, 245, 255], 0),
          sheen: 1.0,
          sheenColor: new Color(0.9, 0.7, 0.2),
          sheenColorMap: make2x1Texture([255, 220, 80, 255], [80, 220, 255, 255], 1),
          sheenRoughness: 0.35,
          sheenRoughnessMap: make2x1Texture([80, 80, 80, 255], [200, 200, 200, 255], 0),
          iridescence: 1.0,
          iridescenceIOR: 1.35,
          iridescenceThicknessRange: [280, 520],
          iridescenceMap: make2x1Texture([255, 255, 255, 255], [0, 0, 0, 255], 0),
          iridescenceThicknessMap: make2x1Texture([150, 150, 150, 255], [255, 255, 255, 255], 1),
          anisotropy: 0.65,
          anisotropyMap: make2x1Texture([255, 128, 255, 255], [128, 255, 128, 255], 0),
          specularIntensity: 1.0,
          specularIntensityMap: make2x1Texture([255, 255, 255, 255], [64, 64, 64, 255], 0),
          specularColorMap: make2x1Texture([255, 240, 200, 255], [200, 240, 255, 255], 1),
        });
        scene.add(new Mesh(geom, phys));
        const px = await renderToRgba(renderer, scene, camera);
        const left = sampleRgba(px, SIZE, 14, 24);
        const right = sampleRgba(px, SIZE, 34, 24);
        expect(left[0]).toBeGreaterThan(left[2] + 35);
        expect(right[2]).toBeGreaterThan(right[0] + 35);
      }
    } finally {
      renderer.dispose();
    }
  }, 90_000);

  it.each([
    'forward',
    'deferred',
  ] as const)('compiles and evaluates all 8 newly wired MeshPhysicalNodeMaterial TSL slots in %s mode', async (renderPath) => {
    const renderer = createDirectRenderer(renderPath);
    const camera = new PerspectiveCamera(50, 1, 0.2, 20);
    camera.position.set(0, 0, 2.8);
    camera.lookAt(0, 0, 0);

    try {
      {
        const scene = new Scene();
        const sun = new DirectionalLight(0xffffff, 2.5);
        sun.position.set(0.2, 0.4, 3.0);
        scene.add(sun);

        const nodeMat = new MeshPhysicalNodeMaterial();
        nodeMat.color = new Color(0.12, 0.12, 0.12);
        nodeMat.roughness = 0.35;
        nodeMat.vertexNode = positionLocal.add(vec3(0.45, 0.0, 0.0));
        (nodeMat as unknown as Record<string, unknown>).envNode = vec3(0.05, 0.45, 0.12);
        (nodeMat as unknown as Record<string, unknown>).receivedShadowNode = float(1.0);
        nodeMat.sheenNode = vec3(0.8, 0.2, 0.6);
        nodeMat.iridescenceNode = uv().x;

        scene.add(new Mesh(new PlaneGeometry(1.1, 1.6), nodeMat));
        const px = await renderToRgba(renderer, scene, camera);
        expect(sampleRgba(px, SIZE, 31, 24)[1]).toBeGreaterThan(40);
        const vacated = sampleRgba(px, SIZE, 12, 24);
        expect(vacated[0] + vacated[1] + vacated[2]).toBe(0);
      }

      {
        const scene = new Scene();
        const backdropPlane = new Mesh(
          new PlaneGeometry(2.8, 2.8),
          new MeshBasicMaterial({ color: 0x1144ff }),
        );
        backdropPlane.position.set(0, 0, -0.8);
        scene.add(backdropPlane);

        const transNodeMat = new MeshPhysicalNodeMaterial();
        transNodeMat.color = new Color(0.05, 0.05, 0.05);
        transNodeMat.roughness = 0.08;
        transNodeMat.transmissionNode = float(0.95);
        transNodeMat.backdropNode = vec3(0.92, 0.48, 0.08);
        transNodeMat.backdropAlphaNode = float(0.9);

        scene.add(new Mesh(new PlaneGeometry(1.8, 1.8), transNodeMat));
        const center = sampleRgba(await renderToRgba(renderer, scene, camera), SIZE, 24, 24);
        expect(center[0]).toBeGreaterThan(center[2]);
      }
    } finally {
      renderer.dispose();
    }
  }, 90_000);
});
