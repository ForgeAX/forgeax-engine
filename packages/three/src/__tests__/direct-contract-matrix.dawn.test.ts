import {
  AmbientLight,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  CubeTexture,
  DataTexture,
  DirectionalLight,
  InstancedBufferAttribute,
  InstancedMesh,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshBasicNodeMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  MeshStandardNodeMaterial,
  NoToneMapping,
  OrthographicCamera,
  type PerspectiveCamera,
  PlaneGeometry,
  RenderPipeline,
  RenderTarget,
  RGBAFormat,
  Scene,
  SphereGeometry,
  UnsignedByteType,
  WebGPURenderer,
} from '@forgeax/engine/three';
import {
  attribute,
  float,
  mrt,
  normalView,
  output,
  packNormalToRGB,
  pass,
  positionLocal,
  step,
  uv,
  vec3,
  vec4,
} from '@forgeax/engine/three/tsl';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { describe, expect, it } from 'vitest';

function getDroppedBuckets(renderer: WebGPURenderer): number {
  return renderer.inspectDirectKernel()?.compatibility.droppedBuckets ?? 0;
}

function sampleRgba(
  bytes: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const off = (y * width + x) * 4;
  return [bytes[off] ?? 0, bytes[off + 1] ?? 0, bytes[off + 2] ?? 0, bytes[off + 3] ?? 0];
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

function makeSolidCubeTexture(r: number, g: number, b: number): CubeTexture {
  const mkFace = () => {
    const data = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      data[i * 4] = r;
      data[i * 4 + 1] = g;
      data[i * 4 + 2] = b;
      data[i * 4 + 3] = 255;
    }
    return { data, width: 4, height: 4 };
  };
  const cube = new CubeTexture([mkFace(), mkFace(), mkFace(), mkFace(), mkFace(), mkFace()]);
  cube.needsUpdate = true;
  return cube;
}

