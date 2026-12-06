import {
  AmbientLight,
  Bone,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  CubeTexture,
  DataTexture,
  DirectionalLight,
  HemisphereLight,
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
  PhysicalLightingModel,
  PlaneGeometry,
  RenderPipeline,
  RenderTarget,
  RGBAFormat,
  Scene,
  Skeleton,
  SkinnedMesh,
  SphereGeometry,
  SRGBColorSpace,
  UnsignedByteType,
  Vector3,
  WebGPURenderer,
} from '@forgeax/engine/three';
import {
  attribute,
  clamp,
  diffuseColor,
  dot,
  float,
  materialColor,
  materialRoughness,
  metalness,
  mix,
  mrt,
  normalize,
  normalView,
  normalWorld,
  output,
  packNormalToRGB,
  pass,
  positionLocal,
  positionViewDirection,
  pow,
  sheen,
  sheenRoughness,
  smoothstep,
  specularColor,
  specularColorBlended,
  specularF90,
  step,
  uniform,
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
          // Keep the GGX clearcoat lobe wide enough to resolve across 64x64 pixels when the
          // sphere apex lands on the pixel-center boundary (48.0, 32.0) under parallel ortho view.
          clearcoatRoughness: 0.15,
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

  it('B5: evaluates setupVariants sheen/sheenRoughness and PhysicalLightingModel.finish() sheen scaling on dark fabric', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);
    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      const scene = new Scene();
      scene.background = new Color(0x000000);
      scene.add(new AmbientLight(0xffffff, 4.0));
      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      const makeDarkCloth = (indirectScale: number) => {
        const mat = new MeshStandardNodeMaterial({ color: 0x050505, roughness: 0.9, metalness: 0 });
        mat.colorNode = vec4(0.002, 0.002, 0.002, 1.0);
        const uDir = uniform(0.04);
        const uInd = uniform(indirectScale);
        const baseSetupVariants = MeshStandardNodeMaterial.prototype.setupVariants;
        (mat as unknown as Record<string, unknown>).setupVariants = function (
          this: MeshStandardNodeMaterial,
          builder: unknown,
        ) {
          (baseSetupVariants as unknown as (b: unknown) => void).call(this, builder);
          sheen.assign(vec3(0.42, 0.46, 0.54));
          sheenRoughness.assign(float(0.88));
        };
        class SheenFinishModel extends PhysicalLightingModel {
          constructor() {
            super(false, true, false, false);
          }
          override finish(builder: never): void {
            (
              this as unknown as { sheenSpecularDirect: { mulAssign(v: unknown): void } }
            ).sheenSpecularDirect.mulAssign(uDir);
            (
              this as unknown as { sheenSpecularIndirect: { mulAssign(v: unknown): void } }
            ).sheenSpecularIndirect.mulAssign(uInd);
            super.finish(builder);
          }
        }
        (mat as unknown as Record<string, unknown>).setupLightingModel = () =>
          new SheenFinishModel();
        return mat;
      };

      const leftZero = new Mesh(new SphereGeometry(0.85, 24, 16), makeDarkCloth(0.0));
      leftZero.position.set(-1.0, 0, 0);
      const rightScaled = new Mesh(new SphereGeometry(0.85, 24, 16), makeDarkCloth(0.46));
      rightScaled.position.set(1.0, 0, 0);
      scene.add(leftZero, rightScaled);

      const pxScaled = await renderToRgba(renderer, scene, cam, size);
      const leftRim = sampleRgba(pxScaled, size, 4, 32);
      const rightRimHalf = sampleRgba(pxScaled, size, 36, 32);
      const leftCenter = sampleRgba(pxScaled, size, 16, 32);
      const rightCenterHalf = sampleRgba(pxScaled, size, 48, 32);

      // Replace right sphere with unscaled finish (1.0) to verify finish() proportionally modulates sheen.
      rightScaled.material = makeDarkCloth(1.0);
      const pxFull = await renderToRgba(renderer, scene, cam, size);
      const rightRimFull = sampleRgba(pxFull, size, 36, 32);

      // setupVariants sheen + finish() indirect scale 0.46 must lift both center and grazing rim
      // over 0.0 (preserving B > G > R), while staying strictly below 1.0.
      expect(rightCenterHalf[2]).toBeGreaterThan(leftCenter[2] + 6);
      expect(rightRimHalf[2]).toBeGreaterThan(leftRim[2] + 15);
      expect(rightRimFull[2]).toBeGreaterThan(rightRimHalf[2] + 15);
      expect(rightRimHalf[2]).toBeGreaterThan(rightRimHalf[1]);
      expect(rightRimHalf[1]).toBeGreaterThan(rightRimHalf[0]);
      expect(getDroppedBuckets(renderer)).toBe(0);
    } finally {
      renderer.dispose();
    }
  });

  it('B6: preserves glTF metalnessMap=0 dielectric diffuse on SkinnedMesh with roughnessNode + CharacterLightingModel', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);
    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      const scene = new Scene();
      scene.background = new Color(0x000000);
      // Indoor dim envMap + hemisphere diffuse (mirrors motel/miami shaded character lighting,
      // where falsely forcing metallic=1.0 wipes out hemisphere + IBL diffuse and darkens 3-5x).
      scene.environment = makeSolidCubeTexture(32, 32, 32);
      scene.environmentIntensity = 0.3;
      scene.add(new HemisphereLight(0xffffff, 0x666666, 2.4));
      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      const mkTex = (rgba: readonly [number, number, number, number], srgb = false) => {
        const t = new DataTexture(new Uint8Array(rgba), 1, 1, RGBAFormat, UnsignedByteType);
        if (srgb) t.colorSpace = SRGBColorSpace;
        t.needsUpdate = true;
        return t;
      };
      // Shared glTF ORM map: G=220 (~0.86 roughness), B=0 (dielectric non-metal).
      const mrTex = mkTex([255, 220, 0, 255]);
      const albedoTex = mkTex([140, 100, 82, 255], true);
      const normTex = mkTex([128, 128, 255, 255]);
      const aoTex = mkTex([255, 255, 255, 255]);

      // Left control: plain glTF MeshStandardMaterial (metalness=1 * mrTex.b=0 => dielectric).
      const plainMat = new MeshStandardMaterial({ roughness: 1.0, metalness: 1.0 });
      plainMat.map = albedoTex;
      plainMat.roughnessMap = mrTex;
      plainMat.metalnessMap = mrTex;
      plainMat.normalMap = normTex;
      plainMat.aoMap = aoTex;
      plainMat.envMapIntensity = 0.65;

      // Right candidate: glTF MeshStandardNodeMaterial with colorNode + roughnessNode (no
      // metalnessNode) + setupSpecular + setupVariants + CharacterLightingModel.
      const charMat = new MeshStandardNodeMaterial({ roughness: 1.0, metalness: 1.0 });
      charMat.map = albedoTex;
      charMat.roughnessMap = mrTex;
      charMat.metalnessMap = mrTex;
      charMat.normalMap = normTex;
      charMat.aoMap = aoTex;
      charMat.envMapIntensity = 0.65;
      charMat.colorNode = vec4(materialColor.rgb, 1.0);
      charMat.roughnessNode = clamp(materialRoughness, 0.84, 0.95);
      const uF0 = uniform(new Vector3(0.02, 0.02, 0.02));
      const uF90 = uniform(0.2);
      const uSheen = uniform(new Vector3(0.062, 0.066, 0.074));
      const uSheenR = uniform(0.88);
      const baseSetupVariants = MeshStandardNodeMaterial.prototype.setupVariants;
      (charMat as unknown as Record<string, unknown>).setupSpecular = () => {
        specularColor.assign(uF0);
        specularColorBlended.assign(mix(uF0, diffuseColor.rgb, metalness));
        specularF90.assign(uF90);
      };
      (charMat as unknown as Record<string, unknown>).setupVariants = function (
        this: MeshStandardNodeMaterial,
        builder: unknown,
      ) {
        (baseSetupVariants as unknown as (b: unknown) => void).call(this, builder);
        sheen.assign(uSheen.mul(float(1.0).sub(metalness)));
        sheenRoughness.assign(uSheenR);
      };
      class GltfCharLightingModel extends PhysicalLightingModel {
        constructor() {
          super(false, true, false, false);
        }
        override indirect(builder: {
          readonly context: {
            readonly irradiance: { add(v: unknown): { mul(v: unknown): unknown } };
            readonly iblIrradiance: unknown;
            readonly reflectedLight: {
              readonly indirectDiffuse: {
                mulAssign(v: unknown): void;
                addAssign(v: unknown): void;
              };
            };
          };
        }): void {
          super.indirect(builder as never);
          const nw = normalize(normalWorld);
          const nv = normalize(normalView);
          const vd = normalize(positionViewDirection);
          const ndv = clamp(dot(nv, vd), float(0.0), float(1.0));
          const upW = smoothstep(float(-0.55), float(0.68), nw.y);
          const sculpt = mix(float(0.6), float(1.5), upW).mul(float(1.4));
          builder.context.reflectedLight.indirectDiffuse.mulAssign(sculpt);
          const nonMetal = float(1.0).sub(metalness);
          const rimF = pow(float(1.0).sub(ndv), float(3.2));
          const totalIrr = builder.context.irradiance
            .add(builder.context.iblIrradiance)
            .mul(1 / Math.PI) as { mul(v: unknown): unknown };
          builder.context.reflectedLight.indirectDiffuse.addAssign(
            totalIrr.mul(rimF.mul(nonMetal).mul(0.06)),
          );
        }
        override finish(builder: never): void {
          (
            this as unknown as { sheenSpecularDirect: { mulAssign(v: unknown): void } }
          ).sheenSpecularDirect.mulAssign(float(0.04));
          (
            this as unknown as { sheenSpecularIndirect: { mulAssign(v: unknown): void } }
          ).sheenSpecularIndirect.mulAssign(float(0.46));
          super.finish(builder);
        }
      }
      (charMat as unknown as Record<string, unknown>).setupLightingModel = () =>
        new GltfCharLightingModel();

      const mkSkinned = (mat: MeshStandardMaterial | MeshStandardNodeMaterial, x: number) => {
        const g = new SphereGeometry(0.85, 24, 16);
        const count = g.attributes.position?.count ?? 0;
        const si = new Uint16Array(count * 4);
        const sw = new Float32Array(count * 4);
        for (let i = 0; i < count; i++) sw[i * 4] = 1;
        g.setAttribute('skinIndex', new BufferAttribute(si, 4));
        g.setAttribute('skinWeight', new BufferAttribute(sw, 4));
        const sm = new SkinnedMesh(g, mat);
        const bone = new Bone();
        sm.add(bone);
        sm.bind(new Skeleton([bone]));
        sm.position.set(x, 0, 0);
        return sm;
      };

      scene.add(mkSkinned(plainMat, -1.0));
      scene.add(mkSkinned(charMat, 1.0));

      const px = await renderToRgba(renderer, scene, cam, size);
      const plainCenter = sampleRgba(px, size, 16, 32);
      const charCenter = sampleRgba(px, size, 48, 32);
      const plainTop = sampleRgba(px, size, 16, 20);
      const charTop = sampleRgba(px, size, 48, 20);

      // Before fix: hijackedStdSlots[2] overwrote metallic=1.0, collapsing charCenter to ~[1,1,1].
      // After fix: dielectric hemisphere + IBL diffuse is preserved and sculpted ~1.4-2x brighter.
      expect(plainCenter[0]).toBeGreaterThan(20);
      expect(charCenter[0]).toBeGreaterThan(plainCenter[0] + 6);
      expect(charTop[0]).toBeGreaterThan(plainTop[0] + 15);
      expect(getDroppedBuckets(renderer)).toBe(0);
    } finally {
      renderer.dispose();
    }
  });

  it('B7: matches Three.js materialEnvIntensity contract across scene.environment, HemisphereLight-only, and per-material envMap', {
    timeout: 60000,
  }, async () => {
    const size = 64;
    const renderer = createDirectRenderer(size);
    try {
      await renderer.init();
      renderer.clearCompatibilityDiagnostics();

      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
      cam.position.set(0, 0, 5);
      cam.lookAt(0, 0, 0);

      const mkSphere = (mat: MeshStandardMaterial, x: number) => {
        const m = new Mesh(new SphereGeometry(0.85, 24, 16), mat);
        m.position.set(x, 0, 0);
        return m;
      };

      // Case 1: scene.environment set, material.envMap == null.
      // Three.js MaterialProperties.materialEnvIntensity ignores material.envMapIntensity when
      // material.envMap is null and uses scene.environmentIntensity directly.
      const sceneEnv = new Scene();
      sceneEnv.background = new Color(0x000000);
      sceneEnv.environment = makeSolidCubeTexture(220, 220, 220);
      sceneEnv.environmentIntensity = 0.9;
      const leftEnv1 = new MeshStandardMaterial({
        color: 0xb0b0b0,
        roughness: 0.9,
        metalness: 0.0,
      });
      leftEnv1.envMapIntensity = 1.0;
      const rightEnv065 = new MeshStandardMaterial({
        color: 0xb0b0b0,
        roughness: 0.9,
        metalness: 0.0,
      });
      rightEnv065.envMapIntensity = 0.65;
      sceneEnv.add(mkSphere(leftEnv1, -1.0));
      sceneEnv.add(mkSphere(rightEnv065, 1.0));

      const pxEnv = await renderToRgba(renderer, sceneEnv, cam, size);
      const envLeft = sampleRgba(pxEnv, size, 16, 32);
      const envRight = sampleRgba(pxEnv, size, 48, 32);
      // Before fix: rightEnv065 multiplied scene.environmentIntensity by 0.65 (~35% darker).
      expect(envLeft[0]).toBeGreaterThan(50);
      expect(Math.abs(envRight[0] - envLeft[0])).toBeLessThanOrEqual(2);

      // Case 2: HemisphereLight only (scene.environment == null, material.envMap == null).
      // material.envMapIntensity must NOT attenuate HemisphereLight diffuse.
      const sceneHemi = new Scene();
      sceneHemi.background = new Color(0x000000);
      sceneHemi.add(new HemisphereLight(0xffffff, 0x808080, 2.5));
      const leftHemi1 = new MeshStandardMaterial({
        color: 0xb0b0b0,
        roughness: 0.9,
        metalness: 0.0,
      });
      leftHemi1.envMapIntensity = 1.0;
      const rightHemi02 = new MeshStandardMaterial({
        color: 0xb0b0b0,
        roughness: 0.9,
        metalness: 0.0,
      });
      rightHemi02.envMapIntensity = 0.2;
      sceneHemi.add(mkSphere(leftHemi1, -1.0));
      sceneHemi.add(mkSphere(rightHemi02, 1.0));

      const pxHemi = await renderToRgba(renderer, sceneHemi, cam, size);
      const hemiLeft = sampleRgba(pxHemi, size, 16, 32);
      const hemiRight = sampleRgba(pxHemi, size, 48, 32);
      expect(hemiLeft[0]).toBeGreaterThan(50);
      expect(Math.abs(hemiRight[0] - hemiLeft[0])).toBeLessThanOrEqual(2);

      // Case 3: Explicit material.envMap != null.
      // material.envMapIntensity scales IBL linearly (once, NOT squared) and overrides scene.environmentIntensity.
      const sceneMatEnv = new Scene();
      sceneMatEnv.background = new Color(0x000000);
      sceneMatEnv.environment = makeSolidCubeTexture(220, 220, 220);
      sceneMatEnv.environmentIntensity = 0.2;
      const matCube = makeSolidCubeTexture(220, 220, 220);
      const leftMat1 = new MeshStandardMaterial({
        color: 0xd0d0d0,
        roughness: 1.0,
        metalness: 0.0,
      });
      leftMat1.envMap = matCube;
      leftMat1.envMapIntensity = 1.0;
      const rightMat04 = new MeshStandardMaterial({
        color: 0xd0d0d0,
        roughness: 1.0,
        metalness: 0.0,
      });
      rightMat04.envMap = matCube;
      rightMat04.envMapIntensity = 0.4;
      sceneMatEnv.add(mkSphere(leftMat1, -1.0));
      sceneMatEnv.add(mkSphere(rightMat04, 1.0));

      const pxMatEnv = await renderToRgba(renderer, sceneMatEnv, cam, size);
      const matLeft = sampleRgba(pxMatEnv, size, 16, 32);
      const matRight = sampleRgba(pxMatEnv, size, 48, 32);
      expect(matLeft[0]).toBeGreaterThan(80);
      // Linear 0.4x intensity in linear U8 RT (ratio ~0.40, NOT squared 0.16x).
      const ratio = matRight[0] / matLeft[0];
      expect(ratio).toBeGreaterThan(0.32);
      expect(ratio).toBeLessThan(0.5);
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