async function renderToRgba(
  renderer: WebGPURenderer,
  scene: Scene,
  camera: PerspectiveCamera | OrthographicCamera,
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

describe('Three.js Direct-Kernel Contract Matrix (Dawn WebGPU)', () => {
  it('B1: binds InstancedBufferAttribute and per-vertex custom BufferAttribute to 4-BGL TSL with live updates', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);
    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      // 1. InstancedMesh with custom InstancedBufferAttribute (aOffset + aTint)
      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 10);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      const instGeo = new PlaneGeometry(1.4, 2.4);
      const offsets = new Float32Array([-1.0, 0, 0, 1.0, 0, 0]);
      const tints = new Float32Array([1, 0, 0, 0, 0, 1]);
      const offsetAttr = new InstancedBufferAttribute(offsets, 3);
      const tintAttr = new InstancedBufferAttribute(tints, 3);
      instGeo.setAttribute('aOffset', offsetAttr);
      instGeo.setAttribute('aTint', tintAttr);

      const instMat = new MeshBasicNodeMaterial();
      instMat.positionNode = positionLocal.add(attribute('aOffset', 'vec3'));
      instMat.colorNode = attribute('aTint', 'vec3');

      const instMesh = new InstancedMesh(instGeo, instMat, 2);
      const idMat = new Matrix4();
      instMesh.setMatrixAt(0, idMat);
      instMesh.setMatrixAt(1, idMat);
      instMesh.instanceMatrix.needsUpdate = true;
      scene.add(instMesh);

      const px1 = await renderToRgba(renderer, scene, cam, size);
      const left1 = sampleRgba(px1, size, 16, 32);
      const right1 = sampleRgba(px1, size, 48, 32);
      expect(left1[0]).toBeGreaterThan(200);
      expect(left1[2]).toBeLessThan(20);
      expect(right1[2]).toBeGreaterThan(200);
      expect(right1[0]).toBeLessThan(20);

      // Mutate InstancedBufferAttribute in place -> must reflect immediately
      tints[0] = 0;
      tints[1] = 1;
      tints[2] = 0;
      tintAttr.needsUpdate = true;
      const px2 = await renderToRgba(renderer, scene, cam, size);
      const left2 = sampleRgba(px2, size, 16, 32);
      expect(left2[1]).toBeGreaterThan(200);
      expect(left2[0]).toBeLessThan(20);

      // 2. Per-vertex custom BufferAttribute (aVertColor) on a single Mesh
      const vertScene = new Scene();
      vertScene.background = new Color(0x000000);
      const vertGeo = new PlaneGeometry(4, 4, 1, 1);
      // 4 vertices: top-left, top-right, bottom-left, bottom-right
      const vTint = new Float32Array([1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1]);
      vertGeo.setAttribute('aVertColor', new BufferAttribute(vTint, 3));
      const vertMat = new MeshBasicNodeMaterial();
      vertMat.colorNode = attribute('aVertColor', 'vec3');
      vertScene.add(new Mesh(vertGeo, vertMat));

      const pxV = await renderToRgba(renderer, vertScene, cam, size);
      const vLeft = sampleRgba(pxV, size, 8, 32);
      const vRight = sampleRgba(pxV, size, 56, 32);
      expect(vLeft[0]).toBeGreaterThan(170);
      expect(vLeft[2]).toBeLessThan(80);
      expect(vRight[2]).toBeGreaterThan(170);
      expect(vRight[0]).toBeLessThan(80);

      expect(getDroppedBuckets(renderer)).toBe(0);
    } finally {
      renderer.dispose();
    }
  });

  it('B2: casts 4-BGL TSL positionNode deformed shadows and alphaTestNode cutout shadows', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);
    try {
      await renderer.init();
      renderer.shadowMap.enabled = true;
      renderer.clearCompatibilityDiagnostics();

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new OrthographicCamera(-3, 3, 3, -3, 0.1, 30);
      cam.position.set(0, 10, 0.01);
      cam.lookAt(0, 0, 0);

      const sun = new DirectionalLight(0xffffff, 4.0);
      sun.position.set(0, 10, 0.01);
      sun.castShadow = true;
      sun.shadow.camera.left = -4;
      sun.shadow.camera.right = 4;
      sun.shadow.camera.top = 4;
      sun.shadow.camera.bottom = -4;
      sun.shadow.camera.near = 1;
      sun.shadow.camera.far = 20;
      sun.shadow.mapSize.set(512, 512);
      scene.add(sun);

      const ground = new Mesh(
        new PlaneGeometry(8, 8),
        new MeshStandardMaterial({ color: 0xffffff, roughness: 1.0, metalness: 0.0 }),
      );
      ground.rotation.x = -Math.PI / 2;
      ground.receiveShadow = true;
      scene.add(ground);

      // Caster A: positioned at x = -2.2, shifted via TSL positionNode by +1.2 -> casts shadow at x = -1.0
      const deformMat = new MeshStandardNodeMaterial({ color: 0x222222 });
      deformMat.positionNode = positionLocal.add(vec3(1.2, 0.0, 0.0));
      const deformCaster = new Mesh(new BoxGeometry(1.0, 0.2, 2.0), deformMat);
      deformCaster.position.set(-2.2, 2.5, 0);
      deformCaster.castShadow = true;
      scene.add(deformCaster);

      // Caster B: at x = +1.5, alpha-tested via TSL opacityNode + alphaTest (uv.x < 0.5 opaque, >= 0.5 transparent)
      const cutoutMat = new MeshStandardNodeMaterial({ color: 0x333333 });
      cutoutMat.alphaTest = 0.5;
      cutoutMat.opacityNode = float(1.0).sub(step(float(0.5), uv().x));
      const cutoutCaster = new Mesh(new PlaneGeometry(2.0, 2.0), cutoutMat);
      cutoutCaster.rotation.x = -Math.PI / 2;
      cutoutCaster.position.set(1.5, 2.5, 0);
      cutoutCaster.castShadow = true;
      scene.add(cutoutCaster);

      // View the ground from slightly offset angle so casters don't cover ground sampling spots
      cam.position.set(0, 1.8, 3.2);
      cam.lookAt(0, 0, 0);
      const px = await renderToRgba(renderer, scene, cam, size);

      // Sample ground at:
      // - undeformed pos x=-2.2 (lit, since positionNode shifted caster to x=-1.0)
      // - deformed shadow x=-1.0 (dark shadow!)
      // - cutout opaque half x=+1.0 (dark shadow!)
      // - cutout transparent half x=+2.0 (lit!)
      const litFarLeft = sampleRgba(px, size, 8, 32);
      const deformedShadow = sampleRgba(px, size, 21, 32);
      const cutoutShadow = sampleRgba(px, size, 43, 32);
      const cutoutLit = sampleRgba(px, size, 54, 32);
      expect(litFarLeft[0]).toBeGreaterThan(deformedShadow[0] + 40);
      expect(cutoutLit[0]).toBeGreaterThan(cutoutShadow[0] + 40);
      expect(getDroppedBuckets(renderer)).toBe(0);
    } finally {
      renderer.dispose();
    }
  });

  it('B3: produces native MRT G-Buffer (normal, diffuseColor, metalness, roughness) into TSL RenderPipeline', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);
    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      // Left box: red matte dielectric (roughness 0.9, metalness 0.0)
      const leftBox = new Mesh(
        new BoxGeometry(1.6, 2.6, 1.0),
        new MeshStandardMaterial({ color: 0xff2222, roughness: 0.9, metalness: 0.0 }),
      );
      leftBox.position.set(-1.0, 0, 0);
      scene.add(leftBox);

      // Right box: blue shiny metal (roughness 0.1, metalness 1.0)
      const rightBox = new Mesh(
        new BoxGeometry(1.6, 2.6, 1.0),
        new MeshStandardMaterial({ color: 0x2244ff, roughness: 0.1, metalness: 1.0 }),
      );
      rightBox.position.set(1.0, 0, 0);
      scene.add(rightBox);

      const scenePass = pass(scene, cameraWithUpdatedMatrix(cam));
      scenePass.setMRT(
        mrt({
          output,
          normal: packNormalToRGB(normalView),
          diffuseColor: vec4(1, 1, 1, 1),
          metalness: float(0),
          roughness: float(0),
        }),
      );

      const pipeline = new RenderPipeline(renderer);
      pipeline.outputColorTransform = false;

      const renderPipelineReadback = async (): Promise<Uint8Array> => {
        pipeline.needsUpdate = true;
        await pipeline.renderAsync();
        const plan = (pipeline as unknown as { cachedTslPlan?: unknown }).cachedTslPlan;
        const host = (
          renderer as unknown as {
            readyDirect: () => {
              renderAndReadback: (
                s: Scene,
                c: OrthographicCamera,
                opts: unknown,
              ) => Promise<{ readonly pixels: Uint8Array }>;
            };
            buildDirectRenderOptions: (
              h: unknown,
              s: Scene,
              c: OrthographicCamera,
              post: unknown,
            ) => unknown;
          }
        ).readyDirect();
        const opts = (
          renderer as unknown as {
            buildDirectRenderOptions: (
              h: unknown,
              s: Scene,
              c: OrthographicCamera,
              post: unknown,
            ) => unknown;
          }
        ).buildDirectRenderOptions(host, scene, cam, { tslPostGraph: plan });
        const rb = await host.renderAndReadback(scene, cam, opts);
        return rb.pixels;
      };

      // 1. Inspect packed view normal (front face +Z -> packed (0.5, 0.5, 1.0) -> B > 220)
      pipeline.outputNode = scenePass.getTextureNode('normal');
      const normPx = await renderPipelineReadback();
      const normLeft = sampleRgba(normPx, size, 16, 32);
      expect(normLeft[2]).toBeGreaterThan(220);
      expect(normLeft[0]).toBeGreaterThan(100);
      expect(normLeft[0]).toBeLessThan(160);

      // 2. Inspect diffuseColor (left red, right blue)
      pipeline.outputNode = scenePass.getTextureNode('diffuseColor');
      const diffPx = await renderPipelineReadback();
      const diffLeft = sampleRgba(diffPx, size, 16, 32);
      const diffRight = sampleRgba(diffPx, size, 48, 32);
      expect(diffLeft[0]).toBeGreaterThan(200);
      expect(diffLeft[2]).toBeLessThan(60);
      expect(diffRight[2]).toBeGreaterThan(200);
      expect(diffRight[0]).toBeLessThan(60);

      // 3. Inspect metalness (.r: left ~0, right ~255) & roughness (.g: left ~0.9, right ~0.1)
      pipeline.outputNode = vec4(
        scenePass.getTextureNode('metalness').r,
        scenePass.getTextureNode('roughness').r,
        float(0),
        float(1),
      );
      const mrPx = await renderPipelineReadback();
      const mrLeft = sampleRgba(mrPx, size, 16, 32);
      const mrRight = sampleRgba(mrPx, size, 48, 32);
      expect(mrLeft[0]).toBeLessThan(20); // dielectric metalness ~0
      expect(mrLeft[1]).toBeGreaterThan(200); // matte roughness ~0.9
      expect(mrRight[0]).toBeGreaterThan(220); // metallic metalness ~1.0
      expect(mrRight[1]).toBeLessThan(50); // shiny roughness ~0.1

      expect(getDroppedBuckets(renderer)).toBe(0);
    } finally {
      renderer.dispose();
    }
  });

  it('B4: evaluates clearcoat, sheen, transmission, and per-material envMap on MeshPhysicalMaterial', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);
    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      // 1. Clearcoat vs no clearcoat on rough dark base under direct specular light
      const ccScene = new Scene();
      ccScene.background = new Color(0x000000);
      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);
      const light = new DirectionalLight(0xffffff, 5.0);
      light.position.set(0, 0, 5);
      ccScene.add(light);

      const noCoat = new Mesh(
        new SphereGeometry(0.85, 24, 16),
        new MeshPhysicalMaterial({
          color: 0x050505,
          roughness: 1.0,
          metalness: 0.0,
          clearcoat: 0.0,
        }),
      );
      noCoat.position.set(-1.0, 0, 0);
      const withCoat = new Mesh(
        new SphereGeometry(0.85, 24, 16),
        new MeshPhysicalMaterial({
          color: 0x050505,
          roughness: 1.0,
          metalness: 0.0,
          clearcoat: 1.0,
          clearcoatRoughness: 0.05,
        }),
      );
      withCoat.position.set(1.0, 0, 0);
      ccScene.add(noCoat, withCoat);

      const ccPx = await renderToRgba(renderer, ccScene, cam, size);
      let maxLeft = 0;
      let maxRight = 0;
      for (let y = 16; y < 48; y++) {
        for (let x = 4; x < 30; x++) maxLeft = Math.max(maxLeft, sampleRgba(ccPx, size, x, y)[0]);
        for (let x = 34; x < 60; x++)
          maxRight = Math.max(maxRight, sampleRgba(ccPx, size, x, y)[0]);
      }
      expect(maxRight).toBeGreaterThan(maxLeft + 60);

      // 2. Sheen velvet grazing highlight vs no sheen
      const shScene = new Scene();
      shScene.background = new Color(0x000000);
      shScene.add(new AmbientLight(0xffffff, 1.0));
      const shLight = new DirectionalLight(0xffffff, 3.0);
      shLight.position.set(0, 0, 5);
      shScene.add(shLight);
      const noSheen = new Mesh(
        new SphereGeometry(0.85, 24, 16),
        new MeshPhysicalMaterial({ color: 0x101010, roughness: 0.9, sheen: 0.0 }),
      );
      noSheen.position.set(-1.0, 0, 0);
      const withSheen = new Mesh(
        new SphereGeometry(0.85, 24, 16),
        new MeshPhysicalMaterial({
          color: 0x101010,
          roughness: 0.9,
          sheen: 1.0,
          sheenColor: new Color(0x00ff00),
          sheenRoughness: 0.35,
        }),
      );
      withSheen.position.set(1.0, 0, 0);
      shScene.add(noSheen, withSheen);

      const shPx = await renderToRgba(renderer, shScene, cam, size);
      // Sample near grazing rim of each sphere (offset from sphere center)
      const rimNoSheen = sampleRgba(shPx, size, 4, 32);
      const rimWithSheen = sampleRgba(shPx, size, 36, 32);
      expect(rimWithSheen[1]).toBeGreaterThan(rimNoSheen[1] + 20);

      // 3. Transmission shows background red plane through transmissive glass sphere
      const trScene = new Scene();
      trScene.background = new Color(0x000000);
      const bgRed = new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ color: 0xff0000 }));
      bgRed.position.set(0, 0, -2);
      const glass = new Mesh(
        new SphereGeometry(0.9, 24, 16),
        new MeshPhysicalMaterial({
          color: 0xffffff,
          roughness: 0.05,
          metalness: 0.0,
          ior: 1.5,
          transmission: 0.95,
        }),
      );
      trScene.add(bgRed, glass);
      const trPx = await renderToRgba(renderer, trScene, cam, size);
      const trCenter = sampleRgba(trPx, size, 32, 32);
      expect(trCenter[0]).toBeGreaterThan(150);

      // 4. Per-material envMap (red cubemap on left, blue cubemap on right, scene.environment = null)
      const envScene = new Scene();
      envScene.background = new Color(0x000000);
      const redEnv = makeSolidCubeTexture(255, 0, 0);
      const blueEnv = makeSolidCubeTexture(0, 0, 255);
      const leftChrome = new Mesh(
        new SphereGeometry(0.85, 24, 16),
        new MeshStandardMaterial({
          color: 0xffffff,
          metalness: 1.0,
          roughness: 0.05,
          envMap: redEnv,
        }),
      );
      leftChrome.position.set(-1.0, 0, 0);
      const rightChrome = new Mesh(
        new SphereGeometry(0.85, 24, 16),
        new MeshStandardMaterial({
          color: 0xffffff,
          metalness: 1.0,
          roughness: 0.05,
          envMap: blueEnv,
        }),
      );
      rightChrome.position.set(1.0, 0, 0);
      envScene.add(leftChrome, rightChrome);

      const envPx = await renderToRgba(renderer, envScene, cam, size);
      const envLeft = sampleRgba(envPx, size, 16, 32);
      const envRight = sampleRgba(envPx, size, 48, 32);
      expect(envLeft[0]).toBeGreaterThan(180);
      expect(envLeft[2]).toBeLessThan(20);
      expect(envRight[2]).toBeGreaterThan(180);
      expect(envRight[0]).toBeLessThan(20);

      expect(getDroppedBuckets(renderer)).toBe(0);
    } finally {
      renderer.dispose();
    }
  });

  it('A1/A3: evaluates tangent-less normalMap via cotangent frame and InterleavedBufferAttribute geometry', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);
    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      // Build an interleaved quad WITHOUT tangent attribute + tilted normal map (+X tilted normal)
      const scene = new Scene();
      scene.background = new Color(0x000000);
      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      // Light from +X side (grazing flat +Z plane, directly illuminating +X-tilted normal map!)
      const sideLight = new DirectionalLight(0xffffff, 4.0);
      sideLight.position.set(10, 0, 0.1);
      scene.add(sideLight);

      // Interleaved pos(3) + normal(3) + uv(2) = 8 floats/vert
      const stride = 8;
      const interleaved = new InterleavedBuffer(
        new Float32Array([
          -1.8, -1.8, 0, 0, 0, 1, 0, 0, 1.8, -1.8, 0, 0, 0, 1, 1, 0, 1.8, 1.8, 0, 0, 0, 1, 1, 1,
          -1.8, 1.8, 0, 0, 0, 1, 0, 1,
        ]),
        stride,
      );
      const geo = new BufferGeometry();
      geo.setAttribute('position', new InterleavedBufferAttribute(interleaved, 3, 0));
      geo.setAttribute('normal', new InterleavedBufferAttribute(interleaved, 3, 3));
      geo.setAttribute('uv', new InterleavedBufferAttribute(interleaved, 2, 6));
      geo.setIndex([0, 1, 2, 0, 2, 3]);

      // Normal map pointing strongly +X: RGB = (255, 128, 140)
      const nmData = new Uint8Array([
        255, 128, 140, 255, 255, 128, 140, 255, 255, 128, 140, 255, 255, 128, 140, 255,
      ]);
      const normalMap = new DataTexture(nmData, 2, 2, RGBAFormat, UnsignedByteType);
      normalMap.needsUpdate = true;

      const flatMat = new MeshStandardMaterial({ color: 0xffffff, roughness: 1.0, metalness: 0.0 });
      const bumpMat = new MeshStandardMaterial({
        color: 0xffffff,
        roughness: 1.0,
        metalness: 0.0,
        normalMap,
      });

      const mesh = new Mesh(geo, flatMat);
      scene.add(mesh);
      const flatPx = await renderToRgba(renderer, scene, cam, size);
      const flatCenter = sampleRgba(flatPx, size, 32, 32);

      mesh.material = bumpMat;
      const bumpPx = await renderToRgba(renderer, scene, cam, size);
      const bumpCenter = sampleRgba(bumpPx, size, 32, 32);

      expect(bumpCenter[0]).toBeGreaterThan(flatCenter[0] + 60);
      expect(getDroppedBuckets(renderer)).toBe(0);
    } finally {
      renderer.dispose();
    }
  });
});

function cameraWithUpdatedMatrix<T extends PerspectiveCamera | OrthographicCamera>(cam: T): T {
  cam.updateMatrixWorld();
  return cam;
}
